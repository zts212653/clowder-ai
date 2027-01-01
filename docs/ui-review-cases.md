# UI 返修案例库

本文档沉淀猫咖已合入的真实 UI / UX 返修案例（纯 Markdown 正反对照，不维护易失真的静态截图）。界面改动验收时请按需对照，避免重复踩坑。

---

## 1. 侧栏只留需要处理的数字

- **复现条件**：侧栏同时展示置顶、项目分组、手动分组与收件箱，切换窄栏并出现多位数未读。
- **反例与正例**：
  - 反例：给每个分区和项目标上话题总数，和未读角标抢注意力；收件箱或项目行右侧留出空占位，导致角标列错位。
  - 正例：总数一律不写（推翻 `#137` 的分区计数约定），只留未读、待处理角标和筛选结果的 `x/y`；折叠箭头、筛选和「⋯」悬停才出，平时不占宽度，角标贴右对齐。
- **同屏对照**：横向比较同屏的置顶、项目、手动分组与收件箱行的角标字号、色阶、`tabular-nums` 与右缘纵轴；项目名与话题标题左缘对齐。
- **自动守卫与人工复验**：
  - 源码：[../web/src/components/Sidebar.css](../web/src/components/Sidebar.css)、[../web/src/components/SidebarParts.tsx](../web/src/components/SidebarParts.tsx)、[../web/src/components/sidebar/SidebarProjectGroups.tsx](../web/src/components/sidebar/SidebarProjectGroups.tsx)、[../web/src/components/sidebar/TopicGroupsViews.tsx](../web/src/components/sidebar/TopicGroupsViews.tsx)
  - 测试：[../web/tests/sidebarView.test.ts](../web/tests/sidebarView.test.ts) → `project groups exclude extracted pinned topics from counts and cap nested tree depth at 1`
  - 边界：**仍需人工复验**窄栏、多位数下的实际字号、色阶与右列纵轴对齐，以及悬停前后文字不跳动。
