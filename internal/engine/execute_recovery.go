package engine

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (tr *turnRunner) handleStartError(runReqSessID string, runErr error) bool {
	if tr.ctx.Err() != nil {
		return false
	}
	cls := ClassifyRuntimeError(runErr, "")
	if tr.trySessionRebuild(runReqSessID, cls, "start", runErr.Error()) {
		return true
	}
	tr.errText = runErr.Error()
	if tr.tryQuotaFailover(cls) {
		return true
	}
	if tr.tryTransientRetryAttempt(runReqSessID, cls, runErr.Error(), false) {
		return true
	}
	tr.errPhase = "启动失败"
	tr.finalCls = cls
	return false
}

// hasQueuedOutcome reports whether the turn already arranged what follows it: a handoff, a
// ping or an approval card (which a successor process may have staged during a hot update).
func (tr *turnRunner) hasQueuedOutcome() bool {
	if tr.e.slotHasQueuedOutcome(tr.slot) {
		return true
	}
	tr.seg.mu.Lock()
	sourceIDs := tr.sourceMsgIDs(tr.seg.msgIDsLocked())
	tr.seg.mu.Unlock()
	ids, err := tr.e.store.ListDeferredApprovalIDsByMessages(context.Background(), tr.task.topicID, tr.agent.ID, sourceIDs)
	return err == nil && len(ids) > 0
}

// backgroundLeftPrompt asks the agent, once per turn, to settle background tasks that would
// outlive it. With an outcome queued it stays quiet: should the extra answer fail, that
// outcome would be lost.
func (tr *turnRunner) backgroundLeftPrompt(running []string) string {
	if tr.askedBackground || tr.hasQueuedOutcome() {
		return ""
	}
	tr.askedBackground = true
	c := turnCopyForLocale(tr.turnLocale)
	return fmt.Sprintf(c.backgroundLeftFmt, len(running), strings.Join(running, c.targetSep))
}

// handleEmptyReplyGuard checks for silent premature STOP where the model finishes
// with no visible reply text and no explicit non-prose side effect.
// Returns true if an automatic retry attempt should proceed.
func (tr *turnRunner) handleEmptyReplyGuard() bool {
	if tr.channel != store.ChannelPublic || tr.hasVisibleReply {
		return false
	}
	hasSideEffect := tr.e.slotHasSentAnyDM(tr.slot)
	if !hasSideEffect {
		if curID := tr.seg.currentMsgID(); curID != "" {
			fresh, gErr := tr.e.store.GetMessage(context.Background(), curID)
			hasSideEffect = gErr == nil && len(fresh.WorkRefs) > 0
		}
	}
	if hasSideEffect || tr.hasQueuedOutcome() {
		return false
	}

	const maxEmptyReplyRetries = 1
	canResume := tr.newSessID != ""
	canRetryFresh := !tr.hasModelProgress && !canResume
	if tr.emptyReplyRetries < maxEmptyReplyRetries && (canResume || canRetryFresh) {
		tr.emptyReplyRetries++
		stepInput := "模型未输出回复正文即提前结束，立即自动续跑 (1/1)"
		rawDetail := "模型未输出有效正文即返回结束信号（仅空白或空回复）"
		applog.Warn("engine", "turn.empty_retry",
			"topic", applog.ShortID(tr.task.topicID),
			"agent", tr.agent.ID,
			"adapter", tr.agent.Adapter,
			"attempt", tr.emptyReplyRetries,
			"resumeMid", canResume,
			"tools", tr.toolUseCount,
			"hasThinking", tr.hasThinking,
		)
		if !tr.recordRecoveryStep(fmt.Sprintf("empty-retry-%d", tr.emptyReplyRetries), "空回复自动续跑", stepInput, rawDetail, 0) {
			return false
		}
		tr.seg.clearWhitespaceOnlyContent()
		if canResume {
			tr.resumeWith(buildEmptyReplyContinuePrompt(tr.hasThinking || tr.toolUseCount > 0))
		}
		tr.seg.markSegSep()
		return true
	}

	tr.errText = "模型未输出回复正文即提前结束回合"
	tr.errPhase = "空回复异常"
	tr.finalCls = ClassifiedError{
		Kind:    ErrorKindTransient,
		Summary: "模型空回复中断",
		Hint:    "发送「继续」即可接着当前进度续跑",
	}
	return false
}

func (tr *turnRunner) routeFailoverEligible(cls ClassifiedError, multiRoute bool) bool {
	if cls.NoRouteFailover {
		return false
	}
	if !multiRoute {
		return cls.Kind == ErrorKindQuotaExhausted
	}
	switch cls.Kind {
	case ErrorKindSessionExpired, ErrorKindContextOverflow:
		return false
	case ErrorKindTransient:
		return tr.transientRetries >= len(tr.retryDelays)
	default:
		return true
	}
}

