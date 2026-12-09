"""异步生图任务面：提交 → 轮询 → 取结果（全部零成本，上游一律被 mock）。"""
from __future__ import annotations

import time

import pytest

from app import store

MASTER = {"x-qlikeapi-token": "unit-test-master-token"}
PNG_B64 = ("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAF"
           "BQIAX8jx0gAAAABJRU5ErkJggg==")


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
    assert d["result"]["data"][0]["url"] == "https://k.example.com/1.png"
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
    assert "b64_json" not in item and item["url"].endswith(f"/v1/images/tasks/{tid}/content?index=0")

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


def test_content_hints_url_when_upstream_returns_url(client, token, make_provider, fake_upstream):
    """上游给的是 url → content 端点不开空炮，直接把 url 回给客户端。"""
    make_provider(key="a", priority=20, model_map={"gpt-image-2": "gpt-image-2"})
    fake_upstream(200, {"data": [{"url": "https://k.example.com/6.png"}]}, '{"data":[]}')
    r = client.post("/v1/images/generations",
                    json={"model": "gpt-image-2", "prompt": "x", "async": True}, headers=_hdr(token))
    tid = r.json()["id"]
    _wait(tid)
    c = client.get(f"/v1/images/tasks/{tid}/content?index=0", headers=_hdr(token))
    assert c.status_code == 404
    assert c.json()["error"]["urls"] == ["https://k.example.com/6.png"]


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
