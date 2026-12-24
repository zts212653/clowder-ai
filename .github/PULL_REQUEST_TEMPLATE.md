## 解决什么问题 & 根因证据

<!-- 用 1-3 句话说清真实 Bug 或痛点，并指明具体文件/行号或复现日志（不要复述代码改动）。关联 Issue 请写 Closes #编号 或 Refs #编号。 -->

## 为什么在这个层级改

<!-- 说明为什么选择当前的改动层级（例如能否在更上游的 Transport / 共享注册表 / 公共边界统一解决，而不是逐处改调用点）。若涉及新增 SQLite 表或 internal/engine 新增 > 400 行，必须先通过 RFC 并在此处关联 #编号。 -->

## AI 辅助与人工自审

<!-- 如实说明是否借助 AI 生成代码，以及你本人是否已逐行理解 diff、核对同类调用点并亲自运行验证。 -->

## 验证记录

<!-- 贴出实际运行过的命令与结果（例如 make test、cd web && pnpm typecheck && pnpm test；涉及前端改动请附截图）。 -->

## 性能影响与验证

<!--
非热路径写「不涉及」。热路径请列同机、同参数的前后 commit、耗时、峰值和稳态内存，说明退化原因及缺测项。

- `make bench-compare` 的 Go B/op 是每次操作分配量，峰值与稳态另测。
- `make bench-web-compare` 对照 streamHeapPeakMB 和 streamHeapAfterGcMB。
- `make bench-runtime` 对照进程树峰值和稳态 WorkingSet（共享页可能重复计入）。
-->