- **来源**：PR [`#128`](https://github.com/meow-club/clowder-ai-air/pull/128)（[`e944cc31`](https://github.com/meow-club/clowder-ai-air/commit/e944cc31)）、PR [`#137`](https://github.com/meow-club/clowder-ai-air/pull/137)（[`31ccd045`](https://github.com/meow-club/clowder-ai-air/commit/31ccd045)）

## 2. 缺前置引导闭环

- **复现条件**：添加或重新启用记忆 MCP 时，自动摘要未开启或关联成员不可用。
- **反例与正例**：
  - 反例：只弹出静态「添加成功」提示，让用户关窗自行寻找设置入口（死文字指路）。
  - 正例：原位提供「设置自动摘要」按钮直开记忆设置视图；加载失败时原位提供「重试」。
- **同屏对照**：检查相邻内置 MCP / 工具卡片的状态提示、按钮数量与动词心智是否保持一致。
- **自动守卫与人工复验**：
  - 源码：[../web/src/components/library/useMcpBuiltins.tsx](../web/src/components/library/useMcpBuiltins.tsx)、[../web/src/components/app/AppWorkspaceShell.tsx](../web/src/components/app/AppWorkspaceShell.tsx)、[../web/src/components/MemoryView.tsx](../web/src/components/MemoryView.tsx)
  - 测试：[../web/tests/memoryViewUtils.test.ts](../web/tests/memoryViewUtils.test.ts) → `memory member readiness uses shared agent readiness`
  - 边界：**仍需人工复验**「设置自动摘要」与「重试」按钮的真实点击直达和状态反馈。
- **来源**：PR [`#112`](https://github.com/meow-club/clowder-ai-air/pull/112)（[`3ee62b9d`](https://github.com/meow-club/clowder-ai-air/commit/3ee62b9d)）

## 3. 拍板稿锁定版本与浮层遮挡

- **复现条件**：拍板卡挂载作品 v1 后作品又发布了 v2，用户先从桌面收件箱点击该拍板项跳转定位原卡，再点击卡内挂载的作品进入预览。
- **反例与正例**：
  - 反例：收件箱抽屉内再叠一层预览浮层，或预览错误打开最新 v2 而非拍板时锁定的 v1 快照。
  - 正例：点击桌面收件箱条目后收起浮层并定位原话题原卡，再点击卡内作品，在右侧工作台打开拍板时锁定的 v1 快照，返回时保留固定标签页。
- **同屏对照**：对比收件箱抽屉、原位拍板卡与右侧工作台标签栏的层级、遮挡关系与关闭/返回路径。
- **自动守卫与人工复验**：
  - 源码：[../web/src/components/InboxDrawer.tsx](../web/src/components/InboxDrawer.tsx)、[../web/src/components/InlineApprovalCard.tsx](../web/src/components/InlineApprovalCard.tsx)、[../web/src/lib/workbenchTabs.ts](../web/src/lib/workbenchTabs.ts)
  - 测试：[../web/tests/inboxDrawer.test.ts](../web/tests/inboxDrawer.test.ts) → `InboxDrawer renders as floating portal popover and App closes it on navigation`；[../web/tests/inlineApprovalCard.test.ts](../web/tests/inlineApprovalCard.test.ts) → `missing pins never select a newer or republished work`；[../web/tests/workbenchTabs.test.ts](../web/tests/workbenchTabs.test.ts) → `approval snapshot survives resolution and storage until ordinary reopen`、`inbox navigation hides overlays and returning from a failed preview respects fixed tabs`
  - 边界：**仍需人工复验**收件箱跳转、浮层遮挡解除与锁定版本预览的真实交互链路。
- **来源**：PR [`#114`](https://github.com/meow-club/clowder-ai-air/pull/114)（[`30c6cfbf`](https://github.com/meow-club/clowder-ai-air/commit/30c6cfbf)）、PR [`#125`](https://github.com/meow-club/clowder-ai-air/pull/125)（[`54d5d5cb`](https://github.com/meow-club/clowder-ai-air/commit/54d5d5cb)）

## 4. 长回复折叠居中同构

- **复现条件**：展开一条已完成的长回复后滚到底部，再执行收起。
- **反例与正例**：
  - 反例：展开按钮居中、收起按钮靠右，且两态外观与位置跳变不一致。
  - 正例：展开与收起两态复用 `.reply-toggle-pill`，共用正文中轴线；复制与分支等操作继续归属消息页脚。
- **同屏对照**：对比同一条消息及上下相邻消息的正文中轴、胶囊样式与页脚操作列布局。
- **自动守卫与人工复验**：
  - 源码：[../web/src/components/CollapsibleMessageBody.css](../web/src/components/CollapsibleMessageBody.css)、[../web/src/components/CollapsibleMessageBody.tsx](../web/src/components/CollapsibleMessageBody.tsx)、[../web/src/components/ChatTimelineRow.tsx](../web/src/components/ChatTimelineRow.tsx)
  - 测试：[../web/tests/messageFold.test.ts](../web/tests/messageFold.test.ts) → `timeline owns footer actions and the reply toggle exposes its controlled region and state`
  - 边界：**仍需人工复验**长回复展开/收起两态的居中对齐、滚动到底部时的胶囊视觉与悬浮态。
- **来源**：PR [`#108`](https://github.com/meow-club/clowder-ai-air/pull/108)（[`06d33f27`](https://github.com/meow-club/clowder-ai-air/commit/06d33f27)）

## 5. 长文本挤压与菜单溢出翻转

- **复现条件**：在窄侧栏、大字号或长标签条件下展开侧栏排序筛选菜单及其子菜单。
- **反例与正例**：
  - 反例：固定行高挤出长文本，右侧当前值与箭头被压缩甚至裁切，子菜单溢出视口。
  - 正例：左侧文本允许收缩省略，右侧当前值与箭头保留不被压缩，子菜单按可用空间自动翻转方向。
- **同屏对照**：横向核对同菜单下普通行、选中行与子菜单触发行的行高、左右内边距、箭头位置与溢出裁剪。
- **自动守卫与人工复验**：
  - 源码：[../web/src/components/SidebarViewMenu.css](../web/src/components/SidebarViewMenu.css)、[../web/src/components/SidebarViewMenu.tsx](../web/src/components/SidebarViewMenu.tsx)、[../web/src/lib/sidebarView.ts](../web/src/lib/sidebarView.ts)、[../web/src/styles/primitives.css](../web/src/styles/primitives.css)
  - 测试：[../web/tests/sidebarView.test.ts](../web/tests/sidebarView.test.ts) → `computeSidebarViewMenuPosition clamps vertical bounds and flips submenu only when left side has room`；[../web/tests/cssStructure.test.ts](../web/tests/cssStructure.test.ts) → `CSS guard: custom-pop primitives and menu rows prevent long-text wrap overflow`（注：该用例属通用规则守卫，其选择器未直接覆盖 `.sb-view-row`）
  - 边界：**仍需人工复验**窄侧栏、大字号与超长标签下的实际省略、不挤压与子菜单翻转效果。
- **来源**：PR [`#56`](https://github.com/meow-club/clowder-ai-air/pull/56)（[`bd39d92c`](https://github.com/meow-club/clowder-ai-air/commit/bd39d92c)），无关联 PR 的 CSS 补强提交 [`4bb6fb36`](https://github.com/meow-club/clowder-ai-air/commit/4bb6fb365ff1ae59ceb99afaf2bd3edeb36efeaa)
