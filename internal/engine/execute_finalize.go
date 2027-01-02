package engine

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type turnSlotSignals struct {
	pingReason           string
	proposedApproval     bool
	peerRepliedOutOfBand bool
	act                  *store.ActionIntent
	archive              *pendingArchiveRequest
	explicit             bool
	suppressReturn       bool
	cancelReason         string
	cancelTopicNote      string
}

func (s turnSlotSignals) suppressPeerBroadcast() bool {
	return s.proposedApproval || s.pingReason != "" || s.peerRepliedOutOfBand
}

// sourceMsgIDs lists every message this turn's approval cards may hang on: its own
// segments plus the interrupted message it resumes.
func (tr *turnRunner) sourceMsgIDs(segMsgIDs []string) []string {
	if tr.task.resumedSourceMsgID == "" {
		return segMsgIDs
	}
	return append(append([]string(nil), segMsgIDs...), tr.task.resumedSourceMsgID)
}

func (tr *turnRunner) finalize() (status store.MessageStatus, suppressReturn bool) {
	e := tr.e
	task := tr.task

	tr.stopFlusher()
	msg, initialSeq, rawReply, finalThinking, finalTools, segHasProgress, didSplit, allSegMsgIDs, unansweredSteerIDs := tr.seg.finish()
	cleanReply := strings.TrimSpace(rawReply)
	sig := tr.consumeSlotSignals()
	suppressReturn = sig.suppressReturn

	sourceIDs := tr.sourceMsgIDs(allSegMsgIDs)
	if didSplit && !segHasProgress && tr.errText == "" && tr.ctx.Err() == nil {
		if discarded, pub := tr.tryDiscardEmptySplitTail(msg, allSegMsgIDs, sourceIDs, unansweredSteerIDs, sig); discarded {
			return store.StatusComplete, suppressReturn || pub
		}
	}

	wallMS, ttftMS, resolvedModel, usage := tr.buildFinalUsage()

	msg.Content = cleanReply
	msg.Thinking = finalThinking
	msg.ToolEvents = finalTools
	msg.Action = sig.act
	msg.PingReason = sig.pingReason
	msg.Usage = usage
	msg.PreserveSeq = segHasProgress

	totalRetries := tr.transientRetries + tr.emptyReplyRetries + tr.stallRetries
	tr.applyFinalStatus(&msg, sig.cancelReason, resolvedModel, wallMS, ttftMS, totalRetries, sig.act, sig.pingReason)
	status = msg.Status

	if finalized, fErr := e.store.FinalizeMessage(context.Background(), msg); fErr == nil {
		msg = finalized
	} else {
		_ = e.store.UpdateMessage(context.Background(), msg)
	}
	e.unregisterStream(msg.ID)

	tr.persistSessionBinding(msg, initialSeq, didSplit, allSegMsgIDs)
	tr.publishMessageDoneAndIdle(msg)

	if tr.handleNonCompleteFinalStatus(msg, sig, totalRetries) {
		if tr.channel == store.ChannelPublic && !(msg.Status == store.StatusInterrupted && e.isPlannedRestartActive()) {
			_ = e.store.DeleteDeferredApprovalsByMessages(context.Background(), task.topicID, sourceIDs)
		}
		if sig.explicit {
			suppressReturn = sig.proposedApproval || sig.pingReason != ""
		}
		return status, suppressReturn
	}
	if tr.channel == store.ChannelDM {
		tr.emitTurnCompletedHooks(msg, true)
		if !sig.explicit || !actionTargetsInclude(sig.act, task.replyToAgentID) {
			tr.mirrorQuietDMReply(msg)
		}
		if sig.explicit {
			e.handlePostCompletionWithReturn(task.topicID, tr.agent, msg, tr.allAgents, "", sig.proposedApproval)
			return status, suppressReturn
		}
		if tr.tp.Status == store.TopicError && tr.tp.IsSubtopic && tr.tp.AttentionAgentID == tr.agent.ID && tr.tp.NeedsReplyNote == "" {
			e.settleInterruptedDM(tr.tp, tr.agent.ID)
		}
		e.settleWorkingTopicIfIdleExcluding(task.topicID, tr.agent.ID)
		return status, suppressReturn
	}
	if sig.archive != nil {
		_ = e.store.DeleteDeferredApprovalsByMessages(context.Background(), task.topicID, sourceIDs)
		tr.emitTurnCompletedHooks(msg, true)
		tr.armDeferredArchive(sig.archive)
		return status, true
	}

	if e.publishDeferredApprovalsForTurn(context.Background(), task.topicID, tr.agent.ID, msg.ID, sourceIDs) > 0 {
		sig.proposedApproval, suppressReturn = true, true
	}
	tr.emitTurnCompletedHooks(msg, sig.suppressPeerBroadcast())
	tr.completePublicTurn(msg, sig)
	return status, suppressReturn
}

