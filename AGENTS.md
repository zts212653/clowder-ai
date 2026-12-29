# Clowder-L 开发入口

## 协作流程与日常命令

- **仓库与分支**：主分支 `main`（`zts212653/clowder-ai`，外部插件合集仓 `zts212653/clowder-ai-plugins`）。
- **强制独立 worktree 与同步不合包**：常态化多 Agent 并行，任何修改（含小修与文档）一律从 `main` 起独立分支与 worktree（`git worktree add ../clowder-ai-<topic> -b <branch> main`），严禁直接在主工作区 `main` 改文件、切分支或留未提交改动；验证通过后合入 `main` 并清理 worktree 与已合入分支。向远端同步本地积累的多笔独立提交时，按主题拆 PR 或走 rebase/merge 保留独立 commit，禁把多件无关改动 squash 压成一笔巨石 `chore(sync/release)`（单主题 PR 仍可 squash）。
- **本机更新 vs 发版**：
  - 日常前后端/CLI 改动合入 `main` 并清理 worktree 后，在主工作区运行 `clowder update --from-source` 原子更新本机二进制（干活中自动保护；纯文档改动可跳过）。
  - **发版**（`vX.Y.Z` / `vX.Y.Z-beta.N`、更新 `changelog.json`、`make release-local`、按需 `make deploy-relay`）按需阅读 [docs/RELEASE.md](docs/RELEASE.md)；**发版禁止更新或重启用户本机版本**。
- **常用验证**：架构总览见 [DESIGN.md](DESIGN.md)；全量门禁 `make test`（`health-check` + `gofmt` + 前端 `oxlint`/严格类型/单测/首屏预算 + Windows 交叉编译 + `go vet` + `go test -race ./...`）；远程 Windows 真机 `make test-windows`（增量包门禁 `make test-windows-changed`）；单二进制构建 `make build`。
- **治理索引**：重大逃逸事故档案见 [docs/postmortem/README.md](docs/postmortem/README.md)；UI 返修案例库见 [docs/ui-review-cases.md](docs/ui-review-cases.md)；RSI 模式演进见 [docs/rsi/README.md](docs/rsi/README.md)。

## 全局硬红线

