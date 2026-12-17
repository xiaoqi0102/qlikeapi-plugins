"""异步生图任务面：提交 → 轮询 → 取结果（全部零成本，上游一律被 mock）。"""
from __future__ import annotations

import json
import time
from pathlib import Path

import pytest
from fastapi.responses import JSONResponse

from app import store

MASTER = {"x-qlikeapi-token": "unit-test-master-token"}
PNG_B64 = ("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAF"
           "BQIAX8jx0gAAAABJRU5ErkJggg==")


@pytest.fixture(autouse=True)
def no_real_mirror(monkeypatch):
    """默认禁止真实镜像下载（零网络）：需要镜像的用例自己再 monkeypatch 覆盖 _fetch_image。"""
    from app import imagetasks

    monkeypatch.setattr(imagetasks, "_fetch_image",
                        lambda tid, i, url: (_ for _ in ()).throw(RuntimeError("no network in tests")))


@pytest.fixture()
def token(db):
    tid = store.save_token({"name": "异步测试", "token": "sk-test-async-0001"})
    return db.one("SELECT * FROM tokens WHERE id=?", (tid,))


def _hdr(tok):
    return {"Authorization": f"Bearer {tok['token']}"}


def _wait(tid, timeout=6.0):
    t0 = time.time()
    while time.time() - t0 < timeout:
        row = store.one("SELECT * FROM image_tasks WHERE id=?", (tid,))
        if row and row["status"] in ("completed", "failed"):
            return row
        time.sleep(0.05)
    raise AssertionError("任务未在超时内完成：%r" % (store.one("SELECT * FROM image_tasks WHERE id=?", (tid,)),))


# ------------------------------------------------------------------ 入口限制

def test_async_rejected_for_master_key(client, make_provider):
    """New API 走内部主密钥 + 同步计费，收到 task_id 会错账 → 明确拒绝，不让它误用。"""
    make_provider(key="a", priority=20, model_map={"gpt-image-2": "gpt-image-2"})
    r = client.post("/v1/images/generations",
                    json={"model": "gpt-image-2", "prompt": "x", "async": True}, headers=MASTER)
    assert r.status_code == 400
    assert "访问令牌" in r.json()["error"]["message"]


def test_async_unknown_model_is_404(client, token):
    r = client.post("/v1/images/generations",
                    json={"model": "no-such-model", "prompt": "x", "async": True}, headers=_hdr(token))
    assert r.status_code == 404


# ------------------------------------------------------------------ 主流程

def test_async_submit_then_complete(client, token, make_provider, fake_upstream):
    make_provider(key="a", priority=20, model_map={"gpt-image-2": "gpt-image-2"})
    fake_upstream(200, {"data": [{"url": "https://k.example.com/1.png"}]}, '{"data":[]}')

    r = client.post("/v1/images/generations",
                    json={"model": "gpt-image-2", "prompt": "x", "async": True}, headers=_hdr(token))
    assert r.status_code == 202, r.text
    body = r.json()
    assert body["status"] == "queued" and body["id"].startswith("imgtask_")
    assert r.headers["X-QLike-Task"] == body["id"]

    row = _wait(body["id"])
    assert row["status"] == "completed", row
    result = store.one("SELECT result FROM image_tasks WHERE id=?", (body["id"],))
    assert "https://k.example.com/1.png" in (result or {}).get("result", "")

    poll = client.get(f"/v1/images/tasks/{body['id']}", headers=_hdr(token))
    assert poll.status_code == 200
    d = poll.json()
    assert d["status"] == "completed" and d["progress"] == 100
    assert d["result"]["data"][0]["url_origin"] == "https://k.example.com/1.png"
    assert d["elapsed_ms"] >= 0 and d["completed_at"]


def test_async_query_flag_and_header_equivalent(client, token, make_provider, fake_upstream):
    """?async=1 与 X-QLike-Async 头跟 body 里的 async 等价。"""
    make_provider(key="a", priority=20, model_map={"gpt-image-2": "gpt-image-2"})
    fake_upstream(200, {"data": [{"url": "https://k.example.com/2.png"}]}, '{"data":[]}')
    r = client.post("/v1/images/generations?async=1",
                    json={"model": "gpt-image-2", "prompt": "x"}, headers=_hdr(token))
    assert r.status_code == 202
    h = dict(_hdr(token), **{"X-QLike-Async": "1"})
    r2 = client.post("/v1/images/generations", json={"model": "gpt-image-2", "prompt": "x"}, headers=h)
    assert r2.status_code == 202


