---
feature_ids: [F339]
related_features: []
topics: [工作主题, WorkTopic, 跨项目目录, 会话归属, 作品归集, Prompt Hook]
doc_kind: spec
created: 2026-12-01
# Slice 1 只交付 Host 后端契约与路由：尚无用户可见入口。
# Slice 2（默认界面 + PDL）落地时必须改为真实 tip 或显式续租本豁免。
tips_exempt: Slice 1 ships Host contract/store/service/REST only; the first user-visible entry lands with Slice 2 (default UI + PDL), which must add the real capability tip.
---

# F339: 工作主题（WorkTopic）— 先立题、后绑目录、一题多会话

> **Status**: in-progress | **Owner**: 鲸鲸 (@cat-4nrchd4b) | **Priority**: P1
>
> 定稿规格：`G:/AIwork/clowder-ai/artifacts/feature-discussions/2026-11-30-hostlet-deep-dive/work-topic-design-final.md`（final-v1）。
> 本文只记录落地口径与本仓实现边界，规格本身以该文档为准。

## Why

一条会话今天只有一个 `Thread.projectPath`，而真实的一件事常常横跨 Host 仓、插件仓和一个临时验证目录；项目视图按路径分组，手动分组又只是每条会话上的一个元数据、没有独立生命周期（剩 1 条自动解散、不能保留空组、不能挂目录、不能沉淀交付）。结果是「同一件事」在侧栏和作品面板里被拆成几段。

工作主题在 `Thread.projectPath` 之上加一层业务对象：先立题、再绑 0..N 个目录、把既有会话按题归拢、按题收口作品。它不改变「一条会话一个明确绝对工作目录」的执行模型，也不迁移任何存量会话/Redis/项目视图。

## What

### Phase 1（Slice 1 · Host 内核与核心闭环）— 本仓已完成

