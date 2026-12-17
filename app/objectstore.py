"""objectstore.py —— 对象存储后端（Cloudflare R2，S3 兼容，手写 SigV4，不引入 boto3）。

支持**多个** R2 存储（多账号 / 多桶）聚合使用：

  · 配置存库：`settings` 表 scope=`storage`，形如 `{"stores": [{...}, {...}]}`；
    控制台「存储」页（/api/settings/storage）可增删改。库里没配置时回退到环境变量那一条：
      QLIKEAPI_R2_ACCOUNT_ID / QLIKEAPI_R2_BUCKET / QLIKEAPI_R2_ACCESS_KEY / QLIKEAPI_R2_SECRET_KEY
      （可选 QLIKEAPI_R2_ENDPOINT / QLIKEAPI_R2_PREFIX / QLIKEAPI_R2_PUBLIC_BASE）
  · 上传在启用中的存储之间**轮询**（round-robin），某家失败自动换下一家；
  · 对象引用写成 `store_id|object_key`，读取 / 删除按 store_id 找回对应存储
    （兼容老数据：没有 `|` 的引用当作「当前第一个启用的存储」）。

单个存储的字段：
  id / label / account_id / bucket / access_key / secret_key(库内加密) /
  endpoint(默认 https://<account>.r2.cloudflarestorage.com) / prefix(默认 tasks/) /
  public_base(绑了自定义域名时的公网前缀，如 https://cdn.example.com) / enabled

⚠ R2 的 S3 凭据来自 Cloudflare API Token：Access Key ID = token 的 `id`，
  Secret Access Key = `sha256(token 的 value)`（Cloudflare 文档写法，不是面板里看到的明文串）。
"""
from __future__ import annotations

import datetime
import hashlib
import hmac
import json
import os
import re
import secrets
import threading
from urllib.parse import quote, urlsplit

SCOPE = "storage"
DEFAULT_PREFIX = "tasks/"
_TIMEOUT = 60.0

_RR = 0
_RR_LOCK = threading.Lock()

_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,23}$")


# ------------------------------------------------------------------ 配置

def _norm(s: dict) -> dict:
    """补默认值、去掉首尾空格。secret_key 传进来应是明文。"""
    aid = str(s.get("account_id") or "").strip()
    prefix = str(s.get("prefix") or DEFAULT_PREFIX).strip()
    if prefix and not prefix.endswith("/"):
        prefix += "/"
    sid = str(s.get("id") or "").strip().lower()
    if not _ID_RE.match(sid):
        sid = "r2-" + secrets.token_hex(3)
    return {
        "id": sid,
        "label": str(s.get("label") or sid).strip()[:60],
        "account_id": aid,
        "bucket": str(s.get("bucket") or "").strip(),
        "access_key": str(s.get("access_key") or "").strip(),
        "secret_key": str(s.get("secret_key") or "").strip(),
        "endpoint": (str(s.get("endpoint") or "").strip()
                     or (f"https://{aid}.r2.cloudflarestorage.com" if aid else "")).rstrip("/"),
        "prefix": prefix,
        "public_base": str(s.get("public_base") or "").strip().rstrip("/"),
        "enabled": bool(s.get("enabled", True)),
    }


def _env_store() -> dict | None:
    """环境变量那一条（库里没配 stores 时的兜底）。"""
    aid = (os.getenv("QLIKEAPI_R2_ACCOUNT_ID") or "").strip()
    bucket = (os.getenv("QLIKEAPI_R2_BUCKET") or "").strip()
    ak = (os.getenv("QLIKEAPI_R2_ACCESS_KEY") or "").strip()
    sk = (os.getenv("QLIKEAPI_R2_SECRET_KEY") or "").strip()
    if not (aid and bucket and ak and sk):
        return None
    return _norm({
        "id": "env", "label": "环境变量配置",
        "account_id": aid, "bucket": bucket, "access_key": ak, "secret_key": sk,
        "endpoint": os.getenv("QLIKEAPI_R2_ENDPOINT") or "",
        "prefix": os.getenv("QLIKEAPI_R2_PREFIX") or DEFAULT_PREFIX,
        "public_base": os.getenv("QLIKEAPI_R2_PUBLIC_BASE") or "",
        "enabled": True,
    })


