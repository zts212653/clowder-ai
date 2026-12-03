---
feature_ids: [F340]
related_features: [F202, F179, F273, F067, F192]
topics: [release-verification, acceptance-suite, plugin, schedule, direct-tool, installer, computer-use, quality-gate]
doc_kind: spec
created: 2026-12-02
# 纯内部发布验收工具：只有维护者/运维视角的入口，不产生用户可见的产品能力。
tips_exempt: 内部发布验收工具，只有维护者与运维入口，不新增用户可见能力，F244 产品小贴士不适用。
---

# F340: Release Verification — 定时/按需的真机验收插件与验收用例目录

> **Status**: in-progress | **Owner**: Ragdoll | **Priority**: P1
>
> **2026-12-02 现状**：Phase A 验收用例目录与校验器、Phase B 插件源码与 manifest 声明、Phase C 维护流程随本 feature 并行交付。真实 Windows/macOS 安装包的安装与核心用户旅程、真实 Codex 猫的 computer-use 执行、Host 本地目录安装/启用、每日定时任务的首次真实触发与报告投递 **均未验证（NOT VERIFIED）**。本文只登记设计边界、契约与交付物，不代签任何真机验收结论，也不声称 CI 已通过。

## Why

`next` / `next-windows` 是日常合入主线，一天可能合入多个 PR。发布质量的真问题往往不在单元测试，而在「装到真实 Windows/macOS 机器上、点开应用、走完核心用户旅程」这一段：首启引导、发消息收回复、选猫/配置保存、插件安装启用、工作区文件、记忆检索、任务板、定时任务、桌面更新等。这些路径目前主要靠人手动点，成本高、覆盖不稳定，也容易被「CI 全绿」误认为发布没问题。

仓库里已有的覆盖都不是这条链路：

- `.github/workflows/windows-smoke.yml` 在 `windows-latest` 跑 Windows 专属的单元/集成测试（临时目录、进程树、原生扫描等），不驱动安装后的真实用户旅程。
- `.github/workflows/verify-desktop-candidate.yml`（`workflow_dispatch`）已经能消费候选产物：安装 Windows EXE / 解压 portable、启动真实 renderer、用 CDP 做 create/restore 状态检查并上传证据。这是真实的安装/启动覆盖，但它不是按 PR 或每日触发，只有 Windows，没有维护型用户旅程目录，也不覆盖 macOS。
- `.github/workflows/release-desktop.yml`（F179）在 release publish 时产出 Win `.exe` 与 mac `.dmg`；F273 的应用内更新 Phase E 仍需要真人在 `v0.12.0 → v0.13.0` 上做现场验收。

operator 2026-12-02 立项要求：维护一套 **smoke/full 发布验收用例（L0-L3）**，配一个 **定时 + 按需** 的验收插件——能针对网页预览或安装包产物，把用例逐个派给带 computer use 的 Codex 猫真实执行，并产出 **诚实** 的报告：L0 失败必须显眼，已知问题按预期失败单列，环境阻塞不伪装成通过。报告是运行证据的摘要，不是「发布已合格」的通行证。

## Current State / 现状基线

- **发布验收用例此前不存在**：本仓没有维护型 `docs/acceptance` 目录，也没有可被机器读取的验收用例 JSON。人工验收的步骤散落在 feature 文档、issue 与 release checklist 里，无法按版本复跑或做覆盖统计。
- **插件运行框架已就绪**：F202 已提供 repository-local 插件的发现、manifest 校验、配置、资源激活、schedule 资源、direct tool、skill 与 builtin 模块运行时；本 feature 复用这些能力，不新增调度器或插件框架。
- **安装包产物链路存在但验证靠人**：F179 保证 release 资产产出；F273 Phase E 的 stable-to-stable 升级现场验收仍是人工执行，缺一个可每日运行、可留证、可维护的验收层。
- **Windows 候选验收已有窄而真实的切片**：`verify-desktop-candidate` 的 `.github/desktop-acceptance/windows.ps1` + `browser.mjs` 证明「CI 能安装并启动候选包、检查真实 renderer 状态」；它不构成完整用户旅程验收，也不覆盖 macOS 与日常分支。
- **本 feature 并行交付三块**：Clowder AI 主仓的 `docs/acceptance`（用例、格式、维护流程、校验器）+ `clowder-ai-plugins` 仓的 `packages/release-verification`（插件实现与声明）+ 维护闭环（issue 复盘、PR 刷新、覆盖查询、猫用 skill）。

## What

### Phase A: 验收用例目录与校验器（Clowder AI 主仓）

把「发布前要人点哪些东西」变成版本化、可评审、可机器读取的用例目录：