def test_async_failure_is_recorded_not_swallowed(client, token, make_provider, fake_upstream):
    """上游 400（请求本身的问题，不降级）→ 任务 failed，error 原文透传。"""
    make_provider(key="a", priority=20, model_map={"gpt-image-2": "gpt-image-2"})
    fake_upstream(400, {"error": {"message": "bad prompt"}}, '{"error":{"message":"bad prompt"}}')
    r = client.post("/v1/images/generations",
                    json={"model": "gpt-image-2", "prompt": "x", "async": True}, headers=_hdr(token))
    assert r.status_code == 202
    row = _wait(r.json()["id"])
    assert row["status"] == "failed" and "bad prompt" in (row["error"] or "")
    poll = client.get(f"/v1/images/tasks/{r.json()['id']}", headers=_hdr(token))
    assert poll.json()["status"] == "failed" and poll.json()["result"] is None


def test_async_b64_result_is_persisted_and_served(client, token, make_provider, fake_upstream, tmp_path):
    """上游只回 b64 → 落盘成本地文件，任务里给可取图的 URL，content 端点回真字节。"""
    make_provider(key="a", priority=20, model_map={"gpt-image-2": "gpt-image-2"})
    fake_upstream(200, {"data": [{"b64_json": PNG_B64}]}, '{"data":[]}')
    r = client.post("/v1/images/generations",
                    json={"model": "gpt-image-2", "prompt": "x", "async": True}, headers=_hdr(token))
    tid = r.json()["id"]
    row = _wait(tid)
    assert row["status"] == "completed"

    d = client.get(f"/v1/images/tasks/{tid}", headers=_hdr(token)).json()
    item = d["result"]["data"][0]
    assert "b64_json" not in item
    assert f"/v1/images/tasks/{tid}/content?index=0" in item["url"]
    assert "sig=" in item["url"]          # 签名直链：下载不用带 Bearer

    c = client.get(f"/v1/images/tasks/{tid}/content?index=0", headers=_hdr(token))
    assert c.status_code == 200 and c.headers["content-type"].startswith("image/")
    assert len(c.content) > 50


def test_async_task_is_scoped_to_token(client, token, make_provider, fake_upstream):
    """别的令牌拿不到这个任务号（一律 404，不泄露存在性）。"""
    make_provider(key="a", priority=20, model_map={"gpt-image-2": "gpt-image-2"})
    fake_upstream(200, {"data": [{"url": "https://k.example.com/3.png"}]}, '{"data":[]}')
    r = client.post("/v1/images/generations",
                    json={"model": "gpt-image-2", "prompt": "x", "async": True}, headers=_hdr(token))
    tid = r.json()["id"]
    _wait(tid)

    other = store.save_token({"name": "别人", "token": "sk-test-async-0002"})
    orow = store.one("SELECT token FROM tokens WHERE id=?", (other,))
    nope = client.get(f"/v1/images/tasks/{tid}", headers={"Authorization": f"Bearer {orow['token']}"})
    assert nope.status_code == 404
    assert client.get(f"/v1/images/tasks/{tid}", headers=_hdr(token)).status_code == 200
    assert client.get("/v1/images/tasks/imgtask_不存在", headers=_hdr(token)).status_code == 404


def test_async_delete_removes_task(client, token, make_provider, fake_upstream):
    make_provider(key="a", priority=20, model_map={"gpt-image-2": "gpt-image-2"})
    fake_upstream(200, {"data": [{"url": "https://k.example.com/4.png"}]}, '{"data":[]}')
    r = client.post("/v1/images/generations",
                    json={"model": "gpt-image-2", "prompt": "x", "async": True}, headers=_hdr(token))
    tid = r.json()["id"]
    _wait(tid)
    assert client.delete(f"/v1/images/tasks/{tid}", headers=_hdr(token)).json()["ok"] is True
    assert client.get(f"/v1/images/tasks/{tid}", headers=_hdr(token)).status_code == 404


