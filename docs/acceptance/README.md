---
feature_ids: []
topics: [acceptance, release-verification, windows, macos, testing]
doc_kind: guide
created: 2026-12-02
---

# 发布验收用例集（Acceptance Suite）

> 维护者：release owner + 相关 feature owner | 机器可读真相源：[cases.json](cases.json) | 最近更新：2026-12-02

## 为什么需要这套用例

`next` / `next-windows` 每天合入多个 PR。CI 能证明单测、类型检查与构建，却证明不了下面这些只在真实机器上发生的事：

- Windows 安装包能否装完、首启能否进入主界面、同目录升级是否保留数据；
- macOS DMG 的 Gatekeeper 首次打开、数据目录是否落在用户 Library；
- Electron 壳的托盘退出、单实例、更新检查、冷启动耗时；
- 真实安装环境下的 native/ACP 载体启动与回复；
- 桌面数据根与系统临时目录、HOME 的隔离边界。

这些回归一旦漏到用户手里，修复成本远高于在验收机上发现。用例集把"某只猫临场想起来查一下"变成版本化、可重复、可审计的清单。

## 谁在执行

| 角色 | 职责 |
| --- | --- |
| release-verification 插件 | 通过 Host 的 schedule 资源每天 00:00（Host 本地时区；操作机为 UTC+8 时即 00:00 UTC+8）触发，也支持手动触发；逐条发用例、收 verdict、生成报告 |
| 执行猫 | 一只启用 computer use 的 Codex 猫：打开真实界面、按 steps 操作、记录截图/日志，不改产品代码 |
| release owner | 维护套件等级与运行策略，review 用例变更，处理 L0 失败 |
| feature owner | 保证自己功能对应的用例准确、可执行，PR 中同步更新 |

一次运行的基本协议：`start → next-case → record-case → report`。插件按 catalog 顺序发放用例，执行猫对每条用例给出 `passed / failed / blocked / skipped` 与证据路径，运行结束后报告投递到配置的线程。

## 等级 L0-L3

| 等级 | 定义 | 失败后的含义 |
| --- | --- | --- |
| **L0** | 阻断安装、启动与核心闭环：安装/升级、冷启动、首启、收发消息、退出重启 | 阻断发布，需要当天有人处理；smoke 只跑这一级 |
| **L1** | 核心功能的 happy path：Workspace、插件、任务板、记忆、导出、更新检查、设置 | 记录缺陷并按严重度排期 |
| **L2** | 次要旅程与组合场景：多账号、离线状态、定时触发、长文本展开、打包转发 | 按常规缺陷处理 |
| **L3** | 边界、异常路径与已知风险：中文路径、中断安装、强制杀进程、端口冲突 | 记录并跟踪；允许登记 knownIssue 预期失败 |

完整语义与字段级规则见 [test-case-format.md](test-case-format.md)。

## 套件策略

- **smoke = 只跑 L0**：默认用于每日运行和 PR 合并后的真实环境回归。
- **full = L0-L3**：发版前、安装链路改动、或需要完整回归时运行。
- 选择规则由机器执行：smoke 只选 `enabled` 且 `level` 为 L0 的用例；full 选全部 `enabled` 用例；两者都只选 `platforms` 包含本次运行平台的用例（网页目标记为 `web`，安装包目标按真实 OS 记为 `windows`/`macos`）。
- 因此同一份 catalog 在不同目标上跑到的条数不同：网页目标只取 `web` 用例，Windows 安装包目标只取 `windows` 用例。
- 当前基线：**42 条（L0=11 / L1=13 / L2=11 / L3=7）**；smoke 在全部平台合计 11 条，full 42 条（单次运行按平台过滤后小于该数）。

## 报告契约（摘要）

| 内容 | 要求 |
| --- | --- |
| run 身份 | runId、suite（smoke/full）、target（安装包路径或 appUrl）、branch/commit、开始/结束时间 |
| 环境 | OS/arch、安装类型、应用版本、安装包 SHA-256（若适用） |
| 逐条结果 | caseId、verdict、notes、duration、evidence 路径 |
| 汇总 | 各等级通过/失败数；**L0 需要人处理的清单单独列** |
| 预期失败 | knownIssue 用例单独列，注明 issue 与 expectedUntil |
| 阻断与跳过 | blocked/skipped 的每条原因（环境不可用、前置缺失等） |
| 流量边界 | 只报告本 run 实际观察到的内容，不把未执行写成通过 |