- `docs/acceptance/README.md`：验收套件的定位、L0-L3 级别定义、smoke/full 策略、执行者与运行节奏、报告契约摘要、issue 复盘与 PR 合并如何更新用例、归属。
- `docs/acceptance/test-case-format.md`：JSON schema/字段语义、级别策略、平台/表面/证据枚举、`knownIssue` 预期失败语义、smoke 入选规则、示例与校验命令。
- `docs/acceptance/maintenance.md`：issue 复盘触发条件、PR 合并后的刷新节奏、评审规则、退役策略、覆盖查询方式、检查清单。
- `docs/acceptance/cases.json`：唯一机器可读目录，`schemaVersion: 1`。目标规模 36–48 条：L0 约 10–12、L1 12–14、L2 10–12、L3 6–8。字段与插件 `cases.ts` 的读取契约一致：

  | 字段 | 语义 |
  | --- | --- |
  | `id` | kebab-case 唯一标识 |
  | `title` | 中文标题 |
  | `level` | `L0` / `L1` / `L2` / `L3` |
  | `platforms` | `windows` / `macos` / `web` 的非空子集 |
  | `surface` | `installer` / `desktop` / `web` |
  | `feature` | 关联 F 号（`^F\d{3}$`）或 `null` |
  | `preconditions` / `steps` / `expected` | 前置条件、可观察操作步骤、可观察预期 |
  | `evidence` | `screenshot` / `screen-recording` / `console-log` / `app-log` / `file` |
  | `tags` | 检索标签 |
  | `knownIssue` | `null` 或 `{ issue, reason, expectedUntil }`（三字段必填，预期失败） |
  | `enabled` | 是否参与运行 |

- 级别策略：**L0** = 安装/启动/核心闭环的阻塞级（不通过就不能发布）；**L1** = 核心功能 happy path；**L2** = 次要旅程；**L3** = 边界/回归/已知风险。**smoke 只选 L0，full 选 L0-L3**，两端都严格按该规则执行；两者都只选 `platforms` 包含本次运行平台的用例。
- `scripts/acceptance/validate-suite.mjs`：零依赖 Node ESM 校验器，默认读取 `docs/acceptance/cases.json`，校验 `schemaVersion`、id 唯一、级别/平台/表面/证据枚举、L0 ≥ 8、`steps`/`expected` 非空、`knownIssue` 形状、feature 编号格式、`enabled` 布尔；同时验证 smoke 选择只含 L0。对「某功能点没有 L0 用例」「某表面没有 L0 用例」只给 warning，不阻塞。退出码 0/1，`--json` 输出机器摘要；`scripts/acceptance/validate-suite.test.mjs` 覆盖合法/重复 id/坏枚举/冒烟违规/CLI 退出码/警告行为。`pnpm check:acceptance` 把校验器测试与当前 catalog 检查串进 `pnpm check` 的 `check:artifacts`，用例目录改动随 PR 进入同一门禁。

### Phase B: release-verification 插件（clowder-ai-plugins 仓）

在 `clowder-ai-plugins` 仓新增源码可安装包 `packages/release-verification`，插件身份 `official.release-verification`，版本 `0.1.0-alpha.0`，契约版本钉在 `0.4.0-candidate.0`，`transport: builtin`，数据目录 `release-verification`，无运行时依赖。安装方式是 Host 的「设置 → 插件 → 从本地目录安装」：构建 `dist/` 后选择包目录。插件只负责编排、记录与报告，**不自己点 UI**。

**配置**（与 `config.ts` 读取契约一致）：

| 配置项 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `workspacePath` | string | 是 | — | Clowder AI 仓库工作区绝对路径；非绝对路径直接报错 |
| `branch` | string | 是 | `next` | 本次验收针对的分支；只允许安全的分支名字符。准备阶段核对工作区当前分支，不一致直接阻塞（不自动 checkout） |
| `verificationCatId` | member | 是 | — | 执行用例、具备 computer use 的 Codex 猫 |
| `suite` | select | 是 | `smoke` | `smoke`（仅 L0）/ `full`（L0-L3） |
| `targetKind` | select | 是 | `web` | `web`（网页预览）/ `installer`（安装包，Windows `.exe`/`.msi` 或 macOS `.dmg`） |
| `appUrl` | string | 网页目标必填 | `http://localhost:3003` | 仅接受 http(s) URL |
| `installerPath` | string | 否 | — | 绝对路径或工作区内相对路径；留空则在 `dist/` 与 `desktop/dist/` 找与目标平台匹配的最新产物（Windows `.exe`/`.msi`、macOS `.dmg`） |
| `prepareCommand` | string | 否 | — | 派发用例前在工作区执行的构建/启动预览命令；命令须在超时内自行退出（常驻预览用后台/守护方式），超时会终止整个进程树：Windows 用 `taskkill /T`，macOS/Linux 用独立进程组 + 组信号（Linux 已在 WSL2 实测；macOS 真机待验证） |
| `prepareTimeoutMinutes` | number | 是 | `45` | 准备命令超时；上限 24 小时 |
| `casesDirectory` | string | 是 | `docs/acceptance` | 工作区内相对目录，用于读取 `cases.json`；禁止绝对路径与 `..` |
| `reportThreadId` | thread | 否 | — | 报告固定投递线程；留空投到本次运行线程 |
| `runTimeoutMinutes` | number | 是 | `180` | 单次运行总时限；上限 7 天 |
| `platform` | select | 是 | `auto` | `auto` / `windows` / `macos`；网页目标始终记为 `web`，安装包目标按真实 OS 解析 |

