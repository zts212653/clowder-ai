# 鸿蒙 PC 0.0.8 · 多话题工作台接口

## V3 多话题

本目录是 0.0.8 多话题实验。下方 V2 章节是兼容基线。配对文件、会话、撤销仍使用原 v1 入口。配对网关从第一帧锁定版本，三种视图不可跨用。

- 省略话题选项沿用 v2 单话题。`--topics` 启用临时 v3，`--save-topics` 启用保存与恢复。两者互斥，均可搭配 `--offline-models`。启用保存会在专用 Linux 实验用户的私有目录保存明文消息。详见 [驱动](driver/README.md)。
- `GET /desk` 的 v3 视图沿用 v2 结构，`v` 为 3，顶层必有整数 `restored`。临时模式为 -1，首次保存为 0，重新打开时为之前完成的操作数（0 至 12）。启动首帧必须是 idle，且 seq 等于 max(0, restored)。以后 restored 固定。
- 每条消息、`POST /turn` 以及管道中的请求均比 v2 多且只多 `topic` 整数字段。第一条为 1，之后只能用已有编号或最大编号加一，最多 6。新建空话题、换成员与草稿不提交。编号随首次检测或发送确定。例子为 `{"seq":1,"topic":1,"id":"pi","op":"chat","text":"猫咖QA-1234"}`。
- 同一窗口按话题过滤显示，seq 和 12 次操作上限对整份记录生效。成员最近结果按全局顺序重算。模型只接收同一话题同一成员最近三轮成功问答，按原限制整轮裁剪。已完成的检测、失败记录和其他成员的回答不进入提示。命令行进程每轮新建。
- 存档只在完成后原子落盘。下次启动先核验消息顺序、内容、校验和与相关成员仍可找到，再发全新的一次性配对文件。网关与驱动预留重启时 restored 增长的空间，窗口无法显示的双向控制字符及证书标记不进入历史。期间发生写盘异常会终止服务。未完成的操作不自动重发。
- 解除配对、关闭窗口不会删除已保存的消息。恢复仅依赖原 Linux 存档和新的手动配对，不保存票据、临时证书、未发草稿和 CLI 会话。临时模式须在驱动重启前查看，驱动退出即清理。

## 离线 CLI

原五种加 Gemini CLI、Kimi Code 与 DeepSeek (DSH)。具体配置见 [模拟服务](demo/README.md) 和 [协议模块](protocols/README.md)。Kimi 显式使用离线模型时走官方 Wire 文本接口，其他情况仍走 ACP。模拟回执只用于传输和跨话题核对，不具备推理或工具决策能力。

## V2 兼容基线

用户目标为对齐桌面端列表和操作。对照 77210ba115050e74d09e6fbef52756c26e5b1051 的 internal/runtime/adapter.go。v1 仅保留窗口和网关的兼容逻辑。新项目本身没有机密，任何配对材料、原始帧、子进程日志、用户路径和临时令牌禁止出现在交付物、日志和错误中。窗口仅面向用户主动配对的个人实验环境。

## 成员名单（顺序和 ID 固定，显示名、命令、协议分列）

| id | 名称 | 二进制 | 协议 |
| --- | --- | --- | --- |
| claude | Claude Code | claude | Claude JSON |
| codex | Codex | codex | app-server |
| antigravity | Antigravity | agy | ACP |
| pi | Pi | pi | Pi RPC |
| kimi | Kimi Code | kimi | ACP / Wire |
| opencode | OpenCode | opencode | ACP |
| deepseek | DeepSeek (DSH) | dsh | ACP |
| grok | Grok | grok | ACP |
| devin | Devin | devin | ACP |
| gemini | Gemini CLI | gemini | ACP |
| copilot | Copilot | copilot | ACP |
| cursor | Cursor | cursor-agent | ACP |
| qwen | Qwen Code | qwen | ACP |
| codebuddy | CodeBuddy | codebuddy | ACP |
| trae | TRAE CLI | traecli | ACP |
| codearts | CodeArts | codearts | HTTP |

## 配对与消息

保留 BASELINE.md 的配对文件、地址 127.0.0.1:31443、临时 CA 与公钥验证、单次 POST /pair、GET /desk、POST /revoke 以及会话失效行为。配对、撤销响应仍 v=1。GET /desk 的响应按版本分流。v=1 供原流程，v=2 供新成员工作台。两种模式在每次启动时互斥，此后不可切换。跨模式拒绝。未知字段/ID、额外参数、重复键、查询、重定向等照旧拒绝。禁止任意 URL、命令、参数、路径或自动批准。无新系统权限。

V2 视图示例（members 实际为 16 项，按表顺序，UTF-8 序列化整条不超过 65536 字节）：

```json
{"v":2,"phase":"idle","seq":0,"members":[{"id":"claude","state":"absent"},{"id":"codex","state":"found"}],"messages":[]}
```