def raw_stores() -> list[dict]:
    """库里配置的存储列表（secret_key 已解密，明文，只在内存用）。"""
    from . import crypto, store

    try:
        raw = store.get_settings(SCOPE) or {}
    except Exception:                                   # noqa: BLE001 —— 库还没初始化时按「没配」处理
        raw = {}
    lst = raw.get("stores")
    if not isinstance(lst, list) or not lst:
        env = _env_store()
        return [env] if env else []
    out: list[dict] = []
    for item in lst:
        if not isinstance(item, dict):
            continue
        d = dict(item)
        d["secret_key"] = crypto.decrypt(d.get("secret_key")) or ""
        out.append(_norm(d))
    return out


def stores(enabled_only: bool = True) -> list[dict]:
    return [s for s in raw_stores() if s.get("enabled") or not enabled_only]


def enabled() -> bool:
    return bool(stores())


def cfg() -> dict | None:
    """第一个启用的存储（兼容老调用方）。"""
    st = stores()
    return st[0] if st else None


def prefix() -> str:
    c = cfg()
    return c["prefix"] if c else ""


def save_stores(items: list[dict]) -> list[dict]:
    """写回库里（secret_key 加密；留空=保持原值，传 __clear__ 才清空）。"""
    from . import crypto, store

    old = {s["id"]: s for s in raw_stores()}
    out: list[dict] = []
    used: set[str] = set()
    for it in items or []:
        if not isinstance(it, dict):
            continue
        sid = str(it.get("id") or "").strip().lower()
        if not _ID_RE.match(sid) or sid in used:
            sid = "r2-" + secrets.token_hex(3)
        used.add(sid)
        prev = old.get(sid) or {}
        sk = it.get("secret_key")
        if sk is None or (isinstance(sk, str) and not sk.strip()):
            sk = prev.get("secret_key") or ""               # 留空 = 不改
        elif sk == "__clear__":
            sk = ""
        d = _norm({**it, "id": sid, "secret_key": sk})
        d["secret_key"] = crypto.encrypt(d["secret_key"]) if d["secret_key"] else ""
        out.append(d)
    store.set_settings(SCOPE, {"stores": out})
    return raw_stores()


def mask_store(s: dict) -> dict:
    """给前端的视图：密钥只回掩码 + 是否已配置。"""
    from . import store as _store

    d = {k: v for k, v in s.items() if k != "secret_key"}
    d["secret_set"] = bool(s.get("secret_key"))
    d["secret_masked"] = _store.mask(s["secret_key"]) if s.get("secret_key") else ""
    d["access_key_masked"] = _store.mask(s["access_key"]) if s.get("access_key") else ""
    d["complete"] = all(s.get(k) for k in ("account_id", "bucket", "access_key", "secret_key"))
    return d


# ------------------------------------------------------------------ 对象引用

def make_ref(store_id: str, key: str) -> str:
    return f"{store_id}|{key}"


def split_ref(ref: str) -> tuple[str | None, str]:
    ref = str(ref or "")
    if "|" in ref:
        sid, key = ref.split("|", 1)
        return sid or None, key
    return None, ref                                    # 老数据：没有 store_id


def _store_of(store_id: str | None) -> dict | None:
    st = raw_stores()
    if store_id:
        for s in st:
            if s["id"] == store_id:
                return s
        return None
    return next((s for s in st if s.get("enabled")), None)


# ------------------------------------------------------------------ 签名 / 请求

