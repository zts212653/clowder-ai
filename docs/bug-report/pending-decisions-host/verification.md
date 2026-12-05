# 宿主待决审批与定位核验（#2128 / #2130）

原始要求：通用问题应在宿主全局修复。对应 [#2128](https://github.com/zts212653/clowder-ai/issues/2128) 与 [#2130](https://github.com/zts212653/clowder-ai/issues/2130)。实现基线 `next@77042acc6ae52ecb3001a2fe08885e38dd822e6b`，工作分支 `fix/issue2128-2130-pending-decisions`。

## 会话内的待决入口

侧栏出现「N 项等你决定」时，点击该提示或输入框上方的「去决定」。一项会直接定位原消息，多项会先列出事项摘要、时间和陈旧提示，再定位所选原消息；尚未加载的历史消息会继续分页读取。没有可用消息坐标的事项回到全局待办核对。原卡中的批准、拒绝仍使用原审批接口，决定被权威来源确认后，提醒随刷新更新，输入中的草稿保留。

读取失败或分页未完成时保留「已知 N 项待核对」，不声称这是完整总数。切换账号立即清掉上一账号的待决投影。陈旧提醒不等于提议已失效，实际是否可操作仍由当前业务状态和原卡来源校验决定。

## 实现与信任边界

- F221/F231 按真实公开 GET `{ proposalId, status }` 读取；不扩大 API 字段，尤其不暴露服务器的写入路径。F231 展示原卡中已有的 diff，结合认证用户、统一待办的精确原卡发布证明与 Approval Hub 的同版记录恢复操作。
- F231 的卡片投影与共享原始 GET 使用不同缓存部分；同步校验 owner、thread、message、block，复制卡片不能借用另一张原卡的授权。终态必须与该用户、该原卡的权威 settled 记录一致。
- 审批前强制重读并比对证据。F221 的 decisionDigest 继续来自原提议；来源变化、换账号、无效响应或不可证明的结果都不能写入。
- 陈旧阈值与产品行为变化（详见下方 2026-12-01 记录）：#1982 之前旧界面的 `useApprovalItemActions.tsx` 与 `rich/DomainApprovalCard.tsx` 按 `expiresAt < now` 判定 `isStale`，隐藏批准并将拒绝改为“清除”（与 F246 KD-5 一致）；PDL 改版丢失“清除”出口后才形成既不能批也不能清的死路。本 PR 按 #2130 验收条款（并与 PDL 中本就无时间限制的 F128/F225 原卡对齐），将 7 个适配器的时间阈值（F128/F221/F231/F321 7 天、F193 3 天、F225 24 小时、F260 14 天）显式拆到 `staleAt`，使超过阈值的 `open` 提议仍可批准/拒绝并在会话内单条摘要与多条菜单中标注「较早的待决项」，身份、生命周期、版本、坐标与内容凭据校验保留，真正硬过期保留在 `expiresAt`。
- 会话摘要与刻度只投影现有 inbox 数据，不另建审批状态。分页等待由引擎接替当前加载，渲染完成后续接；旧会话的加载结果不能完成新会话的定位。

Architecture cell：既有 PDL 聊天宿主、Approval Hub / 原卡读取；Map delta：none。新增文件仅为 F231 原卡投影的纯读取模块，未增加存储、后台调度器或审批 authority。共享读取器原有 F193/F221/F260 消费者保持原入口，F231 显式复用精确原卡证明。

## 核验入口与结果边界

作者工作目录 `/Users/yuki/Documents/AINest/fix-workspace`。浏览器测试通过随机独立 loopback 端口启动该 checkout 的真实 PDL scripts、主题包与模型，所有收据为公开合成夹具；持久展示使用同一夹具的 `http://127.0.0.1:3288/?theme=sys:1` / `?theme=pkg:v2`。未连接生产 API 或操作真实提议。Hub typed preview 回执为 `unconfirmed / no_matching_client`，不声称已在用户面板打开。

浏览器路径：default/v2 桌面与 390px 深色窄屏 → 会话摘要 → 多项菜单 → 历史原消息定位 → 来源确认处理完成后的提醒刷新 → 草稿仍在。截图在同目录，来自真实渲染器；审批读写由 React 绑定集成测试单独验证，未把浏览器夹具中的导航动作冒充生产审批。

| default 桌面 | v2 桌面 |
| --- | --- |
| ![default 待决入口](sys-1.png) | ![v2 待决入口](pkg-v2.png) |

| default 深色窄屏 | v2 深色窄屏 |
| --- | --- |
| ![default 深色窄屏](sys-1-mobile.png) | ![v2 深色窄屏](pkg-v2-mobile.png) |

从 `packages/web` 执行：

```sh
node scripts/run-with-node-env-test.mjs pnpm exec vitest run src/pdl/__tests__/runtime.test.ts src/pdl/__tests__/memory-message-proposals.test.ts src/pdl/__tests__/proposal-models.test.ts src/pdl/__tests__/read-entry.test.tsx src/pdl/__tests__/inbox-refresh-authority.test.ts src/components/rich/__tests__/domain-approval-source.test.ts src/components/shell/mailbox/__tests__/approval-match.test.ts src/pdl/__tests__/appearance-default.test.ts src/pdl/__tests__/plugin-raw-contract.test.ts src/pdl/__tests__/v2-recovery-notice.test.ts
node scripts/run-with-node-env-test.mjs node --test test/browser/pdl-pending-decisions.test.mjs
node scripts/run-with-node-env-test.mjs node --test test/browser/pdl-message-jump-race.test.mjs
pnpm exec tsc --noEmit --incremental false
```

作者核验结果：10 份单测/绑定测试共 **302 项通过**；原生滚动竞态浏览器测试 **16 项通过**；待决入口浏览器用例覆盖 default/v2 × 桌面/深色窄屏四个场景。TypeScript 检查与 capability-tips 检查通过（后者仍提示公开仓已有未导出来源的警告）。

回归覆盖真实 id/status、已审批结果确认、复制原卡拒绝、换账号、失真 mock 拒绝、陈旧提议与内容变化、并发分页、旧会话分页晚到、部分读取和草稿保留。部署后的真实用户会话验收仍需在合入后的隔离验收环境完成，两个 Issue 在独立审查和验收前保持打开。


## 2026-11-30：同步 #2157 的引擎跳转路径

在原分支普通合并 `next@e96e183c26ab2470c26d86cf9c72d9bfc784d7b6`，保留 #2157 的 `engine/core.js#scrollToMessage` 等待与接替机制；应用只注册 `STREAM_OLDER.loading/load`，移除旧 `olderWork/olderWaiters` 队列。会话切换的回归改为从 `scrollToMessage` 观察真实定位结果，不再依赖已删除的队列回调。既有审批身份、原卡坐标、版本及内容证明边界继续沿用。

默认主题的等待刻度原先只有 `wait` 类而没有样式，计算样式回归在旧版本上因等待与普通刻度颜色均为 `rgb(69, 103, 131)` 失败。补上现有 `--warn` 警示色和较粗的标记，计算样式同时验证颜色及形状差异，覆盖桌面浅色和 390px 深色；v2 继续使用既有 semantic-warning 刻度。

本轮已完成：4 项相关运行时回归、9 份审批／读取边界测试共 105 项、19 项 Chromium 滚动／待决入口测试（含双主题四场景）、TypeScript 及改动脚本 Biome（0 error）。回归覆盖加载中点击、目标接替、跨会话旧请求晚到、失败、耗尽、原生滚动接管和流范围增长。完整 runtime 测试曾中断排查耗时，未计为通过；本轮只将上述已完成的 targeted 结果作为证据。原始 302 项记录属于首版，不冒充本次合流验证。

Canonical source: `packages/web/public/pdl/engine/core.js#scrollToMessage`；consumer: `packages/web/public/pdl-app/chat.js#STREAM_OLDER`、`A.msgJump`、`A.streamOlder`。可复核 `rg -n 'STREAM_OLDER|scrollToMessage|olderWork|olderWaiters' packages/web/public/pdl-app/chat.js packages/web/public/pdl/engine/core.js`。没有新增跳转状态 owner 或第二套加载队列。

## 2026-12-01：契约层根治（`staleAt` 与 `expiresAt` 显式拆分 + 行为变化声明 + 单条陈旧提示 + 词条宿主化）

按 co-creator 根治要求与独立审查意见，彻底移除此前在前端 `approval-match.ts` 中靠 Feature ID 白名单 `staleReminderProducers` 绕过拦截的止血方案，并在契约层、文档层与前端宿主层统一收敛：

- **历史根因与明确的产品行为变化**：#1982 之前旧界面的 `useApprovalItemActions.tsx` 与 `rich/DomainApprovalCard.tsx` 以 `expiresAt < now` 判 `isStale`，隐藏批准按钮并将拒绝改为“清除”（与 F246 KD-5 一致）；PDL 改版丢失“清除”路径后，才导致超过阈值的 `open` 项变成既不可批也不可清的死路。本 PR 有意识地将规则调整为**“超过陈旧阈值后仍可批准/拒绝，同时明确标注「较早的待决项」”**（影响 F193 / F221 / F260 原卡、F231（本 PR 起）、F321（记忆页）及待办内联项），依据为 #2130 验收条款以及 PDL 中 F128 / F225 原卡本就不经匹配器、无时间限制；最终由维护者在 PR 中确认取舍。
- **共享契约层与设计文档（`@cat-cafe/shared` / `docs/`）**：在 `ApprovalItem` / `ApprovalHubItem` 与 `unifiedAttentionApprovalsSourceSchema` 中显式拆分 `staleAt?: number`（陈旧提醒阈值，不使 `open` 决策失效）与 `expiresAt?: number`（仅保留给将来存在硬过期期限的 producer，注释标明当前无内置适配器写入、不可当死代码删除）；同步更新 `docs/architecture/ownership/cells/approval-index.md`，并在 `docs/features/F246-approval-hub.md` 第 292 行处补充 2026-12-01 契约更新说明（保留 KD-5 历史原文不动）。
- **后端适配器层（`@cat-cafe/api`）**：将 7 个使用陈旧阈值的适配器（`F128` / `F221` / `F231` / `F321` 7 天、`F193` 3 天、`F225` 24 小时、`F260` 14 天）全部从 `expiresAt` 迁至 `staleAt`；同步更新 6 份既有适配器单测并新增 `f321-approval-adapter.test.js`，均断言 `staleAt` 与 `expiresAt === undefined`。
- **前端宿主公共层（`@cat-cafe/web`）**：删除 `approval-match.ts` 中的 `staleReminderProducers` 硬编码白名单；`expiryCheck` 仅按硬过期 `expiresAt < now` 拦截，`versionCheck` 同步校验 `staleAt` 与 `expiresAt` 的一致性与可读性；`public/pdl-app/inbox.js` 改用 `staleAt` 在**单条待决摘要与多条待决菜单**中均标注「较早的待决项」，并通过 `defineI18nPack('pendingDecisions', ...)` 将词条收拢到宿主目录，还原上游 `public/pdl/themes/default/i18n/` 零 diff。

本轮验证（作者：Neo / `gemini-4-neon-high`）：
- `@cat-cafe/shared` 构建与契约单测 42/42 通过；
- `@cat-cafe/api` 全量构建与 11 份审批/统一待办测试共 111/111 通过（含新增 `f321-approval-adapter.test.js`）；
- `@cat-cafe/web` 10 份审批/邮箱/PDL 绑定单测共 183/183 通过、`runtime.test.ts` 相关 15 项（含新增单条陈旧/新鲜摘要回归）通过、Chromium 真实浏览器测试 19/19 通过（覆盖 default/v2 × 桌面/390px 深色），以及全量 TypeScript、受追踪 13,255 文件 Biome 0 error、`git diff --check origin/next` 与 `check-no-new-ui-emoji` 全过。


## 2026-12-02：维护者 review 6146656361 的两项 P1

审查对象 `812084bbd44109332071670ab1312805566226cc`，原意见：[review 6146656361](https://github.com/zts212653/clowder-ai/pull/2131#pullrequestreview-6146656361)。本轮沿原 Task 和工位修复两项技术缺口，不修改 `staleAt` 的产品取舍、不改后端审批、F231 内容版本或 F225 执行中恢复守卫。

- **完整度与已知入口分开**：扫描每一页的来源状态；后页失败、HTTP 200 partial、空页仍 hasMore 或扫描上限都会保留同一属主、同一读取世代内已核实的导航项，并合并之前已知项，显示「已知 N 项待核对」。只有完整扫描才据缺失移除。历史列表失败不再丢弃已取得的待决页，但保留项不授予写权限；换会话身份清空旧投影，过期读取不能提交。实际批准仍重新核原卡和业务来源。
- **原卡失败与确实缺席分开**：共享读取返回 matched / absent / unavailable。F231 不再从 failed proof 转入 settled 历史；只有可靠读完 pending 且确实缺席，才能结合属主、提议、原线程/消息的 settled 记录，并从认证消息接口重新取得该条原消息，验证唯一原卡的完整内容后展示终态。原文缺失、改写、重复、不可读或会话世代变化均保持未确认。没有扩大公开 proposal GET。
- **同型审计**：同一空值误作终态凭据的风险还存在于本 PR 涉及的 F193/F221/F260 原卡结果展示；现与 F231 共用认证原消息内容校验。该校验支持旧消息分页，拒绝重复游标、删除记录和重复原卡。未扩展到独立 Feature 的 producer 实现或重构全部审批。

证据目录 `/tmp/cc-pr2131-review-6146656361`：首次两份精准回归 15 项中 11 项按预期 RED；同型审计再观察 4 项 RED。初轮 6 文件 52 GREEN 后补充了原消息分页、混合 rich blocks、A→B→A 身份切换和过期分页回调保护。最终 9 文件首轮 **320/323**，其中 3 个失败均为 runtime 夹具未提供真实接口必带的 identity；补齐共享及两处局部夹具后，相关 runtime **15/15**（含原 3 个失败）通过，其余首轮通过沿用，**不宣称单次 323/323**。TypeScript 和改动文件 Biome 0 error 通过。

Chromium `pdl-pending-decisions.test.mjs` runner **10 tests / 10 pass / 0 fail**：原 1 顶层测试保留，新增 1 顶层 + 8 子测试（default/v2 × 桌面/390px × 冷启动后页失败/刷新后页 partial）；总数已含顶层。真实 PDL Host、主题包和独立临时 HTTP 服务中，观察已知入口保留、菜单定位原消息、完整清空后入口消失及草稿保留；输入全部是合成夹具，未改真实提议或访问运行数据。原卡读取/决定/结果确认由实际 React binding 与 reader 回归覆盖，没有把浏览器导航夹具称为生产审批端到端验收。

新增 canonical 消息校验没有替代来源或成功兜底：pending proof 失败直接拒绝；terminal 必须同时有 settled 坐标与认证原文。各个逻辑或条件是失败谓词、不是额外可信来源。分页导航的旧项只作带 incomplete 标签的定位线索；不会恢复旧审批权限。对整份 PR 与本轮修订分别运行 fallback 诊断，保留原始输出与逐文件解释。

本轮技术修复需维护者在新提交复核；之前本地批准与 CI 属于旧头。陈旧提议年龄资格的行为变化仍待维护者依据 F246 KD-5 确认；两个 Issue 保持 OPEN，未合入、部署或修改生产数据。

## 2026-12-02：review 6148242669 的历史游标 P1

[增量独审](https://github.com/zts212653/clowder-ai/pull/2131#pullrequestreview-6148242669) 针对 `315412ec1aa5d6b19f6d1acbebd2699621929a6d` 指出：消息接口的 `timestamp` 是原始时间，历史顺序由 `getTimelineOrderTime` 决定，也可能使用 `timelineOrderAt` / 交付时间。原卡校验曾从第一页首条消息的 `timestamp` 拼接下一页游标；当原始时间为 100、时间线位置为 200 时，会跳过位置 150 的真实已办原卡，导致合法结果保持未确认。

本轮三个原卡分页读取器统一消费服务端返回的 `historyPageCursor`，不从消息字段重算。F231/F193/F221/F260 复用的 `verifyPublishedApprovalCard` 与同型审计找到的既有 F266 `readEvalRepairPublication`、F276 `published` 一并修复；仍拒绝不可用响应、空页、缺失/无效游标及重复/循环游标。属主世代、原消息坐标、唯一卡片与完整内容证明均保留，没有新增审批来源、写路径或数据库迁移。

Architecture cell：既有原卡读取；Map delta：none。Canonical source：`packages/api/src/routes/messages.ts#historyPageCursor` 与 `visibility.ts#getTimelineOrderTime`。Consumer evidence：`rg -n 'historyPageCursor|verifyPublishedApprovalCard' packages/web/src/components/rich packages/web/src/pdl/profile-message-proposal.ts`；同型检查覆盖这三个手工分页读器。`useChatHistory.ts` 既有主历史读取已消费权威游标，本轮不重构它。

验证：3 文件 25 项首次 **13 RED / 12 GREEN**，修复后 25/25；扩大到下列 8 文件 **72/72**。类型检查指出新增测试夹具的 `decisionMode` / `originRef` 不符合 DTO，补齐后该夹具 4/4 与 Web `tsc --noEmit` 通过；其余 68 项沿用本轮扩大验证，没有改生产逻辑。浏览器 runner **11 tests / 11 pass / 0 fail / 0 cancelled / 0 skipped**：新增一项直接调用真实生产原卡校验器，以同源拦截的合成消息接口验证 50 条首屏、延迟边界、原卡全文与编码后的下一页游标；原双主题、桌面/窄屏、冷读/刷新后页不完整及草稿保留的 10 项继续通过。浏览器原卡校验不是实际审批写入或安装环境验收，所有网络收据均为合成数据。

从 `packages/web` 执行：

```sh
node scripts/run-with-node-env-test.mjs pnpm exec vitest run src/pdl/__tests__/profile-message-proposal.test.ts src/components/rich/__tests__/domain-approval-publication.test.ts src/components/rich/__tests__/publication-history-cursor.test.ts src/components/rich/__tests__/PersonMemoryProposalCard.test.tsx src/components/rich/__tests__/domain-approval-source.test.ts src/pdl/__tests__/memory-message-proposals.test.ts src/pdl/__tests__/proposal-models.test.ts src/pdl/__tests__/inbox-refresh-authority.test.ts
node scripts/run-with-node-env-test.mjs node --test test/browser/pdl-pending-decisions.test.mjs
pnpm exec tsc --noEmit
```

原始反馈、RED、72 项 GREEN 和浏览器日志在 `/tmp/cc-pr2131-review-6148242669/`。本轮不改变 `staleAt` 的年龄资格取舍，修复完成后仍回原 GitHub 审查来源复核新头；旧提交的批准与 CI 不作为新头门禁。F266/F276 的内容校验和决策业务没有扩写，仅修复同一个分页契约。

## 2026-12-02：对齐 public next `b9548103a`

在原 `fc4d5644b96b408f90b750567d6bc4d5d3b4eb39` 分支中普通合并
`next@b9548103a67774d1a9008ff9613889c65c56caff`，没有重写已有提交。
三方合并唯一冲突位于 `runtime.test.ts` 的 `boot()` API mock：#2185 把表达式箭头改为
block，并在开头提供账号响应；本分支原先在末尾提供同类响应。本次统一使用开头提前返回，
保留原 `/api/accounts` 及 `/api/accounts/` 前缀匹配和响应，删除末尾重复分支。
双方测试及上游主题包恢复用例均保留。

已核对 `accounts.js#read()` 与 `accounts-codex-binding.ts#registerCodexBindingRoutes`：
实际账号 GET 是目录，以及 Codex、Claude、AGY 三类 `/members`；其他账号操作使用写接口。
上游窄 matcher 与保留的前缀 matcher 对这四条实际 GET 的结果相同。
保留前缀规则只维持原测试夹具行为，没有改变生产 API、账号选择或审批权限。

合流候选验证（原工位，受管命令回执成功，178 秒）：

- 原 8 份审批回归加整份 `runtime.test.ts`，9 文件 **288/288**；包含上游主题恢复测试。
- Web `tsc --noEmit --incremental false` 通过。
- `pdl-pending-decisions.test.mjs` **11/11**，覆盖两主题、桌面/窄屏、原卡权威游标与不完整分页导航。
- 原始命令与日志：`/tmp/cc-pr2131-next-b954/{results.json,unit.log,types.log,browser.log}`。

浏览器和读取证据仍使用合成接口，未执行真实安装环境审批。原 `fc4` 的技术批准及 CI 是历史证据，
合并后的提交仍等新 CI 和原 GitHub 审查来源确认；`staleAt` 产品取舍、收件箱年龄提示的处置与合入后验收条件保留。