func (tr *turnRunner) armDeferredArchive(req *pendingArchiveRequest) {
	tr.e.mu.Lock()
	tr.slot.deferredArchive = req
	tr.e.mu.Unlock()
}

func (tr *turnRunner) completePublicTurn(reply store.Message, sig turnSlotSignals) {
	if sig.act != nil && sig.act.Title != "" {
		tr.e.maybeApplyAgentTopicTitle(tr.task.topicID, sig.act.Title)
	}
	if reply.ID == "" {
		if tr.task.parallel == nil || sig.explicit {
			tr.e.settleTopicWhenIdle(tr.task.topicID, tr.agent.ID, "")
		}
		return
	}
	// Post-completion trigger chain: explicit action -> optional single-handoff return -> endless -> quiet idle.
	if tr.task.parallel == nil || sig.explicit {
		tr.e.handlePostCompletionWithReturn(tr.task.topicID, tr.agent, reply, tr.allAgents, tr.task.returnToAgentID, sig.proposedApproval)
	}
}

func (tr *turnRunner) consumeSlotSignals() turnSlotSignals {
	tr.e.mu.Lock()
	defer tr.e.mu.Unlock()
	act := tr.slot.pendingAction
	explicit := act != nil && (act.Action == "handoff" || act.Action == "parallel")
	sig := turnSlotSignals{
		pingReason:           tr.slot.pingReason,
		proposedApproval:     tr.slot.proposedApproval,
		peerRepliedOutOfBand: tr.slot.peerRepliedOutOfBand,
		act:                  act,
		archive:              tr.slot.pendingArchive,
		explicit:             explicit,
		suppressReturn:       tr.slot.proposedApproval || tr.slot.pingReason != "" || explicit,
		cancelReason:         tr.slot.cancelReason,
		cancelTopicNote:      tr.slot.cancelTopicNote,
	}
	tr.slot.pendingAction = nil
	tr.slot.pendingThenExplicit = false
	tr.slot.pendingArchive = nil
	tr.slot.finalizing = true
	tr.slot.cancelReason = ""
	tr.slot.cancelTopicNote = ""
	return sig
}

func (tr *turnRunner) publishMessageDoneAndIdle(msg store.Message) {
	e := tr.e
	task := tr.task
	e.broker.Publish(task.topicID, SSEEvent{Type: "message_done", Data: msg})
	e.mu.Lock()
	hasQueued := len(tr.slot.queue) > 0
	e.mu.Unlock()
	if !(msg.Status == store.StatusInterrupted && hasQueued) {
		tr.publishAgentStatus(map[string]any{"agentId": tr.agent.ID, "status": "idle"})
	}
}

