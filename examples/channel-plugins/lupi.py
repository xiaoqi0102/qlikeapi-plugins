"""渠道插件：噜皮生图（image.mlgb7.com）—— 异步任务形态。

站点：https://image.mlgb7.com （owned_by chatgpt2api，Bearer 鉴权；免费额度靠每日签到）
口径来源：站点《接口文档》

  · 文生图 POST /v1/images/generations
      {"model","prompt","n","async":true,"response_format":"url"}
  · 图生图 POST /v1/images/edits —— **multipart（image=@file）**，必须有文件
  ⚠ 修正记录（2026-11-16）：旧实现把参考图以 data URI 塞进 generations 的 image 字段。
    该端点会**收下但忽略**它 —— 任务 202 成功、轮询也有图，但图跟参考图毫无关系，
    表现就是「参考图生图不生效」。现在有参考图一律走 edits + multipart。
  · 提交后立即 202：{"object":"image_task","id","task_id","status":"queued","poll_url"}
  · 查询 GET /api/image-tasks?ids=<task_id>
      → {"items":[{"status","terminal","results":[{"url"|"b64_json"}],
                   "error_code","public_error"}], "missing_ids":[]}

⚠ 该站同步模式（async:false）会被前置 Cloudflare 以 524 掐断（实测 125s > CF 上限），
  所以插件**强制 async=true**，再由 relay 调 poll() 轮询到出图 —— 客户端拿到的仍是
  OpenAI 形状的同步结果（{created, data:[{url}]}）。
"""
from __future__ import annotations

import base64
import re
import time

from .. import protocols, utils
from .base import Channel

# 站点状态机：terminal=true 且没有结果 = 失败
FAIL_STATES = {"failed", "error", "cancelled", "canceled", "rejected", "expired"}
RESULTS_KEYS = ("results", "images", "outputs")
URL_KEYS = ("url", "image_url", "output_url", "download_url", "file_url")
B64_KEYS = ("b64_json", "base64", "image_base64")

_SAFE_ID_RE = re.compile(r"[^A-Za-z0-9_.:\-]")


def _safe_id(tid) -> str:
    """任务号拼进 URL 前自净化（插件校验器禁 import urllib）。"""
    return _SAFE_ID_RE.sub("", str(tid or ""))


