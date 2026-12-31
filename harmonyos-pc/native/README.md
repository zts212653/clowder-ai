# 四个专用成员的文本协议

运行时只需把 `member_native.py` 与 `run_members.py` 平级放入 `linux/`。接口遵循 [FLEET.md](../FLEET.md)。测试目录不进运行包。对照桌面源码 `77210ba115050e74d09e6fbef52756c26e5b1051` 的 `internal/runtime/` 下 `claude.go`、`models_probe.go`、`pi.go`、`pi_parser.go`、`codex.go`、`codex_parser.go`、`codearts.go`、`codearts_events.go` 和 `codearts_probe.go`。

## 接口与启动

`invoke(member, executable, op, text, cwd, env, deadline, check) -> (state, reply)`。调度端核对程序、断网条件、普通用户、临时工作目录及隔离 HOME。仅在用户发起一轮操作后创建一个子进程。驱动生成当前成员的近期对话背景，连同本轮文字作为单条消息传入。含背景最多 16384 字节，单轮用户输入的 1024 字节限制由调度端负责。

以下列出固定参数，首项由驱动换成校验过的绝对路径。通过参数数组启动，不经 shell。Linux 专用离线环境以外勿直接运行这些命令。

| 成员 | 实际参数 |
| --- | --- |
| Claude Code | `claude -p --input-format stream-json --output-format stream-json --verbose --tools "" --permission-mode dontAsk --strict-mcp-config --disable-slash-commands --no-session-persistence` |
| Pi | `pi --mode rpc --no-session --no-tools --no-extensions --no-skills --no-prompt-templates` |
| Codex | `codex app-server -c features.shell_tool=false -c features.unified_exec=false -c features.multi_agent=false -c 'web_search="disabled"'` |
| CodeArts | `codearts serve --port 0 --hostname 127.0.0.1` |

- Claude 使用带请求 ID 的 `control_request/initialize`，只在收到对应成功回执后发一次 `user`。最终 `result` 必须成功且与助手文本一致。工具列表须为空。可选离线模型仅接受驱动同时给出的三个值。地址限 `http://127.0.0.1` 加十进制端口 1024 至 65535，排除 3030 和 31443。认证字段只限驱动约定的固定占位值，模型名须匹配 `[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}`。缺项或不符会在启动前拒绝。
- Pi 先发 `get_state`，对话再发一次 `prompt`。核对命令、ID、成功回执、助手 `message_end` 和 `agent_end` 或 `agent_settled`。兼容先收到终态再收到命令回执。1.12.0 的 `system` 文本起止事件只提供背景，不能充当助手消息或终态。拒绝扩展交互、工具、重试和截断。
- Codex 走 app-server 默认标准输入输出，核对 `initialize` 后发送 `initialized`。对话另建临时线程，要求回执确认为按请求审批、只读和禁网。只向匹配线程发一次 `turn/start`。核对线程、轮次、完成的助手消息与 `turn/completed`。0.180.0 的 `remoteControl/status/changed` 只在状态为 `disabled` 且没有启用或已连接标记时作为单向通知处理。反向请求返回拒绝错误并终止进程。准备 Linux 实验机时，请将 Bubblewrap 的 `bwrap` 预置在受信任的系统 PATH，避免缺少沙箱后端。此模块不安装软件或放宽沙箱。
- CodeArts 仅接受本次 Linux 子进程持有的 IPv4 回环监听端口。先确认无凭据请求收到 401，再用每轮新生成的 Basic 凭据访问。探测新建一次禁工具会话。聊天必须收到完整拒绝规则回显，先订阅 `/event` 再发一次 `prompt_async`。仅接受当前会话、匹配本次用户消息的助手文本快照，须有 `finish=stop` 和空闲事件。只有增量、过期快照、其他会话、回显、思考内容、权限请求和断流均不能作为回复。

## CodeArts 的发行包边界

仅支持从可信发行包取出的原生 `agentkernel`，按该包安装布局以 `bin/codearts` 命名。26.12.8.5 的外层 Bash 包装脚本会关闭 TLS 校验，禁止使用。运行前检查普通 ELF64 小端文件、架构和可执行文件类型，用同一已打开文件描述符直接启动，不按相邻路径改找其他入口。检查文件头无法鉴定发行来源，交付方仍须核对来源和原件摘要。

`KERNEL_CONFIG_DIR` 固定在本轮 HOME 下的 `.codeartsdoer`，`KERNEL_DATA_DIR`、`KERNEL_STATE_DIR` 和 `OPENCODE_CONFIG` 分别使用其下的 `cli-data`、`state` 与 `codearts_cli.json`。`OPENCODE_CHANNEL` 固定为 `latest`，禁更新、远端模型目录获取和默认插件。适配器不导入账户、写信任列表或设置关闭 TLS 校验的环境变量。

主话题报告 26.12.8.5 在临时工作目录提示“文件夹未被信任”并在监听前退出。适配器将中英文的明确信任拒绝映射为 `blocked`，不重试。包装脚本、要求目录信任、监听套接字属于另一进程或未回显拒绝规则的版本无法在此模式下完成聊天。

## 结果及清理

- `verified` 只说明协议探测有结构化回执。`replied` 仅对应非空、无非法控制字符、最长 2048 UTF-8 字节的有效最终文本。其余状态只返回 `auth`、`blocked` 或 `failed`，除 `replied` 外正文均为空。无用户消息入参数，无诊断转发，无自动登录或重发。
- 使用驱动提供的环境白名单，不继承宿主代理或令牌。单行上限 512 KiB，管道及 SSE 行累计上限 8 MiB。主线程检查单调时钟绝对期限和 `check()`。无论成功、失败或中断，均在 `finally` 中回收本次新建的进程组。中断异常原样传回。
- 此模块依赖调度器和隔离系统限制网络与文件访问。协议拒绝和启动参数不能替代操作系统隔离。未覆盖恶意可执行文件、逃离进程组的后代、真实账户或公网模型。

## 离线复验

在工作区根目录运行以下命令，临时目录由 `CLOWDER_SCRATCH_DIR` 提供。只启动合成 Python 子进程。CodeArts 替身只在 IPv4 回环随机端口收发 HTTP 与 SSE。

```powershell
python -I -B -X utf8 -W error::ResourceWarning -m unittest discover -s clowder-harmony/pc-fleet-lab/native/tests -v
```

Windows 替身只为 Winsock 补系统目录变量，替换 Linux 原生启动和端口归属检查。用合成 ELF 及套接字表另测这两项判定。Linux 上的真实进程组、内核套接字表、原包协议与模型回复由主话题在专用环境复验。调度联测仅调用本地环境准备、消息组合、分派与返回值检查，不操作网关、模拟器或真实 CLI。

本目录自测在 Windows 的 Python 3.14 上完成，另以 Python 3.11 语法模式检查源文件。19 组测试通过，包含四个成员的协议替身、回环收发、错误与权限拒绝、中断回收，以及调度端传递同成员历史。主话题另行报告的真包结果使用离线模拟模型，真实账号和公网模型均未验证。
