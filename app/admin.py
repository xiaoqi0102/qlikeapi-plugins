"""admin.py —— 控制台 API：账号密码登录、渠道实例、插件管理、日志、监控。

保持 v2 的登录方式：用户名 + 密码（scrypt 哈希存 SQLite，会话走 HttpOnly Cookie）。
"""
from __future__ import annotations

import hashlib
import hmac
import json
import math
import os
import secrets
import time

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from . import balances, channels, crypto, imagehost, plugindoc, pluginstore, protocols, relay, store, sysinfo, utils

router = APIRouter(prefix="/api")

SECRET = os.environ.get("QLIKEAPI_SECRET", "")
COOKIE = "qlikeapi_session"
SESSION_DAYS = int(os.environ.get("QLIKEAPI_SESSION_DAYS", "30"))
SECURE_COOKIE = os.environ.get("QLIKEAPI_SECURE_COOKIE", "1") == "1"


# ------------------------------------------------------------------ 口令 / 会话

def hash_password(pw: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(pw.encode(), salt=salt, n=2 ** 14, r=8, p=1, dklen=32)
    return "scrypt$%s$%s" % (salt.hex(), dk.hex())


def verify_password(pw: str, stored: str) -> bool:
    try:
        _, salt, want = stored.split("$")
        dk = hashlib.scrypt(pw.encode(), salt=bytes.fromhex(salt), n=2 ** 14, r=8, p=1, dklen=32)
        return hmac.compare_digest(dk.hex(), want)
    except Exception:
        return False


def new_session(username: str, ua: str = "") -> str:
    tok = secrets.token_urlsafe(24)
    with store.connect() as c:
        c.execute("INSERT INTO sessions(token,username,created_at,expires_at,ua) VALUES(?,?,?,?,?)",
                  (tok, username, int(time.time()), int(time.time()) + SESSION_DAYS * 86400, ua[:120]))
        c.execute("DELETE FROM sessions WHERE expires_at < ?", (int(time.time()),))
    return tok


def current_user(request: Request) -> str | None:
    tok = request.cookies.get(COOKIE) or ""
    if not tok:
        return None
    row = store.one("SELECT username,expires_at FROM sessions WHERE token=?", (tok,))
    if not row or row["expires_at"] < time.time():
        return None
    return row["username"]


def need_user(request: Request):
    u = current_user(request)
    if not u:
        return None, JSONResponse({"error": "unauthorized"}, status_code=401)
    return u, None


@router.post("/login")
async def api_login(request: Request):
    d = await request.json()
    u = (d.get("username") or "").strip()
    p = d.get("password") or ""
    row = store.one("SELECT * FROM users WHERE username=?", (u,))
    if not row or not verify_password(p, row["pass_hash"]):
        time.sleep(0.4)
        return JSONResponse({"error": "用户名或密码不对"}, status_code=401)
    store.execute("UPDATE users SET last_login=? WHERE username=?", (int(time.time()), u))
    tok = new_session(u, request.headers.get("user-agent") or "")
    resp = JSONResponse({"ok": True, "username": u})
    resp.set_cookie(COOKIE, tok, max_age=SESSION_DAYS * 86400, httponly=True,
                    samesite="lax", secure=SECURE_COOKIE, path="/")
    return resp


@router.post("/logout")
def api_logout(request: Request):
    tok = request.cookies.get(COOKIE) or ""
    if tok:
        store.execute("DELETE FROM sessions WHERE token=?", (tok,))
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(COOKIE, path="/")
    return resp


@router.get("/me")
def api_me(request: Request):
    u, err = need_user(request)
    return err or {"username": u}


@router.post("/password")
async def api_password(request: Request):
    u, err = need_user(request)
    if err:
        return err
    d = await request.json()
    row = store.one("SELECT * FROM users WHERE username=?", (u,))
    if not row or not verify_password(d.get("old") or "", row["pass_hash"]):
        return JSONResponse({"error": "原密码不对"}, status_code=400)
    new = (d.get("new") or "").strip()
    if len(new) < 6:
        return JSONResponse({"error": "新密码至少 6 位"}, status_code=400)
    store.execute("UPDATE users SET pass_hash=? WHERE username=?", (hash_password(new), u))
    store.execute("DELETE FROM sessions WHERE username=?", (u,))
    return {"ok": True, "note": "已改密，需要重新登录"}


# ------------------------------------------------------------------ 渠道插件

@router.get("/channels")
def api_channels(request: Request):
    """可用渠道插件清单（放 .py 到 app/channels/ 即可扩展）。"""
    u, err = need_user(request)
    if err:
        return err
    return {"channels": channels.list_channels(), "errors": channels.ERRORS}


@router.post("/channels/reload")
def api_channels_reload(request: Request):
    """热重载渠道插件：加/改插件文件后点一下即可生效，无需重启容器。"""
    u, err = need_user(request)
    if err:
        return err
    channels.discover(reload=True)
    return {"ok": True, "loaded": channels.available_ids(), "errors": channels.ERRORS}


# ------------------------------------------------------------------ 插件管理（面板里增删改）

@router.get("/plugins")
def api_plugins(request: Request):
    """插件文件清单：内置（只读）+ 上传的（可编辑/停用/删除）+ 装载失败原因。"""
    u, err = need_user(request)
    if err:
        return err
    return {"ok": True, "files": pluginstore.list_files(), "errors": channels.ERRORS,
            "plugin_dir": str(pluginstore.plugin_dir()), "loaded": channels.available_ids()}


@router.get("/plugins/template")
def api_plugins_template(request: Request):
    """插件模板源码（面板「插入模板」用）。"""
    u, err = need_user(request)
    if err:
        return err
    return {"ok": True, "file": "_template.py", "source": pluginstore.template()}


@router.get("/plugins/authoring-doc")
def api_plugins_authoring_doc(request: Request):
    """给 AI 的插件编写说明全文（面板「给 AI 的说明」里一键复制）。"""
    u, err = need_user(request)
    if err:
        return err
    return {"ok": True, "doc": plugindoc.AUTHORING_DOC}


@router.get("/plugins/source")
def api_plugins_source(request: Request, file: str = ""):
    """读某个插件的源码（内置的只读查看，上传的可编辑）。"""
    u, err = need_user(request)
    if err:
        return err
    try:
        return {"ok": True, **pluginstore.read(file)}
    except (ValueError, FileNotFoundError) as e:
        return JSONResponse({"error": f"读不到 {file}：{e}"}, status_code=404)


@router.post("/plugins/validate")
async def api_plugins_validate(request: Request):
    """只校验不落盘：语法 / 危险写法 / 结构 / 真装载 / 元信息。"""
    u, err = need_user(request)
    if err:
        return err
    d = await request.json()
    rep = pluginstore.validate(str(d.get("source") or ""), str(d.get("file") or ""))
    return {"ok": rep["ok"], "report": rep}


@router.post("/plugins/save")
async def api_plugins_save(request: Request):
    """校验通过才落盘 + 热重载。overwrite=false 时同名文件已存在会要求确认。"""
    u, err = need_user(request)
    if err:
        return err
    d = await request.json()
    try:
        r = pluginstore.save(str(d.get("file") or ""), str(d.get("source") or ""),
                             overwrite=bool(d.get("overwrite")))
    except ValueError as e:
        return JSONResponse({"error": str(e)}, status_code=400)
    return JSONResponse(r, status_code=200 if r.get("ok") else 400)


@router.post("/plugins/toggle")
async def api_plugins_toggle(request: Request):
    """停用 / 启用上传的插件（停用 = 改名成 .py.disabled，加载器自然不装它）。"""
    u, err = need_user(request)
    if err:
        return err
    d = await request.json()
    try:
        r = pluginstore.set_enabled(str(d.get("file") or ""), bool(d.get("enabled")))
    except (ValueError, FileNotFoundError) as e:
        return JSONResponse({"error": str(e)}, status_code=400)
    return r


@router.delete("/plugins")
def api_plugins_delete(request: Request, file: str = ""):
    """删除上传的插件。还有渠道实例在用 → 拒绝（先改实例，别把在跑的渠道打挂）。"""
    u, err = need_user(request)
    if err:
        return err
    try:
        r = pluginstore.delete(file)
    except (ValueError, FileNotFoundError) as e:
        return JSONResponse({"error": str(e)}, status_code=400)
    return r


# ------------------------------------------------------------------ 渠道实例

def _key_groups_of(p: dict) -> list[dict]:
    """渠道的密钥分组汇总（只回标签/数量/已知模型，绝不回密钥内容）。"""
    opts = p.get("options") or {}
    discovered = opts.get("key_models") or {}
    out: dict[str, dict] = {}
    for e in store.key_entries(p):
        label = e.get("label") or "（未分组）"
        g = out.setdefault(label, {"label": label, "keys": 0, "models": [], "labeled": bool(e.get("label"))})
        g["keys"] += 1
        if not g["models"] and label in discovered:
            g["models"] = list(discovered[label])
    for label, models in discovered.items():
        if label not in out:
            out[label] = {"label": label, "keys": 0, "models": list(models), "labeled": True}
    return sorted(out.values(), key=lambda x: (not x["labeled"], x["label"]))


@router.get("/providers")
def api_providers(request: Request):
    u, err = need_user(request)
    if err:
        return err
    out = []
    for prow in store.list_providers():
        p = store.get_provider(prow["key"]) or prow      # 要统计密钥数量，这里带密钥读取（只回掩码）
        ch = channels.get(p.get("protocol") or "")
        stats = store.one("""SELECT COUNT(*) n, SUM(CASE WHEN http_status<400 THEN 1 ELSE 0 END) ok,
                                    AVG(ms) avg_ms, MAX(ts) last_ts FROM logs
                             WHERE kind='relay' AND provider=?""", (p["key"],)) or {}
        out.append({
            "key": p["key"], "label": p["label"], "protocol": p["protocol"], "enabled": bool(p["enabled"]),
            "plugin_label": ch.label if ch else f"⚠ 插件 {p['protocol']} 未注册",
            "plugin_ok": bool(ch), "base_url": p["base_url"], "auth_mode": p["auth_mode"],
            "priority": p.get("priority") or 0, "options": p.get("options") or {},
            "weight": max(1, int(p.get("weight") or 1)),
            "fail_streak": int(p.get("fail_streak") or 0),
            "disabled_reason": p.get("disabled_reason") or "",
            "auto_disabled": bool(p.get("auto_disabled_at")),
            "cooldown_until": p.get("cooldown_until"),
            "site_id": p.get("site_id"),
            "site_name": (store.get_site(int(p["site_id"])) or {}).get("name") if p.get("site_id") else None,
            "models": protocols.model_list(p),
            "operations": ch.info()["operations"] if ch else [],
            "keys": [{"index": e["idx"], "masked": store.mask(e["key"]), "label": e.get("label")}
                     for e in store.key_entries(p)],
            "key_groups": _key_groups_of(p),
            "health": store.one("SELECT * FROM health WHERE provider=?", (p["key"],)),
            "model_health": store.model_health_rows(p["key"]),
            "stats": stats,
            "endpoint": f"/up/{p['key']}",
        })
    return out


# ------------------------------------------------------------------ 图床（参考图 base64 → 公网直链）

def _imagehost_view() -> dict:
    """给面板看的配置：Key 只回掩码，绝不回明文。"""
    cfg = imagehost.settings()
    key = cfg.pop("imgbb_key", "") or ""
    return {"ok": True, "cfg": cfg, "imgbb_key_set": bool(key),
            "imgbb_key_masked": store.mask(key) if key else "",
            "default_chain": imagehost.DEFAULT_CHAIN,
            "hosts": [{"id": k, "label": v["label"], "endpoint": v["endpoint"], "ttl": v["ttl"],
                       "needs_key": v["needs_key"], "note": v["note"],
                       "usable": (not v["needs_key"]) or bool(key)}
                      for k, v in imagehost.HOSTS.items()]}


@router.get("/settings/imagehost")
async def api_imagehost_get(request: Request):
    u, err = need_user(request)
    if err:
        return err
    return _imagehost_view()


@router.post("/settings/imagehost")
async def api_imagehost_save(request: Request):
    u, err = need_user(request)
    if err:
        return err
    d = await request.json()
    try:
        imagehost.save_settings(d or {})
    except Exception as exc:
        return JSONResponse({"error": {"message": f"保存失败：{exc}"}}, status_code=400)
    return _imagehost_view()


@router.post("/settings/imagehost/test")
async def api_imagehost_test(request: Request):
    """自检：真上传一张 1×1 PNG，确认图床链路能给出可访问的公网直链。

    这是**用户主动点击**才会发生的唯一「真上传」动作；不会调用任何生图接口、不产生费用。
    """
    u, err = need_user(request)
    if err:
        return err
    d = {}
    try:
        d = await request.json()
    except Exception:
        pass
    cfg = imagehost.settings()
    chain = [d["host"]] if d.get("host") in imagehost.HOSTS else imagehost.chain_of(cfg)
    if not chain:
        return JSONResponse({"error": {"message": "没有可用图床：先在下面开启并配好 Key"}},
                            status_code=400)
    try:
        url, host, failures = imagehost.upload_with_fallback(imagehost.TEST_PNG, "image/png",
                                                             cfg, chain)
    except imagehost.UploadFailed as exc:
        return JSONResponse({"ok": False, "error": {"message": str(exc)}}, status_code=400)
    ok, why = imagehost.verify_url(url, cfg)
    return {"ok": True, "host": host, "url": url, "verified": ok, "verify_note": why,
            "warnings": failures, "bytes": len(imagehost.TEST_PNG)}


# ------------------------------------------------------------------ 素材中转（图片 / 视频 / 音频 → 公网直链）

def _sync_imagehost(d: dict) -> None:
    """把统一设置卡的内容同步给图床模块（参考图 base64→直链 仍由它执行）。

    · 免费图床 Key：站点「编辑」里填的 key（hosts.imgbb.key）或顶层 imgbb_key
    · 全局参数：最大体积 / 超时 / Litterbox 有效期 / 回读校验
    · 链路：统一表勾选的免费图床 = 图床模块的候选链（单一事实来源，避免两处不一致）
    """
    patch: dict = {}
    for k in ("max_mb", "timeout_s", "litterbox_time", "verify"):
        if k in d and d[k] is not None:
            patch[k] = d[k]
    if "ref_enabled" in d:
        patch["enabled"] = bool(d["ref_enabled"])
    if d.get("imgbb_key"):
        patch["imgbb_key"] = d["imgbb_key"]
    elif d.get("imgbb_key_clear"):
        patch["imgbb_key_clear"] = True
    p_img = (d.get("hosts") or {}).get("imgbb") or {}
    if isinstance(p_img, dict) and p_img.get("key"):
        patch["imgbb_key"] = p_img["key"]
    if d.get("chain") is not None:
        patch["chain"] = [h for h in (d.get("chain") or []) if h in imagehost.HOSTS]
    if patch:
        imagehost.save_settings(patch)


def _media_view() -> dict:
    """给面板看的素材中转配置：站点 Key 只回掩码，绝不回明文。

    这是**唯一**的素材/图床设置入口（原来那张「图床」卡片已并入这里）：
    站点顺序、每站开关、自定义编辑、全局参数（体积/超时/参考图转换）都在这一张表里。
    """
    from . import media
    cfg = media.settings()
    ih = imagehost.settings()
    hosts = []
    for hid in list(media.STATIONS.keys()) + list(imagehost.HOSTS.keys()):
        meta = media.host_meta(hid, cfg)
        kset, kmask = media.key_state(hid, cfg)
        station = hid in media.STATIONS
        hosts.append({"id": hid, "label": meta["label"], "endpoint": meta.get("endpoint") or "",
                      "ttl": meta.get("ttl") or "", "note": meta.get("note") or "",
                      "kinds": [k for k in (meta.get("kinds") or ("image",))],
                      "limit_mb": meta.get("limit_mb"),
                      "limit_mb_by_kind": meta.get("limit_mb_by_kind") or {},
                      "field": meta.get("field") or "file",
                      "needs_key": station or bool((imagehost.HOSTS.get(hid) or {}).get("needs_key")),
                      "key_field": (media.STATIONS.get(hid) or {}).get("key_field") or "imgbb_key",
                      "key_set": kset, "key_masked": kmask,
                      "editable": list(meta.get("editable") or []),
                      "custom": bool(meta.get("custom")),
                      "custom_fields": list(meta.get("custom_fields") or []),
                      "station": station,
                      "builtin": {f: (media.STATIONS.get(hid) or {}).get(f) for f in ("label", "endpoint", "field", "ttl", "note", "limit_mb")}})
    # 面板绝不能拿到明文 Key
    safe = {k: v for k, v in cfg.items() if k not in ("sudashui_key", "jiasu_key", "hosts", "imgbb_key")}
    safe["hosts"] = {hid: {k: v for k, v in (o or {}).items() if k != "key"}
                     for hid, o in (cfg.get("hosts") or {}).items()}
    return {"ok": True, "cfg": safe, "default_chain": media.DEFAULT_CHAIN, "hosts": hosts,
            "params": {"max_mb": ih.get("max_mb"), "timeout_s": ih.get("timeout_s"),
                       "litterbox_time": ih.get("litterbox_time"), "verify": ih.get("verify")},
            "ref_enabled": bool(ih.get("enabled")),
            "imgbb_key_set": bool(ih.get("imgbb_key")),
            "imgbb_key_masked": store.mask(ih.get("imgbb_key") or "") if ih.get("imgbb_key") else "",
            "key_fields": ["sudashui_key", "jiasu_key"]}


@router.get("/settings/media")
async def api_media_get(request: Request):
    u, err = need_user(request)
    if err:
        return err
    return _media_view()


@router.post("/settings/media")
async def api_media_save(request: Request):
    u, err = need_user(request)
    if err:
        return err
    from . import media
    d = await request.json()
    try:
        media.save_settings(d or {})
        _sync_imagehost(d or {})
    except Exception as exc:
        return JSONResponse({"error": {"message": f"保存失败：{exc}"}}, status_code=400)
    return _media_view()


@router.post("/settings/media/test")
async def api_media_test(request: Request):
    """自检：真上传一张 1×1 PNG 到指定站点，确认能拿到可访问的公网直链。

    只上传网关自带的一张小图（不调用任何生成接口、不花钱、不上传用户素材）。
    """
    u, err = need_user(request)
    if err:
        return err
    from . import media
    d = {}
    try:
        d = await request.json()
    except Exception:
        pass
    cfg = media.settings()
    target = media.TARGET_ALIASES.get(str(d.get("host") or "").strip().lower(),
                                      str(d.get("host") or "").strip().lower())
    chain = media.chain_for("image", cfg, target) or media.chain_for("image", cfg)
    if not chain:
        return JSONResponse({"error": {"message": "没有可用站点：先在下面配置 Key 并勾选链路"}},
                            status_code=400)
    trace: dict = {"mode": "material", "source": "selfcheck", "filename": "selfcheck.png",
                   "mime": "image/png", "bytes": len(imagehost.TEST_PNG), "kind_of": "image",
                   "target": target or "auto", "chain": chain, "attempts": []}
    try:
        url, host = media.upload_material(imagehost.TEST_PNG, "image/png", "selfcheck.png",
                                          cfg, target, trace)
    except imagehost.UploadFailed as exc:
        return JSONResponse({"ok": False, "error": {"message": str(exc)}, "attempts": trace["attempts"]},
                            status_code=400)
    ok, why = imagehost.verify_url(url, cfg)
    warnings = [f"{a['label']}: {a.get('error')}" for a in trace["attempts"] if not a.get("ok")]
    return {"ok": True, "host": host, "host_label": media.host_meta(host)["label"], "url": url,
            "verified": ok, "verify_note": why, "warnings": warnings,
            "attempts": trace["attempts"], "bytes": len(imagehost.TEST_PNG)}


# ------------------------------------------------------------------ 对象存储（R2）设置

def _storage_view() -> dict:
    from . import objectstore

    raw = objectstore.raw_stores()
    db_cfg = store.get_settings(objectstore.SCOPE) or {}
    return {"ok": True, "stores": [objectstore.mask_store(s) for s in raw],
            "stats": objectstore.stats(), "enabled": objectstore.enabled(),
            "using_env": not (db_cfg.get("stores") or []),
            "default_prefix": objectstore.DEFAULT_PREFIX}


@router.get("/settings/storage")
async def api_storage_get(request: Request):
    u, err = need_user(request)
    if err:
        return err
    return _storage_view()


@router.post("/settings/storage")
async def api_storage_save(request: Request):
    u, err = need_user(request)
    if err:
        return err
    from . import objectstore

    d = {}
    try:
        d = await request.json()
    except Exception:
        pass
    items = (d or {}).get("stores")
    if not isinstance(items, list):
        return JSONResponse({"error": {"message": "stores 必须是数组"}}, status_code=400)
    try:
        objectstore.save_stores(items)
    except Exception as exc:                            # noqa: BLE001
        return JSONResponse({"error": {"message": f"保存失败：{exc}"}}, status_code=400)
    return _storage_view()


@router.post("/settings/storage/test")
async def api_storage_test(request: Request):
    """连通性自检：对指定存储（或未保存的表单草稿）PUT→GET→DELETE 一个探针对象。"""
    u, err = need_user(request)
    if err:
        return err
    from . import objectstore

    d = {}
    try:
        d = await request.json()
    except Exception:
        pass
    sid = str((d or {}).get("id") or "").strip()
    st = None
    if sid:
        st = next((s for s in objectstore.raw_stores() if s["id"] == sid), None)
    elif isinstance((d or {}).get("store"), dict):
        st = dict(d["store"])
        old = next((s for s in objectstore.raw_stores() if s["id"] == st.get("id")), None)
        if old and not str(st.get("secret_key") or "").strip():
            st["secret_key"] = old.get("secret_key", "")
    if not st:
        return JSONResponse({"error": {"message": "没找到这个存储（先保存，或把表单填完）"}}, status_code=404)
    try:
        res = objectstore.probe(st)
    except Exception as exc:                            # noqa: BLE001
        return JSONResponse({"ok": False, "error": {"message": f"{type(exc).__name__}: {exc}"}},
                            status_code=400)
    if not res.get("ok"):
        return JSONResponse({"ok": False, "error": {"message": "PUT / GET / DELETE 探针未全部通过"},
                             "probe": res}, status_code=400)
    return {"ok": True, **res}


@router.post("/providers")
async def api_provider_upsert(request: Request):
    u, err = need_user(request)
    if err:
        return err
    d = await request.json()
    key = (d.get("key") or "").strip()
    if not key:
        return JSONResponse({"error": "key required"}, status_code=400)
    old = store.get_provider(key) or {}
    if d.get("model_map") is not None:
        bad = protocols.validate_model_map(d.get("model_map"))
        if bad:
            return JSONResponse({"error": bad}, status_code=400)
    keys_in = d.get("api_key")
    if keys_in is None:
        api_key = old.get("api_key") or ""
    elif isinstance(keys_in, list):
        api_key = "\n".join(str(x).strip() for x in keys_in if str(x).strip())
    else:
        api_key = str(keys_in).strip()
    with store.connect() as c:
        c.execute("""INSERT INTO providers(key,label,protocol,base_url,auth_mode,api_key,model_map,options,
                     priority,enabled,weight,site_id,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
                     ON CONFLICT(key) DO UPDATE SET label=excluded.label,protocol=excluded.protocol,
                     base_url=excluded.base_url,auth_mode=excluded.auth_mode,api_key=excluded.api_key,
                     model_map=excluded.model_map,options=excluded.options,priority=excluded.priority,
                     enabled=excluded.enabled,weight=excluded.weight,site_id=excluded.site_id,
                     updated_at=excluded.updated_at,
                     disabled_reason=NULL, auto_disabled_at=NULL, cooldown_until=NULL, fail_streak=0""",
                  (key, d.get("label") or key, d.get("protocol") or old.get("protocol") or "openai_images",
                   (d.get("base_url") or old.get("base_url") or "").rstrip("/"),
                   d.get("auth_mode") or old.get("auth_mode") or "bearer",
                   crypto.encrypt_lines(api_key),          # ← 密钥加密落库
                   json.dumps(d.get("model_map") if d.get("model_map") is not None else (old.get("model_map") or {}),
                              ensure_ascii=False),
                   json.dumps(d.get("options") if d.get("options") is not None else (old.get("options") or {}),
                              ensure_ascii=False),
                   int(d.get("priority") or 0), 1 if d.get("enabled", True) else 0,
                   max(1, int(d.get("weight") or 1)),
                   int(d["site_id"]) if str(d.get("site_id") or "").strip() not in ("", "None", "0") else None,
                   int(time.time())))
    # 渠道 ↔ 站点余额联动：加了渠道就保证有对应的站点条目（凭据留空，由用户手填）
    info = balances.ensure_site_for_provider({
        "key": key, "label": d.get("label") or old.get("label") or key,
        "protocol": d.get("protocol") or old.get("protocol") or "openai_images",
        "base_url": (d.get("base_url") or old.get("base_url") or "").rstrip("/"),
        "site_id": d.get("site_id") if d.get("site_id") is not None else old.get("site_id")})
    given = str(d.get("site_id") or "").strip() not in ("", "None", "0")
    if info.get("site_id") and not given:
        store.execute("UPDATE providers SET site_id=? WHERE key=?", (info["site_id"], key))
    return {"ok": True, "key": key, "site": info}


@router.post("/providers/{key}/patch")
async def api_provider_patch(key: str, request: Request):
    """轻量更新：只动 enabled / priority / label，不碰密钥与模型映射。"""
    u, err = need_user(request)
    if err:
        return err
    d = await request.json()
    cur = store.get_provider(key)
    if not cur:
        return JSONResponse({"error": "not found"}, status_code=404)
    sets, args = [], []
    if "enabled" in d:
        if d["enabled"]:      # 人工启用 → 顺手清掉「自动熔断」状态
            sets += ["disabled_reason=NULL", "auto_disabled_at=NULL", "cooldown_until=NULL", "fail_streak=0"]
        sets.append("enabled=?")
        args.append(1 if d["enabled"] else 0)
    if "priority" in d:
        try:
            sets.append("priority=?")
            args.append(int(d["priority"]))
        except Exception:
            return JSONResponse({"error": "priority must be int"}, status_code=400)
    if d.get("label"):
        sets.append("label=?")
        args.append(str(d["label"]).strip())
    if "weight" in d:
        try:
            sets.append("weight=?")
            args.append(max(1, int(d["weight"])))
        except Exception:
            return JSONResponse({"error": "weight must be int"}, status_code=400)
    if "site_id" in d:
        v = str(d.get("site_id") or "").strip()
        sets.append("site_id=?")
        args.append(int(v) if v.isdigit() else None)
    if d.get("clear_auto"):
        # 人工解除「连续失败自动停用」，并复位失败计数
        store.enable_provider(key)
        return {"ok": True, "key": key, "auto_cleared": True}
    if sets:
        sets.append("updated_at=?")
        args.append(int(time.time()))
        args.append(key)
        with store.connect() as c:
            c.execute(f"UPDATE providers SET {', '.join(sets)} WHERE key=?", args)
    if "enabled" in d and not d["enabled"]:
        store.disable_provider(key, str(d.get("reason") or "人工停用")[:200], manual=True)
    return {"ok": True, "key": key}


@router.delete("/providers/{key}")
def api_provider_delete(key: str, request: Request):
    u, err = need_user(request)
    if err:
        return err
    with store.connect() as c:
        c.execute("DELETE FROM providers WHERE key=?", (key,))
        c.execute("DELETE FROM health WHERE provider=?", (key,))
        # 渠道没了，它的专属价格行就是孤儿价 —— 一起删掉，否则「模型单价」页会留下
        # 一堆和已不存在渠道同名的重复行（banana/image2 合并后就是这样堆起来的）。
        n = c.execute("SELECT COUNT(*) FROM model_prices WHERE provider=?", (key,)).fetchone()[0]
        c.execute("DELETE FROM model_prices WHERE provider=?", (key,))
    return {"ok": True, "prices_removed": n}


@router.post("/providers/{key}/test")
def api_provider_test(key: str, request: Request, model: str = ""):
    """单个渠道零成本探活；带 ?model= 时只探那个模型（前端逐模型显示进度）。

    探活语义：不带 prompt 打上游 → 4xx 表示「网络/鉴权/模型名」都通，5xx 才是上游异常。
    绝不真出图、不扣费。指定 model 时不动渠道整体健康态（避免单模型结果覆盖汇总）。"""
    u, err = need_user(request)
    if err:
        return err
    p = store.get_provider(key)
    if not p:
        return JSONResponse({"error": "not found"}, status_code=404)
    res = relay.selftest_provider(p, model or None)
    if model:
        # 逐模型探活：写 model_health 并立刻重算汇总（否则渠道行一直停在「未探测」）
        store.set_model_health(key, model, res)
    else:
        store.set_health(key, res)
    return res


@router.post("/providers/{key}/prices/sync")
def api_provider_prices_sync(key: str, request: Request):
    """单渠道价格同步：只从这个渠道配置的平台直读真实单价，别的渠道不碰。

    sub2api 系 → /v1/usage 用量反推；newapi 系 → /api/pricing 平台报价。零成本、不出图。"""
    u, err = need_user(request)
    if err:
        return err
    res = balances.sync_provider_prices(key)
    return JSONResponse(res, status_code=200 if res.get("ok") else 400)


@router.post("/providers/{key}/discover-groups")
def api_provider_discover_groups(key: str, request: Request):
    """探测「每把密钥属于哪个分组、能用哪些模型」——零成本：逐把 GET 上游 /v1/models，绝不出图。

    sub2api 系上游按「分组 + 密钥」区分可用模型（gemini 与 gpt 常常不在同一分组），
    这个接口就是把这些分组自动读出来，写进渠道 options.key_models，
    之后路由会按模型自动挑对应分组的 key（也可用 options.key_groups 手写规则覆盖）。
    """
    u, err = need_user(request)
    if err:
        return err
    p = store.get_provider(key)
    if not p:
        return JSONResponse({"error": f"渠道 '{key}' 不存在"}, status_code=404)
    if not store.key_entries(p):
        return JSONResponse({"error": "这个渠道还没配 API key，先填 key 并保存"}, status_code=400)
    res = protocols.discover_key_groups(p)
    if not res["groups"]:
        return JSONResponse({"error": "所有密钥都没读到模型列表：" +
                                      json.dumps(res["errors"], ensure_ascii=False)[:300]}, status_code=400)
    opts = dict(p.get("options") or {})
    opts["key_models"] = res["groups"]
    opts["key_models_at"] = int(time.time())
    with store.connect() as c:
        c.execute("UPDATE providers SET options=?, updated_at=? WHERE key=?",
                  (json.dumps(opts, ensure_ascii=False), int(time.time()), key))
    return {"ok": True, "provider": key, "groups": res["groups"], "errors": res["errors"],
            "note": "已写入 options.key_models；路由会按模型自动挑对应分组的密钥（"
                    "想手写规则可用 options.key_groups，如 {'gemini-*': 'gemini'}）"}


@router.post("/providers/{key}/fetch-models")
def api_provider_fetch_models(key: str, request: Request):
    """拉取上游模型列表（零成本：只发一个 GET /v1/models，绝不出图）。

    借鉴 New API 渠道页的「获取模型列表」：直接拉上游清单，勾选后一键写进模型映射，
    省掉手工敲模型名；同一平台重复命名的模型会自动去重。
    路径优先取渠道 options.models_path，其次依次试 /v1/models、/models。
    """
    u, err = need_user(request)
    if err:
        return err
    p = store.get_provider(key)
    if not p:
        return JSONResponse({"error": f"渠道 '{key}' 不存在（先保存渠道，再拉取模型）"}, status_code=404)
    keys = store.provider_keys(p)
    if not keys:
        return JSONResponse({"error": "这个渠道还没配 API key，先填 key 并保存"}, status_code=400)
    group = (request.query_params.get("group") or "").strip()
    image_only = (request.query_params.get("all") or "") != "1"     # 默认只回图片模型；?all=1 看全部
    res = protocols.fetch_upstream_models_multi(p, store.key_entries(p), group=group,
                                                image_only=image_only)
    if not res.get("ok"):
        return JSONResponse({"error": res.get("error") or "拉取失败"}, status_code=400)
    res["existing"] = list((p.get("model_map") or {}).keys())
    res["provider"] = key
    return res


# ------------------------------------------------------------------ 日志 / 监控 / 任务

@router.get("/logs")
def api_logs(request: Request, limit: int = 50, offset: int = 0, provider: str = "", status: str = "",
             q: str = "", kind: str = "", token: str = "", kinds: str = "", parent: str = ""):
    u, err = need_user(request)
    if err:
        return err
    where, args = [], []
    if provider:
        where.append("provider=?")
        args.append(provider)
    if kind:
        where.append("kind=?")
        args.append(kind)
    elif kinds:
        ks = [k.strip() for k in kinds.split(",") if k.strip()]
        if ks:
            where.append("kind IN (%s)" % ",".join("?" * len(ks)))
            args += ks
    if parent:
        try:
            where.append("parent_log_id=?")
            args.append(int(parent))
        except (TypeError, ValueError):
            pass
    if token == "0":
        where.append("COALESCE(token_id,0)=0")
    elif token:
        where.append("token_id=?")
        args.append(int(token))
    if status == "ok":
        where.append("http_status<400")
    elif status == "err":
        where.append("http_status>=400")
    if q:
        where.append("(COALESCE(model,'') LIKE ? OR COALESCE(error,'') LIKE ? OR COALESCE(public_path,'') LIKE ?)")
        args += [f"%{q}%"] * 3
    sql = ("SELECT id,ts,provider,model,public_path,http_status,upstream_status,ms,error,kind,attempts,"
           "key_index,response_snippet,token,token_id,images,cost,cost_currency,imagehost FROM logs")
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY id DESC LIMIT ? OFFSET ?"
    args += [min(limit, 500), offset]
    return store.rows(sql, tuple(args))


@router.get("/logs/{log_id}")
def api_log_detail(log_id: int, request: Request):
    u, err = need_user(request)
    if err:
        return err
    row = store.one("SELECT * FROM logs WHERE id=?", (log_id,))
    return row or JSONResponse({"error": "not found"}, status_code=404)


# ------------------------------------------------------------------ 生成日志（图片 + 视频，统一时间轴）

IMAGE_KINDS = ("relay", "router", "client", "probe")


def _cursor_decode(cursor: str) -> dict:
    """游标 {"i":[ts,id],"v":{"ts":t,"seen":[ids]}}：两个来源各自 keyset 分页，前端原样带回。"""
    if not cursor:
        return {}
    try:
        import base64
        return json.loads(base64.urlsafe_b64decode(cursor.encode()).decode()) or {}
    except Exception:                                  # noqa: BLE001
        return {}


def _cursor_encode(cur: dict) -> str:
    import base64
    clean = {k: v for k, v in (cur or {}).items() if v}
    return base64.urlsafe_b64encode(json.dumps(clean).encode()).decode()


def _shape_local(r: dict) -> dict:
    """本机 sqlite 行 → 面板行（字段名与老「请求日志」保持一致，再加分类标签）。"""
    return {"src": "image", "id": f"i{r['id']}", "ts": r.get("ts"), "kind": r.get("kind"),
            "provider": r.get("provider"), "model": r.get("model"), "public_path": r.get("public_path"),
            "http_status": r.get("http_status"), "upstream_status": r.get("upstream_status"),
            "ms": r.get("ms"), "error": r.get("error"), "token": r.get("token"),
            "token_id": r.get("token_id"), "attempts": r.get("attempts"),
            "key_index": r.get("key_index"), "images": r.get("images"), "cost": r.get("cost"),
            "cost_currency": r.get("cost_currency"), "imagehost": r.get("imagehost"),
            "parent_log_id": r.get("parent_log_id"), "tags": ["图片"]}


def _local_page(limit: int, cur, provider="", status="", q="", token="", kinds=IMAGE_KINDS, days=0):
    """本机生成日志一页（keyset：ts DESC, id DESC）。返回 (行, 新游标)。"""
    where, args = ["kind IN (%s)" % ",".join("?" * len(kinds))], list(kinds)
    if provider:
        where.append("provider=?")
        args.append(provider)
    if token == "0":
        where.append("COALESCE(token_id,0)=0")
    elif token:
        where.append("token_id=?")
        args.append(int(token))
    if status == "ok":
        where.append("http_status<400")
    elif status == "err":
        where.append("http_status>=400")
    if q:
        where.append("(COALESCE(model,'') LIKE ? OR COALESCE(error,'') LIKE ? OR COALESCE(public_path,'') LIKE ?)")
        args += [f"%{q}%"] * 3
    if days:
        where.append("ts >= ?")
        args.append(int(time.time()) - int(days) * 86400)
    if cur and len(cur) == 2:
        where.append("(ts < ? OR (ts = ? AND id < ?))")
        args += [int(cur[0]), int(cur[0]), int(cur[1])]
    rows = store.rows("SELECT * FROM logs WHERE " + " AND ".join(where)
                      + " ORDER BY ts DESC, id DESC LIMIT ?", tuple(args + [int(limit)]))
    newcur = [int(rows[-1]["ts"]), int(rows[-1]["id"])] if rows else (cur or None)
    return [_shape_local(r) for r in rows], newcur


@router.get("/genlogs")
def api_genlogs(request: Request, source: str = "all", limit: int = 50, cursor: str = "",
                provider: str = "", status: str = "", q: str = "", model: str = "",
                channel: str = "", token: str = "", kind: str = "", days: int = 30):
    """生成日志：图片（本机 sqlite）+ 视频（只读 New API 库）统一时间轴。

    · source=image 只查本机；source=video 只查 New API；all 两边合并
    · 分页走游标（两个来源各自的 keyset），不随新日志插入而错位
    · New API 不可用时只影响视频部分，图片照常返回，并在 video.note 里说明原因
    """
    u, err = need_user(request)
    if err:
        return err
    from . import newapi
    limit = max(1, min(int(limit or 50), 200))
    cur = _cursor_decode(cursor)
    rows: list[dict] = []
    if source in ("all", "image"):
        kinds = (kind,) if kind else IMAGE_KINDS
        got, cur["i"] = _local_page(limit, cur.get("i"), provider=provider, status=status, q=q,
                                    token=token, kinds=kinds, days=days)
        rows += got
    vstate = {"available": True, "note": ""}
    if source in ("all", "video"):
        ok, why = newapi.available()
        vstate = {"available": ok, "note": why}
        if ok:
            vc = cur.get("v") if isinstance(cur.get("v"), dict) else None
            v = newapi.video_logs(limit=limit, status=status, model=model, channel=channel,
                                  token=token, q=q, days=days, cursor=vc)
            if v.get("next"):
                cur["v"] = v["next"]
            rows += v["rows"]
    rows.sort(key=lambda r: (int(r.get("ts") or 0), 1 if r.get("src") == "video" else 0), reverse=True)
    page = rows[:limit]
    return {"data": page, "next_cursor": _cursor_encode(cur), "video": vstate,
            "counts": {"image": sum(1 for r in page if r["src"] == "image"),
                       "video": sum(1 for r in page if r["src"] == "video")}}


@router.get("/genlogs/video/{task_id}")
def api_genlog_video(task_id: str, request: Request):
    u, err = need_user(request)
    if err:
        return err
    from . import newapi
    row = newapi.video_log(task_id)
    if not row:
        return JSONResponse({"error": "not found"}, status_code=404)
    return {"data": row}


@router.get("/genlogs/video-stats")
def api_genlog_video_stats(request: Request, days: int = 7):
    u, err = need_user(request)
    if err:
        return err
    from . import newapi
    return newapi.video_stats(days=days)


@router.get("/settings/newapi")
def api_newapi_get(request: Request):
    u, err = need_user(request)
    if err:
        return err
    from . import newapi
    ok, why = newapi.available()
    return {"ok": True, "cfg": newapi.view(), "source_ok": ok, "source_note": why}


@router.post("/settings/newapi")
async def api_newapi_save(request: Request):
    u, err = need_user(request)
    if err:
        return err
    from . import newapi
    d = {}
    try:
        d = await request.json()
    except Exception:                                  # noqa: BLE001
        pass
    try:
        newapi.save_settings(d or {})
    except Exception as exc:                           # noqa: BLE001
        return JSONResponse({"error": {"message": f"保存失败：{exc}"}}, status_code=400)
    ok, why = newapi.available()
    return {"ok": True, "cfg": newapi.view(), "source_ok": ok, "source_note": why}


@router.get("/jobs")
def api_jobs(request: Request, limit: int = 50, provider: str = ""):
    u, err = need_user(request)
    if err:
        return err
    if provider:
        return store.rows("SELECT * FROM jobs WHERE provider=? ORDER BY submit_at DESC LIMIT ?", (provider, limit))
    return store.rows("SELECT * FROM jobs ORDER BY submit_at DESC LIMIT ?", (limit,))


@router.get("/stats")
def api_stats(request: Request, days: int = 7):
    """仪表盘数据：KPI、逐时/逐日趋势、渠道用量、模型用量、P95 时延。

    借鉴 gpt-load 的首页/监控指标口径，但只保留有用的那几个。
    """
    u, err = need_user(request)
    if err:
        return err
    now = int(time.time())
    day0 = now - now % 86400
    hour0 = now - now % 3600

    def window(where: str, args: tuple) -> dict:
        r = store.one(f"""SELECT COUNT(*) n, SUM(CASE WHEN http_status<400 THEN 1 ELSE 0 END) ok,
                                 AVG(ms) avg_ms, MAX(ms) max_ms, SUM(COALESCE(attempts,1)) attempts
                          FROM logs WHERE kind='relay' AND {where}""", args) or {}
        n = r.get("n") or 0
        ok = r.get("ok") or 0
        p95 = 0
        if n:
            dur = [x["ms"] or 0 for x in store.rows(
                f"SELECT ms FROM logs WHERE kind='relay' AND {where} ORDER BY ms LIMIT 5000", args)]
            if dur:
                p95 = dur[min(len(dur) - 1, int(len(dur) * 0.95))]
        return {"n": n, "ok": ok, "err": n - ok, "avg_ms": round(r.get("avg_ms") or 0),
                "max_ms": round(r.get("max_ms") or 0), "p95_ms": p95,
                "attempts": int(r.get("attempts") or 0),
                "success_rate": round(ok / n * 100, 1) if n else 0}

    today = window("ts>=?", (day0,))
    last24h = window("ts>=?", (now - 86400,))
    # 前 24 小时（紧邻的等长窗口）——给 KPI 卡算「真实环比」用。
    # 为什么不用「今日 vs 昨日」：今日是进行中的半天，跟昨天一整天比会虚报跌幅（凌晨尤其离谱）。
    prev24h = window("ts>=? AND ts<?", (now - 172800, now - 86400))
    total = window("1=1", ())

    # 逐时（最近 24 小时）
    hourly_raw = {int(r["h"]): r for r in store.rows(
        """SELECT ts/3600 h, COUNT(*) n, SUM(CASE WHEN http_status<400 THEN 1 ELSE 0 END) ok,
                  AVG(ms) avg_ms FROM logs WHERE kind='relay' AND ts>=? GROUP BY h ORDER BY h""",
        (hour0 - 23 * 3600,))}
    hourly = []
    for i in range(23, -1, -1):
        h = (hour0 - i * 3600) // 3600
        v = hourly_raw.get(h) or {}
        hourly.append({"ts": h * 3600, "label": time.strftime("%H:00", time.gmtime(h * 3600)),
                       "n": v.get("n") or 0, "ok": v.get("ok") or 0,
                       "avg_ms": round(v.get("avg_ms") or 0)})

    # 逐日（最近 N 天）
    day_raw = {int(r["d"]): r for r in store.rows(
        """SELECT ts/86400 d, COUNT(*) n, SUM(CASE WHEN http_status<400 THEN 1 ELSE 0 END) ok,
                  AVG(ms) avg_ms FROM logs WHERE kind='relay' AND ts>=? GROUP BY d ORDER BY d""",
        (day0 - (days - 1) * 86400,))}
    series = []
    for i in range(days - 1, -1, -1):
        d = (day0 - i * 86400) // 86400
        v = day_raw.get(d) or {}
        n, ok = v.get("n") or 0, v.get("ok") or 0
        series.append({"ts": d * 86400, "label": time.strftime("%m-%d", time.gmtime(d * 86400)),
                       "n": n, "ok": ok, "err": n - ok,
                       "success_rate": round(ok / n * 100, 1) if n else 0,
                       "avg_ms": round(v.get("avg_ms") or 0)})

    per_provider = store.rows(
        """SELECT provider, protocol_hint, COUNT(*) n, SUM(CASE WHEN http_status<400 THEN 1 ELSE 0 END) ok,
                  AVG(ms) avg_ms, MAX(ts) last_ts
           FROM (SELECT *, '' AS protocol_hint FROM logs WHERE kind='relay')
           GROUP BY provider ORDER BY n DESC""")
    for p in per_provider:
        p["success_rate"] = round((p["ok"] or 0) / p["n"] * 100, 1) if p["n"] else 0
        p.pop("protocol_hint", None)

    per_model = store.rows(
        """SELECT model, COUNT(*) n, SUM(CASE WHEN http_status<400 THEN 1 ELSE 0 END) ok, AVG(ms) avg_ms
           FROM logs WHERE kind='relay' AND COALESCE(model,'')<>'' GROUP BY model ORDER BY n DESC LIMIT 12""")
    for m in per_model:
        m["success_rate"] = round((m["ok"] or 0) / m["n"] * 100, 1) if m["n"] else 0

    recent_errors = store.rows("""SELECT id,ts,provider,model,http_status,error FROM logs
                                  WHERE kind='relay' AND http_status>=400 ORDER BY id DESC LIMIT 10""")
    health = store.rows("SELECT * FROM health ORDER BY provider")
    jobs = store.one("""SELECT COUNT(*) n, SUM(CASE WHEN status='RUNNING' THEN 1 ELSE 0 END) running,
                               SUM(CASE WHEN status='DONE' THEN 1 ELSE 0 END) done FROM jobs""") or {}
    return {"today": today, "last24h": last24h, "prev24h": prev24h, "total": total,
            "hourly": hourly, "series": series,
            "per_provider": per_provider, "per_model": per_model, "recent_errors": recent_errors,
            "health": health, "jobs": jobs,
            "providers_total": store.one("SELECT COUNT(*) n FROM providers")["n"],
            "providers_enabled": store.one("SELECT COUNT(*) n FROM providers WHERE enabled=1")["n"],
            "plugins": channels.available_ids()}


@router.get("/models")
def api_models(request: Request):
    """模型目录：每个渠道实例对外暴露的模型名 → 上游真实名（借鉴 gpt-load 的模型页）。"""
    u, err = need_user(request)
    if err:
        return err
    out = []
    for p in store.list_providers():
        ch = channels.get(p.get("protocol") or "")
        for m in protocols.model_list(p):
            pr = store.price_row(m["id"], p["key"]) or {}
            out.append({"provider": p["key"], "provider_label": p["label"], "plugin": p.get("protocol"),
                        "plugin_label": ch.label if ch else p.get("protocol"),
                        "model": m["id"], "upstream": m["upstream"], "aliased": m["aliased"],
                        "enabled": bool(p["enabled"]), "priority": p.get("priority") or 0,
                        "price": pr.get("price"), "currency": pr.get("currency"),
                        "source": pr.get("source"), "price_note": pr.get("note"),
                        "price_id": pr.get("id"),
                        # 阶梯价（variants JSON 原文 + 档数），前端自己解析展示
                        "variants": pr.get("variants"),
                        "variant_count": len(((json.loads(pr["variants"]) if isinstance(pr.get("variants"), str) else (pr.get("variants") or {})).get("prices") or [])
                                             if pr.get("variants") else []),
                        # 这一格的价格是从哪一层取到的：渠道专属 / 模型全局 / 兜底（*、*）
                        "price_scope": (None if not pr else
                                        ("provider" if pr.get("provider") == p["key"] else
                                         ("model" if pr.get("model") == m["id"] else "global"))),
                        "operations": [o["operation"] for o in (ch.info()["operations"] if ch else [])]})
    return out


@router.get("/meta/options")
def api_meta_options(request: Request):
    """给前端选择器用的轻量选项表（模型 / 渠道 / 币种）。

    与 /models 的区别：这里不查价格、不查健康，只回「有哪些可选项」，
    供令牌弹窗的多选控件一次性拉取（比 /providers 轻得多）。
    """
    u, err = need_user(request)
    if err:
        return err
    models: dict = {}
    providers = []
    for p in store.list_providers():
        ch = channels.get(p.get("protocol") or "")
        ids = []
        for m in protocols.model_list(p):
            ids.append(m["id"])
            row = models.setdefault(m["id"], {"id": m["id"], "providers": [], "aliased": False})
            row["providers"].append(p["key"])
            row["aliased"] = row["aliased"] or bool(m["aliased"])
        providers.append({"key": p["key"], "label": p["label"], "enabled": bool(p["enabled"]),
                          "plugin": p.get("protocol"), "plugin_label": ch.label if ch else None,
                          "priority": p.get("priority") or 0, "models": ids})
    providers.sort(key=lambda x: (-x["priority"], x["key"]))
    return {"models": sorted(models.values(), key=lambda x: x["id"]),
            "providers": providers,
            "currencies": ["CNY", "USD"]}


# ------------------------------------------------------------------ 路由规则

def _chain_item(p: dict) -> dict:
    h = store.one("SELECT ok, checked_at, message FROM health WHERE provider=?", (p["key"],)) or {}
    return {"provider": p["key"], "label": p["label"], "priority": p.get("priority") or 0,
            "plugin": p.get("protocol"), "base_url": p.get("base_url"),
            "keys": len(store.provider_keys(p)), "enabled": bool(p.get("enabled")),
            "healthy": h.get("ok"), "checked_at": h.get("checked_at"),
            "size_mode": protocols.size_mode(p), "gemini_size_policy": protocols.gemini_policy(p)}


@router.get("/routes")
def api_routes(request: Request):
    """路由视图：每个模型的候选渠道链（显式规则优先，否则按优先级自动排）。"""
    u, err = need_user(request)
    if err:
        return err
    models: list[str] = []
    for p in store.list_providers(only_enabled=True):
        for m in (p.get("model_map") or {}):
            if m not in models:
                models.append(m)
    out = []
    for m in models:
        explicit = store.get_chain(m)
        out.append({"model": m, "mode": "explicit" if explicit else "auto",
                    "explicit_chain": explicit or [],
                    "chain": [_chain_item(x) for x in relay.resolve_chain(m)]})
    for r in store.list_routes():
        if r["model"] not in models and r["model"] != "*":
            out.append({"model": r["model"], "mode": "explicit", "explicit_chain": r["chain"],
                        "chain": [_chain_item(x) for x in relay.resolve_chain(r["model"])],
                        "note": r.get("note")})
    return out


@router.post("/routes")
async def api_route_set(request: Request):
    u, err = need_user(request)
    if err:
        return err
    d = await request.json()
    model = (d.get("model") or "").strip()
    chain = d.get("chain") or []
    if not model:
        return JSONResponse({"error": "model 必填"}, status_code=400)
    if not isinstance(chain, list):
        return JSONResponse({"error": "chain 必须是数组（渠道实例 key 数组）"}, status_code=400)
    clean = []
    for k in chain:
        if not isinstance(k, str) or not k.strip():
            return JSONResponse({"error": "chain 里出现了空的渠道 key（请重新选渠道再保存）"}, status_code=400)
        clean.append(k.strip())
    chain = clean
    bad = [k for k in chain if not store.get_provider(k)]
    if bad:
        return JSONResponse({"error": f"渠道实例不存在：{', '.join(bad)}"}, status_code=400)
    if not chain:
        store.delete_chain(model)
        return {"ok": True, "note": f"已删除 {model} 的显式规则，恢复自动路由"}
    store.set_chain(model, chain, d.get("note") or "")
    return {"ok": True}


@router.delete("/routes/{model}")
def api_route_delete(model: str, request: Request):
    u, err = need_user(request)
    if err:
        return err
    store.delete_chain(model)
    return {"ok": True}


@router.get("/routes/preview")
def api_route_preview(model: str, request: Request):
    """零成本：看某个模型会按什么顺序走哪些渠道。"""
    u, err = need_user(request)
    if err:
        return err
    return {"model": model, "mode": "explicit" if store.get_chain(model) else "auto",
            "chain": [_chain_item(p) for p in relay.resolve_chain(model)],
            "note": "前一个渠道遇到 429/5xx/超时/连不上会自动换下一个；参数类错误（400）直接返回不切换"}


# ------------------------------------------------------------------ 站点余额

@router.get("/sites")
def api_sites(request: Request):
    u, err = need_user(request)
    if err:
        return err
    out = []
    for s in store.list_sites():
        thr = balances.threshold_of(s)
        out.append({**{k: v for k, v in s.items() if k != "token"},
                    "token_masked": store.mask(s.get("token")),
                    "type_label": balances.TYPE_META.get(s.get("type"), {}).get("label", s.get("type")),
                    "threshold": thr,
                    "low": bool(thr and (s.get("last_balance") or 0) < thr)})
    return out


@router.get("/sites/types")
def api_site_types(request: Request):
    u, err = need_user(request)
    if err:
        return err
    return [{"type": k, **v} for k, v in balances.TYPE_META.items()]


@router.post("/sites")
async def api_site_save(request: Request):
    u, err = need_user(request)
    if err:
        return err
    d = await request.json()
    if not d.get("name"):
        return JSONResponse({"error": "站点名必填"}, status_code=400)
    sid = store.save_site(d)
    return {"ok": True, "id": sid}


@router.delete("/sites/{sid}")
def api_site_delete(sid: int, request: Request):
    u, err = need_user(request)
    if err:
        return err
    store.execute("DELETE FROM sites WHERE id=?", (sid,))
    return {"ok": True}


@router.post("/sites/{sid}/check")
def api_site_check(sid: int, request: Request):
    u, err = need_user(request)
    if err:
        return err
    site = store.get_site(sid)
    if not site:
        return JSONResponse({"error": "not found"}, status_code=404)
    return balances.check_site(site)


@router.post("/sites/check")
def api_sites_check(request: Request):
    """全部站点刷新余额（都是只读 GET，零成本）。"""
    u, err = need_user(request)
    if err:
        return err
    res = balances.check_all()
    bad = [r for r in res if r.get("error")]
    breaker = _balance_breaker()            # 余额不足 → 自动停用关联渠道
    return {"ran": len(res), "failed": len(bad), "results": res, "breaker": breaker}


@router.post("/sites/import-env")
def api_sites_import_env(request: Request):
    """从宿主机 .env 一键导入已配置的站点（只读挂载 /env/hermes.env）。"""
    u, err = need_user(request)
    if err:
        return err
    return balances.import_from_env()




# ------------------------------------------------------------------ 访问令牌（借鉴 New API「令牌管理」）

@router.get("/tokens")
def api_tokens(request: Request):
    u, err = need_user(request)
    if err:
        return err
    items = store.list_tokens()
    # 近 7 天按令牌聚合，方便看谁在用
    for t in items:
        st = store.one("""SELECT COUNT(*) n, SUM(CASE WHEN http_status<400 THEN 1 ELSE 0 END) ok,
                                 SUM(COALESCE(images,0)) images, SUM(COALESCE(cost,0)) cost,
                                 MAX(ts) last_ts FROM logs
                          WHERE token_id=? AND ts>=?""", (t["id"], int(time.time()) - 7 * 86400)) or {}
        t["stats7d"] = {"requests": st.get("n") or 0, "success": st.get("ok") or 0,
                        "images": int(st.get("images") or 0), "cost": round(st.get("cost") or 0, 4),
                        "last_ts": st.get("last_ts")}
    return {"items": items, "master_set": bool(os.environ.get("QLIKEAPI_UP_TOKEN", "")),
            "master_masked": store.mask(os.environ.get("QLIKEAPI_UP_TOKEN", "")),
            "endpoint": "http://qlikeapi-plugins:18673/v1"}


@router.post("/tokens")
async def api_token_save(request: Request):
    u, err = need_user(request)
    if err:
        return err
    d = await request.json()
    tid = d.get("id")
    if tid:
        store.patch_token(int(tid), d)
        return {"ok": True, "id": int(tid)}
    if not (d.get("name") or "").strip():
        return JSONResponse({"error": "请给令牌起个名字（标识调用方）"}, status_code=400)
    tok = store.save_token(d)
    row = store.get_token(tok)
    return {"ok": True, "id": tok, "token": row["token"]}      # 只在创建时回一次明文


@router.post("/tokens/{tid}/patch")
async def api_token_patch(tid: int, request: Request):
    u, err = need_user(request)
    if err:
        return err
    d = await request.json()
    if not store.get_token(tid):
        return JSONResponse({"error": "not found"}, status_code=404)
    store.patch_token(tid, d)
    return {"ok": True, "id": tid}


@router.post("/tokens/{tid}/reset")
def api_token_reset(tid: int, request: Request):
    """清零该令牌的累计用量与费用（额度重新开始算）。"""
    u, err = need_user(request)
    if err:
        return err
    with store.connect() as c:
        c.execute("UPDATE tokens SET used_requests=0, used_images=0, used_cost=0 WHERE id=?", (tid,))
    return {"ok": True, "id": tid}


@router.delete("/tokens/{tid}")
def api_token_delete(tid: int, request: Request):
    u, err = need_user(request)
    if err:
        return err
    store.delete_token(tid)
    return {"ok": True}


# ------------------------------------------------------------------ 渠道余额熔断（余额不足自动降权/停用）

def _balance_breaker() -> list[dict]:
    """站点余额低于阈值 → 自动停用关联渠道；余额恢复 → 自动放回。

    渠道实例的 site_id 指向「站点余额」里的某个站点；站点 extra.threshold 是预警线。
    """
    events = []
    for p in store.list_providers():
        if not p.get("site_id"):
            continue
        site = store.get_site(int(p["site_id"]))
        if not site:
            continue
        thr = float((site.get("extra") or {}).get("threshold") or 0)
        bal = site.get("last_balance")
        if bal is None or site.get("last_error"):
            continue
        low = thr > 0 and float(bal) < thr
        if low and p.get("enabled"):
            store.disable_provider(p["key"], f"站点「{site['name']}」余额 {bal} 低于阈值 {thr}")
            events.append({"provider": p["key"], "action": "disabled", "balance": bal, "threshold": thr})
        elif not low and not p.get("enabled") and (p.get("disabled_reason") or "").startswith("站点「"):
            store.enable_provider(p["key"])
            events.append({"provider": p["key"], "action": "enabled", "balance": bal, "threshold": thr})
    return events

# ------------------------------------------------------------------ 用量统计（对标 gpt-load 的 usage 页）

def _range(days: int, start: int | None, end: int | None) -> tuple[int, int]:
    now = int(time.time())
    if start and end:
        return int(start), int(end)
    if days <= 1:
        day0 = now - now % 86400
        return day0, now
    if days == 7:
        return now - 6 * 86400, now
    return now - (days - 1) * 86400, now


def _usage_where(start: int, end: int, provider: str, model: str, kind: str) -> tuple[str, tuple]:
    where = ["ts>=?", "ts<=?"]
    args: list = [start, end]
    if kind:
        where.append("kind=?")
        args.append(kind)
    else:
        where.append("kind='relay'")            # 默认只看真实转发（不含探活/本地校验）
    if provider:
        where.append("provider=?")
        args.append(provider)
    if model:
        where.append("model=?")
        args.append(model)
    return " AND ".join(where), tuple(args)


@router.get("/usage")
def api_usage(request: Request, days: int = 7, start: int | None = None, end: int | None = None,
              provider: str = "", model: str = "", kind: str = "", bucket: str = "auto"):
    """用量统计：总量、时间序列、以及按渠道/模型/操作/类型的分布。

    指标口径对标 gpt-load：请求数、成功/失败、用量、估算费用；图片业务把「用量」换成「产出张数」。
    """
    u, err = need_user(request)
    if err:
        return err
    start, end = _range(days, start, end)
    where, args = _usage_where(start, end, provider, model, kind)
    span = end - start
    if bucket == "auto":
        bucket = "hour" if span <= 2 * 86400 else "day"

    def agg(w: str, a: tuple) -> dict:
        r = store.one(f"""SELECT COUNT(*) n,
                                 SUM(CASE WHEN http_status<400 THEN 1 ELSE 0 END) ok,
                                 SUM(COALESCE(images,0)) images, SUM(COALESCE(cost,0)) cost,
                                 AVG(ms) avg_ms, MAX(ms) max_ms
                          FROM logs WHERE {w}""", a) or {}
        n = r.get("n") or 0
        ok = r.get("ok") or 0
        p95 = 0
        if n:
            dur = [x["ms"] or 0 for x in store.rows(
                f"SELECT ms FROM logs WHERE {w} ORDER BY ms LIMIT 5000", a)]
            if dur:
                p95 = dur[min(len(dur) - 1, int(len(dur) * 0.95))]
        by_cur = {x["c"]: round(x["v"] or 0, 4) for x in store.rows(
            f"SELECT COALESCE(cost_currency,'CNY') c, SUM(COALESCE(cost,0)) v FROM logs WHERE {w} GROUP BY c", a)}
        return {"requests": n, "success": ok, "failure": n - ok,
                "success_rate": round(ok / n * 100, 1) if n else 0,
                "images": int(r.get("images") or 0),
                "cost": round(r.get("cost") or 0, 4),
                "cost_by_currency": by_cur,
                "avg_ms": round(r.get("avg_ms") or 0), "max_ms": round(r.get("max_ms") or 0),
                "p95_ms": p95}

    summary = agg(where, args)
    # 上一周期：等长、紧邻本周期之前的那一段（今天↔昨天、7 天↔前 7 天、30 天↔前 30 天）。
    # 只用来给 KPI 卡算「真实环比」——两个窗口等长才可比，不拿半截比整段。
    prev_where, prev_args = _usage_where(start - span, start, provider, model, kind)
    prev = agg(prev_where, prev_args)

    unit = 3600 if bucket == "hour" else 86400
    base = (end // unit) * unit
    buckets = {}
    for r in store.rows(f"""SELECT ts/{unit} b, COUNT(*) n,
                                   SUM(CASE WHEN http_status<400 THEN 1 ELSE 0 END) ok,
                                   SUM(COALESCE(images,0)) images, SUM(COALESCE(cost,0)) cost,
                                   AVG(ms) avg_ms
                            FROM logs WHERE {where} GROUP BY b ORDER BY b""", args):
        buckets[int(r["b"])] = r
    series = []
    count = min(span // unit + 1, 24 if bucket == "hour" else 90)
    for i in range(count - 1, -1, -1):
        b = base - i * unit
        v = buckets.get(b) or {}
        n, ok = v.get("n") or 0, v.get("ok") or 0
        series.append({"ts": b, "label": time.strftime("%H:00" if bucket == "hour" else "%m-%d",
                                                       time.gmtime(b)),
                       "requests": n, "success": ok, "failure": n - ok,
                       "success_rate": round(ok / n * 100, 1) if n else 0,
                       "images": int(v.get("images") or 0), "cost": round(v.get("cost") or 0, 4),
                       "avg_ms": round(v.get("avg_ms") or 0)})

    def dist(col: str, limit: int = 20) -> list[dict]:
        rows_ = store.rows(f"""SELECT COALESCE(NULLIF({col},''),'(空)') name, COUNT(*) n,
                                      SUM(CASE WHEN http_status<400 THEN 1 ELSE 0 END) ok,
                                      SUM(COALESCE(images,0)) images, SUM(COALESCE(cost,0)) cost,
                                      AVG(ms) avg_ms
                               FROM logs WHERE {where} GROUP BY name ORDER BY n DESC LIMIT ?""",
                           args + (limit,))
        for r in rows_:
            r["success_rate"] = round((r["ok"] or 0) / r["n"] * 100, 1) if r["n"] else 0
            r["cost"] = round(r["cost"] or 0, 4)
            r["images"] = int(r["images"] or 0)
            r["avg_ms"] = round(r["avg_ms"] or 0)
        return rows_

    # 未定价的模型（对标 gpt-load 的 unpriced 提示）
    unpriced = [r["model"] for r in store.rows(
        f"""SELECT DISTINCT model FROM logs WHERE {where} AND COALESCE(model,'')<>''""", args)
        if store.price_for(r["model"], provider or "") == 0 and
        store.price_for(r["model"], "*") == 0]

    return {"range": {"start": start, "end": end, "days": days, "bucket": bucket},
            "summary": summary, "prev": prev, "series": series,
            "distributions": {"provider": dist("provider"), "model": dist("model"),
                              "operation": dist("public_path"), "kind": dist("kind"),
                              "token": dist("token")},
            "unpriced_models": unpriced, "prices": store.list_prices()}


@router.get("/usage.csv")
def api_usage_csv(request: Request, days: int = 7, provider: str = "", model: str = "", kind: str = ""):
    """导出明细 CSV（给对账/做表用）。"""
    u, err = need_user(request)
    if err:
        return err
    start, end = _range(days, None, None)
    where, args = _usage_where(start, end, provider, model, kind)
    rows_ = store.rows(f"""SELECT ts,provider,model,public_path,http_status,upstream_status,ms,
                                  images,cost,attempts,key_index,error
                           FROM logs WHERE {where} ORDER BY id DESC LIMIT 20000""", args)
    head = "时间,渠道,模型,路径,状态,上游码,耗时ms,张数,费用元,尝试,密钥序号,错误\n"
    lines = [head]
    for r in rows_:
        lines.append(",".join([
            time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(r["ts"])), r["provider"] or "",
            (r["model"] or "").replace(",", " "), r["public_path"] or "", str(r["http_status"] or ""),
            str(r["upstream_status"] or ""), str(r["ms"] or ""), str(r["images"] or 0),
            f"{(r['cost'] or 0):.4f}", str(r["attempts"] or ""), str(r["key_index"] if r["key_index"] is not None else ""),
            (r["error"] or "").replace(",", " ").replace("\n", " ")[:120]]))
    from fastapi.responses import Response
    return Response("\n".join(lines), media_type="text/csv",
                    headers={"Content-Disposition": 'attachment; filename="qlikeapi-usage.csv"'})


@router.get("/prices")
def api_prices(request: Request):
    u, err = need_user(request)
    if err:
        return err
    return store.list_prices()


@router.post("/prices")
async def api_price_set(request: Request):
    u, err = need_user(request)
    if err:
        return err
    d = await request.json()
    if not d.get("model"):
        return JSONResponse({"error": "model 必填"}, status_code=400)
    store.set_price_full(d["model"], d.get("provider") or "*", float(d.get("price") or 0),
                         d.get("currency") or "CNY", d.get("source") or "manual", d.get("note") or "",
                         d.get("variants"), bool(d.get("clear_variants")))
    return {"ok": True}


@router.post("/prices/sync")
def api_prices_sync(request: Request):
    """从上游站点实测价格（sub2api 的 /v1/usage 里有每模型累计消耗与请求数）。"""
    u, err = need_user(request)
    if err:
        return err
    return balances.sync_prices_from_sites()


@router.delete("/prices/{pid}")
def api_price_delete(pid: int, request: Request):
    u, err = need_user(request)
    if err:
        return err
    store.execute("DELETE FROM model_prices WHERE id=?", (pid,))
    return {"ok": True}


@router.post("/prices/prune")
def api_prices_prune(request: Request):
    """清理孤儿价：渠道已被删除/改名后遗留的价格行（provider 不是 * 且当前不存在）。"""
    u, err = need_user(request)
    if err:
        return err
    rows = store.rows("SELECT id, model, provider FROM model_prices WHERE provider IS NOT NULL AND provider<>'*'")
    alive = {r["key"] for r in store.rows("SELECT key FROM providers")}
    gone = [r for r in rows if r["provider"] not in alive]
    for r in gone:
        store.execute("DELETE FROM model_prices WHERE id=?", (r["id"],))
    return {"removed": len(gone), "items": [{"id": r["id"], "model": r["model"], "provider": r["provider"]}
                                            for r in gone]}


@router.get("/size-plan")
def api_size_plan(request: Request, model: str = "", size: str = "", policy: str = "", mode: str = ""):
    """尺寸换算（零成本、不出图）：这个模型 + 这个尺寸，最终会变成什么。"""
    u, err = need_user(request)
    if err:
        return err
    mode = mode if mode in ("snap", "passthrough") else "snap"
    wh = utils.parse_size(size)
    if not wh:
        return {"model": model, "size": size, "error": "size 需要写成 1920x1080 这种形式"}
    w, h = wh
    fam = utils.fixed_sizes_for(model)
    if fam:
        dec = utils.snap_size(size, model, mode)
        return {"model": model, "size": size, "family": "fixed", "final": dec["size"],
                "changed": dec["changed"], "note": dec["note"],
                "allowed": [f"{a}x{b}" for a, b in fam]}
    m = (model or "").lower()
    is_gemini = "gemini" in m and "image" in m
    if is_gemini:
        pol = policy or "class"
        plan = utils.gemini_plan(w, h, model, pol)
        return {"model": model, "size": size, "family": "gemini", "policy": pol, "mode": mode,
                "ratio": plan["ratio"], "tier": plan["tier"],
                "final": f"{plan['pixels'][0]}x{plan['pixels'][1]}",
                "changed": f"{plan['pixels'][0]}x{plan['pixels'][1]}" != f"{w}x{h}",
                "note": plan["note"], "tiers": plan["tiers"], "tokens": plan["tokens"],
                "tokens_all": plan["tokens_all"], "nominal": plan["nominal"],
                "image_size_values": list(utils.GEMINI_TIERS),
                "source": "ai.google.dev《Image generation》—— image_size 只接受 512px/1K/2K/4K" +
                          "（大写 K），输出像素由「档位+比例」决定，给不了任意像素"}
    dec = utils.snap_size(size, model, mode)
    official = [{"size": f"{a}x{b}", "label": utils.OFFICIAL_GPT_LABEL.get(f"{a}x{b}", "")}
                for a, b in utils.GPT_SIZES]
    near = min(utils.GPT_SIZES, key=lambda s: abs(math.log((w * h) / (s[0] * s[1]))))
    return {"model": model, "size": size, "family": "free", "mode": mode, "final": dec["size"],
            "changed": dec["changed"], "note": dec["note"] or f"{dec['size']}（已合规，原样透传）",
            "official": official,
            "nearest_official": {"size": f"{near[0]}x{near[1]}",
                                 "label": utils.OFFICIAL_GPT_LABEL.get(f"{near[0]}x{near[1]}", "")},
            "rules": {"edge_multiple": 16, "edge_max": 3840, "ratio_max": "3:1",
                      "area_min": 655_360, "area_max": 8_294_400,
                      "source": "OpenAI《Image generation》/ Azure OpenAI《GPT image models》"}}


@router.post("/health/run")
def api_health_run(request: Request):
    """全部渠道批量探活（零成本）。"""
    u, err = need_user(request)
    if err:
        return err
    out = []
    for row in store.rows("SELECT key FROM providers WHERE enabled=1 ORDER BY key"):
        p = store.get_provider(row["key"])          # 探活要用 key，这里必须带密钥读取
        if not p:
            continue
        res = relay.selftest_provider(p)
        store.set_health(p["key"], res)
        out.append({"provider": p["key"], **res})
    return {"ran": len(out), "results": out}


@router.get("/sysinfo")
def api_sysinfo(request: Request):
    u, err = need_user(request)
    if err:
        return err
    counts = dict((r["name"], r["n"]) for r in store.rows(
        "SELECT 'providers' name, COUNT(*) n FROM providers UNION ALL "
        "SELECT 'jobs', COUNT(*) FROM jobs UNION ALL "
        "SELECT 'logs', COUNT(*) FROM logs UNION ALL SELECT 'sessions', COUNT(*) FROM sessions "
        "UNION ALL SELECT 'tokens', COUNT(*) FROM tokens"))
    master = os.environ.get("QLIKEAPI_UP_TOKEN", "")
    # 版本号只有一个来源：app/main.py 的 FastAPI(version=...)；避免两处不一致
    from .main import app as _app
    return {"version": _app.version, "db": store.DB_PATH, "master_token_set": bool(master),
            "master_token_masked": store.mask(master), "counts": counts, "now": int(time.time()),
            "enc": {"enabled": True, "source": "QLIKEAPI_ENC_KEY" if os.environ.get("QLIKEAPI_ENC_KEY") else "QLIKEAPI_SECRET",
                    **store.enc_health()},
            "breaker": {"after": store.AUTO_DISABLE_AFTER, "cooldown": store.AUTO_RECOVER_SEC},
            "plugins": channels.available_ids(), "plugin_errors": channels.ERRORS,
            # 阶段 1：并发闸门 + 路由决策参数（控制台「系统信息」页直接展示）
            "gate": relay.gate.stats(),
            # 服务器信息（设置页「服务器」区块）：只读探测，零网络
            "server": sysinfo.collect(store.DB_PATH),
            "router": {"max_attempts": relay.MAX_ROUTE_ATTEMPTS,
                       "retryable": list(relay.RETRYABLE),
                       "global_limit": relay.GLOBAL_LIMIT}}