func (tr *turnRunner) handleNonCompleteFinalStatus(msg store.Message, sig turnSlotSignals, totalRetries int) bool {
	e := tr.e
	task := tr.task
	nonComplete := msg.Status != store.StatusComplete || tr.ctx.Err() != nil
	if nonComplete && sig.explicit && sig.act != nil && len(sig.act.Targets) > 0 {
		tr.reportDiscardedHandoff(msg, sig.act)
	}
	// Failure bubbles directly to human ("出错了").
	if msg.Status == store.StatusError {
		errNote := formatTopicErrorNote(tr.agent.DisplayName, tr.errPhase, tr.finalCls, tr.errText, totalRetries)
		e.updateTopicStatus(task.topicID, store.TopicError, errNote)
		if tr.finalCls.Kind == ErrorKindAuth {
			e.broker.Publish(task.topicID, SSEEvent{
				Type: "auth_required",
				Data: map[string]any{
					"topicId":   task.topicID,
					"messageId": msg.ID,
					"agentId":   tr.agent.ID,
					"agentName": tr.agent.DisplayName,
					"adapter":   tr.agent.Adapter,
					"error":     msg.ErrorText,
				},
			})
		}
		if tr.channel == store.ChannelPublic && task.parallel == nil {
			e.maybeNotifySpawnReturnOnError(context.Background(), task.topicID, tr.agent.ID, msg, errNote)
		}
		return true
	}
	if msg.Status == store.StatusInterrupted && sig.cancelTopicNote != "" && tr.channel != store.ChannelDM {
		ctxBg := context.Background()
		if curTopic, tErr := e.store.GetTopic(ctxBg, task.topicID); tErr == nil && !curTopic.Archived {
			if updated, uErr := e.store.UpdateTopicStatus(ctxBg, task.topicID, store.TopicNeedsReply, sig.cancelTopicNote, sig.cancelTopicNote); uErr == nil {
				e.publishTopicUpdated(updated)
			}
		}
	}
	return nonComplete
}

func (tr *turnRunner) reportDiscardedHandoff(msg store.Message, act *store.ActionIntent) {
	reason := strings.TrimSpace(msg.ErrorText)
	if msg.Status == store.StatusError {
		if errText := strings.TrimSpace(tr.errText); errText != "" {
			reason = errText
		}
		if reason == "" {
			reason = "error"
		}
	} else if reason == "" {
		reason = "interrupted"
	}

	applog.Warn("engine", "handoff.discarded",
		"topic", applog.ShortID(tr.task.topicID),
		"from", tr.agent.ID,
		"action", act.Action,
		"targets", strings.Join(act.Targets, ","),
		"then", act.ThenNotify,
		"status", string(msg.Status),
		"reason", reason,
	)

	if tr.channel == store.ChannelDM {
		return
	}
	ctxBg := context.Background()
	curTopic, tErr := tr.e.store.GetTopic(ctxBg, tr.task.topicID)
	if tErr != nil || curTopic.Archived {
		return
	}

	nameByID := make(map[string]string, len(tr.allAgents))
	for _, a := range tr.allAgents {
		if dn := strings.TrimSpace(a.DisplayName); dn != "" {
			nameByID[a.ID] = dn
		}
	}
	labels := make([]string, 0, len(act.Targets))
	for _, id := range act.Targets {
		if dn, ok := nameByID[id]; ok {
			labels = append(labels, "@"+dn)
		} else {
			labels = append(labels, "@"+id)
		}
	}
	sep := i18n.Pick(tr.turnLocale, "、", ", ")
	targetText := strings.Join(labels, sep)
	fromName := strings.TrimSpace(tr.agent.DisplayName)
	if fromName == "" {
		fromName = tr.agent.ID
	}

	var notice string
	if msg.Status == store.StatusError {
		notice = i18n.Pick(
			tr.turnLocale,
			fmt.Sprintf("%s 本轮执行失败，已登记的交接（%s）未发出", fromName, targetText),
			fmt.Sprintf("%s turn failed; queued handoff (%s) was not dispatched", fromName, targetText),
		)
	} else {
		notice = i18n.Pick(
			tr.turnLocale,
			fmt.Sprintf("%s 本轮已中断，已登记的交接（%s）未发出", fromName, targetText),
			fmt.Sprintf("%s turn interrupted; queued handoff (%s) was not dispatched", fromName, targetText),
		)
	}
	tr.e.publishSystemNotice(tr.task.topicID, notice)
}

