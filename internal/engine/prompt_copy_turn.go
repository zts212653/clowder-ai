package engine

type turnPromptCopy struct {
	exhaustedPeersHead         string
	exhaustedPeerLineFmt       string
	exhaustedDefaultReason     string
	concurrentPeersHead        string
	untitledTopic              string
	peerAgentFmt               string
	peerAgentSep               string
	peerTopicLineFmt           string
	activePeersFmt             string
	activePeersSep             string
	critiqueHint               string
	handoffGoalFmt             string
	historyOmittedFmt          string
	historyNoSessionFmt        string
	historyIncrementalFmt      string
	scheduleDefaultLabel       string
	scheduleNamedPrefix        string
	precheckHeading            string
	crossDMNote                string
	sameDMNote                 string
	triggerCrossDMFmt          string
	triggerSameDMSuffix        string
	triggerSameDMHandoffSuffix string
	systemLabel                string
	selfMilestoneLabel         string
	handoffSuffix              string
	userLabel                  string
	speakerCrossDMOutFmt       string
	speakerCrossDMInFmt        string
	speakerSameDMFmt           string
	speakerDMOnlyFmt           string
	speakerSelfReplySuffix     string
	speakerSelfProactiveSuffix string
	speakerSelfProactiveCueFmt string
	speakerProactiveSuffix     string
	speakerProactiveCueFmt     string
	replySeqFmt                string
	replyNoSeqFmt              string
	verbHandoff                string
	verbParallel               string
	targetSep                  string
	workPublishedFmt           string
	goalLockRound1             string
	goalLockManual             string
	goalSetFmt                 string
	goalDraftFmt               string
	newTopicFallback           string
	titleAutoFmt               string
	backgroundLeftFmt          string
}

const zhPersistPriors = "\n自动换气会滑窗截断历史。统筹须当轮将人类原话、拍板与项目 AGENTS.md 约束入 ## 约束锁尺，将参考资料、外部经验、跨话题引用与待验方向入 ## 先验与线索，禁止只留在聊天中。"
const enPersistPriors = "\nAutomatic session resets truncate chat history. In the same turn, put direct human constraints, approved decisions, and project AGENTS.md rules under ## 约束锁尺, and put references, external lessons, cross-topic citations, and hypotheses under ## 先验与线索. Never rely on chat alone."

