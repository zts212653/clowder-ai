package engine

type systemToolsPromptCopy struct {
	dbMemoryHeading     string
	dbLineFmt           string
	memoryCmdsFmt       string
	correctionLadder    string
	collabHeading       string
	sessionLineFmt      string
	peerLineFmt         string
	peerDMSameFmt       string
	peerDMNoTeamFmt     string
	subtopicLineFmt     string
	topicWakeLineFmt    string
	outputHeading       string
	richNative          string
	scratchFmt          string
	richInlineFmt       string
	worksPublishFmt     string
	worksRulesFmt       string
	fallbackTruncSuffix string
	fallbackIntro       string
	schemaOmittedFmt    string
	schemaTruncatedNote string
	attLinesFmt         string
	attBriefPrefix      string
	attBlockHeading     string
	attKindFile         string
	attKindImage        string
	attKindText         string
	attBlockFooter      string
	truncateOmittedFmt  string
}

var zhSystemToolsCopy = systemToolsPromptCopy{
	dbMemoryHeading:     "\n# 共享库、长尾记忆与纠偏分流\n",
	dbLineFmt:           "- **共同工作空间（SQLite）**：`%s db 'SELECT name, sql FROM sqlite_schema'` 查表并直接传 SQL 读写（大改前 `--snapshot`；现有表结构见环境块）；仅沉淀跨项目经验与教训。\n",
	memoryCmdsFmt:       "- **长尾记忆**：活记忆默认随环境注入，项目事实留本项目，长尾事实按需用 `%s memory search` / `%s memory save` / `%s memory forget` / `%s memory list` / `%s memory dream` / `%s memory status`（参数查 `--help`）。\n",
	correctionLadder:    "- **人类当面纠偏三阶梯**：① 仓内可机检坑优先补类型/lint/回归单测（0 Token）；② 跨项目偏好或成员稳定短板原地精炼活记忆/画像（查 `clowder companion list` / `clowder agent profile list` 拿 `vN`，用 `companion memory set` / `agent profile set --expected-version <N>` 覆写，详查 `--help`；未锁定且未固定静默生效，已锁定或固定时原位弹授权卡，无当面指正勿动）；③ 跨任务可复用踩坑记共享库 `lessons` 表（重犯 `occurrence_count + 1`，不把 `lessons` 全量注入 L0；平时日常纠偏也会由伙伴定期整理自动归档）。禁将 PR 流水、阶段进度、私聊、凭证或密钥写入全局。\n",
	collabHeading:       "\n# 协作工具速查\n",
	sessionLineFmt:      "- **跨会话检索与群文件**（工作话题 / 好友 1v1 / 群聊 / 我的设备 + 本机 CLI）：`%s session search \"关键词\" [--kind all|topic|friend|group|device] [--source ...]` → `%s session read <ref> [--turns 10-15]`（支持 `%s` / `friend:<名或ID>` / `group:<名或ID>` / `device:<名或ID>`）；群/1v1 房间文件用 `group files <群>` / `group pull <群> <fileId>`。\n",
	peerLineFmt:         "- **态势感知**：`%s peer list [--active] [--same-project]` · `%s peer peek <话题ID> [--limit 8]`。\n",
	peerDMSameFmt:       "- **同伴私聊**（运行中实时注入，不污染主对话）：本话题 `%s peer send <同伴ID> \"...\"` · 跨话题 `%s peer send <成员ID> --topic <话题ID> \"...\"`。\n",
	peerDMNoTeamFmt:     "- **跨话题私聊**（运行中实时注入，不污染主对话）：`%s peer send <成员ID> --topic <话题ID> \"...\"`。\n",
	subtopicLineFmt:     "- **新开话题与子话题**：`%s topic spawn \"简短标题\" [--project <项目>] [--standalone] [--to <成员ID>] [--then <回传ID>] [--prompt \"目标\"]`（拆分当前任务用默认子话题；用户要新话题 / 新 session / 另一个会话时加 `--standalone` 开独立话题并按需 `--project`）· 同族/脱离/归档：`%s topic relations` / `%s topic detach` / `%s topic archive|unarchive`。\n",
	topicWakeLineFmt:    "- **话题定时唤醒**（推荐用于延时复查/巡检）：`%s topic wake --in 15m \"复查指令\"`（或 `--at HH:MM` / `--clear` / `--status`），设完后**正常结束本回合**，勿用 CLI 内置 `schedule` 闹钟吊长回合空等。\n",
	outputHeading:       "\n# 输出视图与全局作品库\n",
	richNative:          "- **对话内渲染**：原生支持 GFM、KaTeX（`$...$`/`$$...$$`）、代码/`diff`、`mermaid`、`svg`、提示块（`> [!NOTE]`）、`<details>` 与点击预览代码路径。\n",
	scratchFmt:          "- 临时构建、UAT、截图和日志只放 %s，会自动回收。禁止在盘根或仓库旁另建临时目录，正式产物入仓或用 clowder work publish 交稿。\n",
	richInlineFmt:       "- **辅助图解**：仅正文需交互图解时，写单文件 `.html`（≤512KB、不设 `100vh`）到 `%s` 并独占一行写 `::clowder-visual{file=\"chart.html\"}`，或输出 ```` ```html preview ````（默认无框融入，内置主题变量 `var(--paper)`/`var(--ink)`/`var(--blue)` 与 `.ui-card`/`.ui-grid`/`.ui-kpi`/`.ui-tabs`/`.ui-pill` 预设；回填输入框调 `window.clowder?.fill(text)`）。\n",
	worksPublishFmt:     "- **全局作品库交稿**：用户要求的独立成品（设计稿、原型、报告、PPT/Excel/PDF、最终配图或音视频）必须保存为文件并调用 `%s work publish <路径> [--slug <标识>] [--title \"标题\"] [--note \"说明\"] [--open]`（内嵌预览、外部页面或 MCP 链接不能代替交稿；普通问答与中间文件无需交稿）。\n",
	worksRulesFmt:       "- **交稿规范**：核对命令输出（失败如实说明并保留路径）；已发布作品自动出卡，禁再用 `::clowder-visual` / `html preview` 重复预览；叠版或盘点项目源文件查 `%s work list [--project <项目>] [--topic]`；预览加 `--open` 或调 `clowder work open`，勿用系统 `open`；挂载 `clowder-artifacts` MCP 时二选一勿双发。\n",
	fallbackTruncSuffix: "\n\n（其余内容过长已截断，完整内容请通过 `clowder library instr` 查看）",
	fallbackIntro:       "以下来自猫咖资源库（当前 CLI 未开启本机文件同步，由运行时自动注入）：\n\n",
	schemaOmittedFmt:    "\n（还有 %d 项结构未展开，运行 `\"$CLOWDER_BIN\" db 'SELECT name, sql FROM sqlite_schema'` 查看完整清单）",
	schemaTruncatedNote: "\n（部分结构已截断，运行 `\"$CLOWDER_BIN\" db 'SELECT name, sql FROM sqlite_schema'` 查看完整清单）",
	attLinesFmt:         "%d行",
	attBriefPrefix:      "[附件: ",
	attBlockHeading:     "[本条消息附件]\n",
	attKindFile:         "文件",
	attKindImage:        "图片",
	attKindText:         "文本",
	attBlockFooter:      "（图片已尽可能随多模态输入提供；所有附件均已保存在上述本地路径，必要时可直接读取。）",
	truncateOmittedFmt:  "\n...(中间省略 %d 字)...\n",
}