class Lupi(Channel):
    id = "lupi"
    label = "噜皮生图（异步任务）"
    vendor = "噜皮生图"
    docs = "https://image.mlgb7.com"
    site_type = "manual"          # 额度只对网页会话开放，API Key 读不到余额 → 手工记账
    hint = "提交异步任务（202 + task_id）→ 轮询 /api/image-tasks 取图；强制 async，避免 CF 524"
    protocol_note = ("站点自有异步形态：POST /v1/images/generations 立即返回 202 + task_id，"
                     "再 GET /api/image-tasks?ids=… 取结果。同步模式会被前置 Cloudflare 以 524 掐断，"
                     "本插件一律 async=true 并由网关轮询。"
                     "参考图走 POST /v1/images/edits 的 multipart 文件上传（image=@file）。")
    default_auth = "bearer"
    default_base_url = "https://image.mlgb7.com"
    operations = {"generate": "converted", "edit": "converted"}
    ref_input = "base64"
    ref_input_faces = {"生成面": "base64", "改图面": "base64"}
    models = {
        "gpt-image-2.5": "gpt-image-2.5",
        "gpt-image-2.5-flare": "gpt-image-2.5-flare",
        "gpt-image-2.5-sunburst": "gpt-image-2.5-sunburst",
        "gpt-image-2": "gpt-image-2",
    }

    # ---- 翻译：标准 OpenAI 图片请求 → 站点异步任务 ----
    def build(self, p: dict, body: dict, edit: bool) -> tuple[str, dict, dict]:
        client_model = body.get("model") or ""
        up_model = protocols.upstream_model(p, client_model)
        prompt = body.get("prompt") or ""
        if isinstance(prompt, list):
            prompt = " ".join(str(x) for x in prompt if x)
        prompt = str(prompt).strip()
        if not prompt:
            raise ValueError("prompt is required（缺 prompt 时本服务不会回落默认提示词）")

        base = str(p.get("base_url") or self.default_base_url).rstrip("/")
        up: dict = {"model": up_model, "prompt": prompt, "async": True, "response_format": "url"}

        n = utils.to_int(body.get("n"))
        up["n"] = max(1, min(n or 1, 4))
        for field in ("size", "quality", "background", "output_format", "moderation"):
            v = body.get(field)
            if v not in (None, ""):
                up[field] = v

        for k, v in ((p.get("options") or {}).get("force_fields") or {}).items():
            up[k] = v

        refs = utils.collect_refs(body)
        if refs:
            # 参考图只认 /v1/images/edits 的 multipart 文件；generations 收下 image 会静默忽略。
            # ref_policy 已按 ref_input=base64 把公网 URL 内联成 data URI，这里只管解码成字节。
            files: list[tuple] = []
            for i, ref in enumerate(refs[:4]):
                dec = utils.to_raw_b64(ref)
                if not dec:
                    raise ValueError(
                        "噜皮的参考图必须是 base64 / data URI（公网 URL 请先由网关内联）")
                mime, b64 = dec
                try:
                    raw = base64.b64decode(b64, validate=False)
                except Exception as e:
                    raise ValueError(f"参考图 base64 解码失败：{e}") from e
                ext = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}.get(mime, "png")
                files.append(("image", (f"ref{i}.{ext}", raw, mime)))
            # edits 页同样支持 n/size/quality/response_format；image 字段不能混进 JSON body
            up.pop("image", None)
            return base + "/v1/images/edits", up, {
                "up_model": up_model,
                "poll_base": base,
                "async": True,
                "multipart_files": files,
            }

        return base + "/v1/images/generations", up, {
            "up_model": up_model,
            "poll_base": base,
            "async": True,
        }

    # ---- 解析 ----
    @staticmethod
    def _items(payload) -> list[dict]:
        if isinstance(payload, dict):
            for key in ("items", "tasks", "data"):
                v = payload.get(key)
                if isinstance(v, list) and v and isinstance(v[0], dict):
                    return [x for x in v if isinstance(x, dict)]
            if payload.get("status") or payload.get("results"):
                return [payload]
        return []

    @staticmethod
    def _result_boxes(item: dict) -> list:
        boxes: list = []
        if not isinstance(item, dict):
            return boxes
        for key in RESULTS_KEYS:
            v = item.get(key)
            if isinstance(v, list):
                boxes.extend(v)
            elif isinstance(v, dict):
                boxes.append(v)
        return boxes

    @classmethod
    def _from_box(cls, box) -> list[dict]:
        if isinstance(box, str):
            return [{"url": box}] if box.startswith("http") else []
        if not isinstance(box, dict):
            return []
        for key in URL_KEYS:
            v = box.get(key)
            if isinstance(v, str) and v.startswith("http"):
                return [{"url": v}]
            if isinstance(v, dict) and isinstance(v.get("url"), str) and v["url"].startswith("http"):
                return [{"url": v["url"]}]
        for key in B64_KEYS:
            v = box.get(key)
            if isinstance(v, str) and len(v) > 64:
                return [{"b64_json": v}]
        return []

    @classmethod
    def _from_boxes(cls, item: dict) -> list[dict]:
        out: list[dict] = []
        for box in cls._result_boxes(item):
            out.extend(cls._from_box(box))
        return out

    def parse(self, payload) -> list[dict]:
        out: list[dict] = []
        for item in self._items(payload):
            out.extend(self._from_boxes(item))
        if out:
            return out
        if isinstance(payload, dict) and isinstance(payload.get("data"), list):
            return [d for d in payload["data"] if isinstance(d, dict)]
        urls, _ = protocols.extract_urls(payload)
        return [{"url": u} for u in urls]

    # ---- 可选钩子：异步轮询 ----
    def poll(self, first, meta: dict, headers: dict, timeout: float | None = None) -> tuple[str, object]:
        """提交后拿到 task_id → 轮询 /api/image-tasks 到出图。"""
        tid = self.task_id(first)
        base = str((meta or {}).get("poll_base") or self.default_base_url).rstrip("/")
        if not tid or not base:
            return "SKIP", None

        h = {k: v for k, v in (headers or {}).items() if k.lower() != "content-type"}
        url = f"{base}/api/image-tasks?ids={_safe_id(tid)}"
        deadline = time.time() + float(timeout or protocols.POLL_MAX)
        payload = first
        while time.time() < deadline:
            time.sleep(protocols.POLL_INTERVAL)
            try:
                payload = protocols.HTTP.get(url, headers=h, timeout=30).json()
            except Exception as exc:                      # noqa: BLE001 —— 单次轮询失败按继续等处理
                payload = {"status": "pending", "error": f"poll failed: {exc!r}"}
                continue
            items = self._items(payload)
            item = items[0] if items else {}
            if self._from_boxes(item):
                return "OK", payload
            state = str(item.get("status") or "").lower()
            if item.get("terminal") is True or state in FAIL_STATES:
                # relay 在 FAILED 时只会记下「提交时的 202」，轮询到的真实原因会丢 →
                # 这里补一行 stdout，`docker logs qlikeapi-plugins | grep lupi` 就能看到。
                print("[lupi] task %s %s code=%s msg=%s" % (
                    tid, state or "-", item.get("error_code") or "-",
                    str(item.get("public_error") or "")[:160]), flush=True)
                return "FAILED", payload
        print("[lupi] task %s TIMEOUT 未出图（%ss）" % (tid, int(float(timeout or protocols.POLL_MAX))), flush=True)
        return "TIMEOUT", payload

    @staticmethod
    def task_id(payload) -> str:
        """从 202 响应里取任务号（id / task_id / data.task_id）。"""
        if not isinstance(payload, dict):
            return ""
        for key in ("task_id", "taskId", "id"):
            v = payload.get(key)
            if isinstance(v, str) and v.strip():
                return v.strip()
        for key in ("data", "task", "result"):
            v = payload.get(key)
            if isinstance(v, dict):
                for kk in ("task_id", "taskId", "id"):
                    if isinstance(v.get(kk), str) and v[kk].strip():
                        return v[kk].strip()
        return ""


CHANNEL = Lupi()