> **独立评审记录**
>
> **Round 1（砚砚）**：6 项 P1，已修：主题目录跨入口隔离、subPath 有效路径、幂等部分提交自愈、成员原子转移、分页双轨+游标 scope、交付原子占位；P2：归档主题拒新交付、D22 不渲染哨兵。
>
> **Round 2（砚砚）**：4 项 P1，已按根因修复：
> 1. 私有目录隔离补齐两处：通用 Workspace **树遍历**同样应用私有目录守卫（lexical + canonical，符号链接也拦）；未配置 `CAT_CAFE_WORKSPACE_ROOT` 时，守卫与主题服务共享同一条规范化根规则（回退到同一个 monorepo 根），创建/浏览/文件授权不再各算一套。
> 2. 转移核对当前归属：Lua 要求会话的反向投影仍指向声明的原主题且确实在源成员集里，否则 `transfer_stale` 失败——两笔基于同一原归属的并行转移不再同时成功；`saveTopic` 不再写 `membershipVersion`（store 拥有），旧快照保存不会把版本写回。
> 3. 建会话重放改为状态机：票据持久化原请求 + `pending`/`committed`；`committed` 重放只读，用户后来把会话移出主题不会被重放撤销；无票据但确定性 owned 会话已存在时从其恢复（原目录解绑后重试也不再 404），补写 `committed` 票据。
> 4. 分页契约统一：显式交付只在主题分页的**第一页**出现（每页 `pageTotal` = 该页卡片数），交付/会话作品/合并卡不再跨页重复、不再出现「首屏 1 张卡但 pageTotal:0」。
> 另修 P2：D22 的 cwd 改为取 Provider 调用实际冻结的值（`freezeExecutionWorkspace`），不再单独推算；两个 WorkTopic 测试命令已接入 API 常规 `test` 与 `test:redis` 链。
>
> **Round 3（砚砚）**：3 项 P1，已按契约修复：
> 1. 幂等提交不留窗口：成员写入与票据 `committed` 标记在**同一次 store 变更**里完成（Redis 单条 Lua 内 `SET` 票据，内存端口同步提交）；票据校验改为按**冻结路径**判定——同键换绑到别的目录返回 `IDEMPOTENCY_CONFLICT`，换回仍指向原目录的绑定则正常重放；票据写入失败属于「pending 未提交」，重放可修复成员，而 `committed` 之后的重放始终只读。
> 2. 双轨按作品身份合并后再分页：`contentRef` 即身份（同名不同源不合并、同源多交付合并），合并后的卡片流按 `(createdAt desc, 稳定卡键 asc)` 做 keyset 分页，游标只记最后一张卡的位置且绑定成员 scope；来源作品落到后页时合并卡只出现一次，`pageTotal` 恒等于当页卡片数。
> 3. 私有目录保护范围收窄：只有 `topics/wtopic_<id>/` 是主题私有目录，普通目录（如存量 `topics/legacy-project/`）保持原有 Workspace 访问与树展示。
> 另修 P2：本轮 cwd 只冻结一次——路由用与启动相同的 provider 交由 `freezeExecutionWorkspace` 冻结，随 `frozenWorkspace` 传入 invoke 直接复用，D22 读取同一份 `workingDirectory`（OpenCode 默认工作区不再出现「启动有目录、prompt 为 null」）。
>
>
> **Round 4（砚砚）**：2 项 P1，已按定稿修复：
> 1. 分页能推进底层历史读取：主题分页游标同时携带「最后一张卡的位置」与「底层作品页游标」，每次请求从该作品页继续，更早的作品逐页可达；排序、分页过滤与游标比较共用**同一个比较器**（`createdAt desc, 卡键升序`，码元比较），同时间戳的 `a.pdf`/`Z.pdf` 不会在翻页处丢项。交付若来源作品尚未出现则**暂不单独出卡**（等作品页到达后合并），历史读完后仍未匹配的交付再以独立卡出现——单卡、可达、可见三者同时成立。
> 2. 幂等重放不再拒绝原请求，也不能撤销用户操作：按**首次请求快照**比对（同一 `bindingId` 即同一请求，目录重连后仍重放冻结路径；绑定 id 不同才按解析路径比对）；票据写入在 Store 内单调——`committed` 不得回退为 `pending`，且带着已提交票据的成员写入直接跳过（迟到请求不会把用户已移出的会话加回），返回 `replayed` 而不是 `created`。
> 另修 P2：D22 直接取本次调用 `executionBinding.workspace.workingDirectory`，删除路由侧第二次冻结与 `frozenWorkspace` 透传。
>
>
> **Round 5（砚砚）**：2 项 P1，已修：
> 1. 分页跨批次契约：每页在**固定深度窗口**（最多 5 个底层作品页）上按 `(artifactCursor, offset)` 取卡；空批次同样推进（空页也会返回续页游标），不再用时间边界过滤后续批次（后一批次里时间更新的作品不会被丢），已交付的交付 id 随游标传递（合并卡不会在后续批次以独立卡重现）；`complete` 只在整个读取真正结束时为 true。
> 2. 首次请求快照随会话持久化：`Thread.workTopicBindingId` 与 `workTopicId` 在首次落盘时一并写入；无票据的恢复分支按这份快照判定（同一 bindingId 即同一请求，绑定重连到新目录后仍返回原会话与冻结路径），绑定 id 不同才按解析路径比对。
>
>
> **Round 6（砚砚）**：3 项 P1，已修：
> 1. 游标有固定上界：`seen` 改为已交付交付 id 的 8 字节摘要（上限 128 条），游标恒定小于 4096；溢出时置 `overflow` 并停止单独出交付卡（宁少一张重复也不生成重复卡）。81 条交付翻到末页实测游标远低于上限。
> 2. 无票据恢复不再撤销用户操作：会话首写持久化**不可变创建来源** `workTopicOriginId`（与可变的 `workTopicId` 分开），恢复按来源识别首次请求；若用户已移出（`workTopicId` 变化），恢复只补 `committed` 票据、不再写成员，返回原会话只读重放。
> 3. 私有文件授权根加主题身份校验：`ensureTopicDirectory` 在真实路径规范化后要求 `canonicalTarget === <workspace>/topics/<topicId>`，`topics` 目录被符号链接重定向或 spec 被篡改都不会成为授权根（抛 `INVALID_PATH`）。
>
>
> **Round 7（砚砚）**：2 项 P1，已修：
> 1. 分页改为**双车道**：交付台账先用它自己的小偏移分页（与作品历史无关，任意条数都能翻完），随后进入作品车道，已交付的作品按 `contentRef` 压制、不再重复出作品卡；游标只有 `{scope, phase, offset|artifact}` 的固定小结构，恒可用。81 条、161 条（来源会话移出/仍在主题两种）都能翻到末页且每张只出现一次。
> 2. 私有根身份校验遵循文件系统语义：先用 `realpath` 证明 `<workspace>/topics` 与 `<workspace>/topics/<topicId>` 就是身份目录（**逐字符比较，不再跨平台忽略大小写**），全部通过后才 `mkdir` 主题目录；重定向的 `topics` 根不会产生任何写入。
>
>
> **Round 8（砚砚）**：2 项 P1，已修：
> 1. 交付车道改为 **keyset**（游标记最后一条交付的 `(createdAt, deliveryId)`，与台账顺序一致）：翻页之间新增的交付排在游标之前，旧卡绝不会被重列；游标 v8 仍是固定小结构。
> 2. 台账卡保留来源跳转与版本：保存时若只给了 `sourceWorkContentRef`，Host 在**保存时**按 owner 作用域从主题已归集作品里解析出 `sourceThreadId` / `sourceMessageId` / `sourceWorkOwnerRevision` 并写入台账；客户端已给出的坐标不会被覆盖。台账卡仍是唯一呈现。
>
>
> **Round 9（砚砚）**：2 项 P1，已修：
> 1. 跨阶段台账快照：进入作品车道的游标携带台账快照（`ledgerToken`，交付 id 集合摘要），阶段切换时一并下发；若翻页期间台账变化（例如把已有会话作品保存为交付），旧游标返回 `409 CURSOR_SCOPE_CHANGED` 要求重取首页，不再出现「作品被新台账过滤、新交付又错过已翻完阶段」的静默丢卡。
> 2. Host 保存回调补上真实 F309 投影：来源解析先跑 `projectArtifactWorks`（消息来源作品只有投影后才带 `work.contentRef`），再按内容引用匹配出 `sourceThreadId`/`sourceMessageId`/`sourceWorkOwnerRevision` 写入台账；这段逻辑抽成可单测的 `work-topic-source-lookup`。
>
>
> **Round 10（砚砚）**：2 项 P1，已修：
> 1. 台账快照在**首个交付页**固定并贯穿交付/作品两个阶段：交付页与作品页的游标都携带 `ledgerToken`，任一页发现台账变化即返回 `409 CURSOR_SCOPE_CHANGED`，不再出现「第二页用更新后的台账生成作品页游标、新交付与原作品双双消失」。
> 2. 来源解析不再受「近期窗口」限制：按 `contentRef` 遍历主题**全部成员会话**（经鉴权的 F309 目录，逐会话翻页直到找到，全局最多 1000 页安全上限），因此历史分页里出现过的早期作品（含第 8 页这类深历史）也能解析出原会话/消息坐标与版本。
>
>
> **Round 11（砚砚）**：P1 来源解析双通道，已修：
> 1. 来源解析覆盖两条真实来源：独立作品目录（F309 catalogue）+ **消息来源作品**。后者在历史页由 F309 投影产生，此前只扫目录所以丢失；现在按会话翻消息（同一 `artifactProjection` + `projectRecentMessageArtifactPage` 投影）再按 `contentRef` 匹配。
> 2. 目录续页带上上一页 `snapshot`：`readThread` 的续页契约要求 `after + snapshot`，此前只传 `after` 会 500 `publication_changed`。
>
>
> **Round 12（砚砚）**：P1 消息来源两处遗漏，已修：
> 1. 一条消息内的作品投影不再固定 8 个：先用小上限取一页，若 `total` 大于已取数量就按 `total` 重新投影，确保历史页能看到的第 9 个文件在保存查询里也能看到。
> 2. 目录卡没有消息坐标时不再提前返回：先取目录结果，若缺 `messageId` 继续扫消息，命中后用原消息坐标覆盖，保留可用的原消息跳转与版本。
>
>
> **Round 13（砚砚）**：P1 来源查询预算，已修：
> 1. 预算随成员数扩展：主题支持 500 个成员，查询保证**每个成员的第一页**都会被扫描，再额外给 1000 页续页额度（硬上限 5000 页），不再在 200 页时静默停下。
> 2. 额度耗尽时明确返回「未完成」：查询结果三态 `found / missing / incomplete`；`incomplete` 时保存**拒绝登记交付**并返回 `503 SOURCE_LOOKUP_INCOMPLETE`，台账不写入、原作品卡保持可见，绝不写出无出处的台账卡。
>
>
> **Round 14（砚砚）**：P1 扫描顺序与未完成判定，已修：
> 1. 两阶段扫描：先读**每个成员的首屏**（深层会话不能抢占额度把后面的成员饿死），再统一消耗每个来源 1000 页续页额度。
> 2. 未完成的优先：目录无锚点命中不再盖过「消息查询未完成」；消息扫描未完成时返回 `incomplete` → `503 SOURCE_LOOKUP_INCOMPLETE`，台账不写、原作品保留。扫描完成且确实没有原消息时，仍使用目录坐标。
> 3. 富化挪进路由 `try`，新错误走 `work-topics.ts` 统一响应映射；新增 Fastify `inject` 路由级回归：`503 SOURCE_LOOKUP_INCOMPLETE` 且文件服务未被调用、完成时 `201` 且来源坐标写入台账参数。
>
>
> ## Slice 2 · 默认 UI + PDL 公共绑定层（进行中）
>
> **已完成（契约层）**：
> - `packages/web/src/pdl/work-topic-models.ts`：稳定深链（`#topic/<id>`，兼容 `/topics/<id>`）、owner-scoped REST 路径构造、目录双态/归档/错误码 → 可读文案、列表与详情视图模型。
> - `packages/web/src/pdl/work-topic-actions.ts` + `useWorkTopicBindings.ts`：规范 §9.2 的 14 个统一动作（`wtRead/wtCreate/wtUpdate/wtArchive/wtRestore/wtBindDir/wtReconnectDir/wtUnbindDir/wtSetDefaultDir/wtCreateThread/wtAttachThread/wtDetachThread/wtCreateFromGroup/wtSaveDelivery`），读取 `GET /api/work-topics?status=all` 与活动主题详情，失败按类型返回（含 `SOURCE_LOOKUP_INCOMPLETE` 可读提示）。
> - `useRecentWorks` 扩展主题作用域：按 `workTopicId` 走 `view=works&read=pages` 并支持 `cafeRwMore` 游标续页；保留 `read.projectId` 字段以兼容现有默认 UI 投影；`public/pdl-app/workbench-data.js` 的 `recentWorksModels` 用 `#topic/<id>` 计算同一 scope key。
> - 测试：vitest（models / bindings / recent-works 主题续页）供 CI；沙箱内以 `node:test` 镜像 `test/work-topic-models.node.test.ts`（4/4 通过）。`tsc` 与 Biome 对新增文件 0 error / 0 warn。
>
> **已接入默认 UI（不依赖任何外观主题）**：
> - `/topics` 列表页（新建主题 + 全部主题）与 `/topics/<topicId>` 控制台：会话（开会话 / 加入 / 移出）、目录（绑定 / 解绑 / 可用性）、作品（列表 + 加载更多 + 上传保存到主题 + 来源 contentRef）、归档/恢复，全部经 PDL 绑定层；
> - `AppShell` 在 PDL 框架之外提供固定「工作主题」入口 → `/topics`，卸载 DSH 或切回默认主题仍可达；
> - `ProjectDataBinding` 在 `#topic/<id>` 深链时把共享 works 源切到该主题（`useRecentWorks` 主题作用域）；
> - `/topics/<id>` 页面位于 `(chat)` 分组之外；`#topic/<id>` 仍是规范深链，DSH 侧栏链接改为可用的 `/topics/<id>`。
> - 路由状态在 SSR 与首次 hydration 安全（window 只在 effect 中读取）；cafeRwMore 遇到 CURSOR_SCOPE_CHANGED 自动刷新第一页并给出提示，不再把 409 抛给界面。
>
> **待完成**：主题包内的侧栏“工作主题”入口（默认 UI 的导航视图由主题包 `pkg:v2` 渲染，需与 Slice 3 的 DSH 主题同源落地）；以及 Slice 3（`themes/dsh-system`）。
> 两项尚未关闭：真实 Host 端到端（AC-1-18）与 Slice 2/3。

