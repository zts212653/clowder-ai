# 断网文字对话复演器

可选的本机模型替身。用两段合成文字核对成员路由、续聊和回复回传。无需账号，只返回固定格式的离线模拟消息。请勿输入私密内容。此项测试不能证明真实模型、账号或全部 16 个成员可用。

## 在独立的 Linux 实验机上复验

准备你控制的断网专用 Linux、Python 3.11 或更高版本和要测试的受信任成员程序。使用普通用户，实验机仅有已启用的回环接口 `lo`，不要挂载个人主目录、真实项目或账号。保留随包的 `linux/verify_codex_flow.py`，替身只调用其中负责生成文本事件的 `_message_sse`。替身不会启动成员、配对器或驱动。

1. 保持 `linux/demo/` 目录层级，手工把 `linux/demo/offline-models.example.json` 复制为 `linux/offline-models.json`。若已有配置，先核对内容，避免覆盖。配置须为独立普通文件，归当前用户或系统所有，组和其他用户不可写。替身使用固定端口和模型，只有驱动读取这份配置。
2. 在 `linux/` 下单独运行 `python3 -I -B demo/offline_models.py`。等到终端显示 `OFFLINE_MODELS_READY`，表示八个端口均已就绪。未就绪时停止本轮复验，检查身份、网卡、文件层级和端口占用。
3. 在另一终端的 `linux/` 下手动运行 `python3 -I -B run_members.py --topics --offline-models`，按工作台说明手动配对。仅选择已经准备好的成员发文字。遇到登录、信任目录或工具审批提示，请保持拒绝。
4. 先向同一成员依次发送下表两行文字，再切换到另一成员重复第一行。每次只输入文字本身，不加引号、空格或换行。检查回复里的「离线模拟」、成员 ID、长度和摘要。
5. 完成后手动解除配对，停止驱动，再在替身终端按 Ctrl+C。两者独立运行。下次不想使用模拟模型时，运行驱动时省略 `--offline-models`。

| 输入 | 字符数 | UTF-8 字节 | SHA-256 前 12 位 |
| --- | ---: | ---: | --- |
| `猫咖QA-1234` | 9 | 13 | `2031f11ae46a` |
| `猫咖QA-1235` | 9 | 13 | `fc6390013d6f` |

例如，Pi 第二次回复应包含本轮摘要 `fc6390013d6f`、背景 1 轮和上一条摘要 `2031f11ae46a`。切换成员或话题后，首轮应没有历史摘要。模拟服务识别驱动附加的历史前缀并分离本轮输入。DSH 新建会话在用户消息后追加环境信息，因此取首条用户文字。Gemini 从最后一条用户消息的 parts 读取文本。若客户端添加说明、改写或拆分正文，结果可能不同。摘要不符时需继续查证，不能仅凭收到回复判定通过。

## 固定接口

与源码 `driver/README.md` 的八项公开配置一致。只监听 IPv4 `127.0.0.1`。不接受地址、端口、模型名或凭据启动参数。

| 成员与回复 ID | 端口 | 模型 | 允许的 POST 目标 | 返回格式 |
| --- | ---: | --- | --- | --- |
| Codex · `codex` | 18003 | `mock-model` | `/v1/responses` | 仅 SSE |
| OpenCode · `opencode` | 18004 | `reader` | `/v1/chat/completions` | SSE 或 JSON |
| Pi · `pi` | 18005 | `mock-model` | `/v1/chat/completions` | SSE 或 JSON |
| Claude Code · `claude` | 18006 | `mock-model` | `/v1/messages` 或 `/v1/messages?beta=true` | SSE 或 JSON |
| Qwen Code · `qwen` | 18007 | `offline` | `/v1/chat/completions` | SSE 或 JSON |
| Gemini CLI · `gemini` | 18008 | `gemini-3-flash-preview` | `/v1beta/models/gemini-3-flash-preview:streamGenerateContent?alt=sse` | SSE |
| Kimi Code · `kimi` | 18009 | `mock-model` | `/v1/chat/completions` | SSE 或 JSON |
| DeepSeek · `deepseek` | 18010 | `mock-model` | `/v1/chat/completions` | SSE 或 JSON |

- 仅 HTTP/1.1、对应的回环 Host、明确的 Content-Length 和 UTF-8 JSON。拒绝其他目标、重复请求头和重复 JSON 键、压缩、分块传输和 Cookie。可省略认证头，提供时仅接受驱动的固定无效占位值。
- 串行处理，一次连接一个请求。每端口每 10 秒最多接收 20 次连接，超限拒绝。请求头含请求行最多 16 KiB，模型请求体最多 2 MiB，读取限时约 5 秒。模型请求体还包含 CLI 环境描述，工作台单条用户输入仍限 1024 字节。
- 超过连接频率或请求头上限时，服务会提前拒绝请求。若客户端仍在发送，可能只看到连接重置，无法读到 HTTP 429 或 431。请先核对频率和体积。连接重置本身不能证明触发了哪一项限制。
- 不保存或打印请求、正文和摘要。回复包含本轮文字特征，有背景时另列背景轮数和上一条用户文字摘要。工作台本身仍显示会话历史。摘要可用于核对合成文本，不能用来保护秘密。
- 启动、等候、收包和回复前复查用户及网卡。检测到其他接口（包括关闭的网卡）或无法确认隔离时，关闭全部监听。终端出现 `OFFLINE_MODELS_STOPPED` 表示检查、加载或运行失败。参数或平台不符返回 2，其他失败返回 1。Ctrl+C、SIGTERM、SIGHUP 或满 40 分钟正常退出。回环服务无法隔离同机其他进程。

## 隔离自测

打包时将本目录完整放入 `linux/demo/`。不要预置 `linux/offline-models.json`。

在临时目录放入 `offline_models.py`、`offline-models.example.json` 和 `test_offline_models.py`，进入该目录运行 `python3 -B -m unittest -v test_offline_models`。14 项测试仅使用合成消息、模拟网卡、Codex 序列化替身和系统分配的临时回环端口，无需安装成员程序。覆盖八个成员的回复格式、历史提取、两条手工样例、异常请求、限流、体积边界和端口回收。实际 ARM64 Linux 环境、官方 CLI 及窗口交互需单独核验。
