"""渠道插件：百里算力（bailisuanli.cn）—— 标准 OpenAI 图片协议，改图面只认 multipart。

站点：https://bailisuanli.cn（Bearer 鉴权，密钥形如 sk-bl…；文档 https://bailisuanli.cn/docs）
口径来源：官方文档 + 实测（2026-12-01，gpt-image 全系）

  · 文生图 POST /v1/images/generations —— JSON，OpenAI 标准字段，size 原样生效
      （实测 1024x1024 → 上游实际返回 1254x1254；2048x1536 / 3840x2160 精确）；
      响应 data[] 同时带 url 与 b64_json，另有 mime_type / width / height / size / thumb。
  · 改图 POST /v1/images/edits —— **只认 multipart/form-data**：
      - JSON 体（字段齐全）→ 400「缺少 model」（看着像参数没传，其实形态就不对）
      - image=<公网 URL>  → 上游自己去拉，imgbb 这类图床对机房 IP 回 503（提示「本次未扣费」）
      - image=@file      → 200 ✅（唯一稳的走法）
  · 有参考图就不要走 generations 塞 image 数组：该端点收下但能否生效无保证，一律换 edits。

⇒ 参考图一律 multipart 上传文件：插件声明 ref_input="base64"，由 relay 的 prepare()
  按 ref_policy 把公网 URL 在内存里下成 data URI（插件禁 import httpx/urllib，不能自己下）。

⚠ 除「改图面只能 multipart」「参考图必须本服务内联」这两点，其余参数原样透传，
  不做口径翻译 —— 与 openai_images 的差别仅此两处。
"""
from __future__ import annotations

import base64

from .. import protocols, utils
from .base import Channel

MAX_REFS = 9          # 站点文档：单图生图最多 9 张参考图；超出直接本地报错，别让上游拒
EXT_BY_MIME = {"image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg",
               "image/webp": "webp", "image/gif": "gif"}


class BailiSuanli(Channel):
    id = "bailisuanli"
    label = "百里算力（gpt-image 生图）"
    vendor = "百里算力"
    docs = "https://bailisuanli.cn/docs"
    site_type = "manual"          # 站点余额只能登录网页看，API Key 读不到
    hint = "标准 OpenAI 图片接口；/v1/images/edits 只认 multipart 文件上传，参考图由本服务内联成 base64"
    protocol_note = ("百里算力自述「标准 OpenAI 兼容」：generations 走 JSON；edits 只认 multipart/form-data"
                     "（JSON 体一律回「缺少 model」，image 传 URL 时上游会自己去拉、第三方图床常回 503）。"
                     "本插件把参考图改成 multipart 文件上传，其余字段原样透传。"
                     "返回固定带 url + b64_json + mime_type/width/height，jpeg 输出。")
    default_auth = "bearer"
    default_base_url = "https://bailisuanli.cn"
    operations = {"generate": "native", "edit": "converted"}
    ref_input = "base64"          # 必须内联：上游拉不到第三方图床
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

    def build(self, p: dict, body: dict, edit: bool) -> tuple[str, dict, dict]:
        refs = utils.collect_refs(body)
        if not edit and not refs:
            # 纯文生：JSON 一次到位（尺寸/quality 纠偏沿用公共实现）
            return protocols.build_openai_images(p, body, edit=False)
        return self._build_edit(p, body, refs)

    def _build_edit(self, p: dict, body: dict, refs: list) -> tuple[str, dict, dict]:
        # 先借公共实现拿到「已纠偏的文本字段 + 正确端点」，再把参考图从 body 挪到 multipart
        base_url = str(p.get("base_url") or self.default_base_url).rstrip("/")
        url, up, meta = protocols.build_openai_images({**p, "base_url": base_url}, body, edit=True)
        up.pop("image", None)
        up.pop("images", None)
        if not refs:
            raise ValueError("改图必须带至少 1 张参考图（百里算力的 /v1/images/edits 不接受空图）")
        if len(refs) > MAX_REFS:
            raise ValueError(f"参考图最多 {MAX_REFS} 张（本次 {len(refs)} 张）；请分批提交或删减参考素材")
        files = []
        for i, ref in enumerate(refs):
            dec = utils.to_raw_b64(ref)
            if not dec:
                raise ValueError(
                    "参考图必须是 base64 / data URI。百里算力的改图只认 multipart 文件，"
                    "不能把公网 URL 丢给上游去拉（第三方图床对机房 IP 会 503）。"
                    "客户端传 URL 时应由本服务按 ref_policy=base64 自动内联："
                    "请确认该渠道 options 里没有把 ref_prefer 设成 url。")
            mime, b64 = dec
            try:
                raw = base64.b64decode(b64)
            except Exception as exc:                       # noqa: BLE001
                raise ValueError(f"参考图 {i + 1} 解码失败：{exc}") from exc
            ext = EXT_BY_MIME.get(mime.lower(), "png")
            files.append(("image", (f"ref{i}.{ext}", raw, mime)))
        meta["multipart_files"] = files
        meta["multipart_data"] = {k: v for k, v in up.items() if v is not None}
        meta["removed"] = list(meta.get("removed") or []) + ["image → multipart 文件上传（上游只认 multipart）"]
        return url, up, meta

    def parse(self, payload) -> list[dict]:
        """上游 data[] 已是 OpenAI 形状（url + b64_json + mime_type/width/height），原样透传。"""
        if isinstance(payload, dict) and isinstance(payload.get("data"), list):
            return payload["data"]
        urls, _ = protocols.extract_urls(payload)
        return [{"url": u} for u in urls]


CHANNEL = BailiSuanli()
