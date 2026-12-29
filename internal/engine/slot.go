package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type slotKey struct {
	topicID string
	agentID string
}

type queuedTask struct {
	topicID             string
	agentID             string
	trigger             store.Message
	critique            bool
	handoffGoal         string
	effortOverride      string
	parallel            *parallelGroup
	returnToAgentID     string
	routingNote         string
	hopDepth            int
	replyChannel        store.MessageChannel
	replyToAgentID      string
	replyToTopicID      string
	replyToTopicTitle   string
	endlessRound        int
	endlessFreshSession bool
	groupAutoWake       bool
	skipTriggerMeta     bool
	prioritize          bool
	requireStopEpoch    bool
	stopEpoch           uint64
	endlessEpoch        uint64
	endlessTimerID      uint64
	resumedSourceMsgID  string
	done                chan store.MessageStatus
}

type parallelGroup struct {
	triggerID                         string
	topicID, thenNotify               string
	hopDepth                          int
	targets                           []string
	outcomes                          map[string]store.MessageStatus
	stopEpoch                         uint64
	suppressReturn, voided, finalized bool
}

func (e *Engine) finishLocked(t queuedTask, status store.MessageStatus, suppress bool) {
	if g := t.parallel; g != nil && !g.voided && !g.finalized {
		g.suppressReturn = g.suppressReturn || suppress
		g.outcomes[t.agentID] = status
		e.finalizeParallelLocked(g)
	}
	if t.done == nil {
		return
	}
	select {
	case t.done <- status:
	default:
	}
}

func formatParallelSummary(targets []string, statuses []store.MessageStatus) string {
	parts := make([]string, 0, len(targets))
	for i, id := range targets {
		label := "失败"
		if i < len(statuses) {
			switch statuses[i] {
			case store.StatusComplete:
				label = "成功"
			case store.StatusInterrupted:
				label = "取消"
			}
		}
		parts = append(parts, "@"+id+" "+label)
	}
	return "并行结果：" + strings.Join(parts, "；")
}

type agentSlot struct {
	queue                []queuedTask
	active               context.CancelFunc
	handle               runtime.RunHandle
	handleReady          chan struct{}
	activeChannel        store.MessageChannel
	activeCrossTopicDM   bool
	activeAdapter        string
	activeAccountID      string
	activeMsgID          string
	activeSeg            *runSegment
	activeParallel       *parallelGroup
	activeReturnTo       string
	activeFriendDeviceID string
	activeFriendThreadID string
	activeDeviceID       string
	activeDeviceThreadID string
	dmSentTargets        map[slotKey]bool
	pingReason           string
	pendingAction        *store.ActionIntent
	pendingThenExplicit  bool
	proposedApproval     bool
	finalizing           bool
	cancelReason         string
	cancelTopicNote      string
	startedAt            time.Time
	lastEventAt          time.Time
	lastActivity         string
	recentTools          []string
	recentPaths          []string
	liveTail             string
	hopDepth             int
	busy                 bool
}

// Engine is the single orchestrator for ADR 003 (explicit actions + deterministic local fallback),
// per-(topic, agent) slot scheduling, mid-turn Steer & peer DM delivery,
// 4-state topic transitions, and SSE broadcast.
// TurnAccountBinding describes the account credentials and provenance resolved for one agent turn.

func (e *Engine) isAgentActive(topicID, agentID string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	key := slotKey{topicID: topicID, agentID: agentID}
	if s := e.slots[key]; s != nil && s.busy {
		return true
	}
	return len(e.remoteSlots[key]) > 0
}

// hasConcurrentSameAccountTurn reports whether another active slot in the engine is
// currently running on the same (adapter, accountID) pair. Used to distinguish likely
// same-account concurrency clashes from genuine account-wide quota exhaustion.
func (e *Engine) hasConcurrentSameAccountTurn(topicID, agentID, adapter, accountID string) bool {
	wantAdapter := strings.ToLower(strings.TrimSpace(adapter))
	if wantAdapter == "" {
		return false
	}
	wantAccount := strings.TrimSpace(accountID)
	e.mu.Lock()
	defer e.mu.Unlock()
	for k, s := range e.slots {
		if s == nil || !s.busy {
			continue
		}
		if k.topicID == topicID && k.agentID == agentID {
			continue
		}
		if s.activeAdapter == wantAdapter && s.activeAccountID == wantAccount {
			return true
		}
	}
	return false
}

