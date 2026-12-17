# 异步生图调用文档

> **适用服务**：Qlike 图片网关（`https://img.qlike.top`）
> **适用版本**：qlikeapi-plugins **v3.22.0** 及以上
> **文档版本**：v1.4 · 2026-12-09
> **面向对象**：需要调图的后端 / 客户端开发者

---

## 1. 一句话接入

| 项 | 值 |
|---|---|
| Base URL | `https://img.qlike.top` |
| 鉴权 | `Authorization: Bearer <图片站令牌>` |
| 提交任务 | `POST /v1/images/generations` 或 `POST /v1/images/edits`，body 加 `"async": true` |
| 查任务 | `GET /v1/images/tasks/{task_id}` |
| 取图（仅 base64 上游） | `GET /v1/images/tasks/{task_id}/content?index=0` |

三步：**提交拿任务号 → 轮询拿结果 → 下载图**。

```bash
# ① 提交
curl -s https://img.qlike.top/v1/images/generations \
  -H "Authorization: Bearer sk-你的令牌" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-image-2","prompt":"一只橘猫坐在窗台上，写实摄影","size":"1024x1024","async":true}'
# 202 {"id":"imgtask_d233530237b54fd6a7d3","status":"queued","progress":0,...}

# ② 轮询
curl -s https://img.qlike.top/v1/images/tasks/imgtask_d233530237b54fd6a7d3 \
  -H "Authorization: Bearer sk-你的令牌"

# ③ 下载（result.data[].url 已经是图链时直接下；只有 b64 上游才走 content）
curl -s -o out.png "https://img.qlike.top/v1/images/tasks/imgtask_d233530237b54fd6a7d3/content?index=0" \
  -H "Authorization: Bearer sk-你的令牌"
```

---

## 2. 为什么用异步 / 什么时候仍用同步

| 场景 | 建议 | 原因 |
|---|---|---|
| 客户端等待阈值低（30~60 秒）、会主动断开 | **异步** | 同步时客户端先断（499），网关还在跑，白扣上游钱 |
| 多参考图改图（2~8 张） | **异步** | 实测 45~250 秒，同步极易被掐断 |
| 批量跑图（几十张排队） | **异步** | 提交只占 1 秒，后台排队执行，不会把连接堆爆 |
| 需要即时结果、单张文生图（20~40 秒） | 同步也行 | 一次请求拿到 `data[]`，代码最简单 |
| 走 `api.qlike.top`（New API 统一入口） | **只能同步** | New API 是同步转发 + 按次计费，收到任务号会错账（见 §3.2） |

> 同步接口本身没有变化：不传 `async` 就是原来的行为，返回体仍然是一整个 `data[]`。

---

## 3. 鉴权与令牌

### 3.1 令牌从哪来

图片控制台 →「令牌」页 → 新建，得到 `sk-...`。每个令牌可单独设置：

- **额度上限**（`quota`，用超了回 `402`）
- **允许的模型**（`allowed_models`，不在名单回 `403`）
- **允许的渠道**（`allowed_providers`）
- **IP 白名单**（不在名单回 `403`）
- **QPS 限速**（超了回 `429`）
- **过期时间**（过期回 `401`）

**一个应用一个令牌**，泄露时单独吊销，不影响别人。

### 3.2 两个域名别搞混（最重要的一条）

| 域名 | 是什么 | 异步生图 |
|---|---|---|
| `img.qlike.top` | 图片网关本体（本文档） | ✅ 支持，用**图片站令牌** |
| `api.qlike.top` | New API 统一入口（文本/图片/视频聚合） | ❌ 仍走同步 |

原因：New API 那条链路是「同步转发 + 按次预扣」，客户端拿到 `task_id` 而不是图，会被当成失败/错账。
所以网关对**内部主密钥**（New API 用的那把）直接返回 `400`，不做异步。

> 判断你打在哪个域名：看请求 URL。`img.qlike.top` 就是本文档的异步面。

### 3.3 请求头

```
Authorization: Bearer sk-xxxxxxxx
Content-Type: application/json        # multipart 改图时用 multipart/form-data
```

也支持 `?key=sk-xxx` 查询参数（客户端加不了请求头时用，不推荐）。

---

## 4. 接口清单

