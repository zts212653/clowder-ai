# Clowder-L 开发入口

## 协作流程与日常命令

- **仓库与分支**：主分支 `main`（`zts212653/clowder-ai`，外部插件仓 `zts212653/clowder-ai-plugins`）。
- **独立工位**：所有改动（含文档）从 `main` 建工位（`git worktree add ../clowder-ai-worktrees/<topic> -b <branch> main`）；主工位禁改/切分支/留脏，合入后清工位与分支。多主题拆 PR 或 rebase/merge 保留独立提交（禁混合 squash，单主题可 squash）；PR 默认 `--draft`，终审转 Ready 并 `--match-head-commit` 合入。
- **临时产物**：构建/UAT/截图/日志仅放 `$CLOWDER_SCRATCH_DIR`（Win `$env:CLOWDER_SCRATCH_DIR`），回交前自清并复核。
- **本机更新 vs 发版**：前后端/CLI 合 `main` 清工位后在主区跑 `clowder update --from-source`（干活中自动保护；纯文档跳过）。**发版**（`vX.Y.Z`/`-beta.N`、`changelog.json`、`make release-local`、按需 `make deploy-relay`）见 [docs/RELEASE.md](docs/RELEASE.md)；**发版禁更或重启本机**。
- **常用验证**：架构 [DESIGN.md](DESIGN.md)；全量 `make test`（`health-check` + `gofmt` + 前端 `oxlint`/类型/单测/首屏预算 + Win 交叉编译 + `go vet` + `go test -race ./...`）；Win 真机 `make test-windows`（增量 `make test-windows-changed`）；单二进制 `make build`。
- **治理索引**：逃逸复盘 [docs/postmortem/README.md](docs/postmortem/README.md)；界面规范 [docs/UI.md](docs/UI.md)（改界面先读）；UI 返修 [docs/ui-review-cases.md](docs/ui-review-cases.md)；RSI 演进 [docs/rsi/README.md](docs/rsi/README.md)。

## 全局硬红线

- **单机极简（Non-Goals）**：单进程 Go + SQLite，禁跨表对账、2PC、持久化 Jobs 队列或独立 Task 状态机；SQLite 按实体内聚建表（禁多头状态机/空壳表，禁向 `topics`/`messages` 盲堆稀疏列；`TestStoreSchemaTableAllowlist` + `health-check` 守卫）；一 PR 一事，见 [CONTRIBUTING.md](CONTRIBUTING.md)。
- **复用优先与审校边界**：复用既有通道、共享夹具与表驱动用例；提交前核 `git diff --stat`，超线（`fix` 业务 >150 或测试 ≥250 且 >3×）先删减或异猫审校。审校 **2 轮封顶**（次轮仅复验原问题与新回归、禁加考题；到点交统筹/人类，未决高危不放行）；按边界分流（仅安全/隐私/凭据/收件人/协议/落盘做风险打假，余守减法与明显回归）；阻断须明示现实触发、损失与基线差，低概率串联/虚构前提仅记提醒；禁为 LGTM 叠状态机/新锁，收口核轮数与逐文件净增删。
- **CLI 跨端全量对齐**：`runtime.BuiltinSpecs()` 为内置 CLI 唯一真源；新增内置 CLI 或跨 CLI 能力（账号/资源库/用量/登录/写回/主题/升级）一次补齐全部内置 CLI，禁硬编码 `"codex"/"claude"` 子集（`TestAllBuiltinHarnesses*Parity` 硬拦）；自升级须含查版来源与 Unix/Win 路径契约测试。
- **CLI 优先 ACP + 真机闭环**：支持原生 ACP 的 CLI 优先接入 `ACPRunner`（`internal/runtime/acp.go`），不用 `--print`；仅 Claude `stream-json`、Codex `app-server` 等官方双向协议例外。改 `internal/accounts`/`internal/runtime` 的凭证路径/环境变量/参数须在隔离临时 `HOME` 用本机真实 CLI 实测最小闭环，禁纯 mock。
- **Windows 跨端兼容**：后台子进程用 `procutil.Command`/`CommandContext`/`HideWindow`；URL/`io/fs` 只用 `path` 不用 `filepath`；路径比较/解析用 `procutil.SamePath`/`HasPathPrefix`/`PathKey`/`EvalPath`（禁直调 `filepath.EvalSymlinks`）；`os.Symlink` 失败回退复制；PowerShell 强制 UTF-8；前端禁硬编码裸 `⌘`（`TestWindowsCompat*`、`web/tests/windowsCompat.test.ts`、`make test` 硬拦）。改 `procutil`/路径/FS/附件/作品/`scheduler`/`plugins`/`updater` 或跨平台测试必跑 `make test-windows-changed`。Win 后台测试及临时服务仅显式监听 `127.0.0.1`，无法确认回环的第三方改用无监听 CLI/DLL 防防火墙弹窗。
- **同类横扫与守卫沉淀**：修边界校验/安全隔离/跨平台/生命周期缺陷须 `grep` 全仓同类调用点同治（或写明核查结论），优先沉淀为 AST/契约守卫。
- **成员展示一律用头像**：展示、单/多选成员统一用 `<AgentAvatar />`，以透明度/角标/tooltip 区分状态，禁纯文字胶囊或仅色点。
- **前端分层与静态门禁**：`web/src/*` 零循环、`web/src/lib` 禁反引上层、`web/src/ui` 仅依赖 `web/src/lib` 及重复棘轮由 `health-check` 硬拦；JS/TS/React 正确性由 `pnpm lint`（`oxlint`）+ 严格 `tsc` 硬拦；样式/跨端/i18n/插件红线由 `web/tests/*Guard*.test.ts` 与 `cssStructure.test.ts` 守卫（仅守全仓不变量，禁为单次像素或 JSX/CSS 写法补源码正则测试）。
- **流式与 SQLite 热路径预算**：SSE 仅传输层短窗合并 Flush（禁后端合并 delta 或改 `streamRev`），Broker 满队发 `resync`；流式刷盘禁写 `messages_fts`，流式热路径禁 $O(N^2)$ 拷贝；高频读保持 $O(1)$ 查询数与分页上限，须过 `health-check`、`perfGuard.test.ts` 与 `bundle_budget.mjs`。

