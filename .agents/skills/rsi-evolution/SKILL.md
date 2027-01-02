---
name: rsi-evolution
description: 仅限 RSI 话题统筹（Lead）在主话题主持演进、维护 rsi/evolution.md、跑 --review 与发布看板时加载；被 topic spawn 派往子室的执行/复验 Agent 无需且禁读本技能。
---
# 通用 RSI 递归自进化协议
> 仅限统筹主话题调用；子室禁读本技能，隔离/换族子室禁读总账。会话是控制面，`rsi/evolution.md` 是唯一账本，`rsi/index.html` 是只读投影。

## 一、通用铁律
先报目标实绩、对照与证据；仅最终真源同口径确认的实质进步算好消息，未验报缺项，未胜报差距，禁庆功。
目标未达持续深挖缺口，常态查外部一手做法；硬反例可提前淘汰旧解，新解须写明如何验证。
资源受限时先备可复现的新解，条件具备且获授权即按优先级验证。

## 二、科学双环
1. **隔离与复验**：写可证伪假设，从干净 `champion_ref`（`git:<sha>`/worktree/`snap:<id>`）分叉；跑输记推翻前提与重开条件入 `## 死路` 后回退。变异者≠裁判（统筹禁改被测源码），未复验标 `待独立复验`。本地裁判锁 `eval/` 或 `judge/`（或 `judge_ref`），变动须升代重测；离线门禁仅守公开契约与安全，禁把旧实现或考题细则焊成答案。
2. **晋级与修尺**：仅裁判判胜且终验非零实测（`truth_delta ≠ 0`）计晋级并清零停机计数（改 `layer`/`family`/升代/取经/归档均不清零）；仅数据集、目标或底线重构时升代。开局写 `truth_ref`；饱和指标降底线切未饱和主目标；已评未胜却代理升且有真测值时做最小 A/A 校准；晋级下拍限 1 轮本地 `拆因`。
3. **黑盒并行与批派**：独立探索用 `clowder topic spawn` 黑盒派单（禁微操图纸、子室禁无穷）；独占资源按有限批次带 `review_at` 派单，到批即释锁 `--then` 回交（禁定时看门狗、禁用内置 `schedule` 闹钟或连环后台回调吊长主控单回合，派完当波正常收口等 `--then` 合批唤醒）；复核成本 ≤ 单次真源评测。

## 三、`rsi/evolution.md` 与 `--review`
YAML 键：`title/subtitle/status/status_tone/champion_ref/epoch/topic_id`，可选 `metric/baseline/current/target/metric_scope`（多目标配 `metric_scope`；同代仅收紧 `target`）、`evidence_at/review_at/evidence_ref/last_progress`（RFC3339 带时区，仅新实证更新 `evidence_at`）、`prior_refs/truth_ref/judge_ref`。
派活前只读复查：`node "<技能目录>/scripts/render_report.mjs" --review "<账本路径>"`（有账本须读到摘要，空输出核路径与 `CLOWDER_TOPIC_ID`，禁报“零告警”；限流顶班仅当次）。响应：`[账本自修信号]` 当轮修；`[先查真值规则]` 填 `truth_ref`；`[裁判变更待复验]` 升代重测；`[赢后拆因]`/`[修尺校准]` 在 `tests` 关联轮 ID；`[换族]` 先 `layer=取经`（`result=判别完成`，同步处理附带反例）入 `## 先验与线索`；`[元级停机复盘]` 停该目标微调，围绕反例核对目标与底座并复盘。
- `## 约束锁尺`：`seq|source|state|tone|quote|effect`（`state` 含 `已锁/已升代/已焊` 且不含 `待` 计已锁尺；仅收人类原话、拍板卡与项目 `AGENTS.md`，转述/外部建议入 `## 先验与线索`（`待实测`），禁锁尺）。
- `## 先验与线索`：`id|source|state|tone|summary|ref`（`常驻事实|待实测|验证中|已吸收|已证伪`）。
- `## 死路`：`title|badge|tone|reason|reopen`（单条 ≤400 字）。
- `## 轮次`：`id|epoch|layer|result|note`（可选 `date|scope|family|tests|proxy_delta|truth_delta`；多目标 `scope` 必填；`proxy_delta` 按改善折正，`truth_delta` 记原始有符号差，由 `result` 判胜；`layer`：`调参|换架构|升尺子|拆因|取经`；`result`：`晋级|未晋级|判别完成|未获得结果`，首轮基线豁免）。
- **可选节与 32 KiB 预警**：`## 历史突破`、`## 棘轮`、`## 谱系`、`## 复验`。热账本预警 **`32 KiB`**：先压 `note` 留证据路径与关联 ID（明细留报告）再归档至 `rsi/archive/`，禁截尾清零；每活跃 `scope` 留近 8 计窗轮次及其间晋级、取经与关联。

## 四、渲染与发布
默认用 `node "<技能目录>/scripts/render_report.mjs" rsi/evolution.md -o rsi/index.html` → `clowder work publish rsi/index.html --slug "rsi-radar-<topic-short-id>" --title "RSI 演化看板" --silent --note "..."`；**若话题已维护定制 HTML 看板（或人类指定特定看板），直接将其发布到同一 `rsi-radar-<topic-short-id>` 槽位（自定义 `--title` 叠版），不必再跑默认模板双发**（`--review` 账本自检照常）。**首次建账即发布 v1**；此后仅在**终验晋级、升代、触发 `[元级停机复盘]`/`[修尺校准]` 或人类要求**时重绘，常规收口不重发；伞形目录在子仓分支/worktree 回退，总账与看板统筹单写。