| 能力 | 方法 | 路径 | 说明 |
|---|---|---|---|
| 提交文生图任务 | POST | `/v1/images/generations` | body 带 `async:true` |
| 提交改图/参考图任务 | POST | `/v1/images/edits` | JSON 或 multipart |
| 查询任务 | GET | `/v1/images/tasks/{task_id}` | 状态 + 结果 |
| 取图字节 | GET | `/v1/images/tasks/{task_id}/content?index=N` | 仅上游只回 b64 时需要 |
| 删除任务 | DELETE | `/v1/images/tasks/{task_id}` | 主动清理（不删也会 24h 自动过期） |
| 模型清单 | GET | `/v1/models` | 返回当前令牌可见模型 |
| 路由预览（零成本） | GET | `/v1/route-preview?model=<模型名>` | 这个模型会依次走哪些渠道 |

---

## 5. 提交任务

### 5.1 触发异步的三种写法（等价，任选一种）

| 写法 | 示例 |
|---|---|
| body 字段 | `{"async": true}` |
| 查询参数 | `?async=1` |
| 请求头 | `X-QLike-Async: 1` |

`async: false` / 不传 = 同步出图。

### 5.2 文生图 `POST /v1/images/generations`

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `model` | string | ✅ | 模型名，逐字符原样传（可用 `GET /v1/models` 查） |
| `prompt` | string | ✅ | 中文 / 英文均可 |
| `async` | bool | ✅（异步时） | `true` |
| `size` | string | ✗ | 像素（`1024x1024`）或档位（`1K`/`2K`/`4K`）或比例（`16:9`） |
| `resolution` | string | ✗ | `1k`/`2k`/`4k`，与 `size` 二选一 |
| `quality` | string | ✗ | `low`/`medium`/`high`（影响阶梯价） |
| `n` | int | ✗ | 出图张数，默认 1 |
| `response_format` | string | ✗ | `url`（默认）或 `b64_json`；上游若固定回 b64，网关会落盘并换成本地链接 |

```bash
curl -s https://img.qlike.top/v1/images/generations \
  -H "Authorization: Bearer sk-你的令牌" -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-image-2",
    "prompt": "极简风格咖啡杯产品图，白色背景，柔和侧光",
    "size": "1024x1024",
    "n": 1,
    "async": true
  }'
```

### 5.3 改图 / 参考图 `POST /v1/images/edits`

两种提交方式都支持：

**A. JSON（推荐，简单）** —— 参考图放公网 URL 或 data URI：

| 字段 | 类型 | 说明 |
|---|---|---|
| `model` | string | 支持改图的模型 |
| `prompt` | string | 编辑指令 |
| `image` | string | 单张参考图（URL 或 `data:image/png;base64,...`） |
| `images` | string[] | 多张参考图（URL / data URI 可混传） |
| `size` / `resolution` / `quality` / `n` | — | 同 §5.2 |
| `async` | bool | `true` |

```bash
curl -s https://img.qlike.top/v1/images/edits \
  -H "Authorization: Bearer sk-你的令牌" -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-image-2",
    "prompt": "保持人物一致，把背景换成雨夜霓虹街道",
    "images": ["https://example.com/person.png",
               "data:image/png;base64,iVBORw0KGgo..."],
    "size": "2K",
    "async": true
  }'
```

> **参考图 URL 谁来下载？** 网关自己下载并内联，**不会把图床地址丢给上游**（上游多半也没有外网出口）。
> 实测：一张 768×768 的 JPEG（78 KB）公网 URL → 异步 edits 30 秒出图 1254×1254，日志里记
> `imagehost: [{"mode":"inline","from":"<你的URL>","bytes":78551}]`。
> 反过来，只认 URL 的渠道，gateway 会自动把 base64/文件上传图床换成直链，客户端不用管。
> **为什么不能直接把 URL 甩给上游、省掉这一跳？** 因为主力上游大多没有外网出口。实测（2026-12-09）：
> 临时让 lowseek 自己拉 `picsum.photos` 的 URL，2 秒后任务就 `failed`，上游报
> `image_url fetch failed: curl: (7) Failed to connect to picsum.photos port 443 after 1 ms`。
> 所以「网关先下载 → 内联/上传文件」这一跳省不掉：它换来的是「参考图一定能到上游」。
>
> URL 抓不到（403/404/防盗链/超时）任务会 `failed`，`error` 写「参考图转换失败（URL → base64）」——
> 所以 URL 必须**公网可匿名访问**；私有图床先用 `POST /v1/files` 换成上游自托管直链（约 2 小时有效）。

