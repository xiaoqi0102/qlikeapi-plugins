"""渠道插件：LowSeek（api.lowseek.ai）—— 标准 OpenAI 图片协议，改图面强制 multipart。

站点：https://api.lowseek.ai/v1 （Bearer，密钥 sk-…；无公开文档，口径全部来自实测 2026-12-04）

  · 文生图 POST /v1/images/generations —— JSON，OpenAI 标准字段
      响应 `data[]` **默认只给 b64_json**（PNG，约 2 MB，客户端要多等 30 秒）；
      传 `response_format:"url"` 才回 `url`（体积 400 B、快得多）⇒ 本插件默认强制 url，
      只有客户端明确要 b64_json 时才保留 b64。
  · 改图 POST /v1/images/edits —— **只认 multipart/form-data 文件上传**
      - JSON + `image:[url]`     → 400 `images[].image_url is required`
      - JSON + `images:[{image_url: URL}]` → 200 ✅（但上游要去拉这个 URL，第三方图床会 5xx/超时）
      - JSON + `images:[{image_url: data URI}]` → 400 `upstream_text_reply`（上游当成聊天，base64 不认）
      - multipart `image=@file`（可重复）→ 200 ✅ 唯一稳的走法
  ⇒ 参考图声明 `ref_input="base64"`：relay 的 prepare() 先把公网 URL 在内存里下成 data URI，
    插件只负责解码成 multipart 文件（插件禁 import httpx，不能自己下 URL）。

计费（站方 2026-12-04 公告，按**最长边**判档，与像素总数无关）：
  最长边 ≤1024 → 1K ¥0.005/张；≤2048 → 2K ¥0.006/张；>2048 → 4K ¥0.02/张。
  想要 2K 价就得把最长边压在 2048 以内（2048x1152 / 2048x1536 / 1365x2048 等），
  2560x1440、1536x2304、1600x2400 这些看着像 2K，实际按 4K 计费。

⚠ 实测尺寸：1024x1024 上游回 1254x1254（自动放大），2048x1536 精确 —— 验收要量返回体的
  width/height，别只看请求参数。
"""
from __future__ import annotations

import base64

from .. import protocols, utils
from .base import Channel

MAX_REFS = 9
EXT_BY_MIME = {"image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg",
               "image/webp": "webp", "image/gif": "gif"}


def _force_url_format(body: dict) -> str | None:
    """默认把 response_format 钉成 url（上游 b64 响应 2MB、慢一倍）。

    客户端显式要 b64_json 时不动 —— 上游确实支持 b64（实测能出图），尊重调用方。
    """
    want = str(body.get("response_format") or "").lower()
    if want in ("b64_json", "base64"):
        return None
    return "url"