var zhTurnCopy = turnPromptCopy{
	exhaustedPeersHead:         "[同伴额度提醒] 以下同伴当前额度已耗尽，请勿向其交接（handoff）、派单（topic spawn --to）或私聊（peer send），优先改派其他可用同伴或自行处理：\n",
	exhaustedPeerLineFmt:       "- %s（`%s`）：%s\n",
	exhaustedDefaultReason:     "额度已耗尽",
	concurrentPeersHead:        "[同项目并发提醒] 当前另有话题在同项目运行，改动公共文件前请先 peer peek 或 peer send 对齐：\n",
	untitledTopic:              "未命名话题",
	peerAgentFmt:               "%s（`%s`）",
	peerAgentSep:               "、",
	peerTopicLineFmt:           "- 话题「%s」（ID: `%s`）：%s 正在干活",
	activePeersFmt:             "[本话题并发状态] %s 正在回复中（尚未完成；本轮双方各自结束后系统不会自动续聊，如需对方审校、汇合或继续推进，请显式 handoff 给对方）。\n\n",
	activePeersSep:             "、",
	critiqueHint:               "[模式提示] 用户开启了 #critique：请直指问题、隐患与反例，不要客套。\n\n",
	handoffGoalFmt:             "[明确交接目标] %s\n\n",
	historyOmittedFmt:          "[对话历史 - 显示最近 %d 条，另有 %d 条更早消息因篇幅未展开；如需查阅完整记录可运行 \"$CLOWDER_BIN\" session read \"clowder:$CLOWDER_TOPIC_ID\"]\n%s\n[/对话历史]\n\n",
	historyNoSessionFmt:        "[对话历史 - 本话题此前 %d 条消息]\n%s\n[/对话历史]\n\n",
	historyIncrementalFmt:      "[对话历史 - 本轮补充 %d 条消息]\n%s\n[/对话历史]\n\n",
	scheduleDefaultLabel:       "定时任务",
	scheduleNamedPrefix:        "定时任务 · ",
	precheckHeading:            "[前置检查输出]",
	crossDMNote:                "\n\n[跨话题私聊回复说明] 这是来自其他话题的私聊，你的回复仅记录在两边私聊折叠区，不会打扰主对话，且不能触发本话题公屏 handoff；请简明直接回应（或用 `peer send --topic <原话题ID>` 回复）。",
	sameDMNote:                 "\n\n[私聊回复说明] 这是本话题同伴发来的私聊，直接回复仅记录在私聊折叠区，不会打扰主对话，也不会唤醒已空闲的发起方；如需将结论推回公屏或唤醒发起方/其他同伴继续主线，请显式调用 `handoff <成员ID> \"目标\"`（回复后自动在公屏唤醒对方）。",
	triggerCrossDMFmt:          "来自话题「%[2]s」(%[3]s) 的 %[1]s（跨话题私聊）",
	triggerSameDMSuffix:        "（私聊）",
	triggerSameDMHandoffSuffix: "（私聊交接）",
	systemLabel:                "系统",
	selfMilestoneLabel:         "你上一轮的阶段汇报",
	handoffSuffix:              "（交接）",
	userLabel:                  "用户",
	speakerCrossDMOutFmt:       "跨话题私聊 %s→[%s]%s",
	speakerCrossDMInFmt:        "跨话题私聊 [%s]%s→%s",
	speakerSameDMFmt:           "私聊 %s→%s",
	speakerDMOnlyFmt:           "私聊 %s",
	speakerSelfReplySuffix:     "（你之前的发言）",
	speakerSelfProactiveSuffix: "（你的后台主动提醒）",
	speakerSelfProactiveCueFmt: "（你的后台主动提醒 · 来自：%s）",
	speakerProactiveSuffix:     "（后台主动提醒）",
	speakerProactiveCueFmt:     "（后台主动提醒 · 来自：%s）",
	replySeqFmt:                "回复 #%d %s",
	replyNoSeqFmt:              "回复 %s",
	verbHandoff:                "交接",
	verbParallel:               "并行",
	targetSep:                  "、",
	workPublishedFmt:           "[发布作品：%s（slug=%s, v%d）]",
	goalLockRound1:             "初始任务基线（冲突时以人类最新公屏原话与 evolution.md 约束锁尺为准）",
	goalLockManual:             "人类锁定目标（仅人类可修改，Agent 只读遵循）",
	goalSetFmt:                 "[RSI 模式 · %s]\n%s",
	goalDraftFmt:               "[RSI 模式 · 首次起草初始任务基线]\n当前尚未设定持久目标。请结合上下文调用 `%s topic goal \"目标文本\"`（多行可用 stdin 传 `-`，建议 3–6 行精炼）：仅锚定不可变的外部终极目标、硬验收容差与安全边界，严禁写入具体成员分工、临时顶班安排或局部实验配方（动态分工随实时 <environment> 自主调整）。提交后作为初始任务基线注入，冲突时以人类最新公屏原话与 evolution.md 约束锁尺为准。" + zhPersistPriors,
	newTopicFallback:           "新话题",
	titleAutoFmt:               "[话题标题] 当前标题为「%s」（自动占位）。请在本轮调用 `%s topic title \"简短准确标题\"`（建议 4–16 字）为其命名。",
	backgroundLeftFmt:          "[猫咖] 这一轮马上结束，但还有 %d 个后台任务在跑：%s。结束后你收不到它们的结果，也不会被叫醒。需要结果：现在就在前台等它跑完，再给结论。不需要结果（例如常驻服务）：用一句话说明哪些还开着。前面说过的内容不用重复。",
}