**B. multipart（本地文件直传）** —— 参考图不用先传图床：

```bash
curl -s https://img.qlike.top/v1/images/edits \
  -H "Authorization: Bearer sk-你的令牌" \
  -F "model=gpt-image-2" \
  -F "prompt=把背景换成雨夜霓虹街道" \
  -F "size=1024x1024" \
  -F "async=true" \
  -F "image=@person.png" \
  -F "image=@ref2.png"
```

> multipart 的**文本字段必须放在同一表单里**（`model` / `prompt` / `size` / `n` / `async`），
> 只传文件不传文本字段，上游会回 `prompt is required`。
> 文件字段名随意（网关按「所有带 filename 的项」收集），习惯用 `image`。
> 单张参考图上限 30 MB；`async` 在 multipart 里传字符串 `true` 同样生效。

### 5.4 提交成功的响应：`202 Accepted`

```json
{
  "id": "imgtask_d233530237b54fd6a7d3",
  "object": "image.task",
  "status": "queued",
  "progress": 0,
  "model": "gpt-image-2",
  "edit": false,
  "created_at": 1796823453,
  "poll_url": "/v1/images/tasks/imgtask_d233530237b54fd6a7d3"
}
```

响应头：

```
HTTP/1.1 202 Accepted
Location: /v1/images/tasks/imgtask_d233530237b54fd6a7d3
X-QLike-Task: imgtask_d233530237b54fd6a7d3
```

**记下 `id`**（或 `X-QLike-Task`）。这就是轮询用的任务号，格式 `imgtask_<20 位十六进制>`。

> ⚠ 提交返回 **202 不代表已出图**，只代表「已受理并进入队列」。图还没产生，也还没扣本站费用。

---

## 6. 轮询任务

`GET /v1/images/tasks/{task_id}`

### 6.1 状态机

```
queued（排队，还没轮到工作线程）
   ↓
running（正在打上游，progress=25）
   ↓
completed（成功，progress=100，result 有图）   或   failed（失败，progress=100，error 有原因）
```

`queued → running → completed/failed` 是不可逆的；到达 `completed` / `failed` 后状态不再变化。

### 6.2 响应字段

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 任务号 |
| `status` | string | `queued` / `running` / `completed` / `failed` |
| `progress` | int | **粗粒度**百分比：queued=0、running=25、completed/failed=100。仅供 UI 显示，**不是真实进度** |
| `model` | string | 提交时用的模型名 |
| `provider` | string\|null | 实际打到的渠道实例（成功/失败后才有值，排障用） |
| `edit` | bool | 是否改图任务 |
| `created_at` | int | 提交时间（unix 秒） |
| `completed_at` | int\|null | 结束时间（unix 秒） |
| `elapsed_ms` | int | 已耗时（毫秒）；未完成时是「到现在」 |
| `result` | object\|null | 仅 `completed` 时非空，结构见 §7 |
| `error` | string\|null | 仅 `failed` 时非空，上游原文（如 `upstream 400: bad prompt`） |

### 6.3 响应示例

排队中：

```json
{"id":"imgtask_d233…","object":"image.task","status":"queued","progress":0,
 "model":"gpt-image-2","provider":null,"edit":false,
 "created_at":1796823453,"completed_at":null,"elapsed_ms":0,"result":null,"error":null}
```

成功：

```json
{"id":"imgtask_d233…","object":"image.task","status":"completed","progress":100,
 "model":"gpt-image-2","provider":"lowseek","edit":false,
 "created_at":1796823453,"completed_at":1796823489,"elapsed_ms":36000,
 "result":{"created":1796823489,
           "data":[{"url":"https://img4.lowseek.net/images/2026/12/09/xxx.png",
                    "revised_prompt":"一只橘猫坐在窗台上，写实摄影",
                    "width":1254,"height":1254}],
           "model":"gpt-image-2"},
 "error":null}
```

失败：

```json
{"id":"imgtask_ab12…","status":"failed","progress":100,"provider":"lowseek",
 "elapsed_ms":41000,
 "result":null,
 "error":"上游 400: {\"error\":{\"message\":\"bad prompt\"}}"}
```

### 6.4 轮询节奏建议

- 间隔 **5~10 秒**（图生成最短也要 20 秒，1 秒一次纯属浪费）；
- 总时长上限设 **300 秒**（多参考图最慢约 250 秒；超时还没结果可按失败处理）；
- 网络抖动导致 `5xx`/超时：**退避重试查询**（5s → 10s → 20s），不要重新提交任务（重新提交 = 再扣一次上游成本）；
- 服务端没有「推送/回调」，只能轮询。

