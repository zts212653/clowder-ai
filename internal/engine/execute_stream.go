package engine

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type activeToolSpan struct {
	startedAt  time.Time
	modelMoved bool
}

const cliLongRetryAbortDelayMS = 2 * 60 * 1000 // abort CLI retry loops that sleep >= 2 minutes on quota/rate-limit

type attemptStreamState struct {
	attempt                 int
	attemptUsage            *store.Usage
	toolSpans               map[string]*activeToolSpan
	toolUses                map[string]toolUseRecord
	progressEmitter         *toolProgressEmitter
	lastEmptyProgressEmit   map[string]time.Time
	activeCLIRetryID        string
	activeCLIRetryStart     time.Time
	cliRetrySeq             int
	lastRetryErr            string
	stalledErr              string
	activeCompactionID      string
	activeCompactionStart   time.Time
	activeCompactionTrigger string
	activeCompactionTokens  int
	compactionSeq           int
}

func shouldAbortCLIRetry(ev runtime.Event) (string, bool) {
	if strings.EqualFold(strings.TrimSpace(ev.RetryPhase), "end") {
		return "", false
	}
	errMsg := strings.TrimSpace(ev.Err)
	if errMsg == "" {
		errMsg = strings.TrimSpace(ev.Text)
	}
	if errMsg == "" {
		return "", false
	}
	cls := ClassifyRuntimeError(nil, errMsg)
	if cls.Kind == ErrorKindQuotaExhausted && isHardQuotaUnmistakable(errMsg) {
		return errMsg, true
	}
	if ev.RetryDelayMS >= cliLongRetryAbortDelayMS && (cls.Kind == ErrorKindQuotaExhausted || cls.Kind == ErrorKindRateLimit) {
		return errMsg, true
	}
	return "", false
}

func (st *attemptStreamState) markOpenToolsModelMoved() {
	for _, span := range st.toolSpans {
		span.modelMoved = true
	}
}

func (tr *turnRunner) dispatchAttemptEvent(st *attemptStreamState, ev runtime.Event) bool {
	switch ev.Kind {
	case runtime.EventSessionInit:
		tr.handleSessionInit(st, ev)
		return true
	case runtime.EventModelUpdate:
		tr.handleModelUpdate(st, ev)
		return true
	case runtime.EventTextDelta:
		tr.handleTextDelta(st, ev)
		return ev.Text != ""
	case runtime.EventThinkingDelta:
		tr.handleThinkingDelta(st, ev)
		return ev.Text != ""
	case runtime.EventToolUse:
		tr.handleToolUse(st, ev)
		return true
	case runtime.EventToolProgress:
		return tr.handleToolProgress(st, ev)
	case runtime.EventToolResult:
		tr.handleToolResult(st, ev)
		return true
	case runtime.EventRetry:
		tr.handleRetryEvent(st, ev)
		return true
	case runtime.EventCompaction:
		tr.handleCompactionEvent(st, ev)
		return true
	case runtime.EventUsage:
		return tr.handleUsageEvent(st, ev)
	case runtime.EventError:
		tr.errText = ev.Err
		return true
	default:
		return false
	}
}