func (tr *turnRunner) formattedTurnError(totalRetries int) string {
	if tr.quotaSwitchNotice != "" {
		return tr.quotaSwitchNotice + "\n" + tr.errText
	}
	return formatErrorForUser(tr.finalCls, tr.errText, totalRetries)
}

func (tr *turnRunner) topicErrorNote(totalRetries int) string {
	if tr.quotaSwitchNotice != "" {
		return tr.quotaSwitchNotice
	}
	return formatTopicErrorNote(tr.agent.DisplayName, tr.errPhase, tr.finalCls, tr.errText, totalRetries)
}

// Never replay a turn after visible output or tool execution.
func (tr *turnRunner) tryQuotaFailover(cls ClassifiedError) bool {
	routes := tr.primaryAgent.EffectiveRoutes()
	multiRoute := len(routes) > 1
	midTurn := tr.hasVisibleReply || tr.toolUseCount > 0
	if !tr.routeFailoverEligible(cls, multiRoute) || (multiRoute && (midTurn || tr.hasModelProgress)) {
		return false
	}
	maxHops := 1
	if multiRoute {
		maxHops = len(routes) - 1
	}
	if tr.quotaFailoverHops >= maxHops {
		return false
	}
	qHook := tr.e.onQuotaExhaustedHook()
	if qHook == nil {
		return false
	}
	curRoute := tr.activeRoute
	newBinding, switched := qHook(tr.ctx, TurnBindingRequest{
		TopicID:      tr.task.topicID,
		Agent:        tr.primaryAgent,
		CurrentRoute: &curRoute,
		CurrentIndex: tr.activeRouteIdx,
		TriedIndices: slices.Clone(tr.triedRouteIndices),
		ErrorKind:    cls.Kind,
		ErrorSummary: cls.Summary,
		ErrorText:    tr.errText,

		FailedAccountID: tr.activeAccountID,
		MidTurn:         midTurn,
	})
	if !switched {
		return false
	}
	if midTurn {
		if newBinding.SwitchedWithoutReplay {
			msg := fmt.Sprintf(i18n.Pick(tr.turnLocale, "已自动切换至可用账号「%s」，原成员当前可用，请先核对已完成的操作后继续，避免重复执行。", "Switched to %q. The same agent can continue. Check completed actions first to avoid repeating them."), newBinding.AccountLabel)
			tr.recordRecoveryStep("quota-switch", i18n.Pick(tr.turnLocale, "自动切号", "Account switch"), msg, tr.errText, 0)
			tr.quotaSwitchNotice = msg
		}
		return false
	}
	if err := tr.applyRouteBinding(newBinding, true); err != nil {
		return false
	}
	if tr.hasModelProgress {
		tr.seg.markSegSep()
	}
	tr.quotaFailoverHops++
	tr.transientRetries = 0
	tr.publishLiveUsage(nil)

	stepMsg := i18n.Pick(tr.turnLocale, "当前账号额度已耗尽，已自动切号重试", "Quota exhausted; switched accounts")
	targetParts := []string{}
	if tr.executedAccount != "" {
		targetParts = append(targetParts, tr.executedAccount)
	}
	if tr.activeRoute.Model != "" {
		targetParts = append(targetParts, tr.activeRoute.Model)
	}
	if multiRoute {
		reason := cls.Summary
		if reason == "" {
			reason = "当前路由不可用"
		}
		target := fmt.Sprintf("#%d", tr.activeRouteIdx+1)
		if len(targetParts) > 0 {
			target += " · " + strings.Join(targetParts, " · ")
		}
		stepMsg = i18n.Pick(tr.turnLocale, reason+"，已自动切换至路由 "+target+" 重试", "Route unavailable; switched to route "+target)
	} else if tr.executedAccount != "" {
		stepMsg = i18n.Pick(tr.turnLocale, fmt.Sprintf("当前账号额度已耗尽，已自动切换至「%s」重试", tr.executedAccount), fmt.Sprintf("Quota exhausted; switched to %q", tr.executedAccount))
	}
	toolLabel := i18n.Pick(tr.turnLocale, "自动切路由重试", "Auto route failover")
	if len(routes) <= 1 {
		toolLabel = "自动切号重试"
	}
	tr.recordRecoveryStep(fmt.Sprintf("quota-failover-%d", tr.quotaFailoverHops), toolLabel, stepMsg, tr.errText, 0)
	applog.Warn("engine", "quota.failover",
		"topic", applog.ShortID(tr.task.topicID),
		"agent", tr.agent.ID,
		"adapter", tr.agent.Adapter,
		"model", tr.agent.Model,
		"routeIdx", tr.activeRouteIdx,
		"hop", tr.quotaFailoverHops,
		"account", tr.executedAccount,
	)
	return true
}

