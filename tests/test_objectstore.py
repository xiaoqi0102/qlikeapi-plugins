"""对象存储（R2）：配置读取、SigV4 签名、多存储轮询与故障切换（零网络）。"""
from __future__ import annotations

import datetime

import pytest

from app import objectstore


def _env(monkeypatch):
    monkeypatch.setenv("QLIKEAPI_R2_ACCOUNT_ID", "acct-test")
    monkeypatch.setenv("QLIKEAPI_R2_BUCKET", "qlike-images")
    monkeypatch.setenv("QLIKEAPI_R2_ACCESS_KEY", "ak-test")
    monkeypatch.setenv("QLIKEAPI_R2_SECRET_KEY", "sk-test")


def _store(sid, **kw):
    d = {"id": sid, "label": sid, "account_id": "a1", "bucket": "b1",
         "access_key": "ak", "secret_key": "sk", "public_base": "https://cdn.example.com"}
    d.update(kw)
    return d


def test_disabled_when_env_missing(monkeypatch):
    for k in ("QLIKEAPI_R2_ACCOUNT_ID", "QLIKEAPI_R2_BUCKET",
              "QLIKEAPI_R2_ACCESS_KEY", "QLIKEAPI_R2_SECRET_KEY"):
        monkeypatch.delenv(k, raising=False)
    assert objectstore.cfg() is None and not objectstore.enabled()
    assert objectstore.prefix() == "" and objectstore.public_url(None, "a/b.png") == ""


def test_cfg_defaults_and_prefix(monkeypatch):
    _env(monkeypatch)
    monkeypatch.delenv("QLIKEAPI_R2_PREFIX", raising=False)
    monkeypatch.delenv("QLIKEAPI_R2_ENDPOINT", raising=False)
    c = objectstore.cfg()
    assert objectstore.enabled() and c["id"] == "env"
    assert c["endpoint"] == "https://acct-test.r2.cloudflarestorage.com"
    assert objectstore.prefix() == "tasks/"
    monkeypatch.setenv("QLIKEAPI_R2_PREFIX", "img")
    assert objectstore.prefix() == "img/"
    monkeypatch.setenv("QLIKEAPI_R2_PUBLIC_BASE", "https://cdn.example.com/")
    assert objectstore.public_url("env", "tasks/x.png") == "https://cdn.example.com/tasks/x.png"


def test_sigv4_headers_are_stable_and_sensitive(monkeypatch):
    _env(monkeypatch)
    s = objectstore.cfg()
    now = datetime.datetime(2026, 12, 17, 12, 0, 0, tzinfo=datetime.UTC)
    h1 = objectstore._sign_headers(s, "PUT", "tasks/x.png", b"hello", "image/png", now=now)
    h2 = objectstore._sign_headers(s, "PUT", "tasks/x.png", b"hello", "image/png", now=now)
    assert h1 == h2
    auth = h1["Authorization"]
    assert auth.startswith("AWS4-HMAC-SHA256 Credential=ak-test/20261217/auto/s3/aws4_request")
    assert "SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date" in auth
    assert h1["x-amz-date"] == "20261217T120000Z"
    h3 = objectstore._sign_headers(s, "PUT", "tasks/x.png", b"hello!", "image/png", now=now)
    assert h3["Authorization"] != auth                  # 正文变了签名必须变
    h4 = objectstore._sign_headers(s, "GET", "tasks/x.png", b"", "", now=now)
    assert "content-type" not in h4 and h4["Authorization"] != auth


def test_ref_roundtrip_and_legacy():
    ref = objectstore.make_ref("r2a", "tasks/t1/0.png")
    assert ref == "r2a|tasks/t1/0.png"
    assert objectstore.split_ref(ref) == ("r2a", "tasks/t1/0.png")
    assert objectstore.split_ref("tasks/old/0.png") == (None, "tasks/old/0.png")


