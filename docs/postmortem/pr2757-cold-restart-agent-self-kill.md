# Windows 冷重启中断了发起重启的 Agent，桌面关闭后回合未续接

> 关联：PR #2757 · `origin/main` SHA：`b735dd16f106fac5b30bd725e91ffb2d7c14bbf0` · 日期：2026-12-28

## 1. 最小复现

2026-12-28 13:41，Windows 本机有多个回合在运行。托管 Agent 在工具调用中清掉了
`CLOWDER_*` 环境变量，从自己的子进程树隐藏启动
`clowder restart --force --verify-backup ... --restart-desktop ...`。清空环境变量不会脱离 Windows Job Object。

| 本机时间 | 现场记录 |
|---|---|
| 13:41:26.327 | 工具回报重启助手已启动，PID 10320。 |
| 13:41:26.376 | 服务端保存了 6 个运行中回合的快照。 |
| 13:41:27.089 | 发起重启的话题中断。 |
| 13:53:56.053 | 外部救援关闭旧服务，此前未见该 CLI 发出 shutdown 请求的记录。 |

桌面窗口消失，重开后又附着到旧后端。旧引擎在 5 分钟的计划重启有效期内保持
`shuttingDown=true`，发消息报 `engine is shutting down`。入队失败或计划过期后，
部分话题已没有活跃回合，仍显示 `working`。

另一个续接条件也被触发。一个已运行 33 分钟的回合在快照前收到 7 条
`sender_type="system"` 的公屏子话题回传，`restartMessage()` 把它们误当成顶替消息，跳过续接。

## 2. 已证实根因与未证实范围

**已证实的机制与修复**

- **重启由即将被取消的进程负责。** 旧 CLI 先关桌面，再以 `CancelActive: true` 准备快照。
  服务端随即取消活跃 Agent 树，后续请求关机、启动新服务和恢复桌面却仍依赖原 CLI。
  [CLI 入口](../../cmd/clowder/main.go) 现在拦截托管回合对本实例的破坏性强制操作，
  同目录不同库名共用 `server.json`，也受保护。
- [重启命令](../../cmd/clowder/daemon.go) 在关窗前检查活跃回合。忙时强制冷重启经
  [既有请求的 Immediate 字段](../../internal/handoff/client_types.go) 交给
  [宿主](../../internal/localserver/idle_restart.go) 派生独立助手。宿主防止重复启动，派生失败保留原空闲守望。
  [更新命令](../../cmd/clowder/update.go) 优先热交接，托管回合需要冷重启时挂载空闲重启。
- [本机服务](../../internal/localserver/localserver.go) 与 [HTTP 回退路径](../../internal/server/sse_fs_http.go)
  准备快照时均不再提前取消回合。服务正常关闭时由 `Instance.Close()` 调用 `eng.CancelAll()`。
- **原判断只看消息先后。** [续接逻辑](../../internal/engine/planned_restart.go) 现在以快照时间区分运行期回传和事后新指令，
  保留并行审批回执的处理，跳过快照后已经完成的回合，批次结束后检查被跳过的话题。
- **失败路径缺少状态恢复。** [引擎](../../internal/engine/engine.go) 记录快照关联回合，过期或撤销后释放锁再检查话题。
  [普通、串行和并行派发](../../internal/engine/slot.go) 与 [重试](../../internal/engine/post.go)
  入队失败时复用 `settleWorkingTopicIfIdle()`，避免覆盖仍在执行的同话题回合或真实错误。

**未证实范围 / 刻意不做**

- 未取得 PID 10320 的退出审计。它随 Agent 的 Job 树被终止是高可信推断，无实测退出码。
- 外部救援后的 6 条 `resumed` 只能证明救援后的恢复结果，不能证明默认冷重启成功。
- 未复测真实桌面窗口重拉、Unix 系统服务管理器。
- Windows 桌面猫爪静态显示已核实为 PR #2624（`9fb5f0bc`）的主动优化，与本事故及 #2748、#2749 无关，未混入本次修改。

## 3. 逃逸原因

- 原测试从外部进程启动重启命令，未覆盖发起者也在被取消的 Agent 子进程树、Windows Job Object 内的场景。
- 缺少长回合快照前的公屏 system 回传对照，旧夹具还把“新指令”写在了快照之前。
- 缺少 `enqueue` 失败和 TTL 过期后的话题状态断言，也未覆盖同目录隔离库共用服务记录、助手继承托管环境变量后被自身保护拦截。

## 4. 关联回归测试与门禁

- [CLI 保护、旧版兼容与交棒](../../cmd/clowder/daemon_planned_restart_test.go)
  - `TestManagedTurnRejectsForcedRestartStopUpdate`
  - `TestManagedRestartScopesProtectionToHost`
  - `TestColdRestartOfflineAndLegacyHost`
  - `TestForcedColdRestartDelegatesBeforeStopping`
- [重启助手与空闲守望](../../internal/localserver/idle_restart_test.go)
  - `TestImmediateRestartRejectsDuplicate`
  - `TestLocalDeferRestartArmsAndFiresWhenIdle`
- [快照准备与启动恢复](../../internal/localserver/localserver_test.go)
  - `TestPlannedRestartEndpointAndStartupQueueResumeVsCrashPause`
- [续接与话题状态](../../internal/engine/planned_restart_test.go)
  - `TestRecoverPlannedRestartTurnsSkipsAndResumes`
  - `TestPlannedRestartTTLExpiryResetsActiveAndCancelReason`
  - `TestPlannedRestartCancelActiveReversibleByClearAndTTLButHardShutdownIrreversible`
  - `TestEnqueueFailureSettlesPostAndRetry`

Windows 隔离实测使用临时数据库和慢速 mock Agent。宿主接管后立即终止发起 CLI 所在的 Job，
独立后端和带桌面托管标记的后端均换 PID、只续接一次并能再次接单。

`TestWindowsCompat*`、`TestStoreSchemaTableAllowlist`（零新表）、按包串行的 `make test` 及 GitHub Windows、Linux CI 通过。
`make test-windows-changed` 因缺少远端 SSH 主机配置退出 2。macOS CI 跳过。

## 5. 关联 Issue / PR / SHA

- [PR #2757 · 宿主接管忙时冷重启，修复续接误判与话题状态残留](https://github.com/zts212653/clowder-ai/pull/2757)
- `origin/main` 实际合入提交 `b735dd16f106fac5b30bd725e91ffb2d7c14bbf0`，日期 2026-12-28。