// tryDiscardEmptySplitTail cleans up an empty trailing segment created when a
// mid-turn steer opened a fresh segment right as the runtime exited cleanly.
func (tr *turnRunner) tryDiscardEmptySplitTail(
	msg store.Message,
	allSegMsgIDs []string,
	deferredSourceIDs []string,
	unansweredSteerIDs []string,
	sig turnSlotSignals,
) (bool, bool) {
	e := tr.e
	task := tr.task

	freshTail, gErr := e.store.GetMessage(context.Background(), msg.ID)
	if gErr != nil || len(freshTail.WorkRefs) > 0 {
		return false, false
	}
	if dErr := e.store.DeleteMessage(context.Background(), msg.ID); dErr != nil {
		return false, false
	}

	e.unregisterStream(msg.ID)
	if tr.isFreshLoopTurn {
		tr.finalizeFreshLoopTurn(true)
	} else {
		tr.persistCompletedSession(tr.seenAtStart, allSegMsgIDs, msg.ID)
	}
	e.broker.Publish(task.topicID, SSEEvent{Type: "message_deleted", Data: map[string]any{"messageId": msg.ID}})
	var prevMsg store.Message
	for i := len(allSegMsgIDs) - 1; i >= 0; i-- {
		if pid := allSegMsgIDs[i]; pid != "" && pid != msg.ID {
			if loaded, lErr := e.store.GetMessage(context.Background(), pid); lErr == nil {
				prevMsg = loaded
				break
			}
		}
	}
	deferArchive := sig.archive
	if tr.channel == store.ChannelDM {
		deferArchive = nil
	}
	published := false
	if deferArchive == nil && tr.channel == store.ChannelPublic && e.publishDeferredApprovalsForTurn(context.Background(), task.topicID, tr.agent.ID, prevMsg.ID, deferredSourceIDs) > 0 {
		published, sig.proposedApproval = true, true
	}
	if prevMsg.ID != "" && (sig.act != nil || sig.pingReason != "") {
		prevMsg.Action = sig.act
		if sig.pingReason != "" {
			prevMsg.PingReason = sig.pingReason
		}
		_ = e.store.UpdateMessage(context.Background(), prevMsg)
		e.broker.Publish(task.topicID, SSEEvent{Type: "message_done", Data: prevMsg})
	}
	if prevMsg.ID != "" {
		tr.emitTurnCompletedHooks(prevMsg, sig.suppressPeerBroadcast() || deferArchive != nil)
	}
	if !published && (deferArchive == nil || !deferArchive.force) && tr.tryRecoverUnansweredHumanSteer(msg, unansweredSteerIDs, sig) {
		return true, false
	}
	tr.publishAgentStatus(map[string]any{"agentId": tr.agent.ID, "status": "idle"})
	if deferArchive != nil {
		_ = e.store.DeleteDeferredApprovalsByMessages(context.Background(), task.topicID, deferredSourceIDs)
		tr.armDeferredArchive(deferArchive)
		return true, true
	}
	tr.completePublicTurn(prevMsg, sig)
	return true, published
}

type timeInterval struct {
	start time.Duration
	end   time.Duration
}

func (tr *turnRunner) recordToolInterval(startedAt, endedAt time.Time) {
	if tr.turnStart.IsZero() || !endedAt.After(startedAt) {
		return
	}
	startOff := startedAt.Sub(tr.turnStart)
	endOff := endedAt.Sub(tr.turnStart)
	if startOff < 0 {
		startOff = 0
	}
	if endOff <= startOff {
		return
	}
	tr.toolIntervals = append(tr.toolIntervals, timeInterval{start: startOff, end: endOff})
}

func mergeTimeIntervalsMS(intervals []timeInterval, clampEnd time.Duration) int64 {
	if len(intervals) == 0 || clampEnd <= 0 {
		return 0
	}
	clipped := make([]timeInterval, 0, len(intervals))
	for _, iv := range intervals {
		s, e := iv.start, iv.end
		if s < 0 {
			s = 0
		}
		if e > clampEnd {
			e = clampEnd
		}
		if e > s {
			clipped = append(clipped, timeInterval{start: s, end: e})
		}
	}
	if len(clipped) == 0 {
		return 0
	}
	sort.Slice(clipped, func(i, j int) bool {
		if clipped[i].start != clipped[j].start {
			return clipped[i].start < clipped[j].start
		}
		return clipped[i].end < clipped[j].end
	})
	var total time.Duration
	curS, curE := clipped[0].start, clipped[0].end
	for _, iv := range clipped[1:] {
		if iv.start <= curE {
			if iv.end > curE {
				curE = iv.end
			}
		} else {
			total += curE - curS
			curS, curE = iv.start, iv.end
		}
	}
	total += curE - curS
	return total.Milliseconds()
}

