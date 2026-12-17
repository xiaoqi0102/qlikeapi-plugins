"""imagetasks.py —— 异步生图任务面（提交即返回 task_id，再轮询取结果）。

为什么需要：单张生图实测 25~250 秒（参考图越多越慢），公网入口在 EdgeOne 后面
回源约 15 秒就超时会打成 524 —— 同步等图在多参考图场景基本必挂。
这里给「直连本网关的访问令牌」提供异步三段式：

    POST /v1/images/generations|edits   body 带 async=true（或 ?async=1 / X-QLike-Async: 1）
                                        → 202 {"id": "imgtask_x", "status": "queued"}
    GET  /v1/images/tasks/{id}          → 状态 / 结果（OpenAI 形状的 data 数组）
    GET  /v1/images/tasks/{id}/content?index=0
                                        → 上游只回 b64 时取图字节（要带同一个 Bearer）
    DELETE /v1/images/tasks/{id}        → 客户端主动删（不删也会按 TTL 自动清）

执行复用 relay.route_images()，路由链、熔断、计费记账、日志全部与同步调用一致；
任务归属令牌，别人的任务号查不到（一律 404，不泄露存在性）。
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import queue
import secrets
import threading
import time
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse

from . import objectstore, store, utils

router = APIRouter()

ASYNC_WORKERS = max(1, int(os.getenv("QLIKEAPI_ASYNC_WORKERS", "6") or 6))       # 后台并发生图线程数
TASK_TTL = max(60, int(os.getenv("QLIKEAPI_TASK_TTL", "86400") or 86400))       # 任务/图片保留秒数
MAX_ACTIVE = max(1, int(os.getenv("QLIKEAPI_ASYNC_MAX_ACTIVE", "8") or 8))      # 单个令牌同时挂着的任务上限
PUBLIC_BASE = (os.getenv("QLIKEAPI_PUBLIC_BASE", "https://img.qlike.top") or "").rstrip("/")
# 上游图链（如 img*.lowseek.net）对国内客户端常常 2~6 KB/s、还会 Connection reset。
# 任务完成时把图**镜像到本机**（和 b64 落盘同一目录），客户端改从本网关取（EdgeOne 加速），
# 一个环境变量就能关掉：QLIKEAPI_IMAGE_MIRROR=off。
MIRROR_MODE = (os.getenv("QLIKEAPI_IMAGE_MIRROR", "add") or "add").strip().lower()
MIRROR_MAX_MB = max(1, int(os.getenv("QLIKEAPI_MIRROR_MAX_MB", "60") or 60))
LINK_TTL = max(300, int(os.getenv("QLIKEAPI_TASK_LINK_TTL", "86400") or 86400))
# 过期清理的定时器间隔（离线也要清，不能只靠「下次请求时顺手清」）
CLEAN_INTERVAL = max(60, int(os.getenv("QLIKEAPI_CLEAN_INTERVAL", "600") or 600))
# url 字段指向哪：gateway（默认，客户端不改代码就能走 EdgeOne 加速）/ origin（保留上游原链）
URL_MODE = (os.getenv("QLIKEAPI_IMAGE_URL_MODE", "gateway") or "gateway").strip().lower()


def _img_dir() -> str:
    """落盘目录跟数据库同卷（测试里 store.DB_PATH 被 monkeypatch 也能跟着走）。"""
    return os.path.join(os.path.dirname(store.DB_PATH), "task-images")


_Q: queue.Queue[tuple] = queue.Queue()
_STARTED = False
_START_LOCK = threading.Lock()
_CLEANER_STARTED = False
_CLEANER_LOCK = threading.Lock()
_last_clean = 0.0

_STATUS_TEXT = {"queued": 0, "running": 25, "completed": 100, "failed": 100}


# ------------------------------------------------------------------ 后台执行

def _ensure_workers() -> None:
    global _STARTED
    with _START_LOCK:
        if _STARTED:
            return
        for i in range(ASYNC_WORKERS):
            t = threading.Thread(target=_loop, name=f"imagetask-{i}", daemon=True)
            t.start()
        _STARTED = True
    start_cleaner()                                   # 清理线程独立启动（服务一启动就跑）


def _loop() -> None:
    while True:
        tid, body, access, edit = _Q.get()
        try:
            _run(tid, body, access, edit)
        except Exception as e:                       # noqa: BLE001 —— 后台线程绝不能静默死掉
            _update(tid, status="failed", progress=100, finish_at=int(time.time()),
                    error=f"内部错误：{e!r}")
        finally:
            _Q.task_done()


def start_cleaner() -> None:
    """挂定时清理线程：服务启动即生效，不依赖「有人提交过任务」。"""
    global _CLEANER_STARTED
    with _CLEANER_LOCK:
        if _CLEANER_STARTED:
            return
        threading.Thread(target=_cleaner_loop, name="imagetask-cleaner", daemon=True).start()
        _CLEANER_STARTED = True


def _cleaner_loop() -> None:
    """定时清理过期任务与图片：空闲（客户端不再提交）时也照样清，不靠流量触发。"""
    while True:
        time.sleep(CLEAN_INTERVAL)
        try:
            _cleanup(force=True)
        except Exception as e:                       # noqa: BLE001 —— 清理线程不能死
            print(f"[imagetask] cleanup failed: {e!r}", flush=True)


def _update(tid: str, **fields: Any) -> None:
    keys = ", ".join(f"{k}=?" for k in fields)
    store.execute(f"UPDATE image_tasks SET {keys} WHERE id=?", tuple(fields.values()) + (tid,))


def _run(tid: str, body: dict, access: dict | None, edit: bool) -> None:
    """后台跑完整条路由链，把结果落成 completed / failed。"""
    from . import relay  # 延迟导入：relay 的异步分叉要 import 本模块

    _update(tid, status="running", start_at=int(time.time()), progress=25)
    resp = relay.route_images(body, access, edit, task_id=tid)
    try:
        payload = json.loads(bytes(resp.body).decode() or "{}")
    except Exception:                                  # noqa: BLE001
        payload = {}
    provider = resp.headers.get("X-QLike-Provider") or ""
    now = int(time.time())

    if resp.status_code >= 400 or not isinstance(payload.get("data"), list) or not payload.get("data"):
        msg = ""
        err = payload.get("error")
        if isinstance(err, dict):
            msg = str(err.get("message") or "")
        elif err:
            msg = str(err)
        if not msg:
            msg = f"上游/网关返回 {resp.status_code}，响应里没有图片"
        _update(tid, status="failed", progress=100, finish_at=now, provider=provider,
                error=msg[:600])
        print(f"[imagetask] {tid} failed: {msg[:200]}", flush=True)
        return

    data, files = _persist_b64(tid, payload.get("data") or [])
    if len(files) < len(data):
        files.extend([None] * (len(data) - len(files)))
    _mirror_urls(tid, data, files)                     # URL 型结果镜像到本机 + 签名直链
    objects = _upload_objects(tid, files)              # 配了 R2：上传对象存储并删本地文件
    _apply_public_urls(data, objects)                  # 配了公网域名：url 直接给 R2 直链
    payload["data"] = data
    _update(tid, status="completed", progress=100, finish_at=now, provider=provider,
            result=json.dumps(payload, ensure_ascii=False)[:200000],
            files=json.dumps(files, ensure_ascii=False) if any(files) else None,
            objects=json.dumps(objects, ensure_ascii=False) if any(objects) else None,
            error=None)
    print(f"[imagetask] {tid} completed in {now - int(_submitted_at(tid) or now)}s "
          f"via {provider or '?'}", flush=True)


def _submitted_at(tid: str) -> int | None:
    row = store.one("SELECT submit_at FROM image_tasks WHERE id=?", (tid,))
    return (row or {}).get("submit_at")


def _sniff(raw: bytes) -> tuple[str, str]:
    if raw[:8].startswith(b"\x89PNG"):
        return ".png", "image/png"
    if raw[:3] == b"\xff\xd8\xff":
        return ".jpg", "image/jpeg"
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return ".webp", "image/webp"
    return ".png", "image/png"


def _persist_b64(tid: str, data: list[dict]) -> tuple[list[dict], list[str | None]]:
    """上游回 b64_json 的项落盘；`files` 与 `data` **下标对齐**（非 b64 项占位 None）。"""
    out: list[dict] = []
    files: list[str | None] = []
    d = _img_dir()
    os.makedirs(d, exist_ok=True)
    for i, item in enumerate(data):
        if not isinstance(item, dict):
            out.append(item)
            files.append(None)
            continue
        b64 = item.get("b64_json")
        if not b64:
            out.append(item)
            files.append(None)
            continue
        try:
            raw = base64.b64decode(str(b64))
        except Exception:                              # noqa: BLE001 —— 解不开就原样返回，客户端自己解
            out.append(item)
            files.append(None)
            continue
        ext, mime = _sniff(raw)
        path = os.path.join(d, f"{tid}-{i}{ext}")
        with open(path, "wb") as f:
            f.write(raw)
        files.append(path)
        clone = {k: v for k, v in item.items() if k != "b64_json"}
        clone["url"] = signed_url(tid, i)
        clone["mime_type"] = mime
        clone["bytes"] = len(raw)
        out.append(clone)
    return out, files


# ------------------------------------------------------------------ 取图直链（签名）

def _link_key() -> bytes:
    """签名密钥：从实例密钥派生（不直接碰 crypto 的私有函数）。"""
    seed = (os.environ.get("QLIKEAPI_ENC_KEY") or os.environ.get("QLIKEAPI_SECRET")
            or "qlikeapi-image-task-link")
    return hashlib.sha256(("image-task-link:" + seed).encode()).digest()


def _sign(tid: str, index: int, exp: int) -> str:
    msg = f"{tid}|{index}|{exp}".encode()
    return hmac.new(_link_key(), msg, hashlib.sha256).hexdigest()[:40]


def signed_url(tid: str, index: int, ttl: int | None = None) -> str:
    """带签名的取图直链：**不需要 Authorization 头**。

    这样客户端直接 GET 就能下（不会因为忘了带 Bearer 得到 401），
    EdgeOne 也能把它当普通 GET 缓存，国内下载速度不再被上游图床拖死。
    """
    exp = int(time.time() + (ttl if ttl is not None else LINK_TTL))
    return (f"{PUBLIC_BASE}/v1/images/tasks/{tid}/content"
            f"?index={index}&exp={exp}&sig={_sign(tid, index, exp)}")


def _sig_ok(tid: str, index: int, exp: Any, sig: Any) -> bool:
    try:
        exp_i = int(exp)
    except (TypeError, ValueError):
        return False
    if exp_i < int(time.time()):
        return False
    return hmac.compare_digest(str(sig or ""), _sign(tid, index, exp_i))


# ------------------------------------------------------------------ 图片镜像（上游图链太慢的解法）

def _fetch_image(tid: str, index: int, url: str) -> tuple[str, int, str]:
    """把上游图片下载到本机（限时 60s、限 MIRROR_MAX_MB）。"""
    import httpx  # 延迟导入：只在镜像时才需要

    d = _img_dir()
    os.makedirs(d, exist_ok=True)
    cap = MIRROR_MAX_MB * 1024 * 1024
    tmp = os.path.join(d, f"{tid}-{index}.part")
    total = 0
    try:
        with httpx.Client(timeout=httpx.Timeout(60.0, connect=15.0), follow_redirects=True) as c:
            with c.stream("GET", url) as r:
                if r.status_code >= 400:
                    raise ValueError(f"上游图片 HTTP {r.status_code}")
                with open(tmp, "wb") as f:
                    for chunk in r.iter_bytes(65536):
                        total += len(chunk)
                        if total > cap:
                            raise ValueError(f"图片超过 {MIRROR_MAX_MB} MB 上限")
                        f.write(chunk)
        with open(tmp, "rb") as f:
            head = f.read(16)
        ext, mime = _sniff(head)
        path = os.path.join(d, f"{tid}-{index}{ext}")
        os.replace(tmp, path)
        return path, total, mime
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def _mirror_urls(tid: str, data: list[dict], files: list[str | None]) -> None:
    """URL 型结果：镜像到本机 + 给每项加签名直链 `url_gateway`。

    上游图链（img*.lowseek.net 等）对国内客户端实测只有 2~6 KB/s、还会 Connection reset，
    而 4~5 MB 的未压缩 PNG 根本下不完。客户端改下 `url_gateway` 就走 EdgeOne。
    镜像失败**不影响任务成功**：只是没有本地副本，content 端点会退化为实时流式代理。
    """
    for i, item in enumerate(data):
        if not isinstance(item, dict):
            continue
        if i < len(files) and files[i]:
            continue                                  # b64 已经落过盘，无需再镜像
        u = item.get("url")
        if not (isinstance(u, str) and u.startswith(("http://", "https://"))):
            continue
        gw = signed_url(tid, i)
        item["url_gateway"] = gw
        item["url_origin"] = u
        if URL_MODE == "gateway":
            item["url"] = gw                           # 客户端一行都不用改，自动走网关
        if MIRROR_MODE == "off":
            continue
        try:
            path, nbytes, mime = _fetch_image(tid, i, u)
        except Exception as e:                        # noqa: BLE001 —— 镜像失败不能拖垮任务
            print(f"[imagetask] {tid} mirror#{i} failed: {e!r}", flush=True)
            continue
        files[i] = path
        item["bytes"] = nbytes
        item["mime_type"] = mime


def _upload_objects(tid: str, files: list[str | None]) -> list[str | None]:
    """把落盘图片上传对象存储（R2），成功即删本地文件并记下 object key（下标对齐）。

    没配 R2 直接返回全 None（行为与原来一致：本地落盘 + FileResponse）。
    上传失败**不影响任务成功**：本地文件保留，content 仍走 FileResponse。
    """
    objs: list[str | None] = [None] * len(files)
    if not objectstore.enabled():
        return objs
    pre = objectstore.prefix()
    for i, p in enumerate(files):
        if not p:
            continue
        ext = os.path.splitext(p)[1].lower() or ".png"
        mime = {".jpg": "image/jpeg", ".webp": "image/webp"}.get(ext, "image/png")
        key = f"{pre}{tid}/{i}{ext}"
        try:
            sid, key = objectstore.put_file(key, p, mime)
            nbytes = os.path.getsize(p)
        except Exception as e:                        # noqa: BLE001 —— 上传失败不能拖垮任务
            print(f"[imagetask] {tid} upload#{i} failed: {e!r}", flush=True)
            continue
        objs[i] = objectstore.make_ref(sid, key)
        files[i] = None
        try:
            os.remove(p)
        except OSError:
            pass
        print(f"[imagetask] {tid} #{i} → r2[{sid}]:{key} ({nbytes} B)", flush=True)
    return objs


def _apply_public_urls(data: list[dict], objects: list[str | None]) -> None:
    """bucket 绑了自定义域名时，把 `url` 换成 R2 公网直链（客户端直连 CF CDN，不占网关带宽）。

    签名直链仍保留在 `url_gateway`（对象还在时可用，作为兜底）；没配公网域名就什么都不改。
    """
    for i, ref in enumerate(objects):
        if not ref or i >= len(data) or not isinstance(data[i], dict):
            continue
        sid, key = objectstore.split_ref(ref)
        pu = objectstore.public_url(sid, key)
        if pu:
            data[i]["url"] = pu
            data[i]["url_r2"] = pu


def _stream_object(ref: str):
    """本地没副本时从对象存储流式取图（签名直链仍由网关出，客户端无感）。"""
    try:
        resp, client = objectstore.open_stream(ref)
    except Exception as e:                            # noqa: BLE001
        return JSONResponse({"error": {"message": f"对象存储取图失败：{e!r}",
                                       "type": "storage_error"}}, status_code=502)
    if resp.status_code >= 400:
        code = resp.status_code
        resp.close()
        client.close()
        return JSONResponse({"error": {"message": f"对象存储取图失败：HTTP {code}",
                                       "type": "storage_error"}}, status_code=502)

    def _gen():
        try:
            yield from resp.iter_bytes(65536)
        finally:
            resp.close()
            client.close()

    return StreamingResponse(_gen(), media_type=resp.headers.get("content-type") or "image/png")


def _stream_remote(url: str):
    """本地没有副本时的兜底：网关实时转发上游图（慢，但客户端至少能拿到）。"""
    import httpx

    client = httpx.Client(timeout=httpx.Timeout(120.0, connect=15.0), follow_redirects=True)
    resp = client.send(client.build_request("GET", url), stream=True)
    if resp.status_code >= 400:
        code = resp.status_code
        resp.close()
        client.close()
        return JSONResponse({"error": {"message": f"上游图片下载失败：HTTP {code}",
                                       "type": "upstream_error", "url": url}}, status_code=502)

    def _gen():
        try:
            yield from resp.iter_bytes(65536)
        finally:
            resp.close()
            client.close()

    return StreamingResponse(_gen(), media_type=resp.headers.get("content-type") or "image/png")


# ------------------------------------------------------------------ 生命周期

def _cleanup(force: bool = False) -> None:
    """惰性清理：完成任务超过 TTL 就删行 + 删落盘文件（最多每 5 分钟跑一次）。"""
    global _last_clean
    now = time.time()
    if not force and now - _last_clean < 300:
        return
    _last_clean = now
    cutoff = int(now - TASK_TTL)
    for r in store.rows("SELECT id, files, objects FROM image_tasks WHERE finish_at IS NOT NULL AND finish_at < ?",
                        (cutoff,)):
        for p in _safe_json(r.get("files")):
            if not p:
                continue                               # files 里非落盘项是 null 占位
            try:
                os.remove(p)
            except OSError:
                pass
        for k in _safe_json(r.get("objects")):
            if k:
                objectstore.delete(str(k))
    store.execute("DELETE FROM image_tasks WHERE finish_at IS NOT NULL AND finish_at < ?", (cutoff,))


def _safe_json(raw) -> list:
    try:
        v = json.loads(raw) if raw else []
        return v if isinstance(v, list) else []
    except Exception:                                  # noqa: BLE001
        return []


# ------------------------------------------------------------------ 提交

def submit(body: dict, access: dict | None, edit: bool):
    """创建任务并立即返回；真正的生图在后台线程里跑。"""
    from . import relay

    kind = (access or {}).get("kind")
    if kind != "token":
        # New API 走内部主密钥且是「同步转发 + 按次计费」，收到 task_id 会当失败/错账，
        # 所以异步只对「直连本网关、用访问令牌」的客户端开放。
        return JSONResponse({"error": {"message": "异步生图仅支持用本服务签发的访问令牌调用（Bearer sk-...）；"
                                                "内部主密钥/控制台会话请走同步接口",
                                       "type": "invalid_request_error"}}, status_code=400)

    model = (body.get("model") or "").strip()
    if not model:
        return JSONResponse({"error": {"message": "model is required", "type": "invalid_request_error"}},
                            status_code=400)
    if not relay.resolve_chain(model):
        return JSONResponse({"error": {"message": f"没有渠道实例支持模型 '{model}'",
                                       "type": "invalid_request_error"}}, status_code=404)

    tid = "imgtask_" + secrets.token_hex(10)
    tk_id = (access or {}).get("id")
    active = store.one("SELECT COUNT(*) n FROM image_tasks WHERE token_id IS ? "
                       "AND status IN ('queued','running')", (tk_id,)) or {}
    if (active.get("n") or 0) >= MAX_ACTIVE:
        return JSONResponse({"error": {"message": f"该令牌同时进行的生图任务已达上限（{MAX_ACTIVE}），"
                                                "等前面的任务完成再提交",
                                       "type": "rate_limit_error"}}, status_code=429)

    _cleanup()
    now = int(time.time())
    store.execute(
        "INSERT INTO image_tasks(id, token_id, token, model, edit, status, progress, submit_at, request_json)"
        " VALUES(?,?,?,?,?,?,?,?,?)",
        (tid, tk_id, (access or {}).get("name"), model, 1 if edit else 0, "queued", 0, now,
         json.dumps(utils.compact_b64(body), ensure_ascii=False)[:8000]))
    store.log_row("-", model, "/v1/images/async", 202, None, 0, None, body, None,
                  json.dumps({"task": tid, "queued": True, "edit": bool(edit)}, ensure_ascii=False),
                  kind="client", token=(access or {}).get("name"), token_id=tk_id)
    _ensure_workers()
    _Q.put((tid, dict(body), access, edit))

    resp = JSONResponse({"id": tid, "object": "image.task", "status": "queued", "progress": 0,
                         "model": model, "edit": bool(edit), "created_at": now,
                         "poll_url": f"/v1/images/tasks/{tid}"}, status_code=202)
    resp.headers["Location"] = f"/v1/images/tasks/{tid}"
    resp.headers["X-QLike-Task"] = tid
    return resp


# ------------------------------------------------------------------ 查询

def _visible(tid: str, access: dict | None) -> dict | None:
    row = store.one("SELECT * FROM image_tasks WHERE id=?", (tid,))
    if not row:
        return None
    if (access or {}).get("kind") == "token":
        if row.get("token_id") != (access or {}).get("id"):
            return None                              # 别人的任务：一律 404，别泄露存在性
    return row


def _view(row: dict) -> dict:
    status = row.get("status") or ""
    submit_at = row.get("submit_at") or 0
    finish_at = row.get("finish_at")
    end = finish_at or int(time.time())
    return {
        "id": row["id"],
        "object": "image.task",
        "status": status,
        "progress": row.get("progress") if row.get("progress") is not None else _STATUS_TEXT.get(status, 0),
        "model": row.get("model"),
        "provider": row.get("provider") or None,
        "edit": bool(row.get("edit")),
        "created_at": submit_at,
        "completed_at": finish_at,
        "elapsed_ms": int(max(0, end - submit_at) * 1000),
        "result": (json.loads(row.get("result") or "null") if status == "completed" else None),
        "error": row.get("error"),
    }


@router.get("/images/tasks/{task_id}")
def get_task(task_id: str, request: Request):
    from . import relay

    access, deny = relay._authorize(request)
    if deny:
        return deny
    row = _visible(task_id, access)
    if not row:
        return JSONResponse({"error": {"message": f"任务不存在或不属于当前令牌：{task_id}",
                                       "type": "invalid_request_error"}}, status_code=404)
    _cleanup()
    return _view(row)


@router.get("/images/tasks/{task_id}/content")
def get_content(task_id: str, request: Request, index: int = 0):
    from . import relay

    # 两条通路：① 签名直链（推荐，无鉴权头 → EdgeOne 可缓存、客户端不会 401）
    #          ② 访问令牌 / 控制台会话（老调用方式继续可用）
    signed_ok = _sig_ok(task_id, index, request.query_params.get("exp"), request.query_params.get("sig"))
    access: dict | None = None
    if not signed_ok:
        access, deny = relay._authorize(request)
        if deny:
            return deny
    row = _visible(task_id, access or {"kind": "sig"})
    if not row:
        return JSONResponse({"error": {"message": f"任务不存在或不属于当前令牌：{task_id}",
                                       "type": "invalid_request_error"}}, status_code=404)

    files = _safe_json(row.get("files"))
    path = files[index] if 0 <= index < len(files) else None
    if path and os.path.exists(path):
        ext = os.path.splitext(str(path))[1].lower()
        mime = {".jpg": "image/jpeg", ".webp": "image/webp"}.get(ext, "image/png")
        return FileResponse(str(path), media_type=mime)

    # 本地没副本 → 对象存储（R2）里的对象；再没有才退化为实时代理上游原图
    objects = _safe_json(row.get("objects"))
    obj_key = objects[index] if 0 <= index < len(objects) else None
    if obj_key and objectstore.enabled():
        _cleanup()
        return _stream_object(str(obj_key))

    # 本地没副本（镜像失败 / 被 TTL 清掉）→ 退化为实时代理上游原图；上游链接失效就 502
    payload: dict = {}
    try:
        payload = json.loads(row.get("result") or "{}") or {}
    except Exception:                                  # noqa: BLE001
        payload = {}
    data = payload.get("data") or []
    url = None
    if 0 <= index < len(data) and isinstance(data[index], dict):
        # 用**原链**：url 可能已被换成网关自己的签名地址，拿它代理会自己请求自己
        url = data[index].get("url_origin") or data[index].get("url")
    if (isinstance(url, str) and url.startswith(("http://", "https://"))
            and not url.startswith(PUBLIC_BASE)):
        _cleanup()
        return _stream_remote(url)
    return JSONResponse({"error": {"message": f"该任务没有第 {index} 张可取图片"
                                            + ("（上游图链已过期或任务已清理）" if data else "（任务没有结果）"),
                                   "type": "invalid_request_error"}}, status_code=404)


@router.delete("/images/tasks/{task_id}")
def delete_task(task_id: str, request: Request):
    from . import relay

    access, deny = relay._authorize(request)
    if deny:
        return deny
    row = _visible(task_id, access)
    if not row:
        return JSONResponse({"error": {"message": f"任务不存在或不属于当前令牌：{task_id}",
                                       "type": "invalid_request_error"}}, status_code=404)
    for p in _safe_json(row.get("files")):
        if not p:
            continue
        try:
            os.remove(p)
        except OSError:
            pass
    for k in _safe_json(row.get("objects")):
        if k:
            objectstore.delete(str(k))
    store.execute("DELETE FROM image_tasks WHERE id=?", (task_id,))
    return {"ok": True, "id": task_id}
