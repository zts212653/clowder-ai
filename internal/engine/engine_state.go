package engine

import (
	"context"
	"errors"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// engineTaskState tracks active async engine tasks under Engine.mu so Wait/WaitContext
// synchronize safely with concurrent task starts without sync.WaitGroup 0->1 races.
type engineTaskState struct {
	active int
	idleCh chan struct{}
}

func (e *Engine) trackTaskLocked() {
	if e.tasks.active == 0 {
		e.tasks.idleCh = make(chan struct{})
	}
	e.tasks.active++
}

func (e *Engine) startTask(rejectDraining ...bool) bool {
	stopOnDrain := len(rejectDraining) > 0 && rejectDraining[0]
	e.mu.Lock()
	expired := e.expirePlannedRestartLocked(time.Now().UTC())
	if e.handover.shuttingDown || (stopOnDrain && e.handover.draining) {
		e.mu.Unlock()
		if expired {
			e.deleteExpiredPlannedRestartSetting()
		}
		return false
	}
	e.trackTaskLocked()
	e.mu.Unlock()
	if expired {
		e.deleteExpiredPlannedRestartSetting()
	}
	return true
}

func (e *Engine) finishTask() {
	e.mu.Lock()
	e.tasks.active--
	if e.tasks.active < 0 {
		e.mu.Unlock()
		panic("engine: negative active task counter")
	}
	if e.tasks.active == 0 && e.tasks.idleCh != nil {
		close(e.tasks.idleCh)
		e.tasks.idleCh = nil
	}
	e.mu.Unlock()
}

func (e *Engine) Wait() {
	_ = e.WaitContext(nil)
}

// WaitContext waits for all in-flight engine goroutines to exit or until ctx expires.
func (e *Engine) WaitContext(ctx context.Context) error {
	for {
		e.mu.Lock()
		if e.tasks.active == 0 {
			e.mu.Unlock()
			return nil
		}
		ch := e.tasks.idleCh
		e.mu.Unlock()
		if ctx == nil {
			<-ch
			continue
		}
		select {
		case <-ch:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

// A bridge can report slot_drained or EOF before the delegated goroutine has
// registered its next slot. Keep both topic settlement and ingress chains open
// across that gap under e.mu.
func (e *Engine) beginPendingDelegateLocked(topic string) {
	if topic == "" {
		return
	}
	if e.handover.pendingDelegates == nil {
		e.handover.pendingDelegates = map[string]int{}
	}
	e.handover.pendingDelegates[topic]++
}

func (e *Engine) endPendingDelegate(topic string) bool {
	if topic == "" {
		return false
	}
	e.mu.Lock()
	if e.handover.pendingDelegates[topic] > 0 {
		e.handover.pendingDelegates[topic]--
	}
	last := e.handover.pendingDelegates[topic] == 0
	if last {
		delete(e.handover.pendingDelegates, topic)
	}
	e.mu.Unlock()
	return last
}

func (e *Engine) beginIngressDelegate(topic string) {
	e.mu.Lock()
	e.beginPendingDelegateLocked(topic)
	e.mu.Unlock()
}

func (e *Engine) slotLocked(key slotKey) *agentSlot { return e.slots[key] }

func (e *Engine) forEachSlotLocked(fn func(slotKey, *agentSlot)) {
	for k, s := range e.slots {
		fn(k, s)
	}
}

func (e *Engine) isShuttingDownLocked() bool { return e.handover.shuttingDown }

func (e *Engine) isDrainingLocked() bool { return e.handover.draining }

func (e *Engine) isStoppingLocked() bool { return e.handover.shuttingDown || e.handover.draining }

func (e *Engine) isStoppingOrResettingLocked() bool {
	return e.handover.draining || e.handover.shuttingDown || e.handover.resetPending
}

func (e *Engine) isShuttingDownOrResettingLocked() bool {
	return e.handover.shuttingDown || e.handover.resetPending
}

func (e *Engine) topicStopEpochLocked(topicID string) uint64 {
	return e.slotCoord.topicStopEpoch[topicID]
}

func (e *Engine) isStopping() bool {
	e.mu.Lock()
	expired := e.expirePlannedRestartLocked(time.Now().UTC())
	stopping := e.isStoppingLocked()
	e.mu.Unlock()
	if expired {
		e.deleteExpiredPlannedRestartSetting()
	}
	return stopping
}

func (e *Engine) isShuttingDown() bool {
	e.mu.Lock()
	shuttingDown := e.isShuttingDownLocked()
	e.mu.Unlock()
	return shuttingDown
}

func (e *Engine) isStoppingOrResetting() bool {
	e.mu.Lock()
	stopping := e.isStoppingOrResettingLocked()
	e.mu.Unlock()
	return stopping
}

func (e *Engine) isShuttingDownOrPlannedRestart() bool {
	e.mu.Lock()
	expired := e.expirePlannedRestartLocked(time.Now().UTC())
	active := e.handover.shuttingDown || e.plannedRestart.active != nil
	e.mu.Unlock()
	if expired {
		e.deleteExpiredPlannedRestartSetting()
	}
	return active
}

func (e *Engine) activeStopEpoch(topicID string) (uint64, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.handover.shuttingDown || e.handover.draining {
		return 0, false
	}
	return e.slotCoord.topicStopEpoch[topicID], true
}

func (e *Engine) topicDrainStopped(topicID string, stopEpoch uint64) bool {
	e.mu.Lock()
	stopped := e.handover.shuttingDown || e.handover.draining || e.slotCoord.topicStopEpoch[topicID] != stopEpoch
	e.mu.Unlock()
	return stopped
}

func (e *Engine) handoverDelegateState(topicID, finishingAgentID string) (draining bool, onDel func(string, string, string, string), otherBusy bool) {
	e.mu.Lock()
	draining = e.handover.draining
	onDel = e.handover.onDelegate
	otherBusy = e.topicHasBusyLocked(topicID, finishingAgentID)
	e.mu.Unlock()
	return draining, onDel, otherBusy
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
	remoteBusy := false
	e.forEachRemoteSlotLocked(func(k slotKey, _ []*remoteSlot) {
		if k.topicID == topicID && !(excludeAgentID != "" && k.agentID == excludeAgentID) {
			remoteBusy = true
		}
	})
	return remoteBusy
}

func (e *Engine) hasSlotBusyOrQueued(topicID, agentID string) bool {
	key := slotKey{topicID: topicID, agentID: agentID}
	e.mu.Lock()
	defer e.mu.Unlock()
	if s := e.slots[key]; s != nil && (s.busy || len(s.queue) > 0) {
		return true
	}
	return e.hasRemoteSlotLocked(key)
}

func (e *Engine) topicHasBusy(topicID, excludeAgentID string) bool {
	e.mu.Lock()
	busy := e.topicHasBusyLocked(topicID, excludeAgentID)
	e.mu.Unlock()
	return busy
}

func (e *Engine) busyOrEndlessPending(topicID, excludeAgentID string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.topicHasBusyLocked(topicID, excludeAgentID) || e.hasEndlessTimerLocked(topicID)
}

func (e *Engine) activePublicStreamingMessageID(topicID string) string {
	e.mu.Lock()
	slots := e.activeSlotsLocked()
	e.mu.Unlock()
	for _, slot := range slots {
		if slot.TopicID == topicID && slot.Channel == string(store.ChannelPublic) && slot.MessageID != "" {
			return slot.MessageID
		}
	}
	return ""
}

func (e *Engine) collectBusyTopicsLocked(topicIDs []string, skipTopicID, skipAgentID string) map[string][]string {
	want := make(map[string]bool, len(topicIDs))
	for _, id := range topicIDs {
		want[id] = true
	}
	out := make(map[string][]string)
	add := func(topicID, label string) {
		if want[topicID] && !slices.Contains(out[topicID], label) {
			out[topicID] = append(out[topicID], label)
		}
	}
	for k, s := range e.slots {
		if !want[k.topicID] || s == nil {
			continue
		}
		if k.topicID == skipTopicID && skipAgentID != "" && k.agentID == skipAgentID {
			if len(s.queue) > 0 {
				add(k.topicID, "@"+k.agentID+"(排队中)")
			}
			continue
		}
		if s.busy || len(s.queue) > 0 {
			add(k.topicID, "@"+k.agentID)
		}
	}
	e.forEachRemoteSlotLocked(func(k slotKey, _ []*remoteSlot) {
		if want[k.topicID] && !(k.topicID == skipTopicID && skipAgentID != "" && k.agentID == skipAgentID) {
			add(k.topicID, "@"+k.agentID)
		}
	})
	for _, id := range topicIDs {
		if e.slotCoord.pendingParallelFinals[id] > 0 {
			add(id, "并行汇总")
		}
	}
	for _, labels := range out {
		sort.Strings(labels)
	}
	return out
}

func (e *Engine) collectBusyTopics(topicIDs []string, skipTopicID, skipAgentID string) map[string][]string {
	e.mu.Lock()
	busy := e.collectBusyTopicsLocked(topicIDs, skipTopicID, skipAgentID)
	e.mu.Unlock()
	return busy
}

func (e *Engine) cancelPendingArchiveForAgent(topicID, agentID string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if s := e.slots[slotKey{topicID: topicID, agentID: agentID}]; s != nil && s.busy && s.pendingArchive != nil {
		s.pendingArchive = nil
		return true
	}
	return false
}

func (e *Engine) claimArchiveOrCollectBusy(topicID string, targetIDs []string, fromAgentID string, subtree, force bool) (deferred, remoteBusy, hasHandoff bool, busyByTopic map[string][]string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	var selfSlot *agentSlot
	if fromAgentID != "" {
		key := slotKey{topicID: topicID, agentID: fromAgentID}
		if s := e.slots[key]; s != nil && s.busy {
			selfSlot = s
		} else if e.hasRemoteSlotLocked(key) {
			return false, true, false, nil
		}
	}
	if selfSlot != nil && selfSlot.pendingAction != nil {
		return false, false, true, nil
	}
	if !force {
		skipTopic, skipAgent := "", ""
		if selfSlot != nil {
			skipTopic, skipAgent = topicID, fromAgentID
		}
		busy := e.collectBusyTopicsLocked(targetIDs, skipTopic, skipAgent)
		if selfSlot != nil && selfSlot.activeParallel != nil && len(busy[topicID]) == 0 {
			busy[topicID] = []string{"并行汇总"}
		}
		if len(busy) > 0 {
			return false, false, false, busy
		}
	}
	if selfSlot != nil {
		selfSlot.pendingArchive = &pendingArchiveRequest{subtree: subtree, force: force}
		return true, false, false, nil
	}
	return false, false, false, nil
}

func (e *Engine) recordSenderDMTarget(fromTopicID, fromAgentID, toTopicID, toAgentID string) {
	e.mu.Lock()
	if s := e.slots[slotKey{topicID: fromTopicID, agentID: fromAgentID}]; s != nil && s.busy {
		if s.dmSentTargets == nil {
			s.dmSentTargets = map[slotKey]bool{}
		}
		s.dmSentTargets[slotKey{topicID: toTopicID, agentID: toAgentID}] = true
	}
	e.mu.Unlock()
}

func (e *Engine) isAgentInActiveDMTurn(topicID, agentID string) bool {
	if strings.TrimSpace(agentID) == "" {
		return false
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	s := e.slots[slotKey{topicID: topicID, agentID: strings.TrimSpace(agentID)}]
	return s != nil && s.busy && s.effectiveChannel() == store.ChannelDM
}

func (e *Engine) hasActiveCrossTopicDMLocked(topicID string) bool {
	for k, s := range e.slots {
		if k.topicID == topicID && s.busy && s.isCrossTopicDM() {
			return true
		}
	}
	return false
}

func (e *Engine) projectTopicRuntimeMaps() (map[string][]string, map[string]bool) {
	e.mu.Lock()
	publicByTopic := e.activeAgentsByTopicLocked(true)
	crossDMByTopic := map[string]bool{}
	for k, s := range e.slots {
		if s.busy && s.isCrossTopicDM() {
			crossDMByTopic[k.topicID] = true
		}
	}
	e.mu.Unlock()
	return publicByTopic, crossDMByTopic
}

func (e *Engine) appendQueuedTriggerIDs(topicID, agentID string, ids map[string]bool) {
	e.mu.Lock()
	if s := e.slots[slotKey{topicID: topicID, agentID: agentID}]; s != nil {
		for _, task := range s.queue {
			ids[task.trigger.ID] = true
		}
	}
	e.mu.Unlock()
}

func (e *Engine) targetActiveWithStopEpoch(topicID, agentID string) (bool, uint64) {
	key := slotKey{topicID: topicID, agentID: agentID}
	e.mu.Lock()
	active := (e.slots[key] != nil && e.slots[key].busy) || e.hasRemoteSlotLocked(key)
	stopEpoch := e.slotCoord.topicStopEpoch[topicID]
	e.mu.Unlock()
	return active, stopEpoch
}

type slotHandoffOutcome struct {
	merged             store.ActionIntent
	mergedThenExplicit bool
	activeChannel      store.MessageChannel
	wasExisting        bool
	hasRemote          bool
	crossTopicDM       bool
	conflictErr        bool
	addedTargets       []string
	updatedTargets     []string
	err                error
}

func (e *Engine) queuePendingHandoffOnSlot(topicID, fromID string, incoming store.ActionIntent, thenExplicit bool, loc i18n.Locale) slotHandoffOutcome {
	e.mu.Lock()
	defer e.mu.Unlock()
	key := slotKey{topicID: topicID, agentID: fromID}
	s := e.slots[key]
	if s == nil || !s.busy {
		return slotHandoffOutcome{hasRemote: e.hasRemoteSlotLocked(key), err: errNotInActiveTurn}
	}
	if s.effectiveChannel() == store.ChannelDM && s.activeCrossTopicDM {
		err := errors.New("跨话题私聊回合不能直接触发本话题公屏交接，请通过 peer send --topic <原话题ID> 回复对方")
		if i18n.IsEnglish(loc) {
			err = errors.New("cross-topic DM turns cannot trigger a public handoff in this topic; reply via peer send --topic <originTopicId> instead")
		}
		return slotHandoffOutcome{crossTopicDM: true, err: err}
	}
	activeChannel := s.effectiveChannel()
	if s.pendingArchive != nil {
		return slotHandoffOutcome{err: errors.New(i18n.Pick(loc,
			"本轮已安排归档话题，不能再发起交接（如需取消归档请先运行 clowder topic unarchive）",
			"this turn has scheduled topic archiving and cannot queue a handoff (run `clowder topic unarchive` first to cancel)",
		))}
	}
	wasExisting := s.pendingAction != nil
	merged, mergedThenExplicit, addedTargets, updatedTargets, mergeErr := mergePendingHandoff(
		fromID, s.pendingAction, s.pendingThenExplicit, incoming, thenExplicit, loc,
	)
	if mergeErr != nil {
		return slotHandoffOutcome{conflictErr: true, err: mergeErr}
	}
	s.pendingAction = &merged
	s.pendingThenExplicit = mergedThenExplicit
	return slotHandoffOutcome{
		merged:             merged,
		mergedThenExplicit: mergedThenExplicit,
		activeChannel:      activeChannel,
		wasExisting:        wasExisting,
		addedTargets:       addedTargets,
		updatedTargets:     updatedTargets,
	}
}

// --- Slot live telemetry, handle, and finalization state transitions (all guarded by Engine.mu) ---

func (e *Engine) updateSlotActivity(slot *agentSlot, now time.Time, activity string) (startedAt, lastEventAt time.Time) {
	e.mu.Lock()
	if !now.IsZero() {
		slot.lastEventAt = now
	}
	if activity != "" {
		slot.lastActivity = activity
	}
	startedAt = slot.startedAt
	lastEventAt = slot.lastEventAt
	e.mu.Unlock()
	return startedAt, lastEventAt
}

func (e *Engine) replaceSlotActivityIfMatch(slot *agentSlot, expected, replacement string) {
	e.mu.Lock()
	if slot.lastActivity == expected {
		slot.lastActivity = replacement
	}
	e.mu.Unlock()
}

func (e *Engine) bindSlotSegment(slot *agentSlot, msgID string, seg *runSegment) {
	e.mu.Lock()
	slot.activeMsgID = msgID
	slot.activeSeg = seg
	e.mu.Unlock()
}

func (e *Engine) rotateSlotSegmentMsg(slot *agentSlot, msgID string) (startedAt, lastEventAt time.Time) {
	e.mu.Lock()
	slot.activeMsgID = msgID
	slot.liveTail = ""
	startedAt, lastEventAt = slot.startedAt, slot.lastEventAt
	e.mu.Unlock()
	return startedAt, lastEventAt
}

func (e *Engine) clearSlotSegment(slot *agentSlot, seg *runSegment) {
	e.mu.Lock()
	if slot.activeSeg == seg {
		slot.activeSeg = nil
	}
	e.mu.Unlock()
}

func (e *Engine) bindSlotHandle(slot *agentSlot, handle runtime.RunHandle) {
	e.mu.Lock()
	slot.handle = handle
	slot.closeHandleReadyLocked()
	e.mu.Unlock()
}

func (e *Engine) clearSlotHandle(slot *agentSlot, handle runtime.RunHandle) {
	e.mu.Lock()
	if slot.handle == handle {
		slot.handle = nil
	}
	e.mu.Unlock()
}

func (e *Engine) recordSlotTextDelta(slot *agentSlot, now time.Time, tail string) {
	e.mu.Lock()
	slot.lastEventAt = now
	slot.lastActivity = "正在输出回复"
	slot.liveTail = tail
	e.mu.Unlock()
}

func (e *Engine) recordSlotThinking(slot *agentSlot, now time.Time) {
	e.mu.Lock()
	slot.lastEventAt = now
	if slot.lastActivity == "" || slot.lastActivity == "启动中" {
		slot.lastActivity = "正在思考"
	}
	e.mu.Unlock()
}

func (e *Engine) recordSlotToolCall(slot *agentSlot, now time.Time, actSummary string, toolPaths []string) {
	e.mu.Lock()
	slot.lastEventAt = now
	slot.lastActivity = "调用 " + actSummary
	slot.recentTools = append(slot.recentTools, actSummary)
	if len(slot.recentTools) > maxRecentToolsPerSlot {
		slot.recentTools = append([]string(nil), slot.recentTools[len(slot.recentTools)-maxRecentToolsPerSlot:]...)
	}
	if len(toolPaths) > 0 {
		slot.recentPaths = appendRecentPaths(slot.recentPaths, toolPaths, maxRecentPathsPerSlot)
	}
	e.mu.Unlock()
}

// liveWorktreeSlots lists running turns with the paths they touched, including turns a draining
// predecessor still runs after a hot handover.
func (e *Engine) liveWorktreeSlots() []rawLiveWorktreeSlot {
	e.mu.Lock()
	defer e.mu.Unlock()
	live := make(map[slotKey]rawLiveWorktreeSlot)
	for k, list := range e.remoteSlots {
		for _, rs := range list {
			ls := live[k]
			ls.paths = append(ls.paths, rs.recentPaths...)
			live[k] = ls
		}
	}
	for k, s := range e.slots {
		if s != nil && s.busy {
			live[k] = rawLiveWorktreeSlot{activity: s.lastActivity, paths: append(live[k].paths, s.recentPaths...)}
		}
	}
	out := make([]rawLiveWorktreeSlot, 0, len(live))
	for k, ls := range live {
		ls.topicID, ls.agentID = k.topicID, k.agentID
		out = append(out, ls)
	}
	return out
}

func (e *Engine) slotHasQueuedOutcome(slot *agentSlot) bool {
	e.mu.Lock()
	queued := slot.pendingAction != nil || slot.pingReason != "" || slot.proposedApproval
	e.mu.Unlock()
	return queued
}

func (e *Engine) slotHasSentAnyDM(slot *agentSlot) bool {
	e.mu.Lock()
	has := len(slot.dmSentTargets) > 0
	e.mu.Unlock()
	return has
}

func (e *Engine) slotHasDMSentTo(slot *agentSlot, key slotKey) bool {
	e.mu.Lock()
	sent := slot.dmSentTargets[key]
	e.mu.Unlock()
	return sent
}

func (e *Engine) setSlotDeferredArchive(slot *agentSlot, req *pendingArchiveRequest) {
	e.mu.Lock()
	slot.deferredArchive = req
	e.mu.Unlock()
}

func (e *Engine) consumeSlotSignals(slot *agentSlot) turnSlotSignals {
	e.mu.Lock()
	defer e.mu.Unlock()
	act := slot.pendingAction
	explicit := act != nil && (act.Action == "handoff" || act.Action == "parallel")
	sig := turnSlotSignals{
		pingReason:           slot.pingReason,
		proposedApproval:     slot.proposedApproval,
		peerRepliedOutOfBand: slot.peerRepliedOutOfBand,
		act:                  act,
		archive:              slot.pendingArchive,
		explicit:             explicit,
		suppressReturn:       slot.proposedApproval || slot.pingReason != "" || explicit,
		cancelReason:         slot.cancelReason,
		cancelTopicNote:      slot.cancelTopicNote,
	}
	slot.pendingAction = nil
	slot.pendingThenExplicit = false
	slot.pendingArchive = nil
	slot.finalizing = true
	slot.cancelReason = ""
	slot.cancelTopicNote = ""
	return sig
}

func (e *Engine) slotHasQueue(slot *agentSlot) bool {
	e.mu.Lock()
	has := len(slot.queue) > 0
	e.mu.Unlock()
	return has
}

func (e *Engine) localActiveMsgID(topicID, agentID string) string {
	e.mu.Lock()
	defer e.mu.Unlock()
	if s := e.slots[slotKey{topicID: topicID, agentID: agentID}]; s != nil && s.busy {
		return s.activeMsgID
	}
	return ""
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

func (e *Engine) claimDelegatedPostCompletion(topicID, speakerID, replyMsgID, returnToAgentID string) (runLocal, shuttingDown bool, forward func(string, string, string, string)) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.handover.draining {
		e.recordDrainedDuringHandoverLocked(topicID, speakerID, replyMsgID, store.ChannelPublic, returnToAgentID, true)
		return false, false, e.handover.onDelegate
	}
	if e.handover.shuttingDown {
		return false, true, nil
	}
	if !e.markDelegateSeenLocked(replyMsgID) {
		return false, false, nil
	}
	e.trackTaskLocked()
	e.beginPendingDelegateLocked(topicID)
	return true, false, nil
}

func (e *Engine) cancelAllWithReason(planned bool, _ string) {
	now := time.Now().UTC()
	var msgReason string
	e.mu.Lock()
	expired := e.expirePlannedRestartLocked(now)
	isPlanned := planned || e.plannedRestart.active != nil
	e.mu.Unlock()
	if expired {
		e.deleteExpiredPlannedRestartSetting()
	}
	if isPlanned {
		msgReason = plannedRestartCancelMessage(e.resolvedLocale(context.Background()))
	}
	e.mu.Lock()
	if !e.handover.shuttingDown {
		e.handover.shuttingDown = true
		e.plannedRestart.setShuttingDown = planned
		if e.handover.shutdownCh != nil {
			close(e.handover.shutdownCh)
		}
	} else if !planned {
		e.plannedRestart.setShuttingDown = false
	}
	if planned {
		if e.plannedRestart.active == nil {
			e.plannedRestart.active = make(chan struct{})
		}
		if e.plannedRestart.expiresAt.IsZero() {
			e.plannedRestart.expiresAt = now.Add(e.plannedRestart.ttl)
		}
	}
	for _, s := range e.slots {
		e.interruptQueueLocked(s)
		if isPlanned && s.cancelReason == "" {
			s.cancelReason = msgReason
		}
		if s.active != nil {
			s.active()
		}
	}
	e.cancelAllEndlessTimersLocked()
	if !planned {
		for _, up := range e.handover.upstreams {
			if up != nil && up.cancel != nil {
				up.cancel()
			}
		}
	}
	e.mu.Unlock()
	e.stopAllTopicWakeTimers()
}

func (e *Engine) finalizeReconciledParallel(parentID, topicID, thenNotify string, hopDepth int, targets []string, outcomes map[string]store.MessageStatus, groupSuppress bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.handover.draining || e.handover.shuttingDown {
		return
	}
	if !e.markDelegateSeenLocked("parallel:" + parentID) {
		return
	}
	g := &parallelGroup{
		triggerID:      parentID,
		topicID:        topicID,
		thenNotify:     thenNotify,
		hopDepth:       hopDepth,
		targets:        targets,
		outcomes:       outcomes,
		stopEpoch:      e.slotCoord.topicStopEpoch[topicID],
		suppressReturn: groupSuppress,
	}
	e.finalizeParallelLocked(g)
}