func (tr *turnRunner) buildFinalUsage() (wallMS int64, ttftMS int64, resolvedModel string, usage *store.Usage) {
	var wallDur time.Duration
	if !tr.turnStart.IsZero() {
		wallDur = time.Since(tr.turnStart)
		if wallDur < 0 {
			wallDur = 0
		}
	}
	wallMS = wallDur.Milliseconds()
	if !tr.firstContentAt.IsZero() && !tr.firstContentAt.Before(tr.turnStart) {
		ttftMS = tr.firstContentAt.Sub(tr.turnStart).Milliseconds()
	}
	resolvedModel = strings.TrimSpace(tr.observedModel)
	if resolvedModel == "" {
		resolvedModel = strings.TrimSpace(tr.agent.Model)
	}
	resolvedModel = tr.e.canonicalizeModel(tr.agent.Adapter, resolvedModel)
	reqModel := strings.TrimSpace(tr.reroutedFromModel)
	if reqModel == "" {
		reqModel = tr.requestedModel
	}
	finalEffort := strings.TrimSpace(tr.observedEffort)
	if finalEffort == "" {
		finalEffort = strings.TrimSpace(tr.effectiveEffort)
	}
	finalEffortSource := tr.effortSource
	if finalEffort != "" && finalEffortSource == "" {
		finalEffortSource = "default"
	}
	if tr.hasAccUsage {
		u := tr.accUsage
		usage = &u
	} else {
		usage = &store.Usage{}
	}
	if resolvedModel != "" {
		usage.Model = resolvedModel
	} else if usage.Model != "" {
		usage.Model = tr.e.canonicalizeModel(tr.agent.Adapter, usage.Model)
		resolvedModel = usage.Model
	}
	if reqModel != "" {
		usage.RequestedModel = reqModel
	}
	if finalEffort != "" {
		usage.ReasoningEffort = finalEffort
		usage.RequestedEffort = tr.resolvedRequestedEffort(finalEffort)
		usage.EffortSource = finalEffortSource
	}
	if usage.Adapter == "" {
		usage.Adapter = strings.TrimSpace(tr.agent.Adapter)
	}
	if usage.Account == "" && tr.executedAccount != "" {
		usage.Account = tr.executedAccount
	}
	if usage.DurationMS <= 0 {
		usage.DurationMS = wallMS
	}
	if toolMS := mergeTimeIntervalsMS(tr.toolIntervals, wallDur); toolMS > 0 {
		usage.ToolDurationMS = toolMS
	}
	if usage.TTFTMS <= 0 && ttftMS > 0 {
		usage.TTFTMS = ttftMS
	}
	usage.ToolCalls = tr.toolUseCount
	return wallMS, ttftMS, resolvedModel, usage
}

