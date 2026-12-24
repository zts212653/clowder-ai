package engine

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (tr *turnRunner) handleStartError(runReqSessID string, runErr error) bool {
	if tr.ctx.Err() != nil {
		return false
	}
	cls := ClassifyRuntimeError(runErr, "")
	if runReqSessID != "" && !tr.retriedFresh && !tr.hasModelProgress && cls.SessionExpired {
		_ = tr.e.store.ClearAgentSession(context.Background(), tr.task.topicID, tr.agent.ID)
		tr.requestedSessID = ""
		tr.newSessID = ""
		tr.persistedSessID = ""
		tr.sessLastEffort = ""
		tr.retriedFresh = true
		tr.promptRes, tr.seenAtStart = tr.preparePrompt("")
		tr.currentPrompt = tr.promptRes.Prompt
		tr.currentAttachments = append([]runtime.Attachment(nil), tr.baseTriggerAttachments...)
		tr.recordRecoveryStep("session-rebuild-1", "会话重建", "历史会话不可恢复，已自动用完整上下文重建", runErr.Error(), 0)
		applog.Warn("engine", "session.rebuild", "topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "adapter", tr.agent.Adapter, "phase", "start", "err", runErr)
		return true
	}
	resumeMidTurn := tr.hasModelProgress && tr.newSessID != ""
	if !tr.hasModelProgress || tr.newSessID != "" || tr.e.isTopicEndlessActive(tr.ctx, tr.task.topicID) {
		retryCls := tr.retryClassForError(cls, runErr.Error())
		if delay, stepInput, ok := tr.nextRetryDecision(retryCls, runErr.Error(), resumeMidTurn, tr.transientRetries); ok {
			tr.transientRetries++
			applog.Warn("engine", "turn.retry", "topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "adapter", tr.agent.Adapter, "attempt", tr.transientRetries, "kind", retryCls.Kind, "delay", delay, "resumeMid", resumeMidTurn, "err", runErr)
			if !tr.recordRecoveryStep(fmt.Sprintf("retry-%d", tr.transientRetries), "自动重试", stepInput, runErr.Error(), delay) {
				return false
			}
			if resumeMidTurn {
				tr.requestedSessID = tr.newSessID
				tr.currentPrompt = buildTransientContinuePrompt(retryCls, runErr.Error())
				tr.currentAttachments = nil
				tr.seg.markSegSep()
			}
			return true
		}
	}
	tr.errText = runErr.Error()
	tr.errPhase = "启动失败"
	tr.finalCls = cls
	return false
}

// handleEmptyReplyGuard checks for silent premature STOP where the model finishes
// with no visible reply text and no explicit non-prose side effect.
// Returns true if an automatic retry attempt should proceed.
func (tr *turnRunner) handleEmptyReplyGuard() bool {
	if tr.channel != store.ChannelPublic || tr.hasNonWhitespaceText {
		return false
	}
	tr.e.mu.Lock()
	hasSideEffect := tr.slot.pendingAction != nil ||
		tr.slot.pingReason != "" ||
		tr.slot.proposedApproval ||
		len(tr.slot.dmSentTargets) > 0
	tr.e.mu.Unlock()
	if !hasSideEffect {
		if curID := tr.seg.currentMsgID(); curID != "" {
			if fresh, gErr := tr.e.store.GetMessage(context.Background(), curID); gErr == nil && len(fresh.WorkRefs) > 0 {
				hasSideEffect = true
			}
		}
	}
	if hasSideEffect {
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
			tr.requestedSessID = tr.newSessID
			tr.currentPrompt = buildEmptyReplyContinuePrompt(tr.hasThinking || tr.toolUseCount > 0)
			tr.currentAttachments = nil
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

// tryQuotaFailover performs one reactive backup-account switch when an unbound
// member hits HTTP 429 / quota exhaustion before emitting final text.
func (tr *turnRunner) tryQuotaFailover(cls ClassifiedError) bool {
	if cls.Kind != ErrorKindQuotaExhausted || tr.quotaFailoverTried || tr.hasNonWhitespaceText {
		return false
	}
	tr.quotaFailoverTried = true
	tr.e.hooks.mu.RLock()
	qHook := tr.e.hooks.turns.onQuotaExhausted
	tr.e.hooks.mu.RUnlock()
	if qHook == nil {
		return false
	}
	newBinding, switched := qHook(tr.ctx, tr.agent)
	if !switched {
		return false
	}
	tr.addFailoverCleanup(newBinding.Cleanup)
	if strings.TrimSpace(newBinding.AccountLabel) != "" {
		tr.executedAccount = strings.TrimSpace(newBinding.AccountLabel)
	}
	if len(newBinding.ExtraEnv) > 0 {
		if tr.runEnv == nil {
			tr.runEnv = map[string]string{}
		}
		for k, v := range newBinding.ExtraEnv {
			tr.runEnv[k] = v
		}
	}
	if len(newBinding.StripEnv) > 0 {
		tr.stripEnv = newBinding.StripEnv
	}
	_ = tr.e.store.ClearAgentSession(context.Background(), tr.task.topicID, tr.agent.ID)
	tr.requestedSessID = ""
	tr.newSessID = ""
	tr.persistedSessID = ""
	tr.promptRes, tr.seenAtStart = tr.preparePrompt("")
	tr.currentPrompt = tr.promptRes.Prompt
	tr.currentAttachments = append([]runtime.Attachment(nil), tr.baseTriggerAttachments...)
	stepMsg := "当前账号额度已耗尽，已自动切换至备用账号重试"
	if tr.executedAccount != "" {
		stepMsg = fmt.Sprintf("当前账号额度已耗尽，已自动切换至「%s」重试", tr.executedAccount)
	}
	tr.recordRecoveryStep("quota-failover-1", "自动切号重试", stepMsg, tr.errText, 0)
	applog.Warn("engine", "quota.failover", "topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "adapter", tr.agent.Adapter, "account", tr.executedAccount)
	return true
}

// tryStreamSessionRebuild handles async resume failure fallback (e.g. stale
// `--resume <id>` exiting with error before emitting output) by rebuilding once.
func (tr *turnRunner) tryStreamSessionRebuild(runReqSessID string, cls ClassifiedError) bool {
	if runReqSessID == "" || tr.retriedFresh || tr.hasModelProgress || !cls.SessionExpired {
		return false
	}
	_ = tr.e.store.ClearAgentSession(context.Background(), tr.task.topicID, tr.agent.ID)
	tr.requestedSessID = ""
	tr.newSessID = ""
	tr.persistedSessID = ""
	tr.retriedFresh = true
	tr.promptRes, tr.seenAtStart = tr.preparePrompt("")
	tr.currentPrompt = tr.promptRes.Prompt
	tr.currentAttachments = append([]runtime.Attachment(nil), tr.baseTriggerAttachments...)
	tr.recordRecoveryStep("session-rebuild-1", "会话重建", "历史会话不可恢复，已自动用完整上下文重建", tr.errText, 0)
	applog.Warn("engine", "session.rebuild", "topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "adapter", tr.agent.Adapter, "phase", "stream", "err", tr.errText)
	return true
}

// tryTransientErrorRetry handles bounded transient error recovery for both
// pre-output failures and mid-turn failures (when a valid CLI session ID exists).
func (tr *turnRunner) tryTransientErrorRetry(runReqSessID string, cls ClassifiedError) bool {
	retryCls := tr.retryClassForError(cls, tr.errText)
	if !tr.hasModelProgress {
		delay, stepInput, ok := tr.nextRetryDecision(retryCls, tr.errText, false, tr.transientRetries)
		if !ok {
			return false
		}
		tr.transientRetries++
		applog.Warn("engine", "turn.retry", "topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "adapter", tr.agent.Adapter, "attempt", tr.transientRetries, "kind", retryCls.Kind, "delay", delay, "resumeMid", false, "err", tr.errText)
		if !tr.recordRecoveryStep(fmt.Sprintf("retry-%d", tr.transientRetries), "自动重试", stepInput, tr.errText, delay) {
			return false
		}
		// Don't adopt a session ID from a zero-progress failed attempt.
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
				})
			}
			tr.persistedSessID = runReqSessID
		}
		tr.newSessID = runReqSessID
		tr.requestedSessID = runReqSessID
		return true
	}

	if tr.newSessID != "" || tr.e.isTopicEndlessActive(tr.ctx, tr.task.topicID) {
		resumeMidTurn := tr.newSessID != ""
		delay, stepInput, ok := tr.nextRetryDecision(retryCls, tr.errText, resumeMidTurn, tr.transientRetries)
		if !ok {
			return false
		}
		tr.transientRetries++
		applog.Warn("engine", "turn.retry", "topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "adapter", tr.agent.Adapter, "attempt", tr.transientRetries, "kind", retryCls.Kind, "delay", delay, "resumeMid", resumeMidTurn, "err", tr.errText)
		if !tr.recordRecoveryStep(fmt.Sprintf("retry-%d", tr.transientRetries), "自动重试", stepInput, tr.errText, delay) {
			return false
		}
		if resumeMidTurn {
			tr.requestedSessID = tr.newSessID
			tr.currentPrompt = buildTransientContinuePrompt(retryCls, tr.errText)
			tr.currentAttachments = nil
		}
		tr.seg.markSegSep()
		return true
	}
	return false
}

// retryClassForError promotes an ambiguous quota error to a retryable concurrency rate limit
// when another topic is concurrently running on the same (adapter, account) and the upstream
// message does not unambiguously indicate billing exhaustion or a known plan reset window.
func (tr *turnRunner) retryClassForError(cls ClassifiedError, rawErr string) ClassifiedError {
	if cls.Kind != ErrorKindQuotaExhausted || tr.hasNonWhitespaceText || isHardQuotaUnmistakable(rawErr) {
		return cls
	}
	if !tr.e.hasConcurrentSameAccountTurn(tr.task.topicID, tr.agent.ID, tr.agent.Adapter, tr.agent.AccountID) {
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
	if curRetries < len(tr.retryDelays) {
		nextAttempt := curRetries + 1
		delay := tr.retryDelays[nextAttempt-1]
		if cls.Kind == ErrorKindRateLimit {
			delay = jitterRateLimitDelay(delay)
		}
		return delay, formatRetryStepInput(cls, rawErr, nextAttempt, len(tr.retryDelays), delay, resumeMidTurn), true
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
	tr.e.mu.Lock()
	tr.slot.lastActivity = input
	tr.e.mu.Unlock()
	tr.e.broker.Publish(tr.task.topicID, SSEEvent{
		Type: "tool_event",
		Data: map[string]any{"messageId": useMsgID, "agentId": tr.agent.ID, "event": stampedUse, "rev": useRev},
	})

	if delay > 0 {
		timer := time.NewTimer(delay)
		select {
		case <-timer.C:
		case <-tr.ctx.Done():
			timer.Stop()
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