---

## 7. 结果结构与取图

### 7.1 两种结果形态

`result.data` 数组与同步接口**完全一致**，每项可能是：

**A. URL 型（大多数渠道）**

```json
{
  "url": "https://img.qlike.top/v1/images/tasks/imgtask_d233…/content?index=0&exp=…&sig=…",
  "url_origin": "https://img4.lowseek.net/images/...png",
  "url_gateway": "https://img.qlike.top/v1/images/tasks/imgtask_d233…/content?index=0&exp=…&sig=…",
  "bytes": 2265945, "mime_type": "image/png",
  "width": 1254, "height": 1254
}
```

v3.23.0 起，**`url` 默认就是网关的签名直链**（上游原链保留在 `url_origin`）：
任务完成时网关已经把图镜像到本机，你去下载走的是 EdgeOne，**不需要任何 `Authorization` 头**，
也不用再受上游图床（`img*.lowseek.net`）跨境慢速的折磨。详见 §7.4。

**B. base64 型（上游只回 b64 的渠道）**

网关把 b64 落盘成文件，结果里同样换成签名直链：

```json
{"url":"https://img.qlike.top/v1/images/tasks/imgtask_d233…/content?index=0&exp=…&sig=…",
 "mime_type":"image/png","bytes":1573204}
```


### 7.2 `GET /v1/images/tasks/{task_id}/content?index=N`

| 参数 | 说明 |
|---|---|
| `index` | 第几张（从 0 开始），对应 `result.data` 的下标，默认 0 |

- 成功：`200`，`Content-Type: image/png|image/jpeg|image/webp`，body 是图片字节；
- 任务结果是 URL 型：`404`，`error.urls` 里给出可直接下载的链接（提示你不用走这里）；
- 文件已过期 / 任务已清理：`404`；
- 任务不属于当前令牌：`404`（不泄露存在性）。

### 7.3 URL 会过期，请立刻转存

- 上游图链是**临时直链**（不同渠道有效期从几小时到一天不等），过期即 403/404；
- 任务记录保留 **24 小时**，之后连任务行和落盘图片一起自动清；清理由**每 10 分钟一次的定时器**执行
  （`QLIKEAPI_CLEAN_INTERVAL`），客户端不发请求也会清，另在提交/查询时顺手再清一次；
- **生产建议**：拿到 `result` 后立刻下载并转存到自己的对象存储 / OSS，别把网关 URL 当长期地址。

---

### 7.4 上游图链下载太慢（国内 2~6 KB/s / Connection reset）

**现象**：拿到 `img*.lowseek.net` 的链接直接下，只有 **2~6 KB/s**，还会 `Connection was reset` 或 200s 超时；
图片是 4~5 MB 的未压缩 PNG，根本下不完。（同一张图在服务器侧首下 2~3 秒，复下 0.3 秒——慢的是跨境 + 冷回源。）

**原因**：每张生成的图都是**全新 URL**，CDN 对它永远是冷缓存（首包 1.0~1.3 秒 + 回源 0.7~1.6 MB/s），
再叠加国内到该 CDN 的跨境链路损耗。

**解法（v3.23.0 默认已生效，客户端不用改代码）**：任务完成时网关把图**镜像到本机**，
`result.data[].url` 直接给网关签名直链（走 EdgeOne）。你如果原本就读 `url`，什么都不用改。

| 字段 | 含义 |
|---|---|
| `url` | **推荐下载地址**：网关签名直链（EdgeOne 加速，无需鉴权头）；bucket 绑了自定义域名时是 R2 公网直链（见 §7.5） |
| `url_origin` | 上游原链（保留备查；可能慢、可能已过期） |
| `url_gateway` | 同 `url`，语义更明确，客户端想显式区分时用 |
| `bytes` / `mime_type` | 镜像后的实际大小与类型（镜像失败时没有这两个字段） |

- 签名直链有效期 **24 小时**（`QLIKEAPI_TASK_LINK_TTL`），过期后仍可用 `Authorization` 走 `/content`；
- 镜像失败（上游 4xx、超过 `QLIKEAPI_MIRROR_MAX_MB`=60MB、超时 60s）**不影响任务成功**，
  只是没有本地副本，`/content` 会退化为网关实时转发（更慢）；