- **共享契约**：`packages/shared/src/types/work-topic.ts` + `schemas/work-topic.schema.ts`（fail-closed）。
- **持久化**：`IWorkTopicStore`，`RedisWorkTopicStore`（成员变更/转移/交付占位均单条 Lua 原子完成；`membershipVersion` 只由成员变更推进）与 `MemoryWorkTopicStore`（单测，同语义）。
- **服务**：`WorkTopicService`（鉴权、目录绑定/重连/解绑、成员归属与转移、专属目录懒创建、只读快照）、`TopicFileService`（私有路径校验、串行写盘、两阶段交付台账）。
- **建会话**：`POST /api/threads` 新增 `workTopicId`/`directoryBindingId`；三级路径解析（显式绑定 → 主题默认 → 懒建专属目录），幂等票据状态机与部分提交自愈，写入真实绝对路径，禁止 `'default'` 哨兵。
- **作品双轨**：`GET /api/artifacts?workTopicId=` 轨道 A（成员会话自动归集，同目录非成员不混入）+ 轨道 B（显式 `WorkTopicDelivery`，不受 `isRecentWork()` 的 `catId !== null` 限制）；两轨先按 `contentRef` 合并成单卡，再按稳定卡键做 keyset 分页（游标绑定成员 scope，`pageTotal` 为当页卡片数）。
- **Agent 感知**：D22 prompt hook 注入只读主题上下文（主题名、目标、Provider 实际冻结的 cwd 或明确的「未冻结」、最多 12 条绑定目录 + 固定单 cwd 边界声明）。

