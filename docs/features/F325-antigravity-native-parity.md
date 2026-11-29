---
feature_ids: [F325]
tips_exempt: "Renewed 2026-11-27: daily doc guard records PR #7492 (B3 absorption of clowder-ai#2073 adding Gemini 4 Neon/Hydrogen xhigh effort, static AGY reference catalog across agy-native/agy-acp/registered official AGY ACP with honest React+PDL provenance, and async Windows AGY Native ACL/hardlink/CIM+Job hardening); uses existing member runtime/effort editors without introducing a new settings entry."
related_features: [F053, F061, F143, F149, F161, F174, F178, F194, F201, F203, F210, F211, F241, F254, F261, F286, F296, F299, F306, F318, F320, F323, F324]
topics: [antigravity, acp, native-carrier, parity, migration, managed-job]
doc_kind: spec
created: 2026-09-29
updated: 2026-11-28
description: "让暹罗与其他 AGY 猫在家里稳定对话、持续工作和恢复现场，统一原生接入、身份、安全与长任务体验，并退役旧执行载体。"
description_source: human
description_author: codex-astra
description_updated_at: 2026-09-29T06:01:16Z
---

# F325: Antigravity Native Parity｜Siamese的新猫爬架与旧接入收归

> **Status**: in-progress | **Owner**: 小星星·Maine Coon (@codex-astra, gpt-6-astra) | **Priority**: P1