class LowSeek(Channel):
    id = "lowseek"
    label = "LowSeek（gpt-image 生图·按尺寸计费）"
    vendor = "LowSeek"
    docs = "https://api.lowseek.ai/v1"
    site_type = "manual"          # 无 /api 面板接口，余额只能登录网页看
    hint = "标准 OpenAI 图片接口；默认强制 response_format=url（上游默认回 2MB 的 b64）；改图只认 multipart 文件"
    protocol_note = ("LowSeek 自述标准 OpenAI 兼容，但实测三处要纠偏：① 不传 response_format 时只回 b64_json"
                     "（约 2MB，慢一倍），本插件默认钉成 url；② /v1/images/edits 只认 multipart 文件上传，"
                     "JSON 体回「images[].image_url is required」；③ 参考图里塞 data URI 会被上游当聊天回文字。"
                     "计费按最长边：≤1024 ¥0.005 / ≤2048 ¥0.006 / >2048 ¥0.02。")
    default_auth = "bearer"
    default_base_url = "https://api.lowseek.ai"
    operations = {"generate": "converted", "edit": "converted"}
    ref_input = "base64"          # 上游不吃 data URI、也不该让上游去拉第三方图床
    ref_input_faces = {"文生图": "base64", "改图": "base64"}
    models = {
        "gpt-image-2": "gpt-image-2",
        "gpt-image-2.5": "gpt-image-2.5",
        "gpt-image-2.5-flare": "gpt-image-2.5-flare",
        "gpt-image-2.5-sunburst": "gpt-image-2.5-sunburst",
        "gpt-image-2.6": "gpt-image-2.6",
        "gpt-image-2.6-flare": "gpt-image-2.6-flare",
        "gpt-image-2.6-sunburst": "gpt-image-2.6-sunburst",
    }

    def ref_policy(self, p: dict, body: dict, edit: bool) -> str:
        """客户端给的就是公网 URL → 判定为 url 策略，relay 原样保留（不下载内联、不上传图床）。

        其余情况一律 base64：由 relay 把 URL 在内存里下成 data URI，插件再解码成 multipart 文件。
        options.ref_prefer="inline" 可强制走 base64（应急阀门）。
        """
        pref = str((p.get("options") or {}).get("ref_prefer") or "").lower()
        if pref == "inline":
            return "base64"
        refs = utils.collect_refs(body)
        url_mode = str((p.get("options") or {}).get("ref_url_mode") or "json").lower()
        if refs and url_mode != "off" and all(str(r).startswith(("http://", "https://")) for r in refs):
            return "url"
        return "base64"

    def build(self, p: dict, body: dict, edit: bool) -> tuple[str, dict, dict]:
        refs = utils.collect_refs(body)
        fmt = _force_url_format(body)
        if not edit and not refs:
            url, up, meta = protocols.build_openai_images(p, body, edit=False)
            if fmt:
                up["response_format"] = fmt
            return url, up, meta
        return self._build_edit(p, body, refs, fmt)

    def _build_edit(self, p: dict, body: dict, refs: list, fmt: str | None) -> tuple[str, dict, dict]:
        base_url = str(p.get("base_url") or self.default_base_url).rstrip("/")
        url, up, meta = protocols.build_openai_images({**p, "base_url": base_url}, body, edit=True)
        up.pop("image", None)
        up.pop("images", None)
        if not refs:
            raise ValueError("改图必须带至少 1 张参考图（LowSeek 的 /v1/images/edits 不接受空图）")
        if len(refs) > MAX_REFS:
            raise ValueError(f"参考图最多 {MAX_REFS} 张（本次 {len(refs)} 张）")

        # 客户端直接给公网 URL → 原样透传（images[].image_url），不下载、不转存、不上传。
        # 少一跳 6MB 上传；options.ref_url_mode="off" 可强制走 multipart。
        url_mode = str((p.get("options") or {}).get("ref_url_mode") or "json").lower()
        if url_mode != "off" and all(str(r).startswith(("http://", "https://")) for r in refs):
            up["images"] = [{"image_url": str(r)} for r in refs]
            if fmt:
                up["response_format"] = fmt
            meta["removed"] = list(meta.get("removed") or []) + [
                "参考图 → images[].image_url 直传（公网 URL 不下载、不转存）"]
            return url, up, meta

        files = []
        for i, ref in enumerate(refs):
            dec = utils.to_raw_b64(ref)
            if not dec:
                raise ValueError(
                    "参考图必须是 base64 / data URI。LowSeek 的改图只认 multipart 文件上传："
                    "JSON 里给数据 URI 会被上游当成聊天（upstream_text_reply），给 URL 则要上游自己拉、"
                    "第三方图床常 5xx。请确认该渠道 options 里没有把 ref_prefer 设成 url。")
            mime, b64 = dec
            try:
                raw = base64.b64decode(b64)
            except Exception as exc:                       # noqa: BLE001
                raise ValueError(f"参考图 {i + 1} 解码失败：{exc}") from exc
            ext = EXT_BY_MIME.get(mime.lower(), "png")
            files.append(("image", (f"ref{i}.{ext}", raw, mime)))
        if fmt:
            up["response_format"] = fmt
        meta["multipart_files"] = files
        meta["multipart_data"] = {k: v for k, v in up.items() if v is not None}
        meta["removed"] = list(meta.get("removed") or []) + ["image → multipart 文件上传（上游只认 multipart）"]
        return url, up, meta

    def parse(self, payload) -> list[dict]:
        """上游 data[] 已接近 OpenAI 形状（url 或 b64_json + width/height），原样透传。"""
        if isinstance(payload, dict) and isinstance(payload.get("data"), list):
            return payload["data"]
        urls, _ = protocols.extract_urls(payload)
        return [{"url": u} for u in urls]


CHANNEL = LowSeek()
