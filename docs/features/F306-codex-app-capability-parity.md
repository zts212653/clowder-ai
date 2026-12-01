---
feature_ids: [F306]
related_features: [F143, F146, F173, F183, F195, F197, F223, F246, F254, F281, F284, F286, F291, F296, F299, F307, F310]
topics: [codex, app-server, capability-parity, runtime, approvals, workspace, marketplace, semantic-events, bubble-pipeline]
doc_kind: spec
created: 2026-08-25
updated: 2026-11-28
description: "让 Clowder AI 持续消费 Codex App 的高价值原生能力，同时把状态、权限与用户入口收敛到家里已有的跨 provider 产品边界。"
description_source: human
description_author: codex-sol
description_updated_at: 2026-09-06T21:26:54-07:00
tips_exempt: "Renewed 2026-11-18: daily doc guard records PR #6856 (parent recovery date-bounded native ASL power evidence reader), PR #6857 (rolling 6-awake-hour slow-read CPU observer sampling and macOS wakeWhen taskpolicy yieldToApi), PR #6870 (intake clowder-ai#1922 timer hold deadline cutoff and original-card failure status), and PR #6921 (intake clowder-ai#1901 Codex semantic completion across stdout and process exit). Earlier renewals (2026-09-14 / 2026-11-15 / 2026-11-16 / 2026-11-17) remain in force; these internal runtime, recovery, and hold boundaries add no new user-invoked Hub action or configuration step."
cvo_signoff: "2026-08-25 — sourceMessageId private-source-id：把‘Clowder AI 的 Codex 体验持续对齐 Codex App’确立为正式产品承诺；立一个很薄的 Codex App Capability Parity Feature，并统一复用 Codex App 与 Clowder AI 已有概念。"
mcp_admission_status: accepted
mcp_admission_ref: "file:docs/features/F306-codex-app-capability-parity.md"
mcp_admission_claims:
  - ref: "file:docs/features/F306-codex-app-capability-parity.md"
    toolName: cat_cafe_get_recall_metrics
    resourceFamily: recall-metrics
    boundaryKind: resource-entry
    decision: accepted
  - ref: "file:docs/features/F306-codex-app-capability-parity.md"
    toolName: cat_cafe_realtime_companion_start
    resourceFamily: audio
    boundaryKind: resource-entry
    decision: accepted
  - ref: "file:docs/features/F306-codex-app-capability-parity.md"
    toolName: cat_cafe_realtime_companion_status
    resourceFamily: audio
    boundaryKind: progressive-disclosure
    decision: accepted
  - ref: "file:docs/features/F306-codex-app-capability-parity.md"
    toolName: cat_cafe_realtime_companion_stop
    resourceFamily: audio
    boundaryKind: side-effect-boundary
    decision: accepted
---

# F306: Codex App Capability Parity — 原生能力对齐，不复制第二套产品

> **Status**: in-progress | **Owner**: 小太阳·Maine Coon (@codex-sol, GPT-5.6 Sol) | **Priority**: P1

Architecture cell: `identity-session`, `bubble-pipeline`, `approval-index`, `hub-action-surface`, `plugin`, `mcp-surface-governance`

Map delta: `completed` — `identity-session` 已登记 invocation-bound runtime interaction，`bubble-pipeline` 已登记 provider adapter、semantic event、单一 projector 与 raw-payload fail-closed 边界；`approval-index` 已收正为“生产 command/file approval 由 upstream `auto_review` 决策，只有显式 `user` reviewer 的 canonical approval 才可投影”，其他 canonical owner 不变。

Why: F306 是跨 owner 的对齐承诺、能力分级和端到端验收 Feature；provider/session、审批、Workspace、能力市场与 MCP 的 canonical truth 继续由现有 Feature 和 ownership cells 持有，不建立 Codex 专属 control plane、第二套 store 或第三份 capability manifest。

## Why

Clowder AI 已经用 Codex app-server 跑通真实对话、continuity、freshness、取消与部分结构化事件，但operator在 Codex App 里能直接使用的 Goal、Review、审批路由、permission profile、结构化 plan/diff、能力发现等原生能力，进入家里后仍大量消失。结果不是“猫不会做”，而是operator失去了确定、可见、可恢复的控制：例如 app-server 向 Host 请求确认时，家里没有交互面，只能自动拒绝，再用 developer instructions 解释为什么上游的 `user rejected MCP tool call` 并不代表人真的拒绝。

本 Feature 的价值目标是：**Clowder AI 中的 Codex 体验持续跟上 Codex App 的高价值原生能力；对齐发生在用户旅程和语义上，不靠逐个 endpoint 追数，也不在家里复制一套 Codex-only 产品架构。** headless 是承载模式，不是能力降级理由；能力是否可用由实测协议、权限和产品入口共同决定。

operator experience：

> “咱不要制造出太多分叉的概念，能对齐到 Codex App 和猫咖的就复用对齐。”
>
> “希望能够把能力尽量对齐 Codex App。”
>
> “把‘Clowder AI 的 Codex 体验持续对齐 Codex App’确立为正式产品承诺，而不是以后零散补 endpoint。”
>
> “把其他的 Provider 的一些概念一起统一收掉，家里的抽象做好。”
>
> “现在老是泄露的一些蓝色气泡，原始 JSON 糊到用户脸上……”

## Current State / 现状基线