func (tr *turnRunner) consumeAttemptEvents(handle runtime.RunHandle, attempt int, attemptCancel context.CancelFunc) (*store.Usage, *turnStallInfo) {
	st := &attemptStreamState{
		attempt:   attempt,
		toolSpans: map[string]*activeToolSpan{},
		toolUses:  map[string]toolUseRecord{},
		progressEmitter: newToolProgressEmitter(toolProgressSSEThrottle, func(payload map[string]any) {
			tr.e.broker.Publish(tr.task.topicID, SSEEvent{
				Type: "tool_progress",
				Data: payload,
			})
		}),
		lastEmptyProgressEmit: map[string]time.Time{},
	}

	wd := newTurnStallWatchdog(tr.e.getTurnStallConfig())
	var tickCh <-chan time.Time
	if wd.cfg.checkInterval > 0 && (wd.cfg.modelTimeout > 0 || wd.cfg.toolTimeout > 0 || wd.cfg.wakeGrace > 0 || wd.cfg.activeSubtopicCheckInterval > 0) {
		ticker := time.NewTicker(wd.cfg.checkInterval)
		defer ticker.Stop()
		tickCh = ticker.C
	}

	evCh := handle.Events()
	var stall *turnStallInfo
loop:
	for {
		select {
		case ev, ok := <-evCh:
			if !ok {
				break loop
			}
			if ev.Kind == runtime.EventRetry {
				if msg := strings.TrimSpace(ev.Err); msg != "" {
					st.lastRetryErr = msg
				}
				if abortErr, shouldAbort := shouldAbortCLIRetry(ev); shouldAbort {
					tr.errText = abortErr
					tr.clearActiveHandle(handle)
					if attemptCancel != nil {
						attemptCancel()
					}
					tr.drainStalledEvents(evCh, st)
					break loop
				}
			}
			wd.onEvent(tr.dispatchAttemptEvent(st, ev))
		case <-tickCh:
			if detected := tr.checkStallTick(wd, st, attempt); detected != nil {
				stall = detected
				tr.clearActiveHandle(handle)
				if attemptCancel != nil {
					attemptCancel()
				}
				tr.drainStalledEvents(evCh, st)
				stall.underlyingErr = firstNonEmpty(st.stalledErr, st.lastRetryErr)
				break loop
			}
			tr.checkActiveSubtopicTick(wd)
		}
	}

	st.progressEmitter.Stop()
	if st.activeCLIRetryID != "" {
		if stall != nil {
			tr.closeActiveCLIRetry(st, time.Now(), false, formatTurnStallError(*stall))
		} else if tr.errText != "" {
			tr.closeActiveCLIRetry(st, time.Now(), false, tr.errText)
		} else {
			tr.closeActiveCLIRetry(st, time.Now(), true, "重试结束")
		}
	}
	if st.activeCompactionID != "" {
		if stall != nil {
			tr.closeActiveCompaction(st, time.Now(), 0, false, "", formatTurnStallError(*stall))
		} else if tr.errText != "" {
			tr.closeActiveCompaction(st, time.Now(), 0, false, "", tr.errText)
		} else {
			tr.closeActiveCompaction(st, time.Now(), 0, true, "", "压缩完成")
		}
	}
	tr.seg.closeThinking(time.Now().UTC())
	return st.attemptUsage, stall
}

func (tr *turnRunner) handleSessionInit(st *attemptStreamState, ev runtime.Event) {
	if tr.agent.CodexServiceTier == "priority" && ev.ServiceTier != nil && *ev.ServiceTier != "priority" {
		if _, seen := tr.e.fastNotices.LoadOrStore([2]string{tr.agent.ID, ev.SessionID}, true); !seen {
			tr.e.publishSystemNotice(tr.task.topicID, fmt.Sprintf("@%s 本轮未启用 Fast，任务继续运行", tr.agent.Name))
		}
	}
	now := time.Now().UTC()
	if ev.SessionID != "" {
		if ev.SessionID == tr.newSessID {
			tr.seg.markSegSep() // re-announced: Claude starts another answer within the same turn
		}
		tr.newSessID = ev.SessionID
		if ev.SessionID != tr.persistedSessID {
			activeRoute := tr.activeRoute
			if err := tr.e.store.UpsertAgentSession(context.Background(), store.AgentSession{
				TopicID:      tr.task.topicID,
				AgentID:      tr.agent.ID,
				CLISessionID: ev.SessionID,
				LastSeenSeq:  tr.sess.LastSeenSeq,
				LastEffort:   tr.sessLastEffort,
				Route:        &activeRoute,
			}); err == nil {
				tr.persistedSessID = ev.SessionID
			}
		}
	}
	if m := strings.TrimSpace(ev.Model); m != "" {
		if tr.requestedModel == "" {
			tr.requestedModel = m
		}
		if !tr.modelRerouted {
			tr.observedModel = m
		}
	}
	if eff := strings.TrimSpace(ev.ReasoningEffort); eff != "" && (tr.effectiveEffort == "" || tr.effortSource == "default") {
		tr.observedEffort = eff
	}
	tr.publishLiveUsage(st.attemptUsage)
	tr.e.mu.Lock()
	tr.slot.lastEventAt = now
	startedAt := tr.slot.startedAt
	tr.e.mu.Unlock()
	statusData := map[string]any{
		"agentId":     tr.agent.ID,
		"status":      "working",
		"messageId":   tr.seg.currentMsgID(),
		"lastEventAt": now.Format(time.RFC3339Nano),
	}
	if !startedAt.IsZero() {
		statusData["startedAt"] = startedAt.Format(time.RFC3339Nano)
	}
	tr.publishAgentStatus(statusData)
}

// publishAgentStatus keeps quiet DM turns invisible to the public active-agent UI.
func (tr *turnRunner) publishAgentStatus(data map[string]any) {
	if tr.channel != store.ChannelDM {
		tr.e.broker.Publish(tr.task.topicID, SSEEvent{Type: "agent_status", Data: data})
	}
}

