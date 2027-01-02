# 鸿蒙 PC 0.0.8 工作台的 ACP 与 Kimi Wire 文本接入

按 [工作台协议](../FLEET.md) 实现。打包时只取 [member_acp.py](member_acp.py)，与 `run_members.py` 放在同一目录。仅用 Python 3.11 标准库，运行目标为断网的普通用户 Linux 实验环境。测试替身不进入运行包。

## Kimi 离线模式

Kimi 1.52.0 的 ACP 入口会在创建会话时检查 OAuth 状态。本实验没有登录。显式启用本机模拟配置时，启动即选择官方 [Wire 接口](https://github.com/MoonshotAI/kimi-cli/blob/1.52.0/docs/en/customization/wire-mode.md)，使用临时配置以及空工具清单。只接受 1.10 版本、匹配的请求 ID 和本轮输入、一次步骤、文本分片、TurnEnd 与 finished。斜线命令、工具、提权请求、未完成或重复结果均不会作为成功文本展示。其他启动方式仍用原 ACP 流程。没有自动切换或重发。

## 12 项启动约定

依据桌面基线 `77210ba115050e74d09e6fbef52756c26e5b1051` 的 `internal/runtime/adapter.go` 与各成员 Runner。表中是固定参数说明。驱动传入已核对的可执行文件绝对路径，模块不搜索命令、不拼 shell、不接受额外参数。

| 成员 ID | 固定启动命令 | 本版约束 |
| --- | --- | --- |
| antigravity | `agy acp` | 固定 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，不跳过权限、不加目录或复用桌面资料 |
| kimi | 默认 `kimi acp`，显式本机模型用 `kimi --wire --agent-file` 加固定私有文件 | 无自动登录，无自动授权，无协议失败后重发 |
| opencode | `opencode acp` | 不跑版本探测。保留驱动提供的独立配置目录、禁更新及禁拉取模型配置 |
| deepseek | `dsh --profile acp` | 移除 `DSH_PERMISSION_MODE`，不走桌面 Harness、缓存启动器或私有桥 |
| grok | `grok agent --no-leader stdio` | 不自动批准，不指定模型和推理档位 |
| devin | `devin acp` | 不切换到绕过审批的会话模式，不调用登录助手 |
| gemini | `gemini --acp` | 不开启自动执行，不调用 OAuth |
| copilot | `copilot --acp` | 不授予全部工具权限，不做中途追加 |
| cursor | `cursor-agent acp` | 不搜索同名替代程序，识别已知登录与付费拦截提示 |
| qwen | `qwen --acp` | 不开启自动执行。保留驱动主动注入的隔离回环配置，不设置目录信任 |
| codebuddy | `codebuddy --acp` | 不绕过权限，不代选内外部认证 |
| trae | `traecli acp serve` | 只用指定二进制，不开启自动执行，不导入客户端凭据 |

## 调用和判据

`invoke(member, executable, op, text, cwd, env, deadline, check) -> (state, reply)`

- 每轮新进程，环境来自驱动的最小化字典。驱动负责临时 HOME、专用 cwd、安全 PATH、断网和可信二进制。模块不会自动登录、安装、补配模型或重试。
- `probe` 要求空正文。只发一次 `initialize`，声明空客户端能力，核对 JSON-RPC 2.0、请求 ID 与整数版本 1 后返回 `verified`。这只证明协议握手成功。版本输出、进程存在、认证方法列表或超时均不能证明模型可用。
- `chat` 重新握手并用 `session/new` 开新会话，`mcpServers` 为空。只发一次 `session/prompt`，将驱动整理的同成员上下文与本轮正文作为单个文本块传递。窗口的本轮输入限制为 1024 UTF-8 字节，模块给含历史的整段文本预留 64 KiB。
- 只合并本次会话的 `session/update → agent_message_chunk → content.type=text`。须有匹配的提示请求 ID、明确的 `stopReason=end_turn` 和非空白回复。回复最多 2048 UTF-8 字节，仅允许换行、制表符两种 ASCII 控制符，超限整轮失败。思考、用户回显、用量、计划和命令列表不计入回答。
- 仅当驱动选定 `qwen` 且 `session/prompt` 正在等待终态时，按全名识别 `qwen/notify/session/last-user-prompt` 和 `qwen/notify/session/recency`。两条可以连发，每条单独校验。顶层只允许 `jsonrpc`、`method`、`params`。参数只允许整数 `v=1`、本会话的 `sessionId` 和 `timestamp`。只读核对 Qwen 0.35.1 发布包的收发逻辑后，时间限定为 UTC ISO 8601 毫秒格式（结尾为 `Z`），仅 `last-user-prompt` 允许 `null`。通过校验后丢弃，不回包、不追加正文、不结束本轮。带 `id` 的帧仍按反向请求拒绝，包括 `id=null`。其他成员或其他 Qwen 扩展均不享有此例外。
- `session/request_permission` 回 `cancelled`，不选任何授权项。文件、终端与未知反向请求对合法 ID 回 `-32601` 并终止本轮。工具事件、已识别的宽权限模式和明确权限拒绝返回 `blocked`。明确登录或认证错误返回 `auth`。畸形帧、未知通知、错会话、缺完成信号、已知执行器故障与其他无法确认的结果返回 `failed`。仅 `replied` 携带正文。
- 单行上限 1 MiB，整轮读取上限 4 MiB、8192 帧。使用非阻塞管道，按 `time.monotonic()` 的绝对截止时间检查读写。每轮结束清理本轮创建的进程组并回收直接子进程。驱动 `check()` 中断会在清理后原样传出。丢弃子进程 stderr，不输出原始帧或错误详情。

## 测试与交接

在项目工作目录运行以下命令。临时工作目录使用本话题的 `CLOWDER_SCRATCH_DIR`。测试核对发给子进程的 argv 和环境，随后将可执行文件替换为当前 Python 和 [隔离替身](tests/fake_agent.py)，全程不启动成员 CLI、不建立网络连接。

```text
python -I -B -X utf8 -W error clowder-harmony/pc-fleet-lab/protocols/tests/test_member_acp.py -v
```

复验 Qwen 时可在上述命令末尾加 `-k qwen`。替身以一次写入依次发送正文、`last-user-prompt`、`recency` 和匹配的 `end_turn`。预期只返回“本轮回复”，客户端只发送初始化、建会话和提示三次请求。若同批的 `recency` 落在终态之后，或只有通知和终态却没有正文，预期均为 `failed` 且回复为空。

| 验证层次 | 本次结果 | 能说明什么 |
| --- | --- | --- |
| Windows Python 3.14.3 离线替身 | [28 个测试方法](tests/test_member_acp.py) 通过 | 含 3 项 Kimi Wire 测试。原 22 项保留，覆盖 12 种固定命令、握手、分片回复、权限、完整性、限额、中断与回收。新增 3 项核对 `recency` 字段和范围、联发后的正文和终态、反向请求与授权拒绝 |
| Windows Python 3.11.15 内存复测 | 同一套中的 `ProtocolTest` 6 项通过 | 复核协议解析、两种 Qwen 通知字段和成员限制、会话、限额和模拟 POSIX 清理。此版 Windows Python 不提供匿名管道所需的 `os.set_blocking` |
| openEuler ARM64 断网真包 | Qwen 0.35.1、Gemini 0.74.1、Kimi 1.52.0、DeepSeek 0.4.0-rc.2 | 已用隔离模型核对真实程序的回执。适用范围见[逐成员验证](../VERIFICATION.md) |
| 真实账号、宿主服务、鸿蒙真机 | 本子题未执行 | 不据此断言登录、联网模型或终端可用 |

剩余边界包括只支持标准 JSONL 文本，不容忍混入 stdout 的非协议日志或未经核对的扩展。CLI 自身的内建工具、插件、后台进程和联网能力无法仅靠 ACP 交互封住。专用环境仍须保持断网、不挂载真实资料，并在 CLI 配置侧禁用工具。新增 CLI 方言应先补隔离替身再调整解析规则。
