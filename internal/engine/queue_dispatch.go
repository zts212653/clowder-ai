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

	senderLabel := strings.TrimSpace(entry.SenderName)
	if senderLabel == "" {
		senderLabel = "用户"
	}
	loc := e.resolvedLocale(ctx)
	refTopics := e.resolveReferencedTopicHints(ctx, topicID, entry.Content)
	steerPayload, rtAttachments := buildSteerArgsForLocale(senderLabel, entry.Content, entry.Attachments, loc, refTopics...)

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
		spawnReturn:     isSpawnReturnEntry(entry),
		effortOverride:  effortOv,
		returnToAgentID: returnTo,
		routingNote:     entry.RoutingNote,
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
		if isSpawnReturnEntry(entry) {
			if tp, err := e.store.GetTopic(ctx, topicID); err == nil {
				steerPayload += formatRSIEvidence(tp, act.AgentID, e.resolvedLocale(ctx))
			}
		}
		// Probe live handle directly rather than short-circuiting on static adapter table,
		// so mock runners and plugin adapters that implement Steer work seamlessly.
		if ok, _ := e.trySteerPublicActive(topicID, act.AgentID, steerPayload, "", true, rtAttachments...); ok {
			msg, mErr := e.ensureQueueMessageMaterialized(ctx, entry, state)
			if mErr != nil {
				return mErr
			}
			_ = e.store.MarkMessagesSeen(ctx, topicID, act.AgentID, []string{msg.ID})
			e.commitSteerSegment(topicID, act.AgentID, msg.ID)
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