def test_sync_path_ignores_async_false_and_strips_field(client, make_provider, fake_upstream):
    """同步调用不受影响：async=false 照旧同步出图，且 async 字段不会被发给上游。"""
    make_provider(key="a", priority=20, model_map={"gpt-image-2": "gpt-image-2"})
    calls = fake_upstream(200, {"data": [{"url": "https://k.example.com/5.png"}]}, '{"data":[]}')
    r = client.post("/v1/images/generations",
                    json={"model": "gpt-image-2", "prompt": "x", "async": False}, headers=MASTER)
    assert r.status_code == 200 and r.json()["data"][0]["url"].endswith("5.png")
    assert calls and "async" not in (calls[0]["body"] or {})


def test_async_active_limit_per_token(client, token, make_provider, monkeypatch):
    """单令牌同时挂着的任务有上限，超了立刻 429（不无限堆积后台线程）。"""
    from app import imagetasks

    make_provider(key="a", priority=20, model_map={"gpt-image-2": "gpt-image-2"})
    monkeypatch.setattr(imagetasks, "MAX_ACTIVE", 1)
    # 造一个「正在跑」的占位任务，避免依赖真实耗时
    store.execute("INSERT INTO image_tasks(id, token_id, token, model, status, submit_at)"
                  " VALUES('imgtask_busy', ?, '异步测试', 'gpt-image-2', 'running', ?)",
                  (token["id"], int(time.time())))
    r = client.post("/v1/images/generations",
                    json={"model": "gpt-image-2", "prompt": "x", "async": True}, headers=_hdr(token))
    assert r.status_code == 429


PNG_RAW = b"\x89PNG\r\n\x1a\n" + b"0" * 128


def _fake_fetch(tmp_dir):
    """替身：镜像下载不打真网络，直接写一张小 PNG 到本地。"""
    def _fetch(tid, index, url):
        p = tmp_dir / f"{tid}-{index}.png"
        p.write_bytes(PNG_RAW)
        return str(p), len(PNG_RAW), "image/png"
    return _fetch


def test_async_url_result_is_mirrored_and_served_without_bearer(
        client, token, make_provider, fake_upstream, tmp_path, monkeypatch):
    """上游给 url → 网关镜像到本机，结果给签名直链，客户端不带 Bearer 也能下（走 EdgeOne）。"""
    from app import imagetasks

    make_provider(key="a", priority=20, model_map={"gpt-image-2": "gpt-image-2"})
    fake_upstream(200, {"data": [{"url": "https://k.example.com/6.png"}]}, '{"data":[]}')
    monkeypatch.setattr(imagetasks, "_fetch_image", _fake_fetch(tmp_path))

    r = client.post("/v1/images/generations",
                    json={"model": "gpt-image-2", "prompt": "x", "async": True}, headers=_hdr(token))
    tid = r.json()["id"]
    row = _wait(tid)
    assert row["status"] == "completed" and row["files"]

    d = client.get(f"/v1/images/tasks/{tid}", headers=_hdr(token)).json()
    item = d["result"]["data"][0]
    assert item["url_origin"] == "https://k.example.com/6.png"   # 原链保留在 url_origin
    assert item["url"] == item["url_gateway"]                    # 默认 url 已指向网关
    assert "sig=" in item["url_gateway"] and item["bytes"] == len(PNG_RAW)

    # 关键：用签名直链、不带任何鉴权头
    gw = item["url_gateway"].split("?", 1)[1]
    c = client.get(f"/v1/images/tasks/{tid}/content?{gw}")
    assert c.status_code == 200 and c.headers["content-type"].startswith("image/")
    assert c.content[:4] == b"\x89PNG"


def test_content_proxy_fallback_when_mirror_failed(
        client, token, make_provider, fake_upstream, monkeypatch):
    """镜像失败 → 任务仍成功，content 退化为网关实时转发上游图。"""
    from app import imagetasks

    make_provider(key="a", priority=20, model_map={"gpt-image-2": "gpt-image-2"})
    fake_upstream(200, {"data": [{"url": "https://k.example.com/7.png"}]}, '{"data":[]}')
    monkeypatch.setattr(imagetasks, "_fetch_image",
                        lambda tid, i, url: (_ for _ in ()).throw(ValueError("boom")))
    monkeypatch.setattr(imagetasks, "_stream_remote",
                        lambda url: JSONResponse({"proxied": url}, status_code=200))

    r = client.post("/v1/images/generations",
                    json={"model": "gpt-image-2", "prompt": "x", "async": True}, headers=_hdr(token))
    tid = r.json()["id"]
    row = _wait(tid)
    assert row["status"] == "completed" and not row["files"]        # 没本地副本
    c = client.get(f"/v1/images/tasks/{tid}/content?index=0", headers=_hdr(token))
    assert c.status_code == 200 and c.json()["proxied"] == "https://k.example.com/7.png"