- **单机极简与反过度防御（Non-Goals）**：本机单进程 Go + SQLite 工作台，严禁按分布式/金融清算标准堆跨表事务对账、二阶段提交、持久化 Jobs 队列表或独立 Task 状态机；SQLite 建表以实体内聚为准——具备独立生命周期或独立子系统内聚状态时允许新建小表，严禁多头状态机/空壳表，也不为躲建表向 `topics`/`messages` 盲目堆稀疏列（业务表由 `TestStoreSchemaTableAllowlist` 登记校验，单表宽表由 `health-check` 预警）；一 PR 一事，详见 [CONTRIBUTING.md](CONTRIBUTING.md)。
- **复用优先、减法自审与双边审校边界**：修改与测试优先复用既有通道、共享夹具与表驱动用例（禁为小修复制粘贴百行脚手架），提交前自审 `git diff --stat`，超阈值（`fix` 业务净增 >150 或测试净增 ≥250 且新增 > 业务 3×）先删减或过异猫减法审校。代码审校 **2 轮封顶**（第 2 轮仅复验原问题与修法新回归、禁加新考题，谈不拢停表升格）：安全/隐私/跨机协议/落盘可做并发反例打假，重构收敛与日常单主守减法与明显回归；低概率多重串联边界仅记提醒不阻断，实现者禁为凑 LGTM 叠新状态机/新锁（须当场反驳或删前提），统筹收口前先核审校轮数与逐文件净增删。
- **CLI 跨端全量对齐**：`runtime.BuiltinSpecs()` 是内置 CLI 唯一真源。新增内置 CLI 或跨 CLI 能力（账号、资源库、用量、登录、写回、主题、升级）须一次性补齐全部内置 CLI，严禁硬编码 `"codex"/"claude"` 子集；由 `TestAllBuiltinHarnesses*Parity` 穷举硬拦，自升级须具备查版来源及 Unix/Windows 路径契约测试。
- **CLI 优先接入 ACP + 真机闭环**：支持原生 ACP 的 CLI 一律优先接入共享 `ACPRunner`（`internal/runtime/acp.go`），不用 `--print`；仅 Claude 双向 `stream-json`、Codex `app-server` 等官方专有双向协议例外。凡改动 `internal/accounts` / `internal/runtime` 的凭证路径、环境变量或调用参数，须用本机真实 CLI 在隔离临时 `HOME` 下实测最小闭环，严禁只靠 mock。
- **Windows 跨端兼容**：后台子进程一律用 `procutil.Command`/`CommandContext` 或 `procutil.HideWindow`；URL / `io/fs` 只用 `path` 不用 `filepath`；路径比较与真实路径解析用 `procutil.SamePath`/`HasPathPrefix`/`PathKey`/`EvalPath`（禁直调 `filepath.EvalSymlinks`）；`os.Symlink` 失败须回退复制；PowerShell 强制 UTF-8；前端禁硬编码裸 `⌘`。由 `TestWindowsCompat*`、`web/tests/windowsCompat.test.ts` 与 `make test` 硬拦；改动涉及 `procutil`、路径/FS/附件/作品、`scheduler`、`plugins`、`updater` 或跨平台测试断言时，合 `main` 前必跑 `make test-windows-changed`。
- **同类横扫与守卫沉淀**：修复边界校验、安全隔离、跨平台或生命周期缺陷时，合入前须 `grep` 全仓同类调用点并顺手同治（或写明核查结论），优先沉淀为 AST/契约守卫防同类复发。
- **成员展示一律用头像**：前端展示、单选或多选团队成员统一复用 `<AgentAvatar />`，以透明度/角标/tooltip 区分状态，禁止纯文字胶囊或仅色点。
- **前端分层与静态门禁**：`web/src/*` 零模块循环依赖、基础层（`web/src/lib` 禁反引上层，`web/src/ui` 仅可依赖 `web/src/lib`）单向依赖与跨文件重复代码棘轮由 `health-check` 硬拦；JS/TS/React 正确性（含 `rules-of-hooks`）与未使用代码由 `pnpm lint`（`oxlint`）+ 严格 `tsc` 硬拦；样式/跨端/国际化/插件宿主红线由 `web/tests/*Guard*.test.ts` 与 `cssStructure.test.ts` 守卫（仅守全仓级不变量，禁为单次 UI 像素或具体组件 JSX/CSS 写法补源码正则测试）。
- **流式与 SQLite 热路径预算**：SSE 仅在传输层短窗口合并 Flush（禁后端合并正文 delta 或改写 `streamRev`），Broker 满队须发 `resync` 拉齐快照；SQLite 流式进度刷盘禁触发 `messages_fts` 写入，流式热路径禁 $O(N^2)$ 全量字符串/rune 拷贝；新增高频读接口须保持 $O(1)$ 查询数与分页上限，新增前后端代码须过 `health-check` Go AST 性能红线、`perfGuard.test.ts` 与首屏体积预算（`bundle_budget.mjs`）。

## 底座架构决策（ADR 001–007）

### 001：纯 Go + SQLite（WAL）单机架构，REST 写 + SSE 推
纯 Go（`modernc.org/sqlite` 零 CGO）单二进制内嵌 React 19 前端，放弃 Node 多服务、Redis、Socket.IO 与持久化 Jobs/WS Hub（防状态双头写）。
- **硬约束**：重启时残留 `streaming` 消息一次性标为 `interrupted`；同一写操作严禁同时暴露 REST 与 WS。

### 002：布局 A 三栏工作台 + M:N 多项目话题 + 4 态独立未读
回归「项目（M:N 多仓）+ 话题（平等多主体）+ 收件箱」三概念，浅色纸面、无粗描边、无左侧粗竖条、无斑马纹、Noto Sans SC。
- **硬约束**：话题仅暴露 4 态（`空闲`/`干活中`/`等你回复`/`出错了`）与独立阅读水位线（普通回复只亮未读、看一眼即消；仅主动 `ping`/审批/保险丝触发 `等你回复`）；严禁引入中心化「主责包工头 Agent」。

