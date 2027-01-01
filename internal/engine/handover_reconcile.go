package engine

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// resolveUpstreamSlotMessage finds the terminal SQLite message for an upstream slot,
// following mid-turn steer segment rotations and empty split-tail deletions.
func (e *Engine) resolveUpstreamSlotMessage(ctx context.Context, topicID, agentID, slotMsgID string, slotChannel store.MessageChannel) (store.Message, bool, error) {
	if e.store == nil || topicID == "" || agentID == "" {
		return store.Message{}, false, nil
	}
	wantCh := normalizeChannel(slotChannel)
	e.mu.Lock()
	var localActiveMsgID string
	if s := e.slots[slotKey{topicID: topicID, agentID: agentID}]; s != nil && s.busy {
		localActiveMsgID = s.activeMsgID
	}
	e.mu.Unlock()

	if slotMsgID != "" {
		msg, err := e.store.GetMessage(ctx, slotMsgID)
		if err == nil {
			if msg.SenderType != store.SenderAgent || msg.Status == store.StatusStreaming || msg.Action != nil {
				return msg, true, nil
			}
			after, listErr := e.store.ListMessages(ctx, topicID, msg.Seq)
			if listErr != nil {
				return msg, true, nil
			}
			cur := msg
			for _, m := range after {
				if localActiveMsgID != "" && m.ID == localActiveMsgID {
					break
				}
				if m.TriggerMessageID == cur.ID && (m.SenderType == store.SenderAgent || (m.SenderType == store.SenderSystem && m.ApprovalID == "")) {
					break
				}
				if m.SenderType == store.SenderAgent && m.AgentID == agentID && normalizeChannel(m.Channel) == normalizeChannel(cur.Channel) {
					cur = m
				}
			}
			return cur, true, nil
		}
		if !errors.Is(err, store.ErrNotFound) {
			return store.Message{}, false, err
		}
	}

	recent, err := e.store.ListRecentMessages(ctx, topicID, 16)
	if err != nil {
		return store.Message{}, false, err
	}
	var prevIdx = -1
	for i := len(recent) - 1; i >= 0; i-- {
		m := recent[i]
		if localActiveMsgID != "" && m.ID == localActiveMsgID {
			continue
		}
		if m.SenderType == store.SenderAgent && m.AgentID == agentID && normalizeChannel(m.Channel) == wantCh {
			prevIdx = i
			break
		}
	}
	if prevIdx < 0 {
		return store.Message{}, false, nil
	}
	prev := recent[prevIdx]
	// When an empty split tail was deleted (slotMsgID not found), check whether an
	// unanswered public human steer or wakeable approval receipt arrived after the
	// sealed segment; if so, recover that steer instead of firing --then on the stale segment.
	if slotMsgID != "" && prev.Channel == store.ChannelPublic && prev.Status == store.StatusComplete && prev.Action == nil && strings.TrimSpace(prev.PingReason) == "" {
		var steer store.Message
		for _, m := range recent[prevIdx+1:] {
			if m.Channel != store.ChannelPublic {
				continue
			}
			if m.SenderType == store.SenderUser || isWakeableApprovalReceipt(ctx, e.store, m) {
				steer = m
			}
		}
		if steer.ID != "" {
			return steer, true, nil
		}
	}
	return prev, true, nil
}

// reconcileCompletedUpstreamSlot durably reconciles an upstream slot's post-completion
// work from SQLite so dropped bridge control events or fast-exiting multi-generation
// predecessors never silently discard handoffs, parallel dispatches, --then returns,
// subtopic returns, or endless continuations.
func (e *Engine) reconcileCompletedUpstreamSlot(topicID, agentID, msgID string, channel store.MessageChannel, returnTo string) {
	if topicID == "" || agentID == "" || e.store == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	msg, ok, err := e.resolveUpstreamSlotMessage(ctx, topicID, agentID, msgID, channel)
	if err != nil {
		applog.Warn("engine", "handover.reconcile_load_failed",
			"topic", applog.ShortID(topicID), "agent", agentID, "msg", applog.ShortID(msgID), "err", err)
		return
	}
	if !ok || msg.Status == store.StatusStreaming {
		return
	}
	if msg.Status == store.StatusInterrupted {
		if msg.Channel != store.ChannelDM && !e.isStopping() {
			e.settleWorkingTopicIfIdle(topicID)
		}
		return
	}
	if msg.Status == store.StatusComplete {
		if msg.Channel == store.ChannelDM {
			if msg.Action != nil && (msg.Action.Action == "handoff" || msg.Action.Action == "parallel") {
				e.scheduleDelegatedPostCompletion(topicID, agentID, msg.ID, returnTo)
			} else if !e.isStopping() {
				e.settleWorkingTopicIfIdle(topicID)
			}
			return
		}
		e.scheduleDelegatedPostCompletion(topicID, agentID, msg.ID, returnTo)
		return
	}
	if msg.Status == store.StatusError && msg.Channel != store.ChannelDM {
		e.scheduleDelegatedPostCompletion(topicID, agentID, msg.ID, returnTo)
	}
}