func (tr *turnRunner) handleModelUpdate(st *attemptStreamState, ev runtime.Event) {
	now := time.Now().UTC()
	if fm := strings.TrimSpace(ev.FromModel); fm != "" {
		tr.reroutedFromModel = fm
		tr.modelRerouted = true
	}
	if m := strings.TrimSpace(ev.Model); m != "" {
		tr.observedModel = m
	}
	if fe := strings.TrimSpace(ev.FromEffort); fe != "" && tr.reroutedFromEffort == "" {
		tr.reroutedFromEffort = fe
	}
	if eff := strings.TrimSpace(ev.ReasoningEffort); eff != "" {
		tr.observedEffort = eff
		if tr.reroutedFromEffort == "" && tr.effectiveEffort != "" && tr.effortSource != "" && tr.effortSource != "default" && !strings.EqualFold(tr.effectiveEffort, eff) {
			tr.reroutedFromEffort = tr.effectiveEffort
		}
	}
	tr.e.mu.Lock()
	tr.slot.lastEventAt = now
	tr.e.mu.Unlock()
	tr.publishLiveUsage(st.attemptUsage)
}

func (tr *turnRunner) handleTextDelta(st *attemptStreamState, ev runtime.Event) {
	now := time.Now()
	nowUTC := now.UTC()
	tr.closeActiveCLIRetry(st, now, true, "已恢复响应")
	tr.closeActiveCompaction(st, now, 0, true, "", "压缩完成")
	if ev.Text != "" {
		st.markOpenToolsModelMoved()
		if tr.firstContentAt.IsZero() {
			tr.firstContentAt = now
		}
		if strings.TrimSpace(ev.Text) != "" {
			tr.hasModelProgress = true
			tr.hasVisibleReply = true
		}
	}
	evMsgID, sepRev, rev, tail := tr.seg.appendTextDelta(ev.Text, maxLiveTailRunes)
	if sepRev > 0 {
		tr.e.broker.Publish(tr.task.topicID, SSEEvent{
			Type: "delta",
			Data: map[string]any{"messageId": evMsgID, "agentId": tr.agent.ID, "kind": "text", "text": "\n\n", "rev": sepRev, "timestamp": nowUTC.Format(time.RFC3339Nano)},
		})
	}
	tr.e.mu.Lock()
	tr.slot.lastEventAt = nowUTC
	tr.slot.lastActivity = "正在输出回复"
	tr.slot.liveTail = tail
	tr.e.mu.Unlock()
	tr.e.broker.Publish(tr.task.topicID, SSEEvent{
		Type: "delta",
		Data: map[string]any{"messageId": evMsgID, "agentId": tr.agent.ID, "kind": "text", "text": ev.Text, "rev": rev, "timestamp": nowUTC.Format(time.RFC3339Nano)},
	})
}

func (tr *turnRunner) handleThinkingDelta(st *attemptStreamState, ev runtime.Event) {
	now := time.Now()
	nowUTC := now.UTC()
	tr.closeActiveCLIRetry(st, now, true, "已恢复响应")
	tr.closeActiveCompaction(st, now, 0, true, "", "压缩完成")
	if ev.Text != "" {
		st.markOpenToolsModelMoved()
		if tr.firstContentAt.IsZero() {
			tr.firstContentAt = now
		}
		tr.hasModelProgress = true
		if strings.TrimSpace(ev.Text) != "" {
			tr.hasThinking = true
		}
	}
	evMsgID, thinkStepID, rev := tr.seg.appendThinking(ev.Text, nowUTC)
	tr.e.mu.Lock()
	tr.slot.lastEventAt = nowUTC
	if tr.slot.lastActivity == "" || tr.slot.lastActivity == "启动中" {
		tr.slot.lastActivity = "正在思考"
	}
	tr.e.mu.Unlock()
	deltaData := map[string]any{
		"messageId": evMsgID,
		"agentId":   tr.agent.ID,
		"kind":      "thinking",
		"text":      ev.Text,
		"rev":       rev,
		"timestamp": nowUTC.Format(time.RFC3339Nano),
	}
	if thinkStepID != "" {
		deltaData["stepId"] = thinkStepID
	}
	tr.e.broker.Publish(tr.task.topicID, SSEEvent{
		Type: "delta",
		Data: deltaData,
	})
}

