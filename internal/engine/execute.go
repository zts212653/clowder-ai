package engine

import (
	"context"
	"fmt"
	"maps"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// turnRunner encapsulates the per-turn state and phased lifecycle of executeTask:
// prepare -> start stream -> attempt/retry loop -> finalize.
type turnRunner struct {
	e    *Engine
	ctx  context.Context
	slot *agentSlot
	task queuedTask

	agent           store.Agent
	primaryAgent    store.Agent
	activeRoute     store.AgentRoute
	activeRouteIdx  int
	activeAccountID string
	tp              store.Topic
	runner          runtime.Runner
	allAgents       []store.Agent
	agentNames      map[string]string
	sess            store.AgentSession
	turnLocale      i18n.Locale
	sysPrompt       string
	commonsSchema   []string
	compCtx         string
	compLive        bool
	fallbackInstr   string
	lineage         TopicLineageContext
	concurrentPeers []ConcurrentPeerHint
	exhaustedPeers  []ExhaustedPeerHint
	env             environmentSnapshot
	spec            runtime.AdapterSpec

	cwd                    string
	cwdErr                 error
	additionalDirs         []string
	channel                store.MessageChannel
	apiURL                 string
	binPath                string
	dataPath               string
	baseRunEnv             map[string]string
	runEnv                 map[string]string
	stripEnv               []string
	baseTriggerAttachments []runtime.Attachment
	retryDelays            []time.Duration
	rateLimitRetryDelays   []time.Duration

	executedAccount          string
	accountBindErr           error
	cleanups                 []func()
	activeBindingCleanup     func()
	bindingCleanupRegistered bool

	seg       *runSegment
	stopFlush chan struct{}
	flushDone chan struct{}
	flushOnce sync.Once

	promptRes                 TurnPromptResult
	seenAtStart               int64
	isFreshLoopTurn           bool
	freshLoopDeliveredUserSeq int64
	freshLoopAttachments      []runtime.Attachment
	initialRequestedSessID    string
	requestedSessID           string
	newSessID                 string
	persistedSessID           string
	sessLastEffort            string
	sessLastContextHash       string
	recordedLastEffort        string

	accUsage              store.Usage
	hasAccUsage           bool
	durationIncomplete    bool
	apiDurationIncomplete bool
	requestedModel        string
	reroutedFromModel     string
	modelRerouted         bool
	observedModel         string
	observedEffort        string
	reroutedFromEffort    string
	effectiveEffort       string
	effortSource          string
	lastPublishedUsage    store.Usage

	quotaSwitchNotice string

	turnStart          time.Time
	firstContentAt     time.Time
	toolUseCount       int
	toolIntervals      []timeInterval
	attempt            int
	hasModelProgress   bool
	hasVisibleReply    bool
	hasThinking        bool
	retriedFresh       bool
	quotaFailoverHops  int
	triedRouteIndices  []int
	transientRetries   int
	emptyReplyRetries  int
	askedBackground    bool
	stallRetries       int
	currentPrompt      string
	currentTriggerMeta *runtime.TriggerMeta
	currentAttachments []runtime.Attachment
	errText            string
	errPhase           string
	finalCls           ClassifiedError
}

func (tr *turnRunner) addCleanup(fn func()) {
	if fn != nil {
		tr.cleanups = append(tr.cleanups, fn)
	}
}

func runCleanupSlice(list *[]func()) {
	fns := *list
	*list = nil
	for _, fn := range fns {
		defer fn()
	}
}

func (tr *turnRunner) runCleanups() {
	runCleanupSlice(&tr.cleanups)
}

func (tr *turnRunner) stopFlusher() {
	if tr.stopFlush == nil {
		return
	}
	tr.flushOnce.Do(func() {
		close(tr.stopFlush)
		<-tr.flushDone
	})
}

func (e *Engine) executeTask(ctx context.Context, slot *agentSlot, task queuedTask) (status store.MessageStatus, suppressReturn bool) {
	defer func() {
		if status == "" {
			if ctx.Err() != nil {
				status = store.StatusInterrupted
			} else {
				status = store.StatusError
			}
		}
	}()

	tr, ok := newTurnRunner(e, ctx, slot, task)
	if !ok {
		return
	}
	defer tr.runCleanups()

	if store.IsGroupTopicExternalKey(tr.tp.ExternalKey) && tr.channel != store.ChannelDM {
		stopGroupWorking := e.startGroupTurnWorking(tr.task.topicID, tr.agent)
		tr.addCleanup(stopGroupWorking)
	}

	msg, ok := tr.createMessageAndPrepareEnv()
	if !ok {
		return
	}

	tr.applyBeforeRunHook()
	tr.startStreaming(msg)
	defer tr.stopStreaming()
	defer tr.stopFlusher()

	tr.runAttempts()
	return tr.finalize()
}

func newTurnRunner(e *Engine, ctx context.Context, slot *agentSlot, task queuedTask) (*turnRunner, bool) {
	agent, err := e.store.GetResolvedAgent(ctx, task.agentID)
	if err != nil {
		e.updateTopicStatus(task.topicID, store.TopicError, fmt.Sprintf("未找到成员 %q", task.agentID))
		return nil, false
	}
	tp, err := e.store.GetTopic(ctx, task.topicID)
	if err != nil {
		return nil, false
	}
	runner, err := e.runners.Get(agent.Adapter)
	if err != nil {
		for _, r := range agent.EffectiveRoutes()[1:] {
			if alt, rErr := e.runners.Get(r.Adapter); rErr == nil {
				runner, err = alt, nil
				break
			}
		}
	}
	if err != nil {
		e.updateTopicStatus(task.topicID, store.TopicError, err.Error())
		return nil, false
	}

	allAgents, _ := e.listResolvedAgents(ctx)
	agentNames := make(map[string]string, len(allAgents))
	for _, a := range allAgents {
		agentNames[a.ID] = a.DisplayName
	}

	sess, _ := e.store.GetAgentSession(ctx, task.topicID, agent.ID)
	apiURL, binPath, dataPath := e.getCLIEnv()
	turnLocale := e.resolvedLocale(ctx)

	var concurrentPeers []ConcurrentPeerHint
	if apiURL != "" {
		concurrentPeers = e.SameProjectActivePeers(ctx, tp, agentNames)
	}
	exhaustedPeers := CollectExhaustedPeerHints(agent.ID, allAgents, turnLocale)
	spec, _ := runtime.FindSpec(agent.Adapter)
	primaryRoute := agent.PrimaryRoute()

	tr := &turnRunner{
		e:                    e,
		ctx:                  ctx,
		slot:                 slot,
		task:                 task,
		errPhase:             "执行出错",
		apiURL:               apiURL,
		binPath:              binPath,
		dataPath:             dataPath,
		primaryAgent:         agent,
		activeRoute:          primaryRoute,
		activeRouteIdx:       0,
		activeAccountID:      strings.TrimSpace(primaryRoute.AccountID),
		agent:                agent,
		tp:                   tp,
		runner:               runner,
		allAgents:            allAgents,
		agentNames:           agentNames,
		sess:                 sess,
		sessLastEffort:       sess.LastEffort,
		sessLastContextHash:  sess.LastContextHash,
		turnLocale:           turnLocale,
		concurrentPeers:      concurrentPeers,
		exhaustedPeers:       exhaustedPeers,
		spec:                 spec,
		channel:              normalizeChannel(task.replyChannel),
		requestedModel:       strings.TrimSpace(agent.Model),
		retryDelays:          e.getTransientRetryDelays(),
		rateLimitRetryDelays: e.getRateLimitRetryDelays(),
	}

	// Defer setting slot.activeAdapter/activeAccountID until applyBeforeRunHook binds the
	// actual route so same-model balancing never counts this turn against route[0] prematurely.
	tr.addCleanup(func() { e.setSlotActiveRoute(tr.slot, "", "") })
	tr.sysPrompt, tr.commonsSchema, tr.compCtx, tr.compLive, tr.fallbackInstr, tr.lineage = tr.buildTurnSystemPrompt(agent, tp, allAgents, apiURL, dataPath, turnLocale)
	tr.initFreshLoopTurn(tp, agent.ID, sess.CLISessionID)
	tr.promptRes, tr.seenAtStart = tr.preparePrompt(tr.requestedSessID)

	if len(tp.Projects) > 0 {
		validCwd, cwdErr := store.ValidateProjectPath(tp.Projects[0].Path)
		if cwdErr != nil {
			tr.cwdErr = fmt.Errorf("项目工作目录无效（%s）：%w", tp.Projects[0].Path, cwdErr)
		} else {
			tr.cwd = validCwd
		}
		for _, p := range tp.Projects[1:] {
			validAdd, addErr := store.ValidateProjectPath(p.Path)
			if addErr == nil && validAdd != "" && !procutil.SamePath(validAdd, tr.cwd) {
				tr.additionalDirs = append(tr.additionalDirs, validAdd)
			}
		}
	}
	tr.slot.scratchDir, err = TopicScratchDir(dataPath, tr.cwd, task.topicID)
	if len(tp.Projects) == 0 {
		tr.cwd, tr.cwdErr = tr.slot.scratchDir, err
	}
	return tr, true
}

func (tr *turnRunner) buildTurnSystemPrompt(
	agent store.Agent,
	tp store.Topic,
	allAgents []store.Agent,
	apiURL, dataPath string,
	turnLocale i18n.Locale,
) (sysPrompt string, commonsSchema []string, compCtx string, compLive bool, fallbackInstr string, lineage TopicLineageContext) {
	e := tr.e
	ctx := tr.ctx

	isExternalPeer := store.IsExternalContextTopicKey(tp.ExternalKey)
	if apiURL != "" && dataPath != "" && !isExternalPeer {
		schemaCtx, cancelSchema := context.WithTimeout(ctx, 2*time.Second)
		commonsSchema, _ = store.CommonsSchema(schemaCtx, dataPath)
		cancelSchema()
	}

	ph := e.snapshotPromptHooks()

	if ph.fallbackInstructions != nil {
		fallbackInstr = ph.fallbackInstructions(agent.Adapter)
	}
	lineage = e.buildTopicLineage(ctx, tp)
	sysPrompt = BuildSystemPromptWithLineageAndLocale(agent, tp, allAgents, apiURL != "", lineage, turnLocale)
	// Dedicated friend and cat-group topics receive external peer input and must never receive the owner's living memories.
	if ph.companionPrompt != nil && !isExternalPeer {
		rawComp, live := ph.companionPrompt(agent.ID, tp.ID)
		compCtx = strings.TrimSpace(rawComp)
		compLive = live
	}
	if apiURL != "" && ph.devicesPrompt != nil && !isExternalPeer {
		if devCtx := strings.TrimSpace(ph.devicesPrompt(turnLocale)); devCtx != "" {
			sysPrompt += "\n\n" + devCtx
		}
	}
	isPeerSynced := store.IsGroupTopicExternalKey(tp.ExternalKey) || store.IsFriendTopicExternalKey(tp.ExternalKey)
	if apiURL != "" && ph.friendsPrompt != nil && !isPeerSynced {
		if frCtx := strings.TrimSpace(ph.friendsPrompt(turnLocale)); frCtx != "" {
			sysPrompt += "\n\n" + frCtx
		}
	}
	if ph.groupPrompt != nil && store.IsGroupTopicExternalKey(tp.ExternalKey) {
		if grpCtx := strings.TrimSpace(ph.groupPrompt(tp.ID, turnLocale)); grpCtx != "" {
			sysPrompt += "\n\n" + grpCtx
		}
	}
	if ph.friendDirectPrompt != nil && store.IsFriendTopicExternalKey(tp.ExternalKey) {
		if fdCtx := strings.TrimSpace(ph.friendDirectPrompt(tp.ID, turnLocale)); fdCtx != "" {
			sysPrompt += "\n\n" + fdCtx
		}
	}
	return sysPrompt, commonsSchema, compCtx, compLive, fallbackInstr, lineage
}

func (tr *turnRunner) preparePrompt(cliSessID string) (TurnPromptResult, int64) {
	e := tr.e
	ctx := tr.ctx
	task := tr.task
	allMsgs, _ := e.store.ListMessages(ctx, task.topicID, 0)
	if pending := e.pendingQueuedSourceIDsForAgent(ctx, task.topicID, tr.agent.ID, task.trigger.ID); len(pending) > 0 {
		allMsgs = slices.DeleteFunc(allMsgs, func(m store.Message) bool { return pending[m.ID] })
	}
	// Defer parallel verdicts before computing both the prompt and its read watermark.
	if g := task.parallel; g != nil && tr.channel != store.ChannelDM {
		triggerID := firstNonEmpty(g.triggerID, task.trigger.ID)
		allMsgs = slices.DeleteFunc(allMsgs, func(m store.Message) bool {
			return triggerID != "" && m.TriggerMessageID == triggerID && m.Status != store.StatusStreaming &&
				m.Channel != store.ChannelDM && m.SenderType == store.SenderAgent &&
				m.AgentID != "" && m.AgentID != tr.agent.ID && slices.Contains(g.targets, m.AgentID)
		})
	}
	if store.IsFriendTopicExternalKey(tr.tp.ExternalKey) || store.IsFriendThreadTopicExternalKey(tr.tp.ExternalKey) {
		if trigFriendID, trigThreadID := extractFriendTriggerContext(task.trigger); trigThreadID != "" {
			filteredMsgs := make([]store.Message, 0, len(allMsgs))
			for _, m := range allMsgs {
				if m.Seq > task.trigger.Seq {
					if mFriendID, mThreadID := extractFriendTriggerContext(m); mThreadID != "" && (mThreadID != trigThreadID || mFriendID != trigFriendID) {
						continue
					}
				}
				filteredMsgs = append(filteredMsgs, m)
			}
			allMsgs = filteredMsgs
		}
	}
	var seenIDs map[string]bool
	if cliSessID != "" {
		seenIDs, _ = e.store.ListSeenMessageIDs(ctx, task.topicID, tr.agent.ID)
	}
	seenAtStart := task.trigger.Seq
	for _, m := range allMsgs {
		if m.Status != store.StatusStreaming && m.Seq > seenAtStart {
			seenAtStart = m.Seq
		}
	}
	isDMTurn := tr.channel == store.ChannelDM
	latestTP := tr.tp
	if fresh, gErr := e.store.GetTopic(ctx, task.topicID); gErr == nil {
		latestTP = fresh
	}
	var res TurnPromptResult
	if tr.isFreshLoopTurn {
		res = tr.prepareFreshLoopPrompt(latestTP, allMsgs, isDMTurn)
	} else {
		res = buildTurnPromptForChannel(
			tr.agent,
			tr.agentNames,
			allMsgs,
			seenIDs,
			cliSessID != "",
			task.trigger,
			tr.channel,
			task.critique,
			task.handoffGoal,
			maxHistoryRunes, maxPerMsgRunes, tr.turnLocale, e.formatExternalEventPromptForLocale,
		)
		if refHints := e.resolveReferencedTopicHints(ctx, task.topicID, task.trigger.Content); len(refHints) > 0 {
			if refBlock := formatReferencedTopicsBlockForLocale(refHints, tr.turnLocale); refBlock != "" {
				res.Prompt += "\n\n" + refBlock
			}
		}
		if hint := formatTopicTitleHintForTurn(latestTP, isDMTurn, tr.turnLocale); hint != "" {
			res.Prompt += "\n\n" + hint
		}
		review := latestTP.EndlessMode && !isDMTurn && latestTP.LeadAgentID != "" && tr.agent.ID == latestTP.LeadAgentID
		hasGoal := strings.TrimSpace(latestTP.EndlessGoal) != ""
		var endlessHints []string
		if task.endlessRound > 0 {
			endlessHints = append(endlessHints, formatEndlessRoundHint(task.endlessRound, task.endlessFreshSession, hasGoal, tr.turnLocale))
		}
		if review {
			endlessHints = append(endlessHints, formatEndlessReviewCheck(hasGoal, tr.turnLocale))
		}
		if len(endlessHints) > 0 {
			res.Prompt += "\n\n" + strings.Join(endlessHints, "\n")
		}
	}
	if langHint := formatTurnLanguageDirective(tr.turnLocale, isDMTurn); langHint != "" {
		if strings.TrimSpace(res.Prompt) != "" {
			res.Prompt += "\n\n" + langHint
		} else {
			res.Prompt = langHint
		}
	}
	if idAnchor := formatTurnIdentityAnchorForTurn(tr.agent, latestTP, isDMTurn, tr.turnLocale); idAnchor != "" {
		if strings.TrimSpace(res.Prompt) != "" {
			res.Prompt += "\n\n" + idAnchor
		} else {
			res.Prompt = idAnchor
		}
	}
	tr.env = BuildEnvironmentSnapshot(environmentInput{
		self:                 tr.agent,
		topic:                latestTP,
		allAgents:            tr.allAgents,
		lineage:              tr.lineage,
		commonsSchema:        tr.commonsSchema,
		companionMemory:      tr.compCtx,
		liveCompanionMemory:  tr.compLive,
		fallbackInstructions: tr.fallbackInstr,
		exhaustedPeers:       tr.exhaustedPeers,
		concurrentPeers:      tr.concurrentPeers,
		loc:                  tr.turnLocale,
	})
	if cliSessID == "" {
		tr.sessLastContextHash = ""
		res.Prompt = tr.env.forInitialTurn(tr.turnLocale) + res.Prompt
	} else {
		res.Prompt = tr.env.forResumeTurn(tr.sessLastContextHash, tr.turnLocale, tr.spec.SystemPromptMode) + res.Prompt
		tr.env.hash = tr.env.commitHash(tr.sessLastContextHash)
	}
	isCrossTopicDM := isDMTurn && task.replyToTopicID != "" && task.replyToTopicID != task.topicID
	if !isCrossTopicDM && !tr.isFreshLoopTurn {
		if !latestTP.EndlessMode && cliSessID == "" {
			res.Prompt = formatParentGoalPrefix(tr.lineage.Relations, tr.turnLocale) + res.Prompt
		}
		if goalPrefix := formatEndlessGoalPrefixForTurn(latestTP, tr.agent, isDMTurn, tr.turnLocale); goalPrefix != "" && (cliSessID == "" || strings.TrimSpace(latestTP.EndlessGoal) == "" || isDMTurn || tr.env.endlessGoalChanged(tr.sessLastContextHash)) {
			if strings.TrimSpace(res.Prompt) != "" {
				res.Prompt = goalPrefix + "\n\n" + res.Prompt
			} else {
				res.Prompt = goalPrefix
			}
		}
	}
	return res, seenAtStart
}

func (tr *turnRunner) createMessageAndPrepareEnv() (store.Message, bool) {
	e := tr.e
	task := tr.task

	createRec := store.Message{
		TopicID:          task.topicID,
		Channel:          tr.channel,
		SenderType:       store.SenderAgent,
		SenderName:       tr.agent.DisplayName,
		AgentID:          tr.agent.ID,
		RecipientAgentID: task.replyToAgentID,
		RoutingNote:      task.routingNote,
		Status:           store.StatusStreaming,
		TriggerMessageID: task.trigger.ID,
		HopDepth:         task.hopDepth,
	}
	if tr.channel == store.ChannelDM && task.replyToTopicID != "" && task.replyToTopicID != task.topicID {
		createRec.PeerTopicID = task.replyToTopicID
		createRec.PeerTopicTitle = task.replyToTopicTitle
		createRec.PeerDirection = store.PeerDirOut
	}
	if task.groupAutoWake && tr.channel != store.ChannelDM {
		if store.IsGroupTopicExternalKey(tr.tp.ExternalKey) {
			createRec.EventMeta = &store.EventMeta{
				SourceID:  "group:" + store.GroupIDFromExternalKey(tr.tp.ExternalKey),
				EventType: GroupEventType,
				TopicKey:  "auth=auto",
			}
		} else if store.IsFriendTopicExternalKey(tr.tp.ExternalKey) {
			createRec.EventMeta = &store.EventMeta{
				SourceID:  "friend:" + store.FriendDeviceIDFromExternalKey(tr.tp.ExternalKey),
				EventType: FriendDirectEventType,
				TopicKey:  "auth=auto",
			}
		}
	}
	msg, err := e.store.CreateMessage(context.Background(), createRec)
	if err != nil {
		return store.Message{}, false
	}

	initStartedAt, _ := e.updateSlotActivity(tr.slot, time.Time{}, "")
	workingData := map[string]any{"agentId": tr.agent.ID, "status": "working", "messageId": msg.ID}
	if !initStartedAt.IsZero() {
		workingData["startedAt"] = initStartedAt.Format(time.RFC3339Nano)
	}
	tr.publishAgentStatus(workingData)
	e.broker.Publish(task.topicID, SSEEvent{Type: "message_created", Data: msg})

	tr.runEnv = buildCLISubprocessEnvWith(tr.apiURL, tr.binPath, tr.dataPath, task.topicID, tr.agent.ID, msg.ID, tr.turnLocale)
	dataPath := tr.dataPath
	if dir := tr.slot.scratchDir; dir != "" {
		if tr.runEnv == nil {
			tr.runEnv = map[string]string{}
		}
		tr.runEnv["CLOWDER_SCRATCH_DIR"] = dir
		if !procutil.SamePath(dir, tr.cwd) {
			tr.additionalDirs = append(tr.additionalDirs, dir)
		}
	}
	if friendDeviceID, friendThreadID := extractFriendTriggerContext(task.trigger); friendDeviceID != "" && friendThreadID != "" {
		if tr.runEnv == nil {
			tr.runEnv = map[string]string{}
		}
		tr.runEnv[FriendDeviceIDEnv] = friendDeviceID
		tr.runEnv[FriendThreadIDEnv] = friendThreadID
	}
	if ownedDeviceID, ownedThreadID := extractDeviceTriggerContext(task.trigger); ownedDeviceID != "" && ownedThreadID != "" {
		if tr.runEnv == nil {
			tr.runEnv = map[string]string{}
		}
		tr.runEnv[DeviceIDEnv] = ownedDeviceID
		tr.runEnv[DeviceThreadIDEnv] = ownedThreadID
	}
	if visualDir, vErr := TopicVisualDir(dataPath, task.topicID); vErr == nil && visualDir != "" {
		if mkErr := os.MkdirAll(visualDir, 0700); mkErr == nil {
			if tr.runEnv == nil {
				tr.runEnv = map[string]string{}
			}
			tr.runEnv["CLOWDER_VISUAL_DIR"] = visualDir
		}
	}
	if attDir, aErr := TopicAttachmentsDir(dataPath, task.topicID); aErr == nil && attDir != "" {
		if info, statErr := os.Stat(attDir); statErr == nil && info.IsDir() {
			if attDir != tr.cwd {
				tr.additionalDirs = append(tr.additionalDirs, attDir)
			}
		}
	}
	if tr.runEnv != nil {
		tr.baseRunEnv = maps.Clone(tr.runEnv)
	}

	if tr.isFreshLoopTurn {
		tr.baseTriggerAttachments = append([]runtime.Attachment(nil), tr.freshLoopAttachments...)
	} else {
		tr.baseTriggerAttachments = toRuntimeAttachments(task.trigger.Attachments)
	}
	if task.trigger.SenderType == store.SenderUser && task.trigger.Content != "" {
		refDirs, refImgs := extractReferencedLocalPaths(task.trigger.Content, tr.cwd, tr.additionalDirs, tr.baseTriggerAttachments)
		if len(refDirs) > 0 {
			tr.additionalDirs = append(tr.additionalDirs, refDirs...)
		}
		if len(refImgs) > 0 {
			tr.baseTriggerAttachments = append(tr.baseTriggerAttachments, refImgs...)
		}
	}
	return msg, true
}

const streamPersistInterval = 2500 * time.Millisecond

func (tr *turnRunner) startStreaming(msg store.Message) {
	e := tr.e
	sb := e.registerStream(tr.task.topicID, msg.ID)
	tr.seg = newRunSegment(e, tr.slot, tr.task, msg, tr.channel, sb)
	e.bindSlotSegment(tr.slot, msg.ID, tr.seg)

	tr.stopFlush = make(chan struct{})
	tr.flushDone = make(chan struct{})
	go func() {
		defer close(tr.flushDone)
		ticker := time.NewTicker(streamPersistInterval)
		defer ticker.Stop()
		for {
			select {
			case <-tr.stopFlush:
				return
			case <-ticker.C:
				tr.seg.flush()
			case <-tr.seg.flushSignal():
				tr.seg.flush()
			}
		}
	}()
}

func (tr *turnRunner) stopStreaming() {
	if tr.seg == nil {
		return
	}
	tr.e.unregisterStream(tr.seg.currentMsgID())
	tr.e.clearSlotSegment(tr.slot, tr.seg)
}

func (tr *turnRunner) resetPrompt() {
	tr.currentPrompt = tr.promptRes.Prompt
	tr.currentAttachments = append([]runtime.Attachment(nil), tr.baseTriggerAttachments...)
	tr.currentTriggerMeta = nil
	if tr.task.endlessTimerID == 0 && !tr.task.skipTriggerMeta {
		tr.currentTriggerMeta = buildTriggerMeta(tr.task.topicID, tr.agent.ID, tr.agentNames, tr.allAgents, tr.task.trigger, tr.turnLocale)
	}
}

func (tr *turnRunner) resumeWith(prompt string) {
	tr.requestedSessID = tr.newSessID
	tr.currentPrompt = prompt
	tr.currentTriggerMeta = nil
	tr.currentAttachments = nil
}

func (tr *turnRunner) runAttempts() {
	tr.initialRequestedSessID = tr.requestedSessID
	tr.newSessID = tr.requestedSessID
	tr.turnStart = time.Now()
	tr.resetPrompt()

	applog.Info("engine", "turn.start",
		"topic", applog.ShortID(tr.task.topicID),
		"agent", tr.agent.ID,
		"adapter", tr.agent.Adapter,
		"model", tr.agent.Model,
		"trigger", tr.task.trigger.SenderType,
		"channel", tr.channel,
		"resume", tr.requestedSessID != "",
		"account", tr.executedAccount,
	)

	if tr.cwdErr == nil && tr.accountBindErr == nil {
		if !tr.waitAccountLaunchStagger() {
			return
		}
	}

	for {
		if tr.cwdErr != nil {
			tr.errText = tr.cwdErr.Error()
			tr.errPhase = "工作目录校验失败"
			break
		}
		if tr.accountBindErr != nil {
			tr.errText = tr.accountBindErr.Error()
			tr.errPhase = "账号准备失败"
			break
		}
		tr.errText = ""
		tr.observedEffort = ""
		tr.reroutedFromEffort = ""
		tr.seg.resetActiveThinking()
		runReqSessID := tr.requestedSessID
		var runEffort string
		runEffort, tr.recordedLastEffort, tr.effectiveEffort, tr.effortSource = tr.e.resolveTurnEffort(
			tr.ctx, tr.tp, tr.agent, runReqSessID, tr.sessLastEffort, tr.task.effortOverride,
		)
		tr.publishLiveUsage(nil)

		runStripEnv := tr.stripEnv
		if tr.runEnv[FriendThreadIDEnv] == "" {
			runStripEnv = append(append([]string(nil), runStripEnv...), FriendThreadIDEnv, FriendDeviceIDEnv)
		}
		if tr.runEnv[DeviceThreadIDEnv] == "" {
			runStripEnv = append(append([]string(nil), runStripEnv...), DeviceThreadIDEnv, DeviceIDEnv)
		}
		attemptCtx, attemptCancel := context.WithCancel(tr.ctx)
		handle, runErr := tr.runner.Run(attemptCtx, runtime.RunRequest{
			AgentID:          tr.agent.ID,
			Model:            tr.agent.Model,
			ReasoningEffort:  runEffort,
			CodexServiceTier: tr.agent.CodexServiceTier,
			Cwd:              tr.cwd,
			IsScratch:        len(tr.tp.Projects) == 0,
			AdditionalDirs:   tr.additionalDirs,
			SessionID:        runReqSessID,
			SystemPrompt:     tr.sysPrompt,
			Prompt:           tr.currentPrompt,
			Trigger:          tr.currentTriggerMeta,
			Attachments:      tr.currentAttachments,
			Env:              tr.runEnv,
			StripEnv:         runStripEnv,
			BackgroundPrompt: tr.backgroundLeftPrompt,
		})
		if runErr != nil {
			attemptCancel()
			if tr.handleStartError(runReqSessID, runErr) {
				tr.attempt++
				continue
			}
			break
		}

		tr.e.bindSlotHandle(tr.slot, handle)
		attemptUsage, stall := tr.consumeAttemptEvents(handle, tr.attempt, attemptCancel)
		attemptCancel()
		tr.e.clearSlotHandle(tr.slot, handle)
		tr.mergeUsage(attemptUsage)

		if tr.ctx.Err() != nil {
			break
		}
		if stall != nil {
			if tr.handleTurnStall(runReqSessID, *stall) {
				tr.attempt++
				continue
			}
			break
		}
		if tr.errText == "" {
			if tr.handleEmptyReplyGuard() {
				tr.attempt++
				continue
			}
			break
		}

		cls := ClassifyRuntimeError(nil, tr.errText)
		if tr.tryQuotaFailover(cls) ||
			tr.trySessionRebuild(runReqSessID, cls, "stream", tr.errText) ||
			tr.tryTransientErrorRetry(runReqSessID, cls) ||
			tr.tryBrokenSessionRebuild(runReqSessID, cls, tr.errText) {
			tr.attempt++
			continue
		}

		tr.errPhase = "执行出错"
		tr.finalCls = cls
		break
	}
}
