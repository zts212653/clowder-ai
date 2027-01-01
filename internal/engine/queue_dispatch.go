package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type queueDispatchState struct {
	triggerMsg     store.Message
	materialized   bool
	steeredIDs     []string
	interruptedIDs []string
	startedIDs     []string
	skippedIDs     []string
	consumedIDs    []string
}

func (e *Engine) shouldDeferQueueTargets(ctx context.Context, topicID string, targetIDs []string) (bool, error) {
	qs, qErr := e.store.GetTopicQueueState(ctx, topicID)
	if qErr != nil {
		return false, fmt.Errorf("read topic queue state: %w", qErr)
	}
	if qs.Paused {
		return true, nil
	}
	for _, id := range targetIDs {
		if e.isAgentActive(topicID, id) {
			return true, nil
		}
	}
	if len(qs.Items) > 0 {
		queuedSet := map[string]bool{}
		for _, it := range qs.Items {
			for _, tid := range it.PendingTargets {
				queuedSet[tid] = true
			}
		}
		for _, id := range targetIDs {
			if queuedSet[id] {
				return true, nil
			}
		}
	}
	return false, nil
}

// DispatchTopicQueueEntry performs immediate per-target dispatch (steer or interrupt/start)
// for one queued entry without disturbing unrelated agents or other queued items.
func (e *Engine) DispatchTopicQueueEntry(ctx context.Context, topicID, entryID string, in DispatchQueueInput) (DispatchQueueResult, error) {
	if len(in.Targets) == 0 {
		return DispatchQueueResult{}, errors.New("at least one target action is required")
	}

	mu := e.topicDrainLock(topicID)
	mu.Lock()
	defer mu.Unlock()

	entry, err := e.store.GetQueueEntry(ctx, topicID, entryID)
	if err != nil {
		return DispatchQueueResult{}, err
	}
	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return DispatchQueueResult{}, err
	}
	agentMap := make(map[string]store.Agent, len(agents))
	for _, a := range agents {
		agentMap[a.ID] = a
	}

	actionTargets, err := validateDispatchTargets(in.Targets, agentMap)
	if err != nil {
		return DispatchQueueResult{}, err
	}
	if len(actionTargets) == 0 {
		snap, sErr := e.buildQueueSnapshot(ctx, topicID)
		return DispatchQueueResult{Queue: snap}, sErr
	}

	loc := e.resolvedLocale(ctx)
	var steerPayload string
	var rtAttachments []runtime.Attachment
	if entry.SourceType == store.QueueSourceEvent {
		evMsg := store.Message{
			TopicID:    topicID,
			SenderType: store.SenderEvent,
			SenderName: strings.TrimSpace(entry.SenderName),
			Content:    entry.Content,
			Quote:      entry.Quote,
		}
		if entry.SourceMessageID != "" {
			if stored, gErr := e.store.GetMessage(ctx, entry.SourceMessageID); gErr == nil {
				evMsg = stored
			}
		}
		steerPayload, rtAttachments = e.buildExternalEventSteerArgs(ctx, topicID, evMsg, entry.Attachments, loc)
	} else {
		senderLabel := strings.TrimSpace(entry.SenderName)
		if senderLabel == "" {
			senderLabel = "用户"
		}
		refTopics := e.resolveReferencedTopicHints(ctx, topicID, entry.Content)
		steerPayload, rtAttachments = e.buildQuotedSteerArgsForLocale(ctx, topicID, senderLabel, entry.Content, entry.Attachments, entry.Quote, loc, refTopics...)
	}

	state := &queueDispatchState{}
	for _, act := range actionTargets {
		if err := e.dispatchSingleQueueTarget(ctx, topicID, entry, act, steerPayload, rtAttachments, state); err != nil {
			return DispatchQueueResult{}, err
		}
	}

	if err := e.finalizeDispatchedQueueEntry(ctx, topicID, entry, agentMap, state); err != nil {
		return DispatchQueueResult{}, err
	}

	e.publishQueueUpdated(topicID)
	snap, err := e.buildQueueSnapshot(ctx, topicID)
	if err != nil {
		return DispatchQueueResult{}, err
	}
	var msgPtr *store.Message
	if state.materialized {
		msgPtr = &state.triggerMsg
	}
	return DispatchQueueResult{
		Queue:          snap,
		Message:        msgPtr,
		SteeredIDs:     state.steeredIDs,
		InterruptedIDs: state.interruptedIDs,
		StartedIDs:     state.startedIDs,
		SkippedIDs:     state.skippedIDs,
	}, nil
}

func validateDispatchTargets(targets []DispatchTargetAction, agentMap map[string]store.Agent) ([]DispatchTargetAction, error) {
	var actionTargets []DispatchTargetAction
	for _, act := range targets {
		id := strings.TrimSpace(act.AgentID)
		if id == "" || act.Mode == DispatchModeKeep {
			continue
		}
		if _, ok := agentMap[id]; !ok {
			return nil, fmt.Errorf("unknown agent %q", id)
		}
		if act.Mode != DispatchModeNow && act.Mode != DispatchModeSteer && act.Mode != DispatchModeInterrupt {
			return nil, fmt.Errorf("invalid dispatch mode %q", act.Mode)
		}
		actionTargets = append(actionTargets, DispatchTargetAction{AgentID: id, Mode: act.Mode})
	}
	return actionTargets, nil
}