- 想回到「`url` 就是上游原链」的老行为：容器环境变量 `QLIKEAPI_IMAGE_URL_MODE=origin`；
- 完全关掉镜像：`QLIKEAPI_IMAGE_MIRROR=off`（此时 `url` 仍是网关地址但本地无副本，下载即实时代理）。

---

### 7.5 存到对象存储（Cloudflare R2）与多存储聚合

配了 R2 后，任务完成时的流程变成：**下载/解码 → 上传 R2 → 删本地文件**；`/content` 取图时从 R2 流式回给客户端
（上传失败不影响任务成功，本地文件保留照常 `FileResponse`）。

- 对象 key：`tasks/<任务号>/<序号>.<ext>`；到期清理（TTL 3 天）时本地文件、任务行与 R2 对象一起删；
  另建议在 bucket 上配生命周期规则兜底（`uploads/` 下素材也 3 天自动删）。
- **公网直链**：bucket 绑了自定义域名并配置 `QLIKEAPI_R2_PUBLIC_BASE` 后，`result.data[].url` 直接是
  `https://cdn.<域名>/tasks/…`（客户端直连 CF CDN，不占网关带宽）；`url_gateway` 仍是网关签名直链（兜底）。
- **多存储聚合**：控制台「对象存储」页可配多个 R2（不同账号/桶），上传按列表顺序**轮询**，某家失败自动换下一家；
  配置存库（`settings` scope=`storage`，密钥加密）。库里没配时回退 `QLIKEAPI_R2_*` 环境变量那一条。
- 免费额度：每月 10 GB 存储 / 100 万次 Class A / 1000 万次 Class B，出流量免费（按 Cloudflare 账号计，同账号多桶不叠加）。

---

## 8. 删除任务

`DELETE /v1/images/tasks/{id}`

```json
{"ok": true, "id": "imgtask_d233…"}
```

删除会同时删掉落盘文件。不删也会在 24 小时后**自动清理**：后台每 10 分钟跑一次定时清理（`QLIKEAPI_CLEAN_INTERVAL`），
空闲时段同样生效，不依赖客户端再发请求。

---

## 9. 错误码对照

### 9.1 提交阶段（POST）

| 状态码 | 含义 | 处理 |
|---|---|---|
| `202` | 受理成功 | 记 `id`，开始轮询 |
| `400` | `model is required` / 用内部主密钥调异步 | 补 `model`；改用自己的图片站令牌 |
| `401` | 令牌无效 / 已停用 / 已过期 | 换令牌或联系管理员 |
| `402` | 令牌额度用尽 | 充值或提额 |
| `403` | 模型不在令牌白名单 / IP 不在白名单 | 调整令牌配置 |
| `404` | 没有渠道支持这个模型 | 用 `GET /v1/models` 核对模型名（逐字符，含后缀） |
| `429` | 单令牌进行中的任务太多（默认上限 8）/ QPS 超限 | 等前面的任务完成再提交；指数退避 |
| `503` | 所有候选渠道并发已满 | 响应带 `Retry-After: 3`，按提示退避重试 |

### 9.2 轮询阶段（GET）

| 情况 | 处理 |
|---|---|
| `404` | 任务号写错 / 不属于当前令牌 / 已被清理 |
| `200` + `status=queued/running` | 继续等 |
| `200` + `status=completed` | 取 `result.data` |
| `200` + `status=failed` | 读 `error`，调整提示词/参考图后重新提交 |
| `5xx` / 超时 | 退避重试查询（任务本身还在跑，别重新提交） |

### 9.3 失败时扣费吗

**本站不扣。** 费用只在真正出图成功后记账（`tokens.used_cost` / `used_images`）。
但请注意：失败有时是上游自己的问题（上游可能已经扣了它那边的钱），本站不向你收费。

---

## 10. 完整代码示例

### 10.1 Python（requests，含轮询 + 下载）