func (e *Engine) dispatchTargets(
	topicID string,
	targets []string,
	mode RoutingMode,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	routingNote string,
	hopDepth int,
	thenNotify string,
) error {
	return e.dispatchTargetsWithPriority(topicID, targets, mode, trigger, critique, handoffGoal, routingNote, hopDepth, thenNotify, nil)
}

func (e *Engine) dispatchTargetsWithPriority(
	topicID string,
	targets []string,
	mode RoutingMode,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	routingNote string,
	hopDepth int,
	thenNotify string,
	prioritizeIDs map[string]bool,
) error {
	return e.dispatchTargetsWithOptions(topicID, targets, mode, trigger, critique, handoffGoal, "", routingNote, hopDepth, thenNotify, prioritizeIDs)
}

func (e *Engine) dispatchTargetsWithOptions(
	topicID string,
	targets []string,
	mode RoutingMode,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	effortOverride string,
	routingNote string,
	hopDepth int,
	thenNotify string,
	prioritizeIDs map[string]bool,
) error {
	return e.dispatchTargetsWithDispatches(topicID, targets, mode, trigger, critique, handoffGoal, effortOverride, routingNote, hopDepth, thenNotify, prioritizeIDs, nil)
}

func (e *Engine) dispatchTargetsWithDispatches(
	topicID string,
	targets []string,
	mode RoutingMode,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	effortOverride string,
	routingNote string,
	hopDepth int,
	thenNotify string,
	prioritizeIDs map[string]bool,
	dispatches []store.ActionDispatch,
) error {
	if len(targets) == 0 {
		return nil
	}

	effortOverride = strings.TrimSpace(effortOverride)
	var dispatchByTarget map[string]store.ActionDispatch
	if len(dispatches) > 0 {
		dispatchByTarget = make(map[string]store.ActionDispatch, len(dispatches))
		for _, d := range dispatches {
			dispatchByTarget[d.Target] = d
		}
	}
	loc := e.resolvedLocale(context.Background())
	e.updateTopicStatus(
		topicID,
		store.TopicWorking,
		i18n.Pick(
			loc,
			fmt.Sprintf("%s 干活中", strings.Join(targets, "、")),
			fmt.Sprintf("%s working", strings.Join(targets, ", ")),
		),
	)

	if mode == ModeExecute && len(targets) > 1 {
		e.dispatchSequentialTargets(topicID, targets, trigger, critique, handoffGoal, effortOverride, routingNote, hopDepth, prioritizeIDs)
		return nil
	}

	if len(targets) > 1 && thenNotify != "" {
		unique := dedupeTargetIDs(targets)
		if len(unique) > 1 {
			e.dispatchParallelGroupTargets(topicID, unique, trigger, critique, handoffGoal, effortOverride, routingNote, hopDepth, thenNotify, prioritizeIDs, dispatchByTarget)
			return nil
		}
		targets = unique
	}

	singleReturnTo := ""
	if len(targets) == 1 && thenNotify != "" && !strings.EqualFold(thenNotify, "human") && thenNotify != targets[0] {
		singleReturnTo = thenNotify
	}
	for _, agentID := range targets {
		goal, effort := handoffGoal, effortOverride
		if d, ok := dispatchByTarget[agentID]; ok {
			goal = d.Goal
			effort = strings.TrimSpace(d.Effort)
		}
		if err := e.enqueue(queuedTask{
			topicID:         topicID,
			agentID:         agentID,
			trigger:         trigger,
			critique:        critique,
			handoffGoal:     goal,
			effortOverride:  effort,
			returnToAgentID: singleReturnTo,
			routingNote:     routingNote,
			hopDepth:        hopDepth,
			prioritize:      prioritizeIDs[agentID],
		}); err != nil {
			e.settleWorkingTopicIfIdle(topicID)
			return err
		}
	}
	return nil
}

func dedupeTargetIDs(targets []string) []string {
	unique := make([]string, 0, len(targets))
	seen := map[string]bool{}
	for _, id := range targets {
		if !seen[id] {
			unique = append(unique, id)
			seen[id] = true
		}
	}
	return unique
}

