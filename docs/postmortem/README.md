# 重大逃逸事故档案（Postmortem）

本目录仅沉淀**已合入 `main` 闭环**、且满足准入门槛的重大事故标杆，帮助后续开发与 Agent 在改相关底座前一眼避坑。

## 档案索引

| 编号 | 事故标题 | `origin/main` SHA | 日期 |
|---|---|---|---|
| PR `#113` | [计划重启后并行交接丢失汇总与回流](pr113-planned-restart-parallel-handoff.md) | `eda906cd` | 2026-12-20 |
| PR `#139` | [Windows 工位清理 Junction 安全解除与 Git 移除结果核验](pr139-windows-worktree-junction-removal.md) | `b1f0c04e` | 2026-12-21 |
| Issue `#126` | [SSE Broker 满队静默丢完成事件与 FTS5 流式写放大](issue126-sse-broker-overflow-and-fts5-write-amp.md) | `3645c8a8` | 2026-12-21 |
| `v2.0.42–47` | [公开自动更新解析 GitHub Release 数字 ID 失败逃逸](updater-github-release-id-unmarshal.md) | `79870ff7` | 2026-12-21 |
| PR `#2757` | [Windows 冷重启中断发起重启的 Agent 与回合续接失败](../../docs/postmortem/pr2757-cold-restart-agent-self-kill.md) | `b735dd16` | 2026-12-28 |

## 准入门槛（反流水账）

- **仅收**：已在 `main` 闭环的「单测/门禁全绿却真机或高压逃逸」或「隐蔽系统性 / 跨平台 / 热路径缺陷」重大事故；每篇必须绑定真实 `origin/main` Commit SHA 与新增回归测试或门禁。
- **拒收**：普通单点 Bug、开发过程流水账、纯文案/视觉返修（归 [docs/ui-review-cases.md](../ui-review-cases.md)）、尚未闭环的猜测性排查。
- **篇幅与命名**：单篇严控约 1 页（60–100 行 Markdown）；文件命名 `<ref>-<short-kebab-slug>.md`；引用仓内文件一律使用相对路径（二级目录下带 `../../` 前缀），禁止脆弱行号锚点。

## 5 段固定模板

新增档案请复制以下结构（勿在模板外堆过程日志）：

```markdown
# <标题>

> 关联：<Issue/PR 号> · `origin/main` SHA：`<full-sha>` · 日期：YYYY-MM-DD

## 1. 最小复现
- 前置条件、触发步骤与实机现象。

## 2. 已证实根因与未证实范围
- 已证实：源码路径（如 `../../internal/<pkg>/<file>.go`）与机制事实。
- 未证实范围 / 刻意不做：明确边界，禁止越界脑补。

## 3. 逃逸原因
- 既有单测/CI 全绿为何仍漏网。

## 4. 关联回归测试与门禁
- 回归测试：相对路径链接 + 精确测试函数名（禁写行号锚点）。
- 静态/运行时门禁：相关守卫测试或检查脚本。

## 5. 关联 Issue / PR / SHA
- Issue / PR 号、`origin/main` 实际合入 Commit SHA 与日期。
```