var enTurnCopy = turnPromptCopy{
	exhaustedPeersHead:         "[Teammate Quota Notice] The following teammates are currently out of quota. Do NOT hand off (`handoff`), delegate (`topic spawn --to`), or DM (`peer send`) them; choose another available teammate or handle it yourself:\n",
	exhaustedPeerLineFmt:       "- %s (`%s`): %s\n",
	exhaustedDefaultReason:     "Quota exhausted",
	concurrentPeersHead:        "[Same-Project Concurrent Activity] Other topics are active in the same project; use peer peek / peer send before editing shared files:\n",
	untitledTopic:              "Untitled Topic",
	peerAgentFmt:               "%s (`%s`)",
	peerAgentSep:               ", ",
	peerTopicLineFmt:           "- Topic \"%s\" (ID: `%s`): %s working",
	activePeersFmt:             "[Concurrent Turn Status] %s currently replying (not finished yet; after each finishes, the system will not auto-continue—explicitly call handoff if you need review or follow-up).\n\n",
	activePeersSep:             ", ",
	critiqueHint:               "[Mode Hint] User enabled #critique: call out flaws, risks, and counterexamples directly without sugar-coating.\n\n",
	handoffGoalFmt:             "[Explicit Handoff Goal] %s\n\n",
	historyOmittedFmt:          "[Conversation History - latest %d messages shown, %d older omitted; run \"$CLOWDER_BIN\" session read \"clowder:$CLOWDER_TOPIC_ID\" for full transcript]\n%s\n[/Conversation History]\n\n",
	historyNoSessionFmt:        "[Conversation History - %d prior messages in this topic]\n%s\n[/Conversation History]\n\n",
	historyIncrementalFmt:      "[Conversation History - %d additional messages]\n%s\n[/Conversation History]\n\n",
	scheduleDefaultLabel:       "Scheduled Task",
	scheduleNamedPrefix:        "Scheduled Task · ",
	precheckHeading:            "[Pre-check Output]",
	crossDMNote:                "\n\n[Cross-topic DM Note] This is a side-channel DM from another topic. Your reply is logged only in the DM fold and cannot trigger a public handoff in this topic; respond concisely (or use `peer send --topic <originTopicId>`).",
	sameDMNote:                 "\n\n[DM Reply Note] This is a same-topic DM from a teammate. A direct reply is logged only in the DM fold without disturbing main chat or waking an idle sender. If you need to bring the result back to the public thread or wake the sender/another teammate to continue, explicitly call `handoff <agentId> \"goal\"`.",
	triggerCrossDMFmt:          "%[1]s from topic \"%[2]s\" (%[3]s) (Cross-topic DM)",
	triggerSameDMSuffix:        " (DM)",
	triggerSameDMHandoffSuffix: " (DM handoff)",
	systemLabel:                "System",
	selfMilestoneLabel:         "Your previous milestone report",
	handoffSuffix:              " (Handoff)",
	userLabel:                  "User",
	speakerCrossDMOutFmt:       "Cross-topic DM %s→[%s]%s",
	speakerCrossDMInFmt:        "Cross-topic DM [%s]%s→%s",
	speakerSameDMFmt:           "DM %s→%s",
	speakerDMOnlyFmt:           "DM %s",
	speakerSelfReplySuffix:     " (your earlier reply)",
	speakerSelfProactiveSuffix: " (your background proactive message)",
	speakerSelfProactiveCueFmt: " (your background proactive message · From: %s)",
	speakerProactiveSuffix:     " (background proactive message)",
	speakerProactiveCueFmt:     " (background proactive message · From: %s)",
	replySeqFmt:                "replying to #%d %s",
	replyNoSeqFmt:              "replying to %s",
	verbHandoff:                "handoff",
	verbParallel:               "parallel",
	targetSep:                  ", ",
	workPublishedFmt:           "[Published Work: %s (slug=%s, v%d)]",
	goalLockRound1:             "initial task baseline (latest human public corrections and evolution.md locked constraints prevail on conflict)",
	goalLockManual:             "human-locked target (human-editable only; read-only for agents)",
	goalSetFmt:                 "[RSI Mode · %s]\n%s",
	goalDraftFmt:               "[RSI Mode · Draft Initial Task Baseline]\nNo persistent goal is set yet. Call `%s topic goal \"goal text\"` (or pipe via stdin `-`) with 3–6 crisp lines: anchor only the immutable external end goal, hard acceptance tolerances, and safety boundaries—never member assignments, temporary staffing, or local experiment recipes (dynamic staffing adapts from live <environment>). Once submitted it is injected as the initial task baseline; on conflict, latest human public corrections and evolution.md locked constraints prevail." + enPersistPriors,
	newTopicFallback:           "New Topic",
	titleAutoFmt:               "[Topic Title] Current title is \"%s\" (auto placeholder). Call `%s topic title \"Short Accurate Title\"` (3–8 words) in this turn to name it.",
	backgroundLeftFmt:          "[Clowder] This turn is about to end, but %d background task(s) are still running: %s. Once it ends you will not receive their results, and nothing will wake you up. If you need a result: wait for it in the foreground now, then give your conclusion. If you do not (e.g. a long-running service): say in one sentence what is still running. Do not repeat what you already said.",
}