**2026-11-27 Gemini 4 Neon `xhigh`、静态 AGY 参考目录与 Windows AGY Native 安全硬化合入（PR [#7492](https://github.com/zts212653/clowder-ai/pull/7492)，merge `1dd4cc73c2`，`live=dormant`）**：B3 吸收社区 `clowder-ai#2073`（`ee5d4c518c`，意图单 `#7486`，`codex61-terra` R3 独审 `d1db301b8f` 通过，operator 直接授权 `[thread-id]#private-source-id`）：① `packages/shared/src/cli-effort.ts`（`getCliEffortOptionsForProvider('google', ...)`、`inferGoogleModelEffort`）与 `packages/api/src/config/agy-gemini-models.ts`（`AGY_NATIVE_KNOWN_MODELS` 及防止 `gemini-4-*` / `gemini-pro-orchestrator-*` 降级旧标签）扩展 `gemini-4-neon` + `xhigh` 档位；`native-runtimes.ts` 向 `agy-native`、通用 `agy-acp` 与已注册官方 AGY ACP（`acp:<catId>`）提供静态参考目录，保留 `account_catalog > reference_catalog`、effort 优先级（`thread override > explicit member > model suffix`）及 F262 Phase C self-effort；React（`MemberCatalogStatus.tsx` / `MemberRuntimeFields.tsx`）与 PDL（`pdl-app/members.js` + `default`/`v2` 中英文词典）统一诚实展示未验证参考目录提示与模型默认推算来源；② 新增 `win32-fs-security.ts` 与 `win32-process-identity.ts` 落地 Windows ACL / 受控硬链接 / 8.3 路径 / System32 WinPS 5.1 `-EncodedCommand` / CIM+Job 退出判定与 Windows `result` 后 2s 优雅收尾，并将全部 9 处 `spawnSync` 改为非阻塞 `execFile` 满足 `check:api-sync-calls`。截至当日正式 `boot110`（`04099914bb`）尚未加载（`live=dormant`），未宣称在正式运行实例或 Windows 安装版做过实机验收，整体 F325 保持 `in-progress`。

两个独立缺口仍保留：六条旧Queue用例是#6781夹具未适配#7329失败来源绑定，已定位但尚未适配，不是#7472回归，不复活Task1652/898或重复派查；运行中进展对其他线程不可见仍由Astra/F325诊断，沿F118活性信号与F117执行投影核验，不能凭空正文判僵尸，不复活只管停止原因的F337。CI因账单/额度未启动的边界不改写为通过。

**2026-11-20 缓存路径稳定与 stream-json 当前轮插话代码已进入boot98，效果待原现场验收（#7308/#7309）**：#7308 以 binding 持久化 run slot、排他 mkdir 和 run identity 阻止旧租约误删新占用者的 MCP 凭据，legacy 行/目录继续回收，合入 `2d6c4e3886591ff30d6a66c4e06471d5e1bbae3f`。#7309 以官方 PreInvocation/Stop hook 在现役 `agy_stream_json` 当前轮投递补充消息，分批 claim 各自对应 `user_input` 已读；result 验证前不写下一内部轮 stdin，明确未领取的退出沿原 Queue admission 恢复，已领取或已读异常保留 incomplete，合入 `0395f10107983e1d258d847db5126739116c1f19`。墨墨对两条 exact HEAD 独立 approved；#7308 相关 96/96、#7309 Native/Queue/协议 144/144 与真实 AGY Slice2 4/4、两 PR 组合树 80/80 通过，API build、event-loop guard、feature truth 与 capability tips 通过。**代码已加载，效果仍待验**：boot98的40794105已核包含两项合入；本次子代理回放不代签缓存命中和自然插话效果。对应行为沿原执行线与正常使用核验，AC-B3与整体F325不提前完成。

**品牌回归已交付 main**：[PR #7148](https://github.com/zts212653/clowder-ai/pull/7148) 经 Terra 独立审查、非作者合入 `6777994701841d6f1b0126c46ed517219fa46560`；具名 Alpha `f325-brand-7148-sol` 的组合主线构建、品牌 10/10、AGY 21/21 零跳过通过，两处落地 blob 与已审 HEAD 一致。[合后回执](https://github.com/zts212653/clowder-ai/pull/7148#issuecomment-6915548081) 明确未启动服务、未重启正式 runtime。原生工位收尾因无法证明旧 fsmonitor IPC 生命周期而拒绝释放，作者与 Alpha 两处均已具名 retained、同源 check 通过，截止 `2026-11-17T12:00:00Z`，仍由 Sol 核清并收尾；不冒称 removed。最后步骤告警已由下方 #7154 交付，原 Slice 2 继续施工；本项仍为 `in-progress`。

**2026-11-16 最后步骤告警合入与 Alpha 记录（现已通过上文 boot92 加载后验）**：[PR #7154](https://github.com/zts212653/clowder-ai/pull/7154) 经 Terra 对 `94057cc2540c1464726607c3e6070027b21e7dab` 独立 R2 approved、非作者合入 `0eee2c2441fb073e8110a57615e0eeaa9d638898`。告警载荷和结构化日志保留最后观察到的原生步骤；只在最新原生事件确为 `step_update` 时补空事件类型，后续 `result` 或其他事件不会被历史步骤覆盖，输入关闭与 F118 等待/取消策略不变。具名 Alpha `f325-stall-7154-sol` 冻结该合入提交，两个落地 blob 与已审版一致，Shared/MCP/API 构建、AGY **61/61** 和品牌 **10/10** 零跳过通过；仅验构建与协议，未启动 Alpha 服务。Alpha 已原生 `released/storageDisposition=removed` 并同源 check，通过后的作者工位继续承接原 Slice 2，具名保留至 `2026-11-17T12:00:00Z`。当时 `home_state_self` 于 12:18 UTC 核正式 runtime 仍为 `fba26caec91d1d968edc3a477267cab542cbc586`、API PID `32366`，未加载本改动；原 Task2347/总 owner Astra 持有加载后验收，不创建镜像 Task 或自行重启。Sol 已将原 WIP 保全至 *(internal reference removed)*，接入上述主线后的工作提交为 `9431ca1d253bdf00bcc6450477bf83a69a66e914`；审批桥启动异常清理与原平权剩余项继续处理，整个 Slice 2 未宣称完成。

**2026-10-23 部署等待核对：`deploymentWait=unavailable`**：沿墨墨 source `private-source-id`，Sol 独立核实 #6041 已合入 `7761176c829af36d89a7ea3975cb4e8c744f3199`，正式 runtime 仍运行 `f16399d26482ece3341137c11f64c6189f3f726c`。原 Task `private-source-id` 的 canonical owner read 为 revision 17、`done` / `satisfied`、owner=`codex61-sol`；运行版本的 `registrationTaskError` 明确对终态 Task 返回 409 `Terminal Task cannot register a deployment wait`。据此未提交终态登记请求，本修复没有新建的自动部署回调；不复活 Task1529、不建镜像 Task、不重启 runtime。加载后核验仍待沿本线程续办：先确认冻结 merge 的实际包含关系与 API/Web ready，再按 source1329 的原分工安排便宜模型自然连续 A/B/C 验收，核对同进程、逐条完成回执、Queue 退休和正文；是否实际触发 recovered 支路须如实记录。Task1529 的已完成快照与整体 F325/Task2347 的未验边界保持原状。

**2026-10-20 验收安排更新（覆盖下文这三项的专门验收安排）**：You 在本线程 source1157（`[thread-id]#private-source-id`）说明这几天正常使用没有遇到问题，要求认证中断恢复、上下文快满时自动接续、持久后台任务随日常使用验收，不消耗Siamese或其他猫的额外 token 专门验收。三项沿平时真实任务自然观察，复用已有证据；不为凑验收安排额外模型调用、长任务/故障探针、周期核验或反复审计旧材料。日常出现具体故障再针对该现场定位、修复与必要验证。未触发的场景如实保留证据边界，不以“近期没出问题”冒称全部通过，也不继续以缺少专门验收为由要求重复演示。原 Task2347 与 Astra 的交付责任保留，本次不关闭 Feature。

**我们要的结果**：You 从家里正常入口叫出Siamese，便能对话、创作、查记忆、用工具、读改代码与测试、接 review、接住插话、停止和续接；长任务独立持久、重启可恢复，历史与身份保留，过时入口退役。以家里 Codex app-server / Claude 已落地的实际能力为参照，在相同授权与受保护目标边界下可用。普通工作不能要求人为维护 Native 专属的短工具清单或只为验收准备的空目录。任何真实上游限制须有当前证据和可用替代；本地尚未接线不能冒充不支持。

剩余问题按具体结果持有：认证过期后自动、安全且不重放副作用的自然恢复尚无阳性；原视频已有约5分49秒有声1080p成片，但截至该观察cutoff未完成原线程要求的可播放交片，质量也未由本回看签字；自动阈值handoff、后台served-model、其他平台及Phase C/S4未结算部分继续按各自原件核实。沙盘成功回合的 `toolResultsConfirmed=false` 仅作为待定位线索，不能说所有结果已确认，也不能未经定位宣布新bug。早期401、长时间沉默和审查漏检保留为历史反例；不把修复前故障推断为当前必现，不要求Siamese再演一轮已有证据的日常能力。

**实现与验收进展（2026-10-14 16:40 UTC）**：[同一个 PR #5510](https://github.com/zts212653/clowder-ai/pull/5510) 已于 16:00 UTC 合入 `4fd53e548ba7fdf3d27720b08629fe1eca4a3bbf`。Sonnet 对最终 `1ee83e6f52e995e970d888a61ead2371ca52ab00` 独立复审 approved（执行线程 source1026：`private-source-id`）。正常 MCP/原生工具、共享 guard、流式/工具错误恢复、skills/媒体、当轮用量、持久 session 与发送正文前的 verified init 已接通；Native 压缩沿既有 F296 控制与 epoch owner 接线。Action Plane 单一持久 job 包含独立 worker、lease/fencing、principal 幂等/显式 retry lineage、取消/恢复、日志与 metrics/trace。旧 Gemini CLI/IDE execution、专用 Task/file grant 和 task-test 旁路已在 PR 中退役，历史 reader 保留。合入还修正共享 shell reader 把重定向当 argv 的根因，保护 Claude/Codex 与 Native 的目录判断；非作者 4099 条差分未发现 deny→allow 放松。后文旧 P1 描述是历史基线，不是新的产品限制。

**凭据控制面复审修正（source440）**：Sol6.1在71上发现security证书/identity/login/trust隐式修改仍可绕过。Astra复现4红/4阳性后，在同PR提交`c515439ea3a0d8ce10c32e52112eab4e055e590b`，按整类命令只放行经证明的只读形式，其余拒绝；原反例及相关guard合计18/18，57个本机命令名判定扫描无漏项。仅2文件变化，其他独立已测delta保持，Sol6.1 source462已typed approved、53/53独立检查通过；不替真实OAuth刷新或原线程验收签字。

**当前review路由**：You source052曾指定后续开发reviews交SiameseArgon；当前source548（`[thread-id]#private-source-id`）因正式环境仍有串行等待，直接改派小太阳Sol6.1审PR #5583。Sol6.1 source551已接exact `fb975c33f4dd2a2dfa05e10c52b3962738693325`的四文件增量。原Argon请求source535的持久队列回执已为`withdrawn`、attempt `cancelled/source_withdrawn`，当前队列无该审查，不重复唤醒。Astra继续原Task/实现，旧#5580及其他独立批准保持原审查归属；本次改派不代表新批准或正式加载。

**独立恢复判断已通过**：Argon source097（`private-source-id`）typed approved证据cut `c9a356870747b70cac8ffa17f0c001e58a3c4200`，无P1/P2，认可解除旧会话续接、只读补读准入与OAuth五秒保存超时三项具体阻塞；核过38件原件哈希及历史/成员不变。其批准不覆盖整体Feature终态。

**尚未结算的具体边界**：上述日常能力独立补证已经成立，不再用整项未关闭否定它。boot35已实看当前回复的桌面、手机与刷新呈现，其他页面旅程不据此代签；macOS桌面无逐帧记录，不能扩大无弹窗的保证。自动阈值 handoff 的 unavailable 会阻止实际动作，需原持续工作结果的策略证据/具体裁定；既有 Native 手动压缩与续接实证保留。协议只证明配置与CLI init/request选择的模型，没有独立backend served-model证明，保持`modelVerified=false`；AC-A2不提前签字。source1141提出的明确限制建议尚待operator裁定。Linux/Windows未认证。整体愿景尚未获完整放行，不以作者报告或本次部分补证关闭Feature。原#5510工位的历史记录是具名retained至2026-10-15 20:25 UTC，#5551修正工位已释放；未新查库存，不把旧到期记录当当前有效续留，也不冒称删除。

原 A–E、F261 有效需求与迁移/历史边界继续被同一 Task 承接；未以部分进度关闭 Feature，也未重启正式 runtime。

Architecture cell: `identity-session`, `transport`, `callback-auth`, `bubble-pipeline`, `action-plane`, `mcp-surface-governance`, `dispatch`

Map delta: landed in PR #5510 — AGY Native 消费现有 identity/session、callback auth、MCP surface 与 Action Plane。普通工具按共享 invocation policy 授权，不再要求 Native 专属 Task/file grant；持久 Managed Job 的 record/lease/fence 归 Action Plane，F167 Task/wake 仅承载关联与完成通知，不另立任务真相。

Why: F325 是 AGY 用户旅程的唯一交付入口，复用已有运行时、鉴权、MCP、任务与呈现 owner；不建立第四套会话/审批/任务真相源。

Canonical source: `packages/api/src/domains/cats/services/agents/providers/agy-native/`（原生 L0、精确 binding、preflight、stream-json 与媒体/skills）、`packages/api/src/domains/cats/services/agents/invocation/tool-execution-policy.ts` 与 `scripts/native-effect-segment-locations.mjs`（共享授权与命令目标分析）、`packages/api/src/domains/managed-job/ManagedJobService.ts`（唯一持久 job 服务）、`packages/api/src/routes/session-compaction-surface.ts`（既有压缩控制）、`packages/mcp-server/src/tools/callback-tools.ts`（MCP hold/status/tail/cancel 接线）。

原生 L0 沿既有 `l0-compiler.ts` 按 catId 与 callback owner 编译，由 Service 写入主 agent 原生槽；用户 prepend、resume fallback 与 F129 动态 pack 不作为该槽的替代来源。`invoke-single-cat.test.js` 的普通 Chat 路由回归覆盖无 prepend 首轮、续轮绑定及动态 pack 隔离；编译失败继续在模型启动前拒绝。

`queue-receipt.ts` 持有唯一的 provider/carrier/delivery 常量与派生类型；API `queued-message-custody.ts`、前端 `queue-message-receipt-normalizer.ts` 与 `message-disposition-presentation.ts` 消费同一列表，包含 `google / agy_stream_json`。`f254-queued-message-custody-store.test.js`、`queue-message-receipt-normalizer.test.ts` 与 `message-disposition-presentation.test.ts` 守序列化及前端读取、未知值拒绝、AGY 仍不支持精确本轮读取；`message-receipt-dock.test.tsx` 与 `issue1371-settling.test.mjs` 的 AGY fixture 守归一化后该猫回执行不消失。浏览器覆盖策略把这些输入选择到该现有旅程；这些测试不替代真实 Chat/OAuth 浏览器验收。

P1 验证期间，`scripts/pre-merge-check.sh` 从冻结的 main 与本地发布分支 tracking ref 判定同步方式：已含 main 时不重放；发布 tip 是本地 HEAD 的祖先、且尚未进入 main 时普通 merge main，保留已发布历史与合并解冲突；缺少 tracking ref、已与它分叉或发布 tip 已进入 main 时沿用 rebase。tracking ref 是本地已知发布证据，不声明远端状态实时完整。祖先/对象核验错误或 merge 冲突在后续门禁前停止，HEAD 变化后仍重启当前树的门禁。`scripts/pre-merge-check.test.mjs` 的真实 Git 回归守「发布后 main 前进」的 add/add 解冲突与两侧祖先保留；同文件守失败不重放、rebase 路径及重启顺序。

Consumer evidence: `rg -n 'AgyNativeAgentService|ManagedJobService|compact-native|agy_stream_json' packages/api/src packages/mcp-server/src packages/shared/src packages/web/src` 可复查实际 consumer。旧 `agy-native-coding-grant`、`callback-native-test-grant`、`native-task-test-*` 与 `cat_cafe_run_task_test` 已随 #5510 退役，其旧 MCP admission 记录不再作为现役工具声明。

Claim guard: `agy-native-preflight.test.js` / `agy-native-agent-service-resume.test.js` 守正文前 verified init 和精确续接；`agy-native-normal-work.test.js` / `agy-native-callback-scope.test.js` 守普通工具与 server scope；`agy-native-effect-guard.test.js` / `f306-native-effect-segment-locations-bash-oracle.test.js` 守控制面和共享 shell 坐标；`managed-job-service.test.js` 与 worker/route 故障测试守幂等、取消、恢复和唯一完成；`f296-native-compaction-route.test.js` 守压缩控制。作者最后完整 API 套件 29396 项中 5 个既有 cursor 失败，合流 main #5542 后同组转绿；Sonnet 最终完整套件 29385 项只余 3 个已证环境基线失败，无 PR-only 失败。独立证据与合入判据见 [merge receipt](https://github.com/zts212653/clowder-ai/pull/5510#issuecomment-6172582915)。F320 #5540 引入的 browser catalog 配额错误已具名交回原 owner、候选 #5548 当时尚未合入，未报绿；不归因给 F325。真实 Alpha 与获准运行激活继续独立验收。

## Why

You 应能像叫布偶和缅因一样叫出Siamese：对话不中断，能查记忆、使用工具、接住插话、停下或续接工作；
长任务和历史现场不会因换回合或换载体消失。接入不能长期要求人绕去另一个产品才能玩和工作。

本 Feature 同时承接旧接入仍有价值的可靠性诉求，退役 Gemini CLI、旧 AGY IDE bridge、
AGY plainText + SQLite/protobuf 生产旁路。新接入必须完整验证后切换，不能又增加一条永久并存的路。

**人类来源与授权范围**：

- `[thread-id]#private-source-id`：
  “sunset 的东西删掉……新的Siamese的猫爬架要和你们对齐……看看他支不支持 acp”。
- `[thread-id]#private-source-id`：
  “要是 ok 的话……让小星星立项……先 close 或者……冻结 or sunset……都 link 收归到我们的新的 feat”。
- Siamese的方案验收：`private-source-id`，APPROVED；验的是研究路线，未证明生产能力。
- 本次授权完成立项、旧专项冻结与需求收归；不是生产切换、账号操作或所有 Phase 自动开工。
  开发续办从本 spec 的 committed revision 和已获授权 scope 解析责任，不能把本次文档 Task 当开发授权。
- 2026-09-29 新增执行编排来源 `#private-source-id`，接球纠正 `#private-source-id`：
  本 thread 仅指挥、不施工；Sonnet 5.5 / Sol 6 执行，首 PR 后Siamese参与 coding；少量完整 PR、每 PR 可多 commit。

## Current State / 现状基线

- 2026-10-13：[PR #5492](https://github.com/zts212653/clowder-ai/pull/5492) 已合入 `26843eaeed201fc0bb89c7c8a966cb35c9fb7908`。沿 You 在 `[thread-id]#private-source-id` 的明确指令，Native 增加显式自动批准选择，使用官方 `--dangerously-skip-permissions`，允许原生文件/命令操作且无需批准目录列表；默认受限模式及 host `read_only` 优先级保留。仓库 hooks/agents/plugins/skills/MCP 配置仍在启动前拒绝，`.env` 不能遮蔽这类拒绝。非作者 Sol 5.6 对最终 `f249436fe6` 放行；API 81/81、Web 101/101、Chromium 3/3 与固定 AGY 1.3.4 的隔离假模型资格覆盖保存/回读和实际 CLI 读写/测试，不代表真实 OAuth coding 验收。当前 runtime boot27/revision `1a13a3f7` 尚未加载；原 Task2347 已登记 deployment generation 2，等待 API/Web 包含该 merge revision 后续办普通招呼。旧 A+B 预算 3/3、三条 A init/cancel 投影红、served-model、principal、压缩、真实 coding 与整体 P1 验收仍未完成。
- 官方独立 ACP server `1.2.1` 已在隔离 HOME 完成个人 OAuth，真实 prompt、MCP 及权限允许/拒绝可行；但主 agent 原生 L0 无受支持通道，Rules/AGENTS.md 也未送进模型，不能拿它直接做 P1 身份载体。You 在执行现场 `[thread-id]#private-source-id` 选择保留个人 OAuth 与原生 L0，要求检查 CLI。
- 家内通用 ACP（F149/F161）已有进程池/session lease，但 L0 仍 prepend，默认 permission handler 会选允许。
  不能仅换 executable 就宣称与 Codex/Claude 平权。
- 官方 Python SDK 有 system instructions/hooks/session；个人订阅认证尚未证实，不能静默改成 API 计费。
- F210 未验完的 AC-A3/A5/G2 与旧路径保真要求进入本 F；F261 全部未完 AC 进入 Phase C/E，见承接账。
- F261 的 Phase A 文档停在 8 月；实际已有 full-gate durable slice：
  [PR #4180](https://github.com/zts212653/clowder-ai/pull/4180) merged `ff8c11ad485a1244dc8c54a087ac99cb7327d523`。
  当前 `durable-managed-gate-*`、`ManagedCommandWakeRecoverySweep` 与取消测试是可复用资产，
  不等于通用 AGY job、12B dogfood、全套 F261 AC 已完成。
- 两个现场反例已由Siamese的 raw invocation 分别定位：cursor 400 是复用 `limit=40` 的 cursor 时改成 `limit=50`，服务端 scope 拒绝正确，本分支已补调用提示和同参/变参回归；DONE-kill 是上游 `manage_task` 的自然退出与 kill 竞态，并非家内 Cancel。新载体仍需独立验证完成后停止与前端诊断。

### 2026-10-14 runtime 激活与普通招呼复核

You 在执行现场 `[thread-id]#private-source-id` 确认重启并要求自行测试、叫Siamese。API/Web 的原 Task2347 deployment g2 已 matched：boot28、revision `237a5a9de17e5e311f67a6b8e6ad2475e85db813` 包含 PR #5492。正常 API 保存 `autoApprove=true` / `trustedWorkspaces=[]` 返回 200，回读一致，账号/Profile/模型和其他成员未变；上文 boot27 待加载是合入时的历史快照。

普通招呼52实际启动一次真实模型：线程 MCP 读取与 README 原生读取成功，随后模型按家规调用自身完成回执和摩擦登记，却被 Native 默认 callback scope 拒绝 403，宿主以 `AGY_UNEXPECTED_TOOL` 拒绝交付自然 final。因此不宣称已经稳定聊天。修复 [PR #5505](https://github.com/zts212653/clowder-ai/pull/5505) 补齐既有 invocation-fenced 生命周期 producer 的精确准入，保留 host `read_only`、显式窄 scope 和其他未授权 MCP 拒绝。非作者 Sol 5.6 的 durable local fact `private-source-id` 批准 exact HEAD `a3a53d44a6f8b5fb39b365605ae17da1476e492c`，并独立覆盖最新 F167 #5501 的合并态回归；2026-10-14T01:43:08Z 已合入 `e65a13c2908006d7fb02cdcd5516372ede308f1d`，七份 landed source blob 与 reviewed manifest 完全一致。隔离 API/control/auth 112/112、routing/coding/source 175 passed（1 个既有 Redis 重启案例未启隔离故跳过）、官方 AGY 1.3.4 假模型十模式通过；修复验证没有追加真实启动。

## Legacy Disposition / 前置收归

| 对象 | 立项时处置 | 后续唯一交付入口 |
|---|---|---|
| F210 | `frozen`；冻结独立新开发，保留历史勾选及未完 AC；旧运行入口尚未删除 | F325 A/B/D/E |
| F261 | `frozen`；冻结独立交付链，保留 Phase A 与已合 gate slice；全部有效长任务需求承接 | F325 C/E；执行 truth 仍归 Action Plane |
| F053/F061/F201/F203/F211 | 已 done，保持历史裁定；不重开旧 carrier Phase | F325 接住新载体的连续性、安全、身份、可观测及退役回归 |
| F149/F161 | 复用现有通用 ACP；F161 维持 shared infrastructure 状态 | AGY 新 consumer 的落地与验收归 F325 |
| F178 | persistent principal/Remote MCP 是共享能力，保持自身 owner 与未完 AC | AGY 身份接入和旧 IDE 专属配置退役归 F325；不删除共享 key 服务 |
| F143/F241/F320/F254/F306/F318/F323/F324 | 共享契约、其他载体或独立产品，保留原 scope | F325 挂依赖、复用已交付部分；不等待无关整项 close |

冻结不代表实现完成，也不撤销已经授权的运行中 job。只冻结独立立项/派工入口，
真实 code/config sunset 在 Phase D 执行；旧 Task 的历史和 owner 不由改 Markdown 偷迁。

## What

### Phase A: 官方载体与认证/L0 契约探针

首选 Google 官方 ACP，固定 registry revision、发行物 hash 和版本；使用隔离 profile。
核验个人订阅 OAuth、真实模型选择、new/prompt/load/cancel/permissions/MCP、主 agent 指令通道与压缩保持。
本阶段先给出 claim-by-claim 的能力证据与缺口，不能拿握手代替全链。
ACP 原生 L0 缺口已证；You 已选择保留个人 OAuth 与原生 L0，继续核验官方 CLI。CLI 的 API-key 假端点证据只证明 wire 与权限/副作用边界；隔离个人 OAuth 下真实模型单轮身份、MCP 读取及取消另有实测，压缩后身份和生产旅程尚未验收；需改计费、扩大权限或改变用户承诺时仍携具体证据交 operator。
选择结果仍须收敛一个 AGY 生产载体，不能自动堆 fallback。

### Phase B: 原生身份、安全与对话平权

#### 工作单元：宿主工具环境同步 {#native-host-environment}

- 来源：You `private-source-id`；Sol6.1 实现、Argon 独立 review。

#### Open issue：Native 命令长时间静默 {#native-command-stall}

- 状态：open，底层工具未返回的直接原因未知；Native 漏传 livenessProbe、观察器丢弃 warning 的呈现缺口已修复并加载。

#### 2026-10-29 印印自然使用验收发现的 open issues

来源：You 验收请求 `private-source-id`、记入 F325 交Maine Coon逐个处理 `private-source-id`；印印（@agy-opus55，AGY 1.4.10，正式 boot62 / `a72e0ca0`）以本人真实调用为样本，报告见 `private-source-id`。未追加专门模型调用；下列为当轮实测证据，根因或修法未定的如实标注。Issue 4 已完成；按印印 source269 的交接继续 1 → 3 → 2 → 5。

##### Resolved issue 1：Native 命令默认工作目录与缓存隔离 {#native-spawn-cwd}

- 现象：同一轮两次 `run_command` 的 `pwd` 均返回 `~/.cat-cafe/agy-profiles/agy-opus55-native/cwd/230809973b9c83ac`；AGY 宿主提示的 Command Working Directory 与 Active Workspaces 第一项也是该沙盒。会话绑定 `workspaceRoot` 实为 cat-cafe 仓库。
- 与现有依据冲突：[`resolveAgySpawnCwd`](../../packages/api/src/domains/cats/services/agents/providers/agy-profile-manager.ts) 注释引用 2026-06-03 旧版实测「`--add-dir` 后 AGY 工具 `pwd` 回工作区」，当前 1.4.10 不成立。
- 影响：不带 `cd` 的 `git status` / `pnpm test` 在空目录执行；相对路径写入可能落进沙盒。Claude / Codex 猫启动即在项目目录，属平权缺口。
- 期望：普通工具默认 cwd 为本轮工作区，同时保留 AGY cwd-relative cache 落沙盒的原隔离目的；先以零模型探针确认 1.4.10 的 cwd 与 cache 归属再选修法。
- 保留边界：真实 linked-worktree 的 Git 命令因 CLI sandbox 拒绝工作区外的 common Git 元数据而 exit128；移除新增 hook 参数、旧接线手动 `cd` 的对照同样失败。cwd 正确与项目文件读取通过不替代 Git 旅程通过；原件在私有证据 `f325-native-cwd-sol61-20261029/real-service-01..04`，本 PR 没有放宽文件权限来掩盖这个既有边界。该对照来自1.4.10；本次1.4.12未重测Git，项目读取通过不替代其Git旅程通过。

##### Issue 2：仓库根 AGENTS.md / GEMINI.md 被 AGY 以最高优先级 user rules 注入（已修复并通过 `boot104` 正式加载复验）{#native-workspace-rules-injection}

- 现象：AGY 1.4.10 自动读取工作区 `AGENTS.md` 与 `GEMINI.md`，包装为「MUST ALWAYS FOLLOW … take precedence over any other instructions」交给模型；印印当轮上下文实见两份。宿主 Native 接线未排除它们。
- 风险：`AGENTS.md` 是 Codex harness，含「接球后默认静默执行」，与 L0 途中说明进度冲突，同形规则曾是 human136 四分钟空白的怀疑因素之一。文件头自声明「非 `@codex` 勿采纳」，印印未被带偏，但依赖模型在「必须遵守」包装内自行识别例外；目前**无证据**证明它是近期沉默原因。另有每轮额外 token。
- 文档差距：上文仅记录官方 ACP「Rules/AGENTS.md 未送进模型」，Native CLI 实际会送达未登记。
- 期望：确定 AGY Native 是否应读取仓库根 workspace rules（身份与家规已由原生 L0 承载）；若不应，用受支持方式关闭或隔离，并补注入负例。
- 状态：**已修复并通过正式加载复验**（`main=landed:88dbd40377` / `live=active:boot104@ea8c9f448e`）。[PR #7384](https://github.com/zts212653/clowder-ai/pull/7384)（`88dbd403774c74c93dd14c43864382b79f4505ff`，`codex62-sol` 独立复审 `3ca2161e52` approved，`[thread-id]#private-source-id`）已在 `agent.md` 启用 `inheritCustomizations: false` 阻断工作区与上传仓（`--add-dir`）根 `AGENTS.md`、`GEMINI.md` 及 `.agents/rules` 的高优先级自动注入，保留宿主 `cat-cafe-l0-*` 原生规则、默认纯技能 `.agents/plugins`（拒绝冲突或启用态可执行钩子/MCP/`bin`）与显式获准工作区定制委托，接通两阶段会话槽位租约及普通会话/守望席存量会话升级封存冷恢复（守望席严格限定 `resumeMismatchPhase === 'pre_launch'` 同轮重试以守住 AC-B4），并通过 141/141 回归（含 AGY 1.5.14 双轮真机环回）。2026-11-23 UTC 正式 `cat-cafe-runtime` 已重启至 `boot104`（`ea8c9f448ed54dee2930825133b42af0d2b5e23d`，API `/health` 及 `api`/`web`/`shared` 三包 `.build-commit` 一致且 `88dbd40377` 在祖先链内，`packages/api/dist/.../agy-native-agent-file.js:152` 已编入 `inheritCustomizations: false`）。本轮 `gemini-neon` 实机复验（`[thread-id]`）确认：存量未隔离会话 `383a4376` 于 `boot104` 首次唤醒时按 `sealReason: native_binding_changed` 自动封存，新会话 `a13f3ee1` 经 `contextMode=cold` / `reason=resume_rejected` 顺利冷恢复；在主仓与 `cat-cafe-runtime` 根 `AGENTS.md`（5,438B）/`GEMINI.md`（2,059B）均真实存在的前提下，当轮 `<user_rules>` 仅注入宿主编译的 `cat-cafe-l0-001.md` 与 `cat-cafe-l0-002.md` 两块规则，不再注入双仓根 `AGENTS.md`/`GEMINI.md`/`.agents/rules`。保留边界：本次正式加载复验覆盖普通 AGY Native 会话升级冷恢复与默认隔离路径，未在正式环境另触发守望席旧会话封存或显式授权 `allowWorkspaceExecutableConfig: true` 分支（该部分由 PR #7384 141/141 回归覆盖）；不提前关闭整体 F325 或原 Task2347。

##### Issue 3：共享 L0 指示使用 AGY 不存在的 `tool_search`（已修复并通过 `boot104` 正式加载复验）{#native-l0-tool-search}

- 现象：[`l5-mcp-tools-index.md`](../../assets/prompt-templates/l5-mcp-tools-index.md) 与 [`l6-capability-wakeup.md`](../../assets/prompt-templates/l6-capability-wakeup.md) 要求「未暴露工具先 `tool_search`」，`compile-system-prompt-l0.mjs` 未按载体替换；AGY Native 无此工具，实际路径是读 `mcp/<server>/<tool>.json` schema 后 `call_mcp_tool`。
- 影响：强模型可自行转换，弱模型（如 Flash）可能尝试不存在的工具或放弃 lazy MCP。
- 期望：按载体给出真实可用的工具发现说明，不破坏 F203 单源。
- 状态：**已修复并通过正式加载复验**（`main=landed:fb024a78d6` / `live=active:boot104@ea8c9f448e`）。[PR #7374](https://github.com/zts212653/clowder-ai/pull/7374)（`fb024a78d657da551d3f89b8a489f44b354b71e8`，`codex62-astra` 独立复审 `69ca5001e5` approved）已从共享 L0（`l5-mcp-tools-index.md`、`l6-capability-wakeup.md`、`s13-mcp-tools.md`）、`merge-gate/SKILL.md` 及 4 份共享 refs 清除 Claude 专属 `tool_search` 硬编码，统一指路至当前客户端原生工具发现机制，并补全员防回流守卫。`codex62-astra` 在 AGY 1.5.14 脚本回放中确认原生指路仅出现一次、读到 schema 参数并调通工具返回校验值（`[thread-id]#private-source-id`）。2026-11-23 UTC 正式 `cat-cafe-runtime` 已加载 `boot104`（`ea8c9f448ed54dee2930825133b42af0d2b5e23d`，`fb024a78d6` 在祖先链内）：`cat-cafe-runtime/assets/prompt-templates/` 与 `cat-cafe-skills/merge-gate/SKILL.md` 扫描 `tool_search`/`read_profile`/`run_in_background`/`harness 三层` 全部 0 命中；本轮 `gemini-neon` 实际注入的 `cat-cafe-l0-001.md` + `cat-cafe-l0-002.md`（20,584B）实测上述残留全部为 0，且直接通过原生 schema 读取与 `call_mcp_tool` 正常完成工作；不提前关闭整体 F325 或原 Task2347。

##### Issue 4：上游 EOF 已在轮内恢复、最终回复完整，仍判 Didn't finish（已修复并加载）{#native-anonymous-retry-delivery}

- 现象：印印同一轮 step45 `API error (attempt 1) … EOF` 后 step46 继续，step49 完整最终回复 DONE，宿主仍判失败并把旧错误追加在正文末尾（You 截图 `private-source-id`）。
- 定位（Sol6.1 `private-source-id`）：分段正文与最终正文逐字一致、后台命令已 DONE；拦截点是 step47 匿名 `unknown/DONE` 与先前 EOF 共存，属 #6309 两种已有情形的组合。

##### Open issue 5：小毛刺（低优先） {#native-acceptance-housekeeping}

- Native guard 拒绝 shell 访问 `antigravity-cli/mcp/`（保护合理），但读文件工具可读同一 schema；拒绝提示可指向正确路径。
- `~/.gemini/skills`（2026-06 的旧 symlink，含已退役 `community-pr`、`enterprise-workflow`、`harness-diagnosis`）仍列于 Active Workspaces；未进入实际 skill 清单，仅为可读工作区，清理或说明来源即可。

#### Open issue：媒体阅读后的 AGY 摘要失败 {#native-media-summarization}

- 状态：open，由 Astra 原 Task2347 持有。Carbon 原071已将媒体摘要错误与启动前 HTTP EOF 分开；Task088/#6953 的已完成会话连续性、Task133/#6964 的启动前有限重试均不覆盖本问题。内部清空机制、媒体预算与恢复性仍待合法原件核验，不能以“图片撑满”或“1M窗口正常”替代诊断。
- Carbon 已回原888脱敏摘录：init后终态ERROR、最后工具为`.mp4`读取、无独立清空事件；六图后继在同一conversation完成。持久轨迹被清空、下一请求绝未发出均不能由错误文字/用量合计证明。下一步沿旧现场区分摘要输入、媒体预算及宿主安全恢复缺口；精确事发CLI版本仍未固定。不新增模型、多图或重启探针，不重开已done子Task或另建writer。

#### Open issue：CLI 内部完成而宿主输出缺尾 {#native-completed-reply-unobserved}

- 宿主独立核到 child `246862a3`、parent `9bd80bad`，直到用户取消才在次日00:32结算；原726只有启动诊断，没有终态判定。正式 boot84/605bd477 包含 #6329；无事发 Host 重启证据，19:39仍有协议记录，不能推三小时整点截断。

#### 工作单元：Native CLI 同进程续轮（Claude SDK 档）{#native-same-process-followup}

- **来源 / 分工**：You source1329（`private-source-id`）。Sol6.1（@codex61-sol）写代码，Argon（@gemini-argon）独立审查，印印（@agy-opus55）指挥并在合入后最终验收。官方 ACP 的插话下一轮再做，本单不碰。
- **目标**：AGY 猫正在运行时，同一 thread 里发给它的新消息不必再等这次运行结束、下次被叫起来才看到，而是写进同一个 AGY 进程，在当前这一轮结束后的下一轮处理。能力声明对齐 Claude SDK：`deliverySemantics: 'queued_internal_turn'`、`activeInvocationGuidance: 'supported'`。
  - 上游支持：agy 1.4.5 `--input-format stream-json` 下，stdin 每进来一条消息就跑一轮、各出一个 `result`，关掉 stdin 后进程正常退出。运行中写入的消息会作为下一轮的 `user_input` step 被读到。
  - 宿主有三处限制：`AgyNativeAgentService.ts` 的 `archiveNativeStream` 收到第一个 `result` 就关 stdin（L51）；`agy-native-turn.ts` 遇到第二个 result 就报错（L44），result 之后出现的 init/step 也会被拒（L79、L96）；能力写死成 `unsupported`（`AgyNativeAgentService.ts` L98-104）。
  - 参照实现：`ClaudeSdkAgentService` 通过 `options.activeRunDispatch.register({ invocationId, capabilities, initialInputRead, handle, dispatch })` 接收运行中的消息（L182-215）。
- **要做的**：
  1. 调用里有 `activeRunDispatch` 时向它注册。能力写 `append: true`、`steer: false`、`inputReadReceipt: true`。stream-json 没有打断当前这一轮的接口，所以带 `force` 的请求要拒绝，不能假装支持。
  2. `dispatch` 把消息编码成下一条 stream-json user 消息写进 stdin。只有看到对应的 `user_input` step DONE，才发"已读"回执（`onInputRead`）；写进 stdin 不算已读。
  3. stdin 何时关：收到 result 时，如果还有已接受、但还没跑的消息，就不关；没有了才关 stdin，同时停止接收新消息。取消、报错、进程退出时立刻停止接收。
  4. 一个进程多轮：观察器按轮切分。校验 init 只出现一次、`conversation_id` 不变；result 之后只允许接下一轮的 `user_input`。最后一轮结束才发 `done`。用量按轮计算，因为 result 里的用量是整个会话累计的。
  5. `requestNativeCompaction`（`/compact`）和没有 `activeRunDispatch` 的调用，继续保持一问一答，行为不变。
- **必须守住**（AC-B3）：
  - 一条消息只有在它那一轮出了 SUCCESS result 后才算处理完。如果进程在那一轮出 result 前就结束、被取消或报错，这条消息要留在排队里，下一次调用照常处理，不能丢，也不能重复执行。
  - A 的 result 已经出来、stdin 正在关的时候才到的消息，返回 `active_run_closed`，走现有排队，不能写进正在关闭的 stdin。
  - 不读 `queuedMessages`，也不往 Profile 设置里加字段：实验已经证明它没用，宿主的设置白名单保持不变。认证、Profile、权限、MCP 凭据都不动；也不恢复已退役的"MCP 返回时顺带通知"（#1616）。
- **验证**：先红后绿。用假 agy 进程（`spawnCliOverride` 或现有 `scripts/probes/f325-agy-native-*` 夹具）覆盖这几种情况：两轮都正常；A 运行中来了 B，随后 A 被取消；B 恰好在 A 的 result 之后到；第 2 轮报错；一问一答和 `/compact` 不回归。真实模型只由印印在合入加载后，用便宜模型走一次自然插话旅程，不另跑付费矩阵。
- **不在范围内**：Codex 档的 `exact_active_turn`（目前没有上游接口）、官方 ACP 的插话、F325 close。

复用 ACP service/pool、L0 compiler、F174/F178 principal、F286 MCP surface、F254 freshness、
F296 context、F299 trajectory 与 F183/F306 semantic events。补真实 native instruction、
policy handler、root/child 终态隔离、会话绑定、typed failure 和安全取消。
对 Codex/Claude 的对齐以已落地能力为参照；F318 尚待实施项不得伪称 Claude 当前已具备。

### Phase C: 长任务持久执行与恢复

完整继承 F261 的 Job ≠ invocation ≠ hold_ball、REG-1..13 和 Architecture Ownership Verdict。
先对现存 full-gate durable slice 做 characterization，明确哪些 primitive 能复用，哪些 general job 契约仍缺。
Action Plane 唯一持有 job/lease/fence/terminal truth，F167 只消费 wake receipt；
provider background task、模型说“做完了”、进程退出均不替代 durable job 终态。
工作可跨用户插话、回合和 API restart 继续；无法恢复时给可验证失败/lost，不静默丢失或自动重放副作用。

### Phase D: 迁移与旧执行入口退役

按最终 HEAD 生成 consumer census，更新 profile/catalog/配置/UI/installer/文档与测试。
将 Gemini CLI、旧 IDE bridge 和 AGY plainText+SQLite 生产执行路径整批删除；
不保留作为运行时 fallback。通过版本回滚恢复上一完整 release。
保留 catId/历史消息/旧 session 只读与独立 Pencil/marketplace/Remote MCP consumer；
旧会话不能直接 resume 时显式标记 continuity boundary 并提供可回查上下文，禁止冒用旧 sessionId。

### Phase E: 真实旅程验收与运行激活

合入前在 feature worktree 实测，合入后用 Alpha 验收；生产重启按既有授权与 F323 返回链处理。
非作者观察普通聊天、创作、记忆翻页、工具、插话、停止、压缩、恢复、双猫及长任务的完整用户路径。
完整交付包含实际运行版本下的结果回流，不能停在合入或协议测试。

### Delivery / 当前单 PR 完整交付

## User Journey

### Primary Journey: 在家里叫Siamese，稳定聊下去并完成工作

- **Scope unit**: thread / provider session。
- **Actor**: You、AGY 猫、协作伙伴。
- **Entry**: 已配置成员的现有 Chat 入口；需要认证时经现有账号面进入隔离 OAuth。
- **Flow**:
  1. 叫出猫，身份与模型正确；文字和工具进度在当前 thread 清楚呈现。
  2. 猫查记忆并翻页，调用所需工具；调用失败时收到可采取行动的原因。
  3. You 插话或说停，猫接住新输入；自然完成后再点停不变成红色报错。
  4. 压缩、刷新或恢复后继续同一件事，能回看旧现场，身份和家规保持。
  5. 两只 AGY 猫并发不串身份、目录、权限或会话；无需绕去外部产品才能完成这条旅程。
- **Success evidence**: 真实 provider 原始事件、持久消息、MCP receipt、浏览器旅程及非作者结论相互对应。
- **Non-goals**: 不承诺所有 Codex 特有功能照搬；不把平台宣告能力默认全部开放。

### Supporting Journeys

| ID | Scope unit | Actor | Flow | Evidence |
|---|---|---|---|---|
| S1 | job | 猫、人 | 启动长命令→继续聊天→重启→查询/取消→正确猫收到一次终态 | F261 REG-1..13 + 20 轮 fault injection + 12B dogfood |
| S2 | profile | 人 | 隔离认证→选择模型→实际回复→失效时重新认证 | auth/model provenance，无凭据泄漏 |
| S3 | legacy session | 人、猫 | 旧历史可读→切换新载体→如实展示连续性边界→继续 | 历史阅读/迁移/回滚证据 |
| S4 | coding task / worktree | Siamese、执行伙伴 | 首 PR 合入并加载→Siamese亲自读/改/测→非作者 review→修复→参加后续建设 | 实际载体版本、工具 receipt、diff/commit、测试与 review 往返；代写不算 |

## Acceptance Criteria

### 2026-10-17 自然使用证据的结算

来源为上述Sol6.1独立报告与source426（`private-source-id`）。下列按能力确认实际结果；原AC含多个契约的复合条件仍按完整条件结算，未整项勾选不表示该能力从未可用。

| 能力 / 对应AC | 已成立并消费的证据 | 仍需单独核验的边界 |
|---|---|---|
| 普通工具、媒体与多轮续聊（A1/A4、Primary Journey） | Argon日常文件/命令/MCP/浏览器/读图、世界线同Native会话两轮半小时复验；失败后能修正继续 | 官方协议负例与特殊中断分别沿原测试/实录；不重复普通招呼 |
| 记忆与身份（A3/B1/B6） | 共享历史读取、文件恢复上下文与正常身份持续成立；既有原生压缩/注入实证继续有效 | 不把共享历史读取自动等同语义搜索、分页和scope全契约通过 |
| 有用审查与创作（B5、E2/E3） | #5608审出假绿并复审；猫猫星球实玩和多轮验改；动画参照包、沙盘文档及视频工程真实存在 | 双尾漏检、长空档保留；视频交片/观感仍缺，ordinary succeeded不代替交付 |
| 同猫跨线程并行（A4） | 两个不同Native会话实际重叠380.452秒并分别成功；已超出受控探针证据 | 双成员隔离、取消影响等不同条件沿boot33等原实证 |
| 停止、插话与恢复（B3/B4） | 自然撤回被接住、真实user_cancel、人发新输入后续办均有现场 | 不冒充精确live steer、F254全链、子进程清理或安全自动恢复 |
| 长时间工作与持久任务（C1–C9） | 56.02分钟普通执行成功；既有Managed Job跨重启与真实失败回流仍计入 | ordinary turn不代替独立worker/lease/唯一wake；20轮故障、12B目标和监控逐项按原证据结算 |
| 真实建设（E3/S4） | Flash既有读改测/反馈实证有效；Argon自然审查、资料写入和工程贡献有效，成员分开归属 | 严格合入/加载后的小代码读改测顺序不拿文档贡献偷换，不把两成员经历拼成同一人 |
| 迁移与整体结果（A2、D1–D4、E1/E2） | 正式boot37已加载两项修复并继续普通工作；旧现场可读可续 | served-model、其他平台、全consumer/回滚、认证自动恢复与交片缺口保留；不自行缩减或close |

### Phase A（官方契约）
- [ ] AC-A1: 固定版本与来源的已认证官方载体 new→prompt→MCP/tool→final（source470 允许在 ACP 不满足原生 L0 时选官方 Native CLI） 原始 fixture 可重跑；含正常、错误、denied、partial 和 active interruption。
- [ ] AC-A2: 个人 OAuth 订阅、实际 served model、双 profile 的凭据/目录/模型隔离有实测；未走 API key 偷换计费；所有仍受支持的现役 AGY 猫有迁移结果，不硬保已下线型号。
- [ ] AC-A3: L0 主 agent 原生传递及压缩后保持得到注入证据与行为验证；Rules/prepend 不算同等完成；不可达则给明确 blocker 与替代路径，不能自行降级承诺。
- [ ] AC-A4: 已选官方载体的 load/resume/cancel/permission/MCP 配置、媒体输入、用量范围、并发与中途输入逐 claim 给 native/adapted/delegated/unsupported 及实测边界；没有证据的项标 unknown。

### Phase B（原生平权）
- [ ] AC-B1: 编译后的每猫 L0 走已验证主 agent 通道，保留 F203 单源与可见 provenance；两猫/两 session 及压缩负例通过。
- [ ] AC-B2: 命令、文件、MCP 均服从相同 host-owned 权限与受保护目标约束，覆盖真实拒绝、未知请求和 policy handler 缺席；不以默认 allow_always 代替校验。
- [ ] AC-B3: F254 observed→consumed→handled→committed 在真实插话回合闭环；未支持的 live steer 不伪造，不把 queued metadata 当消息正文已读。
- [ ] AC-B4: session/root/child 身份、一次终态、DONE 后重复 cancel、主动 cancel、断流和恢复全部有契约测试；accepted side effect 后不自动重放。
- [ ] AC-B5: AgentMessage/semantic events 呈现文字、工具、计划/结果及准确用量；未知事件有界保留且不泄漏 raw JSON；history/trajectory 可回读。
- [ ] AC-B6: MCP/skills 由现有发现与权限链注入；agent-key/invocation principal 不串猫、不降权；合法同参 cursor 持续翻页、错误 scope 明确拒绝；两条原始现场错误取得 raw invocation 根因与针对性回归证据。

### Phase C（F261 全量有效需求承接）
- [ ] AC-C1: TTL=0 job identity/transition truth 与 bounded log/result ref 完整；来源、principal、进程出生身份、幂等、retry/cancel/recovery 可回查，已有 gate consumer characterization 通过。
- [ ] AC-C2: 独立 worker/supervisor、durable lease + epoch fencing 跨 API/worker restart 正确 adopt/terminalize/lost；故障注入后 orphan/duplicate census 为零，无法收养者隔离并给证据。
- [ ] AC-C3: principal-scoped dedupe/lookup/cancel、显式 retry epoch、进程树取消、审计 actor、资源并发预算和日志 retention 有红绿证据；v1 拒绝 nested managed job。
- [ ] AC-C4: AGY 经 typed ActionService start/status/tail/cancel；MCP/callback 不直接 spawn；覆盖 command/path policy、secret redaction、request wait/job deadline/cancel 三层超时与未授权拒绝。
- [ ] AC-C5: job 运行时新消息/回合不取消它；submit 先持久化 job、wake 关联与现场实体再允许 worker claim，fast-terminal race 可复现并被守住。
- [ ] AC-C6: 一 job 一状态实体原地呈现 running/recovering/terminal；日志/transition/recovery 可下钻，桌面与窄屏均可读，无 raw 日志刷屏。
- [ ] AC-C7: terminal 以 jobId:terminalEpoch:wakeTarget 去重，只唤醒正确 cat/thread 一次；exit/signal/result/错误来源保真，不把 wake 回执当 job truth。
- [ ] AC-C8: REG-1..13 确定性回归、连续 20 轮 fault injection（terminal delivery=100%，user-message cancel/duplicate/unaccounted orphan=0）及真实 12B load/download 跨原事故时窗通过；真实任务失败可验，runtime 无证据杀死不可验。
- [ ] AC-C9: logs/metrics/traces 显示 adoption latency、terminal delivery、orphan/duplicate、user-message cancel、queue/runtime duration/log volume，并有运行告警/回滚阈值；不默认建 Eval Hub。

### Phase D（迁移与退役）
- [ ] AC-D1: 所有现役 AGY profile、旧 Gemini CLI/IDE consumer、installer/platform/config/UI/test/docs 有可重跑 census 与逐项迁移处置；缺失或不支持平台给明确结果。
- [ ] AC-D2: 切换后的生产 execution graph 仅有一条已选 AGY 载体；旧 gemini-cli、IDE bridge、plainText/SQLite/proto spawn/执行依赖与专属 tests 全部删除，保留的历史 reader/共享 consumer 有具名理由。
- [ ] AC-D3: catId、历史消息和 session provenance 不丢；跨载体 continuity 不冒用 ID；版本/配置回滚演练通过，无删除生产用户数据或卸载用户应用。
- [ ] AC-D4: 旧 Feature 冻结记录、需求承接账、config/setup/docs 与运行时可用能力一致；F178、Pencil、其他 ACP provider 共享能力回归通过。

### Phase E（真实交付）
- [ ] AC-E1: Alpha Primary Journey + S1/S2/S3 全部由非作者实际观察；获准 runtime 激活后以新鲜版本证据回流，浏览器结果与后端记录一致。
- [ ] AC-E2: 所有承接 AC 有最终证据或 operator 对具体未达目标的显式裁定；不能以新 F 号、unsupported 标签或链接当完成；You 与Siamese获得可直接使用的体验。
- [ ] AC-E3: 首个交付 PR 合入并经受控实际加载后，Siamese通过新载体完成 S4 的真实小代码任务，随后参与后续建设；不得把 Alpha/握手成功或别猫代写算作其已可日常 coding。

## 需求点 Checklist

| ID | 原诉求 | AC | 验证 |
|---|---|---|---|
| R1 | 旧猫爬架不再多套难用，先冻结归拢 | D1–D4、E2 | 承接账 + execution consumer census + 迁移演练 |
| R2 | 用官方 ACP/类似 SDK 的正式入口 | A1–A4 | 官方协议与已认证原始事件 |
| R3 | 对齐布偶/缅因待遇，含 L0/F254/权限 | B1–B6 | negative contracts + 真实 thread 旅程 |
| R4 | 原 F261 有效长任务愿景不能被吞掉 | C1–C9 | 旧 AC 映射、REG-1..13、restart/dogfood |
| R5 | 第一住户能稳定聊天、创作与工作 | E1–E2 | 非作者真实体验 + 当前版本证据 |
| R6 | 少量完整 PR；首单后Siamese参与三猫施工，主 thread 只指挥 | E3、S4、P1–P3 执行计划 | 原生新载体上的真实 coding 与后续贡献；子现场自治闭环 |

## Dependencies

- **Evolved from**: F210、F261；历史继承 F053/F061/F201/F203/F211，具体边界见承接账。
- **Reuses**: F149/F161 ACP；F174/F178 auth；F194 Action Plane；F183/F306 semantic events；F286 MCP。
- **Related**: F254/F296/F299 freshness/context/trajectory；F318 Claude parity 对照；F320 account 隔离；F323 重启返回；F324 读取交付回归。
- **Blocked by**: Phase B 的原生实现决策依赖 Phase A 认证/L0/控制面证据；P1 单猫 coding 试用须满足计划中的全部安全/身份/控制门槛与真实激活授权，不能等同于全面迁移。全面生产切换依赖 B/C/D 所需验收和实际激活授权。不存在“必须等共享 Feature 整项完成”的默认硬阻塞。

## Risk

| 风险 | 缓解 |
|---|---|
| 官方能力声明与真实行为不符 | 固定版本、真实 fixture、unknown 不伪装成功 |
| ACP 不暴露主 agent 指令或订阅鉴权受限 | A 阶段先证伪；带具体 SDK/扩展与成本取舍，不静默退回 prepend |
| 共享 ACP 默认权限、scope/env 串用 | consumer characterization + 拒绝/双猫/并发红测；权限保持 host-owned |
| 退役把历史或共享功能一起删掉 | code-derived census；历史 reader、Pencil、Remote MCP 明确保留；回滚演练 |
| 把 full-gate durable slice 当通用 job 已交付 | C 阶段逐契约复用，F261 未完 AC 不代勾 |

## Tips Contribution（F244）

- 实现后更新现有成员接入/认证引导，说明一次登录与缺权限时如何恢复。
- 长任务现场可用后更新“继续聊天与显式停止”提示，sourceRef 指向 Primary Journey/S1；spec 阶段不发布可用提示。

## Review Gate

- 2026-09-29：非作者独立实例 `agy_research_review`（gpt-6-astra）对立项、冻结与逐项承接内容 APPROVE，无阻塞 finding；此 verdict 不代表实现/生产验收。
- 新 spec/旧需求承接：非作者内容核验；Siamese已有研究路线验收不冒充新 spec 或生产验收。
- 实现涉及安全/鉴权/协议/持久化，按五轴选择独立 review 和受影响契约测试；变更前提交 F303 consumer/authority/claim-guard 证据。
- 用户可见交互沿用现有表面；如需新入口，先做真实壳 Design Gate。最终守护者排除该体验作者和代码 reviewer。