三项锁定红线的实现位置：

1. 主题专属目录只经 `TopicFileService`（owner + 私有路径变体）读写；通用 Workspace 的文件授权与**树遍历**都对 `topics/` 子树拒绝；永不注册 linked root，目录绑定/解绑不触碰 `linked-roots.json`。
2. v1 只注入只读上下文，单会话仍严格保持单一明确绝对 `workingDirectory`；注入失败 fail-open，不阻断本轮回合。
3. 零破坏：非主题建会话走原代码路径；`Thread.workTopicId` 为可选投影，存量会话无该字段仍照常工作。

**测试与门禁**：`pnpm --filter @cat-cafe/api run test:work-topics`（domain/files/hook/private-path，40 例，已接入 `pnpm test` 链）与 `test:work-topics:redis`（隔离 Redis 原子写入 7 例，已接入 `test:redis` 链；经仓库 `run-isolated-redis-tests.mjs` 提供 `CAT_CAFE_REDIS_TEST_ISOLATED`/`REDIS_URL`，Windows 本地可用 `WORK_TOPIC_TEST_REDIS_URL` 指向自建隔离实例，拒绝 6399）。

### Phase 2（Slice 2 · 默认界面与 PDL 公共绑定）— 待做

`useWorkTopicBindings.ts`、默认侧栏入口、主题详情（会话/目录/作品三栏）、稳定深链、旧手动组「用此组创建工作主题」入口。验收：卸载 DSH 后全流程仍可独立完成。