**触发**：schedule 贡献 `release-verification.daily` 使用 cron `0 0 * * *`（Host 本地时区），触发参数 `trigger: schedule`，`overlap: skip`，单次回调超时 120 秒——回调只负责启动运行并尽快返回，真正耗时的是执行猫逐个用例操作，由 `runTimeoutMinutes` watchdog 约束。

**direct tools（8 个）**：

| 工具 | 用途 |
| --- | --- |
| `release_verification_start` | 启动一次运行，可临时覆盖 `suite` / `targetKind` / `branch`；返回 runId、用例总数与准备状态 |
| `release_verification_next_case` | 领取当前运行的下一个未记录用例（`case: null` 表示全部完成） |
| `release_verification_record_case` | 记录单个用例的 `passed` / `failed` / `blocked` / `skipped`、notes、证据绝对路径与耗时 |
| `release_verification_status` | 查看运行状态、进度、准备记录与各级别计数 |
| `release_verification_report` | 读取运行结束后自动生成的报告（运行未终结时不可读） |
| `release_verification_cases` | 按 suite/level/platform/feature/tag 查询用例目录 |
| `release_verification_coverage` | 按 feature/tag 统计覆盖，指出缺 L0 的功能与过期 knownIssue |
| `release_verification_cancel` | 取消进行中的运行 |

**运行生命周期**：`preparing` → `running` → `completed` / `blocked` / `canceled`；结论 `none` / `pass` / `attention` / `fail`。启动时冻结本次配置快照，并拒绝第二个活跃运行（定时触发遇活跃运行跳过，手动触发报错）；随后按 suite 与平台选例（smoke 仅 L0，full 选 L0-L3；执行顺序保持 `cases.json` 数组顺序，由用例作者按“安装 → 启动 → 核心闭环”排列），在后台准备：核对工作区当前分支必须等于 `branch`（不一致即 `blocked`，不自动 checkout）、按需执行 `prepareCommand`、采集环境（包版本、git 分支与短 SHA、Node、Host 平台、网页地址或安装包路径/大小/SHA-256）、等待网页就绪或解析与平台匹配的安装包、确认执行猫可用。准备通过后创建本次运行线程、投递 instruction 并唤醒执行猫；`start` 返回 runId 与用例总数，执行猫用 `next_case` 领第一例。证据目录在插件数据目录内按 run 隔离（`evidence/<runId>`），报告写 `reports/<runId>.md`；`runs.json` 串行原子写，保留最近 60 次运行。运行中每记录一例都落盘；最后一例记录后自动终结并生成 Markdown 报告，摘要消息投递到 `reportThreadId`，未配置时投递到本次运行线程。准备失败、执行猫不可用、超时或取消都会停止派发，未执行用例以未执行/阻塞口径进入报告，不伪装成通过。网页目标会轮询 `appUrl` 直到就绪（短暂 5xx 视为暂时性）；安装包目标按平台解析显式路径或 `dist` 下最新产物（Windows `.exe`/`.msi`、macOS `.dmg`）并计算大小与 SHA-256。

**插件页（0.2.0 增量）**：在 **Plugins → Release verification → release-verification 行的 Configure** 注册 `plugins.row.config` 页面，包含三块：验收设置（显示工作区当前分支与目标分支，可修改 branch/suite/targetKind/appUrl，保存后同步每日任务）、立即运行（保存当前设置后调用 Schedule run now，在新会话投递一次验收任务并轮询状态）、用例目录（按 level/origin/platform/关键词筛选，显示 background、origin、issues、tags、最近结果并可展开 steps/expected）。页面数据来自 Host 的 Typert source-mode Remote（`releaseVerification/overview|cases|saveSettings|runNow|report`）；可编辑字段写入插件数据目录的 `settings.json`，不改 profile 的 `cordis.patch.yml`。`cases.json` 新增可选字段 `background`、`origin`、`issues`、`relatedCases`，不升 schemaVersion。

**报告**：包含运行结论（通过/需关注/未通过/未完成）、L0 非预期失败优先清单、逐级（L0-L3）通过/失败/阻塞/跳过/未执行汇总、非预期失败明细与证据、`knownIssue` 预期失败、阻塞与未执行原因、维护提示（已通过但仍标 knownIssue、knownIssue 过期、功能缺 L0）、环境与目标、逐用例明细。**非预期失败**（含 L0）才把结论置为 `fail`；**预期失败 / 阻塞 / 跳过 / 未执行**最多置为 `attention`，绝不写成 `pass`。`blocked` 运行把失败摘要投递到 `reportThreadId`（若配置）并落盘完整报告；准备阶段就阻塞的运行没有运行线程。证据只在报告中引用路径，截图/录屏/日志不写入仓库。

