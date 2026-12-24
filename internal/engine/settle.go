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
			cp := a
			if a.QuotaExhausted {
				return "", &cp
			}
			return a.ID, &cp
		}
	}
	return "", nil
}

func (e *Engine) maybeReturnSingleHandoff(topicID string, speaker store.Agent, reply store.Message, agents []store.Agent, explicitReturn string, suppressReturn bool) bool {
	if suppressReturn || strings.TrimSpace(reply.PingReason) != "" {
		return false
	}
	liveAgents := agents
	if fresh, err := e.listResolvedAgents(context.Background()); err == nil && len(fresh) > 0 {
		liveAgents = fresh
	}
	returnTo, matched := e.resolveSingleHandoffReturnTarget(topicID, speaker.ID, reply, explicitReturn, liveAgents)
	if returnTo == "" {
		if matched != nil && matched.QuotaExhausted {
			reason := strings.TrimSpace(matched.QuotaExhaustedReason)
			if reason == "" {
				reason = "额度已耗尽"
			}
			e.publishSystemNotice(topicID, fmt.Sprintf("@%s 当前%s，已跳过自动回传", matched.DisplayName, reason))
		}
		return false
	}
	if e.isDraining() {
		if onDel := e.getOnDelegate(); onDel != nil {
			onDel(topicID, speaker.ID, reply.ID)
			return true
		}
	}
	returnGoal := fmt.Sprintf("验收 %s 的产出，决定下一步推进或向人类统一汇报", speaker.DisplayName)
	applog.Info("engine", "handoff.return", "topic", applog.ShortID(topicID), "from", speaker.ID, "to", returnTo, "hop", reply.HopDepth+1)
	if err := e.dispatchHandoffReturn(topicID, returnTo, speaker.DisplayName, returnGoal, reply, reply.HopDepth+1); err != nil {
		e.reportDeliveryFailure(topicID, fmt.Sprintf("回传 @%s 失败", returnTo), err, speaker.ID)
	}
	return true
}

// reportDeliveryFailure surfaces an asynchronous dispatch failure without claiming
// success: logs the raw error, posts a visible system notice, and marks the topic
// as TopicError only when no other member is still actively working there. While
// another member is busy the running state is preserved and the notice carries the
// error; excludeAgentID is the member whose turn produced this delivery failure.
func (e *Engine) reportDeliveryFailure(topicID, what string, err error, excludeAgentID string) {
	if err == nil {
		return
	}
	applog.Error("engine", "delivery.failed", "topic", applog.ShortID(topicID), "what", what, "err", err)
	text := fmt.Sprintf("%s：%v", what, err)
	e.publishSystemNotice(topicID, text)
	if e.hasOtherActiveWork(topicID, excludeAgentID) {
		return
	}
	e.updateTopicStatus(topicID, store.TopicError, text)
}

// hasOtherActiveWork reports whether any member other than excludeAgentID still
// has a busy or queued slot in topicID (local or draining remote).
func (e *Engine) hasOtherActiveWork(topicID, excludeAgentID string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	for k, s := range e.slots {
		if k.topicID != topicID || k.agentID == excludeAgentID {
			continue
		}
		if s != nil && (s.busy || len(s.queue) > 0) {
			return true
		}
	}
	for k, list := range e.remoteSlots {
		if k.topicID == topicID && k.agentID != excludeAgentID && len(list) > 0 {
			return true
		}
	}
	return false
}

