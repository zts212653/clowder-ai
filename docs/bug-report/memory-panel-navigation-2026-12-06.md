---
tips_exempt: "Restores existing memory navigation and paging; no new controls or user workflow."
---

# 宿主记忆：详情留在原栏，空扫描页继续读取

用户报告在右栏点击「共同画像」会把详情开到中间；人物线索为空时仍显示「更多」。本次修复宿主，主题 0.5.23 由 Neo 独立交付。没有修改主题源码、运行配置或持久化数据。

Architecture cell: existing PDL memory projection, navigation and owner read consumer.
Map delta: none.
Why: reuse declared destinations, navigation stacks and bounded scan cursors; no new owner, store or external contract.

## 行为与根因

- `memOpen` 捕获点击来源和主题声明的记忆落点，等 owner 读取成功后打开。右栏内的条目、搜索结果、召回来源及聊天人物卡片共用这条路径；默认主区布局仍按原布局工作。读取被拒绝时不跳转；多来源文档仍打开原选择菜单。
- 遗忘确认前记住详情所在栏，成功后退回该栏。原生返回时，列表投影按当前导航层隐藏保留的详情/文档，避免两者同时为空；保留读取结果供前进恢复。分类或视图切换经原生离开检查退出详情栈。
- Redis `SCAN` 的空窗口加非终止游标是合法响应。消费者自动越过这类窗口，在读到内容或扫描结束前保持加载态。后端每请求十轮上限与续点不变，没有新增索引或丢弃游标。错误保留已读线索；刷新从起点重新累计，源不再显示后停止续读。

## 验证

开发工位 `cat-cafe-memory-owner-navigation`，分支 `fix/memory-panel-and-deferred`，基线 `origin/next@d84009b39a9bca5599ca812100b62cd633207d09`。

先红后绿覆盖详情误开主区、关闭右栏的外部入口、原生返回空白、分类切换残留详情、空扫描续读及刷新残留旧线索。

- `pnpm --filter @cat-cafe/api build` 通过。
- `cd packages/api && node --test test/deferred-person-memory-owner-page.test.js`：3 项通过，保护扫描预算与分页完整性。
- `cd packages/web && pnpm exec vitest run src/pdl/__tests__/runtime.test.ts src/pdl/__tests__/memory-bindings.test.ts --maxWorkers 1 --reporter dot`：279 项通过。
- `cd packages/web && node --test test/browser/memory-panel-navigation.test.mjs`：真实 Next 页面通过「右栏画像 → 原生返回 → 人物 → 扫描加载 → 空态 → 读取失败」。HTTP 夹具提供虚构 owner 数据，使用生产请求、绑定、渲染器和动作；没有连接线上服务或 Redis。测试退出后停止自己的服务器。
- Biome 错误级 lint、JS 语法和 `git diff --check` 通过。

浏览器实拍与运行坐标在 [证据目录](../../project-evidence/memory-panel-navigation-2026-12-06/result.json)：[画像](../../project-evidence/memory-panel-navigation-2026-12-06/profile-in-right-panel.png)、[加载](../../project-evidence/memory-panel-navigation-2026-12-06/deferred-loading.png)、[空态](../../project-evidence/memory-panel-navigation-2026-12-06/deferred-empty.png)、[错误](../../project-evidence/memory-panel-navigation-2026-12-06/deferred-error.png)。这是宿主默认样式加右栏落点声明的隔离验收，主题包效果由 Neo 的独立验收覆盖。

已知基线限制：web `tsc --noEmit --incremental false` 仅报原有 `runtime.test.ts:2313` 的 TS18046（`port.data.project` 为 unknown）。该行在基线提交已存在，本次没有修改该段；不能把此检查报告为通过。Capability tips 检查通过，保留 next 分支已有的旧锚点警告；当前 checkout 没有 architecture-ownership 检查脚本，不伪报执行。
