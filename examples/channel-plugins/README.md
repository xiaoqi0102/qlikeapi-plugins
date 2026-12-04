# 渠道插件示例（不进 Docker 镜像，仅作版本化留档）

这里放**面板安装型**渠道插件的源码备份。它们运行时的落盘位置是容器里的
`QLIKEAPI_PLUGIN_DIR`（默认 `/data/plugins`，宿主机 `data/plugins/`），而 `data/` 是
**git 忽略**的（运行时数据/密钥不入库），所以把源码同时在这里留一份，避免只存在那台机器上。

> `app/channels/*.py` 是**内置**插件（随镜像发布）；这里的是**外挂**插件（走面板「渠道插件」装）。
> 两者都是同一个 `Channel` 契约，区别只是加载路径与「面板只读」与否。

## tudou.py —— AI-Tudou（土豆API）

- 站点：https://api.ai-tudou.net （Bearer）
- 一个实例覆盖两面，按模型名自动分流：
  - `gemini-*` → Gemini 原生 `POST /v1beta/models/{model}:generateContent`
    （`generationConfig.responseModalities` 固定 `["TEXT","IMAGE"]`；`imageConfig.{aspectRatio,imageSize}` 控比例/分辨率，
    imageSize 必须大写 `1K/2K/4K`；参考图**只吃 base64** 的 `inlineData`，且**图片 parts 放在文本前**）
  - `gpt-image-2-all` → 异步 `POST /v1/images/generations/async` → 轮询 `GET /v1/tasks/{task_id}`
    （结果在 `data.result.images[0].url[0]`，`url` 本身是数组；由插件 `poll()` 钩子兜成同步结果）
- 落地方式：面板「渠道插件 → 添加插件」贴源码 → 校验 → 安装；或直接写进 `data/plugins/tudou.py`（保存即热重载）。
- 实例参数：`protocol=tudou`、`base_url=https://api.ai-tudou.net`、`auth_mode=bearer`、key 填站点 API Key。
  建议 `priority` 给低值当**兜底**，避免把既有渠道的流量抢走。

## lupi.py —— 噜皮生图（异步任务）

- 站点：https://image.mlgb7.com （Bearer；免费额度靠每日签到，`site_type=manual`）
- 提交异步任务（202 + `task_id`）→ 轮询 `GET /api/image-tasks?ids=…` 取图；
  **强制 `async=true`**，避免前置 Cloudflare 在同步模式下 524 掐断。
- 参考图只认 `POST /v1/images/edits` 的 **multipart 文件上传**（`image=@file`）：
  JSON 里塞 data URI 它会收下但**静默忽略**，表现为「参考图不生效」。
- 落地方式同上面 tudou.py：写进 `data/plugins/lupi.py`（保存即热重载）。
- 实例参数：`protocol=lupi`、`base_url=https://image.mlgb7.com`、`auth_mode=bearer`。

## bailisuanli.py —— 百里算力（gpt-image 生图）

- 站点：https://bailisuanli.cn （Bearer，密钥形如 `sk-bl…`；文档 https://bailisuanli.cn/docs；`site_type=manual`，余额只能登录网页看）
- 自述「标准 OpenAI 兼容」，但实测有两条硬口径：
  - `POST /v1/images/generations` 走 JSON 正常，`size` 原样生效（1024x1024 上游会放大成 1254x1254；
    2048x1536 / 3840x2160 精确），响应 `data[]` 固定同时带 `url` + `b64_json` + `mime_type/width/height`，输出 jpeg；
  - `POST /v1/images/edits` **只认 multipart/form-data**：JSON 体哪怕字段齐全也回 `{"error":{"message":"缺少 model"}}`；
    `image=<公网 URL>` 时上游自己去拉，imgbb 这类图床对机房 IP 回 503（提示「本次未扣费」）；`image=@file` 才稳。
- 因此插件声明 `ref_input="base64"`：relay 先把公网 URL 在内存里下成 data URI，插件只解码成 multipart 文件，
  **绝不让上游去拉第三方图床**。有参考图时一律改走 edits（generations 里塞 image 数组不保证生效）。
- 实例参数：`protocol=bailisuanli`、`base_url=https://bailisuanli.cn`、`auth_mode=bearer`、
  `model_map` 只放 gpt-image 系列（上游还有 seedream / nano-banana，本插件默认不接）。
- 成本价：gpt-image-2 ¥0.0085/张、2.5 系 ¥0.0088/张、2.6 系 ¥0.01/张（官网价）。


## lowseek.py —— LowSeek（gpt-image 生图 · 按尺寸计费）

- 站点：https://api.lowseek.ai/v1（Bearer，`sk-…`；站方无公开文档，口径为实测；`site_type=manual`）
- **默认只回 b64_json**（PNG 约 2 MB、慢一倍）→ 传 `"response_format":"url"` 才回 `url`（400 B、快一倍）。
  插件默认钉成 url，只有客户端明确要 `b64_json` 时才保留。
- `POST /v1/images/edits` 三种写法只有一种稳：
  - JSON + `image:[url]` → 400 `images[].image_url is required`
  - JSON + `images:[{image_url: URL}]` → 200（要上游自己去拉这个 URL）
  - JSON + `images:[{image_url: data URI}]` → 400 `upstream_text_reply`（上游把 base64 当聊天）
  - multipart `image=@file`（可重复）→ 200 ✅
- 插件做法同 bailisuanli：`ref_input="base64"`，参考图由 relay 内联、插件解码成 multipart 文件。
- 计费按**最长边**：≤1024 ¥0.005/张、≤2048 ¥0.006/张、>2048 ¥0.02/张。
  2560x1440 / 1536x2304 / 1600x2400 都按 4K 计费；要 2K 价用 2048x1152 / 2048x1536 / 1365x2048。
- 实测尺寸：1024x1024 → 上游回 1254x1254；2048x1536 精确。