func (tr *turnRunner) rebuildSessionFresh(phase, stepInput, detail string) {
	tr.clearSessionBinding()
	tr.requestedSessID, tr.newSessID, tr.persistedSessID, tr.sessLastEffort = "", "", "", ""
	tr.retriedFresh = true
	tr.promptRes, tr.seenAtStart = tr.preparePrompt("")
	tr.resetPrompt()
	tr.recordRecoveryStep("session-rebuild-1", "会话重建", stepInput, detail, 0)
	applog.Warn("engine", "session.rebuild", "topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "adapter", tr.agent.Adapter, "phase", phase, "err", detail)
}

func (tr *turnRunner) trySessionRebuild(runReqSessID string, cls ClassifiedError, phase, detail string) bool {
	if runReqSessID == "" || tr.retriedFresh || tr.hasModelProgress || (!cls.SessionExpired && cls.Kind != ErrorKindContextOverflow) {
		return false
	}
	tr.rebuildSessionFresh(phase, "历史会话不可恢复，已使用有限的话题历史重建", detail)
	return true
}

// tryBrokenSessionRebuild falls back once to a fresh session when a resumed
// session exhausts bounded transient retries with repeated premature exits or
// stream drops and zero model progress.
func (tr *turnRunner) tryBrokenSessionRebuild(runReqSessID string, cls ClassifiedError, detail string) bool {
	if runReqSessID == "" || tr.retriedFresh || tr.hasModelProgress || tr.transientRetries == 0 || cls.Kind != ErrorKindTransient {
		return false
	}
	if !containsAny(strings.ToLower(strings.TrimSpace(detail)),
		"未返回回合结束信号即提前退出",
		"未返回结果事件即提前退出",
		"stream closed",
		"stream disconnected",
		"stream ended before",
		"stream ended without",
		"response ended prematurely",
		"unexpected eof",
	) {
		return false
	}
	tr.rebuildSessionFresh("stream_broken", "历史会话连续异常中断，已改用新会话并带话题历史重试", detail)
	return true
}

// tryTransientErrorRetry handles bounded transient error recovery for both
// pre-output failures and mid-turn failures (when a valid CLI session ID exists).
func (tr *turnRunner) tryTransientErrorRetry(runReqSessID string, cls ClassifiedError) bool {
	return tr.tryTransientRetryAttempt(runReqSessID, cls, tr.errText, true)
}

func (tr *turnRunner) tryTransientRetryAttempt(runReqSessID string, cls ClassifiedError, rawErr string, restoreZeroProgress bool) bool {
	resumeMidTurn := tr.hasModelProgress && tr.newSessID != ""
	if tr.hasModelProgress && !resumeMidTurn && !tr.e.isTopicEndlessActive(tr.ctx, tr.task.topicID) {
		return false
	}
	retryCls := tr.retryClassForError(cls, rawErr)
	delay, stepInput, ok := tr.nextRetryDecision(retryCls, rawErr, resumeMidTurn, tr.transientRetries)
	if !ok {
		return false
	}
	tr.transientRetries++
	applog.Warn("engine", "turn.retry", "topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "adapter", tr.agent.Adapter, "attempt", tr.transientRetries, "kind", retryCls.Kind, "delay", delay, "resumeMid", resumeMidTurn, "err", rawErr)
	if !tr.recordRecoveryStep(fmt.Sprintf("retry-%d", tr.transientRetries), "自动重试", stepInput, rawErr, delay) {
		return false
	}
	if !tr.hasModelProgress {
		if restoreZeroProgress {
			// Don't adopt a session ID from a zero-progress failed attempt.
			tr.restoreSessionAfterZeroProgress(runReqSessID)
		}
		return true
	}
	if resumeMidTurn {
		tr.resumeWith(buildTransientContinuePrompt(retryCls, rawErr))
	}
	tr.seg.markSegSep()
	return true
}

// retryClassForError promotes an ambiguous quota error to a retryable concurrency rate limit
// when another topic is concurrently running on the same (adapter, account) and the upstream
// message does not unambiguously indicate billing exhaustion or a known plan reset window.
func (tr *turnRunner) retryClassForError(cls ClassifiedError, rawErr string) ClassifiedError {
	if cls.Kind != ErrorKindQuotaExhausted || tr.hasVisibleReply || tr.toolUseCount > 0 || isHardQuotaUnmistakable(rawErr) {
		return cls
	}
	if !tr.e.hasConcurrentSameAccountTurn(tr.task.topicID, tr.agent.ID, tr.agent.Adapter, tr.activeAccountID) {
		return cls
	}
	return ClassifiedError{
		Kind:      ErrorKindRateLimit,
		Retryable: true,
		Summary:   "同账号并发冲突或限流",
		Hint:      "同账号其他话题正在执行，将错峰重试",
	}
}

func (tr *turnRunner) nextRetryDecision(cls ClassifiedError, rawErr string, resumeMidTurn bool, curRetries int) (time.Duration, string, bool) {
	if !cls.Retryable {
		return 0, "", false
	}
	if tr.e.isTopicEndlessActive(tr.ctx, tr.task.topicID) {
		nextAttempt := curRetries + 1
		delay := tr.e.endlessRetryDelay(nextAttempt)
		if cls.Kind == ErrorKindRateLimit {
			delay = jitterRateLimitDelay(delay)
		}
		return delay, formatEndlessRetryStepInput(cls, rawErr, nextAttempt, delay, resumeMidTurn), true
	}
	delays := tr.retryDelays
	if cls.Kind == ErrorKindRateLimit {
		delays = tr.rateLimitRetryDelays
	}
	if curRetries < len(delays) {
		nextAttempt := curRetries + 1
		delay := delays[nextAttempt-1]
		if cls.Kind == ErrorKindRateLimit {
			delay = jitterRateLimitDelay(delay)
		}
		return delay, formatRetryStepInput(cls, rawErr, nextAttempt, len(delays), delay, resumeMidTurn), true
	}
	return 0, "", false
}

func (tr *turnRunner) recordRecoveryStep(stepID, toolName, input, rawDetail string, delay time.Duration) bool {
	startNow := time.Now().UTC()
	useEv := store.ToolEvent{
		ID:        stepID,
		Type:      "tool_use",
		ToolName:  toolName,
		Input:     input,
		Status:    "pending",
		Timestamp: startNow,
	}
	useMsgID, useRev, stampedUse := tr.seg.appendToolUse(useEv)
	tr.e.updateSlotActivity(tr.slot, time.Time{}, input)
	tr.e.broker.Publish(tr.task.topicID, SSEEvent{
		Type: "tool_event",
		Data: map[string]any{"messageId": useMsgID, "agentId": tr.agent.ID, "event": stampedUse, "rev": useRev},
	})

	if delay > 0 && !tr.waitRecoveryDelayWithCountdown(stepID, toolName, input, startNow, delay) {
		return false
	}

	doneNow := time.Now().UTC()
	durMS := doneNow.Sub(startNow).Milliseconds()
	if durMS < 0 {
		durMS = 0
	}
	resEv := store.ToolEvent{
		ID:         stepID,
		Type:       "tool_result",
		ToolName:   toolName,
		Output:     rawDetail,
		Status:     "ok",
		DurationMS: durMS,
		Timestamp:  doneNow,
	}
	resMsgID, resRev, stampedRes := tr.seg.appendToolResult(resEv)
	tr.e.broker.Publish(tr.task.topicID, SSEEvent{
		Type: "tool_event",
		Data: map[string]any{"messageId": resMsgID, "agentId": tr.agent.ID, "event": stampedRes, "rev": resRev},
	})
	return true
}

func (tr *turnRunner) waitAccountLaunchStagger() bool {
	accountKey := strings.TrimSpace(tr.activeAccountID)
	if accountKey == "" {
		accountKey = strings.TrimSpace(tr.agent.AccountID)
	}
	if accountKey == "" {
		accountKey = strings.TrimSpace(tr.executedAccount)
	}
	delay := tr.e.reserveAccountLaunchSlot(slotKey{topicID: tr.task.topicID, agentID: tr.agent.ID}, tr.agent.Adapter, accountKey)
	if delay <= 0 {
		return true
	}

	applog.Info("engine", "turn.stagger",
		"topic", applog.ShortID(tr.task.topicID),
		"agent", tr.agent.ID,
		"adapter", tr.agent.Adapter,
		"account", accountKey,
		"delay", delay,
	)

	activity := i18n.Pick(
		tr.turnLocale,
		fmt.Sprintf("同账号错峰等待 %.1fs", delay.Seconds()),
		fmt.Sprintf("Staggering same-account launch (%.1fs)", delay.Seconds()),
	)
	startedAt, _ := tr.e.updateSlotActivity(tr.slot, time.Time{}, activity)

	statusData := map[string]any{
		"agentId":   tr.agent.ID,
		"status":    "working",
		"messageId": tr.seg.currentMsgID(),
		"activity":  activity,
	}
	if !startedAt.IsZero() {
		statusData["startedAt"] = startedAt.Format(time.RFC3339Nano)
	}
	tr.publishAgentStatus(statusData)

	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-timer.C:
		tr.e.replaceSlotActivityIfMatch(tr.slot, activity, i18n.Pick(tr.turnLocale, "启动中", "Starting"))
		return true
	case <-tr.ctx.Done():
		return false
	}
}

func (tr *turnRunner) waitRecoveryDelayWithCountdown(stepID, toolName, input string, startNow time.Time, delay time.Duration) bool {
	deadline := startNow.Add(delay)
	timer := time.NewTimer(delay)
	defer timer.Stop()

	tick := tr.e.getRetryCountdownTick()
	var ticker *time.Ticker
	var tickCh <-chan time.Time
	lastText := ""
	publishCountdown := func(now time.Time) {
		remaining := deadline.Sub(now)
		if remaining <= 0 {
			return
		}
		text := formatRetryCountdown(input, remaining)
		if text == lastText {
			return
		}
		lastText = text
		nowUTC := now.UTC()
		tr.e.updateSlotActivity(tr.slot, nowUTC, text)
		if msgID, rev, _, preview, updated := tr.seg.updateToolProgress(stepID, "", text, true); updated {
			tr.e.broker.Publish(tr.task.topicID, SSEEvent{
				Type: "tool_progress",
				Data: map[string]any{
					"messageId": msgID,
					"agentId":   tr.agent.ID,
					"toolUseId": stepID,
					"output":    preview,
					"rev":       rev,
					"timestamp": nowUTC.Format(time.RFC3339Nano),
				},
			})
		}
	}

	if tick > 0 && delay >= tick {
		publishCountdown(time.Now())
		ticker = time.NewTicker(tick)
		defer ticker.Stop()
		tickCh = ticker.C
	}

	for {
		select {
		case <-timer.C:
			return true
		case now := <-tickCh:
			publishCountdown(now)
		case <-tr.ctx.Done():
			doneNow := time.Now().UTC()
			resEv := store.ToolEvent{
				ID:         stepID,
				Type:       "tool_result",
				ToolName:   toolName,
				Output:     "已取消自动重试",
				Status:     "error",
				DurationMS: doneNow.Sub(startNow).Milliseconds(),
				Timestamp:  doneNow,
			}
			resMsgID, resRev, stampedRes := tr.seg.appendToolResult(resEv)
			tr.e.broker.Publish(tr.task.topicID, SSEEvent{
				Type: "tool_event",
				Data: map[string]any{"messageId": resMsgID, "agentId": tr.agent.ID, "event": stampedRes, "rev": resRev},
			})
			return false
		}
	}
}

func formatRetryCountdown(stepInput string, remaining time.Duration) string {
	action := "重试"
	if strings.Contains(stepInput, "续跑") {
		action = "续跑"
	}
	if remaining >= time.Second {
		sec := int((remaining + time.Second - 1) / time.Second)
		return fmt.Sprintf("等待退避中，剩余 %ds 后自动%s…", sec, action)
	}
	ms := remaining.Milliseconds()
	if ms < 1 {
		ms = 1
	}
	return fmt.Sprintf("等待退避中，剩余 %dms 后自动%s…", ms, action)
}

func (tr *turnRunner) restoreSessionAfterZeroProgress(runReqSessID string) {
	if tr.persistedSessID != runReqSessID {
		if runReqSessID == "" {
			_ = tr.e.store.ClearAgentSession(context.Background(), tr.task.topicID, tr.agent.ID)
		} else {
			_ = tr.e.store.UpsertAgentSession(context.Background(), store.AgentSession{
				TopicID:      tr.task.topicID,
				AgentID:      tr.agent.ID,
				CLISessionID: runReqSessID,
				LastSeenSeq:  tr.sess.LastSeenSeq,
				LastEffort:   tr.sessLastEffort,
				Route:        tr.sess.Route,
			})
		}
		tr.persistedSessID = runReqSessID
	}
	tr.newSessID = runReqSessID
	tr.requestedSessID = runReqSessID
}

func (tr *turnRunner) clearSessionBinding() {
	if err := tr.e.store.ClearAgentSession(context.Background(), tr.task.topicID, tr.agent.ID); err != nil {
		applog.Warn("engine", "session.clear_failed", "topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "err", err)
	}
}