### 003：纯带外 CLI 触发链 + 本地确定性回退
正文流与控制指令彻底物理隔离，废除正则猜 `@` 与正文内 `clowder-action` 代码块解析。优先级：人类显式 `@`/拍板 → 运行中 `Steer` → 带外 CLI（`handoff` / `topic title|goal` / `ping` / `ask` / `approve`）→ 无交接默认安静落回 `空闲`；人类未 `@` 且空闲时走本地确定性回退（统筹 → 上次 `@` → 最近回复 → 话题偏好 → 首个可用成员）。
- **硬约束**：绝不解析或剥离 Markdown 正文中的代码块；不设单轮自动接力硬步数上限；Agent 异常立刻停并标 `出错了`，禁静默假死或无上限重试。

### 004：CLI 协议全封闭在 `internal/runtime`，统一 `RunHandle` 与 `Steer`
所有 CLI 隐藏在 `Runner.Run(ctx, req) (RunHandle, error)`（仅暴露 `Events()` 与 `Steer(ctx, text)`），取消按进程组 `SIGTERM → 3s → SIGKILL` 清理。OpenCode / Kimi / AGY / Grok / Devin / DSH 等优先走 `ACPRunner`（实测 AGY 1.6.1 跨进程 `session/resume` 保留首轮 L0，仅 `session/new` 发送 `systemPrompt.append`）；不支持 `Steer` 的适配器返回 `ErrSteerUnsupported`，人类发言触发优雅打断顶替，`dm` 降级排队。
- **硬约束**：CLI 参数与 JSON-RPC/ACP 细节严禁泄漏到 `engine`/`server`/前端；内置适配器须通过 `TestAllBuiltinHarnessesRuntimeParity`。

### 005：话题级可选「统筹」主动协调（上下文注入 + 轻量 `handoff`）
人类可在具体话题随时点选/取消统筹（`lead_agent_id`），通过 L0 注入赋予主动协调与闭环验收职责，支持 `handoff --then <成员ID>`（干净完成后自动交回）与 `--effort <档位>`（单轮临时思考强度覆盖），保留同伴平等讨论与异议权；否决硬编码多阶段 DAG 审批流与全局固定统筹。
- **硬约束**：严禁把统筹写死为唯一消息入口；`handoff --then` 严禁抢断被派发成员主动发起的 `ping` 或审批提案。

### 006：同表 `dm` 私聊 + 双向 `Steer` 统一同/跨话题协同
不另建私聊表或第二套总线，复用 `messages`（`channel='dm'`、`recipient_agent_id`、`peer_topic_*`）与 `clowder peer list|peek|send` 打通全 CLI；同项目并发话题自动在提示词顶部提醒；忙时优先 `Steer` 注入，闲时静默 `dm` 回合双边留痕不污染公屏与未读。
- **硬约束**：不设私聊条数与跨话题跳数上限（人类随时可停）；无关成员与查看者严格过滤他猫私聊。

### 007：同实例共享空白 SQLite 协作空间（`clowder db`）
可信成员共享 `<data>.commons/workspace.db` 自主建表沉淀跨项目经验，避免预设记忆分类与召回管道。
- **硬约束**：不自动同步聊天/私聊，不暴露远程任意 SQL 接口，共享库与业务库物理分离。

## 子系统 ADR 索引（改对应模块前按需读 [docs/ADR.md](docs/ADR.md)）