```python
import time
import requests

BASE = "https://img.qlike.top"
KEY = "sk-你的令牌"
H = {"Authorization": f"Bearer {KEY}"}


def generate_async(prompt, model="gpt-image-2", size="1024x1024", refs=None, timeout=300):
    """提交异步生图 → 轮询 → 下载，返回本地文件路径列表。"""
    path = "/v1/images/edits" if refs else "/v1/images/generations"
    body = {"model": model, "prompt": prompt, "size": size, "async": True}
    if refs:
        body["images"] = refs          # URL 或 data URI，列表
    r = requests.post(BASE + path, headers=H, json=body, timeout=30)
    if r.status_code != 202:
        raise RuntimeError(f"提交失败 {r.status_code}: {r.text[:300]}")
    tid = r.json()["id"]
    print("任务号:", tid)

    deadline = time.time() + timeout
    delay = 5
    while time.time() < deadline:
        try:
            q = requests.get(f"{BASE}/v1/images/tasks/{tid}", headers=H, timeout=20).json()
        except requests.RequestException:
            time.sleep(5)                     # 查询抖动：退避，别重新提交
            delay = min(delay * 2, 20)
            continue
        st = q.get("status")
        if st == "completed":
            return _download(q, tid)
        if st == "failed":
            raise RuntimeError(f"生成失败: {q.get('error')}")
        time.sleep(delay)
        delay = min(delay + 2, 10)
    raise TimeoutError(f"任务 {tid} 超过 {timeout}s 未完成")


def _download(task, tid):
    out = []
    for i, item in enumerate(task["result"]["data"]):
        url = item["url"]
        # 只有 content 端点需要鉴权
        hdr = H if "/v1/images/tasks/" in url else {}
        data = requests.get(url, headers=hdr, timeout=120)
        data.raise_for_status()
        ext = "png" if "png" in data.headers.get("content-type", "png") else "jpg"
        p = f"{tid}_{i}.{ext}"
        open(p, "wb").write(data.content)
        out.append(p)
    return out


if __name__ == "__main__":
    print(generate_async("一只橘猫坐在窗台上，阳光侧照，写实摄影"))
```

### 10.2 Node.js（fetch，Node 18+）

```javascript
const BASE = 'https://img.qlike.top';
const KEY = 'sk-你的令牌';
const H = { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' };

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function generateAsync(prompt, model = 'gpt-image-2') {
  const r = await fetch(`${BASE}/v1/images/generations`, {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ model, prompt, size: '1024x1024', async: true }),
  });
  if (r.status !== 202) throw new Error(`提交失败 ${r.status}: ${await r.text()}`);
  const { id } = await r.json();

  for (let i = 0, delay = 5000; i < 60; i++) {
    let q;
    try {
      q = await (await fetch(`${BASE}/v1/images/tasks/${id}`, { headers: H })).json();
    } catch (e) { await sleep(5000); continue; }   // 查询抖动：退避，别重提
    if (q.status === 'completed') return q.result.data;
    if (q.status === 'failed') throw new Error(`生成失败: ${q.error}`);
    await sleep(delay);
    delay = Math.min(delay + 2000, 10000);
  }
  throw new Error('轮询超时');
}

generateAsync('一只橘猫坐在窗台上，写实摄影').then(console.log).catch(console.error);
```

### 10.3 PHP（curl）

```php
<?php
$base = 'https://img.qlike.top';
$key  = 'sk-你的令牌';

function req($method, $url, $key, $body = null) {
    $ch = curl_init($url);
    $headers = ["Authorization: Bearer $key"];
    if ($body !== null) { $headers[] = 'Content-Type: application/json'; }
    curl_setopt_array($ch, [
        CURLOPT_CUSTOMREQUEST  => $method,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_HTTPHEADER     => $headers,
        CURLOPT_TIMEOUT        => 30,
    ]);
    if ($body !== null) curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode($body, JSON_UNESCAPED_UNICODE));
    $res  = curl_exec($ch);
    $code = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);
    return [$code, json_decode($res, true)];
}

[$code, $r] = req('POST', "$base/v1/images/generations", $key, [
    'model' => 'gpt-image-2', 'prompt' => '一只橘猫坐在窗台上，写实摄影',
    'size'  => '1024x1024', 'async' => true,
]);
if ($code !== 202) exit("提交失败 $code\n");
$tid = $r['id'];

for ($i = 0; $i < 60; $i++) {
    [$c, $q] = req('GET', "$base/v1/images/tasks/$tid", $key);
    if (($q['status'] ?? '') === 'completed') { print_r($q['result']['data']); break; }
    if (($q['status'] ?? '') === 'failed')    { exit("失败: {$q['error']}\n"); }
    sleep(6);
}
```

### 10.4 只要一个「提交即返回」的极简客户端

如果你的程序只负责下单、由另一个进程轮询：