var enSystemToolsCopy = systemToolsPromptCopy{
	dbMemoryHeading:     "\n# Shared Workspace, Memory & Correction Ladder\n",
	dbLineFmt:           "- **Shared SQLite**: inspect via `%s db 'SELECT name, sql FROM sqlite_schema'` or run SQL directly (`--snapshot` before major edits; current tables are in `<environment>`). Cross-project insights only.\n",
	memoryCmdsFmt:       "- **Long-tail memory**: living memory is provided in `<environment>`; keep project facts local and use `%s memory search` / `%s memory save` / `%s memory forget` / `%s memory list` / `%s memory dream` / `%s memory status` on demand (see `--help`).\n",
	correctionLadder:    "- **Zero-bloat correction ladder**: (1) repo-checkable technical pitfalls → add structural gates (types/lint/tests; 0 tokens); (2) cross-project preferences or a member's stable weakness → refine living memory/profile in place (`clowder companion list` / `clowder agent profile list` for `vN`, then `companion memory set` / `agent profile set --expected-version <N>`; unlocked & unpinned applies silently, locked or pinned pops an in-place authorization card; never touch locked/pinned without direct human correction); (3) reusable lessons → upsert shared `lessons` table (increment `occurrence_count`, never inject the full `lessons` table into L0; routine corrections are also captured automatically during periodic Companion organization). Never write PR logs, progress, private DMs, or secrets globally.\n",
	collabHeading:       "\n# Collaboration Tools\n",
	sessionLineFmt:      "- **Cross-session search & group files** (topics / 1v1 friends / groups / my devices + local CLIs): `%s session search \"keyword\" [--kind all|topic|friend|group|device] [--source ...]` → `%s session read <ref> [--turns 10-15]` (supports `%s`, `friend:<name|id>`, `group:<name|id>`, `device:<name|id>`); list/pull group or 1v1-room files via `group files <group>` / `group pull <group> <fileId>`.\n",
	peerLineFmt:         "- **Peer awareness**: `%s peer list [--active] [--same-project]` · `%s peer peek <topicId> [--limit 8]`.\n",
	peerDMSameFmt:       "- **Side-channel DM** (live-injected without cluttering main chat): same topic `%s peer send <agentId> \"...\"` · cross-topic `%s peer send <agentId> --topic <topicId> \"...\"`.\n",
	peerDMNoTeamFmt:     "- **Cross-topic DM** (live-injected without cluttering main chat): `%s peer send <agentId> --topic <topicId> \"...\"`.\n",
	subtopicLineFmt:     "- **New / Subtopics**: `%s topic spawn \"Short Title\" [--project <name-or-path>] [--standalone] [--to <agentId>] [--then <returnId>] [--prompt \"Goal\"]` (defaults to a child subtopic for splitting current work; when the user asks for a new topic / new session / another session, add `--standalone` and `--project` as needed) · `%s topic relations` / `%s topic detach` / `%s topic archive|unarchive`.\n",
	topicWakeLineFmt:    "- **Delayed Topic Wake** (preferred for timed re-checks/patrols): `%s topic wake --in 15m \"follow-up\"` (or `--at HH:MM` / `--clear` / `--status`), then **end your turn cleanly** instead of holding a long turn open with CLI built-in `schedule` timers.\n",
	outputHeading:       "\n# Rich Views & Global Works Gallery\n",
	richNative:          "- **Inline rendering**: GFM, KaTeX (`$...$`/`$$...$$`), code/`diff`, `mermaid`, `svg`, alerts (`> [!NOTE]`), `<details>`, and clickable file paths.\n",
	scratchFmt:          "- Put temporary builds, UAT, screenshots and logs only in %s, which is automatically cleaned. Avoid drive roots and repository siblings. Commit lasting files or use clowder work publish.\n",
	richInlineFmt:       "- **Supporting visuals**: for inline illustration only, write standalone `.html` (≤512KB, no `100vh`) to `%s` and reference `::clowder-visual{file=\"chart.html\"}` on its own line, or emit ```` ```html preview ```` (frameless with built-in theme vars `var(--paper)`/`var(--ink)`/`var(--blue)` and `.ui-card`/`.ui-grid`/`.ui-kpi`/`.ui-tabs`/`.ui-pill`; prefill input via `window.clowder?.fill(text)`).\n",
	worksPublishFmt:     "- **Global Works Gallery**: standalone deliverables requested by the user (mocks, prototypes, reports, PPT/Excel/PDF, final artwork, audio/video) must be saved to a file and published to Clowder's Global Works Gallery via `%s work publish <path> [--slug <slug>] [--title \"Title\"] [--note \"Note\"] [--open]` (Inline previews, external web pages, or MCP publish links cannot substitute for publishing; skip routine Q&A and temp files).\n",
	worksRulesFmt:       "- **Publishing rules**: Verify the command output after publishing (keep local path on failure); published works render a card automatically—never duplicate with `::clowder-visual` / `html preview`; check `%s work list [--project <project>] [--topic]` to reuse `--slug` or audit project source files; use `--open` / `clowder work open` instead of OS `open`; use either CLI or `clowder-artifacts` MCP, never both.\n",
	fallbackTruncSuffix: "\n\n(Truncated; run `clowder library instr` to view full instructions)",
	fallbackIntro:       "Injected from Clowder Library at runtime because local CLI file sync is disabled for this CLI:\n\n",
	schemaOmittedFmt:    "\n(%d more schema items omitted; run `\"$CLOWDER_BIN\" db 'SELECT name, sql FROM sqlite_schema'` for the full list)",
	schemaTruncatedNote: "\n(Schema truncated; run `\"$CLOWDER_BIN\" db 'SELECT name, sql FROM sqlite_schema'` for the full list)",
	attLinesFmt:         "%d lines",
	attBriefPrefix:      "[Attachments: ",
	attBlockHeading:     "[Message Attachments]\n",
	attKindFile:         "file",
	attKindImage:        "image",
	attKindText:         "text",
	attBlockFooter:      "(Images are passed via multimodal input when supported; all attachments are saved at the local paths above.)",
	truncateOmittedFmt:  "\n...(%d chars omitted)...\n",
}