**已知问题语义**：`knownIssue` 声明的失败是预期失败，不按回归处理；若它实际通过，报告给出「建议移除 knownIssue」的维护信号。禁止用新写的 `knownIssue` 掩盖真实回归。该规则同时写进插件 instruction 与猫用 skill。

### Phase C: 维护闭环

- **issue 复盘**：P0/P1（阻塞发布或核心用户旅程）发生后，必须回看是否有对应 L0/L1 用例；没有就新增，有但没抓住就把级别上调或改写 steps/expected，并把 issue 链接写进 `knownIssue` 或标签。复盘结论随用例 PR 一起评审。
- **PR 合并刷新**：改动用户可见功能或安装/启动面的 PR，应在同一 PR 或紧接的 follow-up 中新增/更新用例；每周对已合并但无用例变更的 PR 做一次 sweep。
- **覆盖查询**：用 `release_verification_cases` / `release_verification_coverage` 查缺 L0 的功能、过期 knownIssue 与测试表面覆盖；报告的「维护提示」是同一套信号。
- **猫用 skill**：`packages/release-verification/skills/release-verification/SKILL.md` 教执行猫何时跑/刷新用例、如何驱动 8 个运行工具、证据与 verdict 纪律（不修改产品代码、不为通过而放宽断言）、issue/PR 后如何维护用例。

## Architecture and Ownership Boundary

| 角色 | 拥有 | 不拥有 |
| --- | --- | --- |
| Host | 插件生命周期、配置存储、schedule 触发、direct tool 暴露、线程/成员/消息投递 | 验收用例内容、运行状态机、验收结论 |
| `official.release-verification` 插件 | 运行编排（prepare/选例/派发/记录/超时/取消）、`runs.json`、证据目录、报告生成与投递 | UI 操作、产品代码、用例目录的评审权 |
| 执行猫（`verificationCatId`） | 按 steps 真实操作界面、截图/日志取证、回报 verdict 与 notes | 修改产品代码/配置、放宽断言、伪造证据 |
| Clowder AI 仓 `docs/acceptance` | 用例目录、级别策略、格式/维护文档、校验器；随本仓 PR 评审 | 插件运行状态与报告存储 |
| 现有 CI | 单元/集成/Windows 专属测试、候选安装包窄验收（`verify-desktop-candidate`） | 每日真实用户旅程验收；本插件不替代也不削弱这些门禁 |

数据流：`schedule` 或手动 `start` → 准备（分支核对/构建/启动预览/安装包解析）→ 选例并建立运行线程 → 执行猫循环 `next-case` / `record-case` → 终结并生成报告 → 摘要投递到报告线程 + 完整报告落在插件数据目录。

## User Journey

### Primary Journey: 每天 00:00，验收报告自己送到 thread

- **Scope unit**：一次验收运行（仓库 + 分支 + 目标产物）
- **Actor**：operator（配置与阅读报告）+ 执行猫（真实操作）
- **Entry**：启用插件并填好工作区、执行猫、目标类型；可固定报告线程
- **Flow**：
  1. 每天 00:00 定时触发 smoke 运行（仅 L0），或 operator/猫手动发起 full 运行。
  2. 插件核对分支、执行准备命令、记录环境与产物 SHA-256，创建运行线程并把用例协议投给执行猫。
  3. 执行猫在真实环境按步骤点击/输入，每例回传 verdict、notes 与证据路径。
  4. 运行结束，报告摘要投递到固定报告线程；operator 先看「L0 需要重点关注」与「预期失败」，再决定是否查看完整报告。
  5. L0 非预期失败 → 建 issue 并按 Phase C 复盘用例；已知问题修好后，报告提示移除 `knownIssue`。
- **Success evidence**：运行线程、`runs.json`、Markdown 报告、逐例证据路径；报告结论与实际 verdict 一致，没有「未执行却写通过」。
- **Non-goals**：不让报告替代人工发布签字；不自动修 bug；不自动放行/阻塞 merge。

### Supporting Journeys

| ID | Scope unit | Actor | Flow | Evidence |
|----|------------|-------|------|----------|
| S1 | 单次运行 | operator → 猫 | 发版前说「跑一次 next 的 full 验收」→ 猫调用 start（full）→ 执行完后把报告摘要贴回 | runId、报告路径、投递消息 |
| S2 | 单条用例 | 执行猫 | 某例环境不可用（服务没起来）→ 逐条回传 `blocked` 并写清原因，不硬判失败也不判通过 | blocked 计数、notes |
| S3 | 单条用例 | 执行猫 | 已知问题导致失败 → verdict `failed` + 插件按 `knownIssue` 归为预期失败，报告单列 | 预期失败小节、issue 链接 |
| S4 | 网页目标 | 执行猫 | targetKind=web，prepareCommand 启动预览 → 轮询 appUrl 就绪后按 steps 操作 | appUrl、准备日志、截图 |
| S5 | 维护 | 维护猫 | issue 复盘发现缺 L0 用例 → 在 `docs/acceptance` 新增用例并在下次运行中出现 | 用例 PR、coverage 输出 |

