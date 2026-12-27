package engine

type systemToolsPromptCopy struct {
	memoryBeforeDB      bool
	dbHeading           string
	dbIntroFmt          string
	dbUsageFmt          string
	dbSchemaHead        string
	memoryHeading       string
	memoryIntro         string
	memoryBodyFmt       string
	memoryPrivacy       string
	sessionHeading      string
	sessionIntro        string
	sessionSearchFmt    string
	sessionReadFmt      string
	peerHeading         string
	peerInspectIntro    string
	peerListFmt         string
	peerPeekFmt         string
	peerDMWithTeamIntro string
	peerDMSameFmt       string
	peerDMCrossFmt      string
	peerDMNoTeamIntro   string
	peerDMFooter        string
	richHeading         string
	richNative          string
	richInlineIntro     string
	richInlineOpt1Fmt   string
	richInlineOpt2      string
	richThemeVars       string
	worksHeading        string
	worksIntro          string
	worksPublishFmt     string
	worksVerify         string
	worksSlugFmt        string
	worksMCPNote        string
	subtopicHeading     string
	subtopicIntro       string
	subtopicSpawnFmt    string
	subtopicMetaFmt     string
	fallbackTruncSuffix string
	fallbackHeading     string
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
	memoryBeforeDB:      false,
	dbHeading:           "\n# 共同工作空间\n",
	dbIntroFmt:          "所有项目、话题和成员共享一个独立 SQLite 库。查完整建表定义用 `%s db 'SELECT name, sql FROM sqlite_schema'`，直接传 SQL 即可读写或建表。\n",
	dbUsageFmt:          "按需沉淀跨项目经验，重要修改前可用 `%s db --snapshot` 备份；勿写入私聊、凭证或敏感信息。人类当面纠偏按零膨胀三阶梯分流：① 仓内可机检的技术坑优先补类型/lint/回归单测等结构门禁（0 Token，不堆规则文本）；② 跨项目长期偏好/红线与成员稳定短板走活记忆/画像原地精炼（见下）；③ 原始踩坑经历按需过「人类明确纠正 + 跨任务可复用」双门禁查重写入/更新 `lessons` 表（同类重犯 `occurrence_count + 1`，不把 `lessons` 全量注入 L0）；平时日常纠偏也会由伙伴定期整理自动归档。\n",
	dbSchemaHead:        "\n当前已有表（表名与列名）：\n",
	memoryHeading:       "\n# 长尾记忆（MCP / CLI）\n",
	memoryIntro:         "- 主猫活记忆（`clowder companion`）默认注入，结构化跨项目表用 `clowder db`，事实、来源和索引用 `clowder memory` 按需查证（默认本机启用、无需装 MCP，按 global/project/agent 隔离）：\n",
	memoryBodyFmt:       "  - 搜索：`%s memory search \"关键词\"` · 保存：`%s memory save --kind fact \"值得长期记住的事实\"` · 遗忘：`%s memory forget <id>`\n  - 列表：`%s memory list [关键词]` · 整理：`%s memory dream [run]` · 状态：`%s memory status`\n",
	memoryPrivacy:       "- 项目事实留在本项目，稳定偏好交给活记忆，跨任务教训写入 `clowder db` 的 `lessons` 表。人类当面指正的跨项目长期偏好/红线或某成员稳定短板，先查 `clowder companion list` / `clowder agent profile list` 的 `vN`，再以 `clowder companion memory set <id> --expected-version <N> --content \"...\"` 或 `clowder agent profile set <id> --expected-version <N> --cautions \"...\"` 定长原地精炼覆写（删旧留新、禁塞 PR 流水；未锁定且未固定时静默生效，已锁定或固定时自动在当前对话原位弹授权卡供人类一键确认；无人类当面指正严禁触碰锁定/固定项）。PR 流水、阶段进度、临时审批和过期结论不得写入全局。勿写入私聊、凭证、密钥或个人隐私。\n",
	sessionHeading:      "\n# 跨会话检索（猫咖 + 本机各 CLI 历史）\n",
	sessionIntro:        "- 查过往讨论或本机其他 CLI（Claude / Codex / Antigravity / Gemini）历史，两步按需检索：\n",
	sessionSearchFmt:    "  1. 搜摘要：`%s session search \"关键词\" [--source all|clowder|claude|codex|agy|gemini] [--project 路径] [--since 7d]`\n",
	sessionReadFmt:      "  2. 读原文：`%s session read <ref> [--turns 10-15]`（当前话题传 `%s`）\n",
	peerHeading:         "\n# 实时态势感知与同伴私聊（同/跨话题，不刷屏主对话）\n",
	peerInspectIntro:    "- 查看其他活跃话题与正在干活的成员：\n",
	peerListFmt:         "  - 列表：`%s peer list [--active] [--same-project]`\n",
	peerPeekFmt:         "  - 详情：`%s peer peek <话题ID> [--limit 8]`\n",
	peerDMWithTeamIntro: "- 与本话题同伴或**其他话题成员（含同名分身）**私聊对齐细节：\n",
	peerDMSameFmt:       "  - 本话题私聊：`%s peer send <同伴ID> \"简短问题或结论\"`\n",
	peerDMCrossFmt:      "  - 跨话题私聊：`%s peer send <成员ID> --topic <目标话题ID> \"简短问题或结论\"`\n",
	peerDMNoTeamIntro:   "- 与**其他话题成员（含同名分身）**私聊对齐细节：\n",
	peerDMFooter:        "- 对方运行中会实时注入；收到 `[同伴私聊]` / `[跨话题私聊]` 时按提示命令简短回复，面向人类的结论仍写在主回复里。\n",
	richHeading:         "\n# 对话流富内容与交互式视图\n",
	richNative:          "- 原生渲染 GFM、KaTeX（`$...$` / `$$...$$`）、代码高亮与 `diff`、`mermaid`、`svg`、提示块（`> [!NOTE]`）及 `<details>`；代码路径（如 `` `internal/engine/engine.go:142` ``）可点击预览。\n",
	richInlineIntro:     "- 仅正文需辅助图解时用以下内嵌视图（用户要求的独立成品按下方作品库交稿，勿重复预览）：\n",
	richInlineOpt1Fmt:   "  1. 写单文件 `.html`（≤512KB，不设 `100vh`）到 `%s`，回复中独占一行写 `::clowder-visual{file=\"chart.html\" title=\"可选标题\"}`；或\n",
	richInlineOpt2:      "  2. 直接输出 ```` ```html preview ```` 内联块。\n",
	richThemeVars:       "- 交互 HTML 默认无框融入正文，并内置基础预设样式（原生控件/表格及 `.ui-card`/`.ui-surface`/`.ui-grid`/`.ui-kpi`/`.ui-tabs`/`.ui-pill` 开箱即用，无需手写冗长基础 CSS）与浅/深色主题变量 `var(--paper)`/`var(--ink)`/`var(--subtle)`/`var(--hairline)`/`var(--blue)`/`--chart-1`..`--chart-5`；回填输入框调 `window.clowder?.fill(text)`。\n",
	worksHeading:        "\n# 全局作品库（显式交稿与叠版）\n",
	worksIntro:          "- 用户要求的设计稿、交互原型、可视化、正式报告、PPT/Word/Excel/PDF、最终配图或音视频等独立成品，除非另有指定，必须保存为文件并用以下命令交稿。内嵌预览、外部页面或 MCP 发布链接不能代替交稿；普通问答、零碎改码、自检截图和中间文件无需交稿：\n",
	worksPublishFmt:     "  `%s work publish <文件路径> [--slug <稳定标识>] [--title \"作品标题\"] [--note \"改动说明\"] [--open]`\n",
	worksVerify:         "- 交稿后核对命令输出；失败时如实说明并保留本地路径。已发布的成品会自动显示作品卡，正文简述结果即可，禁止再用 `::clowder-visual` 或 ```` ```html preview ```` 重复预览同一作品；需要直接替用户展开预览（如交互原型）时加 `--open` 或调 `clowder work open <id|slug>` 在猫咖内打开，勿用系统 `open` 弹外置浏览器。\n",
	worksSlugFmt:        "- 迭代同一作品时**复用同一个 `--slug`**（或同话题沿用文件名）自动叠版 `v1 → v2 → v3`；查已有 `slug` 用 `%s work list [--topic]`。\n",
	worksMCPNote:        "- 若挂载 `clowder-artifacts` MCP，与 `clowder work publish` 等价，二选一勿双发，叠版复用同一 slug。\n",
	subtopicHeading:     "\n# 子话题（自主拆分支线）\n",
	subtopicIntro:       "- 复杂任务可自主拆出独立子话题并行推进（同项目默认挂在当前话题下并继承项目与统筹；`--project` 跨项目或 `--standalone` 独立成线）：\n",
	subtopicSpawnFmt:    "  - 派生：`%s topic spawn \"简短标题\" [--project <项目名或路径>] [--standalone] [--to <成员ID>] [--then <回传成员ID>] [--prompt \"明确任务目标\"]`（附 `--then` 可在子话题收口或异常时自动把结果回传本话题并唤醒对应成员）\n",
	subtopicMetaFmt:     "  - 同族与脱离：`%s topic relations` · `%s topic detach`\n",
	fallbackTruncSuffix: "\n\n（其余内容过长已截断，完整内容请通过 `clowder library instr` 查看）",
	fallbackHeading:     "\n# 资源库共享指令\n",
	fallbackIntro:       "以下内容来自猫咖资源库（当前 CLI 尚未开启本机文件同步，由猫咖在运行时自动注入；用户可在「资源库 → 指令集」随时编辑、开关或同步到本机 CLI）：\n\n",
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
	memoryBeforeDB:      true,
	dbHeading:           "\n# Shared SQLite Workspace\n",
	dbIntroFmt:          "All projects, topics, and members share a dedicated SQLite database. Inspect schema with `%s db 'SELECT name, sql FROM sqlite_schema'`, or run any SQL.\n",
	dbUsageFmt:          "Read/write selectively for cross-project insights only. Take a snapshot before major edits with `%s db --snapshot`. Never store DMs, credentials, or secrets. For direct human corrections, follow the zero-bloat three-tier ladder: (1) repo-checkable technical pitfalls → add structural gates (types/lint/regression tests; 0 tokens, no rule prose); (2) cross-project long-term preferences/red lines or a member's stable weakness → refine living memory/profile in place (above); (3) raw lessons → on demand, pass the two gates (explicit human correction + reusable across tasks), dedupe, and upsert the shared `lessons` table (increment `occurrence_count` on repeats; never inject the full `lessons` table into L0); routine corrections are also captured automatically during periodic Companion organization.\n",
	dbSchemaHead:        "\nExisting shared tables (table & columns):\n",
	memoryHeading:       "\n# Long-tail Memory (MCP / CLI)\n",
	memoryIntro:         "- Main Cat living memories (`clowder companion`) are injected by default; use `clowder db` for structured shared tables and `clowder memory` for on-demand verification of facts, sources and indexes (enabled locally, scoped by global/project/agent, no MCP install needed):\n",
	memoryBodyFmt:       "  - Search: `%s memory search <query>` · Save: `%s memory save --kind fact <text>` · Forget: `%s memory forget <id>`\n  - List: `%s memory list [query]` · Organize: `%s memory dream [run]` · Status: `%s memory status`\n",
	memoryPrivacy:       "- Keep project facts in their project, stable preferences in living memory and reusable lessons in the `lessons` table via `clowder db`. When the human directly corrects a cross-project long-term preference/red line or a member's stable weakness, first check `vN` via `clowder companion list` / `clowder agent profile list`, then refine in place with `clowder companion memory set <id> --expected-version <N> --content \"...\"` or `clowder agent profile set <id> --expected-version <N> --cautions \"...\"` (fixed length, replace old with new, no PR logs; unlocked and unpinned applies silently, locked or pinned pops an in-place authorization card in the current chat for one-click confirmation; never touch locked/pinned items without direct human correction). Keep PR logs, progress, temporary approvals and outdated conclusions out of global memory. Never store private chats, credentials, keys or personal data.\n",
	sessionHeading:      "\n# Cross-Session Search (Clowder + Local CLIs)\n",
	sessionIntro:        "- Search past Clowder or local CLI (Claude / Codex / Antigravity / Gemini) sessions in two steps:\n",
	sessionSearchFmt:    "  1. Search: `%s session search \"keyword\" [--source all|clowder|claude|codex|agy|gemini] [--project path] [--since 7d]`\n",
	sessionReadFmt:      "  2. Read: `%s session read <ref> [--turns 10-15]` (pass `%s` for this topic)\n",
	peerHeading:         "\n# Peer Awareness & Side-Channel DM (Same/Cross-Topic)\n",
	peerInspectIntro:    "- Inspect active topics and peers:\n",
	peerListFmt:         "  - List: `%s peer list [--active] [--same-project]`\n",
	peerPeekFmt:         "  - Peek: `%s peer peek <topicId> [--limit 8]`\n",
	peerDMWithTeamIntro: "- Send a side-channel DM without cluttering main chat:\n",
	peerDMSameFmt:       "  - Same topic: `%s peer send <agentId> \"concise note\"`\n",
	peerDMCrossFmt:      "  - Cross-topic: `%s peer send <agentId> --topic <targetTopicId> \"concise note\"`\n",
	peerDMNoTeamIntro:   "- Send a cross-topic side-channel DM without cluttering main chat:\n",
	peerDMFooter:        "- Running targets receive DMs live; reply briefly via the prompted command on `[Peer DM]` / `[Cross-topic DM]`, and keep user-facing conclusions in main replies.\n",
	richHeading:         "\n# Rich Content & Interactive Previews\n",
	richNative:          "- Native rendering: GFM, KaTeX (`$...$` / `$$...$$`), code/`diff`, `mermaid`, `svg`, alerts (`> [!NOTE]`), `<details>`, and clickable paths (e.g. `` `internal/engine/engine.go:142` ``).\n",
	richInlineIntro:     "- Use inline views only for supporting illustration (deliver requested standalone artifacts via Global Works Gallery below instead of duplicating inline):\n",
	richInlineOpt1Fmt:   "  1. Write a standalone `.html` (≤512KB, no `100vh`) to `%s` and reference on its own line: `::clowder-visual{file=\"chart.html\" title=\"Optional title\"}`; or\n",
	richInlineOpt2:      "  2. Output an inline ```` ```html preview ```` fenced block.\n",
	richThemeVars:       "- Interactive HTML renders frameless inline with built-in base presets (styled native controls/tables plus `.ui-card`/`.ui-surface`/`.ui-grid`/`.ui-kpi`/`.ui-tabs`/`.ui-pill` ready out of the box—no verbose reset CSS needed) and light/dark variables `var(--paper)`/`var(--ink)`/`var(--subtle)`/`var(--hairline)`/`var(--blue)`/`--chart-1`..`--chart-5`; call `window.clowder?.fill(text)` to prefill the composer.\n",
	worksHeading:        "\n# Global Works Gallery (Explicit Publishing & Versioning)\n",
	worksIntro:          "- Unless the user specifies otherwise, standalone deliverables requested by the user (mocks, prototypes, visualizations, specs/reports, PPT/Word/Excel/PDF, final artwork, audio/video) must be saved to a file and published to Clowder's Global Works Gallery. Inline previews, external web pages, or MCP publish links cannot substitute for publishing; skip routine Q&A, minor diffs, verification screenshots, and temp files:\n",
	worksPublishFmt:     "  `%s work publish <filepath> [--slug <stable-slug>] [--title \"Work Title\"] [--note \"Change note\"] [--open]`\n",
	worksVerify:         "- Verify the command output after publishing; on failure explain why and keep the local path. Published works render a work card automatically—summarize briefly and do not duplicate with `::clowder-visual` or ```` ```html preview ````. Pass `--open` (or run `clowder work open <id|slug>`) to open previews directly inside Clowder instead of launching an external browser via OS `open`.\n",
	worksSlugFmt:        "- Reuse `--slug` (or same filename in-topic) to stack immutable versions `v1 → v2 → v3`; list existing works via `%s work list [--topic]`.\n",
	worksMCPNote:        "- When `clowder-artifacts` MCP is available, it is equivalent to `clowder work publish`—use one per delivery and reuse the same slug.\n",
	subtopicHeading:     "\n# Subtopics\n",
	subtopicIntro:       "- Spawn a dedicated subtopic (or standalone topic in another project) for parallel threads:\n",
	subtopicSpawnFmt:    "  - Spawn: `%s topic spawn \"Short Title\" [--project <name-or-path>] [--standalone] [--to <agentId>] [--then <returnAgentId>] [--prompt \"Clear goal\"]` (add `--then` to auto-report back here and wake that member when the subtopic settles or fails)\n",
	subtopicMetaFmt:     "  - Relations & detach: `%s topic relations` · `%s topic detach`\n",
	fallbackTruncSuffix: "\n\n(Truncated; run `clowder library instr` to view full instructions)",
	fallbackHeading:     "\n# Shared Library Instructions\n",
	fallbackIntro:       "Injected from Clowder Library at runtime because local CLI file sync is disabled for this CLI (editable under Library → Instructions):\n\n",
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