### Phase 3（Slice 3 · DSH 外观主题）— 待做

`clowder-ai-plugins-runtime/themes/dsh-system` 侧栏「按工作主题」分组、主题概览工作台、目录快捷开会话。只消费 Host/PDL 契约，纯视图偏好留浏览器本地。

## Acceptance Criteria

### Phase 1（Host 内核）
- [x] AC-1-1: 空主题可在 0 目录 0 会话下创建并持久化；从主题建会话时 `Thread.projectPath` 为 `<CAT_CAFE_WORKSPACE_ROOT>/topics/<topicId>` 的真实绝对路径
- [x] AC-1-2: 同一幂等键重放返回原会话与原目录；指向另一主题或显式不同目录返回 `409 IDEMPOTENCY_CONFLICT`
- [x] AC-1-3: 主题默认目录失效时返回 `409 DEFAULT_DIRECTORY_UNAVAILABLE` 且不静默降级；改默认目录不影响已冻结的会话路径
- [x] AC-1-4: 解绑目录只删本题绑定（默认目录置空），不删文件、不调 `removeLinkedRoot()`、不影响其他主题与会话
- [x] AC-1-5: 非 owner 读/写主题、目录、作品一律 `404`；归档主题禁止新建会话
- [x] AC-1-6: 作品双轨合并按 `contentRef` 去重；同名文件跨仓/跨会话不吞并；重名保存返回 `409 FILE_EXISTS` + 建议名，原件不被覆盖
- [x] AC-1-7: 写盘成功、台账失败返回 `503 DELIVERY_REGISTRATION_PENDING` + `writtenTarget`；同键重试只补登记，磁盘与卡片各 1 份
- [x] AC-1-8: 主题成员增删后旧作品游标 scope 变化，分页返回 `409 CURSOR_SCOPE_CHANGED` 而不是静默跳项
- [x] AC-1-9: 绑定带 `subPath` 的目录时，探测与建会话都使用该子目录的有效路径（不再落在仓根）
- [x] AC-1-10: 归档主题拒绝新的「保存到主题」交付；读取仍可用
- [x] AC-1-11: D22 对旧会话的 `default`/虚拟 projectPath 不渲染成具体目录；无法冻结时明确写「未冻结」
- [x] AC-1-12: 通用 Workspace 文件授权与树遍历只拒绝主题目录 `<workspace>/topics/wtopic_<id>/**`（共享根覆盖、回退到 monorepo 根时同样成立）；普通 `topics/*` 目录保持原有访问
- [x] AC-1-13: 两笔基于同一原归属的转移只有一笔成功（`transfer_stale`）；旧主题快照保存不会回滚 `membershipVersion`
- [x] AC-1-14: 成员写入与票据 `committed` 标记同一次提交；`committed` 单调不可回退、迟到请求跳过成员写入；首次请求的绑定 id 与冻结路径随会话持久化，重放/恢复都按该快照比对（同一 bindingId 重连后仍重放冻结路径）；票据缺失但 owned 会话已创建时从会话恢复并补票，原目录解绑后重试不返回 404
- [x] AC-1-15: 主题作品分页分两车道：交付台账按 keyset 先分页；作品车道压制已交付作品（同一作品只出现一次，以台账卡为准）；台账快照自首个交付页固定、贯穿两个阶段，台账变化时旧游标 409 失效而非静默丢卡，`pageTotal` 为当页卡片数
- [x] AC-1-16: 无票据恢复保留用户的移出决定（不可变 `workTopicOriginId` 识别首次请求，移出后只补票据不写成员）\n- [x] AC-1-19: 只凭 `sourceWorkContentRef` 保存时，台账卡仍带经鉴权的原会话/消息跳转与保存版本（`sourceWorkOwnerRevision`）；来源解析遍历主题全部成员会话并逐页查找（不受近期窗口限制，全局 1000 页安全上限），同时覆盖独立作品目录与消息来源作品（每条消息按 `total` 完整投影）；预算分两阶段（每个成员首屏必扫，再消耗续页额度 1000），耗尽时返回未完成并拒绝写台账（`503 SOURCE_LOOKUP_INCOMPLETE`）；目录无锚点命中不遮蔽未完成，覆盖历史分页里已展示的作品\n- [x] AC-1-17: 主题私有目录的规范化目标必须等于 `<workspace>/topics/<topicId>`（逐字符 realpath 比较，不跨平台忽略大小写），且身份验证在写盘之前完成；符号链接重定向/spec 篡改不会成为授权根\n- [ ] AC-1-18: 真实 Host 实例上跑通 AC-01/02/03/09 的端到端操作（需隔离验收工位，Slice 2 后联合进行）