func (tr *turnRunner) applyFinalStatus(
	msg *store.Message,
	cancelReason, resolvedModel string,
	wallMS, ttftMS int64,
	totalRetries int,
	act *store.ActionIntent,
	turnPingReason string,
) {
	switch {
	case tr.ctx.Err() != nil:
		msg.Status = store.StatusInterrupted
		if cancelReason != "" {
			msg.ErrorText = cancelReason
		} else {
			msg.ErrorText = tr.errText
		}
		applog.Info("engine", "turn.interrupted",
			"topic", applog.ShortID(tr.task.topicID),
			"agent", tr.agent.ID,
			"adapter", tr.agent.Adapter,
			"dur", time.Duration(wallMS)*time.Millisecond,
			"tools", tr.toolUseCount,
			"reason", msg.ErrorText,
		)
	case tr.errText != "":
		msg.Status = store.StatusError
		msg.ErrorText = formatErrorForUser(tr.finalCls, tr.errText, totalRetries)
		if tr.finalCls.Kind == ErrorKindAuth {
			tr.e.notifyAuthFailure(tr.agent, tr.finalCls.Summary)
		} else if tr.finalCls.Kind == ErrorKindQuotaExhausted {
			tr.e.notifyQuotaExhausted(tr.agent, tr.errText)
		}
		applog.Error("engine", "turn.fail",
			"topic", applog.ShortID(tr.task.topicID),
			"agent", tr.agent.ID,
			"adapter", tr.agent.Adapter,
			"model", resolvedModel,
			"phase", tr.errPhase,
			"kind", tr.finalCls.Kind,
			"retries", totalRetries,
			"dur", time.Duration(wallMS)*time.Millisecond,
			"tools", tr.toolUseCount,
			"err", tr.errText,
		)
	default:
		msg.Status = store.StatusComplete
		msg.ErrorText = ""
		actName := ""
		if act != nil {
			actName = act.Action
		}
		applog.Info("engine", "turn.done",
			"topic", applog.ShortID(tr.task.topicID),
			"agent", tr.agent.ID,
			"adapter", tr.agent.Adapter,
			"model", resolvedModel,
			"dur", time.Duration(wallMS)*time.Millisecond,
			"ttft", time.Duration(ttftMS)*time.Millisecond,
			"tools", tr.toolUseCount,
			"retries", totalRetries,
			"action", actName,
			"ping", turnPingReason != "",
		)
	}
}

func (tr *turnRunner) emitTurnCompletedHooks(reply store.Message, suppressPeerBroadcast bool) {
	tr.e.notifyTurnSuccess(tr.agent)
	if tr.channel == store.ChannelDM {
		return
	}
	tr.e.notifyPublicCompleted(tr.task.topicID)
	if suppressPeerBroadcast {
		return
	}
	if store.IsGroupTopicExternalKey(tr.tp.ExternalKey) {
		replyTo := strings.TrimSpace(tr.task.trigger.SenderName)
		tr.e.notifyGroupReply(context.Background(), tr.task.topicID, tr.agent, replyTo, reply)
	} else if store.IsFriendTopicExternalKey(tr.tp.ExternalKey) {
		replyTo := friendDirectOutboundReplyTo(tr.task.trigger)
		tr.e.notifyFriendDirectReply(context.Background(), tr.task.topicID, tr.agent, replyTo, reply)
	}
	// Long-term memory extraction is triggered when a local user public message is
	// persisted (engine/post.go + engine/queue.go), never on reply completion.
}

func (tr *turnRunner) persistCompletedSession(watermark int64, allSegMsgIDs []string, excludeMsgID string) {
	e := tr.e
	task := tr.task
	// If the CLI silently replaced the session ID mid-flight instead of resuming,
	// drop stale seen markers so the new CLI session recovers prior topic history next turn.
	if !tr.retriedFresh && tr.initialRequestedSessID != "" && tr.newSessID != "" && tr.newSessID != tr.initialRequestedSessID {
		_ = e.store.ClearAgentSession(context.Background(), task.topicID, tr.agent.ID)
	}
	seenBatch := make([]string, 0, len(tr.promptRes.DeliveredMessageIDs)+len(allSegMsgIDs))
	seenBatch = append(seenBatch, tr.promptRes.DeliveredMessageIDs...)
	for _, id := range allSegMsgIDs {
		if id != "" && id != excludeMsgID {
			seenBatch = append(seenBatch, id)
		}
	}
	_ = e.store.MarkMessagesSeen(context.Background(), task.topicID, tr.agent.ID, seenBatch)
	activeRoute := tr.activeRoute
	_ = e.store.UpsertAgentSession(context.Background(), store.AgentSession{
		TopicID:         task.topicID,
		AgentID:         tr.agent.ID,
		CLISessionID:    tr.newSessID,
		LastSeenSeq:     watermark,
		LastEffort:      tr.recordedLastEffort,
		LastContextHash: tr.env.hash,
		Route:           &activeRoute,
	})
}