def test_signature_link_expires(monkeypatch):
    """签名直链过期就失效（24h TTL），过期后仍可用 Bearer 访问。"""
    from app import imagetasks

    exp = int(time.time()) + 60
    assert imagetasks._sig_ok("imgtask_x", 0, exp, imagetasks._sign("imgtask_x", 0, exp))
    assert not imagetasks._sig_ok("imgtask_x", 0, exp, "bad")
    assert not imagetasks._sig_ok("imgtask_x", 0, exp, imagetasks._sign("imgtask_x", 1, exp))
    assert not imagetasks._sig_ok("imgtask_x", 0, int(time.time()) - 10,
                                  imagetasks._sign("imgtask_x", 0, int(time.time()) - 10))


def test_cleanup_deletes_expired_task_and_files(db, tmp_path, monkeypatch):
    """TTL 到期：任务行和落盘文件一起清（不然磁盘只涨不跌）。"""
    from app import imagetasks

    monkeypatch.setattr(imagetasks, "TASK_TTL", 10)
    p = tmp_path / "old.png"
    p.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 64)
    old = int(time.time()) - 3600
    store.execute("INSERT INTO image_tasks(id, token_id, status, submit_at, finish_at, files)"
                  " VALUES('imgtask_old', 1, 'completed', ?, ?, ?)", (old, old + 1, f'["{p}"]'))
    imagetasks._cleanup(force=True)
    assert store.one("SELECT id FROM image_tasks WHERE id='imgtask_old'") is None
    assert not p.exists()


def test_cleaner_thread_runs_without_traffic(monkeypatch, db):
    """定时清理线程要真的起起来：空闲时也清过期任务，不靠「下次请求顺手清」。"""
    import threading

    from app import imagetasks

    monkeypatch.setattr(imagetasks, "_STARTED", False)
    monkeypatch.setattr(imagetasks, "_CLEANER_STARTED", False)
    monkeypatch.setattr(imagetasks, "CLEAN_INTERVAL", 3600)
    imagetasks.start_cleaner()                        # 不提交任务，清理线程也要在
    imagetasks._ensure_workers()
    names = {t.name for t in threading.enumerate()}
    assert "imagetask-cleaner" in names
    assert any(n.startswith("imagetask-") and n != "imagetask-cleaner" for n in names)


# ------------------------------------------------------------------ 对象存储（R2）

class _FakeResp:
    status_code = 200
    headers = {"content-type": "image/png"}

    def __init__(self, data: bytes):
        self._data = data

    def iter_bytes(self, n=65536):
        yield self._data

    def close(self):
        pass


class _FakeCli:
    def close(self):
        pass


def _r2_env(monkeypatch):
    monkeypatch.setenv("QLIKEAPI_R2_ACCOUNT_ID", "acct-test")
    monkeypatch.setenv("QLIKEAPI_R2_BUCKET", "qlike-images")
    monkeypatch.setenv("QLIKEAPI_R2_ACCESS_KEY", "ak-test")
    monkeypatch.setenv("QLIKEAPI_R2_SECRET_KEY", "sk-test")


def test_r2_upload_replaces_local_file_and_content_streams_from_object(
        client, token, make_provider, fake_upstream, monkeypatch):
    """配了 R2：b64 结果上传对象存储、本地文件删掉，content 从对象存储流式回给客户端。"""
    from app import imagetasks, objectstore

    _r2_env(monkeypatch)
    uploaded: dict[str, bytes] = {}

    def _put(key, data, content_type="application/octet-stream"):
        uploaded[key] = data
        return "env", key

    monkeypatch.setattr(objectstore, "put_bytes", _put)
    monkeypatch.setattr(objectstore, "open_stream",
                        lambda ref: (_FakeResp(uploaded[objectstore.split_ref(ref)[1]]), _FakeCli()))

    make_provider(key="a", priority=20, model_map={"gpt-image-2": "gpt-image-2"})
    fake_upstream(200, {"data": [{"b64_json": PNG_B64}]}, '{"data":[]}')
    r = client.post("/v1/images/generations",
                    json={"model": "gpt-image-2", "prompt": "x", "async": True}, headers=_hdr(token))
    tid = r.json()["id"]
    row = _wait(tid)
    assert row["status"] == "completed"
    assert json.loads(row["objects"]) == [f"env|tasks/{tid}/0.png"]
    assert not row["files"]                                  # 本地文件已删
    assert uploaded[f"tasks/{tid}/0.png"][:4] == b"\x89PNG"
    assert not list(Path(imagetasks._img_dir()).glob(f"{tid}*"))

    c = client.get(f"/v1/images/tasks/{tid}/content?index=0", headers=_hdr(token))
    assert c.status_code == 200 and c.headers["content-type"].startswith("image/")
    assert c.content[:4] == b"\x89PNG"


