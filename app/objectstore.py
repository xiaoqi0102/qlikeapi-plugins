"""objectstore.py —— 对象存储后端（Cloudflare R2，S3 兼容，手写 SigV4，不引入 boto3）。

网关默认把图片落本机磁盘（`<DB目录>/task-images/`）；配了 R2 之后改成
「下载/解码 → 上传对象存储 → 删本地文件」，取图时再从对象存储流式回给客户端。
对外仍然是 `img.qlike.top` 的签名直链，客户端一行都不用改。

配置全部走环境变量（缺任一项即视为未启用，调用方自动退回本地磁盘）：

  QLIKEAPI_R2_ACCOUNT_ID   Cloudflare 账号 ID
  QLIKEAPI_R2_BUCKET       bucket 名
  QLIKEAPI_R2_ACCESS_KEY   R2 API Token 的 Access Key ID
  QLIKEAPI_R2_SECRET_KEY   Secret Access Key
  QLIKEAPI_R2_ENDPOINT     可选，默认 https://<account>.r2.cloudflarestorage.com
  QLIKEAPI_R2_PREFIX       可选，对象 key 前缀，默认 tasks/
  QLIKEAPI_R2_PUBLIC_BASE  可选，bucket 绑了自定义域名时的公网前缀（如 https://cdn.qlike.top）

⚠ R2 的 S3 凭据来自 Cloudflare API Token：Access Key ID = token 的 `id`，
  Secret Access Key = `sha256(token 的 value)`（Cloudflare 文档写法，不是面板里看到的明文串）。
"""
from __future__ import annotations

import datetime
import hashlib
import hmac
import os
from urllib.parse import quote, urlsplit

DEFAULT_PREFIX = "tasks/"
_TIMEOUT = 60.0


def cfg() -> dict | None:
    """读环境变量；没配齐返回 None（= 未启用）。每次现读，改 env 后重启即生效。"""
    aid = (os.getenv("QLIKEAPI_R2_ACCOUNT_ID") or "").strip()
    bucket = (os.getenv("QLIKEAPI_R2_BUCKET") or "").strip()
    ak = (os.getenv("QLIKEAPI_R2_ACCESS_KEY") or "").strip()
    sk = (os.getenv("QLIKEAPI_R2_SECRET_KEY") or "").strip()
    if not (aid and bucket and ak and sk):
        return None
    endpoint = (os.getenv("QLIKEAPI_R2_ENDPOINT") or f"https://{aid}.r2.cloudflarestorage.com").rstrip("/")
    prefix = (os.getenv("QLIKEAPI_R2_PREFIX") or DEFAULT_PREFIX).strip()
    if prefix and not prefix.endswith("/"):
        prefix += "/"
    return {
        "account_id": aid,
        "bucket": bucket,
        "access_key": ak,
        "secret_key": sk,
        "endpoint": endpoint,
        "prefix": prefix,
        "public_base": (os.getenv("QLIKEAPI_R2_PUBLIC_BASE") or "").rstrip("/"),
    }


def enabled() -> bool:
    return cfg() is not None


def prefix() -> str:
    c = cfg()
    return c["prefix"] if c else ""


def public_url(key: str) -> str:
    """bucket 绑了自定义域名时给公网直链；没绑返回空串（继续走网关签名直链）。"""
    c = cfg()
    if not c or not c["public_base"]:
        return ""
    return f"{c['public_base']}/{quote(key, safe='/-_.~')}"


def _sign_headers(method: str, key: str, body: bytes = b"", content_type: str = "",
                  now: datetime.datetime | None = None) -> dict[str, str]:
    """AWS SigV4（region=auto，service=s3）签名头。"""
    c = cfg()
    if not c:
        raise RuntimeError("R2 未配置")
    host = urlsplit(c["endpoint"]).netloc
    now = now or datetime.datetime.now(datetime.UTC)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    day = now.strftime("%Y%m%d")
    payload_hash = hashlib.sha256(body or b"").hexdigest()
    uri = "/" + quote(f"{c['bucket']}/{key.lstrip('/')}", safe="/-_.~")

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

    k = _h(_h(_h(_h(("AWS4" + c["secret_key"]).encode(), day), "auto"), "s3"), "aws4_request")
    sig = hmac.new(k, sts.encode(), hashlib.sha256).hexdigest()
    out = {
        "x-amz-content-sha256": payload_hash,
        "x-amz-date": amz_date,
        "Authorization": f"AWS4-HMAC-SHA256 Credential={c['access_key']}/{scope}, "
                         f"SignedHeaders={signed}, Signature={sig}",
    }
    if content_type:
        out["Content-Type"] = content_type
    return out


def _url(key: str) -> str:
    c = cfg()
    assert c
    return c["endpoint"] + "/" + quote(f"{c['bucket']}/{key.lstrip('/')}", safe="/-_.~")


def put_bytes(key: str, data: bytes, content_type: str = "application/octet-stream") -> int:
    """上传一段字节；成功返回字节数，失败抛异常（调用方决定是否降级）。"""
    import httpx

    with httpx.Client(timeout=httpx.Timeout(_TIMEOUT, connect=15.0)) as cli:
        r = cli.put(_url(key), content=data, headers=_sign_headers("PUT", key, data, content_type))
        if r.status_code >= 400:
            raise RuntimeError(f"R2 PUT {r.status_code}: {r.text[:200]}")
    return len(data)


def put_file(key: str, path: str, content_type: str = "application/octet-stream") -> int:
    with open(path, "rb") as f:
        return put_bytes(key, f.read(), content_type)


def delete(key: str) -> bool:
    """删对象（不存在也算成功：幂等，清理时不用先 head）。"""
    import httpx

    try:
        with httpx.Client(timeout=httpx.Timeout(30.0, connect=15.0)) as cli:
            r = cli.delete(_url(key), headers=_sign_headers("DELETE", key))
            return r.status_code < 400 or r.status_code == 404
    except Exception:                                  # noqa: BLE001 —— 清理失败不能拖垮调用方
        return False


def open_stream(key: str):
    """打开对象流：返回 (httpx.Response, httpx.Client)，调用方负责 close。"""
    import httpx

    cli = httpx.Client(timeout=httpx.Timeout(120.0, connect=15.0))
    req = cli.build_request("GET", _url(key), headers=_sign_headers("GET", key))
    resp = cli.send(req, stream=True)
    return resp, cli


def exists(key: str) -> bool:
    import httpx

    try:
        with httpx.Client(timeout=httpx.Timeout(20.0, connect=10.0)) as cli:
            r = cli.head(_url(key), headers=_sign_headers("HEAD", key))
            return r.status_code < 400
    except Exception:                                  # noqa: BLE001
        return False
