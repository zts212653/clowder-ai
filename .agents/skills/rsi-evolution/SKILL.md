---
name: rsi-evolution
description: >-
  跨场景通用递归自进化（RSI）实验协议：覆盖多维算子长跑、工程防腐 Meta-Loop 与无脚本 Skills/文档演化。定义 rsi/evolution.md 磁盘契约、物理基线棘轮、异构盲审（变异者 ≠ 评判者）、递归外环升尺（e1→e2）与零依赖离线透视看板（rsi/index.html）渲染流程。不绑定具体宿主或项目，可独立拷贝至任意仓库或算子机使用。
---

<!-- ENCODING-GUARD: This file is UTF-8. In Windows PowerShell 5.1, use `Get-Content -Encoding UTF8`; if Chinese text appears garbled, reread with UTF-8 before summarizing or acting. -->

# 通用 RSI 递归自进化协议（RSI Evolution Protocol）

> 核心判据：**清掉当前会话换气后，下一只 Agent 还能不能借助留在磁盘上的基线、反例、验收脚本和规约，自动避开同一颗雷？** 能，才叫真 RSI。

本协议不依赖任何数据库新表或宿主私有按钮。**会话（左栏消息 / 实时 Steer）是唯一控制面，磁盘上的 `rsi/evolution.md` 是唯一结构化事实账本，`rsi/index.html` 是零按钮纯只读透视报告。**

---

## 一、双环运行铁律

### 1. 科学内环（Inner Loop：干净基线 → 假设 → 物理回退）
1. **先写可证伪假设**：每轮动手前先写明「改什么变量、预期哪个维度变好、哪条守恒底线不能破、什么结果算证伪」。
2. **干净快照分叉**：每轮候选必须从冻结的干净基线（`champion_ref`：`git:<sha>` / worktree / 文件原文快照 `snap:<id>`）分叉实验。
3. **跑输物理回退（仅限独立分支 / 独立 worktree）**：候选突破底线或未超过冠军时，先在 `rsi/evolution.md` 记录**死路根因**与**重开信号**，然后仅在**独立分支 / 独立 worktree** 上物理回退到干净基线（严禁对用户正在使用的脏工作区或未提交改动执行 `git checkout` / `git reset` 覆盖）；严禁在脏实验区上硬叠补丁链。
4. **变异者 ≠ 评判者**：禁止自改自判。有脚本场景必须由独立验证脚本或干净环境复跑；无脚本场景（Skills/文档）必须交由未参与编写的异构成员盲评，未复验只能标 `待独立复验`，严禁自报百分比收益。
5. **休眠等长任务（猫咖宿主可选）**：若运行在猫咖宿主管家内，等待远端真机、编译或基准回执时可调用 `clowder topic wait <时长> --reason "..."` 休眠，严禁空轮干烧；脱离猫咖独立运行时使用所在系统的常规等待机制即可。

### 2. 递归外环（Outer / Meta-Loop：升级尺子与势场）
遇到以下任一信号时，**禁止继续同层调参**，必须先升级机制：
- 最新尾部连续 **≥ 3 轮**停在 `同层调参` 且无推进（同层内卷黄牌）；一旦后续轮次切入 `换架构` / `升尺子` / `改势场` 或取得净收益，黄牌自动解除；
- 发现评测漏洞或「刷分捷径」（如删掉退化 benchmark 项让门禁误绿）；
- 收到人类在会话中给出的新纠偏/新红线（`#seq` 原话为最高优先级只读约束）。

外环必做两步：
1. **升尺子（`e_k → e_{k+1}`）**：把新反例/人类底线写进验收标准，**拿旧冠军和旧坏样本重跑新尺子**确认能拦住旧漏洞；严禁把不同代际的分数混在同一张表格里比较。
2. **焊守卫 / 沉淀 Skill**：将防偏经验固化为可自动执行的单测、静态守卫、脚本断言或 Skill 条款，确保换气后无需靠对话记忆也能防复发。

---

## 二、`rsi/evolution.md` 磁盘契约

协议固定使用相对工作目录的路径 **`rsi/evolution.md` → `rsi/index.html`**（UTF-8）。如需隔离生成物避免污染主仓 `git status`，请使用独立分支 / worktree 或写入 `.git/info/exclude`（是否将 `rsi/` 入库由各项目自行决定）。