def test_save_stores_encrypts_secret_and_masks(db):
    objectstore.save_stores([
        {"id": "r2a", "label": "账号 A", "account_id": "a1", "bucket": "b1",
         "access_key": "AK1", "secret_key": "SK1", "public_base": "https://a.example.com"},
    ])
    raw = db.get_settings("storage")["stores"]
    assert raw[0]["secret_key"].startswith("enc:v1:") and "SK1" not in raw[0]["secret_key"]
    st = objectstore.stores()
    assert st[0]["secret_key"] == "SK1" and st[0]["id"] == "r2a"
    masked = objectstore.mask_store(st[0])
    assert "secret_key" not in masked and masked["secret_set"] and masked["complete"]
    # 留空密钥 = 保持原值
    objectstore.save_stores([{**masked, "label": "改名", "secret_key": ""}])
    assert objectstore.stores()[0]["secret_key"] == "SK1"
    assert objectstore.stores()[0]["label"] == "改名"


def test_round_robin_and_failover(db, monkeypatch):
    objectstore.save_stores([_store("r2a"), _store("r2b"), _store("r2c", enabled=False)])
    calls = []
    monkeypatch.setattr(objectstore, "_put_one",
                        lambda s, k, d, c: calls.append(s["id"]) or len(d))
    picks = [objectstore.put_bytes("k", b"x")[0] for _ in range(4)]
    assert set(picks) == {"r2a", "r2b"} and picks.count("r2a") == 2
    assert "r2c" not in picks                            # 停用的不参与

    # 第一家失败 → 自动换下一家
    def boom(s, k, d, c):
        if s["id"] == "r2a":
            raise RuntimeError("HTTP 500")
        calls.append(s["id"])
        return len(d)

    monkeypatch.setattr(objectstore, "_put_one", boom)
    sid, key = objectstore.put_bytes("k2", b"x")
    assert sid == "r2b" and key == "k2"


def test_put_bytes_raises_when_all_fail(db, monkeypatch):
    objectstore.save_stores([_store("r2a")])
    monkeypatch.setattr(objectstore, "_put_one",
                        lambda s, k, d, c: (_ for _ in ()).throw(RuntimeError("HTTP 500")))
    with pytest.raises(RuntimeError, match="r2a"):
        objectstore.put_bytes("k", b"x")


def test_media_r2_station_uploads_to_bucket_and_returns_public_url(monkeypatch):
    """素材中转：r2 站点直接 PUT 到自家 bucket（uploads/<日期>/<随机>.<ext>），返回公网直链。"""
    from app import media

    _env(monkeypatch)
    monkeypatch.setenv("QLIKEAPI_R2_PUBLIC_BASE", "https://cdn.example.com")
    put: list[tuple[str, str]] = []
    monkeypatch.setattr(objectstore, "put_bytes",
                        lambda key, data, ctype="": put.append((key, ctype)) or ("env", key))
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


def test_storage_api_roundtrip(login):
    """控制台 API：保存两个存储 → 读回掩码（不回明文密钥）→ 删除一个。"""
    c = login
    r = c.post("/api/settings/storage", json={"stores": [
        {"id": "r2a", "label": "账号 A", "account_id": "a1", "bucket": "b1",
         "access_key": "AK1", "secret_key": "SK1", "public_base": "https://a.example.com"},
        {"id": "r2b", "label": "账号 B", "account_id": "a2", "bucket": "b2",
         "access_key": "AK2", "secret_key": "SK2"},
    ]})
    assert r.status_code == 200, r.text
    d = r.json()
    assert [s["id"] for s in d["stores"]] == ["r2a", "r2b"]
    assert all("secret_key" not in s and s["secret_set"] for s in d["stores"])
    assert "SK1" not in r.text and "SK2" not in r.text
    assert d["enabled"] and not d["using_env"]

    r2 = c.post("/api/settings/storage", json={"stores": d["stores"][:1]})
    assert [s["id"] for s in r2.json()["stores"]] == ["r2a"]
    assert c.get("/api/settings/storage").json()["stores"][0]["label"] == "账号 A"