func (e *Engine) dispatchSequentialTargets(
	topicID string,
	targets []string,
	trigger store.Message,
	critique bool,
	handoffGoal, effortOverride, routingNote string,
	hopDepth int,
	prioritizeIDs map[string]bool,
) {
	if !e.startTask() {
		e.settleWorkingTopicIfIdle(topicID)
		return
	}
	go func() {
		defer e.finishTask()
		for _, agentID := range targets {
			done := make(chan store.MessageStatus, 1)
			if err := e.enqueue(queuedTask{
				topicID:        topicID,
				agentID:        agentID,
				trigger:        trigger,
				critique:       critique,
				handoffGoal:    handoffGoal,
				effortOverride: effortOverride,
				routingNote:    routingNote,
				hopDepth:       hopDepth,
				prioritize:     prioritizeIDs[agentID],
				done:           done,
			}); err != nil {
				e.settleWorkingTopicIfIdle(topicID)
				e.publishSystemNotice(topicID, fmt.Sprintf("@%s 队列已满，未入队", agentID))
				continue
			}
			<-done
		}
	}()
}

func (e *Engine) dispatchParallelGroupTargets(
	topicID string,
	targets []string,
	trigger store.Message,
	critique bool,
	handoffGoal, effortOverride, routingNote string,
	hopDepth int,
	thenNotify string,
	prioritizeIDs map[string]bool,
	dispatchByTarget map[string]store.ActionDispatch,
) {
	e.mu.Lock()
	g := &parallelGroup{
		triggerID:  trigger.ID,
		topicID:    topicID,
		thenNotify: thenNotify,
		hopDepth:   hopDepth,
		targets:    targets,
		outcomes:   map[string]store.MessageStatus{},
		stopEpoch:  e.slotCoord.topicStopEpoch[topicID],
	}
	e.mu.Unlock()
	for _, id := range targets {
		goal, effort := handoffGoal, effortOverride
		if d, ok := dispatchByTarget[id]; ok {
			goal = d.Goal
			effort = strings.TrimSpace(d.Effort)
		}
		task := queuedTask{
			topicID:        topicID,
			agentID:        id,
			trigger:        trigger,
			critique:       critique,
			handoffGoal:    goal,
			effortOverride: effort,
			routingNote:    routingNote,
			hopDepth:       hopDepth,
			prioritize:     prioritizeIDs[id],
			parallel:       g,
		}
		if err := e.enqueue(task); err != nil {
			e.mu.Lock()
			e.finishLocked(task, store.StatusError, false)
			e.mu.Unlock()
			e.settleWorkingTopicIfIdle(topicID)
		}
	}
}

// Reserve the topic until the summary and any follow-up have been dispatched.
func (e *Engine) finalizeParallelLocked(g *parallelGroup) {
	if g.voided || g.finalized || len(g.outcomes) != len(g.targets) {
		return
	}
	g.finalized = true
	e.slotCoord.pendingParallelFinals[g.topicID]++
	e.trackTaskLocked()
	go e.finishParallelGroup(g)
}

func (e *Engine) releaseParallelFinalLocked(topicID string) bool {
	if n := e.slotCoord.pendingParallelFinals[topicID]; n > 1 {
		e.slotCoord.pendingParallelFinals[topicID] = n - 1
	} else if n == 1 {
		delete(e.slotCoord.pendingParallelFinals, topicID)
	}
	return !e.handover.draining && !e.handover.shuttingDown && !e.topicHasBusyLocked(topicID, "")
}
func (e *Engine) releaseParallelTopic(topicID string) {
	defer e.recordIngressReplies(topicID)
	e.mu.Lock()
	idle := e.releaseParallelFinalLocked(topicID)
	e.mu.Unlock()
	if idle {
		e.settleWorkingTopicIfIdle(topicID)
		e.tryDrainTopic(topicID)
	}
}