### Phase 2（默认界面与 PDL）
- [ ] AC-2-1: 无 DSH 时建题、绑目录、开会话、存作品、续接历史全流程可用
- [ ] AC-2-2: 稳定深链可打开，改名/归档后旧链接仍可只读查阅

### Phase 3（DSH 外观主题）
- [ ] AC-3-1: DSH 侧栏「按工作主题」与默认界面数据一致，切换/重启后主题、目录、会话、作品来源不变

## User Journey

1. 用户在侧栏点「工作主题」→ 新建，填标题与目标（0 目录也允许）。
2. 打开主题详情 → 「绑定目录」依次绑定 Host 工位与插件工位；每行显示双态：能否在此开会话 / 能否浏览文件（不可浏览时给「连接以浏览文件」显式按钮，并说明会注册为实例共享根）。
3. 在某一行点「在此开会话」→ Host 用该绑定路径创建会话（界面显示路径 = Redis `projectPath` = 子进程 cwd）。
4. 猫猫在会话里能看到主题目标与另一绑定目录（只读背景），写入仍严格留在当前 cwd。
5. 产物「保存到主题」→ 落 `topics/<topicId>/files/`，作品面板把会话自动归集与显式交付合并展示，可跳回来源消息。
6. 默认目录改到另一仓 → 旧会话续接仍用各自原目录，新会话用新默认；目录被移走 → 该行标失效、阻止盲目写入、支持重连（保留 `bindingId`）。

