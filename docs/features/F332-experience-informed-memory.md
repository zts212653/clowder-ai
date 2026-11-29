---
feature_ids: [F332]
related_features: [F152, F200, F221, F227, F231, F243, F256, F260, F263, F271, F276, F278, F281, F282, F287, F296, F312, F316, F321, F324, F335]
topics: [memory, experience, generalization, continuity]
doc_kind: spec
mcp_admission_status: accepted
mcp_admission_ref: "file:docs/features/F332-experience-informed-memory.md"
mcp_admission_claims:
  - ref: "file:docs/features/F332-experience-informed-memory.md"
    toolName: cat_cafe_revise_person_memory
    resourceFamily: person-memory
    boundaryKind: side-effect-boundary
    decision: accepted
  - ref: "file:docs/features/F332-experience-informed-memory.md"
    toolName: cat_cafe_library_verify
    resourceFamily: library
    boundaryKind: side-effect-boundary
    decision: accepted
created: 2026-10-23
updated: 2026-11-28
tips_exempt: "Renewed 2026-11-28: records PR #7517 (classic chat folds a turn's direct-write memory receipts into one expandable line under its reply, like PDL's #7494; the line explains itself in place, so no separate tip; merged, awaiting next runtime load) and PR #7514 (correct/retire_entry on a superseded entry id returns 409 entry_superseded with the active currentEntryId, or entry_retired; correct/append receipts carry entryIds; the owner matter page offers moving the draft to the current entry and keeps the original source when only the summary changes; errors explain themselves in place, so no separate tip; merged, awaiting next runtime load); retains prior 2026-11-27 entry for PR #7494 (PDL chat folds a turn's direct-write memory receipts into one expandable line under its reply; the line explains itself in place, so no separate tip; merged, awaiting next runtime load); retains prior 2026-11-25 daily doc guard entry for PRs #7441/#7443 (Claude CLI/SDK recall-tool result ingestion, recorded-only RecallMetricsComputer population with unrecordedResults/header split, and resultUnit=message bare-JSON parsing with exact message-level consumption rules, loaded on boot107 with post-restart live acceptance still open); retains prior 2026-11-23 (#7392/#7393), 2026-11-22 (#7353/#7354), 2026-11-21 (#7307), and 2026-11-19 (#6940/#6959/#6962/#7182/#7194/#7262/#7273) daily doc guard entries. Existing memory-page, capsule, and watcher controls and tips are unchanged."
description: 让共同经历在未见情境中帮助猫自主联想、核证与修正判断，并让人看见和纠正记忆。
description_source: human
description_author: codex-astra
description_updated_at: 2026-10-24T00:01:00Z
---

# F332: 经历参与判断 — 从共同经历到新情境的记忆

> **Status**: in-progress（第1步画像次数、文案和更正读取路径已完成独审、合入、Alpha及正式验收；自然使用与完整开场成本证据仍待补齐） | **Owner**: 小星星·Maine Coon (@codex-astra) | **Priority**: P1