func (e *Engine) hasActiveOrQueuedTrigger(topicID, triggerMsgID string) bool {
	if triggerMsgID == "" {
		return false
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	for k, s := range e.slots {
		if k.topicID != topicID || s == nil {
			continue
		}
		if s.busy && s.activeTriggerID == triggerMsgID {
			return true
		}
		for _, task := range s.queue {
			if task.trigger.ID == triggerMsgID {
				return true
			}
		}
	}
	return false
}

func (e *Engine) isPostCompletionAlreadyFulfilled(ctx context.Context, topicID, speakerID string, reply store.Message) (bool, error) {
	if e.hasActiveOrQueuedTrigger(topicID, reply.ID) {
		return true, nil
	}
	after, err := e.store.ListMessages(ctx, topicID, reply.Seq)
	if err != nil {
		return false, err
	}
	for _, m := range after {
		if reply.SenderType != store.SenderAgent {
			if m.SenderType == store.SenderAgent && m.AgentID == speakerID && m.TriggerMessageID == reply.ID {
				return true, nil
			}
			continue
		}
		if m.TriggerMessageID == reply.ID && (m.SenderType == store.SenderAgent || (m.SenderType == store.SenderSystem && m.ApprovalID == "")) {
			return true, nil
		}
	}
	qs, qErr := e.store.GetTopicQueueState(ctx, topicID)
	if qErr != nil && !errors.Is(qErr, store.ErrNotFound) {
		return false, qErr
	}
	for _, item := range qs.Items {
		if item.SourceMessageID == reply.ID {
			return true, nil
		}
	}
	return false, nil
}

func (e *Engine) hasTurnApproval(ctx context.Context, topicID, sourceMsgID string) bool {
	if sourceMsgID == "" || e.store == nil {
		return false
	}
	aprs, err := e.store.ListApprovals(ctx, store.ApprovalFilter{TopicID: topicID, Limit: 50})
	if err != nil {
		return false
	}
	for _, a := range aprs {
		if a.SourceMessageID == sourceMsgID && a.Status != store.ApprovalCanceled {
			return true
		}
	}
	return false
}

func (e *Engine) markDelegateSeenLocked(replyMsgID string) bool {
	if replyMsgID == "" {
		return true
	}
	if e.handover.seenDelegates == nil {
		e.handover.seenDelegates = map[string]struct{}{}
	}
	if _, seen := e.handover.seenDelegates[replyMsgID]; seen {
		return false
	}
	if len(e.handover.seenDelegates) >= 256 {
		e.handover.seenDelegates = map[string]struct{}{}
	}
	e.handover.seenDelegates[replyMsgID] = struct{}{}
	return true
}

func (e *Engine) scheduleDelegatedPostCompletion(topicID, speakerID, replyMsgID, returnToAgentID string) bool {
	if topicID == "" || speakerID == "" || replyMsgID == "" {
		return false
	}
	e.mu.Lock()
	if e.handover.draining {
		e.recordDrainedDuringHandoverLocked(topicID, speakerID, replyMsgID, store.ChannelPublic, returnToAgentID, true)
		onDel := e.handover.onDelegate
		e.mu.Unlock()
		if onDel != nil {
			onDel(topicID, speakerID, replyMsgID, returnToAgentID)
			return true
		}
		return false
	}
	if e.handover.shuttingDown {
		e.mu.Unlock()
		applog.Warn("engine", "handover.delegate_dropped",
			"topic", applog.ShortID(topicID), "speaker", speakerID, "reply", applog.ShortID(replyMsgID), "reason", "shutting_down")
		return false
	}
	if !e.markDelegateSeenLocked(replyMsgID) {
		e.mu.Unlock()
		return false
	}
	e.trackTaskLocked()
	e.beginPendingDelegateLocked(topicID)
	e.mu.Unlock()

	go func() {
		defer e.finishTask()
		e.runDelegatedPostCompletion(topicID, speakerID, replyMsgID, returnToAgentID)
	}()
	return true
}

// tryReconcileParallelWorker preserves parallel-group join semantics across hot handover:
// individual workers never settle the topic or trigger subtopic return early, and once every
// member reaches a terminal state without an existing summary, exactly one summary + ThenNotify
// is finalized via finalizeParallelLocked.
func (e *Engine) tryReconcileParallelWorker(
	ctx context.Context,
	topicID string,
	speaker store.Agent,
	reply store.Message,
	suppressReturn bool,
) (handled bool, failWhat string, failErr error) {
	if reply.SenderType != store.SenderAgent || reply.Channel == store.ChannelDM || strings.TrimSpace(reply.TriggerMessageID) == "" {
		return false, "", nil
	}
	parent, err := e.store.GetMessage(ctx, reply.TriggerMessageID)
	if err != nil || parent.Action == nil || parent.Action.Action != "parallel" {
		return false, "", nil
	}
	targets := dedupeTargetIDs(parent.Action.Targets)
	if len(targets) <= 1 || !slices.Contains(targets, reply.AgentID) {
		return false, "", nil
	}

	if reply.Status == store.StatusComplete && reply.Action != nil && (reply.Action.Action == "handoff" || reply.Action.Action == "parallel") {
		if fulfilled, fErr := e.isPostCompletionAlreadyFulfilled(ctx, topicID, speaker.ID, reply); fErr == nil && !fulfilled {
			allAgents, aErr := e.listResolvedAgents(ctx)
			if aErr != nil {
				return true, "热交接后续读取成员列表失败", aErr
			}
			if _, fw, fe := e.dispatchPostCompletionExplicit(topicID, speaker, reply, allAgents, "", true); fe != nil {
				return true, fw, fe
			}
		}
	}

	afterParent, err := e.store.ListMessages(ctx, topicID, parent.Seq)
	if err != nil {
		return true, "热交接并行汇总读取消息失败", err
	}
	targetSet := make(map[string]bool, len(targets))
	for _, id := range targets {
		targetSet[id] = true
	}
	latestByTarget := make(map[string]store.Message, len(targets))
	for _, m := range afterParent {
		if m.TriggerMessageID != parent.ID {
			continue
		}
		if m.SenderType == store.SenderSystem && m.ApprovalID == "" {
			return true, "", nil
		}
		if m.SenderType == store.SenderAgent && targetSet[m.AgentID] {
			latestByTarget[m.AgentID] = m
		}
	}

	outcomes := make(map[string]store.MessageStatus, len(targets))
	groupSuppress := suppressReturn
	hasInterrupted := false
	for _, id := range targets {
		if id != reply.AgentID && e.isAgentActive(topicID, id) {
			return true, "", nil
		}
		m, ok := latestByTarget[id]
		if !ok || m.Status == store.StatusStreaming {
			return true, "", nil
		}
		if m.Status == store.StatusInterrupted {
			hasInterrupted = true
		}
		outcomes[id] = m.Status
		if m.PingReason != "" || (m.Action != nil && (m.Action.Action == "handoff" || m.Action.Action == "parallel")) || e.hasTurnApproval(ctx, topicID, m.ID) {
			groupSuppress = true
		}
	}
	if hasInterrupted {
		if tp, tErr := e.store.GetTopic(ctx, topicID); tErr == nil && tp.Status == store.TopicError {
			return true, "", nil
		}
	}

	thenNotify := strings.TrimSpace(parent.Action.ThenNotify)
	if thenNotify == "" {
		thenNotify = strings.TrimSpace(parent.AgentID)
	}
	e.mu.Lock()
	if e.handover.draining || e.handover.shuttingDown {
		e.mu.Unlock()
		return true, "", nil
	}
	if !e.markDelegateSeenLocked("parallel:" + parent.ID) {
		e.mu.Unlock()
		return true, "", nil
	}
	g := &parallelGroup{
		triggerID:      parent.ID,
		topicID:        topicID,
		thenNotify:     thenNotify,
		hopDepth:       parent.HopDepth + 1,
		targets:        targets,
		outcomes:       outcomes,
		stopEpoch:      e.slotCoord.topicStopEpoch[topicID],
		suppressReturn: groupSuppress,
	}
	e.finalizeParallelLocked(g)
	e.mu.Unlock()
	return true, "", nil
}

func (e *Engine) runDelegatedPostCompletion(topicID, speakerID, replyMsgID, returnToAgentID string) {
	released := false
	release := func() {
		if !released {
			released = true
			e.endPendingDelegate(topicID)
		}
	}
	defer func() {
		if !released {
			e.finishIngressDelegate(topicID)
		} else {
			e.recordIngressReplies(topicID)
		}
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	reply, err := e.store.GetMessage(ctx, replyMsgID)
	if err != nil {
		applog.Warn("engine", "handover.delegate_load_message_failed",
			"topic", applog.ShortID(topicID), "speaker", speakerID, "reply", applog.ShortID(replyMsgID), "err", err)
		release()
		if !errors.Is(err, store.ErrNotFound) {
			e.reportDeliveryFailure(topicID, "热交接后续读取消息失败", err, "")
		} else {
			e.settleWorkingTopicIfIdle(topicID)
		}
		return
	}
	speaker, err := e.getResolvedAgent(ctx, speakerID)
	if err != nil {
		applog.Warn("engine", "handover.delegate_load_agent_failed",
			"topic", applog.ShortID(topicID), "speaker", speakerID, "reply", applog.ShortID(replyMsgID), "err", err)
		release()
		e.reportDeliveryFailure(topicID, fmt.Sprintf("热交接后续读取成员 @%s 失败", speakerID), err, "")
		return
	}
	var suppressReturn bool
	if reply.SenderType == store.SenderAgent && reply.Status == store.StatusComplete {
		publishedDeferred := e.publishDeferredApprovalsForTurn(ctx, topicID, speaker.ID, reply.ID, []string{reply.ID})
		suppressReturn = publishedDeferred > 0 || strings.TrimSpace(reply.PingReason) != "" || e.hasTurnApproval(ctx, topicID, reply.ID)
	}
	if handled, failWhat, failErr := e.tryReconcileParallelWorker(ctx, topicID, speaker, reply, suppressReturn); handled {
		if failErr != nil {
			release()
			e.reportHandoffFailure(topicID, failWhat, failErr, "", reply)
		}
		return
	}
	if reply.Status == store.StatusError {
		release()
		e.maybeNotifySpawnReturnOnError(ctx, topicID, speaker.ID, reply, reply.ErrorText)
		return
	}
	fulfilled, fErr := e.isPostCompletionAlreadyFulfilled(ctx, topicID, speaker.ID, reply)
	if fErr != nil {
		applog.Warn("engine", "handover.delegate_check_fulfilled_failed",
			"topic", applog.ShortID(topicID), "speaker", speakerID, "reply", applog.ShortID(replyMsgID), "err", fErr)
		release()
		e.reportDeliveryFailure(topicID, "热交接后续校验状态失败", fErr, "")
		return
	}
	if fulfilled {
		return
	}
	if reply.SenderType != store.SenderAgent {
		if e.isDraining() {
			if onDel := e.getOnDelegate(); onDel != nil {
				onDel(topicID, speaker.ID, reply.ID, returnToAgentID)
			}
			return
		}
		note := i18n.Pick(e.resolvedLocale(ctx), "插话发生在回合收尾，自动续跑回复", "Steer arrived at turn end; continuing in a new turn")
		if err := e.dispatch(dispatchRequest{
			topicID:       topicID,
			targets:       []string{speaker.ID},
			mode:          ModeExecute,
			trigger:       reply,
			critique:      hasTag(reply.Content, "critique"),
			routingNote:   note,
			thenNotify:    returnToAgentID,
			prioritizeIDs: map[string]bool{speaker.ID: true},
		}); err != nil {
			release()
			e.reportDeliveryFailure(topicID, fmt.Sprintf("续跑 @%s 失败", speaker.ID), err, "")
		}
		return
	}
	allAgents, err := e.listResolvedAgents(ctx)
	if err != nil {
		applog.Warn("engine", "handover.delegate_list_agents_failed",
			"topic", applog.ShortID(topicID), "speaker", speakerID, "reply", applog.ShortID(replyMsgID), "err", err)
		release()
		e.reportDeliveryFailure(topicID, "热交接后续读取成员列表失败", err, "")
		return
	}
	if handled, failWhat, failErr := e.dispatchPostCompletionExplicit(topicID, speaker, reply, allAgents, returnToAgentID, suppressReturn); handled {
		if failErr != nil {
			release()
			e.reportHandoffFailure(topicID, failWhat, failErr, "", reply)
		}
		return
	}
	if reply.Channel == store.ChannelDM {
		release()
		e.settleWorkingTopicIfIdle(topicID)
		return
	}
	release()
	e.tryDrainTopic(topicID)
	if e.continueEndlessIfActive(topicID, speaker.ID, &reply) {
		return
	}
	e.settleTopicWhenIdleWithReply(topicID, speaker.ID, "", &reply)
}