## Tips Contribution（F244）

- [ ] Added/updated 1-2 tips in `packages/web/src/lib/capability-tips.seed.json`
- [ ] Existing tip sourceRef still covers this user-visible change
- [x] Slice 1 无用户可见入口，`tips_exempt` 已声明；Slice 2 落地 UI 时必须改为真实 tip

Reviewer usefulness check: Slice 1 没有可教的操作入口，提交 tip 只会变成「标题党」；等 PDL 入口就绪再写「一题多仓怎么开会话」的具体动作。

## Dependencies

- F063 Workspace（`resolveWorkspaceFilesystemPath`、`serializeWorkspaceMutation`、worktree/linked-root 反向查找）— 复用，不新增共享根。
- F237 Prompt Hook 管线（`HookRegistry` + `AssemblerInput` + per-turn 阶段）— 新增 D22。
- F309 LivingWork `contentRef` — 显式交付与会话作品合并的唯一身份。
- F232 Recent Works 读取链（`readRecentWorksView`）— 扩 `memberThreadIds` 作用域。

## Risk

- **R1**：`collectRecentProjectWorkCandidates` 有 `PROJECT_THREAD_LIMIT` 截断；成员超过上限时 `complete:false`，分页范围有限（如实返回，不假装完整）。
- **R2**：会话被删除时成员索引不会自动清理（v1 未接删除级联）；读取侧以「会员 ∩ 可见会话」求交，副作用是主题详情 `threadIds` 可能含已删会话 id。
- **R3**：`Thread.workTopicId` 与 `wt:members` 是两份投影；成员变更在 store 内原子，但跨 store 的`Thread` 写入失败时需要重试修复（当前以「先存储成员再写会话投影」顺序 + 幂等票据兜底）。