## Acceptance Criteria

### Phase A（验收用例目录与校验器）

- [ ] AC-A1: `docs/acceptance/cases.json` 为 `schemaVersion: 1` 的合法 JSON，包含 36–48 条启用用例（L0 约 10–12、L1 12–14、L2 10–12、L3 6–8），所有字段满足插件 `cases.ts` 的读取契约，id 唯一且 kebab-case。**状态**：用例目录随本 feature 并行落地；实际条目与计数以校验器输出为准，本文不代签。
- [ ] AC-A2: `node scripts/acceptance/validate-suite.mjs docs/acceptance/cases.json` 退出码 0，打印各级别计数与 smoke/full 计数；非法目录退出码 1；`--json` 输出机器摘要。**状态**：校验器交付物在本次范围内，最终输出由用例目录任务记录，本文不代签。
- [ ] AC-A3: `smoke` 只包含 `level === 'L0'` 的用例，`full` 包含 L0–L3；插件 `selectCases` 与校验器使用同一规则。**状态**：插件侧规则已在 `cases.ts` 实现，单测由插件仓门禁覆盖。
- [ ] AC-A4: 每条用例都有可执行的具体 steps、可观察 expected 与证据要求；目录含 3–5 个真实 `knownIssue`（issue/reason/expectedUntil），`enabled` 为布尔值。**状态**：随用例目录交付。
- [ ] AC-A5: `docs/acceptance` 的 README、格式说明、维护流程完整描述级别策略、issue 复盘、PR 刷新、评审与退役规则、覆盖查询。**状态**：随本 feature 并行交付。

### Phase B（release-verification 插件）

- [ ] AC-B1: `clowder-ai-plugins` 仓 `packages/release-verification` 提供 `official.release-verification` `0.1.0-alpha.0`，manifest 声明 schedule 资源、8 个 direct tool、skill、data 与 builtin runtime，并通过插件仓的 `validateManifest` / package 门禁。**状态**：源码与声明随本 feature 并行交付；门禁输出由插件仓记录，本仓不代签。
- [ ] AC-B2: 13 项配置按 `config.ts` 读取与校验：`workspacePath` 必须绝对路径、`branch` 默认 `next` 且拒绝非法字符、`casesDirectory` 必须工作区内相对路径、`appUrl` 在网页目标下必填且为 http(s)、number 越界报 `ConfigError`、平台选择只在 auto/windows/macos。**状态**：实现已落地；单测由插件仓门禁覆盖。
- [ ] AC-B3: schedule `release-verification.daily` 使用 `0 0 * * *`、`overlap: skip`、回调超时 120 秒；手动 `start` 可覆盖 suite/targetKind/branch；同一时间只允许一个活跃运行（定时触发跳过、手动启动报错）。**真实每日首次触发 NOT VERIFIED**。
- [ ] AC-B4: start → next-case → record-case → report 闭环可用：start 返回 runId 与用例总数并在后台准备；next-case 只按用例顺序返回未记录用例、耗尽返回 `null`；record-case 拒绝非法 verdict、非本运行用例与非执行猫回传，同一 caseId 同 verdict 幂等、不同 verdict 拒绝改判；最后一例记录后自动生成报告并投递。**真实执行猫 computer-use 跑完整闭环 NOT VERIFIED**。
- [ ] AC-B5: 运行状态与超时可控：preparing/running/completed/blocked/canceled；准备阶段发现工作区分支与目标分支不一致、准备命令失败、网页未就绪、安装包缺失或执行猫不可用均以 `blocked` 结束；`runTimeoutMinutes` 到期停止派发、未执行用例按未执行口径进入报告；`cancel` 可结束运行；`runs.json` 原子写并保留最近 60 次。**真实 Host 长跑/取消场景 NOT VERIFIED**。
- [ ] AC-B6: 报告包含结论、L0 关注项、逐级汇总、非预期失败与证据、knownIssue 预期失败、阻塞/未执行、维护提示、环境（版本/HEAD/平台/安装包 SHA-256/准备命令）与逐用例明细；非预期失败才 `fail`，预期失败/阻塞/跳过最多 `attention`。**实际报告投递到线程 NOT VERIFIED**。
- [ ] AC-B7: 执行猫 instruction 含调用协议、证据目录、verdict 口径与「不修改产品代码」纪律；运行会建立运行线程并 wake 执行猫。**真实 Host 线程创建与唤醒 NOT VERIFIED**。

### Phase C（维护闭环）

