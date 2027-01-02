package engine

import (
	"context"
	"fmt"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (e *Engine) handlePostCompletion(topicID string, speaker store.Agent, reply store.Message, agents []store.Agent) {
	e.handlePostCompletionWithReturn(topicID, speaker, reply, agents, "", false)
}

func (e *Engine) resolveSingleHandoffReturnTarget(topicID, speakerID string, reply store.Message, explicit string, agents []store.Agent) (string, *store.Agent) {
	candidate := strings.TrimSpace(explicit)
	if candidate == "" && strings.TrimSpace(reply.TriggerMessageID) != "" {
		if parent, err := e.store.GetMessage(context.Background(), reply.TriggerMessageID); err == nil && parent.Action != nil {
			if parent.Action.Action == "handoff" && len(parent.Action.Targets) == 1 && parent.Action.Targets[0] == speakerID {
				candidate = strings.TrimSpace(parent.Action.ThenNotify)
			}
		}
	}
	if candidate == "" || strings.EqualFold(candidate, "human") || candidate == speakerID {
		return "", nil
	}
	for _, a := range agents {
		if a.ID == candidate && a.IsCallable() {
			return a.ID, &a
		}
	}
	return candidate, nil
}

func (e *Engine) maybeReturnSingleHandoffWithErr(topicID string, speaker store.Agent, reply store.Message, agents []store.Agent, explicitReturn string, suppressReturn bool) (bool, string, error) {
	if suppressReturn || strings.TrimSpace(reply.PingReason) != "" {
		return false, "", nil
	}
	liveAgents := agents
	if fresh, err := e.listResolvedAgents(context.Background()); err == nil {
		liveAgents = fresh
	}
	returnTo, matched := e.resolveSingleHandoffReturnTarget(topicID, speaker.ID, reply, explicitReturn, liveAgents)
	if returnTo == "" {
		return false, "", nil
	}
	if e.isDraining() {
		if onDel := e.getOnDelegate(); onDel != nil {
			onDel(topicID, speaker.ID, reply.ID, returnTo)
			return true, "", nil
		}
	}
	if matched == nil {
		return true, fmt.Sprintf("回传 @%s 失败", returnTo), fmt.Errorf("接收成员不可用")
	}
	if matched.QuotaExhausted {
		return true, fmt.Sprintf("回传 @%s 失败", returnTo), fmt.Errorf("当前%s，已跳过自动回传", quotaExhaustedReason(*matched, e.resolvedLocale(context.Background())))
	}
	e.resetEndlessNoToolStreak(topicID)
	returnGoal := fmt.Sprintf("验收 %s 的产出，决定下一步推进或向人类统一汇报", speaker.DisplayName)
	applog.Info("engine", "handoff.return", "topic", applog.ShortID(topicID), "from", speaker.ID, "to", returnTo, "hop", reply.HopDepth+1)
	if err := e.dispatchHandoffReturn(topicID, returnTo, speaker.DisplayName, returnGoal, reply, reply.HopDepth+1); err != nil {
		return true, fmt.Sprintf("回传 @%s 失败", returnTo), err
	}
	return true, "", nil
}

// An intentionally omitted return is distinct from an unreachable coordinator.
func (e *Engine) resolveParallelReturn(ctx context.Context, target string, suppressed bool) (string, string, error) {
	switch {
	case strings.EqualFold(target, "human"):
		return "", "human", nil
	case target == "":
		return "", "none", nil
	case suppressed:
		return "", "suppressed", nil
	}
	ag, err := e.getResolvedAgent(ctx, target)
	if err != nil {
		return "", "unavailable", err
	}
	if !ag.IsCallable() {
		return "", "unavailable", fmt.Errorf("接收成员不可用")
	}
	if ag.QuotaExhausted {
		return "", "quota_exhausted", fmt.Errorf("当前%s，已跳过自动汇总回传", quotaExhaustedReason(ag, e.resolvedLocale(ctx)))
	}
	return target, "agent", nil
}

func (e *Engine) reportHandoffFailure(topicID, what string, err error, excludeAgentID string, reply store.Message) {
	if note := e.reportDeliveryFailure(topicID, what, err, excludeAgentID); note != "" && reply.Channel == store.ChannelPublic {
		e.maybeNotifySpawnReturnOnError(context.Background(), topicID, excludeAgentID, reply, note)
	}
}

func (e *Engine) reportDeliveryFailure(topicID, what string, err error, excludeAgentID string, idleKnown ...bool) string {
	idle := len(idleKnown) > 0 && idleKnown[0]
	if len(idleKnown) == 0 {
		e.mu.Lock()
		idle = !e.topicHasBusyLocked(topicID, excludeAgentID)
		e.mu.Unlock()
	}
	applog.Error("engine", "delivery.failed", "topic", applog.ShortID(topicID), "what", what, "err", err)
	text := fmt.Sprintf("%s：%v", what, err)
	e.publishSystemNotice(topicID, text)
	if idle {
		e.updateTopicStatus(topicID, store.TopicError, text)
		return text
	}
	return ""
}

// deliverOrQueueTargets routes each target to the persistent queue when the topic
// queue is paused or the target is busy, and dispatches remaining idle targets directly.
// Busy targets are persisted first so partial failures never duplicate already-dispatched work.
func (e *Engine) deliverOrQueueTargets(
	ctx context.Context,
	topicID string,
	targetIDs []string,
	entry store.QueueEntry,
	req dispatchRequest,
	enqueueErrLabel string,
	dispatchErrLabel string,
) error {
	paused, qErr := e.store.IsTopicQueuePaused(ctx, topicID)
	if qErr != nil {
		return fmt.Errorf("read topic queue state: %w", qErr)
	}
	var idleIDs, busyIDs []string
	for _, id := range targetIDs {
		if paused || e.isAgentActive(topicID, id) {
			busyIDs = append(busyIDs, id)
		} else {
			idleIDs = append(idleIDs, id)
		}
	}
	var enqErr error
	if len(busyIDs) > 0 {
		entry.TopicID = topicID
		entry.PendingTargets = busyIDs
		if entry.SourceMessageID == "" {
			entry.SourceMessageID = req.trigger.ID
		}
		if entry.Mode == "" {
			entry.Mode = string(req.mode)
		}
		if entry.HandoffGoal == "" {
			entry.HandoffGoal = req.handoffGoal
		}
		if entry.RoutingNote == "" {
			entry.RoutingNote = req.routingNote
		}
		if entry.HopDepth == 0 {
			entry.HopDepth = req.hopDepth
		}
		if _, err := e.enqueuePersistentEntry(ctx, entry); err != nil {
			enqErr = fmt.Errorf("%s: %w", enqueueErrLabel, err)
		}
	}
	if len(idleIDs) > 0 {
		req.topicID = topicID
		req.targets = idleIDs
		if err := e.dispatch(req); err != nil && enqErr == nil {
			if dispatchErrLabel != "" {
				enqErr = fmt.Errorf("%s: %w", dispatchErrLabel, err)
			} else {
				enqErr = err
			}
		}
	}
	return enqErr
}

func (e *Engine) dispatchHandoffReturn(topicID, returnTo, senderName, returnGoal string, reply store.Message, hop int) error {
	return e.deliverOrQueueTargets(
		context.Background(),
		topicID,
		[]string{returnTo},
		store.QueueEntry{SourceType: store.QueueSourceHandoff, SenderName: senderName, Content: returnGoal},
		dispatchRequest{mode: ModeExecute, trigger: reply, handoffGoal: returnGoal, hopDepth: hop},
		fmt.Sprintf("enqueue handoff return to %s", returnTo),
		fmt.Sprintf("dispatch handoff return to %s", returnTo),
	)
}

func (e *Engine) dispatchPostCompletionExplicit(topicID string, speaker store.Agent, reply store.Message, agents []store.Agent, returnToAgentID string, suppressReturn bool) (handled bool, failWhat string, failErr error) {
	// Explicit actions.
	if reply.Action != nil {
		switch reply.Action.Action {
		case "handoff":
			if len(reply.Action.Targets) == 0 {
				return false, "", nil
			}
			if e.isDraining() {
				if onDel := e.getOnDelegate(); onDel != nil {
					onDel(topicID, speaker.ID, reply.ID, "")
					return true, "", nil
				}
			}
			applog.Info("engine", "handoff", "topic", applog.ShortID(topicID), "from", speaker.ID, "to", reply.Action.Targets[0], "mode", "handoff", "hop", reply.HopDepth+1)
			e.resetEndlessNoToolStreak(topicID)
			handoffTarget := reply.Action.Targets[0]
			summary := strings.TrimSpace(reply.Action.Goal)
			if summary == "" {
				summary = summarizeSteerPreview(reply.Content, nil)
			}
			if err := e.deliverOrQueueTargets(
				context.Background(),
				topicID,
				reply.Action.Targets[:1],
				store.QueueEntry{SourceType: store.QueueSourceHandoff, SenderName: speaker.DisplayName, Content: summary},
				dispatchRequest{
					mode:           ModeExecute,
					trigger:        reply,
					handoffGoal:    reply.Action.Goal,
					effortOverride: reply.Action.Effort,
					hopDepth:       reply.HopDepth + 1,
					thenNotify:     reply.Action.ThenNotify,
				},
				fmt.Sprintf("enqueue handoff to %s", handoffTarget),
				"",
			); err != nil {
				return true, fmt.Sprintf("交接 @%s 失败", handoffTarget), err
			}
			return true, "", nil
		case "parallel":
			if len(reply.Action.Targets) == 0 {
				return false, "", nil
			}
			if e.isDraining() {
				if onDel := e.getOnDelegate(); onDel != nil {
					onDel(topicID, speaker.ID, reply.ID, "")
					return true, "", nil
				}
			}
			then := strings.TrimSpace(reply.Action.ThenNotify)
			if then == "" {
				then = speaker.ID
			}
			applog.Info("engine", "handoff", "topic", applog.ShortID(topicID), "from", speaker.ID, "to", strings.Join(reply.Action.Targets, ","), "mode", "parallel", "then", then, "hop", reply.HopDepth+1)
			e.resetEndlessNoToolStreak(topicID)
			if err := e.dispatch(dispatchRequest{
				topicID:        topicID,
				targets:        reply.Action.Targets,
				mode:           ModeIdeate,
				trigger:        reply,
				handoffGoal:    reply.Action.Goal,
				effortOverride: reply.Action.Effort,
				hopDepth:       reply.HopDepth + 1,
				thenNotify:     then,
				dispatches:     reply.Action.Dispatches,
			}); err != nil {
				return true, fmt.Sprintf("并行交接 %s 失败", strings.Join(reply.Action.Targets, "、")), err
			}
			return true, "", nil
		}
	}

	// Single-target handoff with --then auto-returns control to coordinator/caller on clean finish.
	if handled, failWhat, failErr := e.maybeReturnSingleHandoffWithErr(topicID, speaker, reply, agents, returnToAgentID, suppressReturn); handled {
		return true, failWhat, failErr
	}
	return false, "", nil
}

func (e *Engine) handlePostCompletionWithReturn(topicID string, speaker store.Agent, reply store.Message, agents []store.Agent, returnToAgentID string, suppressReturn bool) {
	if handled, failWhat, failErr := e.dispatchPostCompletionExplicit(topicID, speaker, reply, agents, returnToAgentID, suppressReturn); handled {
		if failErr != nil {
			e.reportHandoffFailure(topicID, failWhat, failErr, speaker.ID, reply)
		}
		return
	}

	// Default rule: endless mode hands baton back to coordinator; otherwise quiet idle.
	if e.continueEndlessIfActive(topicID, speaker.ID, &reply) {
		return
	}
	e.settleTopicWhenIdleWithReply(topicID, speaker.ID, "", &reply)
}

func (e *Engine) topicHasBusyLocked(topicID, excludeAgentID string) bool {
	if e.slotCoord.pendingParallelFinals[topicID] > 0 || e.handover.pendingDelegates[topicID] > 0 {
		return true
	}
	for k, s := range e.slots {
		if k.topicID != topicID {
			continue
		}
		if excludeAgentID != "" && k.agentID == excludeAgentID {
			if len(s.queue) > 0 {
				return true
			}
			continue
		}
		if s.busy || len(s.queue) > 0 {
			return true
		}
	}
	for k, list := range e.remoteSlots {
		if k.topicID != topicID || len(list) == 0 {
			continue
		}
		if excludeAgentID != "" && k.agentID == excludeAgentID {
			continue
		}
		return true
	}
	return false
}

// settleWorkingTopicIfIdle runs as a safety net when the last slot for a topic drains
// (preventing a parallel sibling race where both slots see each other busy before
// returning to drainSlot). It only transitions if the topic is still in `working`.
func (e *Engine) settleWorkingTopicIfIdle(topicID string) bool {
	return e.settleWorkingTopicIfIdleExcluding(topicID, "")
}

func (e *Engine) settleInterruptedDM(tp store.Topic, agentID string) {
	ctx := context.Background()
	if !tp.Archived && !e.busyOrEndlessPending(tp.ID, agentID) {
		if updated, err := e.store.ClearInterruptedSubtopic(ctx, tp); err == nil && updated.Status == store.TopicIdle {
			e.publishTopicUpdated(updated)
			e.maybeNotifySpawnReturnOnIdle(ctx, updated, agentID, nil)
		}
	}
}

func (e *Engine) busyOrEndlessPending(topicID, excludeAgentID string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	_, timerPending := e.endless.timers[topicID]
	return e.topicHasBusyLocked(topicID, excludeAgentID) || timerPending
}

// settleWorkingTopicIfIdleExcluding settles a `working` topic once no slot other than
// excludeAgentID remains busy (also used when a concurrent quiet DM outlives a public turn).
func (e *Engine) settleWorkingTopicIfIdleExcluding(topicID, excludeAgentID string) bool {
	return e.settleWorkingTopic(topicID, excludeAgentID, false)
}

func (e *Engine) settleWorkingTopic(topicID, excludeAgentID string, stopped bool) bool {
	ctx := context.Background()
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil || tp.Archived || tp.Status != store.TopicWorking {
		return false
	}
	if e.busyOrEndlessPending(topicID, excludeAgentID) {
		return false
	}
	if !stopped && e.continueEndlessIfActive(topicID, excludeAgentID, nil) {
		return false
	}
	if tp.NeedsReplyNote != "" {
		if updated, err := e.store.UpdateTopicStatus(ctx, topicID, store.TopicNeedsReply, tp.NeedsReplyNote, tp.NeedsReplyNote); err == nil {
			e.publishTopicUpdated(updated)
			return true
		}
	} else {
		idleNote := ""
		if !stopped {
			idleNote = e.pendingWakeStatusNote(topicID)
		}
		if updated, err := e.store.UpdateTopicStatus(ctx, topicID, store.TopicIdle, idleNote, ""); err == nil {
			e.publishTopicUpdated(updated)
			if !stopped {
				e.maybeNotifySpawnReturnOnIdle(ctx, updated, excludeAgentID, nil)
			} else {
				e.resumeWaitingParentLoop(ctx, updated)
			}
			return true
		}
	}
	return false
}

// settleTopicWhenIdle transitions the topic once no other agents are running or queued.
// If any agent explicitly called PingHuman during the round (`NeedsReplyNote != ""`),
// it lands on `needs_reply` so parallel siblings never overwrite a peer's `@human` ping.
// Otherwise it lands quietly on `idle` while preserving any `error` state.
func (e *Engine) settleTopicWhenIdle(topicID, finishingAgentID, fallbackNote string) {
	e.settleTopicWhenIdleWithReply(topicID, finishingAgentID, fallbackNote, nil)
}

func (e *Engine) settleTopicWhenIdleWithReply(topicID, finishingAgentID, fallbackNote string, replyHint *store.Message) {
	e.mu.Lock()
	draining := e.handover.draining
	onDel := e.handover.onDelegate
	otherBusy := e.topicHasBusyLocked(topicID, finishingAgentID)
	e.mu.Unlock()
	if draining {
		if !otherBusy && onDel != nil && replyHint != nil && replyHint.ID != "" {
			onDel(topicID, finishingAgentID, replyHint.ID, "")
		}
		return
	}

	ctx := context.Background()
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil || tp.Archived {
		return
	}
	if otherBusy {
		// Broadcast refreshed unreadCount even while sibling agents are still running.
		e.publishTopicUpdated(tp)
		return
	}
	if tp.NeedsReplyNote != "" {
		if updated, err := e.store.UpdateTopicStatus(ctx, topicID, store.TopicNeedsReply, tp.NeedsReplyNote, tp.NeedsReplyNote); err == nil {
			e.publishTopicUpdated(updated)
		}
	} else if tp.Status != store.TopicError {
		idleNote := fallbackNote
		if idleNote == "" {
			idleNote = e.pendingWakeStatusNote(topicID)
		}
		if updated, err := e.store.UpdateTopicStatus(ctx, topicID, store.TopicIdle, idleNote, ""); err == nil {
			e.publishTopicUpdated(updated)
			e.maybeNotifySpawnReturnOnIdle(ctx, updated, finishingAgentID, replyHint)
		}
	}
}

func (e *Engine) updateTopicStatus(topicID string, status store.TopicStatus, note string) {
	ctx := context.Background()
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil || tp.Archived {
		return
	}
	if updated, err := e.store.UpdateTopicStatus(ctx, topicID, status, note, tp.NeedsReplyNote); err == nil {
		e.publishTopicUpdated(updated)
	}
}
