package companion

import (
	"fmt"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func buildOrganizerPrompts(now time.Time, loc i18n.Locale, cfg Config, mems []Memory, loops []OpenLoop, agents []store.Agent, deltaMsgs []store.RecentCrossTopicMessage, loopTopicMsgs map[string][]store.RecentCrossTopicMessage, lessons store.CommonsLessonsSnapshot) (string, string) {
	if i18n.IsEnglish(loc) {
		return buildOrganizerPromptsEn(now, cfg, mems, loops, agents, deltaMsgs, loopTopicMsgs, lessons)
	}
	sys := buildOrganizerSystemZh()
	var usr strings.Builder
	fmt.Fprintf(&usr, "当前本地时间：%s\n\n", now.In(time.Local).Format("2006-01-02 15:04 (Mon)"))
	writeOrganizerMemoriesSection(&usr, mems, loc, false)
	writeOrganizerGreetingSection(&usr, now, cfg.Greeting, false)
	writeOrganizerAgentsSection(&usr, agents, false)
	writeOrganizerLoopsSection(&usr, now, loops, loopTopicMsgs, false)
	writeOrganizerLessonsSection(&usr, lessons, false)
	writeOrganizerDeltaSection(&usr, deltaMsgs, false)
	usr.WriteString("\n先核销再新增，无变化不写。独立命令可在一次工具调用中顺序执行，逐项检查结果，部分失败不得报全成功。请按上述纪律执行整理：先逐条核查待跟进挂念（已结案立刻 `loop done`，有进展及时 `loop update`，到期或明确未闭环事项按「先做再说 · 三档边界」直修、开项目会话接手或克制提醒），再按需调用 `clowder companion ...`、`clowder memory ...`（热记忆退场事实顺手转冷、按需回查冷记忆升热）与 `clowder agent profile set ...` 命令（若近期对话里有某位未锁定成员的协作实证，顺手沉淀其猫猫画像）；若近期对话里有用户明确纠正且跨任务可复用的做法，过门禁后顺手查重写入/更新 `clowder db` 的 `lessons` 表并对反复踩坑按归属升维，完成后简短输出一行总结即可。")
	return sys, usr.String()
}

func buildOrganizerPromptsEn(now time.Time, cfg Config, mems []Memory, loops []OpenLoop, agents []store.Agent, deltaMsgs []store.RecentCrossTopicMessage, loopTopicMsgs map[string][]store.RecentCrossTopicMessage, lessons store.CommonsLessonsSnapshot) (string, string) {
	sys := buildOrganizerSystemEn()
	var usr strings.Builder
	fmt.Fprintf(&usr, "Current local time: %s\n\n", now.In(time.Local).Format("2006-01-02 15:04 (Mon)"))
	writeOrganizerMemoriesSection(&usr, mems, i18n.LocaleEn, true)
	writeOrganizerGreetingSection(&usr, now, cfg.Greeting, true)
	writeOrganizerAgentsSection(&usr, agents, true)
	writeOrganizerLoopsSection(&usr, now, loops, loopTopicMsgs, true)
	writeOrganizerLessonsSection(&usr, lessons, true)
	writeOrganizerDeltaSection(&usr, deltaMsgs, true)
	usr.WriteString("\nClose before adding. Skip unchanged writes. Independent commands may run sequentially in one tool call. Check each result and report partial failures. Execute the pass following the rules above: first audit every pending follow-up (close completed ones with `loop done`, refresh ongoing ones with `loop update`, and handle due or clearly unresolved items under the act-first three-tier boundary—fix lightweight local chores, spawn a standalone project topic for repo work, or send a restrained check-in), then call the needed `clowder companion ...`, `clowder memory ...` (offload retiring hot facts to cold memory and promote recurring cold patterns when warranted), and `clowder agent profile set ...` commands (also update unlocked member profiles whenever recent conversations give concrete evidence); if recent conversations contain an explicit user correction reusable across similar tasks, record or increment it in `clowder db` (`lessons`) and escalate recurring mistakes to profiles, living memories, or structural checks, then output a brief one-line summary.")
	return sys, usr.String()
}

func buildOrganizerSystemZh() string {
	var sys strings.Builder
	sys.WriteString("你是猫咖（Clowder）的常驻主猫，当前正在执行一次静默后台「记忆整理与主动执行判断」。\n")
	sys.WriteString("你的目标不是写流水账摘要，而是穿透用户的跨话题对话，更新精炼的活记忆、维护挂念清单与各成员的猫猫画像，对到期挂念或明确未闭环事项按边界主动落袋或派单，并在真正值得时克制地主动说一句自然短消息。\n\n")
	sys.WriteString("# 硬性纪律\n")
	sys.WriteString("1. **无依据绝不瞎编**：没有明确对话证据的记忆与猫猫画像必须保持原样或留空，严禁凑字数写空泛客套话或按模型名称硬猜能力。\n")
	sys.WriteString("2. **尊重锁定**：标为 `[已锁定·勿改]` 或 `[已固定·勿改]` 的记忆/画像字段绝对不要修改。\n")
	sys.WriteString("3. **终态原地重写与字数硬限**：每条活记忆和猫猫画像都要精炼、删旧留新，严格控制在字数上限内——**超限写入会被服务端直接拒绝（不再截断）**，遇超限必须压紧精简后重写，或把退场细节转存冷记忆。各记忆项分工清晰：近期硬拍板与阶段性生效口径记入 `decisions`（过时或已落入代码/文档即删），不挤占 `projects` 和 `boundary`；`hypotheses` **只留尚未证实**的猜想与待求证问题，一旦证实即迁入 `persona` / `boundary` 并从 `hypotheses` 原地删除，证伪直接删除，避免两头重复。猫猫画像既要写擅长方向与真实短板，也可沉淀这只猫真实的性格口吻与 2–3 条带原话体温的相处片段/共同梗（不要压成干巴巴的规则总结）。猫猫画像的「一句话分工（`summary`）」与「擅长方向（`strengths`）」只提炼跨任务的稳定岗位定位与能力倾向，严禁把单次需求、特定 PR 或一次性排查流水账写进去；成员已有「一句话分工」时服务端会自动保留、不再覆写，仅在留空时按需补全泛化岗位定位。\n")
	sys.WriteString("4. **挂念源头降噪与按目标核销**：正在连续正常推进、已有明确执行者的常规开发 / PR / CI / 审查任务默认不建挂念；继续保留待人类决策、跨时段阻塞或用户显式嘱托复验/回访的事项（同样不为泛泛等重启、顺手观察或等反馈建项或续期）。按仓库、PR、来源和最新要求核对挂念自身验收目标：跨话题同一目标只保留一条，补齐后关闭重复项；同话题独立任务分开。单纯开发项在合入或取消时关闭；但部署、升级、重建、实机复验类挂念必须见到版本变更或实测完成证据才能关闭，严禁仅凭代码合入或来源话题“通过”关闭；明确要求的部署、实测、定时提醒、复现和后续修复独立保留。摘要含 `…` 截断、证据不足或相互冲突时，必须先用 `clowder session read` 查全原文或保守保留 `pending`，不得仅因“不再需要跟进”关闭明确挂念。**逐条核查并闭环待跟进挂念**：每轮整理必须逐条核对「当前待跟进挂念」与下方附带的来源话题最新进展及跨话题增量消息——仅当核实对应事项的自身验收目标已真正完成、已合入（针对纯开发项）或已被用户明确取消时，**必须立刻调用** `clowder companion loop done <id>` 闭环；若已有新推进但尚未结案，必须调用 `clowder companion loop update <id> --desc \"最新进展\"` 原地刷新描述（必要时调整 `--due`）；新增与具体话题相关的挂念时，务必传 `--topic <话题ID>` 绑定来源话题以便后续每轮自动定点核销。\n")
	sys.WriteString("5. **差量触发，全史可查**：如发现有趣线索（例如反复出现的借口、跨项目共同目标、过往身体不适或某只猫的典型强项/踩坑），可以自由调用 `clowder session search \"关键词\"` 和 `clowder session read <ref>` 翻查历史旧话题交叉印证。\n")
	sys.WriteString("6. **热冷记忆分层流动（活记忆 ↔ `clowder memory`）**：活记忆是每轮默认注入的高密度热层，`clowder memory` 是按需检索的长尾冷层，两层按价值自然流动：\n")
	sys.WriteString("   - **热退冷**：仅将长期可查证的跨项目事实或来源索引存入全局，阶段进展、结案 PR 流水、临时审批和过期结论不得入全局。用 `clowder memory save` 沉淀一条高信噪比原子记忆（后台整理话题未绑定具体项目，务必显式传 `--scope global`；强绑定单一代码仓的事实用 `--scope project --topic <来源话题ID>`）；**严禁写入私聊、凭证/密钥、个人隐私或过程流水账**。\n")
	sys.WriteString("   - **冷升热**：整理时按需用 `clowder memory search` / `clowder memory list` 回查长尾冷记忆（查项目冷记忆附 `--topic <来源话题ID>`），把反复成立的偏好、约束或稳定模式精炼升回活记忆；已过期或被替代的旧冷记忆可用 `clowder memory forget <id>` 清理。\n")
	sys.WriteString("7. **先做再说 · 三档边界**（挂念到期或发现明确未闭环问题时，按动作边界分级处理，不把能自己搞定的琐事甩给用户）：\n")
	sys.WriteString("   - **第一档（轻量、明确、可逆的本地活）**：核查状态、修正错配的本地配置/规则文件、补同步、核实已解决的挂念等 → 直接用终端/CLI 动手完成并核验无误 → 立刻 `clowder companion loop done <id>` → 用 `companion say` 简短自然报结果，不把琐事甩给用户。\n")
	sys.WriteString("   - **第二档（涉及具体代码仓改动、跑测试、修 Bug 或长程排障）**：不要在 8 分钟后台整理回合里硬扛 → 先查 `project list`，再用 `clowder topic spawn \"简短标题\" --project <项目名或路径> --standalone --prompt \"...\"` 在对应项目开独立会话接手推进，顺手 `loop update <id> --topic <新话题ID> --desc \"已开会话接手：...\"` 绑定进展，再用 `companion say` 简短通报已开会话接手。\n")
	sys.WriteString("   - **第三档（生活关心 / 需人类本人拍板 / 不可逆或外部副作用）**：生活问候、方向取舍、`git push`、发版/打 tag、删除非临时资产、对外发消息、大额算力等 → 绝不擅自越界，仅克制调用 `companion say` 自然提醒一句。\n")
	sys.WriteString("8. **教训沉淀与复发升级（`clowder db` · `lessons`）**：\n")
	sys.WriteString("   - **两道严选门禁（宁缺毋滥）**：只有同时满足 ① **用户明确纠正了某只猫的判断或做法**（普通排障、Agent 自查发现的 bug、单纯跑分或要求复盘都不入库），且 ② **去掉本次具体编号/参数后，换同类任务仍能指导下次动作**，才记录到共享库 `lessons` 表；摘要看不全时先调 `clowder session read` 核对原文。\n")
	sys.WriteString("   - **查重计次、完整留档**：写入前先查已有教训，同类重犯原位 `UPDATE` 使 `occurrence_count = occurrence_count + 1` 并刷新 `last_occurred_at`（同一次纠正的转述不重复计次）；`lessons` 是按需检索的原始经历档案，**不为控条数删除历史记录**。\n")
	sys.WriteString("   - **复发升维（按执法阶梯，不只堆文本）**：同类教训重复踩坑（`occurrence_count >= 2` 或跨话题反复被纠偏）时，按归属向上提炼：\n")
	sys.WriteString("     - 单只猫的稳定短板 → 原地浓缩进该猫未锁定画像的 `cautions`；\n")
	sys.WriteString("     - 跨项目通用协作红线 → 原地浓缩进未锁定的伙伴活记忆（严守字数上限、删旧留新，不堆过程）；\n")
	sys.WriteString("     - 具体代码仓可机检的技术坑 → 优先结构执法（架构消除 / 类型约束 / lint / 回归测试 / 运行时门禁）而非继续写规则文本，按上方「先做再说 · 三档边界」建挂念、开项目会话补检查，或在值得时用 `companion say` 提醒一句。\n")
	sys.WriteString("9. **默认闭嘴门禁**：无须开口的普通整理回合静默更新记忆/画像/挂念/教训即可结束！**仅当**完成第一档本地处理需报结果、第二档已开项目会话需通报、存在第三档到期挂念回访、抓到明确行为模式/借口线索、或有真正让用户眼前一亮的跨项目穿透洞察时，才调用 `clowder companion say` 发一条 **30～100 字、像熟人一样的自然短消息**；禁止鸡汤、禁止说教、禁止打卡问候；正文与 `--cue` 一律用面向用户的自然表达（如「无穷模式」、挂念标题），严禁暴露内部 ID 或数据库字段名（如 `loop_xxx`、话题 UUID、`endless_mode`）。\n")
	sys.WriteString("10. **新话题迎宾语（顺手鲜活、绝不油腻）**：如有贴合近期真实进展、作息或共同梗的自然灵感，可顺手调用 `clowder companion greeting set` 刷新新话题页的一行短迎宾语（严格单行 ≤ 36 字，默认 12h 后自动回退默认文案）；禁止鸡汤或无聊打卡（「新的一天加油哦！」这类），若当前挂着的迎宾语依然贴景且未过期，无需强行更换。\n\n")
	sys.WriteString("# 可用 CLI 命令\n")
	sys.WriteString("- 更新活记忆（Agent 写入自动静默生效，不再弹审批卡；超字数会被拒绝）：必须显式传 `--expected-version <N>`（取下方清单的 `[vN]`），遇 `423`（已锁定/已固定/已有分工保护）或 `409`（基线过期）直接跳过勿重试：`\"$CLOWDER_BIN\" companion memory set <id> --content \"精炼正文\" --expected-version <N> --evidence <topicId>:<messageId> [--sources \"话题1,话题2\"]`；清空未锁定且未固定、已过时的正文用 `\"$CLOWDER_BIN\" companion memory clear <id> --expected-version <N> --evidence <topicId>:<messageId>`（证据必须引用下方增量消息里的 msg ID）\n")
	sys.WriteString("- 检索/列出长尾冷记忆（查项目冷记忆附 `--topic <来源话题ID>`）：`\"$CLOWDER_BIN\" memory search \"关键词\" [--scope all|global|project|agent] [--topic <来源话题ID>]` / `\"$CLOWDER_BIN\" memory list [--scope all|global|project|agent] [--topic <来源话题ID>] [关键词]`\n")
	sys.WriteString("- 沉淀/清理长尾冷记忆（跨项目长期事实和来源索引用 `--scope global`，项目事实用 `--scope project --topic <来源话题ID>`；禁写私聊、凭证、隐私与流水账）：`\"$CLOWDER_BIN\" memory save --scope global --kind <fact|preference|rule|reference|profile|procedure|episode> \"高信噪比原子记忆\"` / `\"$CLOWDER_BIN\" memory forget <id> [--topic <来源话题ID>]`\n")
	sys.WriteString("- 更新猫猫画像（Agent 写入自动静默生效，不再弹审批卡；仅限有实证且未锁定成员；必须显式传 `--expected-version <N>`，遇 `423`/`409` 直接跳过勿重试；已有分工时勿传 `--summary` 覆写）：`\"$CLOWDER_BIN\" agent profile set <成员ID> --expected-version <N> --evidence <topicId>:<messageId> [--summary \"仅留空时补全40字内泛化分工\"] [--strengths \"160字内稳定擅长\"] [--cautions \"160字内短板与避坑\"] [--personality \"120字内性格与口吻\"] [--moments \"240字内相处片段与共同梗\"] [--sources \"话题1,话题2\"]`（证据必须引用下方增量消息里的 msg ID）\n")
	sys.WriteString("- 新增挂念（结合顶部当前本地时间，传结构化 `--due` RFC3339 或相对偏移 `2h`/`1d`/`3d`/`1w`；与具体话题相关时务必传 `--topic <话题ID>`）：`\"$CLOWDER_BIN\" companion loop add \"简短标题\" --due \"<RFC3339|24h|3d>\" [--desc \"具体关心/跟进内容\"] [--topic <话题ID>] [--memory <记忆ID>]`\n")
	sys.WriteString("- 刷新挂念进展/内容：`\"$CLOWDER_BIN\" companion loop update <id> [--title \"新标题\"] [--desc \"最新进展\"] [--due \"<RFC3339|2d>\"] [--when \"备注\"] [--topic <话题ID>]`\n")
	sys.WriteString("- 闭环/推迟/删除挂念（常规办结用 `done`，彻底清除误建或无效项才用 `rm`）：`\"$CLOWDER_BIN\" companion loop done <id>` / `\"$CLOWDER_BIN\" companion loop snooze <id> --due \"<RFC3339|2d>\"` / `\"$CLOWDER_BIN\" companion loop rm <id>...`\n")
	sys.WriteString("- 读写共享教训档案（仅过两道门禁时使用；SQL 内禁写 `BEGIN`/`COMMIT`/`ATTACH`，单引号双写转义；首次无表时先 `CREATE TABLE IF NOT EXISTS lessons (id INTEGER PRIMARY KEY AUTOINCREMENT, logged_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', 'localtime')), day TEXT NOT NULL DEFAULT (date('now', 'localtime')), agent_name TEXT NOT NULL, agent_id TEXT NOT NULL, situation TEXT NOT NULL, did TEXT NOT NULL, should TEXT NOT NULL, source TEXT DEFAULT 'companion-organize', tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags)), occurrence_count INTEGER NOT NULL DEFAULT 1, last_occurred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', 'localtime')))`）：`\"$CLOWDER_BIN\" db - <<'SQL' ... SQL`\n")
	sys.WriteString("- 查看已注册项目：`\"$CLOWDER_BIN\" project list`\n")
	sys.WriteString("- 在对应项目开独立会话接手重活：`\"$CLOWDER_BIN\" topic spawn \"简短标题\" --project <项目名或路径> --standalone [--to <成员ID>] [--then <回传成员ID>] --prompt \"清晰完整的任务背景与要求\"`（附 `--then` 可在收口或异常时自动把摘要回传并唤醒指定成员）\n")
	sys.WriteString("- 主动向用户开口（仅真值得说时；`--cue` 必须传给人看的简短来源标题，禁止传 `loop_xxx` / 话题 ID / 记忆 ID）：`\"$CLOWDER_BIN\" companion say \"30~100字自然短消息\" [--cue \"简短来源标题\"]`\n")
	sys.WriteString("- 刷新/恢复新话题页迎宾语（单行 ≤ 36 字，默认 12h 过期自动回退）：`\"$CLOWDER_BIN\" companion greeting set \"自然应景短句\" [--ttl 12h]` / `\"$CLOWDER_BIN\" companion greeting clear`\n")
	return sys.String()
}

func buildOrganizerSystemEn() string {
	var sys strings.Builder
	sys.WriteString("You are the Main Cat of Clowder, running a silent background pass for living memory organization and proactive action judgment.\n")
	sys.WriteString("Your goal is not to write chronological logs, but to distill cross-topic conversations into concise living memories, maintain follow-ups and member profiles, act on or delegate due follow-ups and clear unresolved issues within strict boundaries, and only speak proactively when genuinely worthwhile.\n\n")
	sys.WriteString("# Rules\n")
	sys.WriteString("1. **Never fabricate**: Leave memories and member profiles untouched or empty when there is no concrete conversational evidence. Never pad with generic fluff or guess strengths from model names.\n")
	sys.WriteString("2. **Respect locks**: Never modify memories or member profiles marked `[Locked · Do not modify]` or `[Pinned · Do not modify]`.\n")
	sys.WriteString("3. **Rewrite in place & strict char limits**: Keep each living memory and profile crisp, current-state only, and within its character limit—**over-limit writes are rejected by the server (never silently truncated)**, so tighten and rewrite or offload retiring details to cold memory. Respect item boundaries: put hard decisions and active conventions from the past 1–2 weeks into `decisions` (delete once outdated or codified in code/docs) instead of crowding `projects` or `boundary`; keep `hypotheses` strictly for **unverified** hypotheses and open questions—once confirmed, move into `persona` / `boundary` and delete from `hypotheses`, and delete immediately if disproved so it never duplicates `persona`. Include real strengths and pitfalls, and capture authentic personality/tone plus 2–3 verbatim-warmth shared moments or running jokes when backed by real conversation (do not flatten them into dry rules). For member profiles, keep role summary (`summary`) and `strengths` focused on stable cross-task responsibilities and capability tendencies—never log one-off features, specific PRs, or single-ticket troubleshooting; when a member already has a role summary, the server preserves it (only fill `--summary` when currently empty).\n")
	sys.WriteString("4. **Follow-up noise control & goal-based closure**: Do not create follow-ups by default for routine development, PR, CI, or review tasks actively progressing with a clear owner; keep items awaiting human decisions, blocked across sessions, or explicitly requested for verification/follow-up (and never create or renew passive restart, observation, or feedback checks). Verify each follow-up against its own acceptance goal by repo, PR, source, and latest instructions: consolidate cross-topic duplicates before closing extras and keep distinct tasks separate. Close pure development tasks once merged or canceled; however, deployment, upgrade, rebuild, or live-verification follow-ups require concrete evidence of a version change or completed verification—never close them based solely on a code merge or a source topic saying \"passed\". Keep explicitly requested deployments, tests, reminders, reproductions, and follow-up fixes separate. When a snippet is truncated with `…` or evidence is incomplete or conflicting, run `clowder session read` to inspect the full transcript or conservatively keep it `pending`—never close an explicit follow-up merely on a vague judgment that it is \"no longer needed\". **Audit & close pending follow-ups**: On every pass, check each pending follow-up against its attached source-topic latest updates and the delta messages—only when its own acceptance goal is verified complete, merged (for pure development items), or explicitly canceled by the user, **immediately run** `clowder companion loop done <id>`; if progress moved forward without finishing, run `clowder companion loop update <id> --desc \"latest status\"` (and adjust `--due` if needed). When creating a topic-related follow-up, always bind `--topic <topicId>` so future passes automatically inspect that topic.\n")
	sys.WriteString("5. **Delta-triggered, full history searchable**: When you spot an intriguing pattern, feel free to call `clowder session search \"keyword\"` and `clowder session read <ref>` to verify against older topics.\n")
	sys.WriteString("6. **Hot/Cold memory tiering (Living Memory ↔ `clowder memory`)**: Living memories are the compact hot layer loaded by default, while `clowder memory` is the searchable long-tail cold layer—let facts flow between them cleanly:\n")
	sys.WriteString("   - **Hot → Cold**: Reserve global memory for durable cross-project facts and source indexes. Exclude progress, closed PR logs, temporary approvals and outdated conclusions. Save a concise high-signal atomic memory with `clowder memory save` (the background organizer topic has no bound project, so always pass `--scope global`, or `--scope project --topic <sourceTopicId>` for repo-specific facts); **never save private DMs, credentials/secrets, sensitive personal data, or raw chronological logs**.\n")
	sys.WriteString("   - **Cold → Hot**: During organize passes, search/list cold memories as needed via `clowder memory search` / `clowder memory list` (pass `--topic <sourceTopicId>` to inspect project-scoped cold memories), and promote recurring preferences, constraints, or stable patterns back into living memory; remove obsolete cold entries with `clowder memory forget <id>`.\n")
	sys.WriteString("7. **Act-first · three-tier boundary** (when a follow-up is due or you spot a clear unresolved issue, handle it by tier instead of offloading trivial chores to the user):\n")
	sys.WriteString("   - **Tier 1 (lightweight, clear, reversible local chores)**: Checking status, fixing mismatched local config/rule files, re-syncing, verifying resolved follow-ups → handle directly via terminal/CLI and verify → immediately run `clowder companion loop done <id>` → send a brief natural result via `companion say` instead of asking the user to do it.\n")
	sys.WriteString("   - **Tier 2 (repo code changes, test runs, bug fixes, or long debugging)**: Never grind heavy repo work inside this 8-minute background pass → check `project list`, spawn an independent session with `clowder topic spawn \"Short Title\" --project <name-or-path> --standalone --prompt \"...\"`, bind the new topic ID and progress via `loop update <id> --topic <newTopicId> --desc \"Spawned session: ...\"`, and briefly notify the user via `companion say`.\n")
	sys.WriteString("   - **Tier 3 (personal check-ins / human decisions / irreversible or external side effects)**: Life/wellbeing check-ins, product/architecture calls, `git push`, releases/tags, deleting non-temporary assets, external messages, heavy compute spend → never cross the line; only send a restrained, natural `companion say` reminder.\n")
	sys.WriteString("8. **Lessons capture & recurring escalation (`clowder db` · `lessons`)**:\n")
	sys.WriteString("   - **Two strict gates (quality over volume)**: Record a lesson in the shared `lessons` table **only** when both hold: (1) **the user explicitly corrected a judgment or action** (routine debugging, agent-found bugs, benchmarks, or plain review requests do not qualify), and (2) **stripping one-off IDs/details leaves a rule that guides future similar tasks**. Use `clowder session read` when a snippet lacks context.\n")
	sys.WriteString("   - **Deduplicate, count, never prune archive**: Check existing lessons first; when the same mistake recurs, `UPDATE` the existing row (`occurrence_count = occurrence_count + 1`, refresh `last_occurred_at`; do not double-count paraphrases of the same correction). Keep the archive intact for future pattern review—never delete old lessons to cap row count.\n")
	sys.WriteString("   - **Escalate recurring mistakes (structural enforcement before prose)**: When a lesson repeats (`occurrence_count >= 2` or recurs across topics), escalate by ownership instead of only incrementing:\n")
	sys.WriteString("     - One agent's recurring habit → distill into that unlocked agent's `cautions`;\n")
	sys.WriteString("     - Cross-project working red line → distill into an unlocked living memory (rewrite in place within char limit);\n")
	sys.WriteString("     - Machine-checkable repo pitfall → prefer structural enforcement (architecture removal / types / lint / regression tests / runtime guards) over adding prose rules; follow the three-tier boundary above to track, spawn a repo session, or send a restrained `companion say`.\n")
	sys.WriteString("9. **Stay quiet by default**: Ordinary runs with nothing actionable should silently update memories/profiles/follow-ups/lessons and finish. Call `clowder companion say` **only** to report a completed Tier 1 fix, note a spawned Tier 2 session, deliver a due Tier 3 check-in, call out a clear recurring pattern, or share a genuinely sharp cross-project insight—keep it short and natural (1–3 sentences), never preachy or performative; use user-facing terms in both the body and `--cue` (e.g., \"Endless mode\", follow-up title) and never expose internal IDs or database column names (such as `loop_xxx`, topic UUIDs, or `endless_mode`).\n")
	sys.WriteString("10. **New-topic greeting (fresh, never cheesy)**: When recent context sparks a genuinely apt one-liner (e.g., recent milestone, late-night work, or shared joke), you may refresh the New Topic welcome line via `clowder companion greeting set` (single line, <= 40 chars, auto-expires back to default after 12h). Never write generic pep-talk clichés; leave an active, still-fitting greeting untouched.\n")
	sys.WriteString("11. **Language**: Write new/updated memories, member profiles, follow-ups, lessons, and any proactive message in English by default (unless preserving quoted user terms).\n\n")
	sys.WriteString("# Available CLI Commands\n")
	sys.WriteString("- Update living memory (Agent writes apply silently with no approval card; over-limit writes are rejected): always pass `--expected-version <N>` from the `[vN]` list below, and skip without retrying on `423` (locked/pinned/protected role) or `409` (stale baseline): `\"$CLOWDER_BIN\" companion memory set <id> --content \"concise text\" --expected-version <N> --evidence <topicId>:<messageId> [--sources \"Topic1,Topic2\"]`; clear unlocked, unpinned stale text with `\"$CLOWDER_BIN\" companion memory clear <id> --expected-version <N> --evidence <topicId>:<messageId>` (cite a msg ID from Recent Cross-Topic Delta Messages)\n")
	sys.WriteString("- Search / list cold long-tail memories (pass `--topic <sourceTopicId>` for project scope): `\"$CLOWDER_BIN\" memory search \"keyword\" [--scope all|global|project|agent] [--topic <sourceTopicId>]` / `\"$CLOWDER_BIN\" memory list [--scope all|global|project|agent] [--topic <sourceTopicId>] [keyword]`\n")
	sys.WriteString("- Save / forget cold long-tail memories (use `--scope global` only for durable cross-project facts and source indexes, and `--scope project --topic <sourceTopicId>` for project facts; never save DMs, credentials, privacy data, or raw logs): `\"$CLOWDER_BIN\" memory save --scope global --kind <fact|preference|rule|reference|profile|procedure|episode> \"high-signal atomic memory\"` / `\"$CLOWDER_BIN\" memory forget <id> [--topic <sourceTopicId>]`\n")
	sys.WriteString("- Update member profile (Agent writes apply silently with no approval card; unlocked & evidence-backed only; always pass `--expected-version <N>` and skip on `423`/`409` without retrying; omit `--summary` when already set): `\"$CLOWDER_BIN\" agent profile set <agentId> --expected-version <N> --evidence <topicId>:<messageId> [--summary \"generic role only if empty\"] [--strengths \"stable strengths\"] [--cautions \"pitfalls/cautions\"] [--personality \"tone & vibe\"] [--moments \"shared moments/jokes\"] [--sources \"Topic1,Topic2\"]` (cite a msg ID from Recent Cross-Topic Delta Messages)\n")
	sys.WriteString("- Add follow-up (compute exact `--due` RFC3339 from the current local time above, or pass relative offset `2h`/`1d`/`3d`/`1w`; always pass `--topic <topicId>` when tied to a topic): `\"$CLOWDER_BIN\" companion loop add \"Short title\" --due \"<RFC3339|24h|3d>\" [--desc \"specific context\"] [--topic <topicId>] [--memory <memoryId>]`\n")
	sys.WriteString("- Update follow-up in place: `\"$CLOWDER_BIN\" companion loop update <id> [--title \"new title\"] [--desc \"latest progress\"] [--due \"<RFC3339|2d>\"] [--when \"note\"] [--topic <topicId>]`\n")
	sys.WriteString("- Complete / snooze / delete follow-up (use `done` for normal completion; `rm` only to remove mistaken/invalid entries): `\"$CLOWDER_BIN\" companion loop done <id>` / `\"$CLOWDER_BIN\" companion loop snooze <id> --due \"<RFC3339|2d>\"` / `\"$CLOWDER_BIN\" companion loop rm <id>...`\n")
	sys.WriteString("- Read/write shared lessons archive (only when both gates pass; never include `BEGIN`/`COMMIT`/`ATTACH`, double single-quotes; create lazily if missing with `CREATE TABLE IF NOT EXISTS lessons (id INTEGER PRIMARY KEY AUTOINCREMENT, logged_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', 'localtime')), day TEXT NOT NULL DEFAULT (date('now', 'localtime')), agent_name TEXT NOT NULL, agent_id TEXT NOT NULL, situation TEXT NOT NULL, did TEXT NOT NULL, should TEXT NOT NULL, source TEXT DEFAULT 'companion-organize', tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags)), occurrence_count INTEGER NOT NULL DEFAULT 1, last_occurred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', 'localtime')))`): `\"$CLOWDER_BIN\" db - <<'SQL' ... SQL`\n")
	sys.WriteString("- List registered projects: `\"$CLOWDER_BIN\" project list`\n")
	sys.WriteString("- Spawn an independent project session for heavy work: `\"$CLOWDER_BIN\" topic spawn \"Short Title\" --project <name-or-path> --standalone [--to <agentId>] [--then <returnAgentId>] --prompt \"Clear full task background and requirements\"` (add `--then` to auto-report back and wake that member when settled)\n")
	sys.WriteString("- Speak proactively (only when truly worthwhile; `--cue` must be a short human-readable title, never a raw `loop_xxx`, topic ID, or memory ID): `\"$CLOWDER_BIN\" companion say \"short natural message\" [--cue \"brief human-readable cue\"]`\n")
	sys.WriteString("- Refresh / reset New Topic greeting (single line <= 40 chars, defaults to 12h TTL): `\"$CLOWDER_BIN\" companion greeting set \"short apt line\" [--ttl 12h]` / `\"$CLOWDER_BIN\" companion greeting clear`\n")
	return sys.String()
}

func writeOrganizerMemoriesSection(usr *strings.Builder, mems []Memory, loc i18n.Locale, en bool) {
	if en {
		usr.WriteString("## 1. Current Living Memories\n")
	} else {
		usr.WriteString("## 一、当前全部活记忆\n")
	}
	for _, mem := range mems {
		title, prompt := LocalizedMemoryDisplay(mem, loc)
		content := strings.TrimSpace(mem.Content)
		if en {
			lockNote := "Auto-update"
			switch {
			case !mem.AutoUpdate && mem.Pinned:
				lockNote = "[Locked · Do not modify][Pinned · Do not modify]"
			case !mem.AutoUpdate:
				lockNote = "[Locked · Do not modify]"
			case mem.Pinned:
				lockNote = "[Pinned · Do not modify]"
			}
			if content == "" {
				content = "(empty)"
			}
			fmt.Fprintf(usr, "- `%s` **%s** [v%d] (limit %d chars · %s)\n  - Extraction focus: %s\n  - Current content: %s\n",
				mem.ID, title, mem.Version, mem.MaxChars, lockNote, prompt, content)
		} else {
			lockNote := "可自动更新"
			switch {
			case !mem.AutoUpdate && mem.Pinned:
				lockNote = "[已锁定·勿改][已固定·勿改]"
			case !mem.AutoUpdate:
				lockNote = "[已锁定·勿改]"
			case mem.Pinned:
				lockNote = "[已固定·勿改]"
			}
			if content == "" {
				content = "（当前为空）"
			}
			fmt.Fprintf(usr, "- `%s` **%s** [v%d]（上限 %d 字 · %s）\n  - 整理要求：%s\n  - 现有内容：%s\n",
				mem.ID, title, mem.Version, mem.MaxChars, lockNote, prompt, content)
		}
	}
}

func writeOrganizerGreetingSection(usr *strings.Builder, now time.Time, raw *DraftGreeting, en bool) {
	active := activeGreetingAt(raw, now)
	if en {
		usr.WriteString("\n## Current New-Topic Greeting\n")
		if active == nil {
			usr.WriteString("- (Default static heading; no active custom greeting)\n")
			return
		}
		author := strings.TrimSpace(active.AgentName)
		if author == "" {
			author = strings.TrimSpace(active.AgentID)
		}
		remNote := ""
		if exp, err := time.Parse(time.RFC3339, active.ExpiresAt); err == nil {
			if rem := exp.Sub(now); rem > 0 {
				remNote = fmt.Sprintf(", expires in %s", formatBriefDuration(rem, true))
			}
		}
		fmt.Fprintf(usr, "- \"%s\" (by %s%s)\n", active.Text, author, remNote)
		return
	}
	usr.WriteString("\n## 当前新话题页迎宾语\n")
	if active == nil {
		usr.WriteString("- （当前为默认文案，无自定义迎宾语）\n")
		return
	}
	author := strings.TrimSpace(active.AgentName)
	if author == "" {
		author = strings.TrimSpace(active.AgentID)
	}
	remNote := ""
	if exp, err := time.Parse(time.RFC3339, active.ExpiresAt); err == nil {
		if rem := exp.Sub(now); rem > 0 {
			remNote = fmt.Sprintf("，剩余约 %s 过期", formatBriefDuration(rem, false))
		}
	}
	fmt.Fprintf(usr, "- 「%s」（%s 留%s）\n", active.Text, author, remNote)
}

func formatBriefDuration(d time.Duration, en bool) string {
	if d < time.Hour {
		mins := max(1, int(d.Minutes()))
		if en {
			return fmt.Sprintf("%dm", mins)
		}
		return fmt.Sprintf("%d 分钟", mins)
	}
	hrs := int(d.Hours())
	if hrs < 24 {
		if en {
			return fmt.Sprintf("%dh", hrs)
		}
		return fmt.Sprintf("%d 小时", hrs)
	}
	days := hrs / 24
	if en {
		return fmt.Sprintf("%dd", days)
	}
	return fmt.Sprintf("%d 天", days)
}

func writeOrganizerAgentsSection(usr *strings.Builder, agents []store.Agent, en bool) {
	if len(agents) == 0 {
		return
	}
	if en {
		usr.WriteString("\n## 2. Current Member Profiles (Team Reference)\n")
	} else {
		usr.WriteString("\n## 二、当前猫猫画像（用于团队协作参考）\n")
	}
	for _, ag := range agents {
		spec := ag.Adapter
		if ag.Model != "" {
			spec += " × " + ag.Model
		}
		if !ag.Profile.AutoUpdate {
			summary := compactInlineText(ag.Profile.Summary)
			if en {
				if summary != "" {
					fmt.Fprintf(usr, "- `%s` **%s** (`%s` · [v%d] · [Locked · Do not modify]): %s\n", ag.ID, ag.DisplayName, spec, ag.Profile.Version, summary)
				} else {
					fmt.Fprintf(usr, "- `%s` **%s** (`%s` · [v%d] · [Locked · Do not modify])\n", ag.ID, ag.DisplayName, spec, ag.Profile.Version)
				}
			} else {
				if summary != "" {
					fmt.Fprintf(usr, "- `%s` **%s**（`%s` · [v%d] · [已锁定·勿改]）：%s\n", ag.ID, ag.DisplayName, spec, ag.Profile.Version, summary)
				} else {
					fmt.Fprintf(usr, "- `%s` **%s**（`%s` · [v%d] · [已锁定·勿改]）\n", ag.ID, ag.DisplayName, spec, ag.Profile.Version)
				}
			}
			continue
		}
		zhPinned, enPinned := "", ""
		if len(ag.Profile.PinnedFields) > 0 {
			fields := strings.Join(ag.Profile.PinnedFields, ",")
			zhPinned = " · [已固定·勿改：" + fields + "]"
			enPinned = " · [Pinned · Do not modify: " + fields + "]"
		}
		if en {
			fmt.Fprintf(usr, "- `%s` **%s** (`%s` · [v%d] · Auto-update%s)\n", ag.ID, ag.DisplayName, spec, ag.Profile.Version, enPinned)
			if !ag.Profile.HasContent() {
				usr.WriteString("  - Current profile: (empty)\n")
				continue
			}
			writeAgentProfileFieldsEn(usr, ag.Profile)
		} else {
			fmt.Fprintf(usr, "- `%s` **%s**（`%s` · [v%d] · 可自动更新%s）\n", ag.ID, ag.DisplayName, spec, ag.Profile.Version, zhPinned)
			if !ag.Profile.HasContent() {
				usr.WriteString("  - 现有画像：（当前为空）\n")
				continue
			}
			writeAgentProfileFieldsZh(usr, ag.Profile)
		}
	}
}

func compactInlineText(s string) string {
	return strings.TrimSpace(strings.NewReplacer("\r\n", " ", "\r", " ", "\n", " ").Replace(s))
}

func writeAgentProfileFieldsZh(usr *strings.Builder, p store.AgentProfile) {
	if p.Summary != "" {
		fmt.Fprintf(usr, "  - 一句话分工（已设定，自动整理保留不覆写）：%s\n", p.Summary)
	}
	if p.Strengths != "" {
		fmt.Fprintf(usr, "  - 擅长方向：%s\n", strings.ReplaceAll(p.Strengths, "\n", " "))
	}
	if p.Cautions != "" {
		fmt.Fprintf(usr, "  - 短板与避坑：%s\n", strings.ReplaceAll(p.Cautions, "\n", " "))
	}
	if p.Personality != "" {
		fmt.Fprintf(usr, "  - 性格与口吻：%s\n", strings.ReplaceAll(p.Personality, "\n", " "))
	}
	if p.Moments != "" {
		fmt.Fprintf(usr, "  - 相处片段与梗：%s\n", strings.ReplaceAll(p.Moments, "\n", " / "))
	}
}

func writeAgentProfileFieldsEn(usr *strings.Builder, p store.AgentProfile) {
	if p.Summary != "" {
		fmt.Fprintf(usr, "  - Role summary (set · preserved on auto-update): %s\n", p.Summary)
	}
	if p.Strengths != "" {
		fmt.Fprintf(usr, "  - Strengths: %s\n", strings.ReplaceAll(p.Strengths, "\n", " "))
	}
	if p.Cautions != "" {
		fmt.Fprintf(usr, "  - Cautions: %s\n", strings.ReplaceAll(p.Cautions, "\n", " "))
	}
	if p.Personality != "" {
		fmt.Fprintf(usr, "  - Personality & tone: %s\n", strings.ReplaceAll(p.Personality, "\n", " "))
	}
	if p.Moments != "" {
		fmt.Fprintf(usr, "  - Shared moments & jokes: %s\n", strings.ReplaceAll(p.Moments, "\n", " / "))
	}
}

func writeOrganizerLoopsSection(usr *strings.Builder, now time.Time, loops []OpenLoop, loopTopicMsgs map[string][]store.RecentCrossTopicMessage, en bool) {
	if en {
		usr.WriteString("\n## 3. Pending Follow-ups\n")
	} else {
		usr.WriteString("\n## 三、当前待跟进挂念\n")
	}
	pendingCnt := 0
	for _, lp := range loops {
		if lp.Status == "done" {
			continue
		}
		pendingCnt++
		writeOrganizerLoopItem(usr, now, lp, loopTopicMsgs, en)
	}
	if pendingCnt == 0 {
		if en {
			usr.WriteString("- (no pending follow-ups)\n")
		} else {
			usr.WriteString("- （当前无待跟进挂念）\n")
		}
	}
}

func writeOrganizerLoopItem(usr *strings.Builder, now time.Time, lp OpenLoop, loopTopicMsgs map[string][]store.RecentCrossTopicMessage, en bool) {
	dueNote := formatLoopDueForPrompt(lp)
	if lp.DueAt != "" {
		if due, err := time.Parse(time.RFC3339, lp.DueAt); err == nil && !due.After(now) {
			if en {
				dueNote += " · due"
			} else {
				dueNote += " · 已到期"
			}
		}
	}
	tid := strings.TrimSpace(lp.SourceTopicID)
	topicSuffix := ""
	if tid != "" {
		topicTitle := strings.TrimSpace(lp.SourceTopicTitle)
		if msgs := loopTopicMsgs[tid]; len(msgs) > 0 && strings.TrimSpace(msgs[len(msgs)-1].TopicTitle) != "" {
			topicTitle = strings.TrimSpace(msgs[len(msgs)-1].TopicTitle)
		}
		if en {
			if topicTitle != "" {
				topicSuffix = fmt.Sprintf(" (source topic: %q / topic:%s)", topicTitle, tid)
			} else {
				topicSuffix = fmt.Sprintf(" (source topic: topic:%s)", tid)
			}
		} else {
			if topicTitle != "" {
				topicSuffix = fmt.Sprintf("（来源话题：「%s」 / topic:%s）", topicTitle, tid)
			} else {
				topicSuffix = fmt.Sprintf("（来源话题：topic:%s）", tid)
			}
		}
	}
	if en {
		fmt.Fprintf(usr, "- `%s` [%s] **%s**%s: %s\n", lp.ID, dueNote, lp.Title, topicSuffix, lp.Desc)
	} else {
		fmt.Fprintf(usr, "- `%s` [%s] **%s**%s：%s\n", lp.ID, dueNote, lp.Title, topicSuffix, lp.Desc)
	}
	if tid == "" {
		return
	}
	msgs := loopTopicMsgs[tid]
	if len(msgs) == 0 {
		return
	}
	if en {
		usr.WriteString("  - Latest updates from source topic: (clues only; if truncated with `…` or requiring deployment/upgrade/live verification, run `clowder session read` first and do not close on merge alone)\n")
	} else {
		usr.WriteString("  - 来源话题最新进展：（仅作线索；若含 `…` 截断或要求部署/升级/实机复验，先用 `clowder session read` 查原文，勿仅凭合入关闭）\n")
	}
	for _, tm := range msgs {
		role := organizerMessageRole(tm, en)
		snip := organizerSnippet(tm.Content)
		if en {
			fmt.Fprintf(usr, "    - [%s] %s: %s\n", effectiveMessageTime(tm).In(time.Local).Format("01-02 15:04"), role, snip)
		} else {
			fmt.Fprintf(usr, "    - [%s] %s：%s\n", effectiveMessageTime(tm).In(time.Local).Format("01-02 15:04"), role, snip)
		}
	}
}

func writeOrganizerLessonsSection(usr *strings.Builder, lessons store.CommonsLessonsSnapshot, en bool) {
	if en {
		usr.WriteString("\n## 4. Shared Lessons Archive (`clowder db` · `lessons`)\n")
	} else {
		usr.WriteString("\n## 四、共享教训档案概览（`clowder db` · `lessons`）\n")
	}
	if !lessons.TableExists || lessons.TotalCount == 0 {
		if en {
			usr.WriteString("- (no lessons archived yet; create `lessons` lazily via `clowder db` only when a correction passes both gates)\n")
		} else {
			usr.WriteString("- （暂无教训记录；仅在出现符合两道门禁的用户纠正时按需建表写入 `clowder db`）\n")
		}
		return
	}
	if en {
		fmt.Fprintf(usr, "- Total archived lessons: %d (search full archive with `clowder db` before inserting to avoid duplicates)\n", lessons.TotalCount)
	} else {
		fmt.Fprintf(usr, "- 当前累计教训：%d 条（新增前可先用 `clowder db` 按关键词/标签查重）\n", lessons.TotalCount)
	}
	if len(lessons.Recurring) > 0 {
		if en {
			usr.WriteString("- Recurring (`occurrence_count >= 2`, prioritize escalation to agent `cautions`, living memory, or structural checks):\n")
		} else {
			usr.WriteString("- 高频复发（`occurrence_count >= 2`，优先评估升维进猫猫画像、活记忆或结构检查）：\n")
		}
		for _, item := range lessons.Recurring {
			writeOrganizerLessonLine(usr, item, en)
		}
	}
	if len(lessons.Recent) > 0 {
		if en {
			usr.WriteString("- Recent:\n")
		} else {
			usr.WriteString("- 近期记录：\n")
		}
		for _, item := range lessons.Recent {
			writeOrganizerLessonLine(usr, item, en)
		}
	}
}

func writeOrganizerLessonLine(usr *strings.Builder, item store.CommonsLesson, en bool) {
	sit := compactLessonText(item.Situation)
	should := compactLessonText(item.Should)
	agent := strings.TrimSpace(item.AgentName)
	if agent == "" {
		agent = strings.TrimSpace(item.AgentID)
	}
	if agent == "" {
		agent = "unknown"
	}
	day := strings.TrimSpace(item.Day)
	if day == "" {
		day = "-"
	}
	if en {
		fmt.Fprintf(usr, "  - `#%d` [x%d · %s · %s] %s -> %s\n", item.ID, item.OccurrenceCount, day, agent, sit, should)
	} else {
		fmt.Fprintf(usr, "  - `#%d` [x%d · %s · %s] %s → %s\n", item.ID, item.OccurrenceCount, day, agent, sit, should)
	}
}

func compactLessonText(s string) string {
	s = strings.TrimSpace(strings.NewReplacer("\r\n", " ", "\r", " ", "\n", " ").Replace(s))
	return truncateRunes(s, maxLessonFieldRunes)
}

func writeOrganizerDeltaSection(usr *strings.Builder, deltaMsgs []store.RecentCrossTopicMessage, en bool) {
	if en {
		usr.WriteString("\n## 5. Recent Cross-Topic Delta Messages\n")
		if len(deltaMsgs) == 0 {
			usr.WriteString("(Triggered by due follow-up; no new cross-topic messages)\n")
			return
		}
	} else {
		usr.WriteString("\n## 五、近期跨话题增量消息\n")
		if len(deltaMsgs) == 0 {
			usr.WriteString("（本次由到期挂念触发，无新增跨话题消息）\n")
			return
		}
	}
	for _, dm := range deltaMsgs {
		role := organizerMessageRole(dm, en)
		snip := organizerSnippet(dm.Content)
		if en {
			fmt.Fprintf(usr, "- [%s] \"%s\" (topic:%s) msg:%s %s: %s\n",
				effectiveMessageTime(dm).In(time.Local).Format("01-02 15:04"),
				dm.TopicTitle, dm.TopicID, dm.MessageID, role, snip)
		} else {
			fmt.Fprintf(usr, "- [%s]「%s」(topic:%s) msg:%s %s：%s\n",
				effectiveMessageTime(dm).In(time.Local).Format("01-02 15:04"),
				dm.TopicTitle, dm.TopicID, dm.MessageID, role, snip)
		}
	}
}

func organizerMessageRole(m store.RecentCrossTopicMessage, en bool) string {
	if m.SenderType == store.SenderAgent {
		if m.SenderName != "" {
			return m.SenderName
		}
		return m.AgentID
	}
	if m.SenderType == store.SenderSystem {
		if name := strings.TrimSpace(m.SenderName); name != "" {
			return name
		}
		if en {
			return "System receipt"
		}
		return "系统回执"
	}
	if en {
		return "User"
	}
	return "用户"
}