- [ ] AC-C1: 每次运行报告输出维护提示：已通过但仍标记 knownIssue、knownIssue 过期、功能点缺 L0 用例。**状态**：报告生成器已含三类提示；待真实运行产出报告复核。
- [ ] AC-C2: `release_verification_cases` 与 `release_verification_coverage` 可按 suite/level/platform/feature/tag 查询，coverage 返回每功能计数、缺 L0 功能与过期 knownIssue。**状态**：契约与声明已交付，真实工具调用未验证。
- [ ] AC-C3: `docs/acceptance/maintenance.md` 与插件 skill 覆盖 issue 复盘触发条件、PR 刷新节奏、评审规则、退役策略、覆盖查询与执行纪律。**状态**：文档随本 feature 并行交付。
- [ ] AC-C4: 至少一次真实 issue 或 PR 按维护流程产生用例变更，并在下一次运行中体现。**NOT VERIFIED：尚无真实闭环记录**。

## NOT VERIFIED（本交付不代签的真机边界）

| 项 | 状态 | 说明 |
| --- | --- | --- |
| 真实 Windows/macOS 安装包构建、安装、冷启动与核心旅程 | **NOT VERIFIED** | 插件只声明平台匹配的安装包目标与路径/SHA-256 规则；本次没有在真实发行产物上跑过安装与用户旅程 |
| 真实 Codex 猫的 computer-use 执行 | **NOT VERIFIED** | instruction 与 verdict 纪律已定义，但没有真实猫按该协议操作界面并留下证据的记录 |
| Host 本地目录安装、启用、重启与首跑 | **NOT VERIFIED** | 插件源码与 manifest 可构建/校验，但未在真实 Host 走完安装 → 配置 → 启用 → 运行 |
| 每日定时任务首次真实触发与报告投递 | **NOT VERIFIED** | cron 声明与 overlap/skip 契约已定；首次真实触发时间、Host 本地时区解释与投递结果均未观察 |
| macOS `.dmg` 安装包目标 | **支持解析 / 执行 NOT VERIFIED** | 本交付按 `platform` 解析 `.dmg` 并计算大小/SHA-256；真实 Mac 上的安装、Gatekeeper 首次打开与 computer-use 执行未验证 |
| macOS/Linux prepare 超时进程组清理 | **Linux 已实测 / macOS 真机未验证** | POSIX 分支使用 detached 独立进程组 + 组信号；已在 WSL2 Linux（Alpine 3.20、kernel 6.18、Node 20.15）实际执行：超时后后台子进程被进程组信号杀死；反事实（去掉 detached 只杀 shell）下同一子进程仍存活，证明测试路径能抓住原缺陷。macOS 真机与 Linux CI 持续覆盖另行验证 |
| 插件/用例校验命令的实际通过输出 | **NOT VERIFIED BY THIS DOC** | 插件仓门禁与 `docs/acceptance` 校验器的最终输出分别由对应任务落证；本文不抄写、不代签 |

## Non-Goals（不做的事）

- 不替代 CI：不与 `windows-smoke.yml` / 主 CI 竞争，不在本交付接入 merge gate、不自动阻塞或放行 PR。
- 不自动切换 git 分支、不 stash/覆盖用户工作区：分支不符就停；构建/启动等准备动作由配置者通过 `prepareCommand` 显式给出。
- 不新增第二个调度器：定时能力复用 F202 的 schedule 资源；不另建 cron/queue。
- 不构建安装包、不发 release：安装包产物归 F179，应用内更新归 F273。
- 不自己驱动 UI：插件不实现 computer use、不注入点击脚本；真实操作归执行猫。
- 不对截图/录屏/日志做仓库存储或外传：证据只留在插件数据目录，由报告引用路径。
- 不做像素级视觉回归、性能基准或安全渗透测试。
- 不替代 F067 cold-start verifier 对「需求是否被满足」的语义判断。
- 不做跨机器分布式并行执行，不做多平台同时运行。
- 不在本交付自动创建/关闭 issue，也不在运行时自动修改用例目录。

## Dependencies

- **Blocked by**: F202（插件框架的 schedule 资源、direct tool、配置、skill 与 builtin 模块运行时；本插件不另造框架）
- **Related**: F179（安装包产物链路，F340 消费其产物）、F273（桌面应用内更新旅程，后续应进入验收用例）、F067（无历史污染验证理念：执行者只按 case 步骤与预期判断，不用开发意图自我说服）、F192（测量与证据纪律：报告只描述本次运行可观察结果，不外推整机或产品质量）

## Risk