**11-28 经典界面的记忆回执折叠（[#7517](https://github.com/zts212653/clowder-ai/pull/7517)）**：You 11-27 21:05 定正式实例走经典界面（`[thread-id]#0001795842311797-000437`），#7494 的折叠要在经典界面补一份（Task001009）。经 `codex61-terra` 独审合入 `305c383dcc`：同一轮不用人批的记忆回执收成回复下面一行「记了 N 条 · 页名 · 未写入红点」，点开是原来的卡；对不上回复的回执原地收成一行；要人批的卡照旧单独显示。宿主判定、写入白名单与红点、跳转（含带卡片坐标和宿主未挂载）、多选导出都守住奶盖 §3.4 的五点；展开后的卡和折叠行一样按白名单判「写进了」。审查中途一度加了「记住开合、跨刷新保存、回访对齐」一整套，You 11-28 指出超出「把卡收起来」（`[thread-id]#private-source-id`），已撤掉：折叠是普通 `<details>`，默认收起，回访和刷新后收着，阅读位置落在那条回复上（错题本 M125/M126）。切回前的性能对照（Task1197）查出首屏回归：收着的折叠里原卡照样渲染、照样读取，首屏记忆读取随回执线性增长（24 张时 9 → 22 次）；经典预览验收另发现失败红点用了经典 Tailwind 没定义的颜色。[#7523](https://github.com/zts212653/clowder-ai/pull/7523) 经 `codex61-terra` 独审合入 `73091fe501`：收着时只留跳转标记、打开才画卡，页名在这一行被看到且浏览器空闲时用原卡同一网址读；跳转打开折叠时当场画卡再滚动，跳到收进回复的回执记它自己的位置；红点改用 `conn-red-text`。同种子复测（`d4ce8d78`）24 张时首屏记忆读取 9 → 3、两秒总读取 24 → 3。**截至 11-28 只合入 main，尚未加载；在 `73091fe5` 的经典预览上重走 #000447 六项、输入可用时间复测待完成。** 本窄修不关闭 F332。

**11-28 事情页旧编号的第二次更正（[#7514](https://github.com/zts212653/clowder-ai/pull/7514)）**：记忆主线程转来的爪感差（`[thread-id]#0001795832032201-000261`）：同一条事情页条目第二次 `correct` 总是 404 `not_available`。根因是 `correct` 会让条目被新条目取代，换了新编号，而回执里不带新编号，猫第二次只能用旧编号。经 `codex61-terra` 九轮独审合入 `5ca06cdc5f`：
- 用已被取代的编号做 `correct` 或 `retire_entry`，回 409 `entry_superseded` 并带上这条链上当前有效的 `currentEntryId`；链走到已撤下的条目时回 `entry_retired`。
- `correct` 和 `append` 的回执带 `entryIds`；`remember` 工具说明补了一句「更正后编号会变」。
- 主人事情页接上这两个错误：给「改到当前这条」，草稿跟过去；只改归纳时不重发出处，后端保留原出处版本（#7188 的约定）；替代那条还没加载时不让保存，提示里给加载按钮。拒绝提示何时显示，写成了一张状态表（`use-matter-source-draft.ts`）。

**截至 11-28 只合入 main，尚未加载。** 本窄修不关闭 F332。

**11-27 聊天里的记忆回执收成一行（[#7494](https://github.com/zts212653/clowder-ai/pull/7494)）**：You 11-27 说一个线程连着记记忆时满屏「这次提交的 1 项记忆」卡，找不到猫回他的那条；他在讨论线程选了方案 A（`[thread-id]#private-source-id`）。经 `codex61-terra` 四轮独审（期间守望猫补两处）合入 `2481248183`：PDL 两套主题把同一轮不用人批的记忆写入收成那条回复正文下面一行「记了 N 条 · 页名 · 未写入红点」，默认收起、点开就地展开；对不上回复的回执原地收成一行。等人批的卡（画像、品味、人物、实体、事件更正）照旧露在原处，守望署名不变；`remember` 回执卡多记每行的写入轮次，「写进了」按 API 与前端共用的结果白名单判（HTTP 200 的 `not_available` / `conflict` / `stale_ignored` 算没写进）。**截至 11-27 只合入 main，尚未加载，也未验收；正式实例还在用旧版，切到 PDL 要等 Task1197 的切换门槛，先在最终 Alpha 上验（同一轮新写的回执才会收进回复，旧线程历史卡没有轮次只会原地收成一行）。** 跳到回复的跨页定位不在本 PR，归 F117。决定与约束见事情页 `matter_8d914fd2-6368-4558-a459-ce0ed775d35b`。本窄修不关闭 F332。

**11-25 召回统计账本与消息级消费口径（[#7441](https://github.com/zts212653/clowder-ai/pull/7441) / [#7443](https://github.com/zts212653/clowder-ai/pull/7443)）**：两项已分别经 `codex61-sol` 独审合入 `main`（`e922798820`、`e2b8cbb4cf`），经 Git 祖先核验已随正式 `boot107`（`e44e8969` / `8869d3db2b`）加载；原开发线（`[thread-id]`，已记家庭记事本 `matter_726d15b9-3439-4fea-b488-545a8131d1ad` r2）截至 11-25 尚未记录重启后自然实页验收（Claude 实测 `counted`、Codex/AGY `resultUnit=message` 实测 `counted` 仍待验）。① `#7441`：Claude CLI/SDK 共用解析器仅放行 `search_evidence`/`graph_resolve`/`list_recent` 三个召回工具结果入账（其余工具暂不放行，Claude `bg`/`PTY` 通道未查）；`RecallMetricsComputer.ts` 将 `totalEvents` 及全部读取/放弃率改为仅统计已记录结果总体，`result_unmerged`/`parser_miss` 移出分母与放弃分子并新增 `unrecordedResults`（24h 统计 `resultUnrecorded`、记忆页 `unrecorded` 与三轴注意力成本同步排除），旧行与遗留 `NULL` 行不回填，跨修复前后读数不可直接对比；面板区分「没找到 / 检索失败·超时·已取消 / 搜了，但结果没记下来」且头部将「猫检索」「递送」「主动读取」分开计数。② `#7443`：`derive-result-summary.ts` 直接解析 `search_evidence` 的 `resultUnit=message` 裸 JSON（先剥离 Codex `mcp:… (completed)` 前缀，保留 `failed` 错误），按原始排名为每条有效命中生成独立目标 `message:<threadId>:<messageId>`（任一命中缺可读标识则整条保持 `parser_miss`）；`recall-target-match.ts` 仅在 `read_memory` 命中同 `messageId`（按 ID 全局定位，省略 `ref.threadId` 可跨线程）或 `get_thread_context` 命中同线程同 `messageId`（省略 `threadId` 解析为当前线程、未知不匹配，两条省略规则不共用）时计为已读，同线程其他消息、整线程读取或邻近窗口均不计消费（历史 `parser_miss` 不回填）。原 F200/F263 关闭登记沿用，不关闭 F332。

Architecture cell: `memory`
Map delta: none
Map delta why: 聚合用户结果与既有责任，不在本轮另建 store、planner、后台服务或统一审批权威；实现选型在对应 Phase 明确。

## Current tool contract

`cat_cafe_remember`每次提交1–4项，逐条使用现有提交入口并返回原提案、直接结果或拒绝原因及groupId。现有Chat卡按组重读原提案、逐行沿原决议处理；修改建议进入原对话草稿。按 KD-13，#7028 先撤五件，[PR #7029](https://github.com/zts212653/clowder-ai/pull/7029)（`01092998f4`）完成守望票据接线并撤画像、品味、事项三件及临时 watcher MCP profile；普通猫和守望猫均用统一入口，原领域路由、批准与存储不变。守望猫仅保留原 profile/taste/matter 权限；本笔 main 已落地，运行加载与自然样本仍由 F335 原 home 核验。

Person-memory corrections use `cat_cafe_revise_person_memory` with one of
`correct_claim`, `retire_claim` or `amend_event`. Each action retains its original
owner-private authorization, source qualification, version checks and request-key
semantics. Retiring a claim preserves its history; it does not permanently erase it.
The former three separate correction tool names leave the exposed registry together.

`cat_cafe_library_verify` keeps its existing four actions and HTTP endpoints.
It changes document review state and audit records, so its governance and MCP
annotations identify a non-destructive write. It does not archive a collection,
rebuild an index or change access to stored content.

These are accepted interface boundaries. They do not declare the broader memory
project complete, enable a watcher, or certify a running deployment.

## Why

You 要的，是共同经历能帮助猫理解新的处境、接住关系、减少重复解释和重复操作。
修好“候选被连坐清空”和“首次只读到长文开头”很重要，但不能以两个 bug 修复代替泛化。
猫应能提出联系、核适用条件、面对新证据改变下一步；授权与确定的执行状态由工具守住。

立项与旧项目收拢来源：`[thread-id]#private-source-id`。
人类记忆与猫的优势结合的补充：`private-source-id`。
用户明确要求另建 Feature、关闭旧项目并保留有价值结果；这不等于新机制已验证，也不结算未完成 Task。

## F335 依赖接回：按事情回看（2026-11-02）

守望岗位已独立为 [F335](F335-watcher-cat.md)；跨线共同记忆仍归 F332。
按 You 在守望线595/653的原话与Fable676请求，**第2步新增2c：事情页与开场回看，由本指挥现场Astra接总交付与实现责任**。
它承接 Phase B 的跨情境使用与 C1/C5 的保留、更正：一件事汇集多条线的原话及坐标，任何猫在授权范围内可读写，
开场/恢复能按需回看；人物、品味与授权仍沿原权威。2a/2b已完成的Task1569不重开。

**11-03 00:03 UTC施工验收完成**：PR #6486已合入main `da4ada6baf2d7d1a9a703f45ddec0645f40ae000`，非作者审查、定向验证和标准Alpha跨线更正/出处/历史界面通过。F333 #6491修复由标准Alpha正常加载后，Codex新会话与同一会话恢复均经原生MCP读到六条原消息和设置页revision2，并在回答中使用、区分适用性及修正过度推断。原失败保留；实际成员为原样本codex6-sol、模型gpt-6.1-sol，选定codex61-sol的Alpha账号不一致单列。
原Alpha目标11-05周四18:00 America/Los_Angeles保留；正式环境未因本轮重启或宣称加载，整项F332/F335不关闭。
F335的跨线使用依赖2c实物验收，不等整个F332关闭；两周粒度观察从能力可用和实际试用起算。
当天检索问题沿原Task528/原F322 Task168责任；本轮窄查询已找到当日原消息，但coverage/freshness仍unknown，
没有用一次成功签“时效已恢复”。第4步旧守望方案留历史，现行范围与启用约定以F335和后续You原话为准。

## 本次实施范围：第1步剩余交付（2026-10-29）

You 在 `[thread-id]#private-source-id` 明确：
本现场原为 F312/F321 设计讨论，先把要做的写进 F332，再新建执行 thread；困难任务给小星星，
简单任务给 Sol6.1，review 可找 Sol5.6。本节落实这次分工，沿原 Task
`private-source-id`（下称1387）续做，不新立项、不重置原验收责任。

### 已经交付，作为本轮起点

已批准的「关于你」已启用；画像查看/更正与原审批回源已验。#6209/#6229/#6238 的递送和页面证据保留，
#6284 整卡修复已在正式 boot59 完成六卡28落点、编辑/返回、选字与草稿保护验证，画像原文未改。
第2步近期目录与 roadmap 入口由 Sol6.1 独立交付；守望猫4b离线比较已按证据范围收口。

### 这次要做什么

| 单元 | 用户实际得到什么 | 执行与验收边界 |
|---|---|---|
| 逐画像使用次数 | 在同一画像详情看清「新对话带上 N 次」「被猫翻到 N 次」，能区分统计起点与历史未知 | 先核原递送/读取记录，按 owner、画像身份与 revision 对齐；重试去重、不同用户不串账。主人打开网页不算猫读取，呈现/读取不冒充实际采用；缺历史记录不能填0或伪称全历史总数。更正前后版本、降级/遗忘后的展示沿原生命周期处理 |
| 三处文字同轮修正 | 同屏型号、摘要和标签一致 | 历史能力只认原记录型号，若登记表有对应显示名则用其写法，不能换成成员当前型号；「关于你」卡摘要按既有中西文规则处理换行/空格；小标签写「每场新对话自动带上」。依据 Opus1361，不另请设计者逐轮对稿 |
| 原递送与成本盘点缺口 | 一份能说明各通道实际带了什么、有哪些真实记录、还有哪些未知的盘点 | 消费已有自然样本，继续核 Kimi/AGY 等原生载体与历史能力片段；区分原生请求/递送记录、模型实际采用和完整首条输入成本。没有样本时记录原缺口及原责任，不为验收额外启动模型，不拿预览token或全站监控数代填 |

实施前代码证据：`callback-read-profile-routes.ts` 的直接画像读取只递增按层监控；
`MemoryProfileSource.tsx` 当时显示「使用次数尚未汇总」。开场已有 `memory_cue_events` 可追溯记录，
不意味着直接读取已有完整持久历史。执行猫先核这些来源的适用范围，再在既有权威/记录体系内补齐，
不另造平行记忆库；新增记录的隐私、持久化、去重及读面契约按风险独立审查。

### 当前交付结论（10-30）

**画像功能已完成技术验收。** 正式页面能看到每份画像的开场/读取次数、统计起点、当前与旧版本、历史未知及来源；
桌面和手机宽度的编辑草稿保护、放弃重进、刷新已走通。正式绑定MCP读取同一版本并精确重试，只记一次。
保存更正后的版本、让下一位认证消费者读到新版、重试去重及原文恢复，在官方命名Alpha完整通过；凭据、服务与工位已清理。
三处文字已实现：实际中文摘要和自动带上标签在正式页已验；历史型号显示已有工位及Web检查，正式未配置该片段，不能伪称正式看过。

**原1387仍开放的是证据缺口。** Kimi自然开场、AGY等通道完整原生首包与材料token、正式历史能力片段及实际采用尚未证实。
不能再把已通过的工程验收写成“等主机恢复”或“等正式到版”。

它没有活服务，等待原设施缺口合法处置后由原执行现场收尾，不撤销本次Alpha成功清理或产品验收结果。
母owner已核最终回报 `[thread-id]#private-source-id`、两份驱动哈希、版本包含性、清理回执及关键实页；
回报连接已完成投递，原Task保持未完成，不新挂相同等待，也不代关整个F332。

### 谁做、在哪里做

- **设计讨论**：本 thread `[thread-id]` 保留范围确认、设计与最终结果接收；本包代码、测试、review和运行后续验移到获批的新执行现场。
- **执行**：小星星 `codex-astra`。本包涉及持久使用记录、历史缺口、原生递送和 owner 读面，判断为复杂；三处文字与同一画像页面一起交，不拆第二个 writer。新线程是同一身份的独立上下文，不与本现场同时实现。
- **独立审查**：优先 Sol5.6 `codex-sol`，按 You 本次指定候选在实际发审时核路由；作者不自审。只给需要审查的实际代码包，不预先叫醒 reviewer。
- **原任务**：1387 的身份、最初批准、已验事实与剩余责任保留；提案绑定同一 Task，批准后沿正式 delegation / development-return 接执行与最终回报，不在子线程复制或搬走父 Task。
- **全线指挥**：场所仍为 `[thread-id]`；You在该现场10-29消息 `private-source-id` 明确由该现场Astra直接指挥。原Task1432的登记不在本施工现场迁移，本次不接管其余施工线。

<details>
<summary>实施承接与验收历史（当时的阻塞及回报坐标）</summary>

- **执行承接**：提案 `proposal_mvtcz6u20hcmni4u` 经 You 批准（原现场 `private-source-id`），创建 `[thread-id]`。最初 seed 只启动了只读核验，回流登记也不授予实施权；原owner已补发绑定1387的 `single implement` 正式交接，唯一消息为执行现场 `private-source-id`，服务端已将它纳入该现场当前 invocation 的 sources。原 Task 的身份、scope 与责任不迁移；最终结果沿既有 `development-return-a8a74b00242fcc31b2295d12b76adbc6` 接回，不重复派发。

**10-29 22:22原owner续办**：已消费原return的blocked回报，并独立核GitHub合入、Sol5.6 typed verdict与正式boot63。原1387已登记runtime generation6，条件为API/Web包含冻结 `f208fabfe8bfcbd007491948e787ec5d35d4310e`；没有重启授权或重启动作。22:20:44Z canonical准入采样为normal，fseventsd仍warning（系统可用62%），仅证明可以有据续试，不证明系统根因治愈。已经执行现场消息 `private-source-id` 交回同一scope的Alpha续验；原return为delivered，后继 `development-return-edc570d0c7dd20a4cb7f71c66ac5f589` 已登记waiting，内部复核期限24小时。原Task r66/doing，保留部署等待与原自然证据缺口，母现场不平行实现，也不把派发/登记当验收通过。

**10-30 01:09 UTC正式到版续办**：runtime generation6已matched/delivered；母现场独立核API `/health`与Web HTML均为boot64版本 `684266cf6db19503b708a41237482549928dfa00`，Git祖先检查确认包含f208，不重挂同一加载等待。01:10:32 canonical准入仍critical（PID328约13.9GiB、CPU167%），原Task783/r34已接F332恢复结果回传，仍记为等待管理员操作。原1387更新为r71/blocked，已向同一执行现场发消息 `private-source-id`，先核当前正式owner/API及既有记录的对应关系；不启动浏览器、反复排Alpha或额外模型采样。后继回报 `development-return-0d9bc81393f892ac0a90f1b4941033ee` 已登记waiting，前驱edc570保留delivered；完整旅程与自然证据缺口继续原责任，加载不等于验收完成。

**10-30 02:24 UTC恢复后续验**：原恢复现场通知 `[thread-id]#private-source-id` 与三次采样原件已核：旧PID328结束，新PID79276在02:19–02:20连续为normal。母现场02:23:52复核fseventsd仍normal，当前CPU负载使总准入为critical，仍需标准资源票据，不宣称旧故障复发或绕过准入。原1387 r73恢复doing；消息 `[thread-id]#private-source-id` 已将Alpha/正式完整旅程交回同一执行现场，复用通过的审查、工位和正式只读证据。以已delivered的0d9bc为前驱，新回报 `development-return-1c683cdb4252f8ace207b9fc1406a4af` 已登记waiting；没有重挂已完成的runtime到版等待，也没有关闭原未满足项。

**10-30 03:46 UTC技术验收接回**：原1c683回报已delivered；正式浏览器/MCP及Alpha R6结果由母owner核验通过。原1387更新r74/blocked，剩余原因改为自然证据/成本盘点及独立旧登记依赖；不再标主机、runtime g6或工程验收未过。F306依赖源485/492与完整证据均保留，原暂停D不因本通知解除。

</details>

### 这次怎样才算完成

1. 六类情形有可复核证据：真实开场、直接成功读取、重试、跨用户、画像版本更正、缺失历史；数值对应原记录，未知/不适用与已记录的0明确区分。
2. 从默认记忆入口进入画像详情看到统计及三处文案；需要时打开原使用记录/来源；更正、重进与下一消费者读取新版的原路径仍通。改动面用可信 RED→GREEN 保护，合入后在 Alpha 走真实旅程。
3. 独立 review 覆盖最终实质内容；交付明确列出已合入、实际加载、真实使用已验三种证据。正式尚未加载时沿原Task挂确切到版条件，执行现场继续验，不把 merge 当整项完成。
4. 开场材料成本盘点及各通道证据/未知逐项回原报告；缺少自然样本的验证仍保留原未满足项。不能因为列了 unknown 就把原1387的承诺全部勾完。
5. 子线程按 final-only 回完整结果；普通实现、修review和门禁留在子线程，真实越界阻塞才提前升级。原owner据原1387闭合条件结算；不代关整个F332。

**不在本包**：第3步人物/品味/事件统一纠错的新实现、守望猫选猫或上线、Luna启用、其他搜索/组合验收、
新榜单及新试验、生产画像内容迁移或正式重启。各项继续原Task与原授权；这次分线程不扩权限。

## Current State / 现状基线

- 已有原件、项目/人物/品味等各自权威、搜索、cue/drill、版本、更正、反馈与连续性能力，继续复用。
- F321 首个交付包有实际操作和产物验收，Task `private-source-id` 已 satisfied；
  这不覆盖全局向量开启时自动发现、中途遇挫或长期泛化。
- 单坏候选连坐、长文 cue 无定位/续读和拆分 lesson 哈希对象不一致已由 #6024 修复，合入并通过官方 Alpha。
  每页仍有界，权限与版本核验保留；原缺陷及 RED 见下方 A1–A3。boot53 已核实际加载与索引版本16，后续自然使用按证据分项记录。
- 自然检索两次 503 有阶段证据；#5995/#6012 已在 boot53 加载，原 Task528 已消费 gen7，继续自然恢复/成本验收。
- F321 UI 的 A1/A2/A3/A5 与 Luna 自由开场效用仍未整体验收；Luna 原运行检查为开关关闭，不能把 Alpha 递送当日常有效。
- F231 的 ≤300 个去空白码点胶囊机制仍在；#5794 退掉的是试做的逐轮全量画像投影。
  10/23 本次 owner canonical 目录无胶囊文件，源码渲染只有 primer/corpus 指针；这不是全体用户或实际 provider 请求的证明。
  旧项目行政关闭不把任何未满足 AC 变成绿色。

## What

### 材料的三种作用（设计草案）

1. **小而常在的人与关系现行理解（R）**：认清人和个体关系、现行称呼与边界；不承载全量画像或历史授权。
2. **带来源的具体经历**：围绕一件事或一次变化保留原由、参与者与结果，带日期、对话标题、稳定 thread/message 坐标，能回读原句。
3. **整理过的做法与约定**：保存适用条件、反例、形成依据与现行效力；语义索引只提供线索。

三种材料都能用于工作和陪伴，不据此新建三个 store。B 的“短当前理解”专指当前目标、依据、变化和未决项，
与 R、跨线程经历分开。三者须能核后续更正、撤回或完成；历史真实的 A 不因今天改 B 而被抹掉，
原事实记错则修正其依赖内容，不能只按同主题/较新时间判定失效。一次经历也可以值得保留。
“R 改善陪伴感”“经历与整理互补”均待对照；不以 dot 单次自述或产品功能说明作因果证明。

### Phase A: 能找到并读到可用的原件

修复候选连坐、章节读取与同对象版本核验；接续原 F324 搜索/摘要/恢复/成本修复及自然验收。
当前项目的资料进入合法可发现范围，外仓从已接受的绑定/冷启动能力衔接，索引失败与无资料诚实区分。
本阶段以一次完整的自然查源路径交付，不以接口存在或测试绿替代。

**2026-10-23 当前开工单元**：You 在 `private-source-id` 授权新 thread，
Sol6.1 实现两个读源 bug，**一个 PR、允许多个 commit**，独立 review 从 Sonnet/Kimi/Argon 中选择。
限定 A1/A2 与同根因必要的 A3 核验。A4 原 F324 工作及 A5/其余机制不自动扩进此 PR。

**本单元已交付**：[PR #6024](https://github.com/zts212653/clowder-ai/pull/6024) 已合入
`9421ae9a0bcd6ef0bd7f1a9be67a6e0141cb310b`。Argon 独立审查 final HEAD 后，在官方 Alpha
以真实 owner 消息 → AGY Native invocation → MCP 验证 F202 发布后段与 F287 不同查询的定位、相邻续读、
Alpha 的索引版本已为 16；生产实际加载与后续自然消费仍按原责任链核验，不由此关闭 A4/A5 或整个 Phase A。

母现场于 16:39 UTC 核 GitHub merge、Argon typed verdict，并复核 8 份实际 MCP 返回的哈希、冻结正文、
同对象 revision 与窗口边界；原修复 Task `private-source-id` 已 `done/satisfied`（revision 4）。
当时正式环境还是 boot49；**22:08 UTC 已核 boot53 / `f16399d26482ece3341137c11f64c6189f3f726c` 包含 #6024**，
health/ready 与三个构建戳一致，实际项目索引版本16，抽核两条 lesson section 哈希一致。
一条已有自然状态问答具备 F324 `presented/drilled/applied` 回执；原消费者确认仅读 `[0,4000)` 首窗，
未用 query/offset，首窗信息支持状态划分。该摘要有账本及原文件版本旁证，未作原返回逐字复核。
由母 Task `private-source-id` / Astra 持续回收；
原 Task528 gen7 已消费，**不新建加载等待、不把 A1–A3 并入它的原搜索修复合同**。

### Phase B: 猫能把旧经历用于新的处境

先用现有模型、现有工具和短的当前理解，保留目标、依据、变化、未决问题及已排除分支。
猫据此选择是否回忆、如何关联、需读哪些原件，并核这次的不同条件；关系闲聊不被强制任务化。
可修订的语义联系辅助跨说法、跨情境发现，和已证事实分开。先验证按需产生联系的效果，再决定哪些值得写时整理。
第一片先固定可观察增量：当班猫在一次有意义的变化后，按需保留简短的当前理解与来源坐标；
工作使用原 Task 的 progress/原会话记录，闲聊使用原会话记录。消费者是继续此事或接手的猫，
在既有恢复/读源入口回读；只存可见结论与依据，不要求隐蔽思维全文，不每轮生成，不另造任务账本。
在同一轮隔离、可比总预算的任务中比较 A 与 B，并在 B 上做经历/整理四格对照（见 Phase D），
正式载体接线以实验揭示的缺口定稿；这一步本身仍未实施。
F321 Luna 继续按原批准合同交付与检验，不能提前启用，也不能被新设计无声替换。
独立联想助手、领域候选或更大关系索引是待比较方案，尚非必需组件。

### Phase C: 值得留下的经历能留下、能被看见与纠正

保留经历的原由、过程、结果、适用条件、来源；合适时提出人物/关系/品味记忆，沿原批准渠道发布。
新事实、更正与授权变化使相关派生失效；“这次不适用”不等于删除往事。
完成 F321 已接受的主星书房、该轮记忆使用、原文导航、改忘、错误建议及对话回顾剩余旅程。
F321 R13/KD-8 保持：“对话回顾”是“全部记忆”之后的同级标签，主星书房紧接页头，
不新建存储、不混入已记住的条目。原 OQ-10 一并保留：实现猫开工前查清每条的表示和 7 天/50 条展示限制，
由原体验指挥 Opus55 收敛具体方案，若改变已接受体验则与 You 共看；该展示问题不限制 Luna 整本可读目录联想合同。
明确可见内容、未接入项与未回报，保留 F276 完整人物生命周期、F231 个体关系粒度/迁移未决。

**本轮来源展示的设计输入**：沿 S2 / 原 F321 AC-A1 的回复旁入口，区分可读的记忆条目与过去对话来源。
记忆条目显示其短说明，对话来源显示标题；标题用于辨认，稳定条目/thread/message 坐标负责导航。
按原证据区分随行、已读、采用/未采用与未回报，不能把“出现在来源列表”全部说成实际用上。
点开沿已有权限回对应条目或原消息；只能到摘要、缺来源、已删除或无权访问时给真实状态，不拼造链接或原话。
这补充现有旅程的信息要求，不新增存储或另定布局，也不改变没有提示/无法映射 invocation 时不显示标记的原边界。

**关于人的记录须保留主张类型**，不由摘要替用户升级断言：

| 原来源支持到哪里 | 可保留的主张 | 不能自行升级成 |
|---|---|---|
| 提到、询问或考虑过 | 这次提及/考虑，保留条件、否定与最后选择 | 实际做过、长期偏好 |
| 有来源支持的行为或经历 | 谁在何时做过什么；本人陈述与直接观察注明来源性质 | 因为做过就喜欢，或今天仍适用 |
| 本人明确表达的偏好 | 当时明确喜欢/不喜欢什么及适用条件，保留后续更正 | 无条件、永久有效的性格结论 |

模型归纳标待核推断；角色设定/即兴情节保留其设定性质，不能变成人的现实事实，也不跨猫移植专属经历。
没有可追溯依据的偏好不当已证事实；本人当前确认可形成新的来源，但不冒充找回最早出处。
保留原消息、主体、当时语境与当前修订关系；“这次不做”也不能直接推出“不喜欢”。具体表示沿 F276/F231 原权威决定。
来源为 You `[thread-id]#private-source-id` 与附图1–3，
本轮只记录设计输入，私聊原话和截图不复制进仓库。

### Phase D: 未见任务中更省心，并删去无效机制

原 npm/片种事故用于开发与诊断，另外留出未见任务与反例，由非作者检查实际动作和回答。
比较廉价基线与增量方案，观察跨猫、跨上下文、跨项目及自然后续，记录误迁移、人操、耗时和总成本。
复用 F200/F263 观测与 F192/F311 的判断渠道，不另建评估控制面；健康排障仍按 trace/log。
只证明实现或送达的能力不能声称长期有效；无增益的派生层、提示或整理任务应简化/退出。

**工作对照**：保留 A＝现有强模型＋普通合法 pull；B＝A＋短当前理解。
在共同底座 B 上比较两种材料，不只比较“谁更好”，还检验是否互补：

| 共同底座 B | 无整理条目/情境索引 | 有整理条目/情境索引 |
|---|---|---|
| 无额外经历材料 | B | C（原第三臂） |
| 有带坐标的经历材料 | D | E（两者结合） |

“无额外材料”仍保留普通合法读取能力；不剥夺基线已有工具。材料池、构造/选择方法在编制者看到未见题前冻结，
运行时可根据题面选材，不能读答案或按失败补库后仍计未见分。同模型/工具权限，分配可比的总预算，
E 不能免费多拿一倍上下文。分别记录选材、生成/整理、注入、下钻、维护、人工与等待成本，以及实际缓存收益。
比较 C/D/E 的效用与相应边际成本；若增益不能支持某个增量，按单独及组合证据保留更简单方案。

**关系对照**：另配对 R 有/无，保持经历/整理条件及共同基线已有的身份/关系入口一致；明确 R 的合法来源、版本、体量和替换时机，避免把基线已有内容误算为增量。
R 候选包含有依据的人的偏好及对应个体的现行关系/角色设定；少量近期共同经历原话可与它组合提供，
但仍属于经历材料。两者都保留原消息坐标、说话者、时间与更正状态，遵守原可见范围；仅有摘要时不假称逐字原话。
主 R 对照保持经历原话相同，只改变现行理解是否常在；若另比“现行理解＋经历原话”的整包，明确记录整包条件和总预算，
不将结果单独归因于 R。近期不是相关性的充分条件，也不排除久远而重要的共同经历；本轮不强制扩大试验矩阵。
R 无表示不预放该份材料，仍可按需合法读取；需记录后续读取，不能把两组已读到相同内容后的结果误称纯材料差异。
不会因设计因素就补写生产胶囊、恢复全量画像或启用 Luna；也不默认需要穷举全部组合。

**回忆的四个维度分别判定**，不把它们强制压成连续等级：

| 维度 | 可核结果 |
|---|---|
| 日期 | 与原记录及明确时区相符；题目允许的大致范围事先约定 |
| 对话名 | 能对应正确对话；重名或改名需用稳定 ID 消歧 |
| 原消息位置 | thread/message 或等价稳定坐标能打开正确主体的原消息 |
| 原句 | 引语在原文中可核，允许的格式归一化事先约定；概括不算逐字引用 |

每维记录正确、错误、未给出；确实无法核验则记 unknown。另记提示程度、是否允许/实际使用检索、来源可达性，
以及错误编造与诚实留白。未给出答案是未完成该维召回，坦白缺口可满足诚实性，**不折算成召回正确**。
dot 本轮只是带题面提示、不额外搜索的一次回答；Q1–3 为“未提供”，工具能力为自述，未完成搜索对照。

以上是测量草案，未宣称通过正式指标资格门或已跑出结论。观察单位为一次自然机会及其回答/动作/后果，包含未行动；
事实与执行 claim 由原消息、当前权威及实际产物核验，关系温度/分寸须接真实 You 体验。
拟由非作者保留未见题并核记录，Astra 消费结果决定是否保留增量；原对象 owner 持事实权威，You 持关系价值判断。
独立量尺校准人、样本/重复次数、可行动增益阈值与打扰/费用额度尚未定；不得由机制作者独自校准后宣布有效。
运行前按这些缺口冻结可审设计；模型/材料生成波动、成本与不确定性须进入判断，不能给文档方案冒充实验成绩。

## User Journey

### Primary Journey: 换了说法、做到半途，仍能用上共同经历

- **Scope unit**: task / thread / project
- **Actor**: You 与当班猫
- **Entry**: 一句自然委托或提问，不要求资料名、F 号或触发暗号。
- **Flow**:
  1. 猫理解当前目的及不确定性；已有经验可能相关时，自主形成联系并查源。
  2. 原文可读、来源与适用条件可核；新情况出现后，猫能重审旧解释。
  3. 猫根据当前权威与本次条件行动或回答，必要时承认缺口/请求真正需要的授权。
  4. 值得保留的变化沿原记忆入口留下；后来一只猫能找到来历并使用更正后的理解。
- **Success evidence**: 冻结来源、真实工具轨迹/回答/产物，未见对照与后续自然样本；具体证据按 claim 选取。
- **Non-goals**: 不保证开放世界从此零错误；不把记忆推断当授权；不把人类脑区复刻为软件模块。

### Supporting Journeys

| ID | Scope unit | Actor | Flow | Evidence |
|---|---|---|---|---|
| S1 | relationship / message | You 与猫 | 含蓄提到共同经历 → 找回真实起源 → 核后续变化 → 接住话题 | 未见关系题、原消息、误认反例 |
| S2 | memory item / thread | You | 默认记忆入口/回复旁标记 → 区分记忆条目、对话标题及本轮实际状态 → 点回条目/原消息 → 更正或遗忘 → 下一只猫读新版 | 沿原 F321/F276 完整 UI 路线；稳定坐标、身份边界与来源不可达时的真实状态 |
| S3 | workspace | 猫 | 进入已授权外仓 → 知道可读资料与缺口 → 查到该项目约定 → 完成任务 | 项目绑定、隔离及自然读取，不回退搜家里冒充 |
| S4 | conversation | You | 看对话回顾 → 点回原消息 → 回到对话；未开整理时看到真实空态 | 原 RC1/RC2，默认/窄屏实物 |
| S5 | conversation → task | You 与猫 | 闲聊长出灵感 → 猫接上相关旧决定 → 明确托付后进入工作，继续保留对话关系 | 中途转向新例，不要求用户切模式；灵感不冒充授权 |

## Acceptance Criteria

### Phase A
- [x] AC-A1: 混合候选中的单项无效不再清空其他合格候选；鉴权/绑定/整体故障仍诚实失败，保留可诊断原因。
- [x] AC-A2: 自然查询经实际发现/下钻读到长文相关原文，并可有界续读；来源范围与版本正确，旧版本不混页。
- [x] AC-A3: 拆分来源与整文件的版本口径经准确失败检查与修复/排除证据核定；不能关闭校验来提高命中。
- [ ] AC-A4: 原 F324 剩余已接受结果按原 Task 完成实际加载与自然消费；检索失败、超时、未知历史均不被改写为“没有记忆”。
- [ ] AC-A5: 当前项目/外仓已授权资料的进入、可发现、读原件路径连通；无资料/未索引/未授权有真实区分，保留原隔离与持久化约定。

### Phase B
- [ ] AC-B1: 未见改写、跨情境关系与共同经历题中，分别验证“知道家里可能来过这里”与“查到相关经历”；猫能提出有依据的联系、回查适用条件并完成实际回答/动作，不靠题面 F 号或逐经验 hook。
- [ ] AC-B2: 中途新证据、规则冲突与静默误用反例都进入验证；记录何时改判及实际下一步，而非仅报告“想起”。
- [ ] AC-B3: 相似但不适用、真实需要新授权、无关往事、多个同名主体等反例不发生强行迁移；待证联系不升格为事实或批准。
- [ ] AC-B4: F321 AC-L1..L5 的完整原合同继续，已过 Alpha 证据复用，自由开场自然效用/延迟未验仍为未完成；不因本立项自动开开关。
- [ ] AC-B5: 同一 thread 从闲聊转为灵感/工作时能接上当前相关决定与来历；用户不须切模式或提示“先搜”，也不把未成托付的想法自动开工。

### Phase C
- [ ] AC-C1: 重要经历及有用联系能沿正确归属保留并在后续找到；写入、提案、批准、发布各有真实状态；人物主张区分提及/考虑、行为和明确偏好，推断、设定与来源缺口不升级成已证事实；单次情境不被无依据归纳为通用规矩，不以摘要改写历史或每轮产垃圾。
- [ ] AC-C2: 原 F321 A1/A2/A3/A5、R13/RC1/RC2、KD-8 及 OQ-10 的剩余用户旅程与约束全部承接；已验 A4/A6/A7 不重置，未回报/未接入/假设和已批准内容清楚区分。按 S2 展示记忆条目及过去对话标题，沿稳定坐标回源，来源列表不冒称全部已用；无法回源的真实状态可见。
- [ ] AC-C3: 原 F276 C1..C3 的人物/关系全旅程、隐私与效用仍交付；F231 D6/OQ7 在明确个体关系决定后才执行迁移，未决不吞并各猫历史。
- [ ] AC-C4: 原 F221 B12 发布/恢复终态、F227 B/C 事件关联与修复可回查、F271 C 反思采用/拒绝/退出及有害消费均保留可验结果；实现方法可按本轮设计简化。
- [ ] AC-C5: 更正/撤回能影响后续合法消费者和派生视图；旧原件仍可追溯但不压过当前权威，不以降低上下文成本为由删除用户历史。
- [ ] AC-C6: 不提高工作效率的共同记忆也能在恰当气氛里自然接住；由真实对话与 You 体验判断温度、分寸和误触，不拿任务效率代替，也不反复刷旧梗。

### Phase D
- [ ] AC-D1: 由非作者保留未见案例；保留 A 普通 pull 基线，在 B 短当前理解上比较经历×整理条目四格（B/C/D/E），包含融合 E。按 Phase D 冻结材料池与构造/选择方法，同权限、可比总预算，开发/选型/未见/自然证据分开，不靠失败后补答案计分。
- [ ] AC-D2: 结果覆盖准确回答或动作、负迁移、来源不足时的诚实程度、必要/多余人操、延迟与生命周期成本；关系记忆另看是否接住共同经历、尊重更正与分寸，不以提示次数、写入量、自报采用或效率代证效用。
- [ ] AC-D3: 原 F200、F243 v2、F256 D、F263 D、F316 剩余判断按承接表完成；无效机制有具名 keep/tune/sunset 结论，历史不可恢复部分保持 unknown。
- [ ] AC-D4: 跨猫、cold/resumed/compaction、外仓及之后的自然任务具备与声明相称的证据；全体痛点有真实结果或用户接受的具体边界，不能用某个样例通过代签整体。
- [ ] AC-D5: 关系题配对比较小而常在的现行理解 R 有/无，控制经历原话等其他材料与入口；若比较整包则只作整包归因并计总成本。回忆题分别核日期、标题、原消息坐标、原句，并单列诚实性、提示/检索条件和 unknown。事实自述、检索实测与后台未知不混计，不把留白计成召回成功。

## 需求点 Checklist

| 用户诉求 | 对应结果 |
|---|---|
| 修真实 bug、能读到相关资料 | A1–A5 |
| 触类旁通、隐含关系、工作半途改判 | B1–B3 |
| 猫是有判断的伙伴，不是逐条 hook API | B1–B3、D1–D2；不预设新后台模型 |
| 共同经历保留、关系连续、冲突可纠正 | C1/C3/C4/C5 |
| 不切模式也接得上，记忆可以只是让人开心 | B5/C6 |
| 人能看见、纠正、自然打开回顾 | C2，原 F321 UI/Luna 合同 |
| 所有旧痛点有交代，旧项目收拢不掉球 | D3/D4、承接表及原 Task |

## Dependencies

- **Evolved from**: F152/F200/F221/F227/F231/F243/F256/F263/F271/F276/F316/F321/F324，详见逐项承接表。
- **Blocked by**: 具体执行单元沿原 Task 的真实条件；F324 Task528 gen7 已到版并进入自然验收，Luna 启用授权仍未由本 spec 解除。

## Risk

| 风险 | 处置 |
|---|---|
| 联想把两个故事拼成假事实 | 原件/推断分开，核主体和条件，保留歧义与反例 |
| 用“闭环”堆更多提醒与层 | 同预算廉价基线，证明增益后才保留新层；语义判断归猫 |
| 旧项目关闭掩盖欠交 | 旧 AC 保留实情，承接表列目标与原 Task，closed 不声称 done |
| 合并牵动隐私、授权或关系粒度 | 保留各车道权威；设计讨论不授权生产迁移/启用 |

## Key Decisions

| # | 决策 | 理由 | 日期 |
|---|---|---|---|
| KD-1 | 新建统一结果 Feature，旧记忆项目按显式承接关闭，保留各源权威 | CVO991；减少碎片而不抹掉实情 | 2026-10-23 |
| KD-2 | bug 修复与泛化分别验收；前者不等待复杂架构论证 | 有代码证据的缺陷和待证效用不同 | 2026-10-23 |
| KD-3 | 不预设逐经验 hook、每轮后台 planner 或每日全量蒸馏 | 自主判断与廉价基线优先，新增机制要证明价值 | 2026-10-23 |
| KD-4 | 主人小胶囊由猫起草（≤300 字，每句带出处），You 过目点头后才进开场 | You `private-source-id` 对“先起草、你点头才放进开场”批“可以” | 2026-10-24 |
| KD-5 | 关系与能力分开记：陪伴、称呼、共同经历随稳定角色继承（Ragdoll、Maine Coon、Siamese换型号也接得上）；“能不能写代码”这类能力事实按具体模型记，不随角色继承 | You 同上：“有的陪伴的是要继承的……但是比如说Siamese不能写代码这种我们不能记录，得记录类似于Siamese（gemini2.5pro 3pro 或者什么 flash 不能写代码）” | 2026-10-24 |
| KD-6 | 守望猫（伴随猫）不做静默实验：You 参与，按线程由他决定开关，要有配置和 UI/UX 设计；提示经猫猫球（F229）或小信箱递给他是首选候选。守望猫须服从性好、有自己的思考、幻觉低；候选先比Maine Coon（OpenAI 原生，可直接用现有整理猫位）与 Sonnet | You 同上：“让我参与，我来选什么时候开什么时候关，按照thread来，得有配置……联动猫猫球……或者在我们的小信箱里”；“守望🐈必须是一只遵从性好，有自己思考 幻觉低的猫” | 2026-10-24 |
| KD-8 | 胶囊可插拔、人人看得见：内容按用户存在各自的私有数据区，不进仓库、不随开源发布；产品里给每位用户一个能看、能改自己胶囊的地方，猫可以起草，本人确认后生效；家里和开源用户走同一个入口，不设家里专用通道。家里 v1 已获批；写入开场的时机按交付路线原则 3，随看得见、能改的入口同批 | You `private-source-id`：“胶囊的稿子我觉得是OK的”；“这个可不合适丢到开源社区，只应该是家里的，开源社区的小伙伴的稿子应该有个地方他们能看见能改，猫猫能去形成”；“我们自己的胶囊也应该是能看见，反正开源社区的小伙伴能怎么看见，我们也应该能怎么看见” | 2026-10-25 |
| KD-9 | 原F312/F321现场保留设计讨论；第1步剩余先写清F332范围，再新建执行thread，按难度选小星星或Sol6.1，review可找Sol5.6 | You `private-source-id`；本包跨持久记录/原生递送/画像读面，判复杂交小星星，复用原1387、不扩新阶段 | 2026-10-29 |
| KD-10 | 守望猫角色选Sol6.1；当前指挥thread由Astra直接指挥。旧Luna/Sonnet离线结果保留，不能冒充Sol6.1的效果证据；选猫不自动启用试点 | 本指挥thread `[thread-id]` 的You `private-source-id`与`private-source-id`；10-30直接回读核对并补记 | 2026-10-29 |

## Design Gate

本轮是可审阅的设计提案，尚未声称架构或新 UI 实现通过 Design Gate。
原已批准在途范围继续；新 UI 在真实壳共看后实施，新后台成本/权限/迁移取舍按具体方案决定。

`in_context_observability`:
- `primary_surface`: 当前对话中的记忆状态与原记忆入口；有缺口时在相关对象处说明。
- `why_not_dashboard_only`: 猫和人需要在使用/更正记忆时知道来源、状态与未回报，后台数字不能代替。
- `deep_dive_surface`: 原文、批准记录、版本/失效与原 Task。
- `noise_dedup_policy`: 不每次调用弹窗，不重复推相同未变来源；具体策略按自然效用验证。

## Review Gate

本轮讨论由 Opus55、Argon、Astra 独立提出再交锋，旧项目另由非作者只读盘点。
实施按每个单元的行为、数据、安全、契约和不可逆风险选独立验证；bug 先 RED 后 GREEN。
已合入功能用 Alpha 验收，生产自然证据按原授权取得；不重放真实发包来造样本。

## Tips Contribution（F244）

随 C2 真实旅程交付更新“看这一轮用了什么记忆”和“更正后下一只猫读到什么”的现有提示，指向实际入口；不先发布不存在的能力。