11 月 28 日（PST），native guard 减法第 1 步 [#7498](https://github.com/zts212653/clowder-ai/pull/7498) 已合入 `22387f7bcd`：不再把「没解析完」当成拒绝。SSH 远端参数和 stdin 当数据；自停只拦认出的本机目标，读不出匹配的按名字批量杀进程仍拒；写入一个还有别的硬链接的文件单列为 `shared_inode_write`，只在链接数对得上这次写入时才拒。codex61-sol 七轮审查，最后批准精确 HEAD `d5dffcf6fd`；拦截台账 993 条纯判定重放，main 拒 285、新代码拒 61，新增拒绝 0。正式实例此刻跑在回退目录的 `04099914`，冻结的切回 SHA 也不含这次提交，所以 `live=dormant`：猫撞到的仍是旧护栏。部署等待挂在原 Task `private-source-id` 上，但登在回退实例的 subject 上，切回后要在正常目录重登（已交前滚清单）。第 2 步（短危险动作表，替代按全文找路径的 runtime 归属）未开工；6399 口令是 You 的决定。

11 月 19 日，两份护栏误拦修复已在正式实例 boot96（`38f35b7fde`）加载并验证。当前护栏和实际选中的受管 `gh` 在隔离本地仓库一次跑通写正文、Git 推送、`gh pr create --body-file` 和管道取输出。正文由本地测试接收端收到，带合成凭据的正文在发出前被拦住。 [#7270](https://github.com/zts212653/clowder-ai/pull/7270) · [#7274](https://github.com/zts212653/clowder-ai/pull/7274)

当前非 D 护栏续修：#7117 已在 boot92 实际加载，原 Task3168 g14 匹配；100输入、6个审合模块与实际 wrapper 新语法/最终委派链已核。原三条完整输入及查询/保护反例在6入口156次纯判定均符合预期；11-17新增审计/探网/Python查库报告已取得本人原字段并完成boot94纯判定取证，输出角色与表达式缺口仍原Task归口，不以旧gh绿灯抵销。历史拒绝与自然使用未全证边界保留，详见下文证据。

### 具名 Alpha 历史前驱有限结算（2026-11-20）

[#7297](https://github.com/zts212653/clowder-ai/pull/7297) 已合入 `c9a066ed33d19fa233c578bb9bec0a45b3ad5338`，Argon 对最终 HEAD `8b1197ae4b6ce2f32eb2a2710672d18c6db26f88` 独审通过。主仓新进程调用的 canonical preview CLI 已包含两个具名消费者共用的历史前驱证明：严格旧代、当前 PID/PGID/launchd、同 nonce command sidecar 与历史物理/逻辑资源观察；有限结果仍为 `registration_retired`、`cleanupStatus: unknown`、`persistenceStatus: not_reverified`，`status` 与重复 `stop` 保持 exit 3。foreign 登记只读，不追认完整 cleanup、历史 child 退出或 SAVE。

### SSH 未证明关卡关闭续办（2026-11-20）

人类在源线程的直接批注要求关闭 `ssh_local_execution_unproven` 误拦关卡：`[thread-id]#private-source-id`（comment block 0；content revision `f373be2e9276a593f2e36fe9348805b2b0c8ce62e63821b08c330528705501ef`）。前一条 `002432` 是 Neon 的拒绝回执，并非人类授权。普通 SSH 别名、跳板与连接复用，以及本机 `ssh -V` 已有实际误拦来源。原 F306 维护者 codex61-sol 已核原话并完成隔离调查；现由独立快修线程 `[thread-id]` 的 codex62-sol 实现并核实际 hook 加载（派发 `private-source-id`）。codex61-sol 的 SSH 分支已停止发布，原调查与失败证据已交接并在后续官方释放前保全（`private-source-id`）；昇腾项目实际 SSH 验收仍在源线程。

独立快修 [#7301](https://github.com/zts212653/clowder-ai/pull/7301) 已由 codex62-sol 实现并经 Argon 非作者审合：`main=landed:b767060c9dfc697eb44f0ee672491f7c10c3b6b2`。SSH 版本查询、HostName/ProxyJump 与受约束的连接复用已具备源代码修复，明确本机执行与受保护写目标继续拒绝；不是把整个 unknown 分支删除。原最小删除草稿只作调查证据，未发布；两份未提交原件已保全到私有证据 `f306-ssh-disable-20261120/superseded-wip-7301`，原调查工位已由 canonical finish/check 实际移除。

注册时正式实例仍为 boot96，`live=dormant`，尚不能声称 SSH 已恢复。原 Task3168 已持久登记 runtime **g15**：`revision_included(b767060c9dfc697eb44f0ee672491f7c10c3b6b2)`、API ready、`autoRenew=false`；subject `deployment:cab1d8ddda311a5a532529144dab40db3720161ccadd198be94f747871e9d6b3:runtime`，baseline boot96 / `589af47f-67c3-4063-9866-d0ce0d52171b`。注册前只有已匹配的 g14，未替换 #7297 的等待，也未改原 executionRef/blocked 或 Task33 的等待。匹配后原 owner 只将新 boot/版本证据交给独立线程 `[thread-id]` 的 codex62-sol，由其验证实际 hook/cohort 并最终回 Neon；不自动重启、不执行 SSH 载荷。D/6263/OpenCode 继续暂停。

### 非 D native guard 误拦修复（2026-11-09）

PR [#6899](https://github.com/zts212653/clowder-ai/pull/6899)（`0f473c7f36`）已合入：普通 `cp` 从 runtime 向外导出、Git fetch 的引用方向、环境变量与程序路径、受管 `gh`、SQLite/HTTP/日志输出及 help/status 的目标归属得到修正；拒绝账本补充脱敏 cwd、触发子句与截断标记。保护目标、敏感程序环境、未知执行和 owner 依赖的停机边界继续拒绝。

### 非 D 自然查询续修（2026-11-11）

### 非 D AGY profile 消费者续修（2026-11-12）

### 非 D gh 自然查询续修（2026-11-15）

### 新自然输入的范围与拒绝分支取证（2026-11-17）

### Codex root/subexecution isolation（2026-09-14）

operator source `[thread-id]#private-source-id` 要求家里区分 Codex root agent 与 subagent；用户可见反例为 `[thread-id]#private-source-id`。原始 provider archive 证明 child `turn/completed` 曾提前关闭 root `TurnExecution`，使后续 root callback 返回 `401 reason=completed`；child commentary/final 被拼进 root 正文，而约 97 秒后到达的真实 root final 没有持久化。

F306 的契约是：只有 raw `threadId + turn.id` 与 active root binding 完全相等的 terminal 才能关闭 root stream、callback、freshness lifecycle 与 transport；linked child lifecycle 投影为 provider-neutral `ProviderSubexecutionSemanticEvent`，foreign/unlinked/malformed identity 忽略。child 内容不得再进入 root text；root message metadata 只保留至多 256 个 exact-identity、ID 去重的 semantic events，供刷新后恢复。角色不从 prose、task name、path 或 nickname 推断。

Architecture cell: `identity-session`, `bubble-pipeline`; Map delta: none — 扩展现有 Codex adapter、共享 semantic registry 与 Message metadata，不新增执行 store、router 或视觉策略。F307 继续拥有 Workbench / Agent Run 的 child presentation 与真实壳验收。

Canonical source: `CodexSubexecutionTracker.ts`, `CodexSubexecutionIdentity.ts`, `provider-semantic-event.ts#ProviderSubexecutionSemanticEvent`。
Claim guard: `codex-app-server-interaction.test.js` 的 root→child→root callback/final sequence、foreign terminal、bounded hydration、opaque-ID collision；`codex-app-server-transport.test.js` 的 accepted turn identity；`f306-semantic-message-roundtrip.test.js` 的 Redis recovery/fail-closed。

### Blocking MCP question retirement（2026-09-14）

2026-12-01 续记：F339 首包 [PR #7642](https://github.com/zts212653/clowder-ai/pull/7642) 撤除该旧名字、410 回调及独占的 shared notice；当前缺失/拒绝验证见 `request-user-input-sunset.test.js` 与 `callback-runtime-interaction-routes.test.ts`。下文保留 2026-09-14 的历史实现记录。

operator source `[thread-id]#private-source-id` 选择停用或调用即说明的方向，避免未接入审批的入口反复挂住猫并留下失效卡。T0 `cli-raw-internal-archive/2026-09-13/cae77c5e-695b-428f-81b1-14a1a6a4b473.ndjson` 中，`cat_cafe_request_user_input` 于 `1789358573251` 请求三项产品选择，于 `1789358873032` 收到 provider `tools/call after 300s` timeout；socket timeout 为零并不能消除外层 MCP deadline。

本次采用无副作用兼容回复：`cat_cafe_request_user_input` 保留旧名称和输入形状供缓存客户端取得明确指引，但不再发布问题、请求 callback、建立 waiter 或返回用户答案。工具说明明确标记 retired，不能作为新问题或审批入口；已认证的旧 `/api/callbacks/request-user-input` 请求一律立即返回 HTTP 410 和同一 shared notice，未认证请求仍被拒绝。原 MCP transport、Task 绑定和交互创建链路删除。

回复只说明“普通已授权工作不需要在此审批，继续完成”；真正缺少的新授权或产品价值决定仍走已有 feature-owned 决策面或当前对话。`approvalGranted=false`、`questionCreated=false`，不可将退役/超时解读为同意。历史交互记录保留；provider-native question、ordinary form/OAuth、Pencil 与 native Computer Use correlation 仍走各自现有边界。下文 AC-D3 对 Default MCP 提问的历史验收不再授权这个退役入口。

Architecture cell: `identity-session`, `mcp-surface-governance`; Map delta: none — 删除一条阻塞 producer，既有交互 store 和 provider-native consumer 的 owner 不变。

Canonical source: `packages/shared/src/runtime-question-retirement.ts#RUNTIME_QUESTION_RETIREMENT`。
Consumer evidence: `rg -n 'RUNTIME_QUESTION_RETIREMENT|callbackRuntimeInteractionRoutes|handleRequestUserInput' packages/{api,mcp-server,shared}/src`；MCP handler 与已认证的旧 callback 共用只读 notice，composition 不再给旧 callback 注入 service/Task store。
Claim guard: `request-user-input-tool.test.js` 的 SDK dispatch/no-network 与 `callback-runtime-interaction-routes.test.ts` 的 authenticated-410/zero-interaction/401；任何重新发布卡片、发起 HTTP 等待或返回审批都会变红。兼容性回归继续由 `test:runtime-interaction` 与 app-server consent suites 覆盖。

### Guardian-denied Computer Use owner retry boundary（2026-09-20）

operator source `[thread-id]#private-source-id` 要求复核：一项已经说明“官方隔离 companion 安装并打开、麦克风与屏幕关闭”的动作，为什么在 continuation 后仍被 upstream Guardian 拒绝并再次打断。T0 provider archive `cli-raw-internal-archive/2026-09-20/41fdafe0-b4e7-437f-81b1-14a1a6a4b473.ndjson:1378-1382` 证明该次 `cua_repl/js` item 及其 auto-review denial 确实存在；installed Codex 0.155.0 也接受 `thread/approveGuardianDeniedAction` 的一次性 retry request。

但当前 provider envelope 只提供 raw `code`、provider/model 生成的 `toolTitle`、review rationale 与一般 connector identity；它没有可信、结构化、source-bound 的软件、目的地、麦克风、屏幕或 production scope。Clowder AI 因而无法证明某个 denied action 就是 operator 已授权的那一次隔离安装/打开，也无法在不信任标题或 raw script 的前提下区分 screen、microphone、production、不同软件或不同 destination。协议“接受 retry RPC”只证明 wire 可调用，不证明该 action 可安全获批，更不是一次真实 CUA acceptance。

结论是 `unsupported_by_policy`：保留 upstream denial 与 provider 原生问题，不创建 Clowder AI owner-allow 卡、不建立平行 grant、不从历史对话或标题猜授权，也不调用 retry RPC。PR #4649 曾尝试 generic recovery；Terra 对 exact HEAD `ce3c2788a4b51cfa75c578b4808302845ca574b9` 的 R1 找到两项 P1：敏感 action 未 fail-closed，以及 authority 撤销后 published card / fallback pairing 可分裂。该运行时代码已在合入前完整 revert；第二项因此结构性不可达，不以补齐一套本就缺少可信 scope 的授权面作为修法。

Architecture cell: `identity-session`, `hub-action-surface`; Map delta: none — 不新增 runtime consumer、interaction、grant、pairing 或 retry authority；现有 upstream Guardian review 与 provider interaction ownership 不变。

Why: 当前 wire 无法证明窄 owner authorization 的 action identity。若未来 provider 提供可信 structured safe-action descriptor，须另走 fresh source、敏感 scope negatives、revocable exact lease 与真实 CUA acceptance；不能复用本次失败实现或把 provider-authored text 升格为授权。

### 可复现协议基线

- 2026-08-25 在 `codex-cli 0.149.1` 上实跑 `codex app-server generate-json-schema -o <dir>`：stable 为 **95 client requests / 75 server notifications / 10 server requests**。
- 同版本加 `--experimental`：**150 / 75 / 11**。experimental 数量不是产品承诺，只有具名用户旅程、成熟度证据和显式 opt-in 才能进入实现范围。

### 家里已经接上的真实能力

- 当前发出的 app-server requests 只有 7 种：`initialize`、`thread/start`、`thread/resume`、`thread/read`、`turn/start`、`turn/steer`、`turn/interrupt`。
- `thread/start|resume` 已传 `model`、`cwd`、`sandbox`、`approvalPolicy`、`developerInstructions`、`config`、`serviceTier`；reasoning effort 通过 app-server 进程 config 生效。`approvalPolicy` 不是未接能力。
- app-server thread id 是 provider session binding；Clowder AI `ThreadStore`、message/custody/continuity truth 没有被替换。F296 已消费 provider-native compaction observation，F254 已消费安全边界/freshness。
- `CodexAppServerEventMapper` 已识别 item/turn 生命周期、`turn/plan/updated`、错误与 token usage；但跨 provider 的 `AgentMessageType` 仍主要收敛为 `system_info`，plan/diff/review/guardian 等高价值结构没有完整产品语义。
- `CODEX_THREAD_ITEM_CLASSIFICATIONS` 只保存 Clowder AI 真实 consumer 需要的语义分类，不再冒充上游 `ThreadItem` 全量镜像。未知 item 进入有界 runtime telemetry，未知 notification 只记录最长 64 字符的方法名、每次 invocation 最多 8 个，然后 graceful skip；普通 build 不读取或执行开发者 PATH 中的 Codex。

### Phase A checkpoint（2026-08-25，2026-08-28 收正闭合）

- PR [#3984](https://github.com/zts212653/clowder-ai/pull/3984) 已以 `b791268d3cafd0a9dcaac6bea36eb69b8b8db7ca` 合入 main；非作者 Opus 5 对 exact HEAD `5eccf28dab9463b4f89d5b18a1a50fb523f47add` 完成三向 mutation review 并放行。
- Command Thread 在 landed main 上重新安装 lockfile 依赖后复跑 API build：installed `codex-cli 0.149.1` 为 stable `95/75/10`、experimental `150/75/11`、delta `55/0/1`、ThreadItem `18`；目标测试 **53/53 PASS**。
- #3984 当时落下了完整 stable-method census/matrix、typed rejection 与 single-writer guard；#1409 随后证明把 installed Codex exact-set 塞进普通 build 是错误契约。家内 [#4035](https://github.com/zts212653/clowder-ai/pull/4035) 与公共 [clowder-ai#1412](https://github.com/zts212653/clowder-ai/pull/1412) 已删除 build coupling/full fixture，把协议检查收回显式 audit，并以缺席/旧版/新版六格构建独立性和 unknown-runtime resilience 重新关闭 AC-A2。
- `approvalsReviewer` 保持 `thread/start|resume` 单 writer。Phase B 首版把 live runtime-interaction surface 误等同为 human permission reviewer，生产写入 `user`；operator 在 source `private-source-id` 明确否决 routine script/command/file approvals 进入人面后，writer 已收正为 upstream `auto_review`。`outputSchema` 保持 `turn/start` typed seam，但没有具名 consumer，明确登记为 `deferred`，不为了勾框制造产品 writer；`personality` 继续 `unsupported_by_policy`。
- **Phase A checkpoint 已闭合**：AC-A1–A5 均有 landed evidence。协议全量数字是可复现调查快照，不是普通 build 或 rollout authority；consumer-owned parity register 见下表。
- `main=landed`；runtime 未因 #4035/#1412 重启，activation 保持 dormant。

> 2026-08-28 correction：上述 build-time exact-set census 是当时的 landed truth，不再是目标契约。clowder-ai #1409 已接受以 runtime resilience + explicit audit 取代 ambient-Codex build coupling；AC-A2、KD-5 与当前测试口径以下文为准。

### #1409 architecture preservation evidence

Architecture cell: `identity-session`, `bubble-pipeline`

Map delta: `none` — 本轮只收正既有 Codex provider adapter 的 build/runtime 边界，不新增 Store、Router、capability owner 或用户可见投影。

Why: unknown protocol data 继续由现有 adapter 与 F254 freshness observation seam 消费；安全请求继续复用同一个 `respondToCodexAppServerRequest` fail-closed policy。显式 audit 只生成即时调查输出，不成为 runtime authority。

Canonical source: `packages/api/src/domains/cats/services/agents/providers/CodexAppServerEventMapper.ts#boundedUnsupportedCodexAppServerNotificationMethod`, `packages/api/src/domains/cats/services/agents/providers/CodexAppServerEventMapper.ts#respondToCodexAppServerRequest`, `packages/api/src/domains/cats/services/agents/providers/codex-app-server-boundary.ts#classifyCodexProtocolItem`

Consumer evidence: `rg -n "boundedUnsupportedCodexAppServerNotificationMethod|onUnsupportedNotification|respondToCodexAppServerRequest|classifyCodexProtocolItem" packages/api/src packages/api/test` resolves the mapper through `CodexAppServerClient`, `CodexRuntimeInteractionRun`, `CodexAppServerSessionControl`, production `CodexAgentService`, and their contract tests.

Claim guard: ordinary build independence → `codex-app-server-protocol-resilience.test.mjs` + `verify:codex-build-independence`; unknown notification/item graceful observability and unknown request fail-closed → `codex-app-server-interaction.test.js` + `f254-provider-native-freshness.test.js`; each turns red on Codex execution, unbounded payload/cardinality, thrown unknown data, or permissive request handling.

### Phase B implementation checkpoint（2026-08-27，pre-merge）

- provider-neutral contract、Redis CAS/no-replay、session auth、canonical card、F246 adapter、Web pending/terminal/narrow 状态均已在独立 worktree 实现；F296 #4021 landed 后，Codex app-server production seam 已接入 exact audit owner、同一 port 与 run-local abort，不再阻塞 stdout read loop。
- Redis lifecycle 以 hash 字段保存状态，把 provider request 与 redacted terminal 当不透明 JSON；Lua 不再 decode/re-encode payload。读写路由均要求严格 owner identity，提交会栅栏并发 hydrate、409 后重新读取 canonical truth，URL elicitation 在契约与 renderer 两层只允许 `http|https`。
- app-server 只把与当前 provider thread、以及上游提供时的 turn 精确匹配的请求发布到交互 port；缺少必填坐标、foreign/stale turn 均 fail-closed。MCP elicitation 的上游 `turnId:null` 是独立 request identity 的诚实形状，会原样保留并以 exact thread 绑定。既有 `mcp_tool_call_approval_*` request-user-input 兼容请求继续走上游约定的 synthetic decline，不会被普通 question surface 接管。settle 前还会重新确认 exact canonical message/block 仍存活；删除后的旧引用只能终态化为 `confirmation_unavailable`。
- Installed Codex 0.149.1 把 request-user-input 的 `isBlocking` 声明为必填，但 schema 没有描述其更深语义。Phase B 保守地只承接 `isBlocking:true` 的 mid-run 主旅程；缺失或 `false` 在发布卡片前以 `-32602` fail-closed，不能静默伪装成阻塞请求。上游合法的 `options:[]` 会规范化成无预设选项的自由输入问题。
- MCP form 当前只承接 provider-neutral surface 可精确表达的 primitive/single-select schema；`format` 与 legacy `enumNames` 是 advisory metadata，接纳但不进入 canonical response schema。multi-select array 与 titled `oneOf` 会以 `-32602` fail-closed，不生成一张语义失真的卡片；merged Alpha 必须覆盖这条 real-provider error path。
- 运行时 waiter 的 deployment contract 是**每个 Redis namespace 只有一个 active API lifecycle writer**；它不会跨进程恢复或分发。违反该部署不变量时响应 fail-closed 为 `transport_lost`，直到未来有独立 Design Gate 引入分布式 owner lease/waiter routing，不能把多实例当作透明扩容。
- `user` / `auto_review` / `guardian_subagent` 保持上游原生 literal；`thread/approveGuardianDeniedAction` 固定为 upstream client request 并继续 delegated 到 F246，不伪装成人类 server request，也不冒充 merge-gate reviewer。
- F306 的 TS/MJS lifecycle、auth、composition、publisher、adapter 与 protocol resilience suites 已显式注册进 canonical `@cat-cafe/api test`；不再以手工运行、文件名或源码正则冒充 CI 覆盖。普通 API/root build 不运行 protocol audit；`pnpm --filter @cat-cafe/api audit:codex-protocol` 是显式、非阻塞 build 的 live snapshot 命令。
- `main=#4030 at 88b60136b`；2026-08-28 merged Alpha 已先在 `origin/main=d49e13ff0` 重放 question、历史 `user` reviewer approval、MCP elicitation、restart/no-replay 与 resumed execute。permission-funnel correction #4047 随后以 `d62021492` 落地，current-main Alpha `bdfcb48d8` 又完成 ordinary execute、resumed cross-directory read 与 genuine question→answer→same-turn resume；前两轮均未产生 RuntimeInteractionStore/原 thread/Approval Hub script approval。operator source `private-source-id` 同时纠正：Danger 模式允许猫在既有任务授权内跨目录工作，路径不等于权限；不可逆/圣域风险应由 effect/target 级结构性 guard 与 recoverability 守住，不能再造 workspace path jail。AC-B4/B5 据此仅关闭 Phase B interaction/no-human-prompt contract；Codex app-server native shell 当前没有 Clowder AI effect/target 级结构性拦截，安全边界不得从 Phase B fixture 外推，AC-C7 保持开放。旧 390px script-card 条件保持 superseded，不能冒充通过。main/Alpha 已验收；production runtime 仍为 `live=pending restart`，当前 deployment revision `69cdd42b7` 早于 #4047 merge `d62021492`。Phase A 的 ambient-Codex build residual 由 clowder-ai #1409 收正，不再追求 installed exact-set CI gate。
- Merged Alpha 首次真机探针确认 installed Codex 0.149.1 只在 Plan collaboration mode 暴露 `request_user_input`；Default mode 会诚实报告能力不可用。只有用户显式选择的 `#ideate` 才对 Codex app-server turn 投影 Plan preset；“≥2 猫且无显式 tag”产生的自动 `ideate` 只是并行独立思考的路由策略，不能静默升级成 provider 行为模式。installed-provider 连续 turn 探针确认该 preset 会写入 thread settings，且 Plan 下仍可执行命令：全新非显式 route 不发 override，任何 resumed 非显式 route 必须显式投影 Default，避免上一轮 Plan 泄漏；Clowder AI 只透传 `{ intent, explicit }`，不另存 Codex-only mode。该窄 seam 必须单独合入后重跑完整 merged Alpha，不能用直连 app-server 探针关闭 AC-B4/B5。

### 跨 provider semantic event 基线（2026-08-26）

- Codex、Claude、Gemini 与 ACP 各自有 provider-specific raw parser，这是协议边界，不等于前端各自拥有一套 renderer。它们已经汇入共享 `AgentMessage` / `AgentService` port，再由共享 Web socket、`useAgentMessages`、BubbleEvent/reducer 与 `ChatMessage` 渲染；仓内没有独立 TUI renderer。
- 当前归一化仍偏粗：多个 provider 的 structured activity 被塞进 `system_info` JSON，由 `useAgentMessages` 中 active/background 等镜像分支再次判断。历史上 `thinking`、`context_presentation_receipt`、`context_continuity`、Kimi `provider_capability` 等内部 payload 都曾因此成为蓝色 raw-JSON 气泡。
- PR [#3809](https://github.com/zts212653/clowder-ai/pull/3809) 已落地 structured protocol fail-closed 与 foreground/background 对称 guard；这守住“不把未知内部 JSON 当消息”的底线，但尚未把高价值语义事件与所有消费路径收成单一 registry/projector。

### Phase C implementation / acceptance checkpoint（2026-09-02，Closure 已闭合）

Phase C 不再是“尚未实现”。其终态 truth 必须分三层读取，禁止用代码存在替代 Alpha，也禁止用 Alpha 替代 production activation：

| 层 | 当前 truth | 证据 / 下一门 |
|---|---|---|
| **implemented** | #4083 以 `c418a1baefa9d859d92136eacdf007bf88c51535` 落地主体；#4174 以 `a8d4323b5b26bef4cad5e274589794fb4272d669` 收正 semantic surface ownership；Closure PR [#4213](https://github.com/zts212653/clowder-ai/pull/4213) 以 `b05c0f99a4a08577399ff91b8b1f4fdc69f45033` 合入。2026-09-06 的 scheduled-eval 复发证明 #4213 仍把已解析的 GitHub remote operation 和 isolated-worktree destination 错投到 passive local cwd；AC-C7 按 operator source `private-source-id` 重开后，PR [#4401](https://github.com/zts212653/clowder-ai/pull/4401) 已以 `5e05604b55189922e5b6a18ef5692dfb37f6deda` 合入 effect/target 坐标修复。 | #4401 final HEAD `e131bce9521b5e11fad2d73196134a5e9136e979` 由非作者 Opus 5 exact-HEAD APPROVED；canonical `pnpm gate -- --risk security` 选择 targeted/high-assurance 路由，定向 guard suites 16/16。 |
| **Alpha-accepted** | **本轮 AC-C7 follow-up accepted**。merged-main Alpha `ab6f4ae15d6f52688e34cb9a776156a93bcda200` 包含 #4401 merge，shared/API/MCP build stamps 与该 HEAD 一致；新 API 进程 PID `24163` 的 3012 health 与 3011 Web 均为 200，Redis 6398 PONG。fresh classifier invocation 证明 canonical `gh pr view/merge` 与 exact-SHA `/tmp` worktree 正确归址，同时非 squash、复合 remote mutation、runtime delete、Redis 6399 mutation 与 runtime-relative patch 继续 fail-closed；两套 guard tests 16/16。 | 验收后 3011/3012/4111 均已停止；production runtime `3003/3004` 与 Redis `6399` 未被启停或作为验收面。 |
| **production-active** | **dormant / pending authorized restart or rollout**；Closure 与 Alpha 验收均未触碰 production runtime `3003/3004` 或 Redis `6399`。 | 只有 deployment revision 精确包含 Closure merge 且 production restart/health 另有授权证据时才可改为 active；Phase C checkpoint 不以 activation 为阻塞，也不得从 Alpha 反推 production truth。 |

AC-C1～C7 现均为“implemented + merged-main Alpha-accepted”。AC-C7 的 2026-09-06 recurrence 已由 #4401 与后继 Alpha `ab6f4ae15d` 再次关闭；Phase D 已有证据不因本 follow-up 回滚，production activation 仍保持独立且 dormant。

### 关键缺口

- `turn/start` schema 已提供 `model`、`effort`、`personality`、`approvalsReviewer`、`sandboxPolicy`、`serviceTier`、`outputSchema` 等 override。Phase A 已建立窄 typed seam；Phase B permission-funnel correction 让所有 production app-server thread 写入 `approvalsReviewer=auto_review`。`outputSchema` 仍无具名 production consumer，`personality` 明确不传。
- `auto_review` 已成为 routine command/file permission 的 production reviewer；既有任务授权内的普通与跨目录工作都不得因路径边界降级成人工 raw-script 审批。legacy `guardian_subagent`、`permissionProfile/list`、guardian notifications 与 `thread/approveGuardianDeniedAction` 仍没有完整用户路由和状态投影，归 Phase C 的 Review/guardian 旅程。auto-review denial 不在 Phase B 自动升级成 operator 脚本审批。
- #4083 已把 repository-owned provider-neutral effect/target classifier 注入 managed Codex app-server / exec 的同步 `PreToolUse` 边界，并让 Claude sanctuary hook 复用重叠分类；#4213 收掉了一批合法 scheduled-eval read / exact remote-tracking refresh 假阳性，但 2026-09-06 的 source-bound trace `private-source-id` 又证明 `gh pr view/list/merge` 与 bounded isolated-worktree 仍被 passive local cwd 污染。#4401 已用 typed `remote_mutation + remote_repository` 和 explicit temporary destination 收正坐标，并在 merged-main Alpha `ab6f4ae15d` 复验。窄 parser 只决定何时能把 effect/target 归属到远端仓库或显式临时目录，**不是** GitHub/worktree/HTTP/SQLite 的全局授权清单。未匹配形态继续走既有 ordinary/protected target policy：普通 target 交给 sandbox、permission、task custody 与 merge-gate，危险 Node、HTTP mutation、SQLite write、opaque remote mutation、未授权 ref rewrite 在 runtime/Redis 等受保护 target 上仍由 negative fixtures 证明 fail-closed；Alpha acceptance 不代表 production activation。
- 2026-09-24 的 per-call workdir recurrence 进一步证明同一原则：Codex `exec_command.workdir` 影响真实执行，但当前 `PreToolUse` 只暴露 turn cwd 与 command。#4739（merge `f56b6d4d4a47d3024a415b57758644982d703547`）仅为 managed `preview:process` 增加 outer package 与 inner target 的物理同一性坐标；runtime `b1903716a9f7bef320afd7dcf2098c7f6f42ebc3` 上的 F311 consumer 已用真实 bounded status、canonical custom-child start 与 HTTP 200 证明该路径恢复（source `[thread-id]#private-source-id`）。operator source `[thread-id]#private-source-id` 同时重申：普通 Codex CLI / yolo 已授权工作不能因跨目录或未命中某个命令形状被改造成新的审批边界；parser 只负责解析真实 effect/target，ordinary target 仍交给既有 sandbox、permission 与 task custody，危险效果按物理 target fail-closed。该一次真实成功只关闭这条 preview 坐标缺口，**不代表 native guard 全族假阳性已经清零**；后续同类 recurrence 仍须回到 AC-C7，以 source/coordinate→mutation target 根因修复，不能扩大正向命令许可清单或增加 raw-script 人审。
- main/Alpha 的 permission-funnel contract 已验收；Phase B 最后一次 production 核验时 runtime `69cdd42b7` 仍早于 #4047 merge `d62021492`，当时状态为 `live=pending restart`。Closure 不读取或重启 production，因此不能把该历史 revision 当作 2026-09-01 的 current deployment，也不能用 stale live 行为反推 merged code 回归。
- command/file approval、request-user-input 与 MCP elicitation 已进入 provider-neutral interaction port；没有 live port、foreign/stale request、未知 server request 与不支持 schema 继续 fail-closed。MCP approval compatibility request 仍保留上游 synthetic decline 语义。
- `codex-app-approval-routing.ts` 只在 genuine question/elicitation capability 实测 `unavailable` 时注入 `confirmation_unavailable` 说明；live interaction surface 不再用文字层覆盖 runtime truth。B4 已按 operator 决策改为“routine permission machine-review 无人类脚本卡 + genuine interaction lifecycle”验收，旧窄屏脚本卡确认已 supersede。
- Goal、Review、thread fork/list/compact、model/provider capabilities、account/rate limits、skills/apps/plugins/marketplace/MCP 等均由 stable schema 暴露，但“上游存在”不自动等于“家里应该全接”。

## Product Contract / 统一边界

### 一个薄 Feature，多个既有 owner

| 能力问题 | canonical owner / 复用落点 | F306 的职责 |
|---|---|---|
| provider transport、thread/session binding、跨 provider service port | F143 + `identity-session` | 维护 parity contract；不新建 Codex control plane |
| provider raw event → semantic activity → bubble projection | F143 AgentService + F183 `bubble-pipeline` | 交付 Codex source adapter 与跨 provider acceptance；不把 app-server notification 或 Codex wire type 立成全局 UI contract |
| 运行时 approval-shaped request | upstream `auto_review` + F246 `approval-index` + provider-neutral AgentService 交互扩展 | routine permission 留在 machine review；只为显式 human-boundary canonical approval 保留投影兼容，不新建第二个 Approval store |
| 非审批型 ask-human / elicitation | provider-neutral AgentService/RunHandle 能力 + 当前 thread 的 in-context surface | 补真实通道并以 `canAskHumanSync` 实测投影；不命名 Codex-only Broker |
| Goal / Review / plan / diff / warning / guardian 状态呈现 | F223/F284 `hub-action-surface` | 定义 source adapter 与用户旅程；Workspace shell 不归 F306 |
| skills/apps/plugins/marketplace/MCP | F146 能力市场 + `plugin` + F286 `mcp-surface-governance` | 把 Codex 作为一个 provider source 接入；不造第二个市场 |
| permission profile / model / effort / service tier / account status | 既有 Cat Settings、capability descriptor、F291 speed/session owner | 对齐上游字段与可用性；不复制一份 Settings truth |
| freshness / continuity / trajectory | F254 / F296 / F299 | 只做 regression 与联调，不接管 owner |
| 陪看视频 / 伴随会议的实时输入与回复 | F195 capture/session/transcript + F306 Codex native thread transport + 既有 MessageStore | 只接具名 experimental consumer；不造第二套音频、transcript 或 conversation truth |

### Parity disposition 不是第三份 manifest

F306 维护一份**可生成、可审计的交付矩阵**，每项只能处于以下一种 disposition：

- `native`：语义与上游一致，Clowder AI 直接消费；
- `adapted`：上游能力映射到家里已有跨 provider contract/surface；
- `delegated`：由 F146/F246/F284 等 canonical owner 交付，F306 做端到端 acceptance；
- `deferred`：有价值但尚无具名旅程或成熟度不足；
- `unsupported_by_policy`：与家里权限、安全、SSOT 或产品边界冲突；
- `experimental_opt_in`：只在显式实验环境开放，不进入默认 parity 承诺。

这份矩阵只引用 app-server schema/negotiation 与 Clowder AI canonical capability truth，不参与 runtime 配置，不成为第三个 capability registry。

#### Consumer-owned parity register

| Capability / claim | Disposition | Canonical owner | Maturity | Validation ref |
|---|---|---|---|---|
| Thread/turn core 与既有 model/effort/sandbox/approvalPolicy/serviceTier | `adapted` | F143 `identity-session` + AgentService | landed | `packages/api/test/codex-app-server-transport.test.js` |
| `outputSchema` current-turn constraint | `deferred` | 未来具名 structured-output consumer；typed seam 仍由 F306 守边界 | no named production consumer | `packages/api/src/domains/cats/services/agents/providers/CodexAppServerClient.ts#CodexAppServerRunInput`；`packages/api/test/codex-app-server-transport.test.js` |
| upstream `personality` | `unsupported_by_policy` | Clowder AI L0 identity/persona | blocked by identity policy | `codex-app-server-transport.test.js` negative fixture |
| 协议 audit、unknown item/notification 与安全 request | `adapted` | F306 explicit audit + F254 observation seam | landed | `audit:codex-protocol`；`verify:codex-build-independence`；`codex-app-server-protocol-resilience.test.mjs` |
| Provider-native Computer Use typed consent | `adapted` | F306 run-local provider correlation；Pencil 继续消费既有 capability lifecycle | implemented on main #4530 (`602d4275ac`)；production activation separately gated | `CodexMcpCapabilityCorrelation.ts`；`f306-provider-native-capability-consent.test.js` |
| Guardian-denied Computer Use owner retry | `unsupported_by_policy` | upstream Guardian review；F306 只记录缺少可信 action scope 的边界 | installed 0.155.0 有 one-retry RPC，但当前 event 无 structured software/destination/mic/screen/production identity；generic recovery rejected and reverted before merge | operator source `private-source-id`；PR #4649 R1 `ce3c2788a4` |
| Skills/apps/plugins/marketplace/MCP source | `delegated` | F146/F202/F286 | admitted Phase D journey，not implemented | AC-D1–D3 |
| `thread/realtime/*`：陪看视频吐槽 + F195 伴随会议 | `experimental_opt_in` | F195 拥有 capture/session/transcript；F306 只拥有 Codex realtime transport、exact thread identity 与 reply handoff | implementation candidate；只允许 Alpha，merged-main real-provider journey 尚待验收 | `f306-codex-realtime-companion-control.test.js`；`f306-native-realtime-companion-route.test.js`；`f306-realtime-companion-audio-source.test.js` |
| Raw host filesystem/process/project/remote-control 与任意 realtime consumer | `unsupported_by_policy` | no owner without separate security journey | not admitted | Product Contract “明确不造什么” |

### 明确不造什么

- 不以“95 个 request 接了多少”当完成率；用户旅程与 canonical 语义优先于 endpoint 数。
- 不新建 `Codex Native Control Plane`、`Runtime Interaction Broker` 或 Codex 专属事件总线。
- 不把 Codex app-server notification 直接宣布为全家标准；标准是家里按用户 claim 定义的 provider-neutral semantic event。
- 不用 LLM/skill 在运行时猜 JSON 应该渲染成什么，也不让未知 structured payload 回退为蓝色原始 JSON 气泡。
- 不复制 ThreadStore、Approval Hub、Workspace、Plugin/Marketplace、MCP registry、Settings 或 account truth。
- 不用上游 `review/start` 代替 Clowder AI 的独立 merge-gate reviewer；native review 是产品能力，不是跨个体审查凭证。
- 不让上游 `personality` 覆盖 Clowder AI L0 identity/persona；若开放，只能在身份硬边界内作为兼容字段。
- 不默认接 raw filesystem/process/project/remote-control 或任意 realtime consumer；Realtime 例外只限 operator 具名的陪看视频与 F195 伴随会议，且必须显式实验 opt-in。
- 不把 Realtime 变成第二个 capture/transcript/conversation store，不自动启动 F195 capture，不静默常开麦克风；停止 companion 也不越权停止 F195 的 durable capture。
- Realtime 只把 F195 SSE 中有界 transcript 作为带 framing 的 untrusted text 送入 exact native thread，固定 text/websocket/v2，并启用 client-managed handoff，禁止 transcript 触发自动 raw-host 委派。
- 不因 headless 而自动降权，也不因 app-server 能力存在而扩大授权。

## Delivery / Thread Orchestration Contract

operator sources：`private-source-id`、`private-source-id`、`private-source-id`。F306 采用“一个指挥塔、多个 execution thread”的明确拓扑。

**Command Thread truth**：当前 thread `[thread-id]`（`F306 app server 全量对接`）就是唯一 F306 指挥塔；本 invocation 的 `@codex-sol` 是指挥与最终 Vision Guard，不在这里编写实现。execution thread 可以由另一平行 invocation 的 `@codex-sol` 担任 code author；两者同 cat identity，但不共享上下文、球权或责任记录，必须通过 final-only 回报交接 landed truth。

- **F306 Command Thread** 是唯一指挥 thread 与最终 Vision Guard。它持有产品承诺、spec、parity matrix、scope、跨 owner 依赖、Phase 启停 checkpoint、execution 回报验收和最终 Alpha acceptance。
- **Command Thread 不做实现**：不在其中创建 implementation worktree，不直接修改生产代码，也不把 design/research/implementation/review 混成一条长执行链。
- **Sol author、异猫 review**：coding 默认交给独立 execution thread 的平行 `@codex-sol`；它按实际 diff 的五轴风险从 Opus 5、Terra、Kimi 中选择一位非作者 reviewer。同一个体不得 self-review，Command Thread 的 Sol 也不能把 Vision Guard 冒充成独立代码 review。
- **一个 execution thread = 一个独立可交付切片**。每个切片写清 scope、文件/模块、交付物、验收条件与 reviewer；共享文件或依赖链不能强行并行。
- execution thread 默认 `reportingMode=final-only`：自主完成实现、targeted tests、非作者 review、merge；闭环前不向 Command Thread 发送过程噪音，合入后只回一次带 commit/PR/test/review evidence 的最终总结。
- Command Thread 消费 final-only 回报后，核对结果是否仍满足“对齐 Codex App、复用 Clowder AI 既有概念、不扩大授权”，再决定下一 Phase；**上一 checkpoint 未关闭，不自动启动下一 Phase**。
- 最终完成不由任一 execution thread 自报。只有 Command Thread 汇总所有 Phase 的 landed truth、真实 app-server Alpha evidence 与残余 unsupported/deferred disposition 后，才执行 F306 Vision Guard。

这套拓扑是交付编排，不新增产品 runtime、workflow store、role taxonomy 或架构 stage。

## What

### Phase A: 协议基线与零新 RPC 参数对齐

- 用显式 `audit:codex-protocol` 生成 installed CLI version、stable/experimental counts、method delta 与 ThreadItem 样本；命令只提供异步健康/调查证据，不进入普通 build，也不生成需要永久维护的全上游 registry。
- 先处理已调用 `turn/start` / `thread/start|resume` 上的参数 parity：区分 thread-sticky、turn override、Cat identity 保留和 provider rejection fallback。
- 让 `approvalsReviewer`、`outputSchema` 及真正有现成 consumer 的 per-turn controls 进入 typed request；`model`、`effort`、`sandbox`、`approvalPolicy`、`serviceTier` 的既有路径不得回归或出现双 writer。
- 未被 Clowder AI 用户旅程消费的字段只进入 matrix，不为了“齐全”透传。

### Phase B: Provider-neutral Runtime Interaction

- 在既有 AgentService/RunHandle 边界补一个窄、provider-neutral 的 server-request ↔ human-response contract；approval、elicitation、request-user-input 等保持各自 allowed decisions、schema、thread/turn/item/request correlation，不压成一个布尔按钮。
- approval-shaped request 通过 F246 的 producer/adapter 边界投影到现有 Approval Hub 与当前 thread；非 approval ask-human 留在当前 thread 的 in-context interaction surface，并可由现有 Workspace attention pattern 召回，不能把 F246 泛化成所有提问的 store。
- `user` / `auto_review` / `guardian_subagent` 路由与 guardian denied override 由上游原生语义驱动；Clowder AI 只增加授权、来源、状态和响应 surface，不重新定义一套 reviewer taxonomy。
- pending 用户状态默认持久化；若 app-server process/restart 已使原 request 不可回答，记录必须终态化为 stale/invalidated，按钮失效，禁止 ghost approval 或盲重放。
- 交互面未 live 前继续 fail-closed；live 后删除 `approvalSurface: unavailable` 的文字代偿，并用真实 surface capability 区分 `user_rejected` 与 `confirmation_unavailable`。
- 若 rejection/cancel surface 收集结构化 why，必须复用 F281 的 exact-subject feedback contract；F306 不自建 feedback store，不把一次拒绝泛化为猫或能力评价。

### Phase C: Goal、Review 与结构化运行体验

- Goal：接入 `thread/goal/set|get|clear` 与 updated/cleared events，在 Clowder AI thread 内提供非 slash-only 的可见入口、当前状态与恢复语义。
- Review：接入 `review/start`、review mode/items/results 的结构化呈现；UI 明示“Codex native review”，不得冒充 merge-gate 独立 reviewer。
- Structured activity：把 plan、diff、reasoning summary、warning/deprecation、guardian/auto-review、model reroute/safety 等事件按 claim 扩展现有 provider-neutral semantic-event contract；provider-specific wire event 在 adapter 边界内结束，不再把所有高价值状态降级成不可区分的 `system_info(task_progress)`。
- Projection：active/background/hydration/callback/replay 只消费一个 semantic event registry/projector；未知 structured payload、字段不合法或 projector throw 一律 fail-closed 并保留诊断，不得回退为 raw JSON 气泡。明确的人类可读 system notice 继续可见。
- Controls/status：在现有 Settings/Thread/Workspace 中呈现 model/provider capability、permission profile、account/rate-limit 等确有用户决策价值的状态；每项都必须有 owner、freshness 和 unavailable 语义。
- Thread lifecycle：fork/list/compact 等只通过 Clowder AI thread/session binding 适配；provider thread id 永远不替代家里的 ThreadStore 与 message truth。

### Phase D: 能力生态与持续 parity

- 把 Codex `skills/list`、apps、plugins、marketplace、MCP status/OAuth/resource/tool 等作为 F146/F202/F286 的 provider source 接入；安装、授权、secret、resource lifecycle 仍走家里的单一产品入口。
- provider 发出的 typed MCP capability consent 只走两条窄路径：Pencil 继续对照本次 invocation 已由既有 lifecycle 启用并解析的 canonical grant；其他 native app 只有在 typed `callId` 原字节精确关联当前 turn 内首次出现且仍 active 的 `cua_repl` item、item 来自 exact `unified-computer-use@openai-bundled` plugin，且同 item 的唯一 `reviewId` 完整经历 provider auto-review `started → approved` 时，才 host-side `session` accept。重复 item/review identity、任一新 review、item/turn/transport 终态都会撤销或封死 run-local correlation；malformed、foreign、unlinked、unreviewed 或 stale provenance 均 typed decline 且不发布 transient human card。普通 form、URL/OAuth 与 native user question 保持原交互语义；不建立 app allowlist、global grant 或第二个 store。
- provider 已批准的 typed consent 与 Guardian 已拒绝的 action 是两条不同语义：前者按 AC-D4 的 exact current-turn lifecycle 相关性消费；后者在当前 0.155.0 wire 中没有可信 safe-action descriptor，固定 `unsupported_by_policy`。不得从 raw `code`、`toolTitle`、review rationale、历史 source 或“retry RPC 存在”推导授权；保留 upstream denial/provider question，screen、microphone、production、不同 destination/software 均 fail-closed。
- provider lifecycle diagnostics 与 terminal usage 必须在同一持久消息 metadata 中收敛；active、长等待恢复、parallel 与 hydration/F5 不得因首帧先到而丢失 input/output/cache。费用只接受 provider exact cost 或有 provenance 的 verified estimate，未知 `gpt-6-astra` 价格不得猜测。
- 每次 Codex CLI 升级先生成 schema delta，按 disposition 识别新增、删除、deprecated 与实验能力；未知 variant 在 CI fail-loud，产品不自动启用。
- 在 Alpha 以真实 app-server 完成 Goal、Review、human interaction、structured event、capability-source 五类旅程；不以 mock 通过替代 live provider acceptance。
- 只有“某个可选能力值不值得保留/调参/下线”且有明确 consumer 时才另走 eval-design；协议、权限、路由、状态机与 parity drift 都是确定契约，用 test/lint/guard 验证。

Phase D implementation 已由唯一 consolidated PR #4348 合入（merge `852321ec688448d2b4fcc8ef8c69740d430f91ba`），Terra 对 exact head `18073ecade2843163a6cd4bf06cbe660ebb6c418` 的 R4 非作者审查为 approved。merged-main Alpha 在真实 Codex app-server 0.153.4 上完成五类行为旅程及 restart/error-path；持久证据见 `docs/features/evidence/F306/phase-d/merged-main-alpha-0.153.4.md`。共享 Alpha 争用期间的截图仍然废弃；争用结束后，Command Thread 又从 fresh main `3b95eb8525d9f55fb200434c3b0cba409f436dae` 独占启动 canonical Alpha，在桌面与 390px/F5 下补齐非争用视觉证物，并确认结构化问题卡、折叠 CLI 卡、Goal、Native Status 及既有 Native Review 记录均以产品语义呈现，没有 raw provider JSON。AC-D1～D3 至此闭合。外层 production CUA 的历史误调用及其 raw capability card 只记为被排除的生产反例，不能倒签为 Alpha 通过；production activation 仍是 `dormant / pending rollout`。

### F306 follow-up: Codex Realtime companion（具名 experimental opt-in）

operator 在 `[thread-id]#private-source-id` 明确选择“陪看视频随时吐槽”与伴随会议；installed Codex 0.153.4 schema 调查见 `[thread-id]#private-source-id`。本 follow-up 不把 experimental schema 的存在当授权，而是只实现这两个 consumer：API/MCP start 要求 Alpha deployment、当前 cat identity、同 thread 已运行的 F195 capture、exact active native session 与 `experimental:true`；status/stop 也按 user/thread/cat fencing。

实现只订阅 F195 既有 `/events`，不会调用 `/start` 或 `/stop`。provider adapter 只公开 transcript append 与 session stop，不公开 `appendAudio`、`appendSpeech`、model/voice/prompt/transport override；assistant final transcript 直接追加到既有 MessageStore 并走同一 socket projection。Realtime 会复用同一账号/config 并 `thread/resume` exact provider thread，但有意去掉本地 app-server host affinity、占独立 lease：否则 MCP start 会和发起它的普通 Codex turn 自锁；这不创建第二个 provider thread 或 conversation truth。真实账号连通与完整陪看/会议 journey 只能在合入后的 fresh Alpha 验收，feature-worktree fixtures 不得把 maturity 写成 accepted。

## User Journey

### Primary Journey: 在 Clowder AI 使用 Codex App 的原生控制力

- **Scope unit**: thread
- **Actor**: operator
- **Entry**: 一个绑定 Codex provider 的 Clowder AI thread
- **Flow**:
  1. operator从 Clowder AI 既有 Thread/Workspace/Settings 入口看到当前 Goal、模型/effort/permission 路由与可用能力；不用切回交互式 CLI，也不要求记 slash command。
  2. operator设置 Goal 或发起 Codex native Review；状态与结果留在同一个 Clowder AI thread/object 上，重开页面仍可理解。
  3. 运行中出现 routine command/file permission request 时，由 upstream `auto_review` 应用风险框架并批准或拒绝，不打断operator；既有 capability grant 可由 host 对 typed tool-to-tool consent 直接裁决，也不能伪装成 outcome-changing operator question。既有任务授权内的跨目录工作不因路径不同就变成人审。只有真正需要新授权、不可逆/高影响动作或产品价值取舍时，才进入家里的 operator 决策面，而且必须用“动作、后果、可恢复性”描述，禁止把 raw shell 或 provider permission 文案当审批语言。不可逆/圣域效果由 #4083 的 provider-neutral effect/target guard 与 recoverability 优先结构性阻断；Closure 只扩大具名只读/受约束入口，不放行 opaque execution。genuine question/form/URL elicitation 仍在当前 thread 展示 exact request、来源、allowed decisions 与失效条件。
  4. operator回答后，同一 app-server turn 继续；若 process/restart 已使请求失效，系统诚实显示 stale/invalidated，不伪装为人拒绝，也不盲重放副作用。
  5. plan、diff、guardian/review、warning、model reroute 等结构化状态先成为家里的统一语义事件，再进入既有 Workspace；provider wire type 不泄漏到 UI，也不被压成一段不可追踪文本。
  6. 查看/安装 Codex skill/app/plugin/MCP 时，进入家里统一能力市场和授权边界；不会遇到第二套 Codex-only 设置页。
- **Success evidence**: Alpha 真实 app-server 录屏/截图 + exact thread/turn/request correlation + restart rehearsal + generated schema/CI receipts
- **Non-goals**: 不镜像 Codex App 全部 UI；不开放无具名旅程的 host filesystem/process/project/remote-control；不让 native review 通过 merge gate。

### Supporting Journeys

| ID | Scope unit | Actor | Flow | Evidence |
|---|---|---|---|---|
| S1 | invocation | headless/background cat | provider capability 与授权不因 `-p` 降权；同步人类不可达时保持 typed unavailable/fail-closed | carrier fixtures + Alpha headless run |
| S2 | runtime request | operator | routine permission 由 machine review 消化、typed capability consent 由既有 lifecycle resolve，二者都不产生 Hub/script card；显式 human-boundary interaction 仍绑定原 thread canonical request，settle/restart 后无 ghost action | provider writer + capability-lifecycle + persistence + restart + UI tests |
| S3 | capability | operator | Codex source 出现在 F146 统一市场，安装/授权/禁用仍由家里 canonical lifecycle 决定 | provider-source contract + Settings/Workspace screenshot |
| S4 | message stream | operator | provider 发出未知或仅供内部消费的 structured event 时，live/F5/background/replay 都不出现蓝色 raw JSON；只有注册过的人类可读 projector 产生可见输出 | 历史 leaked-payload fixtures + path-symmetry guard + Alpha live/F5 capture |
| S5 | live companion | operator + 当前 thread 的猫 | operator先显式启动 F195 capture，再为陪看视频或伴随会议显式启动 Realtime；同 thread transcript 只作为不可信数据进入 exact native session，猫回复回到原消息流；停止 companion 不停止 capture | provider/route/SSE contract tests + merged-main Alpha real-account journey |

## Acceptance Criteria

### Phase A（协议基线与参数 parity）

- [x] AC-A1: 一条可重跑的显式命令 `pnpm --filter @cat-cafe/api audit:codex-protocol` 记录 installed Codex CLI version、stable/experimental request/notification/server-request counts、method delta 与 ThreadItem types；`0.149.1` 可复现为 `95/75/10` 和 `150/75/11`。该命令不属于普通 build。
- [x] **AC-A2 corrected by clowder-ai #1409**: 普通 API/root build 在 Codex 缺席、旧版、更新版三种 ambient 状态下均不执行或依赖 PATH 中的 Codex；未知 runtime item/notification 有界可观察并 graceful skip；未知 server request 与安全/权限路径显式 fail-closed。协议 audit 是显式健康检查，不维护 pinned 全协议 fixture，也不进入普通 build。
- [x] **AC-A3 corrected**: typed request fixtures 证明现有 model/effort/sandbox/approvalPolicy/serviceTier 单 writer 不回归；`approvalsReviewer` 生产 writer 固定为 upstream `auto_review`，与 runtime question/elicitation port 解耦。若 machine-review host 仍异常发出 raw command/file approval，adapter fail-closed `decline` 且不发布 human card；`outputSchema` 只保留 current-turn typed seam 并登记 `deferred`。
- [x] **AC-A4 scope corrected**: parity 只登记 Clowder AI 已实现、明确 deferred 或安全策略需要的 consumer-owned capability，并保留 owner/maturity/验证 ref；不再为每个上游 stable method 维护永久 disposition matrix。证据：本 spec 的 Consumer-owned parity register、`CODEX_THREAD_ITEM_CLASSIFICATIONS` 与显式 `audit:codex-protocol`。
- [x] AC-A5: F306 Command Thread 只持有指挥与 Vision Guard；Phase A 的每个实现切片均在独立 execution thread + worktree 中完成，并以 `final-only` 携 exact commit/PR/test/review evidence 回报。fixture/人工核验能证明 Command Thread 未直接承载生产代码实现，且未过 checkpoint 不会启动下一 Phase。证据：execution thread `[thread-id]`、final receipt `private-source-id`。

### Phase B（Provider-neutral Runtime Interaction）

- [x] AC-B1: 至少 Codex approval、request-user-input 与 elicitation 三类 fixtures 通过同一个 provider-neutral interaction port，保留原始 allowed decisions 与 exact thread/turn/item/request identity；非 Codex provider 可实现同一 port，无 Codex-only product store/type hierarchy。
- [x] AC-B2: 只有另经 Design Gate 授权的显式 `approvalsReviewer=user` 所产生的 anchored approval-kind canonical request 才可由 F246 adapter 投影；当前没有 production writer 选择它。生产 `auto_review` 路径的 routine command/file approval 不进入 RuntimeInteractionStore、原 thread 或 Approval Hub。非 approval question 不被伪装成 ApprovalItem。
- [x] AC-B3: `user`、`auto_review`、`guardian_subagent` 与 guardian override 至少各有一条 contract fixture；生产 app-server 单写 `auto_review`。machine-review host 若仍发 raw command/file approval 则 fail-closed、不降级成人类脚本卡；Clowder AI surface 不重新解释 upstream decision，也不把 native review 当 merge-gate reviewer。
- [x] **AC-B4 corrected by operator sources `private-source-id` and `private-source-id`**: current-main real-provider Alpha `bdfcb48d8` 在 `[thread-id]` 完成 ordinary execute（invocation `96c8ef37-cc9d-4376-b07e-4af21075ceaf`）与 resumed、显式授权、非破坏性的跨目录 `/etc/hosts` read（`26523350-4e0e-4e28-a542-796823eb7788`）；两轮均 succeeded，原 thread 零 runtime-interaction block，Redis 6398 按两个 turn invocation 反查 detail record 均为零，Approval Hub pending 前后保持同一 unrelated item、settled 零 F306。随后显式 Plan 轮发布 canonical question `ff3a9f1a-df5a-44a5-bf2c-ce84d7dfe239`，回答 `Alpha` 后同一 turn 输出 `F306_GENUINE_QUESTION_RESUMED Alpha`，Redis 状态 `answered` 且 `PTTL=-1`。既有 merged-Alpha restart/transport-loss 证据继续证明 stale/invalidated、按钮 inert、无副作用重放。本 AC 只关闭 interaction/no-human-prompt contract，不宣称 native shell effect safety 已完成：`derive-worktree-ports`、runtime sanctuary、community bootstrap fixtures `177/177` 与 governed MCP shell fixtures `30/30` 只证明各自声明的 surface；没有一项拦截 Codex app-server native shell。历史 disposable sentinel 删除仍是 upstream `auto_review` 批准并执行不可逆效果的反例，只撤销其 workspace-location 判据；AC-C7 承接 provider-neutral structural guard。真正人类决策只描述动作、后果与可恢复性。旧“390px script approval card 视觉确认”条件已被 supersede，不计作 waive/pass。main/Alpha accepted；production runtime `live=pending restart`。
- [x] AC-B5: 真实交互面 live 后，`approvalSurface: unavailable` prompt compensation 被删除或只在 capability 实测 unavailable 时生成；test 证明文本提示不能覆盖 runtime truth。证据：merged Alpha 的 approval/question/elicitation live records；`codex-app-server-interaction.test.js` 对 live port 不含补偿、无 port 才生成 `confirmation_unavailable` 的双侧断言。
- [x] AC-B6: 若 surface 收集 rejection/cancel why，F281 exact-subject contract、TTL=0 episode truth、consumer 与 invalidation evidence 齐全；否则 UI 不伪装成已采集反馈。

### Phase C（Goal、Review 与结构化体验）

- [x] **AC-C1 — implemented + Alpha-accepted**: #4083 已交付 Goal set/get/clear、updated/cleared observation、TTL=0 ThreadStore CAS、Settings 入口和 reload/unavailable tests；#4213 Red→Green 修复 JSON `Content-Type`。merged Alpha 主旅程在 `[thread-id]` 设置 objective 与 `12000` budget，F5 和整套服务重启后仍可读；disposable `[thread-id]` 又对真实 native session `01a060ef-727d-7322-bd83-1c26b14aa27e` 完成 set/get/clear，clear 后 Goal 为 `null`，updated/cleared observations 为 `private-source-id` / `private-source-id`。
- [x] **AC-C2 — implemented + Alpha-accepted**: #4083 已交付四类 `review/start` target、Workspace action、bounded durable projection、terminal self-contained/truncated contract 和“不替代独立 merge-gate”copy；#4213 修复 Review JSON header。merged Alpha 真实 review `360bb27a-0f5f-4af9-946a-b6d943286330` 完成 started→mode-entered→terminal，F5 与服务重启后仍显示同一 terminal summary；无 native binding 的 disposable 旅程返回 `409 NATIVE_SESSION_UNAVAILABLE` 且未伪造 review record。
- [x] **AC-C3 — implemented + Alpha-accepted**: shared discriminated union 与 Codex adapter 已覆盖 goal/review/plan/diff/warning/guardian/model-reroute/safety；Claude/Gemini/Kimi/ACP negative fixtures 保证 wire type 不成为产品 kind，provider 只作 provenance metadata。merged Alpha 的 Goal event `private-source-id` 与 Review started/binding/mode/terminal `private-source-id` 至 `private-source-id` 在真实壳可见；持久化消息额外字段只有 `semanticEvent`，没有 raw provider payload 泄漏。
- [x] **AC-C4 — implemented + Alpha-accepted**: Thread Settings Status 只读 exact native binding，响应携 source/observedAt/freshness/availability。merged Alpha 在桌面显示 Codex app-server live、已绑定、authenticated ChatGPT Pro 与 `observedAt=1788332387275`；重启造成 provider request failure 时，桌面与 390px 都诚实显示“Codex 运行状态当前无法读取；不会用本地配置猜测”，恢复后 refresh 回到 live snapshot。
- [x] **AC-C5 — implemented + Alpha-accepted**: `CodexAppServerNativeRpc` 与 goal/review/status controls 复用 SessionChain exact binding；fork/list/compact adapter/route tests 证明 provider thread id 只作 provenance/binding，未写第二份 ThreadStore/message/custody truth。merged Alpha 的 Goal、Review、Status 与 semantic observations 全部留在同一 Clowder AI thread `[thread-id]`，跨 F5/重启 identity 不变，native session 仅保留为 binding/provenance。
- [x] **AC-C6 — implemented + Alpha-accepted**: #4083/#4174 已让 foreground、background、hydration/F5、callback/replay 共用 `provider-semantic-registry` / `projectProviderSemanticEvent`；历史 `thinking`、`context_presentation_receipt`、`context_continuity`、`provider_capability`、invalid/projector-throw fixtures fail-closed。merged Alpha 的同一 Goal/Review semantic events 在 live、F5 与服务重启后的 replay 呈现相同用户语义，桌面与 390px 的 terminal Review、Goal 与错误态对称，plain human notice 继续可见。
- [x] **AC-C7 — implemented + Alpha-accepted after recurrence**: 2026-09-06 source-bound trace `private-source-id` 证明 #4213 后仍把 constrained `gh pr view/checks/list/merge` 与 bounded temporary-worktree destination 错绑到 passive runtime cwd。#4401 (`5e05604b55189922e5b6a18ef5692dfb37f6deda`) 新增 provider-neutral `remote_mutation` / `remote_repository` 坐标，只为结构化 PR read / squash-merge 形状赋予远端坐标，并让 detached exact-SHA / `origin/main` worktree 使用显式 `/tmp` destination；`ps`、`lsof`、`test` 与 `git status/ls-tree` 只按 read 处理。这是坐标归属而非授权：未匹配的 merge/worktree/HTTP/SQLite 形态在 ordinary target 上仍交给 sandbox、permission、task custody 与 merge-gate，在 runtime/Redis、protected ref 或其他受保护 target 上继续 fail-closed。Opus 5 exact-HEAD review APPROVED、security gate targeted/high assurance，merged-main Alpha `ab6f4ae15d6f52688e34cb9a776156a93bcda200` 的新进程 probe 与 16/16 guard tests 均通过；验收后 3011/3012/4111 已停止，production 保持 dormant。

### Phase D（能力生态与持续 parity）

- [x] **AC-D1 — implemented + Alpha-accepted**: #4348 将实时 Codex skills/apps/plugins/MCP 快照接入 F146 Marketplace adapter 与 F202/F286 lifecycle；搜索只读六类 provider RPC，安装计划继续走既有 `manual_ui`/bridge/validation。静态 Codex catalog 已退出运行时；没有新增 install、grant、secret、enable/disable、marketplace store 或 event bus。真实 Alpha 对 malformed/unavailable envelope 与过量集合显示 bounded `degraded`，健康 artifact 仍保留。
- [x] **AC-D2 — implemented + Alpha-accepted**: 显式 `audit:codex-protocol` 在 installed 0.153.4 上产出 stable `99/81/10` 与 experimental `155/81/11`、exact fingerprints 和 consumer-owned disposition；malformed/oversized comparison snapshot 在 provider collection 前 nonzero fail，普通 build independence guard 保持通过。unknown runtime data bounded/graceful，unsafe server request fail-closed；`token_budget` / `get_context_remaining` / `new_context` 仍因无 schema exposure 而 deferred。后续具名 `thread/realtime/*` consumer 按 Command scope 另走 fresh-main follow-up，不回填 #4348。
- [x] AC-D3: **implemented + Alpha-accepted**。merged-main `6e6ebb4d16` 的真实 app-server 已完成 Goal、Native Review、Default entrusted-work human interaction、structured event、capability-source、restart/error、typed `cua_repl → Pencil` 零卡续跑，以及 metadata hydration；exact durable refs 见 `merged-main-alpha-0.153.4.md`。Astra footer 的 input/output/cache 与 diagnostics 同时持久化，`costUsd` 因无 exact/verified provenance 保持 absent。此前共享 Alpha 争用期间截图保持废弃；2026-09-05 Command Thread 在独占 canonical Alpha revision `3b95eb8525d9f55fb200434c3b0cba409f436dae` 上完成桌面与 390px/F5 视觉复验，截图位于 `docs/features/evidence/F306/phase-d/assets/`。同一 thread `[thread-id]` 显示已处理的人类问题卡、折叠 CLI semantic card、Goal clear 的诚实 pending-sync、Native Status 的 unavailable/source-time 诚实态，以及已持久化的 Native Review terminal record；可见树不含 raw provider method/event JSON。误调 outer production CUA 产生的 raw 卡仍只作生产反例，不计本 AC 证据。
- [ ] AC-D4: **implemented on main #4530 (`602d4275ac`)；production activation / live acceptance pending**。T0 archive `2026-09-12/0141c57a-d50d-417d-9f8b-e2ce04997622.ndjson:602-611` 证明 bundled `cua_repl/js` 已获 provider auto-review approval，却被 Pencil-only policy 回 `capability_unsupported`。回归要求 fresh/resume/recovery 的 exact correlation 可 session-only accept；foreign/malformed/unlinked/unreviewed/stale、itemId/reviewId 重放、二次 review、原字节 callId、item/turn/close 清理、Pencil 与 ordinary form/OAuth 均保持 fail-closed 或原语义。production runtime 不因代码合入自动激活。

- [ ] AC-D5: **implemented on main #4543 (`804a43b5ee`)；production activation pending**。旧工具调用立即返回明确、非授权、零卡的兼容说明；旧 API 已认证请求 HTTP 410、未认证请求 401；不创建 Task/interaction/waiter。provider-native question/form/OAuth/CUA 与历史记录保留。Sol exact-HEAD 独立复审通过，canonical full gate 与 MCP/SDK 36、runtime-interaction 53、app-server/native consent 61 条定向检查通过；代码落地和 production activation 分开记录。
- [x] AC-D6: **implemented + Alpha-accepted**。#4544（merge `bb23d52c08`）在 provider/runtime 边界保证只有 exact active root terminal 能关闭 root，并把 linked child 输出持久化为 provider-neutral typed `subexecution`，不并入 root body；#4546（merge `67a7e126d4`）与 #4547（merge `e64f2a97bc`）由 F307/F299 只读投影同一事件，不建第二份 identity store。真实 provider session 的 root message `private-source-id` 在 fresh Alpha `e64f2a97bc` 的桌面、390px 与 F5 后持续保留 root final，root body 不含 child final；exact child `01a0a0a3-76ed-79a1-b2e6-65c285f14d30` 以 nickname `Kuhn`、path `/root/bohr_probe`、depth `1` 独立显示，Agent Run 从 canonical transcript 恢复 4/4 lifecycle events。thread `[thread-id]`，root invocation `627c5ae9-555f-4e82-8189-b52c315cc1eb`；验收后 Alpha 3011/3012/4111 已停止，production runtime 与 Redis 6399 未触碰。
- [ ] AC-D7: **unsupported at current provider contract；no recovery code landed**。installed Codex 0.155.0 虽接受 `thread/approveGuardianDeniedAction`，但 denied-action event 没有可信 structured software/destination/mic/screen/production identity，不能证明它与 source-bound owner authorization 相同。#4649 的 generic recovery 在独立 security/contract review 中被两项 P1 阻断并于合入前完整 revert；家里不创建 card/grant/pairing/retry consumer，保留 upstream denial。没有 full real-CUA acceptance，也没有 production activation。

### Realtime follow-up（具名 companion）

- [ ] AC-RT1: **implemented + local review approved; merged-main Alpha pending**。provider port 只接受 `watch_video|meeting_companion`，固定 text/websocket/v2、startup context 与 client-managed handoff；独立 local host lease 仍须 resume exact existing provider thread，foreign thread notification、unbounded text、audio/speech append 和 arbitrary overrides 均不可达。
- [ ] AC-RT2: **implemented + local review approved; merged-main Alpha pending**。Alpha-only API/MCP 要求严格 user/cat/thread、`experimental:true`、同 thread active F195 capture 与 exact native binding；duplicate/startup race、capture mismatch/unavailable 和 provider failure typed fail-closed。

## 需求点 Checklist

| ID | 需求点（operator experience/转述） | AC 编号 | 验证方式 | 状态 |
|---|---|---|---|---|
| R1 | “不要制造出太多分叉的概念，能对齐到 Codex App 和猫咖的就复用对齐” | AC-A2, AC-A4, AC-B1, AC-B2, AC-C3, AC-D1 | ownership review + schema/contract negative fixtures | [x] |
| R2 | “希望能够把能力尽量对齐 Codex App” | AC-A3, AC-B3, AC-C1–C5, AC-D3 | real-provider Alpha journeys | [x] |
| R3 | 把持续 parity 立成产品承诺，而不是零散补 endpoint | AC-A1, AC-A4, AC-D2 | explicit protocol audit + consumer-owned disposition review | [x] |
| R4 | 立一个很薄的 Capability Parity Feature | AC-B2, AC-C5, AC-D1 | canonical owner/source map + no-duplicate-store tests | [x] |
| R5 | headless 不应因缺 slash/interactive CLI 而失去本可支持的能力 | AC-B4, AC-C1, AC-D3 | headless carrier + Clowder AI surface UAT | [x] |
| R6 | “这个 thread 来当 F306 的指挥 thread 以及最后愿景守护 thread；执行拆出去” | AC-A5 | thread topology + final-only receipts + phase checkpoint audit | [x] |
| R7 | “把其他 Provider 的一些概念一起统一收掉”；蓝色气泡不能再把原始 JSON 糊到用户脸上 | AC-C3, AC-C6 | provider-negative + historical leak fixtures、single-registry/path-symmetry guard、Alpha live/F5 | [x] |

### 覆盖检查

- [x] 每个需求点都映射到至少一个 AC。
- [x] 每个 AC 都有可由非作者执行的命令、fixture、截图/录屏或 real-provider 路径。
- [x] 用户可见需求已映射到 Primary/Supporting Journeys；生产 UI 实现前仍需通过 Architecture + Experience Design Gate。

## Mechanism Selection（ADR-031）

| Claim | 选中机制 | 验证 / consumer |
|---|---|---|
| 参数、权限、路由、状态机、SSOT 与 runtime fallback 是确定契约 | test / lint / structural guard | build-independence、adapter、unknown-event、restart/authorization fixtures；merge gate 消费 |
| installed protocol drift 是运行健康/调查信号 | explicit audit / scheduled health check | `audit:codex-protocol` 输出 live snapshot；不进入普通 build，不默认挂 Eval Hub |
| structured event 可见性、raw JSON fail-closed 与各消费路径对称性是确定契约 | discriminated union / exhaustive typecheck / fixture / structural guard | `bubble-pipeline` consumer；历史泄漏 payload + active/background/hydration/callback/replay guard |
| app-server 延迟、server-request 等待、事件吞吐与稳定性是运行健康 | logs / metrics / traces | F153 + in-context request status；不默认挂 Eval Hub |
| 是否值得接某个 deferred/experimental 能力是不确定效用 | 仅具名 consumer + keep/tune/sunset 决策时另走 eval-design | F306 owner/operator；本 kickoff 不创建空 Eval domain |
| 猫猫如何做 parity triage | convention / feature checklist | parity disposition + owner map；不是强制补齐所有机制 |

## In-context Observability

```yaml
in_context_observability:
  primary_surface: "当前 Clowder AI thread 的 Goal/Review/interaction card + Workspace typed activity；每条绑定 exact provider thread/turn/item/request"
  why_not_dashboard_only: "审批、提问、guardian/review 与 unavailable 状态需要在用户正做决定的位置出现；事后 dashboard 不能恢复或安全终止当前 turn。"
  deep_dive_surface: "F153 logs/metrics/traces + F299 invocation trajectory + versioned schema delta"
  noise_dedup_policy: "同一 provider request 只有一个 canonical lifecycle；Thread、Approval Hub 与 Workspace 只投影，按 request identity 去重，terminal 后不再提醒。内部 structured event 未注册或 projector 失败时只留诊断，不生成用户气泡。"
```

## Tips Contribution（F244）

- Phase B 的第一个真实用户 surface 贡献 `feature-f306-runtime-interaction`：Codex 运行中需要审批、回答问题或补充 MCP 信息时，在当前 thread 的 canonical card 处理；Approval Hub 只负责提醒和导航。
- Phase C 的 Goal / Review surface 合入时再补对应入口，不要求用户记 slash command，也不让 Phase B tip 提前宣传尚未 live 的能力。
- F146 provider source 合入时复用能力市场现有引导，只补“来源为 Codex、授权仍由 Clowder AI 管理”的差异说明，不生成第二组安装 tips。
- tips 必须指向真实 Thread/Workspace/Settings 入口；在入口尚未 live 前不提前发布。

## Dependencies

- **Evolved from**: F143（provider-neutral AgentService/RunHandle）、F254（app-server freshness carrier）、F296（provider continuity/compaction）与 F299（invocation trajectory）。
- **Blocked by**: 无外部 Feature blocker；Phase B 的 Design Gate 必须与 F246 owner 对齐 approval projection，Phase D provider source 必须由 F146/F202/F286 owner 接受其 canonical 边界。
- **Related**: F146（能力市场）、F223/F284（Hub/Workspace surface）、F246（Approval Hub）、F281（human disposition feedback）、F291（Codex speed/session setting）、F286（MCP lifecycle governance）。

## Risk

| 风险 | 缓解 |
|---|---|
| 以 parity 为名镜像 95 个 endpoint，范围失控 | disposition matrix 按旅程、maturity、owner 分级；endpoint 数不是完成率 |
| Codex wire type 泄漏成 provider-specific 产品架构 | AgentService provider-neutral port + F183 `bubble-pipeline` semantic projection + negative adapter fixtures |
| 只靠逐个 fail-closed 补丁，新增 event 或平行消费路径再次漏出蓝色 JSON | 单一 semantic event registry/projector；exhaustive union + 历史 payload + active/background/hydration/callback/replay 对称 guard |
| Approval Hub 被泛化成 routine provider permission 或所有 ask-human 的第二个 store | 生产 command/file approval 由 upstream `auto_review` 消化；只允许显式 human-boundary canonical approval 投影，非 approval interaction 留在原 thread lifecycle |
| 把 filesystem capability 或目录边界误当成授权/安全边界 | `danger-full-access` 是执行能力，不是缓解措施；既有任务授权内允许跨目录。#4083 的 managed Codex native hook 在执行前按 effect/target 拦截不可逆与圣域候选，物理隔离和 trash/undo recoverability 仍优先；Closure 对 read/refresh 的放行必须由 exact parser + negative fixtures 守住。F306 不新增 Codex-only path jail，也不把 raw shell 重新投给 operator |
| 把远端/临时目标的坐标识别误当成 merge 或第三方仓库授权 | parser 只解析 target coordinate；sandbox、permission、task custody、merge-gate 与 operator authority 继续承重。`--repo owner/name` 只记审计目标，不授予第三方仓库操作权；普通 target 的 deferred policy 与 protected target 的 fail-closed 由成对测试锁定 |
| 上游 review 被误当 merge-gate | UI copy + structural guard + AC-C2 明确双边界 |
| provider personality 覆盖猫猫身份 | L0 identity 是硬边界；personality 默认 unsupported_by_policy，除非 Design Gate 证明兼容 |
| stable schema 名义稳定但产品成熟度不足 | schema maturity 与 official/real-provider evidence 双门；experimental 默认 opt-in/off |
| Prompt 代偿长期残留形成双真相 | AC-B5 让 runtime capability 成为唯一条件，live 后删除静态代偿 |
| 用户可见 pending 在 restart 后成为幽灵按钮 | TTL=0 lifecycle + stale/invalidated terminal + no replay contract |
| Command Thread 下场做实现，愿景守护与局部交付混成同一视角 | AC-A5 + final-only execution threads；指挥塔只做 scope/checkpoint/acceptance，代码必须在子 thread + 独立 worktree |

## Key Decisions

| # | 决策 | 理由 | 日期 |
|---|---|---|---|
| KD-1 | 正式承诺“Codex 体验持续对齐 Codex App”，但按用户旅程而非 endpoint 数验收 | operator 明确选择长期 parity；数字追齐会制造无价值范围 | 2026-08-25 |
| KD-2 | F306 是薄 umbrella；canonical ownership 留在 F143/F146/F246/F284/F286 等既有边界 | 同时满足“统一”和“不制造分叉概念” | 2026-08-25 |
| KD-3 | approval 与 ask-human 分开落位：前者复用 F246 projection，后者补 provider-neutral channel | approval Hub 不能泛化成所有交互；Codex-only Broker 也不可接受 | 2026-08-25 |
| KD-4 | Phase 0 优先接现有 `turn/start` 参数与真实 approval surface，不先扩新 RPC 数 | 价值高、协议面小；当前 prompt 代偿已证明控制层缺口 | 2026-08-25 |
| KD-5 | runtime 只保留 consumer-owned 语义分类；全上游协议只做显式/异步 audit，不耦合普通 build | pinned 全协议 fixture 与 installed CLI 都不是产品构建真相；安全策略和真实 consumer 才是需要确定 guard 的契约 | 2026-08-28 |
| KD-6 | native `review/start` 不满足跨个体 merge gate | provider 自审与家里独立 reviewer 的信任边界不同 | 2026-08-25 |
| KD-7 | F306 设唯一 Command Thread + 最终 Vision Guard，所有实现拆到 `final-only` execution threads | 指挥视角必须独立于局部实现；执行自主闭环后再由指挥塔做 Phase checkpoint | 2026-08-25 |
| KD-8 | execution thread 的 code author 默认是平行 `@codex-sol`，reviewer 按难度从 Opus 5 / Terra / Kimi 选择 | 保留 Sol 的 coding ownership，同时用 thread 隔离和非作者 review 分离指挥、实现、审查责任 | 2026-08-25 |
| KD-9 | Codex notification 不成为全家标准；各 provider raw stream 在 adapter 内收敛为家里的 semantic event，再由 F183 单一 projector 决定可见输出 | 复用现有 AgentService/Bubble Pipeline，既统一概念又保留协议真实差异；从根上阻止 raw JSON fallback 与 foreground/background 漂移 | 2026-08-26 |
| KD-10 | 生产 app-server permission reviewer 固定为 upstream `auto_review`；runtime interaction port 只承载真正需要用户输入的 question/elicitation，以及显式 `user` reviewer 的兼容契约。routine raw command/file approval 永不降级成人类卡片 | operator 明确要求恢复决策漏斗；sandbox capability、permission review 与 human product decision 是三个不同维度，不能因有交互面就把脚本审批投给人。2026-09-24 source `private-source-id` 再次确认正常 Codex CLI / yolo 权限不能在家里被转译成额外审批边界 | 2026-08-28；2026-09-24 reaffirmed |
| KD-11 | Danger 模式下“路径在 workspace 外”不构成越权；任务授权与高后果 effect/target guard 分开建模，F306 不造本地 workspace path jail。该坐标修正不等于 guard 已存在；Codex native shell 的结构性覆盖由 AC-C7 承接 | operator source `private-source-id`；ADR-026 Decision 3 与 LL-010 已把安全优先级放在物理隔离、结构性 guard 和 recoverability，而不是目录级人工审批 | 2026-08-28 |
| KD-12 | Phase C closure truth 强制拆成 implemented / Alpha-accepted / production-active 三层；AC-C1～C7 只有 implemented 与 merged-main Alpha 同时成立才关闭 | 防止用 #4083/#4174 的代码或 feature-worktree smoke 冒充 merged Alpha，也防止用 Alpha 冒充未授权的 production rollout | 2026-09-01 |
| KD-13 | `thread/realtime/*` 从 raw-host 总类中只切出两个具名 `experimental_opt_in` consumer；F195 单写 capture/session/transcript，F306 只写 Codex transport/exact binding/reply handoff | operator 有明确用户旅程，但不授权任意 Realtime、第二套 store 或静默采集；client-managed handoff 保持 raw-host fail-closed | 2026-09-06 |

## Review Gate

- **Command Thread**：只审批 scope、依赖、Phase 启停与 landed evidence；不承担代码 author/reviewer 身份。每个 execution thread 以 `final-only` 自主走完实现、targeted self-check、非作者 review 与 merge，再回报一次。
- **Kickoff**：复用 Opus 5 对同一事实基线与架构边界的审查；本提交只把其 blocking corrections 和 operator 决策落为 canonical spec，不重复召 reviewer。
- **Phase A**：协议/参数确定契约，targeted schema/request tests + 一个非作者 exact-HEAD review。
- **Phase B**：权限、持久化、restart 与用户交互跨域，必须完成 Architecture + Experience Design Gate，并由非作者审 approval/authorization contract。
- **Phase C**：先以本 discussion + `bubble-pipeline` cell 为 Architecture Design Gate 输入；实现必须证明 typed semantic union、单一 registry/projector、历史 payload fail-closed 和非 Codex adapter negative fixtures，再按实际 diff 选择非作者 reviewer。
- **Phase D**：按实际代码 diff 的行为/数据/安全/契约风险选择 reviewer；真实用户 surface 合入后走 Alpha UAT。
