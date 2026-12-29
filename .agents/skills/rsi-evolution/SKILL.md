---
name: rsi-evolution
description: 跨场景通用递归自进化（RSI）实验协议：定义 rsi/evolution.md 契约、物理基线棘轮、异构盲审、外环升尺（e1→e2）与离线看板（rsi/index.html）发布。
---
# 通用 RSI 递归自进化协议
> 判据：**换新会话后，下一只 Agent 能否凭磁盘基线、反例与规约自动避开同一颗雷？** 会话是控制面，`rsi/evolution.md` 是唯一账本，`rsi/index.html` 是只读报告。

## 一、科学双环
1. **科学内环与物理回退**：先写可证伪假设，从干净 `champion_ref` 在独立分支/worktree 分叉；跑输记 `## 死路` 后物理回退（禁覆脏区）。变异者≠评判者（独立复跑或异构盲评，未复验标 `待独立复验`）。
2. **只认实质晋级**：仅 `champion_ref` 实质晋级清零连续未晋级（改 `layer`/重贴基线/升 `epoch` 均不清零）。目标与战术解耦；仅数据集、目标或底线重构时升代 `e_k→e_{k+1}` 重测旧冠军与败例。
3. **事前算上限与查先验**：先算反事实上限/噪声底，收益落噪声底内即否决；开任意轨道先核 `prior_refs`、`## 先验与线索` 与 `## 死路`，按「主干覆盖×上限」优先验 `待实测` 先验。
4. **证据修尺（L1）与存在性反证**：本地代理连涨 ≥3 轮而外部未晋级时停微调，修尺对齐真实分布。仅外部真值出错才收紧边界；若外部更优解存在而本地连出 `NO-GO`，判定自设前提过窄，禁防御性焊门或冻结有效冠军。外部漂移先打最小 A/A 校准噪声底；易逝机会可拨小比例做硬正确性前提下的高信息熵诊断探针。
5. **低相关并行与同轨合室（`ρ→0`）**：并行 ≥2 线须黑盒契约派单（给缺口/契约/死路路径，禁微操图纸与在途互抄）、三维正交拉开至少两维（增量 vs Clean-Sheet / 机制族 / 异构模型），赢家做 `基线/A/B/A+B` 合池。留 3–5 轮闭门探索窗，禁短时腰斩，探索子室禁无穷模式；同轨设计与实现须合室闭环出可运行实物（禁纯纸面 `NO-GO`）。
6. **外环重审（Meta-Loop）**：同层 ≥3 轮、任意层 ≥5 轮或跨 ≥2 代未晋级，或遇刷分/新纠偏时先重审 `## 死路` 前提并按外部契约解封误杀方向。禁失真代理均值、禁批量 SHA 公证，离线复核成本 ≤ 单次外部真源评测。

## 二、`rsi/evolution.md` 契约
路径：`rsi/evolution.md` → `rsi/index.html`（UTF-8，表格禁裸 `|`，头部用 YAML frontmatter）。`metric/baseline/current/target` 仅单指标时可选；无实证留空实证三项；仅新实证更新 `evidence_at`，重刷禁续期；先核 `topic_id` 归属。
```yaml
---
title: 任务标题
subtitle: 联合演进目标
status: 等待独立复验
status_tone: amber          # green | amber | blue | danger
champion_ref: git:9a4f2c1
epoch: e2
topic_id: <完整话题 ID>
evidence_at: 2026-01-10T14:00:00+08:00
review_at: 2026-01-10T15:30:00+08:00
evidence_ref: reports/R7.md
prior_refs: docs/priors.md  # 可选先验路径，逗号分隔，归档禁删
last_progress: 一行最新实证结论
---
```
统筹派活前对照实时 `<environment>` 合并跑一次只读复查：`node "<rsi-evolution 技能目录>/scripts/render_report.mjs" --review "<账本路径>"`（缺文件/归属不符静默；限流顶班仅限当次禁焊永久禁令，主力可用即自动归位）。遇 `[账本自修信号]` 当轮修复，遇 `[外环熔断信号]` 停同向续派，请异构同伴或独立脚本反证。
- `## 约束锁尺`（核心节）：`seq | source | state | tone | quote | effect`（`state` 含 `已锁/已升代/已焊` 且不含 `待` 计已锁尺）。
- `## 先验与线索`（核心节）：`id | source | state | tone | summary | ref`（`state`：`常驻事实 | 待实测 | 验证中 | 已吸收 | 已证伪`）。
- `## 死路`（核心节）：`title | badge | tone | reason | reopen`。
- `## 轮次`（核心节）：`id | epoch | layer | result | note`（可选末尾加 `proxy_delta | truth_delta`；`layer`：`同层调参|换架构|升尺子|改势场`；`result` 负向词优先，首轮初始基线豁免，实质晋级写 `净收益|晋级|新冠军`）。
- **按需选填与热窗**：`## 棘轮`、`## 谱系`、`## 复验`（`state`：`晋级新基线/未晋级/待独立复验`）按需选填，缺省自动降级。热窗软目标 `≤120` 行（小任务可 `≤50` 行），留最近 10–15 轮 `## 轮次` + 生效 `## 死路` + `prior_refs` + 常驻/待实测/验证中；旧代归档 `rsi/archive/`（`render_report.mjs` 仍按 `200` 行报警，停高频无意义裁档）。

## 三、渲染与发布
渲染：`node "<rsi-evolution 技能目录>/scripts/render_report.mjs" rsi/evolution.md -o rsi/index.html`；发布：`clowder work publish rsi/index.html --slug "rsi-radar-<topic-short-id>" --title "RSI 演化看板" --silent --note "第 N 轮 ..."`。
仅在**实质晋级新冠军、升代（`e_k→e_{k+1}`）、外环换向或阶段里程碑**时重绘并 `--silent` 叠版，普通未晋级轮次不重刷看板；脱离猫咖直接双击打开离线 `rsi/index.html`（CSP `default-src 'none'`，0 脚本/网络）。

## 四、通用经验
1. **非 Git 伞形目录**：在真实改动子仓的独立分支/worktree 实验与回退，禁覆盖父目录。
2. **单任务单看板**：同一任务复用唯一 `--slug`（带话题/任务短标识隔离），停更旧门户防双写。
3. **多子题分块立尺**：`## 棘轮`（启用时）按「子题 + 代际」分块，禁混表跨代比指标。
4. **静态分片与单写者**：多线按窗口静态分工可用卡与 worktree，保留验空/互斥/释放；公共总账与看板由统筹单写。