func (e *Engine) ensureQueueMessageMaterialized(ctx context.Context, entry store.QueueEntry, state *queueDispatchState) (store.Message, error) {
	if state.materialized {
		return state.triggerMsg, nil
	}
	m, err := e.materializeQueueMessage(ctx, entry)
	if err != nil {
		return store.Message{}, err
	}
	state.triggerMsg = m
	state.materialized = true
	return state.triggerMsg, nil
}

func (e *Engine) enqueuePriorityQueueTarget(topicID, agentID string, entry store.QueueEntry, msg store.Message) error {
	effortOv, returnTo := handoffMetaFromTrigger(entry.SourceType, msg, agentID)
	return e.enqueue(queuedTask{
		topicID:         topicID,
		agentID:         agentID,
		trigger:         msg,
		critique:        entry.Critique,
		handoffGoal:     entry.HandoffGoal,
		effortOverride:  effortOv,
		returnToAgentID: returnTo,
		routingNote:     queueReplyRoutingNote(entry),
		hopDepth:        entry.HopDepth,
		prioritize:      true,
	})
}

func (e *Engine) dispatchSingleQueueTarget(
	ctx context.Context,
	topicID string,
	entry store.QueueEntry,
	act DispatchTargetAction,
	steerPayload string,
	rtAttachments []runtime.Attachment,
	state *queueDispatchState,
) error {
	busy := e.isAgentActive(topicID, act.AgentID)

	if busy && (act.Mode == DispatchModeNow || act.Mode == DispatchModeSteer) {
		// Probe live handle directly rather than short-circuiting on static adapter table,
		// so mock runners and plugin adapters that implement Steer work seamlessly.
		// Register the steer token BEFORE h.Steer and materialize the queue message inside
		// onDelivered so fast replies bind to the real steer message without empty-tail races.
		var matErr error
		ok, _ := e.steerPublicDeferred(topicID, act.AgentID, steerPayload, func() (string, error) {
			msg, mErr := e.ensureQueueMessageMaterialized(ctx, entry, state)
			if mErr != nil {
				matErr = mErr
				return "", mErr
			}
			return msg.ID, nil
		}, rtAttachments...)
		if matErr != nil {
			return matErr
		}
		if ok {
			state.steeredIDs = append(state.steeredIDs, act.AgentID)
			state.consumedIDs = append(state.consumedIDs, act.AgentID)
			return nil
		}
		if act.Mode == DispatchModeSteer {
			state.skippedIDs = append(state.skippedIDs, act.AgentID)
			return nil
		}
	}

	msg, mErr := e.ensureQueueMessageMaterialized(ctx, entry, state)
	if mErr != nil {
		return mErr
	}
	if act.Mode == DispatchModeSteer {
		if err := e.enqueuePriorityQueueTarget(topicID, act.AgentID, entry, msg); err == nil {
			state.startedIDs = append(state.startedIDs, act.AgentID)
			state.consumedIDs = append(state.consumedIDs, act.AgentID)
		}
		return nil
	}

	if busy {
		if e.interruptSlotForReplace(topicID, act.AgentID) {
			state.interruptedIDs = append(state.interruptedIDs, act.AgentID)
		}
	} else {
		state.startedIDs = append(state.startedIDs, act.AgentID)
	}
	if err := e.enqueuePriorityQueueTarget(topicID, act.AgentID, entry, msg); err == nil {
		state.consumedIDs = append(state.consumedIDs, act.AgentID)
	}
	return nil
}

func (e *Engine) finalizeDispatchedQueueEntry(
	ctx context.Context,
	topicID string,
	entry store.QueueEntry,
	agentMap map[string]store.Agent,
	state *queueDispatchState,
) error {
	if len(state.consumedIDs) == 0 {
		return nil
	}
	if _, _, _, err := e.store.ClaimQueueEntryTargets(ctx, topicID, entry.ID, state.consumedIDs, state.triggerMsg.ID); err != nil && !errors.Is(err, store.ErrNotFound) {
		return err
	}
	if len(state.interruptedIDs) > 0 || len(state.startedIDs) > 0 {
		working := append(append([]string{}, state.interruptedIDs...), state.startedIDs...)
		e.updateTopicStatus(topicID, store.TopicWorking, fmt.Sprintf("%s 干活中", strings.Join(working, "、")))
	}
	formatNames := func(ids []string) string {
		names := make([]string, 0, len(ids))
		for _, id := range ids {
			if a, ok := agentMap[id]; ok && a.DisplayName != "" {
				names = append(names, a.DisplayName)
			} else {
				names = append(names, id)
			}
		}
		return strings.Join(names, "、")
	}
	var parts []string
	if len(state.steeredIDs) > 0 {
		parts = append(parts, fmt.Sprintf("已实时引导 %s", formatNames(state.steeredIDs)))
	}
	if len(state.interruptedIDs) > 0 {
		parts = append(parts, fmt.Sprintf("已打断 %s 并立即执行", formatNames(state.interruptedIDs)))
	}
	if len(state.startedIDs) > 0 {
		parts = append(parts, fmt.Sprintf("已立即启动 %s", formatNames(state.startedIDs)))
	}
	if len(parts) > 0 {
		state.triggerMsg.RoutingNote = strings.Join(parts, "；")
		_ = e.store.UpdateMessage(context.Background(), state.triggerMsg)
		e.broker.Publish(topicID, SSEEvent{Type: "message_done", Data: state.triggerMsg})
	}
	return nil
}