- state 仅 absent（未找到）、found（找到可执行文件，未验证）、verified（协议响应，未证实模型）、auth（需登录或配置）、blocked（权限限制）、failed（调用未通过）、replied（收到本轮有效回复）。不得把 found 或 verified 当成已可用模型。每次启动被动扫描，不启动 CLI。初态只有 found 和 absent。
- 已配对用户可一次给一个非 absent 成员发检测或对话。只增 POST /turn，Content-Type: application/json，Bearer 会话同前，body 最多 8192 字节，严格为 `{"seq":1,"id":"claude","op":"probe","text":""}` 或 `{"seq":2,"id":"pi","op":"chat","text":"请帮我解释这个思路"}`。seq 必须是最近视图 seq+1，首次为 1。probe 的 text 仅空串，chat 非空非全空白，≤1024 UTF-8 字节。用户和回复文本禁止 ASCII 控制字符（允许换行和制表符），不接收命令行选项、文件或工具参数。用户正文只作为协议文本，不进入 shell、argv、文件解析器或日志。
- 每份忙碌或终态视图都必须有完整成员和所有历史消息。`messages` 每项为 `{"seq":1,"id":"claude","op":"probe","text":"","state":"verified","reply":""}` 。seq 连续，每次动作增加一项，最多 12 次。不截断、删除或改写已有记录。提交成功立刻 200 返回 busy 视图，seq 和 messages 增加一，最新项 state 为 busy，reply 为空，成员列表不变。只有最后一项可以 busy。随后 GET /desk 轮询直到 idle，最新消息和对应成员状态同步更新。probe 结果仅 verified/auth/blocked/failed，chat 结果仅 replied/auth/blocked/failed。仅 replied 的 reply 非空非全空白，最多 2048 UTF-8 字节。无原始错误、诊断、路径、配置或令牌。其余 reply 为空，由客户端按状态解释。响应必须与提交的请求及原历史一致。未知或形态不合法的结果不得算成功。
- 初始 seq=0。尚忙、重复、缺失成员、超过 12 次、请求虽合法但序列不符均拒绝 409，无会话 401。畸形请求 400。失联锁定并隐藏项目，不自动重发，手动重连仅查状态。用户可随时解除，已分派工作可能仍在运行，禁止新分派。会话 30 分钟，一次性票据 10 分钟。
- Linux 驱动通过同一套 pcpair <dir>，stdin 先送 V2 初态，收到网关 stdout 单行请求（仅四个 POST 字段）后才可执行动作，完成后 stdin 发完整 V2 idle 视图。每行 UTF-8 JSON 加一个 LF，禁止多余输出。网关自行生成 busy 并校验最终更新。Python 驱动窗口外输出仅 PAIR_PATH 加路径，限时与清理同基线。网关 bin/pcpair 与摘要校验保持不变。

## Linux 成员驱动与协议模块边界

- 可用 Python 3.11 标准库，三个目录内的 .py 打包后均直接放在 linux/，互相平级。`driver/run_members.py` 是新入口，和旧 `run_paired.py` 独立，不访问 3030、旧服务或用户资料。成员模式为单一临时话题，可自主选择成员和输入文本，不具备旧 Codex 样例的授权写文件功能。不提供自动登录或自动安装。默认仅用于断网、专用、普通用户 Linux 环境，无外部网卡、无日常主目录和真实项目挂载，无真实账号。允许随受控实验环境预置本地模型地址供联调，子进程只见隔离 HOME 和专用 cwd，禁止继承令牌和代理，严禁默认联网。让操作者可在专用实验环境中主动提供独立的离线配置（非日常账户），默认全新空白。本目录只保留所需的旧版辅助函数。
- `protocols/member_acp.py` 实现全部 12 个 ACP 成员。`native/member_native.py` 实现 claude、codex、pi、codearts。均提供函数 `invoke(member: str, executable: str, op: str, text: str, cwd: str, env: dict[str,str], deadline: float, check) -> tuple[str,str]`，无重名依赖。executable 是经驱动核对的绝对路径。env 为驱动传入的最小化完整环境，请勿继承宿主。deadline 为 time.monotonic() 的绝对截止时间，驱动给单次 180 秒，check() 无参，有中断会抛异常，必须经 finally 回收后原样向上抛。驱动负责提供专用 cwd、隔离 HOME 和安全 PATH，守护 pcpair 及超时，每轮只调用一个协议。检测 text 为空，聊天 text 为纯文本，驱动负责附加同一成员的近期历史供续聊，协议模块作为一条用户消息转发。无重试发消息。返回 (state,reply)，除 replied 外 reply 固定空串。probe 必须有结构化协议回执或明确的认证/拒绝，不能仅靠版本、发现命令或超时判断已通过。只允许有效最终文本返回 replied。严禁自动批准、执行工具、设置宽权限、信任目录、创建登录、携带真实密钥、执行外部模型请求、复用真实用户数据、传任意命令给 shell；只在专用断网实验环境验证。对请求权限或越权活动明确拒绝，拒绝未知来源或不完整回复。仅回收自己创建的子进程。离线替身测试与真包实测分列。
- 本机只读验证基线可用 git show 77210ba115050e74d09e6fbef52756c26e5b1051:internal/runtime/adapter.go 等。桌面启动参数若自动批准工具或提升权限必须舍弃。实测使用独立 Linux 环境，避免启动宿主真实 CLI 或现有服务。