// dispatchHandoffReturn enqueues or dispatches the return handoff back to returnTo.
// It returns the raw failure when the queue state cannot be read, the persistent
// enqueue fails, or the direct dispatch is rejected; callers must surface it.
func (e *Engine) dispatchHandoffReturn(topicID, returnTo, senderName, returnGoal string, reply store.Message, hop int) error {
	ctx := context.Background()
	paused, qErr := e.store.IsTopicQueuePaused(ctx, topicID)
	if qErr != nil {
		return fmt.Errorf("read topic queue state: %w", qErr)
	}
	if e.isAgentActive(topicID, returnTo) || paused {
		if _, err := e.enqueuePersistentEntry(ctx, store.QueueEntry{
			TopicID:         topicID,
			SourceType:      store.QueueSourceHandoff,
			SourceMessageID: reply.ID,
			SenderName:      senderName,
			Content:         returnGoal,
			PendingTargets:  []string{returnTo},
			Mode:            string(ModeExecute),
			HandoffGoal:     returnGoal,
			HopDepth:        hop,
		}); err != nil {
			return fmt.Errorf("enqueue handoff return to %s: %w", returnTo, err)
		}
		return nil
	}
	if err := e.dispatchTargets(topicID, []string{returnTo}, ModeExecute, reply, false, returnGoal, "", hop, ""); err != nil {
		return fmt.Errorf("dispatch handoff return to %s: %w", returnTo, err)
	}
	return nil
}

func (e *Engine) handlePostCompletionWithReturn(topicID string, speaker store.Agent, reply store.Message, agents []store.Agent, returnToAgentID string, suppressReturn bool) {
	// Explicit actions.
	if reply.Action != nil {
		switch reply.Action.Action {
		case "done":
			if e.maybeReturnSingleHandoff(topicID, speaker, reply, agents, returnToAgentID, suppressReturn) {
				return
			}
			if e.continueEndlessIfActive(topicID, speaker.ID, &reply) {
				return
			}
			e.settleTopicWhenIdleWithReply(topicID, speaker.ID, "", &reply, true)
			return
		case "handoff":
			if len(reply.Action.Targets) == 0 {
				e.settleTopicWhenIdleWithReply(topicID, speaker.ID, "", &reply, true)
				return
			}
			if e.isDraining() {
				if onDel := e.getOnDelegate(); onDel != nil {
					onDel(topicID, speaker.ID, reply.ID)
					return
				}
			}
			applog.Info("engine", "handoff", "topic", applog.ShortID(topicID), "from", speaker.ID, "to", reply.Action.Targets[0], "mode", "handoff", "hop", reply.HopDepth+1)
			handoffTarget := reply.Action.Targets[0]
			qCtx := context.Background()
			paused, qErr := e.store.IsTopicQueuePaused(qCtx, topicID)
			if qErr != nil {
				e.reportDeliveryFailure(topicID, fmt.Sprintf("交接 @%s 失败", handoffTarget), fmt.Errorf("read topic queue state: %w", qErr), speaker.ID)
				return
			}
			if e.isAgentActive(topicID, handoffTarget) || paused {
				summary := strings.TrimSpace(reply.Action.Goal)
				if summary == "" {
					summary = summarizeSteerPreview(reply.Content, nil)
				}
				if _, err := e.enqueuePersistentEntry(qCtx, store.QueueEntry{
					TopicID:         topicID,
					SourceType:      store.QueueSourceHandoff,
					SourceMessageID: reply.ID,
					SenderName:      speaker.DisplayName,
					Content:         summary,
					PendingTargets:  []string{handoffTarget},
					Mode:            string(ModeExecute),
					HandoffGoal:     reply.Action.Goal,
					HopDepth:        reply.HopDepth + 1,
				}); err != nil {
					e.reportDeliveryFailure(topicID, fmt.Sprintf("交接 @%s 失败", handoffTarget), fmt.Errorf("enqueue handoff to %s: %w", handoffTarget, err), speaker.ID)
				}
				return
			}
			if err := e.dispatchTargetsWithOptions(topicID, reply.Action.Targets[:1], ModeExecute, reply, false, reply.Action.Goal, reply.Action.Effort, "", reply.HopDepth+1, reply.Action.ThenNotify, nil); err != nil {
				e.reportDeliveryFailure(topicID, fmt.Sprintf("交接 @%s 失败", handoffTarget), err, speaker.ID)
			}
			return
		case "parallel":
			if len(reply.Action.Targets) == 0 {
				e.settleTopicWhenIdleWithReply(topicID, speaker.ID, "", &reply, true)
				return
			}
			if e.isDraining() {
				if onDel := e.getOnDelegate(); onDel != nil {
					onDel(topicID, speaker.ID, reply.ID)
					return
				}
			}
			then := strings.TrimSpace(reply.Action.ThenNotify)
			if then == "" {
				then = speaker.ID
			}
			applog.Info("engine", "handoff", "topic", applog.ShortID(topicID), "from", speaker.ID, "to", strings.Join(reply.Action.Targets, ","), "mode", "parallel", "then", then, "hop", reply.HopDepth+1)
			_ = e.dispatchTargetsWithDispatches(topicID, reply.Action.Targets, ModeIdeate, reply, false, reply.Action.Goal, reply.Action.Effort, "", reply.HopDepth+1, then, nil, reply.Action.Dispatches)
			return
		}
	}

	// Single-target handoff with --then auto-returns control to coordinator/caller on clean finish.
	if e.maybeReturnSingleHandoff(topicID, speaker, reply, agents, returnToAgentID, suppressReturn) {
		return
	}

	// Default rule: endless mode hands baton back to coordinator; otherwise quiet idle.
	if e.continueEndlessIfActive(topicID, speaker.ID, &reply) {
		return
	}
	e.settleTopicWhenIdleWithReply(topicID, speaker.ID, "", &reply, true)
}