func (tr *turnRunner) persistSessionBinding(msg store.Message, initialSeq int64, didSplit bool, allSegMsgIDs []string) {
	e := tr.e
	task := tr.task

	if tr.isFreshLoopTurn {
		tr.finalizeFreshLoopTurn(msg.Status == store.StatusComplete)
		return
	}

	if tr.finalCls.Kind == ErrorKindContextOverflow {
		tr.clearSessionBinding()
		return
	}
	if tr.clearStaleNonPrimaryStickyOnZeroProgressError(msg) {
		return
	}
	watermark := tr.seenAtStart
	if !didSplit && msg.Seq == initialSeq && msg.Seq > watermark {
		watermark = msg.Seq
	}
	if msg.Status == store.StatusComplete {
		tr.persistCompletedSession(watermark, allSegMsgIDs, "")
	} else if tr.hasModelProgress && tr.newSessID != "" && !tr.finalCls.SessionExpired {
		// Preserve valid CLI session binding when a turn fails or is interrupted AFTER
		// making progress, so a human follow-up ("继续") resumes instead of starting blank.
		if len(tr.promptRes.DeliveredMessageIDs) > 0 {
			_ = e.store.MarkMessagesSeen(context.Background(), task.topicID, tr.agent.ID, tr.promptRes.DeliveredMessageIDs)
		}
		preserveWatermark := tr.sess.LastSeenSeq
		if tr.seenAtStart > preserveWatermark {
			preserveWatermark = tr.seenAtStart
		}
		activeRoute := tr.activeRoute
		_ = e.store.UpsertAgentSession(context.Background(), store.AgentSession{
			TopicID:         task.topicID,
			AgentID:         tr.agent.ID,
			CLISessionID:    tr.newSessID,
			LastSeenSeq:     preserveWatermark,
			LastEffort:      tr.recordedLastEffort,
			LastContextHash: tr.env.hash,
			Route:           &activeRoute,
		})
	} else if msg.Status == store.StatusError && !tr.hasModelProgress && !tr.finalCls.SessionExpired && !tr.retriedFresh && tr.initialRequestedSessID != "" && tr.persistedSessID != tr.initialRequestedSessID {
		// Restore the previously known good CLI session ID if a zero-progress failed attempt
		// emitted a different temporary session ID before failing.
		_ = e.store.UpsertAgentSession(context.Background(), store.AgentSession{
			TopicID:         task.topicID,
			AgentID:         tr.agent.ID,
			CLISessionID:    tr.initialRequestedSessID,
			LastSeenSeq:     tr.sess.LastSeenSeq,
			LastEffort:      tr.sessLastEffort,
			LastContextHash: tr.sessLastContextHash,
			Route:           tr.sess.Route,
		})
	}
}

func actionTargetsInclude(act *store.ActionIntent, agentID string) bool {
	if act == nil || strings.TrimSpace(agentID) == "" {
		return false
	}
	for _, t := range act.Targets {
		if t == agentID {
			return true
		}
	}
	return false
}