def _sign_headers(s: dict, method: str, key: str, body: bytes = b"", content_type: str = "",
                  now: datetime.datetime | None = None) -> dict[str, str]:
    """AWS SigV4（region=auto，service=s3）签名头。"""
    if not s.get("account_id") or not s.get("bucket"):
        raise RuntimeError("存储配置不完整（缺 account_id / bucket）")
    host = urlsplit(s["endpoint"]).netloc
    now = now or datetime.datetime.now(datetime.UTC)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    day = now.strftime("%Y%m%d")
    payload_hash = hashlib.sha256(body or b"").hexdigest()
    uri = "/" + quote(f"{s['bucket']}/{key.lstrip('/')}", safe="/-_.~")

    hdrs = {"host": host, "x-amz-content-sha256": payload_hash, "x-amz-date": amz_date}
    if content_type:
        hdrs["content-type"] = content_type
    names = sorted(hdrs)
    canonical = "".join(f"{n}:{hdrs[n]}\n" for n in names)
    signed = ";".join(names)
    creq = "\n".join([method, uri, "", canonical, signed, payload_hash])
    scope = f"{day}/auto/s3/aws4_request"
    sts = "\n".join(["AWS4-HMAC-SHA256", amz_date, scope,
                     hashlib.sha256(creq.encode()).hexdigest()])

    def _h(k: bytes, m: str) -> bytes:
        return hmac.new(k, m.encode(), hashlib.sha256).digest()

    k = _h(_h(_h(_h(("AWS4" + s["secret_key"]).encode(), day), "auto"), "s3"), "aws4_request")
    sig = hmac.new(k, sts.encode(), hashlib.sha256).hexdigest()
    out = {
        "x-amz-content-sha256": payload_hash,
        "x-amz-date": amz_date,
        "Authorization": f"AWS4-HMAC-SHA256 Credential={s['access_key']}/{scope}, "
                         f"SignedHeaders={signed}, Signature={sig}",
    }
    if content_type:
        out["Content-Type"] = content_type
    return out


def _url(s: dict, key: str) -> str:
    return s["endpoint"] + "/" + quote(f"{s['bucket']}/{key.lstrip('/')}", safe="/-_.~")


def public_url(store_id: str | None, key: str) -> str:
    """该存储绑了自定义域名时给公网直链；没绑返回空串（继续走网关签名直链）。"""
    s = _store_of(store_id)
    if not s or not s.get("public_base"):
        return ""
    return f"{s['public_base']}/{quote(key.lstrip('/'), safe='/-_.~')}"


def _candidates() -> list[dict]:
    """本次上传的候选顺序：从轮询指针开始绕一圈。"""
    global _RR
    st = stores()
    if not st:
        return []
    with _RR_LOCK:
        start = _RR % len(st)
        _RR += 1
    return st[start:] + st[:start]


def _put_one(s: dict, key: str, data: bytes, content_type: str) -> int:
    import httpx

    with httpx.Client(timeout=httpx.Timeout(_TIMEOUT, connect=15.0)) as cli:
        r = cli.put(_url(s, key), content=data,
                    headers=_sign_headers(s, "PUT", key, data, content_type))
        if r.status_code >= 400:
            raise RuntimeError(f"HTTP {r.status_code} {r.text[:160]}")
    return len(data)


def put_bytes(key: str, data: bytes, content_type: str = "application/octet-stream") -> tuple[str, str]:
    """上传字节：在启用中的存储之间轮询，失败自动换下一家。返回 (store_id, key)。"""
    cands = _candidates()
    if not cands:
        raise RuntimeError("对象存储未配置")
    errs: list[str] = []
    for s in cands:
        if not (s.get("account_id") and s.get("bucket") and s.get("access_key") and s.get("secret_key")):
            errs.append(f"{s['id']}: 配置不完整")
            continue
        try:
            _put_one(s, key, data, content_type)
            return s["id"], key
        except Exception as e:                          # noqa: BLE001 —— 换下一家
            errs.append(f"{s['id']}: {e}")
    raise RuntimeError("；".join(errs) or "对象存储上传失败")