```bash
curl -s -X POST https://img.qlike.top/v1/images/generations \
  -H "Authorization: Bearer sk-你的令牌" -H "Content-Type: application/json" \
  -d '{"model":"gpt-image-2","prompt":"x","async":true}' | jq -r .id
```

把输出写进你的队列表，1 秒内返回，不占连接。

---

## 11. 并发、配额与容量

| 项 | 默认值 | 说明 | 服务端可调 |
|---|---|---|---|
| 单令牌同时进行中的任务 | **8** | 超了提交直接 `429` | `QLIKEAPI_ASYNC_MAX_ACTIVE` |
| 后台并发生图线程 | **6** | 队列里的任务按顺序占用线程 | `QLIKEAPI_ASYNC_WORKERS` |
| 任务 / 结果保留 | **24 小时**（本实例配 3 天） | 到期任务行 + 落盘图片 + R2 对象一起清 | `QLIKEAPI_TASK_TTL` |
| 清理定时器 | 每 **10 分钟** | 空闲时也清；不靠「下次请求顺手清」 | `QLIKEAPI_CLEAN_INTERVAL` |
| 渠道级并发闸门 | 按渠道 `max_concurrency` | 渠道满时换下一档渠道，而不是傻等 | 渠道 `options` |
| 取图镜像 | 开（`add`） | 任务完成时把上游图下载到本机，给签名直链 | `QLIKEAPI_IMAGE_MIRROR`（off 关闭） |
| 对象存储（R2） | 关（不配即本机磁盘） | 控制台「对象存储」页配多个 R2 轮询上传（库里没配才读 `QLIKEAPI_R2_*` 环境变量）；图片存 R2、删本地文件，取图从 R2 流式回 | 控制台「对象存储」页 / `QLIKEAPI_R2_ACCOUNT_ID` / `_BUCKET` / `_ACCESS_KEY` / `_SECRET_KEY` |
| R2 公网域名 | 空（继续走网关签名直链） | bucket 绑了自定义域名时填它，结果 `url` 直接给 `https://cdn.…/tasks/…` | `QLIKEAPI_R2_PUBLIC_BASE` |
| 单张镜像上限 | 60 MB | 超过就不镜像（只留实时转发） | `QLIKEAPI_MIRROR_MAX_MB` |
| 签名直链有效期 | 24 小时（本实例配 3 天） | 与任务 TTL 同寿命 | `QLIKEAPI_TASK_LINK_TTL` |
| 单次查询超时 | 无（查询很快） | 轮询接口只读库 | — |

**给客户端的建议**：

- 批量跑图时，自己控制**同时提交数 ≤ 8**，否则会收到 429；
- 429 不要立刻重试，等 10~30 秒；
- 每个提交只产生一次上游成本，**失败重试 = 重新提交一个新任务**，别复用旧任务号。

---

## 12. 排障 FAQ

**Q1：`202` 之后一直 `queued` 不动？**
说明前面积压的任务占满了后台线程（默认 6 路）。等，或者降低自己的并发。若超过 10 分钟仍是 `queued`，把任务号发给管理员查。

**Q2：`400 异步生图仅支持用本服务签发的访问令牌调用`**
你用的是内部主密钥（New API 那把）或控制台会话。异步只对图片站的 `sk-` 令牌开放，见 §3.2。

**Q3：`404 没有渠道实例支持模型`**
模型名必须逐字符一致（含后缀如 `-flare`）。用 `GET /v1/models` 或 `GET /v1/route-preview?model=xxx` 核对。

**Q4：`429 该令牌同时进行的生图任务已达上限`**
等自己的任务完成，或让管理员调 `QLIKEAPI_ASYNC_MAX_ACTIVE`。

**Q5：任务 `failed`，错误是 `upstream 400: ...`**
请求本身被上游拒绝（提示词被审核、参考图格式不对、字段口径不符）。按 `error` 原文调整；这类失败**不计费**。

**Q6：任务 `failed`，错误是 `上游返回里没有图片` 或 `ReadTimeout`**
上游挂了或超时。管理员侧会自动走降级链；你可以稍后重新提交。

**Q7：`content` 返回 404，但 `status` 是 completed？**
你的任务是 URL 型，直接下 `result.data[].url`。`error.urls` 也会把链接列出来。

**Q8：`content` 返回 403 / 401？**
`content` 地址不是公开链接，必须带**当初提交任务的那把令牌**。

**Q9：任务号还能查多久？**
24 小时（默认）。上游图链通常更短，务必立刻转存。

