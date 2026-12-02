---
doc_kind: note
topics: [chat, artifacts, markdown, design]
created: 2026-11-28
updated: 2026-12-02
---

# 消息交付物分段条

普通消息和系统持球通知共用宿主的引用展示能力，覆盖 default/v2。正文保留安静、可点击的等宽标记；末尾以一体式分段条收拢同类目标。主题可定制颜色、质感与间距，引用解析、交互和选文校验由宿主负责。

## 消息里的交付物入口

正文中的 PR、提交、Issue 和仓库文件可就地打开。长提交缩为七位、深层路径显示文件名，悬停保留完整值。GitHub 目标在新标签打开，完整 URL 的查询和评论锚点原样保留；文件复用原生工作台 `fileOpen`。末尾按 PR、提交、Issue、文件分组去重，同类共用一个单色 SVG，多个编号各自可点。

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
- 同一次文件打开使用同一份 `{id, threadId}` 意图，贯穿消息引用解析、相对/绝对路径的宿主动作及绘制后的标签激活；每个异步返回点在产生提示或激活标签前复查有效性。`rtOpen` 同步触发的 `afterSwitch` 只完成原意图，用户主动切换文件标签才产生新的意图。文件内容读取仍由原 `useWorkbenchBindings` 的 AbortController 与请求序号保护。
- 打开意图的有效性检查通过宿主 action 的可选第四参数传递，直到 `useWorkbenchBindings` 真正提交工作树和读取目标。绝对路径解析返回、相对路径动态导入返回后都先检查；过期失败同样不产生提示。成功提交后的读取目标只按目标身份和会话生命周期校验，内容返回、重载和冲突重读遵守同一边界；后一次导航尚未提交或失败时不取消当前读取。导航检查只约束前端生命周期，不进入 API 请求体，也不替代 Workspace 授权。用户主动切标签提交对应目标；程序激活沿用原意图。
- 不改写两套 Markdown 引擎，不增加第三方依赖，不修改运行配置或用户数据。

Canonical source：`chat-reference-project.ts#resolveChatProject` / `chatRepository`、`chat-reference-reader.ts#readChatReference`、`pull-request-changes.ts#repositoryFromRemote` 和 UI 的 `text-selection-readable.ts`。
Consumer evidence：`rg -n 'registerWorkspaceChatReferences|chat-repository|messageArtifactRepository|artifactFile|readableElementText' packages/api/src/routes packages/web/public/pdl-app packages/web/src/pdl/message-selection.ts packages/ui/src` 可重跑注册、授权、文件点击和选文消费链；仓库公开检出不包含 convention-graph workspace，图命令返回 `No projects matched`，不把它当成功覆盖。
Claim guard：`workspace-chat-repository.test.ts` 保护会话归属、调用身份、输入范围与未知远端；`runtime.test.ts` 保护异步缓存、跨工作树点击及解析失败不回退；Chromium 旅程使用真实 Workspace 路由和 `MessageSelectionResolver` 验证文件内容与选文准入。

## 验证与复现