| 风险 | 缓解 |
|------|------|
| 定时运行在错误分支、脏工作区或旧产物上 | 准备阶段核对工作区当前分支，不一致直接 `blocked`；运行记录 git 分支/短 SHA、包版本、安装包大小/SHA-256；构建/启动交给 `prepareCommand`；配置与报告并列展示，方便复查 |
| 执行猫幻觉或没有证据判 `passed` | instruction 强制「没有证据要写明无证据、不要编造」；`record-case` 记录 evidencePaths；报告逐例展示 notes 与证据路径，供人工复核 |
| 长跑、电脑休眠、Host 重启导致运行中断 | `runTimeoutMinutes` watchdog + 运行状态落盘 + 超时/取消后报告；重启恢复策略列为 Open Question，不假装已支持 |
| 证据膨胀占满磁盘 | 证据目录限定在插件数据目录、按 run 隔离；`runs.json` 只留最近 60 次；磁盘上限与清理策略列为 Open Question |
| `knownIssue` 腐烂、掩盖真实回归 | 只有可复现且已建 issue 的失败才允许标 knownIssue；通过后报告提示移除；过期 expectedUntil 在报告与 coverage 中提示；禁止用它替代修复 |
| 插件与 Host 契约漂移 | `contractVersion: 0.4.0-candidate.0` 固定；manifest 由插件仓门禁校验；Host 升级契约时需同步升级插件版本 |
| 每日 00:00 与维护窗口冲突 | `overlap: skip` 防重入；运行中可 `cancel`；首次真实触发时间与误触达列为 NOT VERIFIED/Open Question |
| 报告「绿了」被误读为发布合格 | 报告只陈述用例目录内的结果；L0 非预期失败显式置顶；结论区分「通过/需关注/未通过/未完成」；文档反复声明不替代人工发布签字 |
| macOS 安装包配置错误或执行环境缺失 | 插件按 `platform` 只解析匹配产物（Windows `.exe`/`.msi`、macOS `.dmg`），不匹配直接 `blocked`；真实 Mac 安装与权限边界依赖执行猫与 Host 治理 |
| 执行猫的 computer-use 权限/可用性不足 | 环境阻塞按 `blocked` 记录而非 `failed`，报告转 `attention`；执行猫身份与权限治理仍归 Host/F202 |

## Open Questions

| # | 问题 | 状态 |
|---|------|------|
| OQ-1 | 每日 00:00 定时在真实 Host 的首次触发、本地时区解释与报告投递结果何时验证？ | ⬜ 未定 |
| OQ-2 | 报告线程被删除或投递失败时，是否回退到运行线程并在报告中标注投递失败？（当前实现只记日志并保留 `reportPath`） | ⬜ 未定 |
| OQ-3 | 运行中 Host 重启后是否要恢复 `preparing`/`running` 运行？还是统一标记 `blocked` 让人重跑？ | ⬜ 未定 |
| OQ-4 | 证据目录是否需要容量上限、自动清理或保留天数？ | ⬜ 未定 |
| OQ-5 | 运行超时后执行猫可能仍在操作界面；是否需要显式通知执行猫停止，避免超时后的孤立操作？ | ⬜ 未定 |
| OQ-6 | macOS `.dmg` 的真实安装、Gatekeeper 首次打开与 Mac 执行环境何时验证？ | ⬜ 未定 |
| OQ-7 | 是否以及何时把 L0 结果接进 release checklist 或 merge gate？ | ⬜ 未定 |
| OQ-8 | 执行猫不可用/无 computer use 权限时，是 `blocked` 等待还是换猫？执行猫身份治理归谁？ | ⬜ 未定 |
| OQ-9 | `knownIssue.expectedUntil` 过期只提示，还是升级为运行失败？当前只做维护提示。 | ⬜ 未定 |

## Key Decisions

| # | 决策 | 理由 | 日期 |
|---|------|------|------|
| KD-1 | 一个 feature 承载三块：用例目录（Phase A）、插件（Phase B）、维护闭环（Phase C） | 三者互相依赖，拆开会出现「有插件没用例」或「有用例没人跑」的空转 | 2026-12-02 |
| KD-2 | 插件只做编排/记录/报告，真实 UI 操作归执行猫 | 复用已有 Codex 猫的 computer use 能力，不把易碎的自动化点击写进插件 | 2026-12-02 |
| KD-3 | smoke 只跑 L0，full 跑 L0-L3；每日默认 smoke | 日常要给最短的发布阻塞信号；全量留给发版前或按需 | 2026-12-02 |
| KD-4 | 用例目录放 Clowder AI 主仓、随 PR 评审，插件只读 | 用例是发布契约的一部分，不能藏在插件数据目录里运行期热改 | 2026-12-02 |
| KD-5 | knownIssue 预期失败最多 `attention`，非预期失败才 `fail`；knownIssue 通过即维护信号 | 既不让已知问题每天刷屏，也不让真实回归被“预期失败”吞掉 | 2026-12-02 |
| KD-6 | 报告与证据留在插件数据目录，线程只收摘要和路径 | 不污染仓库、不把大截图塞进消息；运行可复查但检索成本低 | 2026-12-02 |
| KD-7 | 契约钉 `0.4.0-candidate.0`，源码目录安装，零运行时依赖 | 与 F202 现行插件契约对齐，安装简单、边界清晰 | 2026-12-02 |
| KD-8 | 本交付不做 CI 替代、不接 merge gate、不自动发版 | 先验证运行与报告本身可信，再谈门禁权力；避免未验证工具卡住日常合入 | 2026-12-02 |
| KD-9 | 安装包目标按 `platform` 解析：Windows `.exe`/`.msi`、macOS `.dmg` | 真实安装执行仍需真机验证，但解析与证据规则两端一致，避免 macOS 目标只能建成网页 | 2026-12-02 |
| KD-10 | 不自动切换分支：准备阶段核对 HEAD 分支，与 `branch` 不一致就以 `blocked` 结束 | 避免插件在用户工作区擅自 checkout、覆盖未提交改动；切分支与构建由配置者/准备命令负责 | 2026-12-02 |
| KD-11 | 同一时间只允许一个活跃运行；定时触发遇活跃运行跳过，手动启动报错 | 共享同一工作区、执行猫与证据目录，并行运行会互相污染 | 2026-12-02 |

