# codex-xai-video

[Codex](https://developers.openai.com/codex) 插件：给 Codex 增加一个 `xai_generate_video` 工具，用 xAI Grok Imagine 根据文字或图片生成短视频并保存成 MP4。

由 [omp-xai-video](https://github.com/linyqh/omp-xai-video) 移植而来，xAI 调用逻辑（提交、轮询、下载、防重复扣费）完全一致；区别只在宿主接入方式：这里是一个零依赖的本地 stdio MCP 服务，通过 Codex 插件市场安装。

## 功能

- **文生视频 / 图生视频**：只给 `prompt` 是文生视频；再给 `image` 就把这张图当作第一帧做动画。
- **多图参考**：用 `reference_images` 指定角色、道具和风格，最多 14 张，不固定出现时间。
- **控制首尾帧和关键帧**：`image` 指定开头，`last_frame` 指定结尾，`keyframes` 在中间最多指定 4 个画面。可以分别使用，也可以与多图参考组合。
- **可指向自己的服务地址**：在 `~/.codex/xai-video.json` 配置 `baseUrl`，视频请求就发到你的中转或代理服务。
- **防止重复扣费**：xAI 接受任务之后，无论轮询失败、任务失败、下载失败、写文件失败还是你手动取消，都只报告任务 ID（有视频地址时一并给出），绝不自动重新提交。
- **轮询容错**：网络错误、408/429/5xx、响应体损坏都算临时故障，连续 6 次才放弃；遇到 401 会重新取 key 后继续查询同一个任务。
- **进度回报**：Codex 中可以看到 `xAI job … submitted` / `pending (35s)` 之类的进度。

## 前置条件

- Codex CLI 或 ChatGPT 桌面版里的 Codex（已在 codex-cli 0.165 验证）
- Node.js 20+：优先使用 Codex 自带的 Node，找不到时用 `PATH` 里的 `node`
- 一份 xAI API key，或者你自己的 xAI 兼容视频服务

插件已附带打包好的 `plugins/xai-video/dist/server.mjs`，安装时不需要 `npm install`。

## 一键安装

```bash
codex plugin marketplace add https://github.com/linyqh/codex-xai-video.git && codex plugin add xai-video@codex-xai-video
```

装完后新开一个 Codex 会话即可使用（已在运行的会话不会加载新插件）。然后按下文「配置凭据」设置 xAI key。

- 仓库公开，走 HTTPS 安装，不需要 SSH key。
- 只装了 ChatGPT 桌面版、终端里没有 `codex` 命令时，用桌面版自带的 CLI：

  ```bash
  CODEX=/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex
  "$CODEX" plugin marketplace add https://github.com/linyqh/codex-xai-video.git && "$CODEX" plugin add xai-video@codex-xai-video
  ```

### 让 Codex 帮你装

在 Codex（CLI 或 ChatGPT 桌面版）里新建一个任务，发送这一句，运行命令时请求的权限批准即可：

```text
按 https://github.com/linyqh/codex-xai-video/blob/main/INSTALL.md 的步骤帮我安装这个 Codex 插件。
```

具体步骤见 [INSTALL.md](INSTALL.md)。

常用管理命令：

| 用途 | 命令 |
|---|---|
| 安装指定版本 | `codex plugin marketplace add https://github.com/linyqh/codex-xai-video.git --ref v1.0.0`，再 `codex plugin add xai-video@codex-xai-video` |
| 更新 | `codex plugin marketplace upgrade codex-xai-video && codex plugin add xai-video@codex-xai-video` |
| 查看状态 | `codex plugin list` |
| 卸载 | `codex plugin remove xai-video@codex-xai-video && codex plugin marketplace remove codex-xai-video` |

## 配置凭据

插件按下面的顺序查找凭据，用找到的第一个：

1. `~/.codex/xai-video.json`（设置了 `CODEX_HOME` 时为 `$CODEX_HOME/xai-video.json`）里的 `apiKey`
2. 环境变量 `XAI_API_KEY`，请求官方地址 `https://api.x.ai/v1`

都没有时工具直接返回错误，不会发出任何请求。

### 方式一：环境变量

```bash
export XAI_API_KEY="xai-..."
```

Codex 只会把白名单里的环境变量传给 MCP 服务，本插件已声明 `XAI_API_KEY`。注意从程序坞启动的桌面版 Codex 不一定能读到 `~/.zshrc` 里的变量；这种情况请用方式二。

### 方式二：配置文件（可自定义地址）

`~/.codex/xai-video.json`：

```json
{
  "baseUrl": "https://relay.example.com/v1",
  "apiKey": "xai-xxxxxxxx"
}
```

| 字段 | 说明 |
|---|---|
| `baseUrl` | 可省略，省略时用 `https://api.x.ai/v1` |
| `apiKey` | 直接写 key；以 `!` 开头时执行这条命令并取其输出作为 key，例如 `"!op read op://dev/xai/key"`。遇到 401 时会重新执行命令取新 key |

- 文件里没有 `apiKey` 时会被跳过，改用 `XAI_API_KEY` 请求官方地址。结果里会写明用的是哪个来源，比如 `xai-video/grok-imagine-video` 或 `xai/grok-imagine-video`。
- 每次调用工具都会重新读取这个文件，修改后不需要重启 Codex。
- 建议 `chmod 600 ~/.codex/xai-video.json`。

### 自定义服务需要实现的接口

| 请求 | 用途 | 关键字段 |
|---|---|---|
| `POST {baseUrl}/videos/generations` | 提交任务 | 请求体：`model`、`prompt`、`duration`、`aspect_ratio`、`resolution`、`image.url`、`last_frame.url`、`reference_images[].url`、`keyframes[].image.url` 和 `keyframes[].timestamp_s`；响应：`request_id` |
| `GET {baseUrl}/videos/{request_id}` | 查询进度 | `status` 取值 `pending` / `done` / `failed` / `expired`；完成时 `video.url`；可选 `usage.cost_in_usd_ticks`（单位 1e-10 美元） |
| `GET {video.url}` | 下载视频 | 视频文件本身 |

所有请求都带 `Authorization: Bearer <key>`。`video.url` 可以是相对路径（如 `files/abc.mp4`），这时会带着 key 到你服务的同一域名下下载；如果是其他域名的完整地址（比如 xAI 的 CDN 预签名链接），下载时不带 key。

使用中转服务时，请确认它支持目标模型、透传上述图片字段，并允许上传多图编码后的请求体。服务拒绝请求时，插件不会删图、降低分辨率或换模型重新提交。

## 使用

在 Codex 会话里直接描述你要的视频：

```
生成一段 5 秒的视频：一只橘猫在窗台上伸懒腰，镜头缓慢推近，720p，16:9，保存到 videos/cat.mp4
```

```
把 ./assets/logo.png 做成一段 3 秒的动画：logo 从中心淡入并轻微旋转
```

非交互方式：

```bash
codex exec "用 xai_generate_video 生成一段 2 秒 480p 的视频：红色小球在木地板上弹跳"
```

### 同时使用参考图、首尾帧和关键帧

在 Codex 里可以直接说：

> 用骑车图 start.png 做首帧、望海图 end.png 做尾帧。让 whale.png 里的气球载着 crab.png 里的小螃蟹飞过，第 4 秒使用相遇画面 hello.png。生成 8 秒 720p 视频，保存到 ~/Movies/coast.mp4。

对应的 `xai_generate_video` 工具参数（假设素材在 `~/Pictures/coast/`）：

```json
{
  "prompt": "鹈鹕沿海骑行。<IMAGE_1> 中的气球载着 <IMAGE_2> 中的乘客飞过。鹈鹕抬头打招呼，随后下车望向海面。",
  "image": "~/Pictures/coast/start.png",
  "last_frame": "~/Pictures/coast/end.png",
  "reference_images": ["~/Pictures/coast/whale.png", "~/Pictures/coast/crab.png"],
  "keyframes": [{ "image": "~/Pictures/coast/hello.png", "timestamp_s": 4 }],
  "duration": 8,
  "resolution": "720p",
  "output_path": "~/Movies/coast.mp4"
}
```

- **参考图编号**：没有首帧时，按数组顺序从 `<IMAGE_0>` 开始。指定 `image` 时，首帧占用 `<IMAGE_0>`，第一张参考图改为 `<IMAGE_1>`。插件不会改写提示词。
- **控制开头或结尾**：可以只给尾帧，由模型生成开头。把同一张图用作首尾帧可制作循环动画，动作衔接还取决于提示词和模型。
- **关键帧时间**：`timestamp_s` 支持小数，必须大于 0 且小于时长；未给 `duration` 时按默认 8 秒检查。时间按最近的 1/3 秒对齐，不能与其他关键帧或已指定的首尾帧落在同一时间格。

### 工具参数

所有图片字段接受公网图片 URL、base64 图片 data URL、本地 PNG / JPEG / WebP 绝对路径或 `~/` 路径。本地图片会编码后上传给配置的服务；文件无法读取或格式不支持时，整次请求在本地终止。

| 参数 | 必填 | 说明 |
|---|---|---|
| `prompt` | 是 | 画面内容、动作、镜头运动 |
| `image` | 否 | 第一帧图片；单图动画使用原图比例 |
| `last_frame` | 否 | 最后一帧图片 |
| `reference_images` | 否 | 1–14 张图片组成的有序数组 |
| `keyframes` | 否 | 1–4 个 `{ "image": "图片路径", "timestamp_s": 秒数 }` 对象组成的数组 |
| `duration` | 否 | 时长，整数秒，1–15；不填用服务端默认值 |
| `aspect_ratio` | 否 | `16:9`、`9:16`、`1:1`、`4:3`、`3:4`、`3:2`、`2:3` |
| `resolution` | 否 | `480p`、`720p`、`1080p` |
| `model` | 否 | 默认按下表选择；显式指定的模型不自动替换 |
| `output_path` | 是 | MP4 保存位置，必须是绝对路径或以 `~/` 开头，会自动创建父目录 |

### 自动选模和限制

| 输入 | 自动选择 | 最长时长 | 最高分辨率 |
|---|---|---|---|
| 文字或单张首帧，未要求 1080p | `grok-imagine-video` | 15 秒 | 720p |
| 文字或单张首帧，要求 1080p | `grok-imagine-video-1.5` | 15 秒 | 1080p |
| 参考图、尾帧、关键帧任意组合，可带首帧 | `grok-imagine-video-1.5` | 15 秒 | 720p |

显式指定 `grok-imagine-video` 时，参考模式最多 7 张图、最长 10 秒，不可同时固定首帧，也不支持尾帧或关键帧。`grok-imagine-video-1.5-lite` 仅支持文字或单张首帧。显式使用中转自定义模型名时，插件仍检查通用参数，具体模型能力由服务端决定。

官方文档：[视频模型支持范围](https://docs.grok.com/developers/model-capabilities/video/overview) · [多图参考与帧控制](https://docs.grok.com/developers/model-capabilities/video/reference-to-video)

### 路径和授权

Codex 从插件目录启动 MCP 服务，并且不会把会话的工作目录告诉服务，所以本地路径必须是绝对路径。你照常说"保存到 videos/cat.mp4"即可，Codex 会自己换算成绝对路径；传相对路径时工具会直接拒绝，不提交任务。

MCP 服务不在 Codex 的沙箱里运行，所以即使会话是只读沙箱，视频也能写入。

每次调用都会产生费用，Codex 默认会在调用前请求你批准；`codex exec` 这类无法弹出确认的非交互模式下，需要用 `--dangerously-bypass-approvals-and-sandbox` 等方式放行，否则调用会被拒绝。

## 计费与失败处理

| 情况 | 是否扣费 | 插件的处理 |
|---|---|---|
| 参数不合法、图片读不了、`output_path` 是目录、没有凭据 | 不扣费 | 提交前就拒绝 |
| xAI 拒绝提交（如 400、key 无效） | 不扣费 | 返回 xAI 给出的原因 |
| 已经提交后出错（轮询失败、任务失败、超过 20 分钟、下载或写文件失败、你取消了） | 可能已扣费 | 返回任务 ID 和视频地址（有的话），不重新提交 |

工具超时设为 30 分钟（`tool_timeout_sec: 1800`），大于插件自身 20 分钟的轮询上限，避免 Codex 先超时而丢掉任务 ID。

## 开发

需要 [Bun](https://bun.sh)。

```bash
bun install          # 安装开发依赖（类型定义、TypeScript）
bun test             # 本地验证图片、请求体、参数限制、凭据和防重复提交，不调用付费服务
bun run check        # 类型检查
bun run build        # 打包到 plugins/xai-video/dist/server.mjs（改完源码必须重新打包并提交）
```

本地调试：`codex plugin marketplace add .` 后 `codex plugin add xai-video@codex-xai-video`；改代码后重新 build 并再次 `codex plugin add` 刷新缓存。

目录结构：

```
INSTALL.md                           # 给 Codex 执行的安装步骤
.agents/plugins/marketplace.json     # 插件市场清单
plugins/xai-video/
  .codex-plugin/plugin.json          # 插件清单
  .mcp.json                          # MCP 服务声明（环境变量白名单、超时）
  scripts/launch-mcp                 # 查找 Node 并启动服务
  dist/server.mjs                    # 打包产物（提交到仓库）
src/
  server.ts                          # stdio MCP 协议：initialize / tools/list / tools/call / 取消 / 进度
  tool.ts                            # 工具定义、参数校验、图片与输出路径处理
  credentials.ts                     # 凭据解析
  xai.ts                             # xAI 视频接口：提交、轮询、下载，以及失败处理
test/
```

发布新版本：同步修改 `package.json`、`plugins/xai-video/.codex-plugin/plugin.json` 和 `src/server.ts` 里的版本号，`bun run build`，提交后打上 `vX.Y.Z` 标签并推送。
