# 参与 Clowder AI（猫咖）贡献

欢迎提交 Bug 修复、跨端兼容性改进与轻量高价值增强。动笔前请先核对架构边界，避免投入精力写出与单机极简定位冲突的大 PR。

## 定位与明确不做（Non-Goals）

Clowder AI 是**本机纯 Go + SQLite（WAL）单进程多 Agent 工作台**，以下方向默认拒收：

1. **拒绝分布式/金融级过度防御**：不为“落库瞬间断电/`kill -9`”堆砌跨表事务对账、二阶段提交或外挂守护进程。
2. **合理建表、严禁多头状态源**：具备独立生命周期或独立子系统内聚状态时允许新建小表，严禁持久化 Jobs 队列表、Worker 池、独立 Task 状态机或空壳表，也不为躲建表向现有表盲目堆稀疏列；合法业务表由 `internal/store/schema_guard_test.go` 的 `TestStoreSchemaTableAllowlist` 登记校验，单表过宽由 `health-check` 预警提示。
3. **一 PR 一事**：不把确定性 bugfix 与新表、新协议或阻塞式运行期权限拦截混装。
4. **跨 CLI 全量对齐**：`runtime.BuiltinSpecs()` 是唯一真源，不接收只针对个别 CLI 硬编码的特判，须通过全部 `TestAllBuiltinHarnesses*Parity`。
5. **单二进制与 Windows 兼容**：不引入 Redis、CGO 或常驻外部守护；须通过 `TestWindowsCompat*` 与 Windows 交叉编译门禁。
6. **拒绝浅层补丁与复述式测试**：优先在统一机制层根治；通用代码禁写平台魔数（如裸 `syscall.Errno`）、禁吞错硬编文案；测试应验证真实行为与边界，提交者须对 AI 辅助产出的每一行代码负责。

## 先提 RFC 再动工的触发条件

满足以下任一条时，请先使用 **RFC 模板** 开 Issue 对齐方向：

- 新增 SQLite 表，或修改 `topics` / `messages` / `queue_entries` / `approvals` 核心状态流转
- `internal/engine/` 核心编排逻辑预计净增 > 300 行
- 引入新的持久化概念、权限拦截机制或重大多端交互变更

## 本地验证

```bash
make test               # 唯一全量代码门禁：健康棘轮 + gofmt + 前端 typecheck/test/首屏体积预算 + Windows 交叉编译 + go vet + go test -race ./...
make health-setup-merge # 可选：启用 .catscoop.ratchet.json 本地 Git 无冲突自动合并驱动
```

> 协作约定：普通 PR 对 `.catscoop.ratchet.json` 保持只读，无需顺手跑 `make health-ratchet`；合入 `main` 后由单线流水线自动维护唯一滚动收紧 PR，避免多人合并冲突。

完整开发红线与架构决策见 [AGENTS.md](AGENTS.md) 与 [docs/ADR.md](docs/ADR.md)。
