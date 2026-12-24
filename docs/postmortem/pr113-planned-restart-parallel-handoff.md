# 计划重启后并行交接丢失汇总与回流

> 关联：PR `#113` · `origin/main` SHA：`eda906cd46df7fcaa43f0d0c3369c87fc6392417` · 日期：2026-12-20

## 1. 最小复现

- **前置条件**：话题内有至少 2 个可执行成员（`A`、`B`）与汇总人 `C`。
- **触发步骤**：
  1. 发起并行交接：`handoff A,B --parallel --then C`。
  2. 在 `A`/`B` 尚未全部完成时触发计划冷重启（`PreparePlannedRestart`）。
  3. 进程恢复后等待中断成员补完回复。
- **实机现象**：中断成员完成回复后，汇总人 `C` 永不唤醒，并行汇总摘要丢失；在无穷模式下，协调者还会抢先开启新一轮，打乱原有接力顺序。

## 2. 已证实根因与未证实范围

- **已证实**：
  - 旧实现仅依赖内存 `done chan` 与协程屏障等待并行完成，进程冷重启后内存态直接蒸发。
  - `settings` 表 v1 `PlannedRestartManifest` 原仅持久化单条 `Turns`，未持久化并行组结构与待汇总终态。
  - 无穷模式启动恢复顺序未让位于尚未收口的中断并行组。
- **修复落点**：
  - [../../internal/engine/engine.go](../../internal/engine/engine.go)：维护并恢复 `parallelGroup` / `pendingParallelFinals`。
  - [../../internal/engine/planned_restart.go](../../internal/engine/planned_restart.go)：在 manifest 中持久化 `PlannedRestartParallelGroup`。
  - [../../internal/engine/endless.go](../../internal/engine/endless.go)：在 `RecoverStartupTopics` 中确保并行组先于无穷模式协调者恢复。
  - [../../internal/localserver/localserver.go](../../internal/localserver/localserver.go)：计划重启排空与恢复衔接。
- **未证实范围 / 刻意不做**：
  - 仅覆盖计划冷重启；进程崩溃强杀与用户手动停止刻意不自动续跑。
  - Unix 零中断热交接排空另案处理（见 ADR 014）。

## 3. 逃逸原因

- 既有单测仅覆盖单进程内存并行回流与单人计划重启恢复。
- 缺少「双引擎共享同一 SQLite 跨重启」且「并行交接 / 审批 / 无穷模式交织」的端到端恢复用例，导致重启后屏障丢失与协调者抢跑在单测全绿下逃逸。

## 4. 关联回归测试与门禁

- 回归测试 [../../internal/engine/planned_restart_test.go](../../internal/engine/planned_restart_test.go)：
  - `TestPlannedRestartParallel`
  - `TestPlannedRestartPreservesThenReturnChain`
  - `TestPlannedRestartPrepareFlushesStreamsAndAtomicConsume`
  - `TestCrashAndManualStopNeverAutoResume`
  - `TestRecoverPlannedRestartTurnsSkipsAndResumes`
- 表结构门禁 [../../internal/store/schema_guard_test.go](../../internal/store/schema_guard_test.go)：
  - `TestStoreSchemaTableAllowlist`（复用 `settings` 表，零新表）

## 5. 关联 Issue / PR / SHA

- PR：`#113`（`https://github.com/meow-club/clowder-ai-air/pull/113`）
- `origin/main` 实入 Commit：`eda906cd46df7fcaa43f0d0c3369c87fc6392417`
- 日期：`2026-12-20`