func (e *Engine) topicHasBusyLocked(topicID, excludeAgentID string) bool {
	if e.slotCoord.pendingParallelFinals[topicID] > 0 {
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
func (e *Engine) settleWorkingTopicIfIdle(topicID string) {
	ctx := context.Background()
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil || tp.Archived || tp.Status != store.TopicWorking {
		return
	}
	e.mu.Lock()
	_, timerPending := e.endless.timers[topicID]
	stillBusy := e.topicHasBusyLocked(topicID, "") || timerPending
	e.mu.Unlock()
	if stillBusy {
		return
	}
	if e.continueEndlessIfActive(topicID, "", nil) {
		return
	}
	if tp.NeedsReplyNote != "" {
		if updated, err := e.store.UpdateTopicStatus(ctx, topicID, store.TopicNeedsReply, tp.NeedsReplyNote, tp.NeedsReplyNote); err == nil {
			e.publishTopicUpdated(updated)
		}
	} else {
		if updated, err := e.store.UpdateTopicStatus(ctx, topicID, store.TopicIdle, "", ""); err == nil {
			e.publishTopicUpdated(updated)
			e.maybeNotifySpawnReturnOnIdle(ctx, updated, "", nil)
		}
	}
}

// settleTopicWhenIdle transitions the topic once no other agents are running or queued.
// If any agent explicitly called PingHuman during the round (`NeedsReplyNote != ""`),
// it lands on `needs_reply` so parallel siblings never overwrite a peer's `@human` ping.
// Otherwise it lands quietly on `idle` while preserving any `error` state.
func (e *Engine) settleTopicWhenIdle(topicID, finishingAgentID, fallbackNote string) {
	e.settleTopicWhenIdleWithReply(topicID, finishingAgentID, fallbackNote, nil, true)
}

func (e *Engine) settleDMTopicWhenIdle(topicID, finishingAgentID string) {
	e.settleTopicWhenIdleWithReply(topicID, finishingAgentID, "", nil, false)
}

func (e *Engine) settleTopicWhenIdleWithReply(topicID, finishingAgentID, fallbackNote string, replyHint *store.Message, allowSpawnReturn bool) {
	e.mu.Lock()
	otherBusy := e.topicHasBusyLocked(topicID, finishingAgentID)
	e.mu.Unlock()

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
		if updated, err := e.store.UpdateTopicStatus(ctx, topicID, store.TopicIdle, fallbackNote, ""); err == nil {
			e.publishTopicUpdated(updated)
			if allowSpawnReturn {
				e.maybeNotifySpawnReturnOnIdle(ctx, updated, finishingAgentID, replyHint)
			}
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
