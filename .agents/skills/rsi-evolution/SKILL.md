---
name: rsi-evolution
description: 仅限 RSI 话题统筹（Lead）在主话题主持演进、维护 rsi/evolution.md、跑 --review 与发布看板时加载；被 topic spawn 派往子室的执行/复验 Agent 无需且禁读本技能。
---
# 通用 RSI 递归自进化协议
> **适用角色**：仅限 RSI 统筹（Lead）在主话题调用。子室执行/复验成员仅按派单契约与项目规则施工，无需加载本技能；隔离/换族子室严禁通读 `rsi/evolution.md` 总账。
> 判据：**换新会话后，下一只 Agent 能否凭磁盘基线、反例与规约避雷？** 会话是控制面，`rsi/evolution.md` 是唯一账本，`rsi/index.html` 是只读报告。

## 一、科学双环
1. **内环与回退**：写可证伪假设，从干净 `champion_ref`（`git:<sha>`/worktree/文件快照 `snap:<id>`）在独立分支/worktree 分叉；跑输记 `## 死路` 后物理回退（禁覆脏区）。变异者≠评判者。多成员时统筹禁直改被测源码自编自审，泛化考题复验见测试集硬编码直判失格。本地裁判默认锁 `eval/` 或 `judge/`，也可声明 `judge_ref: <目录>`（按 `champion_ref` 机检，变动须升代重测旧基线）。未复验标 `待独立复验`。
2. **实质晋级**：仅 `champion_ref` 实质晋级清零连续未晋级（改 `layer`/重贴基线/升 `epoch` 不清零）。目标与战术解耦；仅数据集、目标或底线重构时升代 `e_k→e_{k+1}` 重测旧冠军与败例。
3. **真值与上限**：开局先读外部真值规则/官方样例写 YAML `truth_ref`（禁未读盲撞）；落噪声底或主指标饱和禁续封新冠军；死路交付前查重，构思不受旧实现锚定。
4. **修尺（L1）与授权边界**：代理改善而真实未进时停微调，在资源与授权允许下做最小 A/A 对照或对齐真分布（单次对照不外推跨题噪声分布）。外部真值出错才收紧边界，禁防御性焊门或冻结有效冠军；诊断探针豁免代理门槛但严守硬正确性与授权。
5. **正交并行与赢后拆因（`ρ→0`）**：独立探索与并行 ≥2 线一律用 `clowder topic spawn "简短标题" --to <成员> --then <统筹> --prompt "目标"` 开独立子话题隔离上下文（禁主话题 `handoff --parallel` 混屏）、黑盒派单（禁微操图纸与互抄）、按不同思路族、机制与异构视角拉开正交；留 3–5 轮闭门窗，禁短时腰斩，探索子室禁无穷模式。执行端连 2 次无主目标读数主动收口回交；共享独占资源有待验竞争或任务长程连续时，按有限批次带 `review_at` 派单，到批或复查点完结在途实验即释锁 `--then` 回交，续批由统筹定。禁自造固定时长 schedule 看门狗。同轨合室闭环交付可验证实物或可复现决定性止损证据；**实质晋级后下一拍先用本地低成本尺子 1 轮 `拆因` 隔离最小增益主因再深挖/迁移**。
6. **失败换族**：每轮派单前写清分叉判据：若见 X 续 A，否则证伪前提或思路族 H，切 B，仅见 Z 重开 H。失败须改变下轮选择依据，把被推翻的前提和重开条件记入 `## 死路`。刷分或新纠偏时重审旧前提，解封误杀方向。
   遇 `[纠偏告警]` 先做最小校准或证伪 1 条旧前提。遇 `[换族]` 或内部思路的乐观上限不足以填平保底缺口，暂停本地迭代，先做 1 轮 `取经`（限 10–15 分钟，最多 2–3 个独立来源）。优先官方源码、高星可复现仓，同源只计一次；顶会或高引论文只取机制，不搬跨硬件数字，拒低质无代码论文。
   在 `## 先验与线索` 记「来源 → 新机制 → 实测瓶颈、乐观上限与保底缺口 → 最便宜的离线验证或微探针」，仍不足则测未知变量或认顶转题。禁失真代理均值与批量 SHA 公证，复核成本 ≤ 单次真源评测。