## Timeline

| 日期 | 事件 |
|------|------|
| 2026-12-02 | 立项；Phase A 用例目录与校验器、Phase B 插件源码与声明、Phase C 维护流程并行交付初版 |
| 2026-12-02 | 真机验收边界登记：安装包/computer-use/Host 启用/定时首跑全部 NOT VERIFIED，待后续真实环境联调补证 |
| 2026-12-02 | 插件页 0.2.0：新增 plugins.row.config 控制台（分支/用例集/目标编辑、立即运行、用例背景与关联、运行报告）；可编辑字段持久化到 settings.json；cases.json 新增 background/origin/issues/relatedCases 可选字段 |
| 2026-12-02 | POSIX 进程组清理实测：WSL2 Linux（Alpine、kernel 6.18、Node 20.15）下 prepare 超时后后台子进程被组信号杀死；反事实（无 detached）下子进程存活，确认测试能覆盖原缺陷。macOS 真机仍待验证 |

## Tips Contribution（F244）

本 feature 是纯内部发布验收工具，只有维护者/运维入口，没有用户可感知的产品能力，因此不新增 product tip，并在 frontmatter 声明 `tips_exempt`（见文首）。若后续把验收结果做成用户可见的发布状态页或设置入口，必须重新评估并补真实 tip 或显式续租豁免。

- [ ] Added/updated 1-2 tips in `packages/web/src/lib/capability-tips.seed.json`
- [ ] Existing tip sourceRef still covers this user-visible change
- [x] If exempt, add or explicitly renew `tips_exempt: {reason}` in YAML frontmatter for this change; unchanged exemptions fail closed on later edits

Reviewer usefulness check: tip teaches a concrete action, timing, or traceable house rule; title-only tips must be rejected.

## Review Gate

- Phase A / Phase B：非作者独立 review（用例目录与插件声明分别评审；真实环境联调后才可对外声称「可用」）。
- Phase C：维护流程按 `docs/acceptance/maintenance.md` 执行，用例变更需 reviewer；本 feature 的「可用」结论必须附真实运行证据，不能只凭代码合入。

## Links

| 类型 | 路径 | 说明 |
|------|------|------|
| **验收用例** | `docs/acceptance/README.md` | 套件定位、L0-L3、smoke/full、运行与报告约定 |
| **用例格式** | `docs/acceptance/test-case-format.md` | JSON 契约、枚举、knownIssue、校验命令 |
| **维护流程** | `docs/acceptance/maintenance.md` | issue 复盘、PR 刷新、评审与退役 |
| **用例目录** | `docs/acceptance/cases.json` | 机器可读验收用例目录（schemaVersion 1） |
| **校验器** | `scripts/acceptance/validate-suite.mjs` | 零依赖用例目录校验 CLI；测试 `scripts/acceptance/validate-suite.test.mjs` |
| **插件包** | `clowder-ai-plugins` 仓 `packages/release-verification/` | manifest `plugin.yaml`、README、skill、构建产物 |
| **插件契约** | [F202](F202-plugin-framework.md) | schedule 资源、direct tool、本地目录安装与 builtin runtime |
| **安装包产物** | [F179](F179-desktop-installer-release-pipeline.md) | Win `.exe` / mac `.dmg` 发布资产链路 |
| **桌面更新** | [F273](F273-desktop-in-app-update.md) | 应用内更新旅程，后续纳入验收用例 |
| **验证方法** | [F067](F067-cold-start-verifier.md) | 无历史污染的独立验证理念 |
| **测量纪律** | [F192](F192-socio-technical-harness-eval.md) | 证据与结论边界：只描述可观察结果，不外推 |
| **现有 CI** | `.github/workflows/windows-smoke.yml` · `.github/workflows/verify-desktop-candidate.yml` · `.github/workflows/release-desktop.yml` | Windows 专属测试、候选安装包窄验收、发布资产构建 |