func (e *Engine) finishParallelGroup(g *parallelGroup) {
	defer e.finishTask()
	defer e.recordIngressReplies(g.topicID)
	topicID := g.topicID
	ctx := context.Background()
	var summaryMsg *store.Message
	var returnTarget string
	var returnErr error
	defer func() {
		e.mu.Lock()
		idle := e.releaseParallelFinalLocked(topicID)
		e.mu.Unlock()
		if returnErr != nil {
			e.reportDeliveryFailure(topicID, fmt.Sprintf("并行汇总回传 @%s 失败", returnTarget), returnErr, "", idle)
		} else if idle {
			e.settleWorkingTopicIfIdle(topicID)
			e.tryDrainTopic(topicID)
		}
		if returnErr != nil && !idle {
			return
		}
		if returnErr != nil || returnTarget == "" {
			if summaryMsg != nil {
				if latest, gErr := e.store.GetTopic(ctx, topicID); gErr == nil && latest.Status == store.TopicError {
					e.maybeNotifySpawnReturnOnError(ctx, topicID, "", *summaryMsg, latest.StatusNote)
				}
			}
		}
		if returnErr != nil {
			e.tryDrainTopic(topicID)
		}
	}()
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil || tp.Archived {
		return
	}
	rawThen := strings.TrimSpace(g.thenNotify)
	target := rawThen
	var skipNotice string
	returnOutcome := "none"
	switch {
	case strings.EqualFold(target, "human"):
		target = ""
		returnOutcome = "human"
	case target == "":
		returnOutcome = "none"
	case g.suppressReturn:
		target = ""
		returnOutcome = "suppressed"
	default:
		ag, err := e.getResolvedAgent(ctx, target)
		if err != nil || !ag.IsCallable() {
			target = ""
			returnOutcome = "unavailable"
		} else if ag.QuotaExhausted {
			reason := strings.TrimSpace(ag.QuotaExhaustedReason)
			if reason == "" {
				reason = "额度已耗尽"
			}
			skipNotice = fmt.Sprintf("@%s 当前%s，已跳过自动汇总回传。", ag.DisplayName, reason)
			target = ""
			returnOutcome = "quota_exhausted"
		} else {
			returnOutcome = "agent"
		}
	}
	statuses := make([]store.MessageStatus, len(g.targets))
	for i, id := range g.targets {
		statuses[i] = g.outcomes[id]
	}
	content, hop := formatParallelSummary(g.targets, statuses), g.hopDepth
	switch {
	case target != "":
		content = fmt.Sprintf("%s。交由 @%s 汇总收口。", content, target)
		hop++
	case skipNotice != "":
		content = fmt.Sprintf("%s。%s", content, skipNotice)
	case returnOutcome == "human":
		content = fmt.Sprintf("%s。各方已回复完毕，待人类查看。", content)
	}
	e.mu.Lock()
	stopped := e.handover.shuttingDown || e.handover.draining || e.slotCoord.topicStopEpoch[topicID] != g.stopEpoch
	e.mu.Unlock()
	if stopped {
		return
	}
	applog.Info("engine", "parallel.finish",
		"topic", applog.ShortID(topicID),
		"targets", strings.Join(g.targets, ","),
		"then", rawThen,
		"returnTo", target,
		"outcome", returnOutcome,
	)
	msg, err := e.store.CreateMessage(ctx, store.Message{TopicID: topicID, SenderType: store.SenderSystem, Content: content, Status: store.StatusComplete, HopDepth: hop, TriggerMessageID: g.triggerID})
	if err != nil || msg.ID == "" {
		return
	}
	e.broker.Publish(topicID, SSEEvent{Type: "message_created", Data: msg})
	summaryMsg = &msg
	if target == "" {
		return
	}
	returnTarget = target
	returnErr = e.dispatchHandoffReturn(topicID, target, "", "汇总各方并行产出并给出结论", msg, hop)
}

