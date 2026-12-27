---
name: rsi-evolution
description: >-
  跨场景通用递归自进化（RSI）实验协议：覆盖多维算子长跑、工程防腐 Meta-Loop 与无脚本 Skills/文档演化。定义 rsi/evolution.md 磁盘契约、物理基线棘轮、异构盲审（变异者 ≠ 评判者）、递归外环升尺（e1→e2）与离线透视看板（rsi/index.html）生成/发布流程。
---

<!-- ENCODING-GUARD: This file is UTF-8. In Windows PowerShell 5.1, use `Get-Content -Encoding UTF8`. -->

# 通用 RSI 递归自进化协议

> 核心判据：**清掉当前会话换气后，下一只 Agent 还能不能借助磁盘上的基线、反例、验收脚本和规约，自动避开同一颗雷？**

**会话（左栏消息 / 实时 Steer）是唯一控制面，磁盘上的 `rsi/evolution.md` 是唯一事实账本，`rsi/index.html` 是零按钮只读透视报告。**

## 一、科学双环

1. **科学内环**：每轮变更前先写可证伪假设；从干净基线 `champion_ref`（`git:<sha>` / worktree / 文件快照 `snap:<id>`）分叉实验；跑输先记录死路根因与重开信号，再**仅在独立分支 / 独立 worktree** 上物理回退（严禁覆盖用户脏工作区）；坚持**变异者 ≠ 评判者**（独立脚本复跑或异构队友盲评，未复验只能标 `待独立复验`，禁自报百分比）。
2. **事前匹配缺口**：立项前先算反事实理论上限（Oracle Upper Bound）。即使完全消除局部开销，最大收益仍不足目标缺口的 1/5 或落在测量噪声底内，直接否决该微调，禁为凑证伪报告耗费轮次。
3. **只认实质晋级**：仅 `champion_ref` 实质晋级清零连续未晋级轮数，改填 `layer`、重贴基线或递增 `epoch` 均不清零。仅当验收数据集、目标函数或硬底线实质重构到无法跨代混比时，才允许 `e_k → e_{k+1}`，用新尺重测旧冠军和旧坏样本。
4. **校准代理尺子**：离线大赢而外部真源不涨，或本地逼近理论/物理极限却仍距外部目标很远，必判代理分布失真或漏掉慢速退化悬崖。立即停止旧池微调，扩域扫描全部分支与边界盲区，用最小正交探针校准外部真源权重。
5. **递归外环（Meta-Loop）**：尾部未晋级连续同层调参 ≥3 轮、任意层 ≥5 轮或跨 ≥2 代，或发现刷分漏洞、人类新纠偏时，先重审 `## 死路` 的前提。按外部真实契约解封误杀方向，禁把容差加码为逐字节一致或凭窄样本否掉整条架构线。将反例与防偏经验固化为单测/守卫/Skill。

## 二、`rsi/evolution.md` 契约

固定路径：`rsi/evolution.md` → `rsi/index.html`（UTF-8；隔离脏文件可用独立 worktree 或 `.git/info/exclude`；表格单元格内禁裸 `|`）。

```yaml
---
title: SQLite / HTTP 服务性能优化
subtitle: P99 延迟与冷启动耗时联合演进
status: 等待独立复验
status_tone: amber          # green | amber | blue | danger
champion_ref: git:9a4f2c1
epoch: e2
last_progress: R7 · 14 分钟前
---
```

六个二级章节：
1. `## 约束锁尺`：`seq | source | state | tone | quote | effect`（`state` 含 `已锁`/`已升代`/`已焊` 且不含 `待` 才计入「已锁尺」）。
2. `## 轮次`：`id | epoch | layer | result | note`（`layer`：`同层调参|换架构|升尺子|改势场`；`result` 负向词优先，仅首轮初始基线豁免，实质晋级写 `净收益|晋级|新冠军`）。
3. `## 棘轮`：按 `### e2（当前生效）` / `### e1（已封存）` 分块，可选 `> 尺子：...`，表格末列 `裁决`（可附 `role` 标记 `champ`/`rejected`）。
4. `## 谱系`：`id | parent | label | state | tone`。
5. `## 死路`：`title | badge | tone | reason | reopen`。
6. `## 复验`：`mutator | judge | state | tone | detail`。

## 三、渲染与发布（复用猫咖 Works）

1. 生成零依赖自包含离线报告（CSP `default-src 'none'`，0 按钮 / 0 `<script>` / 0 网络请求）；渲染器随技能目录提供（同技能目录 `scripts/render_report.mjs`）：
   ```bash
   node "<rsi-evolution 技能目录>/scripts/render_report.mjs" rsi/evolution.md -o rsi/index.html
   ```
2. **猫咖宿主内**直接复用现成作品库（自动获得严格 CSP 沙箱、`v1→vN` 历史叠版、SSE 自动刷新、右栏「产出」直达与手机查看）。因 `slug` 全局唯一，**必须带话题/任务短标识防多话题串版**（如取 `$CLOWDER_TOPIC_ID` 前 8 位或稳定任务名）：
   ```bash
   clowder work publish rsi/index.html --slug "rsi-radar-<topic-short-id>" --title "RSI 演化看板" --silent --note "第 N 轮 ..."
   ```
   建议阶段里程碑正式发布；若需逐轮叠版请务必带 `--silent --note "第 N 轮 ..."` 避免刷屏时间线。
3. **脱离猫咖纯 CLI** 运行时，直接用浏览器双击打开离线 `rsi/index.html`。

## 四、通用经验

1. **非 Git 伞形目录**：先定位实际改动的子仓根，在子仓的独立分支 / 独立 worktree 做实验与物理回退，严禁在伞形父目录直接覆盖或就地回退。
2. **单任务单看板**：同一任务只维护唯一看板 slug（不同任务用话题/题目短标识隔离）；仅阶段里程碑用 `clowder work publish rsi/index.html --slug "<唯一 slug>" --title "RSI 演化看板" --silent --note "..."` 叠版，停更旧门户防双写。
3. **多子题 / 多算子分块立尺**：`## 棘轮` 下按「子题 + 代际」分别分块（每块独立尺子说明与表格），严禁混表跨代比指标。