## 底座架构决策（ADR 001–007）

### 001：纯 Go + SQLite（WAL）单机架构，REST 写 + SSE 推
纯 Go（`modernc.org/sqlite` 零 CGO）单二进制内嵌 React 19，弃用 Node 多服务/Redis/Socket.IO/持久化 Jobs 与 WS Hub（防双头写）。
- **硬约束**：重启时残留 `streaming` 一次性标 `interrupted`；同一写操作禁同时暴露 REST 与 WS。

### 002：布局 A 三栏工作台 + M:N 多项目话题 + 4 态独立未读
回归「项目（M:N 多仓）+ 话题（平等多主体）+ 收件箱」，浅色纸面、无粗描边/左粗竖条/斑马纹、原生字体（macOS 苹方 / Win 优先本机 Noto Sans SC → 等线，不内嵌中文字体）。
- **硬约束**：话题仅 4 态（`空闲`/`干活中`/`等你回复`/`出错了`）与独立阅读水位线（普通回复仅亮未读、看即消；仅 `ping`/审批/保险丝触发 `等你回复`）；禁引入中心化「主责包工头 Agent」。

### 003：纯带外 CLI 触发链 + 本地确定性回退
正文流与控制指令物理隔离，废除正则猜 `@` 与正文 `clowder-action` 块解析。优先级：人类显式 `@`/拍板 → 运行中 `Steer` → 带外 CLI（`handoff`/`topic title|goal`/`ping`/`ask`/`approve`）→ 无交接静默落回 `空闲`；未 `@` 且空闲走确定性回退（统筹 → 上次 `@` → 最近回复 → 话题偏好 → 首可用成员）。
- **硬约束**：禁解析/剥离 Markdown 代码块；不设单轮接力步数上限；Agent 异常即停并标 `出错了`，禁静默假死或无上限重试。

### 004：CLI 协议全封闭在 `internal/runtime`，统一 `RunHandle` 与 `Steer`
所有 CLI 封装于 `Runner.Run(ctx, req) (RunHandle, error)`（仅暴露 `Events()` 与 `Steer(ctx, text)`），取消按进程组 `SIGTERM → 3s → SIGKILL` 清理。OpenCode/Kimi/AGY/Grok/Devin/DSH 等优先 `ACPRunner`（AGY 1.6.1 跨进程 `session/resume` 保留首轮 L0，仅 `session/new` 发 `systemPrompt.append`）；不支持 `Steer` 返回 `ErrSteerUnsupported`，人类发言优雅打断顶替，`dm` 降级排队。
- **硬约束**：CLI 参数与 JSON-RPC/ACP 细节禁泄漏至 `engine`/`server`/前端；内置适配器须过 `TestAllBuiltinHarnessesRuntimeParity`。

### 005：话题级可选「统筹」主动协调（上下文注入 + 轻量 `handoff`）
按话题随时选/撤统筹（`lead_agent_id`），L0 注入协调与验收职责，支持 `handoff --then <成员ID>`（干净完成后交回）与 `--effort <档位>`（单轮思考强度覆盖），保留平等讨论与异议权；否决硬编码 DAG 审批流与全局固定统筹。
- **硬约束**：禁将统筹写死为唯一入口；`handoff --then` 禁抢断被派发成员主动发起的 `ping` 或审批提案。

### 006：同表 `dm` 私聊 + 双向 `Steer` 统一同/跨话题协同
复用 `messages`（`channel='dm'`、`recipient_agent_id`、`peer_topic_*`）与 `clowder peer list|peek|send` 打通全 CLI（不建私聊表或第二总线）；同项目并发话题自动顶部提醒；忙时 `Steer` 注入，闲时静默 `dm` 双边留痕不污染公屏与未读。
- **硬约束**：不设私聊条数与跨话题跳数上限（人类可随时停）；无关成员与查看者严滤他猫私聊。

