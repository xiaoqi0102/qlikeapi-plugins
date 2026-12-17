"""对象存储（R2）配置读取与 SigV4 签名（零网络）。"""
from __future__ import annotations

import datetime

from app import objectstore


def _env(monkeypatch):
    monkeypatch.setenv("QLIKEAPI_R2_ACCOUNT_ID", "acct-test")
    monkeypatch.setenv("QLIKEAPI_R2_BUCKET", "qlike-images")
    monkeypatch.setenv("QLIKEAPI_R2_ACCESS_KEY", "ak-test")
    monkeypatch.setenv("QLIKEAPI_R2_SECRET_KEY", "sk-test")


def test_disabled_when_env_missing(monkeypatch):
    for k in ("QLIKEAPI_R2_ACCOUNT_ID", "QLIKEAPI_R2_BUCKET",
              "QLIKEAPI_R2_ACCESS_KEY", "QLIKEAPI_R2_SECRET_KEY"):
        monkeypatch.delenv(k, raising=False)
    assert objectstore.cfg() is None and not objectstore.enabled()
    assert objectstore.prefix() == "" and objectstore.public_url("a/b.png") == ""


def test_cfg_defaults_and_prefix(monkeypatch):
    _env(monkeypatch)
    monkeypatch.delenv("QLIKEAPI_R2_PREFIX", raising=False)
    monkeypatch.delenv("QLIKEAPI_R2_ENDPOINT", raising=False)
    c = objectstore.cfg()
    assert objectstore.enabled()
    assert c["endpoint"] == "https://acct-test.r2.cloudflarestorage.com"
    assert objectstore.prefix() == "tasks/"
    monkeypatch.setenv("QLIKEAPI_R2_PREFIX", "img")
    assert objectstore.prefix() == "img/"
    monkeypatch.setenv("QLIKEAPI_R2_PUBLIC_BASE", "https://cdn.example.com/")
    assert objectstore.public_url("tasks/x.png") == "https://cdn.example.com/tasks/x.png"


def test_sigv4_headers_are_stable_and_sensitive(monkeypatch):
    _env(monkeypatch)
    now = datetime.datetime(2026, 12, 17, 12, 0, 0, tzinfo=datetime.UTC)
    h1 = objectstore._sign_headers("PUT", "tasks/x.png", b"hello", "image/png", now=now)
    h2 = objectstore._sign_headers("PUT", "tasks/x.png", b"hello", "image/png", now=now)
    assert h1 == h2
    auth = h1["Authorization"]
    assert auth.startswith("AWS4-HMAC-SHA256 Credential=ak-test/20261217/auto/s3/aws4_request")
    assert "SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date" in auth
    assert h1["x-amz-date"] == "20261217T120000Z"
    h3 = objectstore._sign_headers("PUT", "tasks/x.png", b"hello!", "image/png", now=now)
    assert h3["Authorization"] != auth                  # 正文变了签名必须变
    h4 = objectstore._sign_headers("GET", "tasks/x.png", b"", "", now=now)
    assert "content-type" not in h4 and h4["Authorization"] != auth


def test_media_r2_station_uploads_to_bucket_and_returns_public_url(monkeypatch):
    """素材中转：r2 站点直接 PUT 到自家 bucket（uploads/<日期>/<随机>.<ext>），返回公网直链。"""
    from app import media, objectstore

    _env(monkeypatch)
    monkeypatch.setenv("QLIKEAPI_R2_PUBLIC_BASE", "https://cdn.example.com")
    put: list[tuple[str, str]] = []
    monkeypatch.setattr(objectstore, "put_bytes",
                        lambda key, data, ctype="": put.append((key, ctype)) or len(data))
    url, exp = media._put_r2(b"hello", "image/png", "a.png", "image")
    assert url.startswith("https://cdn.example.com/uploads/") and url.endswith(".png")
    assert exp == ""
    assert put and put[0][1] == "image/png"
    assert put[0][0].startswith("uploads/") and put[0][0].endswith(".png")


def test_media_chain_prefers_r2_only_when_enabled(monkeypatch):
    from app import media

    _env(monkeypatch)
    cfg = {"enabled": True, "chain": list(media.DEFAULT_CHAIN), "hosts": {}}
    assert media.chain_for("image", cfg)[0] == "r2"
    for k in ("QLIKEAPI_R2_ACCOUNT_ID", "QLIKEAPI_R2_BUCKET",
              "QLIKEAPI_R2_ACCESS_KEY", "QLIKEAPI_R2_SECRET_KEY"):
        monkeypatch.delenv(k, raising=False)
    assert "r2" not in media.chain_for("image", cfg)