## 二、`rsi/evolution.md` 契约
路径：`rsi/evolution.md` → `rsi/index.html`（UTF-8，表格禁裸 `|`，YAML frontmatter）。`metric/baseline/current/target` 仅单指标可选，同代可收紧 `target`，改写 `metric`、放宽目标或更换单位须升代；时间用带时区 RFC3339，无实证留空实证三项；仅新实证更新 `evidence_at`，重刷禁续期；`prior_refs` 为可选先验路径（逗号分隔，归档禁删）；可选 `truth_ref`（逗号分隔）、`judge_ref`（仅本地裁判）；先核 `topic_id` 归属。
```yaml
---
title: 任务标题
subtitle: 联合演进目标
status: 等待独立复验
status_tone: amber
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
统筹派活前对照实时 `<environment>` 核对在途子室状态（长时无新输出先 `peer peek` 核查再处置）并跑只读复查：`node "<rsi-evolution 技能目录>/scripts/render_report.mjs" --review "<账本路径>"`（先看返回再派单，分目标动作中每个触发告警的 `scope` 只报 1 条，首条为主动作。禁与派单串同一命令；无活或外部阻塞时 0 工具回复以保留连续三轮自动暂停；限流顶班仅当次）。遇 `[账本自修信号]` 当轮修；遇 `[先查真值规则]` 填 YAML `truth_ref`；遇 `[裁判变更待复验]` 升代重测旧基线；遇 `[赢后拆因]`/`[修尺校准]`/`[纠偏告警]` 在 `tests` 关联证据。遇 `[换族]` 先做 1 轮 `layer=取经`，结果写 `判别完成`，当轮暂不报 `[换族]`。同族连续 3 轮未晋级触发，取经后须在实验行写明新 `family` 才解除同族告警，取经行不论成败都不换族。本窗自上次晋级或有效取经起满 6 轮未晋级也触发，改 `family` 不重置。两者均计失败与已完成诊断，跳过中断、无结果和赢后首条针对该冠军的有效拆因。归档时每个活跃 `scope` 至少保留最近 6 个计入窗口的轮次及其间的晋级、取经与关联记录。
- `## 约束锁尺`：`seq | source | state | tone | quote | effect`（`state` 含 `已锁/已升代/已焊` 且不含 `待` 计已锁尺）。
- `## 先验与线索`：`id | source | state | tone | summary | ref`（`state`：`常驻事实 | 待实测 | 验证中 | 已吸收 | 已证伪`）。
- `## 死路`：`title | badge | tone | reason | reopen`。
- `## 轮次`：`id | epoch | layer | result | note`（可选 `date | scope | family | tests | proxy_delta | truth_delta`；`family` 按思路族填写，同机制换版本沿用原名；多子目标 `scope` 必填，单目标省略；外部评测填 `truth_delta`；拆因或纠偏须在 `tests` 关联前序轮次 ID；`layer`：`调参|换架构|升尺子|拆因|取经`；`result`：`晋级|未晋级|判别完成|未获得结果`，首轮基线豁免）。
- **可选四节**：`## 历史突破`（`date|id|scope|truth_delta|note`，仅存已归档且核实的早期晋级供轨迹展示，不入告警与 `--review`）、`## 棘轮`（`### eN` + 末列 `裁决`、可选 `role`；宽表首列 `日期` 可绘趋势）、`## 谱系`（`id|parent|label|state|tone`）、`## 复验`（`mutator|judge|state|tone|detail`，正序）。热窗软目标 `≤120` 行（小任务 `≤50`），`200` 行硬报警。

## 三、渲染与发布
`node "<rsi-evolution 技能目录>/scripts/render_report.mjs" rsi/evolution.md -o rsi/index.html` → `clowder work publish rsi/index.html --slug "rsi-radar-<topic-short-id>" --title "RSI 演化看板" --silent --note "第 N 轮 ..."`。仅在**实质晋级、升代、触发 `[纠偏告警]`/`[修尺校准]` 或里程碑**时重绘叠版；离线双击打开 `rsi/index.html`（CSP `default-src 'none'`）。

## 四、通用经验
1. **目录与看板**：非 Git 伞形目录在子仓独立分支/worktree 实验回退；单任务复用唯一 `--slug` 防双写。多子题 `## 棘轮` 按「子题+代际」分块；多线静态分工独占资源（禁硬编码永久编号），总账与看板统筹单写。