> **表格语法约定**：Markdown 表格单元格内请勿直接包含裸 `|` 字符（以免解析错列）。

### 顶部 Frontmatter（固定槽位）

```yaml
---
title: S10 算子长程自进化 · RLSE
subtitle: 9 维精度与吞吐联合演进 · 保留矛盾证据，绝不靠单标量强行晋级
status: 等待远端 NPU 复验
status_tone: amber            # green | amber | blue | danger
champion_ref: git:9a4f2c1     # git:<sha> 或 snap:<id>
epoch: e2                     # 当前生效尺子代际
last_progress: R7 · 14 分钟前
---
```

### 六个标准二级章节（支持按场景自适应增减列）

1. `## 约束锁尺`（人类只读约束轨，记录左栏 `#seq` 原话与锁入去向）
   - 表格列：`seq | source | state | tone | quote | effect`
   - 顶部「已锁尺」计数仅统计 `state` 含 `已锁` / `已升代` / `已焊` 且不含 `待` 的条目；「待下一轮执行 / 待消化」不计入已锁尺。
2. `## 轮次`（每轮实验记录，用于自动生成**改动层级光谱**与**同层内卷黄牌预警**）
   - 表格列：`id | epoch | layer | result | note`
   - `layer` 固定四枚举：`同层调参` | `换架构` | `升尺子` | `改势场`（也接受 `改势场·焊守卫` / `基线快照` / `改势场·消融`）
   - `result` 用于内卷判定：`净收益` / `晋级` / `基线` 算推进；`未晋级` / `回退` / `退化` / `破底线` / `失败` 算无净收益
3. `## 棘轮`（**按代际物理分块隔离**，严禁跨代混比）
   - 用 `### e2（当前生效）` / `### e1（已封存）` 分块
   - 可选 `> 尺子：...` 说明当前代际门禁与守恒底线
   - 表格列按场景自适应（首列为轮次/候选，末列为 `裁决` 或 `status`，可带 `role` 标记 `champ` / `rejected`）
4. `## 谱系`（分支谱系与节点状态，桌面绘制纯 SVG、窄屏切换纵向列表保证可读）
   - 表格列：`id | parent | label | state | tone`
   - `tone`: `green`（冠军基线）/ `blue`（待跑正交分叉）/ `amber`（保留矛盾证据）/ `danger`（已物理回退死路）
5. `## 死路`（死路地图：失败根因 + 重开信号）
   - 表格列：`title | badge | tone | reason | reopen`
6. `## 复验`（独立复验与剩余争议，变异者 ≠ 评判者）
   - 表格列：`mutator | judge | state | tone | detail`

---

## 三、三类异构场景适配指引（Swap-Test）

| 场景 | 干净基线 `champion_ref` | 多维指标与守恒底线 | 典型外环沉淀 |
|---|---|---|---|
| **多维算子长跑** | `git:<sha>` + 独立 worktree | 精度 4800/4800、Cold ≥ 1.00×、整进程 W ≥ 1.00×、设备 M10↑（矛盾证据并存） | ABBA 双序门禁、Host/L2 正交切轨 |
| **工程防腐 Meta-Loop** | `git:<sha>` | 受保护基准覆盖率 100%、零退化项、allocs/op↓ | 把删项漏检反例焊进单测守卫 |
| **无脚本 Skills / 文档** | `snap:<id>` 原文快照 | 保命条款保留、文档篇幅、未参与编写成员盲评误操作数（**禁编假百分比折线**） | 扩充回放集 Case、消融保底条款 |

---

## 四、生成离线纯透视看板

零 npm 依赖，脱离猫咖也能直接双击打开：

```bash
node scripts/rsi/render_report.mjs rsi/evolution.md -o rsi/index.html
```

输出产物铁律：
- 严格 CSP：`default-src 'none'; style-src 'unsafe-inline'; img-src data:;`
- 物理 **0 `<button>`、0 `<input>`、0 `<form>`、0 `<script>`、0 网络请求、0 裸无限动画**
- 在猫咖内只需打开中间「文件」Tab 预览 `rsi/index.html`；如需纠偏或重开方向，直接在左栏聊天框发言即可。
