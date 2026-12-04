---
feature_ids: []
topics: [acceptance, maintenance, release-verification, process]
doc_kind: guide
created: 2026-12-02
---

# 用例集维护流程

> 面向 release owner、feature owner 和每日验收执行猫。用例集不是一次性清单，而是随 issue 与 PR 持续演化的资产。

## 1. Issue 复盘：事故怎么变成用例

### 触发条件

| 严重度 | 是否触发 | 要求 |
| --- | --- | --- |
| P0 / P1（线上阻断、安装或启动失败） | 总是触发 | 当天建立复盘，72 小时内更新用例集 |
| P2 用户可见回归且重复出现 | 触发 | 合并进既有用例，或补一条用例 |
| 纯内部重构、无用户可见面 | 不新增用例 | 必要时更新既有用例的 preconditions |

### 复盘四问

1. 这个故障有没有对应的 L0/L1 用例？
2. 如果没有：是缺用例，还是平台/表面覆盖不对？
3. 如果有但没拦住：是 steps 太弱（只点了一个按钮）、环境不对（没覆盖真实安装包）、还是执行时被跳过？
4. 最小的防回归用例是什么：新增一条、强化 steps/expected、提升等级，还是补平台？

### 落地规则

- 新增用例按 [test-case-format.md](test-case-format.md) 写完整字段；至少包含失败现场的可观察检查。
- 已有用例不够强：直接修改，不新建重复用例。
- 现有 L2 实际会阻断核心流程：升为 L0，并在 PR 写明升格理由（哪次事故、为什么必须阻断）。
- 修复未发布或未验证：用 `knownIssue` 登记 issue 与 `expectedUntil`；修复发布后**删除标记**，按普通用例管理。
- issue 关闭前，在 issue 或 PR 中写明"用例集影响：新增 / 修改 / 无需变更 + 原因"。

## 2. PR 合并刷新节奏

| 时机 | 要求 |
| --- | --- |
| 触及用户可见面的 feature PR | 同一 PR 或明确 follow-up 更新 `cases.json`；PR 描述中写明运行过的用例或"无需更新"的原因 |
| 安装器 / 桌面壳 / 更新链路改动 | 必须重跑相关 L0（安装、升级、冷启动、退出重启），并附证据路径 |
| 纯文档 / CI / 内部重构 | 不需要改用例；若行为面变化按上一行处理 |
| 每周巡检 | release owner 扫一遍本周合入但无用例变化的用户可见 PR，补缺口 |

每周巡检输出（贴到周报或固定线程）：

- 本周合入的用户可见 PR 数 / 其中更新了用例的数量；
- 新增或修改了哪些用例（id + 等级）；
- validator warning：仍缺 L0 的 feature / surface 清单；
- knownIssue 到期项与处理决定；
- 本周 full 运行结果、L0 失败项、blocked 原因汇总。

## 3. 评审规则

- 用例变更随 PR 评审，**不能自审自合**；至少一名非作者 review。
- **不删除正在失败的用例**，除非走第 4 节退役流程。
- **等级变更必须写理由**：哪次故障、影响面、为什么该等级；L2→L0 的升格尤其需要事故或明确阻断证据。
- 新增 L3 的 knownIssue 需要 issue 编号与到期日；L0 用例加 knownIssue 需要 release owner 明确同意。
- 禁止为了让校验通过而删减 steps/expected、删除 platform/surface 覆盖或关闭 `enabled` 隐藏失败。
- validator warning 不是阻塞项，但每周巡检必须解释为什么接受该缺口。

## 4. 退役策略

满足以下任一条件才可退役（从 `cases.json` 删除，git 历史保留）：

1. 对应功能已下线，或已被新的用例完整覆盖（在 PR 中写明替代用例 id）；
2. 连续两个季度无失败，且已被更上层的 L0/L1 用例覆盖（列出覆盖关系）；
3. 用例本身已不可执行（平台停止支持、环境无法复现），且已记录风险接受人。

退役 PR 必须写清：

- 退役原因；
- 替代用例或风险接受人；
- 最后一次运行结果。

不要用 `enabled: false` 长期隐藏失败用例；禁用只用于临时隔离（例如等待环境修复），且必须在 PR 与每周巡检中跟踪恢复条件。

## 5. 覆盖查询（release-verification 插件工具）

插件提供两个只读工具：

- `release_verification_cases`：按 `suite` / `level` / `platform` / `feature` / `tag` 过滤用例；
- `release_verification_coverage`：按 `feature` / `tag` 汇总覆盖（用例数、等级分布、最近运行 verdict）。

示例（工具入参形状以插件 manifest 为准）：

```json
// release_verification_cases: Windows 上所有 L0 用例
{ "suite": "smoke", "level": "L0", "platform": "windows" }

// release_verification_cases: 某功能的全部用例
{ "feature": "F273" }

// release_verification_coverage: 安装与更新链路的覆盖
{ "tag": "installer" }
```

使用规则：

- 想知道某个 F 号有没有验收：先 `release_verification_coverage`，看用例数与等级分布，再看是否有 L0。
- 想知道平台/表面缺口：用 `release_verification_cases` 过滤 `level=L0` + `platform`/`surface`，与 validator warning 对照。
- 每周巡检用 coverage 生成覆盖清单，与 `node scripts/acceptance/validate-suite.mjs` 的输出互相核对。
- 覆盖数字不等于质量：历史 0 失败不代表用例强，评审时看 steps 是否具体、expected 是否可观察。

## 6. 执行前检查清单

| 检查 | 通过标准 |
| --- | --- |
| 目标环境干净 | 全新安装或明确的原版本升级；不使用生产目录、不清用户数据 |
| 用例就绪 | `cases.json` 通过 validator；knownIssue 未过期；suite 选择正确 |
| 目标明确 | 记录安装包路径/appUrl、branch、commit、应用版本与 SHA-256（若适用） |
| 证据目录 | 每条用例一个证据目录；截图/日志命名可追溯到 caseId |
| 权限边界 | 执行猫不改产品代码、不放宽权限、不访问不属于该测试实例的端口 |
| 异常处理 | 失败先取证再重试；环境问题记 `blocked` 而不是 `failed` |
| 报告 | L0 失败清单、knownIssue 预期失败、blocked/skipped 原因分别列出 |
| 收尾 | 退出应用、确认无残留进程与端口；记录本 run 的 target 与版本 |

## 7. 相关文档

- [README.md](README.md) — 目的、等级、套件策略、报告契约与所有权。
- [test-case-format.md](test-case-format.md) — 字段、枚举、knownIssue 语义与 validator 行为。
- `docs/features/F340-release-verification-plugin.md` — 插件规格、阶段边界与 NOT VERIFIED 清单。
- `clowder-ai-plugins` 仓的 `packages/release-verification` — 插件实现、工具与 SKILL。