func (tr *turnRunner) handleToolUse(st *attemptStreamState, ev runtime.Event) {
	now := time.Now()
	nowUTC := now.UTC()
	tr.closeActiveCLIRetry(st, now, true, "已恢复响应")
	tr.closeActiveCompaction(st, now, 0, true, "", "压缩完成")
	if tr.firstContentAt.IsZero() {
		tr.firstContentAt = now
	}
	tr.hasModelProgress = true
	tr.toolUseCount++
	toolID := ev.ToolUseID
	if st.attempt > 0 && toolID != "" {
		toolID = fmt.Sprintf("r%d-%s", st.attempt, toolID)
	}
	if toolID != "" {
		if _, exists := st.toolSpans[toolID]; !exists {
			st.toolSpans[toolID] = &activeToolSpan{startedAt: now}
		}
		st.toolUses[toolID] = toolUseRecord{name: ev.ToolName, input: ev.ToolInput}
	}
	te := store.ToolEvent{
		ID:        toolID,
		Type:      "tool_use",
		ToolName:  ev.ToolName,
		Input:     ev.ToolInput,
		Status:    "pending",
		Timestamp: nowUTC,
	}
	evMsgID, rev, stampedTE := tr.seg.appendToolUse(te)
	actSummary := summarizeToolActivity(ev.ToolName, ev.ToolInput)
	toolPaths := extractPathsFromToolInput(ev.ToolName, ev.ToolInput, tr.cwd)
	tr.e.mu.Lock()
	tr.slot.lastEventAt = nowUTC
	tr.slot.lastActivity = "调用 " + actSummary
	tr.slot.recentTools = append(tr.slot.recentTools, actSummary)
	if len(tr.slot.recentTools) > maxRecentToolsPerSlot {
		tr.slot.recentTools = append([]string(nil), tr.slot.recentTools[len(tr.slot.recentTools)-maxRecentToolsPerSlot:]...)
	}
	if len(toolPaths) > 0 {
		tr.slot.recentPaths = appendRecentPaths(tr.slot.recentPaths, toolPaths, maxRecentPathsPerSlot)
	}
	tr.e.mu.Unlock()
	tr.e.broker.Publish(tr.task.topicID, SSEEvent{
		Type: "tool_event",
		Data: map[string]any{"messageId": evMsgID, "agentId": tr.agent.ID, "event": stampedTE, "rev": rev},
	})
}

func (tr *turnRunner) handleToolProgress(st *attemptStreamState, ev runtime.Event) bool {
	now := time.Now().UTC()
	toolID := ev.ToolUseID
	if st.attempt > 0 && toolID != "" {
		toolID = fmt.Sprintf("r%d-%s", st.attempt, toolID)
	}
	evMsgID, rev, nextInput, preview, updated := tr.seg.updateToolProgress(toolID, ev.ToolInput, ev.ToolOutput, ev.ToolOutputReplace)
	if updated {
		if toolID != "" && nextInput != "" {
			rec := st.toolUses[toolID]
			if rec.name == "" {
				rec.name = ev.ToolName
			}
			rec.input = nextInput
			st.toolUses[toolID] = rec
		}
		tr.e.mu.Lock()
		tr.slot.lastEventAt = now
		if isSubagentToolName(ev.ToolName) {
			if lastLine := lastNonEmptyLine(ev.ToolOutput); lastLine != "" {
				tr.slot.lastActivity = "子代理 · " + truncateRunes(lastLine, 56)
			}
		} else if ev.ToolInput != "" && nextInput != "" {
			tr.slot.lastActivity = "调用 " + summarizeToolActivity(ev.ToolName, nextInput)
		}
		tr.e.mu.Unlock()
		payload := map[string]any{
			"messageId": evMsgID,
			"agentId":   tr.agent.ID,
			"toolUseId": toolID,
			"output":    preview,
			"rev":       rev,
			"timestamp": now.Format(time.RFC3339Nano),
		}
		if nextInput != "" {
			payload["input"] = nextInput
		}
		st.progressEmitter.Emit(toolID, payload, now)
		return true
	} else if last, ok := st.lastEmptyProgressEmit[toolID]; !ok || now.Sub(last) >= toolProgressEmptySSEThrottle {
		st.lastEmptyProgressEmit[toolID] = now
		// Empty/unmodified progress must not advance lastEventAt; broadcast the
		// existing real timestamp so the UI's silent timer is not falsely refreshed.
		tr.e.mu.Lock()
		startedAt := tr.slot.startedAt
		lastEventAt := tr.slot.lastEventAt
		tr.e.mu.Unlock()
		statusData := map[string]any{
			"agentId":   tr.agent.ID,
			"status":    "working",
			"messageId": tr.seg.currentMsgID(),
		}
		if !startedAt.IsZero() {
			statusData["startedAt"] = startedAt.Format(time.RFC3339Nano)
		}
		if !lastEventAt.IsZero() {
			statusData["lastEventAt"] = lastEventAt.Format(time.RFC3339Nano)
		}
		tr.publishAgentStatus(statusData)
	}
	return false
}

