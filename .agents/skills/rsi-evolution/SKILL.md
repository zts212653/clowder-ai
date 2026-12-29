---
name: rsi-evolution
description: 通用递归自进化（RSI）协议：算子/代码演进、工程防腐 Meta-Loop 与无脚本 Skills/文档演化；定义 rsi/evolution.md、棘轮、盲审、升尺与看板。
---
# 通用 RSI 递归自进化协议
> 判据：**换新会话后，下一只 Agent 能否凭磁盘基线、反例与规约避雷？** 会话是控制面，`rsi/evolution.md` 是唯一账本，`rsi/index.html` 是只读报告。

## 一、科学双环
1. **内环与回退**：写可证伪假设，从干净 `champion_ref`（`git:<sha>`/worktree/文件快照 `snap:<id>`）在独立分支/worktree 分叉；跑输记 `## 死路` 后物理回退（禁覆脏区）。变异者≠评判者（独立脚本复跑或异构盲评，禁自报百分比，单 Agent 或限流时直跑独立脚本，未复验标 `待独立复验`）。
2. **实质晋级**：仅 `champion_ref` 实质晋级清零连续未晋级（改 `layer`/重贴基线/升 `epoch` 不清零）。目标与战术解耦；仅数据集、目标或底线重构时升代 `e_k→e_{k+1}` 重测旧冠军与败例。
3. **上限与先验**：先算反事实上限/噪声底，落噪声底内即否决；开任意轨道先核 `prior_refs`、`## 先验与线索` 与 `## 死路`，按「主干覆盖×上限」优先验 `待实测`。
4. **修尺（L1）与授权边界**：代理连涨 ≥3 轮而外部未晋级时停微调，修尺对齐真实分布。外部真值出错才收紧边界；若更优解存在而本地连出 `NO-GO`，判定前提过窄，禁防御性焊门或冻结有效冠军。外部漂移时在资源与授权允许下做最小 A/A 对照（单次对照不外推跨题噪声分布）；诊断探针豁免代理门槛但严守硬正确性与授权。
5. **正交并行与同轨合室（`ρ→0`）**：并行 ≥2 线须黑盒派单（禁微操图纸与互抄）、三维正交拉开两维（增量 vs Clean-Sheet / 机制族 / 异构模型），赢家做 `基线/A/B/A+B` 合池。留 3–5 轮闭门窗，禁短时腰斩，探索子室禁无穷模式；同轨合室闭环交付可验证实物（代码/二进制/候选稿）或可复现决定性止损证据。允许非瓶颈区微小开销换全局净赢，单策略受阻时换机制或分域快路+现役冠军兜底，禁停于无解证明。
6. **外环重审（Meta-Loop）**：同层 ≥3 轮、任意层 ≥5 轮或跨 ≥2 代未晋级，或遇刷分/新纠偏时重审 `## 死路` 前提并解封误杀方向。禁失真代理均值与批量 SHA 公证，复核成本 ≤ 单次真源评测。

## 二、`rsi/evolution.md` 契约
路径：`rsi/evolution.md` → `rsi/index.html`（UTF-8，表格禁裸 `|`，头部用 YAML frontmatter）。`metric/baseline/current/target` 仅单指标可选；时间用带时区 RFC3339，无实证留空实证三项；仅新实证更新 `evidence_at`，重刷禁续期；`prior_refs` 为可选先验路径（逗号分隔，归档禁删）；先核 `topic_id` 归属。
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
prior_refs: docs/priors.md
last_progress: 一行最新实证结论
---
```
统筹派活前对照实时 `<environment>` 合并跑一次只读复查：`node "<rsi-evolution 技能目录>/scripts/render_report.mjs" --review "<账本路径>"`（缺文件/归属不符静默；先看返回再派单，禁与派单串同一命令；无活或外部阻塞时 0 工具回复以保留连续三轮自动暂停；限流顶班仅当次，主力可用自动归位）。遇 `[账本自修信号]` 当轮修复；遇 `[外环熔断信号]` 停同向续派，请异构同伴或独立脚本反证。
- `## 约束锁尺`（核心）：`seq | source | state | tone | quote | effect`（`state` 含 `已锁/已升代/已焊` 且不含 `待` 计已锁尺）。
- `## 先验与线索`（核心）：`id | source | state | tone | summary | ref`（`state`：`常驻事实 | 待实测 | 验证中 | 已吸收 | 已证伪`）。
- `## 死路`（核心）：`title | badge | tone | reason | reopen`。
- `## 轮次`（核心）：`id | epoch | layer | result | note`（可选 `proxy_delta | truth_delta`；`layer`：`同层调参|换架构|升尺子|改势场`；`result` 负向词优先，首轮基线豁免，突破轨迹只显示最近 12 次晋级，优先标 `truth_delta`，晋级写 `净收益|晋级|新冠军`）。
- **可选三节**（缺省降级）：`## 棘轮`（`### eN` + 末列 `裁决`、可选 `role`；另起 `###` 无裁决宽表，首列 `日期`（YYYY-MM-DD），每列一图，如 `~#105 (80.99)` 或 `120ms`，缺测留空，`> 越低越好 目标 100` 可标方向和目标）、`## 谱系`（`id|parent|label|state|tone`）、`## 复验`（`mutator|judge|state|tone|detail`，正序，`state`：`晋级新基线/未晋级/待独立复验`，有复验时按序记录保 4 连败熔断）。
- **热窗软目标**：`≤120` 行（小任务 `≤50`），留近 10–15 轮 `## 轮次` + 生效 `## 死路` + `prior_refs` + 常驻/待实测/验证中；旧代归档 `rsi/archive/`（`render_report.mjs` 按 `200` 行报警，停高频裁档）。

## 三、渲染与发布
渲染：`node "<rsi-evolution 技能目录>/scripts/render_report.mjs" rsi/evolution.md -o rsi/index.html`；发布：`clowder work publish rsi/index.html --slug "rsi-radar-<topic-short-id>" --title "RSI 演化看板" --silent --note "第 N 轮 ..."`。
仅在**实质晋级、升代（`e_k→e_{k+1}`）、触发外环熔断/换向或阶段里程碑**时重绘并 `--silent` 叠版，普通未晋级轮次不重刷；脱离猫咖双击打开离线 `rsi/index.html`（CSP `default-src 'none'`，0 脚本/网络）。

## 四、通用经验
1. **非 Git 伞形目录**：在真实子仓独立分支/worktree 实验回退，禁覆父目录。
2. **单任务单看板**：复用唯一 `--slug`（带短标识隔离），停更旧门户防双写。
3. **多子题分块立尺**：`## 棘轮` 按「子题 + 代际」分块，禁混表跨代比指标。
4. **静态分片单写者**：多线静态分工独占资源（算力卡/环境）与独立 worktree，禁硬编码永久编号，保留验空/互斥/释放；总账与看板统筹单写。
