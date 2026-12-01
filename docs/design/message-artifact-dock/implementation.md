---
doc_kind: note
topics: [chat, artifacts, markdown, design]
created: 2026-11-28
updated: 2026-12-01
---

# 消息交付物分段条

普通消息和系统持球通知共用宿主的引用展示能力，覆盖 default/v2。正文保留安静、可点击的等宽标记；末尾以一体式分段条收拢同类目标。主题可定制颜色、质感与间距，引用解析、交互和选文校验由宿主负责。

## 消息里的交付物入口

正文中的 PR、提交、Issue 和仓库文件可就地打开。长提交缩为七位、深层路径显示文件名，悬停保留完整值。GitHub 目标在新标签打开，完整 URL 的查询和评论锚点原样保留；文件复用原生工作台 `fileOpen`。末尾按 PR、提交、Issue、文件分组去重，同类共用一个单色 SVG，多个编号各自可点。

简写 `PR #12`、`#123` 和 SHA 使用当前会话项目的 GitHub `origin`，例如 `acme/app`。宿主异步读取项目仓库，不阻塞首屏；项目缓存最多 64 项、60 秒有效，同项目复用读取。首次未读到或项目无 GitHub 仓库时，这些简写保持普通原文，绝不绑定到预设仓库。完整 GitHub URL、显式 `owner/repo#N` 和相对文件引用仍可识别。切换项目或异步读到仓库后，即使 Markdown 未变，也会重新计算消息展示。

跨仓库编号保持独立；同仓库的编号已明确为 PR 时，不重复列作 Issue。完整 SHA 与无歧义的短 SHA 合并。代码块、行内命令、公式和普通网页链接保持原用途。文件识别不证明文件存在，实际读取沿用工作台权限与准入检查。

## 宿主边界

Architecture cell：现有 Workspace 会话/项目读取、PDL 聊天投影和 UI 选文读取。
Map delta：现有 owner 内新增只读仓库上下文消费方，无权限所有权迁移。
Why：仓库目标是宿主数据语义，不能由主题或固定仓库字符串决定。

- 所有新脚本、样式和词条位于 `packages/web/public/pdl-app/`，由 `src/pdl/runtime.ts` 加载并携带构建缓存标识。`public/pdl/` 及其 `load-order.json` 相对当前基线没有差异。
- `GET /api/workspace/chat-repository?threadId=…` 只接受会话 ID。与现有聊天引用读取一样，先核对直接人类身份和会话归属，再用 `resolveChatProject` / `chatRepository` 校验已注册工作区、项目根和 Git `origin`。只返回 `repository`，不返回本机路径；拒绝调用者传入 `projectPath`，无 GitHub 远端时返回 null。
- 识别器本身无网络、存储或文件访问；独立的上下文读取负责异步项目缓存。消息缓存同时比较正文和仓库，避免旧目标残留。
- 行内链接使用安全的新标签属性，样式无常驻蓝色下划线。文件按钮明确允许文本选中，缩略值沿用 `data-quote-source-text`；跨胶囊拖拽仍恢复完整原文。有缩略值时不提交失真的 DOM 字符偏移。末尾控件不参与正文引用计数，原卡片内容歧义保护仍保留。
- 不改写两套 Markdown 引擎，不增加第三方依赖，不修改运行配置或用户数据。

Canonical source：`packages/api/src/domains/workspace/chat-reference-project.ts#resolveChatProject` / `chatRepository` 与 `pull-request-changes.ts#repositoryFromRemote`。
Consumer evidence：`rg -n 'registerWorkspaceChatReferences|chat-repository|messageArtifactRepository' packages/api/src/routes packages/web/public/pdl-app` 可重跑注册、授权和前端消费链；仓库公开检出不包含 convention-graph workspace，图命令返回 `No projects matched`，不把它当成功覆盖。
Claim guard：`workspace-chat-repository.test.ts` 保护会话归属、调用身份、输入范围与未知远端；`runtime.test.ts` 的异步项目上下文用例保护读取去重、首屏和缓存重算。

## 验证与复现

先红后绿覆盖行内目标与只读仓库接口；解析/选文覆盖未知仓库、跨仓库、完整锚点、路径与源码恢复。运行时覆盖 default/v2 普通消息/持球通知、仓库迟到与项目切换。后端使用隔离临时 Git 仓库，未连接运行实例数据。

本轮 6 份前端回归共 226 项、10 项后端工作区测试通过；API 与 web 类型检查、JS/TS Biome、capability tips 和差异检查通过。图查询在该公开检出不可用的情况如上记录，不冒充已验证。

浏览器一项旅程覆盖 6 个场景：default/v2 × 桌面/390px 深色窄屏的 4 个场景，以及 default/v2 无仓库的 2 个场景。使用生产 PDL 脚本、模型和主题包；消息及仓库接口回执是隔离夹具，GitHub 导航通过浏览器拦截核对，不访问或写入真实单据。文件预览读取当前 checkout 的实际 `docs/SOP.md`。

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
pnpm --filter @cat-cafe/api exec node --import tsx --test test/workspace-chat-repository.test.ts test/workspace-chat-references.test.ts
node packages/web/scripts/run-with-node-env-test.mjs node --test packages/web/test/browser/pdl-message-artifacts.test.mjs
pnpm --filter @cat-cafe/api exec tsc
pnpm --filter @cat-cafe/web exec tsc --noEmit --incremental false
```

2026-12-01 已按用户确认同步 `next@77ed9e9a937c3812cb3418d5dc2e32eecc33a6a8`，保留主干新分页与定位逻辑。PR #2134 仍为 Draft，供上游维护者确认范围及 Feature Doc；本文不自行分配 F 编号。旧托管预览已经到期，不承诺在线预览。尚未合入或部署。