func (tr *turnRunner) handleToolResult(st *attemptStreamState, ev runtime.Event) {
	now := time.Now()
	nowUTC := now.UTC()
	toolID := ev.ToolUseID
	if st.attempt > 0 && toolID != "" {
		toolID = fmt.Sprintf("r%d-%s", st.attempt, toolID)
	}
	st.progressEmitter.Clear(toolID)
	delete(st.lastEmptyProgressEmit, toolID)
	var durMS int64
	var useRec toolUseRecord
	if toolID != "" {
		if span, ok := st.toolSpans[toolID]; ok {
			if d := now.Sub(span.startedAt).Milliseconds(); d >= 0 {
				durMS = d
			}
			// Only count spans during which the model did not emit text/thinking/new token usage;
			// background commands/subagents that overlap with active model generation must not be subtracted.
			if !span.modelMoved {
				tr.recordToolInterval(span.startedAt, now)
			}
			delete(st.toolSpans, toolID)
		}
		if rec, ok := st.toolUses[toolID]; ok {
			useRec = rec
			delete(st.toolUses, toolID)
		}
	}
	effectiveToolName := ev.ToolName
	if effectiveToolName == "" {
		effectiveToolName = useRec.name
	}
	if ev.ToolInput != "" && useRec.input == "" {
		useRec.input = ev.ToolInput
	}
	var toolImgs []store.ToolImage
	if ev.ToolStatus != "error" {
		toolImgs = tr.e.persistToolResultImages(tr.task.topicID, effectiveToolName, useRec.input, tr.cwd, ev.ToolImages)
	}
	if ev.ReplyImage && len(toolImgs) > 0 {
		st.markOpenToolsModelMoved()
		if tr.firstContentAt.IsZero() {
			tr.firstContentAt = now
		}
		tr.hasModelProgress = true
		tr.hasVisibleReply = true
	}
	te := store.ToolEvent{
		ID:         toolID,
		Type:       "tool_result",
		ToolName:   effectiveToolName,
		Input:      ev.ToolInput,
		Output:     ev.ToolOutput,
		Status:     ev.ToolStatus,
		ExitCode:   ev.ToolExitCode,
		DurationMS: durMS,
		Images:     toolImgs,
		Timestamp:  nowUTC,
	}
	evMsgID, rev, stampedTE := tr.seg.appendToolResult(te)
	tr.e.mu.Lock()
	tr.slot.lastEventAt = nowUTC
	tr.e.mu.Unlock()
	tr.e.broker.Publish(tr.task.topicID, SSEEvent{
		Type: "tool_event",
		Data: map[string]any{"messageId": evMsgID, "agentId": tr.agent.ID, "event": stampedTE, "rev": rev},
	})
}

func usageAdvanced(prev *store.Usage, ev runtime.Event) bool {
	if prev == nil {
		return ev.OutputTokens > 0 || ev.ReasoningTokens > 0 || ev.InputTokens > 0
	}
	return ev.OutputTokens > prev.OutputTokens || ev.ReasoningTokens > prev.ReasoningTokens || ev.InputTokens > prev.InputTokens
}

func (tr *turnRunner) handleUsageEvent(st *attemptStreamState, ev runtime.Event) bool {
	nowUTC := time.Now().UTC()
	advanced := usageAdvanced(st.attemptUsage, ev)
	if advanced {
		st.markOpenToolsModelMoved()
	}
	usageModel := strings.TrimSpace(ev.Model)
	if usageModel != "" && !tr.modelRerouted {
		tr.observedModel = usageModel
	}
	if tr.modelRerouted && strings.TrimSpace(tr.observedModel) != "" {
		usageModel = strings.TrimSpace(tr.observedModel)
	}
	st.attemptUsage = &store.Usage{
		InputTokens:      ev.InputTokens,
		OutputTokens:     ev.OutputTokens,
		CacheReadTokens:  ev.CacheReadTokens,
		CacheWriteTokens: ev.CacheWriteTokens,
		ReasoningTokens:  ev.ReasoningTokens,
		CostUSD:          ev.CostUSD,
		Model:            usageModel,
		DurationMS:       ev.DurationMS,
		APIDurationMS:    ev.APIDurationMS,
	}
	tr.e.mu.Lock()
	if advanced {
		tr.slot.lastEventAt = nowUTC
	}
	tr.e.mu.Unlock()
	tr.publishLiveUsage(st.attemptUsage)
	return advanced
}