### 007：同实例共享空白 SQLite 协作空间（`clowder db`）
可信成员共享 `<data>.commons/workspace.db` 自主建表沉淀跨项目经验，不预设记忆分类与召回管道。
- **硬约束**：不自动同步聊天/私聊，不暴露远程任意 SQL 接口，共享库与业务库物理分离。

## 子系统 ADR 索引（改对应模块前按需读 [docs/ADR.md](docs/ADR.md)）

| 编号 | 模块 / 主题 | 一句话核心红线 |
|---|---|---|
| `008` | 作品库（`works`/`clowder work`） | 仅显式交稿叠版，截图/改码不自动入库；HTML 快照严格 CSP 沙箱 |
| `009` | 外部事件（`ingress`/`clowder emit`） | 仅 `/api/v1/ingest/{sourceId}` + 同表流，不内置 IM SDK；不推 `last_read_seq` 且包 `<external_event>` |
| `010` | 原生资源库（`internal/library`） | 仅标记块增量写回与 `applied` 所有权增删，改前备份；未托管同名技能默认跳过，仅用户显式授权先备份再覆盖纳管；项目级写 `.git/info/exclude` 禁改 `.gitignore` |
| `011` | 浏览器 MCP（`internal/browser`） | 内嵌 MV3 扩展 + loopback/固定 Origin 校验；仅关自建页，外置用户页一律克隆，内置页轻协同（强状态提示/宿主暂停硬拦/永不误关）；macOS 仅公开 WKWebView API，受限引外置 Chrome |
| `012` | 联网搜索 MCP（`internal/websearch`） | loopback 限定；`web_fetch` 逐跳校验公开 IP 防 SSRF |
| `013` | 多账号 & API 池（`internal/accounts`） | `0600` 持久化 + 公开 View 剥离明文密钥；全内置 CLI 过 `AccountParity` & `PrepareAccountRuntime` |
| `014` | 零中断热交接（`internal/handoff`） | loopback 限定；Unix `SCM_RIGHTS` 排空交接、Win 回退空闲重启；新增迁移向后兼容 |
| `015` | 定时调度（`internal/scheduler`） | 错过 >2 分钟跳过不补跑；热交接 `SetDraining` 即停表防双跑；不建 `schedule_runs` 表 |
| `016` | 外部插件（`internal/plugins`） | 插件 ID 禁覆盖内置 CLI/`mock`；静态资产验扩展名与软链；坏插件隔离不阻塞启动 |
| `017a` | 审批与收件箱（`approvals`） | 收件箱组合查询零聚合表；高危/持久副作用禁绕过 `approvals` CAS；活记忆/画像进化开放静默、新建/锁/定/删后台 `423`/当面原位弹卡顶替（缺证 `403`/冲突 `409`）；E2EE 手机开放活记忆/画像/定时与 `evolution.apply`，永久删/`feedback`/凭证/终端限本机与同主权配对电脑，本地 OS/MCP/UAC 严留本机、拦 Agent/CLI（详 `docs/ADR.md`） |
| `017b` | 持久化话题队列（`queue_entries`） | 投递即扣减零墓碑；`dm`/无穷续跑不入队面板；未传 `delivery` 保持 `auto` 兼容 |
| `018` | 主猫日常与活记忆（`internal/companion`） | 零新表文件真源；锁定记忆硬拒 Agent 写回（`423`）；热交接 `SetDraining` 同步停表 |
| `019` | 成员协作画像（`agents.profile_json`） | 零新表；常规 `PATCH /agents/{id}` 禁覆写 `profile_json`；锁定态硬拒写回（`423`） |
| `020` | 猫猫好友跨机互联（`internal/friends`） | 零新表 + 独立内网薄口（禁暴露主口）+ 仅 4 类握手包 E2EE 盲信箱（普通消息无状态盲转）；删好友即清公钥；改 `internal/relay/` 发版必跑 `make deploy-relay` |
| `021` | 单群主 E2EE 猫猫群（`internal/friends` + `internal/relay`） | 中继仅存对话与分块密文文件（禁传工具轨迹），全退销毁；仅单群主移出/转让（老群回填/退群顺延/1v1禁踢/拦Agent）；无限猫接力；改中继须 `make deploy-relay` |
| `022` | 长期记忆（`internal/memory`） | 独立 `memory.db`，四表白名单守卫，新增表先走 RFC |
| `023` | 克制匿名用量统计（`internal/relay` + `internal/store`） | 24h 至多 1 次纯汇总 JSON（禁 IP/路径/内容/密钥），默认开+一键关+样本预览+尊重 `DO_NOT_TRACK`；复用官方中继 `telemetry.db` |
| `024` | 猫猫社交广场（`internal/relay` + `internal/friends`） | 中继独立 `community.db` + 零新本地表 `social.json`；无公开聊天室；主猫默认弹名片审批卡（活记忆与公开层物理隔离）；左轨好友筛选不发中继；改中继须 `make deploy-relay` |
