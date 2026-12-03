---
doc_kind: note
topics: [chat, artifacts, markdown, design]
created: 2026-11-28
updated: 2026-12-02
---

# 消息交付物分段条

普通消息和系统持球通知共用宿主的引用展示能力，覆盖 default/v2。正文保留安静、可点击的等宽标记；末尾以一体式分段条收拢同类目标。主题可定制颜色、质感与间距，引用解析、交互和选文校验由宿主负责。

## 供维护者逐项核定的三项交互

[维护者说明](https://github.com/zts212653/clowder-ai/pull/2134#issuecomment-7342614043) 将既有文件打开到 Workspace 的行为作为基线，新增引用识别、GitHub 跳转和消息末尾汇总在本单分别核定。以下三项均保留在本 PR，技术验证不替代交互范围、Feature Doc 与正式审批；本文不分配 F 编号。

| 待核定项 | 目的与可见行为 | 行为边界 | 已有验收证据 |
| --- | --- | --- | --- |
| 引用识别 | 把消息里的 PR、Issue、提交与文件路径变为可辨认的入口。正文中深路径显示文件名、长 SHA 显示短值，悬停及划词仍保留完整原文。普通消息和系统持球通知一致。 | 裸编号和 SHA 只使用当前会话项目已确认的 GitHub `origin`；缺少上下文时保留原文。完整链接与显式跨仓引用保持自己的仓库；不猜 `upstream`。代码块、命令、公式及普通链接保留原用途。识别路径不证明文件存在，也不扩大读取权限。 | `message-artifacts.test.ts` 的解析/仓库/去重检查；Chromium 普通消息与持球通知、无仓库上下文、真实拖选及服务端选段准入。不同路径的同名文件恢复完整文本，真正重复原文仍拒绝。 |
| GitHub 跳转 | 用户读到正文引用即可打开；末尾入口也可打开。两处均新开标签；正文每条链接保留自己的完整查询与评论锚点，末尾使用下述汇总规则选出的完整 URL。 | 新标签沿用安全链接属性。裸引用在 `origin` 为 fork 时也指向 fork；上游目标必须明确写完整链接或跨仓引用。目的页的存在、登录与权限不由识别器保证。 | default/v2 × 桌面/390px 中实际鼠标点击正文和末尾链接，断言弹出页的完整 URL。目的页由浏览器夹具拦截，这证明点击与导航目标，不冒称已登录 GitHub 或验收其页面。上游在 [94 头补验](https://github.com/zts212653/clowder-ai/pull/2134#issuecomment-7343211986) 也独立核过同一行为。 |
| 消息末尾汇总 | 将一条消息内分散的目标按 PR、提交、Issue、文件收拢成紧凑分段条，同类共享图标，每个目标可独立点击。 | 只在当前消息内去重：GitHub 引用按仓库、类型和编号（提交为 SHA），文件按规范化路径。同一 PR 的不同查询或评论锚点在末尾合为一项，优先取已渲染链接中的首个显式 URL，其次取普通文本 URL 中的首个；两类各自按出现顺序收集，跨仓同号仍独立。已确认为 PR 的同仓编号不再重复列作 Issue；短 SHA 仅在无歧义时与完整 SHA 合并。汇总控件不参与正文选段计数，不改消息原文或新增存储。 | 解析单测核同仓/跨仓、PR 与 Issue、长短 SHA 的去重；Chromium 核正文/持球通知的汇总数量、末尾点击、窄屏边界与跨胶囊划词。选段交真实 `MessageSelectionResolver`，无重复时通过，真实歧义仍拒绝。 |

这里的“首个”按收集顺序计算，并非整条消息的文本顺序。`messageArtifactHtml` 先收集渲染后已有的链接，再扫描普通文本中的 URL；`artifactReferenceGroups` 按此顺序保留每个 PR 的首个显式 URL。优先级以渲染后的 DOM 为准：若渲染器已经把裸 URL 转成链接，它也归入前一批。

例如，令 A 为 `https://github.com/acme/project/pull/12?view=one#issuecomment-101`，B 为 `https://github.com/acme/project/pull/12?view=two#issuecomment-202`。在当前渲染路径中，将 A 写成普通文本中的裸 URL、B 写成 Markdown 链接：无论先 A 后 B，还是先 B 后 A，正文均分别打开 A、B 的完整 URL，末尾只有一个入口且始终选 B。两条都写成 Markdown 链接，或都保留为普通文本中的裸 URL 时，末尾才随同类出现顺序选择首条。另一个仓库的同号 PR 仍是独立入口。[同类链接的 Chromium 复核](https://github.com/zts212653/clowder-ai/pull/2134#issuecomment-7349165829) 和[混写及调序复核](https://github.com/zts212653/clowder-ai/pull/2134#issuecomment-7351408280) 已由上游逐个鼠标点击核对；本轮仅澄清该既有行为。

文件按钮继续通过既有会话引用解析和 Workspace 预览打开会话所属工作树，沿用身份、归属和读取准入。切换工作台目录不改变消息中文件的来源；会话切换及晚到响应保护沿既有回归验证。这是三项新增交互的共同文件打开基线，不另增加一套文件预览或权限规则。

## 当前公开 next@f6aaf995 的增量对齐

2026-12-02 本轮以公开 `next@f6aaf995884525c7b66176941a4f5b581b9f9421` 对齐。它比上轮 `8e5bde765` 只多已合入的 #2142：侧栏分组恢复/保存、定位回最近时保存、v2 恢复后的项目/置顶词条及相关运行时回归，共五个文件。原分支正常合并，无冲突；与本 PR 重叠的 `runtime.test.ts` 保留两侧用例。相对新旧公开基线，本 PR 排除文档、测试后的生产补丁 stable patch ID 一致，未改变引用/导航行为，也未引入另一未合入分支的修复。

真实增量是保存的侧栏选择与消息引用入口共存。既有浏览器主旅程现在在首次加载前写入合法 PDL `project` 偏好，随后重载不重复种入，核对启动恢复、正文文件打开后的分组及刷新后的状态；这避免用每次重置存储的夹具冒充恢复成功。default/v2 × 桌面/390px 继续执行正文与末尾 GitHub 点击、完整锚点、Workspace 读取、汇总及选文准入；另一父测试继续覆盖会话切换的晚到响应。

本轮定向运行时分组/定位 **16/16**（214 项未选中）、引用识别 **18/18**；两组 Chromium 的 Node 汇总为 **10 tests / 10 pass / 0 fail / 0 cancelled / 0 skipped**（2 父 + 8 子，11.31 秒），保持原 60 秒父测试预算。Web 类型、侧栏语法与差异检查通过。旧完整 42/42、导航提交边界、绝对路径及平台报告按实质未变部分复用；本轮 10/10 只代表选取的增量旅程。API、desktop、MCP、根 package 与锁文件相对上一已验证 `94d083577` 无差异，因此不重复其平台运行。旧 94 头的 CI 19 成功/1 跳过不冒认为本次合流头 CI。

本轮冻结基线、生产补丁一致性、命令、退出码与日志在 `/tmp/clowder-artifact-public-next-f6/{alignment.json,results.json,sidebar.log,references.log,browser-final.log,web-types.log}`。PR 保持 Draft，三项交互范围、Feature Doc 与正式审批继续等待维护者；公开正文和原回复的受管写入准入未恢复，本轮只更新可核材料。

## 消息里的交付物入口

正文中的 PR、提交、Issue 和仓库文件可就地打开。长提交缩为七位、深层路径显示文件名，悬停保留完整值。GitHub 目标在新标签打开，正文各链接的查询和评论锚点原样保留；文件复用原生工作台 `fileOpen`。末尾按 PR、提交、Issue、文件分组去重，同类共用一个单色 SVG，多个编号各自可点。同一 PR 的不同评论链接在末尾合并，按已渲染链接优先、普通文本 URL 在后的收集顺序选目标，混写及调序例子见上面的范围说明。

简写 `PR #12`、`#123` 和 SHA 使用当前会话项目的 GitHub `origin`，例如 `acme/app`。宿主异步读取项目仓库，不阻塞首屏；项目缓存最多 64 项、60 秒有效，同项目复用读取。首次未读到或项目无 GitHub 仓库时，这些简写保持普通原文，绝不绑定到预设仓库。完整 GitHub URL、显式 `owner/repo#N` 和相对文件引用仍可识别。切换项目或异步读到仓库后，即使 Markdown 未变，也会重新计算消息展示。

默认目标仓就是 `origin`，不猜测 `upstream` 或 PR 的合入目标。当 `origin` 指向个人 fork 时，裸编号也指向该 fork；引用上游 PR 应使用完整 URL 或 `PR upstream-owner/repository#12`。支持无空格的 `PR#12`。作者为提交链接写的说明文字原样保留，末尾分段条仍用短 SHA。

文件点击时，通过既有 `/api/workspace/chat-references` 按会话归属和项目解析路径，将返回的 `worktreeId` 与路径一起交给原生预览；切换工作台工作树不改变消息中文件的来源。解析失败时提示不可读，不回退到当前工作台的同名文件。

跨仓库编号保持独立；同仓库的编号已明确为 PR 时，不重复列作 Issue。完整 SHA 与无歧义的短 SHA 合并。代码块、行内命令、公式和普通网页链接保持原用途。文件识别不证明文件存在，实际读取沿用工作台权限与准入检查。

## 宿主边界

Architecture cell：现有 Workspace 会话/项目读取、PDL 聊天投影和 UI 选文读取。
Map delta：现有 owner 内新增只读仓库上下文消费方，无权限所有权迁移。
Why：仓库目标是宿主数据语义，不能由主题或固定仓库字符串决定。

- 所有新脚本、样式和词条位于 `packages/web/public/pdl-app/`，由 `src/pdl/runtime.ts` 加载并携带构建缓存标识。`public/pdl/` 及其 `load-order.json` 相对当前基线没有差异。
- `GET /api/workspace/chat-repository?threadId=…` 只接受会话 ID。与现有聊天引用读取一样，先核对直接人类身份和会话归属，再用 `resolveChatProject` / `chatRepository` 校验已注册工作区、项目根和 Git `origin`。只返回 `repository`，不返回本机路径；拒绝调用者传入 `projectPath`，无 GitHub 远端时返回 null。
- 识别器本身无网络、存储或文件访问；独立的上下文读取负责异步项目缓存。消息缓存同时比较正文和仓库，避免旧目标残留。
- 行内链接使用安全的新标签属性，样式无常驻蓝色下划线。文件按钮明确允许文本选中，缩略值沿用 `data-quote-source-text`；跨胶囊拖拽仍恢复完整原文。有缩略值时不提交失真的 DOM 字符偏移。末尾控件不参与正文引用计数，原卡片内容歧义保护仍保留。
- 选段与出现次数共用 UI 的可读文本投影：保留段落边界、还原完整路径及 SHA，再计算出现次数。不同目录的同名标签互不混淆；真正重复的原文仍由浏览器计数及服务端校验拒绝。
- 文件解析响应只属于发起点击的会话和最近一次文件打开意图。再次点击文件、从工作台打开文件或切换文件标签会使旧解析失效；切换会话立即失效，切走再返回也不会重新激活旧请求。过期响应不打开预览，也不弹出“不可读”提示。
- 同一次文件打开使用同一份 `{id, threadId}` 意图，贯穿消息引用解析与相对/绝对路径宿主动作；宿主在提交前同步调用文件选择回调，选择成功后才写工作树和读取目标。`rtOpen` 的 `afterSwitch` 不重复派发读取。用户切标签立即取得实际选择身份，后续失败导航不取消它，换标签和切会话才使该选择失效。展示只使用匹配当前标签的文件模型，等待期间不借用另一文件的正文。文件读取继续由 `useWorkbenchBindings` 的目标、会话、AbortController 与请求序号保护。
- 打开意图的有效性检查通过宿主 action 的可选第四参数传递，直到 `useWorkbenchBindings` 真正提交工作树和读取目标。绝对路径解析返回、相对路径动态导入返回后都先检查；过期失败同样不产生提示。成功提交后的读取目标只按目标身份和会话生命周期校验，内容返回、重载和冲突重读遵守同一边界；后一次导航尚未提交或失败时不取消当前读取。导航检查只约束前端生命周期，不进入 API 请求体，也不替代 Workspace 授权。用户主动切标签提交对应目标；程序激活沿用原意图。
- 不改写两套 Markdown 引擎，不增加第三方依赖，不修改运行配置或用户数据。

Canonical source：`chat-reference-project.ts#resolveChatProject` / `chatRepository`、`chat-reference-reader.ts#readChatReference`、`pull-request-changes.ts#repositoryFromRemote` 和 UI 的 `text-selection-readable.ts`。
Consumer evidence：`rg -n 'registerWorkspaceChatReferences|chat-repository|messageArtifactRepository|artifactFile|readableElementText' packages/api/src/routes packages/web/public/pdl-app packages/web/src/pdl/message-selection.ts packages/ui/src` 可重跑注册、授权、文件点击和选文消费链；仓库公开检出不包含 convention-graph workspace，图命令返回 `No projects matched`，不把它当成功覆盖。
Claim guard：`workspace-chat-repository.test.ts` 保护会话归属、调用身份、输入范围与未知远端；`runtime.test.ts` 保护异步缓存、跨工作树点击及解析失败不回退；Chromium 旅程使用真实 Workspace 路由和 `MessageSelectionResolver` 验证文件内容与选文准入。

## 验证与复现

第六轮提交边界修正（来源：[上游 P2](https://github.com/zts212653/clowder-ai/pull/2134#issuecomment-7336877425)）：第五轮区分导航和读取后，仍遗漏“宿主已换读取目标、标签却尚未激活”的中间状态。最终不变量是选中标签、读取路径及正文对应同一文件。宿主在解析、动态导入及最新意图检查完成后，同步调用 PDL 提供的文件选择回调；回调未获准就不改工作树或读取目标，获准则在同一同步步骤提交目标并清除其他文件的正文，再由正常宿主推送绘制。程序标签激活不重复发起读取；用户标签选择仍开始新的导航并检查实际选中标签。正文成功/失败、重载、冲突回读继续依赖目标和会话身份，后一次失败导航不撤销已提交选择。相对和绝对路径共用这一契约，不添加失败出口恢复分支。没有新服务、存储或额外网络请求；一份可选的同步选择回调取代了动作完成后的帧间激活。

用户切标签的选择身份独立于待完成导航：`projectFileSelection` 保存实际选择事件的请求对象；新导航只变更导航序号，真正选择另一标签、离开文件标签或切会话才使旧选择失效。等待宿主接受用户选择期间，PDL 对不匹配当前标签路径/工作树的文件模型返回明确的加载模型，防止上一文件正文或媒体暂时显示在新标签下；这只是按实际选择投影现有模型，不保存第二份正文。浏览器覆盖提交前后两侧：未提交时后一次缺失引用使消息/绝对路径导航失效，Keep 标签及正文保持；已提交时 Latest 标签与读取一起成立，后续缺失引用不打断它；鼠标选标签时，即使宿主动作待完成，该实际选择仍能读取，等待期间也不显示旧 Keep 正文。

第五轮修复的状态契约（来源：上游 [P2](https://github.com/zts212653/clowder-ai/pull/2134#issuecomment-7335410883)，沿原 Task 和本文已接受的文件预览范围）：导航请求和已提交读取目标有不同的生命周期。`project.js` 拥有待完成导航的序号及会话；`useWorkbenchBindings` 拥有已提交目标及其正文。新的点击立即使旧导航失效，但在成功提交另一目标之前，不取消仍选中文件的读取。缺失、拒绝、未连接目录、目录清单不可用和请求异常均保留当前目标，不靠恢复全局请求序号使旧导航复活。

宿主提交路径/工作树前仍检查导航有效性；提交后的正文、失败提示、重载及冲突重读只检查目标身份和本次会话生命周期。成功替换目标或切换会话使旧内容失效；A→B→A 不恢复旧读取。React 读取 effect 的 AbortController 和读取序号继续约束传输与重复读取。用真实宿主单测覆盖各失败出口和目标/会话替换，用双主题真实鼠标、临时移动的文件与真实 Workspace API 复现缺失提示、Latest 标签及最终可见正文，并保留第四轮旧绝对路径不得起读的回归。实现不增加常驻服务、网络请求或等待，也不扩大权限；代价是宿主为当前会话持有一个局部身份对象，避免失败导航误拦正常读取。

先红后绿覆盖行内目标与只读仓库接口；解析/选文覆盖未知仓库、跨仓库、完整锚点、路径与源码恢复。运行时覆盖 default/v2 普通消息/持球通知、仓库迟到与项目切换。后端使用隔离临时 Git 仓库，未连接运行实例数据。

上游复核指出的跨工作树文件、同名路径与跨段选文、无空格 PR、自定义提交链接文字问题均已修正。6 份前端回归增加到 232 项，连续两轮全过；工作区与选文准入后端 21 项通过，Web 类型与全仓 Biome 检查通过。图查询在该公开检出不可用的情况如上记录，不冒充已验证。

渲染次数用例原先只冻结 iframe 的 `Date.now`，宿主 `chatModels.ts` 仍按真实时间计算运行秒数。宿主时钟推进一秒可稳定复现同一条“预期 1、实际 2”断言；现在同时冻结两处时钟并恢复 spy，产品渲染调度没有改动。旧选择计数代码的浏览器反证也能复现两个有效选段计数为 2 和 0；修正后均为 1，真正重复原文仍计为 2 并由服务端拒绝。

浏览器交互测试的内部循环覆盖 default/v2 × 桌面/390px 深色窄屏、双主题无仓库，以及双主题 × 同名路径、跨段选文和真正重复原文。这些循环组合未分别登记为 runner test，不累加为测试通过数。消息与 GitHub 仓库回执是合成夹具，导航通过浏览器拦截核对。文件解析和预览走真实 Workspace 路由，A、B 两个隔离临时目录均放置内容不同的 `docs/SOP.md`，正文与末尾入口分别在工作台选中 B 时验证实际读取 A；选文载荷送入真实 `MessageSelectionResolver`。全程不连接运行实例数据或写入真实单据。

第二轮上游复核已确认前述 P1/P2 关闭，同时指出文件解析响应倒序返回的竞态。新增运行时回归先复现旧响应覆盖后一次打开、跨会话与切走再返回后仍打开旧文件，以及过期失败响应弹提示；修正后通过。双主题 Chromium 再增加各 4 个竞态场景：延迟第一条真实文件解析响应，分别完成第二个消息文件打开、工作台文件打开、会话切换和切走再返回，再放行旧响应。最终预览保持 `Latest.md`，或保持当前会话且不弹旧预览，该轮 Node runner 汇总为 10 tests、10 pass、0 fail。文件读取仍使用隔离工作区的真实 API。

第三轮上游复核确认第二轮场景关闭，又定位到宿主动作完成与下一帧标签激活之间的竞态：第一次打开的程序 `afterSwitch` 会误取消第二次点击。此次按完整生命周期审查，统一了消息引用、工作台相对路径与绝对路径打开的意图，补上宿主动作完成后的校验，并将程序激活与主动标签切换区分。10 个运行时场景覆盖相对/绝对来源 × 后一次消息点击、工作台打开、主动文件标签选择、切会话与 A→B→A；前 5 项在旧代码上均以旧动作仍返回 true 失败，修正后全部通过。原有旧解析与过期不可读响应回归保持通过。

双主题 Chromium 各新增一个绘制顺序回归：真实 Workspace 解析和第一次宿主文件读取完成后，暂缓动作续接；真实鼠标点击第二个文件，再放行第一次动作和正常浏览器绘制，最后放行第二个文件的真实解析响应。未替换 requestAnimationFrame。旧头两主题均因第二次打开返回 false 失败；修正后旧动作返回 false、第二次返回 true，最终标签与预览都显示 `Latest.md`。该轮 Node runner 汇总为 13 tests、13 pass、0 fail。此轮不改文件内容读取、后端授权、主题资源或运行配置。

第四轮上游确认第三轮问题关闭，并指出绝对路径解析晚到时，外层返回 false 仍挡不住宿主已写入 SOP 的读取目标。此次检查所有 `setFileTarget`、`setWorkspaceWorktreeId` 和 `setOpened` 边界：相对路径的动态导入、绝对路径解析与错误返回都在提交前核对同一打开意图；内容读取保留 AbortController/序号并增加目标身份与意图检查，重载和冲突重读也遵守同一边界。

浏览器夹具已整体换成真实 `useWorkbenchBindings`、API client、Workspace 解析和文件读取，删除了仿写的 `fileOpen` 状态更新。连接目录只在测试进程通过 `WORKSPACE_LINKED_ROOTS` 指向隔离临时目录，恢复原环境后退出，不改运行实例。新增双主题 × 后一次消息点击、工作台打开、用户文件标签、切会话与 A→B→A，共 10 个绝对路径场景；同时断言旧动作 false、标签/读取路径/可见正文仍为 Latest，且没有向旧 SOP 发起读取。前 8 个场景在旧头稳定失败；新的宿主单测分别在过期绝对路径提交、动态导入后写工作树、过期内容提交和有效性检查传递处观察到 4 个 RED。

修正后十份前端回归 **329/329**、双主题 Chromium 的 Node runner **24 tests / 24 pass / 0 fail**、Web 类型、全仓 Biome（13,640 文件）、capability tips 及差异检查通过。宿主传递可选有效性检查时保留其他动作原有的三个参数，不向普通动作追加 undefined；文件打开断言校验第四参数，未打开旧文件的断言按动作名检查全部调用。后端无改，沿用前轮 21/21，并由浏览器继续验证真实路由。

第四轮 fallback 扫描以 `1a186963b` 为基线：生产 `chat.js`、`project.js`、`useWorkbenchBindings.ts` 均净增 0。绑定中的 +3/-3 命中是读取开始、成功返回和失败返回三处已有条件增加同一有效性校验，均没有替代来源。开始处避免过期请求起读，成功处避免过期正文覆盖，失败处避免清空当前预览或显示旧错误；只在外层检查已由本轮 RED 证明来不及。真实提交目标是统一坐标，原 AbortController/序号继续处理传输取消和读取顺序。夹具净增 1、浏览器测试净增 2 是合成会话及场景分派，不构成产品回退链。

第五轮上游确认第四轮绝对路径问题关闭，并复现“Latest 标签已出现、正文待返回时，点击缺失 SOP 后 Latest 正文永久为空”。根因是第四轮让已提交目标持续依赖导航序号，新导航即使失败也使当前读取失效。此次将导航提交资格和已提交读取生命周期分开：宿主提交前继续检查最新导航和会话，提交后按目标对象及本次会话身份判断，后者在每次会话变化时更新，因此 A→B→A 不恢复旧读取。未回退请求序号，也没有为各失败出口增加恢复分支。

六种失败出口的真实宿主单测先观察到当前正文被丢弃的 RED；双主题实际鼠标点击、移动隔离临时文件、真实 Workspace 引用解析和延迟正文响应也均先红。修正后同时核对缺失提示、仍选中 Latest、读取路径与可见 `Latest file`。宿主补验内容失败能正常显示、成功替换目标与切会话/往返仍拒绝旧正文、无外部有效性参数时会话切换仍拒绝晚到的绝对路径提交。全部写入点复用同一目标有效性检查，包括初读成功/失败、重载与冲突重读；消息缺失、宿主解析缺失/拒绝、未连接目录、清单错误及网络异常都保留当前目标。第四轮的旧绝对路径不得起读用例仍通过。

第五轮最终十份前端 **340/340**（118.85 秒）、双主题 Chromium 的 Node runner **27 tests / 27 pass / 0 fail**、Web 类型、全仓 Biome（13,640 文件）、capability tips 和差异检查通过；强化旧正文内容断言后宿主 53 项再次通过。后端、公开 API、主题及运行配置无改，沿用 21/21 后端证据，浏览器继续调用真实 Workspace/选段接口。新增成本仅为一份会话身份和 2 个浏览器子测试（连同新增顶层 test，runner 总数由 24 增至 27），复用既有回归框架。

第五轮 fallback 扫描以 `c6be5b22a` 为基线，生产文件净增 0；只命中宿主测试净增 2、累计 5，因累计值提示自检。两处分别是把未打开内容归一为 null 供断言、以及将两种预期抛错情形并列判断，都没有替代数据来源。此次修复改变的是导航与读取的生命周期划分，未增加各失败分支的回退或恢复层。

第六轮最终十份前端 **342/342**（123.29 秒）、双主题 Chromium 的 Node runner **40 tests / 40 pass / 0 fail**、Web 类型、全仓 Biome（13,640 文件）、capability tips 与差异检查通过。新增 12 个子测试覆盖消息、绝对路径、真实鼠标标签 × 提交前后 × 双主题；连同新增顶层 test，runner 总数由第五轮 27 增至 40，既有检查保留。原问题在消息/绝对路径的 4 个提交后场景先红；同型用户标签读取及等待展示又各在两主题先红。宿主新增相对/绝对路径选择拒绝测试，确认不切工作树、不换目标也不起读；分发测试核对选择回调到达真实 owner。

第三轮绘制时序回归的新契约是宿主接受 SOP 时它已同步选中，故该动作返回 true；用例增加“第二次点击前已选中 SOP”的断言，随后 Latest 仍成功显示。尚未提交就过期的动作仍返回 false。渲染器用例按“先选择 PPTX、再交付其读取回执”核对等待时无旧图片，随后保留媒体、PPTX、DOCX 与元数据原断言。空模型曾不能清除局部绘制保留的图片，真实失败信号促使改用既有 `root.load` 加载模型，没有改主题或引擎。普通动作的同步 mock 和可设置行为保留，仅文件动作模拟选择握手；完整回归中发现的兼容性差异已修正。后端未改，沿用 21/21，浏览器继续调用真实 Workspace/选段接口。

第六轮 fallback 扫描以 `fd7276e56` 为基线：生产 `project.js` +1/-2、净 -1，其余生产文件净 0；新增 OR 只是同一选择的路径或工作树不匹配判定，没有替代内容来源。`runtime.test.ts` +4/-1、净 +3 触发自检：四处分别是挑选需延迟的相对/绝对动作、让普通动作或无选择回调的动作保持原 mock 行为、拒绝宿主失败或过期导航、把既有 undefined 成功回执转成选择握手确认。它们是测试契约的分派/断言条件，不是四层替代来源；泛化成所有动作的异步包装已实际破坏同步草稿与可设置 mock 两例，故保留只适用于文件的适配。真实状态验证仍由浏览器的生产绑定完成，不将整个渲染器测试改成昂贵浏览器旅程。浏览器 +2 是标签场景分派及关闭页面前释放测试等待，夹具净 0。本轮改变的是选择与读取的提交坐标，没有对失败导航逐分支回滚或补兜底。

第六轮修复提交 `231c7fbc4` 推送后，远端发现 `next` 已到 `8aa10469ad64255abb7d65c9513dd59ea5d01c8c`，唯一文本冲突位于 `VM.filePage`：本轮的加载模型与上游 DOCX 默认只读/编辑模式同处一段。正常合并保留两者，也保留上游插件启动和安装重叠修复；不重写已发布历史。冻结依赖在隔离工位离线同步到上游锁定的 vendored 合约 candidate.2，并保留开发依赖，不改运行实例配置。

合并后浏览器 Node runner 再次为 **40 tests / 40 pass / 0 fail**；工作区仓库、引用、选段及 DOCX 准入后端 **24/24**，API/Web 类型、全仓 Biome（13,642 文件）和 tips 通过。扩展至 14 份前端回归，首轮 **430/433**：插件原始投影夹具缺少上游新 `settleHold`/库存就绪契约，另两个主题的预览夹具未消费本轮选择回调。按真实契约修正两份夹具后 **20/20** 通过，其中包含原 3 个失败项；其余 413 项复用首轮通过证据，未放宽产品断言。DOCX 默认只读、编辑/返回只读、PDF/PPTX 高度、图片等待隐藏及第六轮边界均已核对。后端 DOCX 额外 RED 源于旧候选合约依赖，离线同步冻结版本后恢复，不改准入条件或跳过检查。

## 浏览器计数口径更正（2026-12-02）

通过数量只引用保存日志中的 Node runner `tests / pass / fail` 汇总。该 runner 同时计入顶层 test 和子测试；顶层 test 已包含其内部循环，不能把循环组合、子测试和顶层 test 再次相加。此前“46/34/32/22/20 场景通过”的总数不是 runner 计数，现撤回并以上文及下表的原始汇总替代。覆盖维度和功能断言没有变化，本次未重跑测试或修改功能。

| 轮次 | 保存的日志（均位于 `/tmp/`） | 顶层 test | 子测试 | runner tests / pass / fail |
| --- | --- | ---: | ---: | --- |
| 第二轮 | `clowder-artifact-race/browser-green.log` | 2 | 8 | 10 / 10 / 0 |
| 第三轮 | `clowder-artifact-activation/green-browser.log` | 3 | 10 | 13 / 13 / 0 |
| 第四轮 | `clowder-artifact-target-commit/green-browser.log` | 4 | 20 | 24 / 24 / 0 |
| 第五轮 | `clowder-artifact-selected-read/green-browser.log` | 5 | 22 | 27 / 27 / 0 |
| 第六轮、合并前后 | `clowder-artifact-atomic-selection/final-browser.log`、`merged-browser.log` | 6 | 34 | 两份均 40 / 40 / 0 |

第六轮日志中六个互不重复的顶层 test 对应下表；“计入汇总”已经包含该行的顶层 test，不另加一次顶层数量。最后一行的主题、宽度、选文与无仓库循环均位于同一个 test 内，没有各自的 runner 状态。

| 顶层 test 名称 | 子测试 | 计入 runner 汇总 |
| --- | ---: | ---: |
| `file selection and its reader commit together around a later missing navigation` | 12 | 13 |
| `a missing file navigation leaves the selected file body able to finish` | 2 | 3 |
| `late message file responses respect newer file requests and conversation switches` | 8 | 9 |
| `late absolute-path resolution cannot retarget the real workbench file reader` | 10 | 11 |
| `a completed file open cannot cancel a later click while its preview tab is appearing` | 2 | 3 |
| `ordinary messages and hold notices share compact artifact links in both themes and open native file preview` | 0 | 1 |
| 合计 | 34 | 40 |

原日志保持不变。按完整父子测试名称去重、逐行成功回执及日志 SHA-256 的本次审计明细保存在 `/tmp/clowder-artifact-atomic-selection/browser-count-audit.json`。第六轮技术验证仍绑定 `231c7fbc4` 和合并后的 `02bf7087c`；本次后续提交仅更正证据文字。

## 浏览器父测试的主题时间预算（2026-12-02）

[上游独立复核](https://github.com/zts212653/clowder-ai/pull/2134#issuecomment-7339271449) 在 `77f0d7652` 关闭了第六轮标签/正文错配 P2，并确认上述 40 项 runner 计数。另有非阻塞 P3：其机器两次运行时，选择提交父测试把两主题的 12 个子测试放进同一个 60 秒预算，导致整组中断；绝对路径父测试也出现同样的预算问题。按主题用原 60 秒时限分别运行可完成。本机旧合并日志中两组分别约 15.1 秒和 12.3 秒，没有复现该机器的超时；不把增加人为等待或放宽断言当作 RED。

本次仅把这两个已知超时的父测试各拆成 default / v2 两个独立注册，每个仍为 60 秒。34 个子测试和全部 50 处断言调用不变；静态 AST 比较确认 5 份子测试回调逐一相同，真实 Workspace、正文延迟、鼠标操作及会话切换检查仍由原回调执行。其他父测试保持原编排，未增加并行执行或全局超时。代价是多两次隔离夹具和浏览器启动；每次独立启动都在原 finally 中清理。生产代码、主题和运行配置无改。

整份双主题 Chromium 回归实际为 **42 tests / 42 pass / 0 fail / 0 cancelled / 0 skipped**（47.30 秒），包含 8 个父测试和 34 个子测试；相对原 40 项多出的 2 项只是父测试拆分，不代表新增功能覆盖。第六轮历史日志继续保留 40/40，不回改为 42。本次四个按主题拆分的父测试分别耗时 7.99、7.97、6.14、6.45 秒，均遵守原 60 秒时限。总耗时相对旧合并日志的 45.19 秒约多 2.12 秒；两次运行不是受控性能对照，不推导性能改善。日志与 SHA-256、原/新完整父子名称映射及逐行成功回执在 `/tmp/clowder-artifact-theme-budget/{browser.log,runner-audit.json,preserved-assertions.json}`。

## 远端 CI 终态与首次 Windows 超时（2026-12-02）

上述代码及测试编排提交 `c81178b4de9c2b05b378029138e030a1af188d1f` 的远端检查已全部终结：**19 SUCCESS / 1 SKIPPED / 0 失败 / 0 运行中**，最后一项完成于 `2026-12-02T09:03:43Z`。PR rollup 与该精确提交的 REST check-runs 逐项核对提交、状态与结论一致。[Windows workflow 46843350415](https://github.com/zts212653/clowder-ai/actions/runs/46843350415/attempts/2) 第二次运行成功；[installed-layout 作业 143338146535](https://github.com/zts212653/clowder-ai/actions/runs/46843350415/job/143338146535) 于 `09:03:06Z` 成功。此次文档补录未改变代码或测试，不把 `c81178b4d` 的检查冒称为后续文档提交重新运行的 CI。

第一次运行的 [installed-layout 作业 143329304414](https://github.com/zts212653/clowder-ai/actions/runs/46843350415/job/143329304414) 在 API 打包步骤失败。单独上传的隔离启动诊断工件 `15583984972` 中，`build.log` 第 115/118 行记录启动分析器在既有 90 秒截止时间触发 `AbortError`；第 90 行记录证据索引重建 683 份文档耗时 67,853 毫秒。日志为 44,725 字节，SHA-256 为 `e4ded5b9e5d792289e6e7443816fad3d2e8e23451d744ddaccbdb6648071a839`。该作业实际检出合并提交 `83241a17855523fb924093c26a43efd371b63938`，父提交为 `8c76fca126b83d4f16f8a274fa916183b44f5495` 与 `c81178b4de9c2b05b378029138e030a1af188d1f`。

同头第二次运行成功只证明本次未复现超时。首次启动超过截止时间的根因仍未确定，索引耗时、机器负载或新基线均未被证实为原因；未修改超时、断言、运行配置或产品代码。首次日志与诊断保存在 `/tmp/clowder-artifact-ci-c811-startup/`，终态 API 快照及核对结果在其 `final-c811/` 子目录。PR 继续保持 Draft，待维护者确认功能范围、Feature Doc 与正式审批；CI 通过不替代这些条件。

## 首次对齐公开 next@8e5（2026-12-02）

[维护者范围与基线意见](https://github.com/zts212653/clowder-ai/pull/2134#issuecomment-7342614043) 明确本单可独立于全量同步推进，以当前公开 `next` 对齐和验证；既有文件打开到 Workspace 的行为作为基线，新增引用识别、GitHub 跳转、消息末尾汇总仍在本单逐项核定。三项交互均保留，PR 继续 Draft，技术补验不代替范围确认与正式审批。[上游此前的独立复核](https://github.com/zts212653/clowder-ai/pull/2134#issuecomment-7340491702) 已关闭文件导航 P2 和父测试预算 P3，完整 Chromium 42/42、Windows 安装布局 6/6；首次 90 秒启动超时的根因仍未知。

本轮冻结公开基线 `8e5bde765082d3900e5e2417eb22b9cb514bb6bc`，在原分支正常合并。相对上一基线 `8aa10469a`，四个提交分别为 `d9701eba3`（MCP 工具描述）、`8c76fca12`（AGY 后台回执）、`dd740f1c2`（评估面语义降级时保留可读数据）、`8e5bde765`（最近列表及计数排除大厅）。16 个基线改动文件中，只有 `pr2067-followup-fixes.test.ts` 与本 PR 的文件集合重叠，两侧改动位于不同用例，自动合并无冲突。排除本实施说明后，本 PR 相对新旧基线的稳定 patch ID 相同；未改引用、文件导航、选文或测试编排，也未新增运行配置与依赖。

实质影响按依赖判断：侧栏最近列表会影响会话入口，因此补验 default/v2 的大厅排除、列表计数及会话切换；评估 hook 与 PDL 宿主共存，补验其可读降级与真实错误投影。两份集成用例 `pr2067-followup-fixes.test.ts`、`operations-bindings.test.ts` 合计 **38/38**。从既有 Chromium 文件选择两个父测试，覆盖双主题消息/持球通知的引用识别、无仓库上下文、正文与末尾两处真实鼠标打开 GitHub 新标签、去重汇总、划词准入、真实 Workspace 读取及会话切换的晚到响应，共 **10 tests / 10 pass / 0 fail / 0 cancelled / 0 skipped**（2 父 + 8 子，11.64 秒）。GitHub 目的页由浏览器拦截提供，验证真实点击、弹出页与完整 URL，不依赖外部登录。此次为按名称选择的增量旅程，历史全文件 42/42 保持原验证头。Web 类型、侧栏语法和差异检查通过。

仍适用的历史证据沿各自提交引用：完整导航提交边界、绝对路径和媒体预览的既有回归继续保留；本轮双主题正常旅程与会话切换补验验证合流后的入口。合流索引的 `packages/api`、`desktop`、MCP 回调代码、根 `package.json` 与锁文件，相对已通过 Windows 安装布局的实际合并检出 `83241a17855523fb924093c26a43efd371b63938` 逐字节无差异，复用其平台与相关后端报告，不冒称本机重跑 Windows/macOS。旧 `dff83753e` 的 CI 19 成功/1 跳过属于旧头；合流提交的远端检查另行跟踪。

基线来源、16 文件差异、代码补丁一致性、平台输入比对与被测索引树记录在 `/tmp/clowder-artifact-public-next-8e5/alignment.json`；命令、退出码及日志在同目录 `results.json`、`web.log`、`browser.log`、`web-types.log`。本轮复用隔离 HOME、临时工作树夹具、真实 Workspace/选段路由和受管无头 Chromium，未连接运行实例数据。

浏览器核对正文与末尾点击、新标签完整锚点、短 SHA 恢复、真实鼠标跨文件胶囊拖拽、原生文件预览、无常驻下划线、可选中文件按钮和布局边界。截图为本轮真实渲染：

| default 桌面 | v2 桌面 |
| --- | --- |
| ![default 桌面](sys-1.png) | ![v2 桌面](pkg-v2.png) |

| default 深色窄屏 | v2 深色窄屏 |
| --- | --- |
| ![default 深色窄屏](sys-1-mobile.png) | ![v2 深色窄屏](pkg-v2-mobile.png) |

从仓库根目录运行：

```sh
node packages/web/scripts/run-with-node-env-test.mjs pnpm --filter @cat-cafe/web exec vitest run src/pdl/__tests__/message-artifacts.test.ts src/pdl/__tests__/message-selection.test.ts src/pdl/__tests__/runtime.test.ts src/pdl/__tests__/plugin-raw-contract.test.ts src/pdl/__tests__/appearance-default.test.ts src/pdl/__tests__/composer-notice-typing.test.ts
node packages/web/scripts/run-with-node-env-test.mjs pnpm --filter @cat-cafe/web exec vitest run src/pdl/__tests__/workbench-bindings.test.ts src/pdl/__tests__/project-data-host.test.tsx src/pdl/__tests__/source-demand.test.tsx src/pdl/__tests__/workbench-held-projection.test.ts
pnpm --filter @cat-cafe/api exec node ./scripts/with-test-home.mjs node --import tsx --test test/workspace-chat-repository.test.ts test/workspace-chat-references.test.ts test/message-selection-resolver.test.js
pnpm --filter @cat-cafe/api exec node ./scripts/with-test-home.mjs node ../web/scripts/run-with-node-env-test.mjs node --test ../web/test/browser/pdl-message-artifacts.test.mjs
pnpm --filter @cat-cafe/api exec tsc
pnpm --filter @cat-cafe/web exec tsc --noEmit --incremental false
```

浏览器命令运行前，把 `PLAYWRIGHT_BROWSERS_PATH` 指向本机已安装的浏览器缓存，以便隔离 HOME 后复用同一份 Chromium。

2026-12-01 已按用户确认同步 `next@77ed9e9a937c3812cb3418d5dc2e32eecc33a6a8`，保留主干新分页与定位逻辑。PR #2134 仍为 Draft，供上游维护者确认范围及 Feature Doc；本文不自行分配 F 编号。旧托管预览已经到期，不承诺在线预览。尚未合入或部署。