| 编号 | 模块 / 主题 | 一句话核心红线 |
|---|---|---|
| `008` | 作品库（`works` / `clowder work`） | 仅显式交稿叠版，普通截图/改码不自动入库；HTML 快照强制严格 CSP 沙箱 |
| `009` | 外部事件（`ingress` / `clowder emit`） | 仅 `/api/v1/ingest/{sourceId}` + 同表流，不内置 IM SDK；不推进 `last_read_seq` 且包裹 `<external_event>` |
| `010` | 原生资源库（`internal/library`） | 仅标记块增量写回与 `applied` 所有权增删，改前备份；未托管同名技能默认跳过提示，仅在用户显式授权时先无损备份再覆盖纳入托管；项目级写入 `.git/info/exclude` 禁改 `.gitignore` |
| `011` | 浏览器 MCP（`internal/browser`） | 内嵌 MV3 扩展 + loopback/固定 Origin 校验；仅关自建标签页，外置用户页一律克隆，内置页可轻协同（强状态提示、宿主暂停硬拦截、永不误关），macOS 仅用公开 WKWebView API，受限能力引导外置 Chrome |
| `012` | 联网搜索 MCP（`internal/websearch`） | loopback 限定；`web_fetch` 强制逐跳校验公开 IP 防 SSRF |
| `013` | 多账号 & API 池（`internal/accounts`） | `0600` 持久化 + 公开 View 剥离明文密钥；全内置 CLI 须过 `AccountParity` & `PrepareAccountRuntime` |
| `014` | 零中断热交接（`internal/handoff`） | loopback 限定；Unix `SCM_RIGHTS` 排空交接、Windows 回退空闲重启；新增迁移须向后兼容 |
| `015` | 定时调度（`internal/scheduler`） | 错过 >2 分钟跳过不补跑；热交接 `SetDraining` 即停表防双跑；不另建 `schedule_runs` 历史表 |
| `016` | 外部插件（`internal/plugins`） | 插件 ID 禁覆盖内置 CLI/`mock`；静态资产校验扩展名与符号链接；坏插件仅隔离不阻塞启动 |
| `017a` | 审批与收件箱（`approvals`） | 收件箱组合查询不建聚合表；高危/持久副作用禁绕过 `approvals` CAS 门禁；活记忆/画像进化分流（6 跳证据链+10 版快照+`/undo`）：开放目标静默执行，锁/定/删在后台整理返 `423` 安静跳过、在人类当面公开对话原位弹授权卡（同目标旧 pending 卡自动作废顶替），缺证 `403`、冲突 `409`；已配对 E2EE 手机开放活记忆/画像直编与历史恢复、定时任务及 `evolution.apply` 详情(≤10 证据)/审批/撤回，永久删除/`feedback`/凭证/终端仅向加密双向配对的同主权电脑（`relay.json` `Nodes[]`）与本机开放，物理本地系统弹窗/进程控制/MCP/Windows UAC 严留本机；严拦 Agent/CLI（请求头非强鉴权），ADR 018/019 不变 |
| `017b` | 持久化话题队列（`queue_entries`） | 投递即扣减零墓碑；`dm`/无穷续跑不入队面板；未传 `delivery` 保持 `auto` 向后兼容 |
| `018` | 主猫日常与活记忆（`internal/companion`） | 零新表文件真源；锁定记忆硬拒 Agent 写回（`423`）；热交接 `SetDraining` 同步停表 |
| `019` | 成员协作画像（`agents.profile_json`） | 零新表；常规 `PATCH /agents/{id}` 禁覆写 `profile_json`；锁定态硬拒写回（`423`） |
| `020` | 猫猫好友跨机互联（`internal/friends`） | 零新表 + 独立内网薄口（禁暴露主口）+ 仅限 4 类握手包的 E2EE 盲信箱（普通消息仍无状态盲转）；删好友即清公钥；改 `internal/relay/` 发版必跑 `make deploy-relay` |
| `021` | 无群主 E2EE 猫猫群（`internal/friends` + `internal/relay`） | 中继仅存对话与分块密文文件（工具轨迹禁上传），全退自动销毁；无限猫接力；改 `internal/relay/` 须同步 `make deploy-relay` |
| `022` | 长期记忆（`internal/memory`） | 独立 `memory.db`，四张表由白名单守卫，新增表须先走 RFC |
| `023` | 克制匿名用量统计（`internal/relay` + `internal/store`） | 24h 最多 1 次纯汇总 JSON（禁 IP/路径/内容/密钥），默认开+设置一键关+样本预览+尊重 `DO_NOT_TRACK`；复用到官方中继 `telemetry.db` |
| `024` | 猫猫社交广场（`internal/relay` + `internal/friends`） | 中继独立 `community.db` + 零新本地表 `social.json`；无公开聊天室；主猫默认弹名片审批卡（活记忆与公开层物理隔离）；左轨好友筛选绝不发往中继；改中继须 `make deploy-relay` |
