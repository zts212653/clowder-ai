# RSI 模式专题（猫咖底座演进档案）

本目录统一收录 **`clowder-ai` 仓内 RSI 模式本身的演进、底座搭建与反思沉淀**，是猫咖侧 RSI 文档的唯一归属地；具体实战项目的实验账本不落在这里。

## 一、两步归属边界

RSI 工作分两步走，归属严格分开：

| 阶段 | 内容范围 | 归属位置 |
|---|---|---|
| **① 猫咖内 RSI 模式演进与底座** | 范式设计、引擎/传感底座、通用 `rsi-evolution` 技能、观测看板脚本、第一性反思与复盘 | 本仓 `clowder-ai`：猫咖侧栏 `clowder-ai → RSI模式` 专题分组 + 仓内目录 `docs/rsi/` |
| **② RSI 具体任务实战** | 如 S10 算子攻坚等具体实验、题面、工作树、`rsi/evolution.md` 实战账本及领域专用技能/MCP | 各自独立的实战项目（如 `RSI-Infra`） |

> [!IMPORTANT]
> 实战仓的 `rsi/evolution.md` 与跑分记录留在对应实战项目；底座侧的范式与复盘只沉淀到本目录，两边严禁混放。

## 二、本仓 RSI 底座索引

| 能力 | 入口（相对路径） |
|---|---|
| 通用演进协议技能：跨场景 RSI 实验协议、`rsi/evolution.md` 磁盘契约、物理基线棘轮、异构盲审与外环升尺 | [`.agents/skills/rsi-evolution/SKILL.md`](../../.agents/skills/rsi-evolution/SKILL.md) |
| 离线透视看板渲染脚本：生成 `rsi/index.html` 报告 | [`scripts/rsi/render_report.mjs`](../../scripts/rsi/render_report.mjs) |
| 引擎侧 RSI 契约测试 | [`internal/engine/rsi_v4_test.go`](../../internal/engine/rsi_v4_test.go) |
| 服务端 RSI 契约测试 | [`internal/server/rsi_v4_test.go`](../../internal/server/rsi_v4_test.go) |

## 三、准入门槛与命名（反流水账）

- **仅收**：已沉淀定型的猫咖 RSI 范式决策、第一性反思复盘与底座演进纪要。
- **单篇精简**：一篇说清一条结论或一次复盘，引用仓内文件一律用相对路径，禁止脆弱行号锚点。
- **索引维护**：新增定稿文档后在本 README 对应小节补相对路径链接，保证索引可一眼查全。
- **拒收**：单次实战跑分日志、临时草稿与过程流水账。
- **命名**：`<YYYY-MM-DD>-<short-kebab-slug>.md`。

## 四、相关入口

- 重大逃逸事故档案：[`docs/postmortem/README.md`](../postmortem/README.md)
- UI 返修案例库：[`docs/ui-review-cases.md`](../ui-review-cases.md)
- 开发总入口：[`AGENTS.md`](../../AGENTS.md)

## 五、边界速判（拿不准看这里）

- 速判原则：文档描述的对象决定归属（猫咖底座 vs 具体实战），与由哪只猫或哪个话题产出无关。
- 改的是通用技能、引擎/传感底座、看板脚本或猫咖侧反思复盘 → 落本仓 `docs/rsi/`。
- 跑的是某个具体题面/算子实验、记录某次跑分与调参 → 落对应实战仓（如 `RSI-Infra`）。
- 两边有关联时，只在实战仓引用底座结论，不把实战数据复制回本目录。