def put_file(key: str, path: str, content_type: str = "application/octet-stream") -> tuple[str, str]:
    with open(path, "rb") as f:
        return put_bytes(key, f.read(), content_type)


def delete(ref: str) -> bool:
    """按对象引用删除（幂等：不存在也算成功）。"""
    import httpx

    sid, key = split_ref(ref)
    s = _store_of(sid)
    if not s or not key:
        return False
    try:
        with httpx.Client(timeout=httpx.Timeout(30.0, connect=15.0)) as cli:
            r = cli.delete(_url(s, key), headers=_sign_headers(s, "DELETE", key))
            return r.status_code < 400 or r.status_code == 404
    except Exception:                                   # noqa: BLE001 —— 清理失败不能拖垮调用方
        return False


def open_stream(ref: str):
    """打开对象流：返回 (httpx.Response, httpx.Client)，调用方负责 close。"""
    import httpx

    sid, key = split_ref(ref)
    s = _store_of(sid)
    if not s:
        raise RuntimeError(f"对象存储不存在：{sid or '(默认)'}")
    cli = httpx.Client(timeout=httpx.Timeout(120.0, connect=15.0))
    req = cli.build_request("GET", _url(s, key), headers=_sign_headers(s, "GET", key))
    resp = cli.send(req, stream=True)
    return resp, cli


def exists(ref: str) -> bool:
    import httpx

    sid, key = split_ref(ref)
    s = _store_of(sid)
    if not s:
        return False
    try:
        with httpx.Client(timeout=httpx.Timeout(20.0, connect=10.0)) as cli:
            r = cli.head(_url(s, key), headers=_sign_headers(s, "HEAD", key))
            return r.status_code < 400
    except Exception:                                   # noqa: BLE001
        return False


def probe(s: dict) -> dict:
    """连通性自检（不落业务数据）：PUT → GET → DELETE 一个探针对象。"""
    d = _norm(s)
    key = f"{d['prefix']}_probe/{secrets.token_hex(6)}.txt"
    payload = b"qlikeapi-r2-probe"
    t0 = datetime.datetime.now(datetime.UTC)
    _put_one(d, key, payload, "text/plain")
    ok_get = False
    resp, cli = open_stream(make_ref(d["id"], key))
    try:
        got = resp.read()
        ok_get = resp.status_code == 200 and got == payload
    finally:
        resp.close()
        cli.close()
    deleted = delete(make_ref(d["id"], key))
    return {"ok": bool(ok_get and deleted), "key": key, "get": ok_get, "delete": deleted,
            "ms": int((datetime.datetime.now(datetime.UTC) - t0).total_seconds() * 1000),
            "public_url": public_url(d["id"], key)}


def stats() -> dict:
    """粗粒度用量（给控制台展示）：最近 3 天各存储的对象数 / 字节数。"""
    import time

    from . import store as _store

    out: dict[str, dict] = {s["id"]: {"objects": 0, "bytes": 0} for s in raw_stores()}
    now = int(time.time())
    for r in _store.rows("SELECT objects, result FROM image_tasks"
                         " WHERE finish_at IS NOT NULL AND finish_at > ?", (now - 3 * 86400,)):
        try:
            objs = json.loads(r.get("objects") or "[]") or []
        except Exception:                               # noqa: BLE001
            objs = []
        try:
            data = (json.loads(r.get("result") or "{}") or {}).get("data") or []
            sizes = [int((d or {}).get("bytes") or 0) for d in data]
        except Exception:                               # noqa: BLE001
            sizes = []
        for i, ref in enumerate(objs):
            if not ref:
                continue
            sid = split_ref(ref)[0] or "env"
            if sid in out:
                out[sid]["objects"] += 1
                out[sid]["bytes"] += sizes[i] if i < len(sizes) else 0
    return out