// mirrorQuietDMReply handles quiet DM turn completion: if the original peer is
// still running and we haven't already called `peer send` to them, steer our
// reply straight back (or fall back to a one-way quiet DM queue entry when
// Steer is unsupported or the turn closed mid-flight) and mirror cross-topic
// replies into the origin topic.
func (tr *turnRunner) mirrorQuietDMReply(msg store.Message) {
	e := tr.e
	task := tr.task

	if task.replyToAgentID == "" || strings.TrimSpace(msg.Content) == "" {
		return
	}
	replyTopicID := task.topicID
	isCrossReply := false
	if task.replyToTopicID != "" && task.replyToTopicID != task.topicID {
		replyTopicID = task.replyToTopicID
		isCrossReply = true
	}
	e.mu.Lock()
	alreadySent := tr.slot.dmSentTargets[slotKey{topicID: replyTopicID, agentID: task.replyToAgentID}]
	e.mu.Unlock()
	if alreadySent {
		return
	}

	replyBody := strings.TrimSpace(msg.Content)
	triggerMsg := msg
	if isCrossReply {
		backMsg, backErr := e.store.CreateMessage(context.Background(), store.Message{
			TopicID:          replyTopicID,
			Channel:          store.ChannelDM,
			SenderType:       store.SenderAgent,
			SenderName:       tr.agent.DisplayName,
			AgentID:          tr.agent.ID,
			RecipientAgentID: task.replyToAgentID,
			PeerTopicID:      task.topicID,
			PeerTopicTitle:   tr.tp.Title,
			PeerDirection:    store.PeerDirIn,
			Content:          replyBody,
			Status:           store.StatusComplete,
			HopDepth:         task.hopDepth,
		})
		if backErr != nil {
			return
		}
		e.broker.Publish(replyTopicID, SSEEvent{Type: "message_created", Data: backMsg})
		triggerMsg = backMsg
	}

	targetKey := slotKey{topicID: replyTopicID, agentID: task.replyToAgentID}
	e.mu.Lock()
	targetActive := (e.slots[targetKey] != nil && e.slots[targetKey].busy) || len(e.remoteSlots[targetKey]) > 0
	targetStopEpoch := e.slotCoord.topicStopEpoch[replyTopicID]
	e.mu.Unlock()
	if !targetActive {
		if isCrossReply {
			e.publishTopicSnapshot(replyTopicID)
		}
		return
	}

	replySteer := formatQuietDMReplySteerText(tr.turnLocale, tr.agent, tr.tp, replyBody, isCrossReply)
	if ok, _ := e.steerActive(steerRequest{
		topicID:   replyTopicID,
		agentID:   task.replyToAgentID,
		text:      replySteer,
		seenMsgID: triggerMsg.ID,
	}); ok {
		if isCrossReply {
			e.publishTopicSnapshot(replyTopicID)
		}
		return
	}

	e.mu.Lock()
	drainingOrStopping := e.handover.draining || e.handover.shuttingDown || e.handover.resetPending
	e.mu.Unlock()
	if drainingOrStopping {
		return
	}

	// Adapter does not support mid-turn Steer (e.g. ErrSteerUnsupported) or the
	// active turn closed in the race window: enqueue a one-way quiet DM follow-up
	// so the originator processes the reply immediately after its turn ends.
	// Leave replyToAgentID/replyToTopicID empty so this mirrored follow-up never
	// auto-mirrors back and ping-pongs between two DM turns; the originator can
	// still explicitly call `peer send` (or `handoff` in its own topic) if needed.
	if err := e.enqueue(queuedTask{
		topicID:          replyTopicID,
		agentID:          task.replyToAgentID,
		trigger:          triggerMsg,
		replyChannel:     store.ChannelDM,
		hopDepth:         task.hopDepth + 1,
		requireStopEpoch: true,
		stopEpoch:        targetStopEpoch,
	}); err != nil && !errors.Is(err, context.Canceled) {
		applog.Warn("engine", "dm.mirror.enqueue_fail",
			"topic", applog.ShortID(replyTopicID),
			"agent", task.replyToAgentID,
			"from", tr.agent.ID,
			"err", err,
		)
	}
}

func formatQuietDMReplySteerText(loc i18n.Locale, fromAgent store.Agent, fromTopic store.Topic, replyBody string, isCrossReply bool) string {
	if isCrossReply {
		if i18n.IsEnglish(loc) {
			return fmt.Sprintf(
				"[Cross-topic DM Reply · from %s (@%s) in topic \"%s\" (%s)]\n%s",
				fromAgent.DisplayName, fromAgent.ID, fromTopic.Title, fromTopic.ID, replyBody,
			)
		}
		return fmt.Sprintf(
			"[跨话题私聊回复 · 来自话题「%s」(%s) 的 %s (@%s)]\n%s",
			fromTopic.Title, fromTopic.ID, fromAgent.DisplayName, fromAgent.ID, replyBody,
		)
	}
	if i18n.IsEnglish(loc) {
		return fmt.Sprintf(
			"[Peer DM Reply · from %s (@%s)]\n%s",
			fromAgent.DisplayName, fromAgent.ID, replyBody,
		)
	}
	return fmt.Sprintf(
		"[同伴私聊回复 · 来自 %s (@%s)]\n%s",
		fromAgent.DisplayName, fromAgent.ID, replyBody,
	)
}