func (e *Engine) enqueue(task queuedTask) error {
	key := slotKey{topicID: task.topicID, agentID: task.agentID}

	var expired bool
	defer func() {
		if expired {
			e.deleteExpiredPlannedRestartSetting()
		}
	}()

	e.mu.Lock()
	expired = e.expirePlannedRestartLocked(time.Now().UTC())
	if e.handover.shuttingDown || e.handover.resetPending {
		e.mu.Unlock()
		return errors.New("engine is shutting down")
	}
	if task.requireStopEpoch && task.stopEpoch != e.slotCoord.topicStopEpoch[task.topicID] {
		e.mu.Unlock()
		return context.Canceled
	}
	if task.endlessRound > 0 && (e.endless.cancelEpoch[task.topicID] != task.endlessEpoch || e.endless.timers[task.topicID].id != task.endlessTimerID) {
		e.mu.Unlock()
		return context.Canceled
	}
	if g := task.parallel; g != nil && g.stopEpoch != e.slotCoord.topicStopEpoch[task.topicID] {
		e.mu.Unlock()
		return context.Canceled
	}
	s := e.slots[key]
	if s == nil {
		s = &agentSlot{}
		e.slots[key] = s
	}
	if !task.prioritize && len(s.queue) >= MaxQueueDepth {
		e.mu.Unlock()
		return ErrQueueFull
	}
	if task.requireStopEpoch && task.endlessRound == 0 && task.trigger.SenderType == store.SenderSystem &&
		normalizeChannel(task.replyChannel) == store.ChannelPublic {
		e.cancelEndlessTimerLocked(task.topicID)
	}
	if task.prioritize && len(s.queue) > 0 {
		s.queue = append([]queuedTask{task}, s.queue...)
	} else {
		s.queue = append(s.queue, task)
	}
	shouldStart := !s.busy
	if shouldStart {
		s.busy = true
		e.trackTaskLocked()
	}
	e.mu.Unlock()

	if shouldStart {
		go e.drainSlot(key, s)
	}
	return nil
}

// ActiveTurnInfo returns the active streaming message ID, its channel, and whether
// (topicID, agentID) currently owns an in-flight turn (local or draining in a predecessor).
func (e *Engine) ActiveTurnInfo(topicID, agentID string) (string, store.MessageChannel, bool) {
	if topicID == "" || agentID == "" {
		return "", "", false
	}
	key := slotKey{topicID: topicID, agentID: agentID}
	e.mu.Lock()
	defer e.mu.Unlock()
	if s := e.slots[key]; s != nil && s.busy {
		return s.activeMsgID, normalizeChannel(s.activeChannel), true
	}
	if list := e.remoteSlots[key]; len(list) > 0 {
		for _, rs := range list {
			if rs != nil {
				return rs.messageID, normalizeChannel(rs.channel), true
			}
		}
	}
	return "", "", false
}

// ActiveMessageID returns the currently active public streaming message ID for (topicID, agentID), if any.
func (e *Engine) ActiveMessageID(topicID, agentID string) string {
	msgID, ch, active := e.ActiveTurnInfo(topicID, agentID)
	if !active || ch == store.ChannelDM {
		return ""
	}
	return msgID
}

func (e *Engine) drainSlot(key slotKey, s *agentSlot) {
	defer e.finishTask()

	for {
		task, runCtx, cancel, ok := e.dequeueSlotTask(key, s)
		if !ok {
			return
		}

		// If any predecessor instance is still draining this (topic, agent) slot,
		// wait until all upstream turns for it finish before starting a new local CLI session.
		aborted := e.waitForPredecessorSlots(runCtx, key)
		status, suppress := store.StatusInterrupted, false
		if !aborted {
			e.applySubtopicReturnEndless(runCtx, &task)
			if task.endlessFreshSession {
				_ = e.store.ClearAgentSession(runCtx, task.topicID, task.agentID)
			}
			status, suppress = e.executeTask(runCtx, s, task)
		}
		cancel()
		e.resetSlotAfterTurn(s, task, status, suppress)
	}
}

// applySubtopicReturnEndless counts a lead's subtopic-return wake as an RSI round and
// flags a fresh session on the periodic boundary when no sibling slot is still in flight.
func (e *Engine) applySubtopicReturnEndless(runCtx context.Context, task *queuedTask) {
	if !task.requireStopEpoch || task.trigger.SenderType != store.SenderSystem ||
		strings.TrimSpace(task.handoffGoal) == "" || task.endlessRound != 0 ||
		normalizeChannel(task.replyChannel) != store.ChannelPublic {
		return
	}
	updated, ok, err := e.store.IncrementTopicEndlessRound(runCtx, task.topicID, task.agentID)
	if err != nil || !ok {
		return
	}
	e.publishTopicUpdated(updated)
	task.endlessRound = updated.EndlessRounds
	tuning := e.getEndlessTuning()
	if tuning.sessionResetKeep <= 0 || updated.EndlessRounds <= 1 || updated.EndlessRounds%tuning.sessionResetKeep != 0 {
		return
	}
	e.mu.Lock()
	idle := !e.topicHasBusyLocked(task.topicID, task.agentID)
	e.mu.Unlock()
	if idle {
		task.endlessFreshSession = true
	}
}