报告不隐藏失败：网络环境、账号缺失、机器不可用一律记为 blocked 并写原因，而不是静默跳过。

## 用例如何随 issue 与 PR 演进

- **PR 驱动**：触及用户可见面的 PR 在同一 PR 或紧随的 follow-up 更新 `cases.json`；安装器、桌面壳、更新链路改动必须重跑相关 L0 并附证据。
- **Issue 复盘**：P0/P1 阻断必须回到用例集，回答"为什么这次没拦住"，并新增、强化或升格用例。复盘沉淀的用例应写 `origin: "issue"`、在 `background` 说明对应场景，并把 issue/PR 引用写进 `issues`；插件用例页会展示这些背景与关联。
- **knownIssue**：预期失败登记 issue 和到期日；**当它开始通过时，这是删除标记的维护信号**，不是保留"预期失败"的理由。
- **每周巡检**：review 本周合入但没有用例变化的用户可见 PR，处理 validator 的覆盖 warning 与 knownIssue 到期项。

完整流程、评审规则、退役策略和覆盖查询见 [maintenance.md](maintenance.md)。

## 运行与校验

```bash
# 校验 catalog（退出码 0 = 通过，1 = 失败）
node scripts/acceptance/validate-suite.mjs docs/acceptance/cases.json

# 机器可读摘要（供插件或 CI 消费）
node scripts/acceptance/validate-suite.mjs docs/acceptance/cases.json --json

# 校验器自身测试
node --test scripts/acceptance/validate-suite.test.mjs
```

CI：`pnpm check` 的 `check:artifacts` 会执行 `pnpm check:acceptance`（校验器测试 + `docs/acceptance/cases.json` 校验），用例目录改动会随 PR 被同一门禁检查。

validator 检查 `schemaVersion`、id 唯一与 kebab-case、等级/平台/表面/证据枚举、`steps`/`expected` 非空、L0 至少 8 条、knownIssue 形状等。**catalog 中出现的 feature 或 surface 没有 L0 用例时只给 warning，不失败**——warning 是每周巡检的覆盖信号，不是发布阻断。

## 目录

| 文件 | 作用 |
| --- | --- |
| [cases.json](cases.json) | 用例真相源，随 PR 审阅 |
| [test-case-format.md](test-case-format.md) | 字段、枚举、等级与 knownIssue 语义 |
| [maintenance.md](maintenance.md) | issue 复盘、PR 刷新、评审、退役、覆盖查询 |
| `scripts/acceptance/validate-suite.mjs` | 零依赖校验 CLI |
| `scripts/acceptance/validate-suite.test.mjs` | 校验器测试 |

## 所有权与边界

- **用例内容与等级**：本仓 PR review。release owner 负责整体策略；涉及的功能 owner 负责该 feature 用例的正确性。用例变更不能自审自合。
- **运行编排、报告与证据目录**：release-verification 插件（官方来源在 `clowder-ai-plugins` 的 `packages/release-verification`）；Host 保留 thread/message/plugin 生命周期所有权。
- **执行猫**：只操作真实环境、只读回产品状态、记录证据；验收运行中不得改产品代码、放宽权限、清理用户数据或访问无关端口。
- **证据存储**：本目录只放文本用例，不存截图、录屏或安装包；证据写入插件数据目录，报告里记录路径。
- **不做的事**：不替代 CI（静态检查/单测/构建仍归 CI）；初始阶段不自动 gating 合并（L0 失败给出信号，是否阻断由 operator 决定）；不验证内部实现细节，步骤与期望必须是电脑可观察的动作与结果。
- **关联规格**：插件需求与阶段边界见 `docs/features/F340-release-verification-plugin.md`；用例覆盖的既有功能文档在 `docs/features/`。

## 当前已知缺口（v1 基线）

- 16 个 feature 目前只有 L1-L3 覆盖、没有 L0 用例（validator warning 会列出）。这不代表它们不重要，而是 v1 先保证安装/启动/核心闭环阻断面；后续按 issue 复盘与每周巡检逐步补 L0 或明确接受该等级。
- 多账号（F320）、macOS 应用内更新（F273 Phase E）、安装中断恢复等仍处 in-progress，已用 knownIssue 标注预期失败边界，修复后必须回调用例。
- 真实安装包构建、真实 Codex computer-use 执行与首次定时运行属于插件侧的 NOT VERIFIED 边界，不在本目录被声明为已验证。