def test_r2_cleanup_deletes_objects(db, monkeypatch):
    """TTL 到期：任务行、本地文件、对象存储里的对象一起清。"""
    from app import imagetasks, objectstore

    _r2_env(monkeypatch)
    deleted: list[str] = []
    monkeypatch.setattr(objectstore, "delete", lambda k: deleted.append(k) or True)
    monkeypatch.setattr(imagetasks, "TASK_TTL", 10)
    old = int(time.time()) - 3600
    store.execute("INSERT INTO image_tasks(id, token_id, status, submit_at, finish_at, objects)"
                  " VALUES('imgtask_r2old', 1, 'completed', ?, ?, ?)",
                  (old, old + 1, '["tasks/imgtask_r2old/0.png"]'))
    imagetasks._cleanup(force=True)
    assert store.one("SELECT id FROM image_tasks WHERE id='imgtask_r2old'") is None
    assert deleted == ["tasks/imgtask_r2old/0.png"]


def test_r2_upload_failure_keeps_local_file(client, token, make_provider, fake_upstream, tmp_path, monkeypatch):
    """上传失败不影响任务成功：本地文件保留，content 仍走本地 FileResponse。"""
    from app import imagetasks, objectstore

    _r2_env(monkeypatch)
    monkeypatch.setattr(objectstore, "put_file",
                        lambda *a, **k: (_ for _ in ()).throw(RuntimeError("r2 down")))
    monkeypatch.setattr(imagetasks, "_fetch_image", _fake_fetch(tmp_path))

    make_provider(key="a", priority=20, model_map={"gpt-image-2": "gpt-image-2"})
    fake_upstream(200, {"data": [{"url": "https://k.example.com/8.png"}]}, '{"data":[]}')
    r = client.post("/v1/images/generations",
                    json={"model": "gpt-image-2", "prompt": "x", "async": True}, headers=_hdr(token))
    tid = r.json()["id"]
    row = _wait(tid)
    assert row["status"] == "completed" and row["files"] and not row["objects"]
    c = client.get(f"/v1/images/tasks/{tid}/content?index=0", headers=_hdr(token))
    assert c.status_code == 200 and c.content[:4] == b"\x89PNG"


def test_r2_public_base_rewrites_url_to_cdn(
        client, token, make_provider, fake_upstream, tmp_path, monkeypatch):
    """bucket 绑了自定义域名：结果 url 直接给 R2 公网直链，签名直链留在 url_gateway 兜底。"""
    from app import imagetasks, objectstore

    _r2_env(monkeypatch)
    monkeypatch.setenv("QLIKEAPI_R2_PUBLIC_BASE", "https://cdn.example.com")
    monkeypatch.setattr(objectstore, "put_bytes", lambda key, data, ctype="": ("env", key))
    monkeypatch.setattr(imagetasks, "_fetch_image", _fake_fetch(tmp_path))

    make_provider(key="a", priority=20, model_map={"gpt-image-2": "gpt-image-2"})
    fake_upstream(200, {"data": [{"url": "https://k.example.com/9.png"}]}, '{"data":[]}')
    r = client.post("/v1/images/generations",
                    json={"model": "gpt-image-2", "prompt": "x", "async": True}, headers=_hdr(token))
    tid = r.json()["id"]
    row = _wait(tid)
    assert row["status"] == "completed"
    d = client.get(f"/v1/images/tasks/{tid}", headers=_hdr(token)).json()
    item = d["result"]["data"][0]
    assert item["url"] == f"https://cdn.example.com/tasks/{tid}/0.png"
    assert item["url_r2"] == item["url"]
    assert "/v1/images/tasks/" in item["url_gateway"]