func (e *Engine) dequeueSlotTask(key slotKey, s *agentSlot) (queuedTask, context.Context, context.CancelFunc, bool) {
	e.mu.Lock()
	if len(s.queue) == 0 {
		s.busy = false
		s.active = nil
		s.activeCrossTopicDM = false
		s.activeAdapter = ""
		s.activeAccountID = ""
		lastMsgID := s.activeMsgID
		s.activeMsgID = ""
		s.activeSeg = nil
		s.activeReturnTo = ""
		s.activeFriendDeviceID = ""
		s.activeFriendThreadID = ""
		s.activeDeviceID = ""
		s.activeDeviceThreadID = ""
		onDrained := e.handover.onSlotDrained
		delete(e.slots, key)
		stillBusy := e.topicHasBusyLocked(key.topicID, "")
		skipSettle := e.handover.draining || e.handover.shuttingDown || e.slotCoord.pendingParallelFinals[key.topicID] > 0
		e.mu.Unlock()
		if onDrained != nil {
			onDrained(key.topicID, key.agentID, lastMsgID)
		}
		if !skipSettle {
			e.tryDrainTopic(key.topicID)
			if !stillBusy {
				e.settleWorkingTopicIfIdle(key.topicID)
			}
		}
		e.recordIngressReplies(key.topicID)
		return queuedTask{}, nil, nil, false
	}

	task := s.queue[0]
	s.queue = s.queue[1:]
	runCtx, cancel := context.WithCancel(context.Background())
	s.active = cancel
	s.handle = nil
	s.handleReady = make(chan struct{})
	s.activeChannel = task.replyChannel
	s.activeCrossTopicDM = task.replyChannel == store.ChannelDM && task.replyToTopicID != "" && task.replyToTopicID != task.topicID
	s.activeAdapter = ""
	s.activeAccountID = ""
	s.activeMsgID = ""
	s.activeSeg = nil
	s.activeParallel = task.parallel
	s.activeReturnTo = task.returnToAgentID
	s.activeFriendDeviceID, s.activeFriendThreadID = extractFriendTriggerContext(task.trigger)
	s.activeDeviceID, s.activeDeviceThreadID = extractDeviceTriggerContext(task.trigger)
	s.dmSentTargets = map[slotKey]bool{}
	s.pingReason = ""
	s.pendingAction = nil
	s.pendingThenExplicit = false
	s.proposedApproval = false
	s.finalizing = false
	s.cancelReason = ""
	s.cancelTopicNote = ""
	s.startedAt = time.Now().UTC()
	s.lastEventAt = time.Time{}
	s.lastActivity = "启动中"
	s.recentTools = nil
	s.recentPaths = nil
	s.liveTail = ""
	s.hopDepth = task.hopDepth
	e.mu.Unlock()
	return task, runCtx, cancel, true
}

func (e *Engine) waitForPredecessorSlots(runCtx context.Context, key slotKey) bool {
	for {
		waitCh := e.remoteSlotDone(key)
		if waitCh == nil {
			return false
		}
		select {
		case <-waitCh:
		case <-runCtx.Done():
			return true
		}
	}
}

func (e *Engine) resetSlotAfterTurn(s *agentSlot, task queuedTask, status store.MessageStatus, suppress bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if s.handleReady != nil {
		select {
		case <-s.handleReady:
		default:
			close(s.handleReady)
		}
		s.handleReady = nil
	}
	e.finishLocked(task, status, suppress)
	s.active = nil
	s.activeParallel = nil
	s.activeCrossTopicDM = false
	s.handle = nil
	s.activeReturnTo = ""
	s.activeFriendDeviceID = ""
	s.activeFriendThreadID = ""
	s.activeDeviceID = ""
	s.activeDeviceThreadID = ""
	s.dmSentTargets = nil
	s.pingReason = ""
	s.pendingAction = nil
	s.pendingThenExplicit = false
	s.proposedApproval = false
	s.finalizing = false
	s.lastEventAt = time.Time{}
	s.lastActivity = ""
	s.recentTools = nil
	s.recentPaths = nil
	s.liveTail = ""
	s.hopDepth = 0
}
