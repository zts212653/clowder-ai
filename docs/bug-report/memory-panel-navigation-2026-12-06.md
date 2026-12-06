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
- `cd packages/web && pnpm exec vitest run src/pdl/__tests__/runtime.test.ts src/pdl/__tests__/memory-bindings.test.ts --maxWorkers 1 --reporter dot`：285 项通过；随后补充非记忆页导航隔离与资料库身份补全，再跑 7 项定向导航回归通过。
- `cd packages/web && node --test test/browser/memory-panel-navigation.test.mjs`：真实 Next 页面通过「右栏画像 → 原生返回 → 人物 → 扫描加载 → 空态 → 读取失败」。HTTP 夹具提供虚构 owner 数据，使用生产请求、绑定、渲染器和动作；没有连接线上服务或 Redis。测试退出后停止自己的服务器。
- Biome 错误级 lint、JS 语法和 `git diff --check` 通过。

浏览器实拍与运行坐标在 [证据目录](../../project-evidence/memory-panel-navigation-2026-12-06/result.json)：[画像](../../project-evidence/memory-panel-navigation-2026-12-06/profile-in-right-panel.png)、[加载](../../project-evidence/memory-panel-navigation-2026-12-06/deferred-loading.png)、[空态](../../project-evidence/memory-panel-navigation-2026-12-06/deferred-empty.png)、[错误](../../project-evidence/memory-panel-navigation-2026-12-06/deferred-error.png)。这是宿主默认样式加右栏落点声明的隔离验收，主题包效果由 Neo 的独立验收覆盖。

已知基线限制：web `tsc --noEmit --incremental false` 仅报原有 `runtime.test.ts:2313` 的 TS18046（`port.data.project` 为 unknown）。该行在基线提交已存在，本次没有修改该段；不能把此检查报告为通过。Capability tips 检查通过，保留 next 分支已有的旧锚点警告；当前 checkout 没有 architecture-ownership 检查脚本，不伪报执行。

## 独立审查 R1 修正

小多子的首轮审查发现基础旅程之外的 2 个 P1、1 个 P2，均先补失败回归，再在同一 PR 修正：

- **原分区被覆写**：读取条目或文档不再把 `ui.current.view` 改成 `all`。详情层独立投影，屏蔽底层资料库/召回/搜索等块；返回时恢复原分区。真实浏览器新增「搜索结果 → 文档 → 原生返回搜索结果」。
- **历史层与单槽读取不同步**：导航提交后按当前层的 `family/id/collection` 比对读取身份，不符时通过原生 owner 动作重读。等待时不显示上一条记录；不新增持久化缓存。导航参数携带 collection，自动解析出的文档来源也补入当前层，兼容主题动作。分类切换无论是否在详情里都清空该栏前进栈。检查覆盖连续 A/B 下钻、返回/前进、同锚点跨资料库文档，以及非记忆页不触发记忆读取。
- **续页状态遮住已读行**：已有条目时续读保持列表，失败用 PDL 原生 `stale` 提示与条目并排保留；没有条目才使用整块 loading/error。异常空页重复游标转可重试错误，停止自动续读。浏览器新增首屏有线索、跨空窗续读、503 后仍看得见原条目的检查。

同型检查覆盖 `memOpen`、`recallSource`、聊天记忆入口、原生返回/前进、分类与视图切换、主题兼容动作和分页的加载/空态/部分结果/失败/刷新/停读。状态归属明确：浏览条件属于原分区，详情坐标属于导航层，记录内容由原生 owner 读取；没有增加新的替代读取路径或 API/存储契约。

本地全仓 `pnpm check` 在未改动的 TTS Python 测试停下：系统 Python 3.9.6 没有 `anext`。改动文件的完整 Biome check 已通过；没有修改运行配置或放宽门禁。