func usageHasActivity(u *store.Usage) bool {
	return u != nil && (u.InputTokens > 0 || u.OutputTokens > 0 || u.CacheReadTokens > 0 || u.CacheWriteTokens > 0 || u.ReasoningTokens > 0 || u.CostUSD > 0)
}

func (tr *turnRunner) mergeUsage(src *store.Usage) {
	if src == nil {
		return
	}
	tr.hasAccUsage = true
	tr.accUsage.InputTokens += src.InputTokens
	tr.accUsage.OutputTokens += src.OutputTokens
	tr.accUsage.CacheReadTokens += src.CacheReadTokens
	tr.accUsage.CacheWriteTokens += src.CacheWriteTokens
	tr.accUsage.ReasoningTokens += src.ReasoningTokens
	tr.accUsage.CostUSD += src.CostUSD
	if usageHasActivity(src) && src.DurationMS <= 0 {
		tr.durationIncomplete = true
	}
	if tr.durationIncomplete {
		tr.accUsage.DurationMS = 0
	} else {
		tr.accUsage.DurationMS += src.DurationMS
	}
	if src.OutputTokens > 0 && src.APIDurationMS <= 0 {
		tr.apiDurationIncomplete = true
	}
	if tr.apiDurationIncomplete {
		tr.accUsage.APIDurationMS = 0
	} else {
		tr.accUsage.APIDurationMS += src.APIDurationMS
	}
	if strings.TrimSpace(src.Model) != "" {
		tr.accUsage.Model = strings.TrimSpace(src.Model)
	}
}

func (tr *turnRunner) resolvedRequestedEffort(finalEffort string) string {
	reqEffort := strings.TrimSpace(tr.reroutedFromEffort)
	if reqEffort == "" || finalEffort == "" || strings.EqualFold(reqEffort, finalEffort) {
		return ""
	}
	return reqEffort
}

func (tr *turnRunner) publishLiveUsage(liveAttempt *store.Usage) {
	liveModel := strings.TrimSpace(tr.observedModel)
	if liveModel == "" {
		liveModel = strings.TrimSpace(tr.activeRoute.Model)
	}
	if liveModel == "" {
		liveModel = tr.requestedModel
	}
	liveModel = tr.e.canonicalizeModel(tr.agent.Adapter, liveModel)
	liveRequested := strings.TrimSpace(tr.reroutedFromModel)
	if liveRequested == "" {
		liveRequested = tr.requestedModel
	}
	liveEffort := strings.TrimSpace(tr.observedEffort)
	if liveEffort == "" {
		liveEffort = strings.TrimSpace(tr.effectiveEffort)
	}
	liveRequestedEffort := tr.resolvedRequestedEffort(liveEffort)
	liveEffortSource := tr.effortSource
	if liveEffort != "" && liveEffortSource == "" {
		liveEffortSource = "default"
	}
	live := store.Usage{
		Adapter:          strings.TrimSpace(tr.agent.Adapter),
		Account:          tr.executedAccount,
		Model:            liveModel,
		RequestedModel:   liveRequested,
		ReasoningEffort:  liveEffort,
		RequestedEffort:  liveRequestedEffort,
		EffortSource:     liveEffortSource,
		InputTokens:      tr.accUsage.InputTokens,
		OutputTokens:     tr.accUsage.OutputTokens,
		CacheReadTokens:  tr.accUsage.CacheReadTokens,
		CacheWriteTokens: tr.accUsage.CacheWriteTokens,
		ReasoningTokens:  tr.accUsage.ReasoningTokens,
	}
	if liveAttempt != nil {
		live.InputTokens += liveAttempt.InputTokens
		live.OutputTokens += liveAttempt.OutputTokens
		live.CacheReadTokens += liveAttempt.CacheReadTokens
		live.CacheWriteTokens += liveAttempt.CacheWriteTokens
		live.ReasoningTokens += liveAttempt.ReasoningTokens
	}
	if live == tr.lastPublishedUsage {
		return
	}
	tr.lastPublishedUsage = live
	tr.seg.setUsage(&live)
}