**Q10：能不能一次提交多张（n>1）？**
可以，`n` 照传；结果 `result.data` 会有多项，`content` 用 `index=0..n-1` 分别取。

**Q11：怎么确认到底走了哪个渠道？**
看 `provider` 字段（成功/失败后都有值）。服务端日志里还有 `task` 号可对账。

**Q12：同步接口会被异步影响吗？**
不会。不传 `async` 就是原样同步；`async:false` 也不算异步字段，不会转发给上游。

---

## 13. 同步 → 异步 迁移对照

| 项 | 同步（原样） | 异步（本文档） |
|---|---|---|
| 请求 | 少一个字段 | 多 `"async": true` |
| 返回码 | `200` + 一个完整 `data[]` | `202` + `{id, status:"queued"}` |
| 拿到图 | 立刻 | 轮询后，`result.data` 结构相同 |
| 失败表达 | HTTP `4xx/5xx` + `error` | HTTP `200` + `status:"failed"` + `error` |
| 连接占用 | 一个连接 20~250 秒 | 提交 1 秒 + 每次查询几十毫秒 |
| 客户端超时 | 必须 ≥ 最慢一张（建议 300 秒） | 只需覆盖单次查询（20 秒够） |

**迁移三步**：

1. 把 `POST` 返回体的解析从「读 `data`」改成「读 `id`」（其他字段名不一样：同步是 `created`，异步是 `created_at`）；
2. 加一个轮询循环（参考 §10 代码），`result.data` 的解析方式与同步完全一致；
3. 图链立刻转存（URL 有效期比任务短）。

---

## 14. 快速自检清单

- [ ] Base URL 用 `https://img.qlike.top`（不是 `api.qlike.top`）
- [ ] 用图片站签发的 `sk-` 令牌（不是内部主密钥）
- [ ] 提交带 `async: true`，拿到 `id` 且状态码是 **202**
- [ ] 轮询间隔 5~10 秒，总上限 ≥ 300 秒
- [ ] 查询遇到 5xx 只退避重试查询，**不重新提交**
- [ ] 只在 `status=completed` 时读 `result.data`
- [ ] URL 型直接下载；`content` 型带 `Authorization` 头
- [ ] 拿到图立刻转存到自己的存储
- [ ] 批量任务同时提交 ≤ 8，429 时退避
- [ ] 失败重试 = 新任务（新 `async` 提交），不复用旧任务号

---

## 15. 附录：服务端实现要点（运维 / 排障用）

- 模块：`app/imagetasks.py`（任务面）、`app/relay.py::route_images()`（复用同步路由链）
- 存储：SQLite 表 `image_tasks`（任务行 + 结果 JSON + 落盘文件路径）；落盘目录 `<DB 目录>/task-images/`
- 执行：模块级 daemon 线程 × `QLIKEAPI_ASYNC_WORKERS`（默认 6）+ FIFO 队列；任务归属令牌
- 计费：走 `invoke_provider()` 的成功分支，与同步同口径（按次，`model_prices` 阶梯价同样生效）
- 日志：提交换行 `kind=client`、`public_path=/v1/images/async`、`http_status=202`，`response_snippet` 里带 `{"task": "imgtask_..."}`；
  结果行是正常 `kind=relay` + `kind=router`，router 行的 snippet 里同样带 `task` 字段可串联
- 相关环境变量：`QLIKEAPI_ASYNC_WORKERS`、`QLIKEAPI_TASK_TTL`、`QLIKEAPI_CLEAN_INTERVAL`、`QLIKEAPI_ASYNC_MAX_ACTIVE`、
  `QLIKEAPI_PUBLIC_BASE`（拼 `content` 绝对地址，默认 `https://img.qlike.top`）
- 版本：`GET /healthz` 返回 `version`，异步面需 ≥ `3.22.0`

---

*文档版本 v1.4 · 2026-12-09 · 对应 qlikeapi-plugins v3.23.1*

> v1.1：补充「参考图 URL 由网关自己抓取」的实测口径与失败边界（§5.3）。
> v1.2：补上游无外网出口的实测证据（lowseek 自拉 URL 必失败，curl 7）。
> v1.3：新增「图链镜像 + 签名直链」：`url` 默认指向网关（EdgeOne），上游图床慢速不再影响下载（§7.4）。
> v1.4：清理改为「10 分钟定时器 + 请求时顺手清」双保险，空闲时段也会自动删过期图片。