第五轮修复的状态契约（来源：上游 [P2](https://github.com/zts212653/clowder-ai/pull/2134#issuecomment-7335410883)，沿原 Task 和本文已接受的文件预览范围）：导航请求和已提交读取目标有不同的生命周期。`project.js` 拥有待完成导航的序号及会话；`useWorkbenchBindings` 拥有已提交目标及其正文。新的点击立即使旧导航失效，但在成功提交另一目标之前，不取消仍选中文件的读取。缺失、拒绝、未连接目录、目录清单不可用和请求异常均保留当前目标，不靠恢复全局请求序号使旧导航复活。

宿主提交路径/工作树前仍检查导航有效性；提交后的正文、失败提示、重载及冲突重读只检查目标身份和本次会话生命周期。成功替换目标或切换会话使旧内容失效；A→B→A 不恢复旧读取。React 读取 effect 的 AbortController 和读取序号继续约束传输与重复读取。用真实宿主单测覆盖各失败出口和目标/会话替换，用双主题真实鼠标、临时移动的文件与真实 Workspace API 复现缺失提示、Latest 标签及最终可见正文，并保留第四轮旧绝对路径不得起读的回归。实现不增加常驻服务、网络请求或等待，也不扩大权限；代价是宿主为当前会话持有一个局部身份对象，避免失败导航误拦正常读取。

先红后绿覆盖行内目标与只读仓库接口；解析/选文覆盖未知仓库、跨仓库、完整锚点、路径与源码恢复。运行时覆盖 default/v2 普通消息/持球通知、仓库迟到与项目切换。后端使用隔离临时 Git 仓库，未连接运行实例数据。

上游复核指出的跨工作树文件、同名路径与跨段选文、无空格 PR、自定义提交链接文字问题均已修正。6 份前端回归增加到 232 项，连续两轮全过；工作区与选文准入后端 21 项通过，Web 类型与全仓 Biome 检查通过。图查询在该公开检出不可用的情况如上记录，不冒充已验证。

渲染次数用例原先只冻结 iframe 的 `Date.now`，宿主 `chatModels.ts` 仍按真实时间计算运行秒数。宿主时钟推进一秒可稳定复现同一条“预期 1、实际 2”断言；现在同时冻结两处时钟并恢复 spy，产品渲染调度没有改动。旧选择计数代码的浏览器反证也能复现两个有效选段计数为 2 和 0；修正后均为 1，真正重复原文仍计为 2 并由服务端拒绝。

浏览器保留原 6 个场景：default/v2 × 桌面/390px 深色窄屏，以及双主题无仓库；另增加双主题 × 同名路径、跨段选文和真正重复原文，共 6 个准入场景。消息与 GitHub 仓库回执是合成夹具，导航通过浏览器拦截核对。文件解析和预览走真实 Workspace 路由，A、B 两个隔离临时目录均放置内容不同的 `docs/SOP.md`，正文与末尾入口分别在工作台选中 B 时验证实际读取 A；选文载荷送入真实 `MessageSelectionResolver`。全程不连接运行实例数据或写入真实单据。

第二轮上游复核已确认前述 P1/P2 关闭，同时指出文件解析响应倒序返回的竞态。新增运行时回归先复现旧响应覆盖后一次打开、跨会话与切走再返回后仍打开旧文件，以及过期失败响应弹提示；修正后通过。双主题 Chromium 再增加各 4 个竞态场景：延迟第一条真实文件解析响应，分别完成第二个消息文件打开、工作台文件打开、会话切换和切走再返回，再放行旧响应。最终预览保持 `Latest.md`，或保持当前会话且不弹旧预览，共覆盖 20 个浏览器场景。文件读取仍使用隔离工作区的真实 API。

第三轮上游复核确认第二轮场景关闭，又定位到宿主动作完成与下一帧标签激活之间的竞态：第一次打开的程序 `afterSwitch` 会误取消第二次点击。此次按完整生命周期审查，统一了消息引用、工作台相对路径与绝对路径打开的意图，补上宿主动作完成后的校验，并将程序激活与主动标签切换区分。10 个运行时场景覆盖相对/绝对来源 × 后一次消息点击、工作台打开、主动文件标签选择、切会话与 A→B→A；前 5 项在旧代码上均以旧动作仍返回 true 失败，修正后全部通过。原有旧解析与过期不可读响应回归保持通过。

双主题 Chromium 各新增一个绘制顺序回归：真实 Workspace 解析和第一次宿主文件读取完成后，暂缓动作续接；真实鼠标点击第二个文件，再放行第一次动作和正常浏览器绘制，最后放行第二个文件的真实解析响应。未替换 requestAnimationFrame。旧头两主题均因第二次打开返回 false 失败；修正后旧动作返回 false、第二次返回 true，最终标签与预览都显示 `Latest.md`。连同既有场景共 22 个浏览器场景通过。此轮不改文件内容读取、后端授权、主题资源或运行配置。

第四轮上游确认第三轮问题关闭，并指出绝对路径解析晚到时，外层返回 false 仍挡不住宿主已写入 SOP 的读取目标。此次检查所有 `setFileTarget`、`setWorkspaceWorktreeId` 和 `setOpened` 边界：相对路径的动态导入、绝对路径解析与错误返回都在提交前核对同一打开意图；内容读取保留 AbortController/序号并增加目标身份与意图检查，重载和冲突重读也遵守同一边界。

浏览器夹具已整体换成真实 `useWorkbenchBindings`、API client、Workspace 解析和文件读取，删除了仿写的 `fileOpen` 状态更新。连接目录只在测试进程通过 `WORKSPACE_LINKED_ROOTS` 指向隔离临时目录，恢复原环境后退出，不改运行实例。新增双主题 × 后一次消息点击、工作台打开、用户文件标签、切会话与 A→B→A，共 10 个绝对路径场景；同时断言旧动作 false、标签/读取路径/可见正文仍为 Latest，且没有向旧 SOP 发起读取。前 8 个场景在旧头稳定失败；新的宿主单测分别在过期绝对路径提交、动态导入后写工作树、过期内容提交和有效性检查传递处观察到 4 个 RED。

修正后十份前端回归 **329/329**、双主题 Chromium **32 场景**、Web 类型、全仓 Biome（13,640 文件）、capability tips 及差异检查通过。宿主传递可选有效性检查时保留其他动作原有的三个参数，不向普通动作追加 undefined；文件打开断言校验第四参数，未打开旧文件的断言按动作名检查全部调用。后端无改，沿用前轮 21/21，并由浏览器继续验证真实路由。

第四轮 fallback 扫描以 `1a186963b` 为基线：生产 `chat.js`、`project.js`、`useWorkbenchBindings.ts` 均净增 0。绑定中的 +3/-3 命中是读取开始、成功返回和失败返回三处已有条件增加同一有效性校验，均没有替代来源。开始处避免过期请求起读，成功处避免过期正文覆盖，失败处避免清空当前预览或显示旧错误；只在外层检查已由本轮 RED 证明来不及。真实提交目标是统一坐标，原 AbortController/序号继续处理传输取消和读取顺序。夹具净增 1、浏览器测试净增 2 是合成会话及场景分派，不构成产品回退链。

第五轮上游确认第四轮绝对路径问题关闭，并复现“Latest 标签已出现、正文待返回时，点击缺失 SOP 后 Latest 正文永久为空”。根因是第四轮让已提交目标持续依赖导航序号，新导航即使失败也使当前读取失效。此次将导航提交资格和已提交读取生命周期分开：宿主提交前继续检查最新导航和会话，提交后按目标对象及本次会话身份判断，后者在每次会话变化时更新，因此 A→B→A 不恢复旧读取。未回退请求序号，也没有为各失败出口增加恢复分支。

六种失败出口的真实宿主单测先观察到当前正文被丢弃的 RED；双主题实际鼠标点击、移动隔离临时文件、真实 Workspace 引用解析和延迟正文响应也均先红。修正后同时核对缺失提示、仍选中 Latest、读取路径与可见 `Latest file`。宿主补验内容失败能正常显示、成功替换目标与切会话/往返仍拒绝旧正文、无外部有效性参数时会话切换仍拒绝晚到的绝对路径提交。全部写入点复用同一目标有效性检查，包括初读成功/失败、重载与冲突重读；消息缺失、宿主解析缺失/拒绝、未连接目录、清单错误及网络异常都保留当前目标。第四轮的旧绝对路径不得起读用例仍通过。

第五轮最终十份前端 **340/340**（118.85 秒）、双主题 Chromium **34 场景**、Web 类型、全仓 Biome（13,640 文件）、capability tips 和差异检查通过；强化旧正文内容断言后宿主 53 项再次通过。后端、公开 API、主题及运行配置无改，沿用 21/21 后端证据，浏览器继续调用真实 Workspace/选段接口。新增成本仅为一份会话身份和 2 个浏览器场景，复用既有回归框架。

第五轮 fallback 扫描以 `c6be5b22a` 为基线，生产文件净增 0；只命中宿主测试净增 2、累计 5，因累计值提示自检。两处分别是把未打开内容归一为 null 供断言、以及将两种预期抛错情形并列判断，都没有替代数据来源。此次修复改变的是导航与读取的生命周期划分，未增加各失败分支的回退或恢复层。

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
