package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	defaultEndlessSessionResetEvery = 15
	defaultEndlessNoToolCooldown    = 3 * time.Second
	defaultEndlessStepDelay         = 200 * time.Millisecond
)

var defaultEndlessRetrySchedule = []time.Duration{
	5 * time.Second,
	15 * time.Second,
	30 * time.Second,
	60 * time.Second,
	120 * time.Second,
	300 * time.Second,
}

type endlessTuning struct {
	retrySchedule    []time.Duration
	noToolCooldown   time.Duration
	stepDelay        time.Duration
	sessionResetKeep int
}

func defaultEndlessTuning() endlessTuning {
	return endlessTuning{
		retrySchedule:    append([]time.Duration(nil), defaultEndlessRetrySchedule...),
		noToolCooldown:   defaultEndlessNoToolCooldown,
		stepDelay:        defaultEndlessStepDelay,
		sessionResetKeep: defaultEndlessSessionResetEvery,
	}
}

// SetEndlessTuningForTest overrides endless-mode delays and session reset cadence for deterministic tests.
func (e *Engine) SetEndlessTuningForTest(retrySchedule []time.Duration, noToolCooldown, stepDelay time.Duration, sessionResetEvery int) {
	e.mu.Lock()
	e.endless.tuning = endlessTuning{
		retrySchedule:    append([]time.Duration(nil), retrySchedule...),
		noToolCooldown:   noToolCooldown,
		stepDelay:        stepDelay,
		sessionResetKeep: sessionResetEvery,
	}
	e.mu.Unlock()
}

func (e *Engine) getEndlessTuning() endlessTuning {
	e.mu.Lock()
	t := e.endless.tuning
	e.mu.Unlock()
	if len(t.retrySchedule) == 0 {
		t.retrySchedule = append([]time.Duration(nil), defaultEndlessRetrySchedule...)
	}
	return t
}

func (e *Engine) endlessRetryDelay(attempt int) time.Duration {
	t := e.getEndlessTuning()
	if len(t.retrySchedule) == 0 {
		return 5 * time.Second
	}
	idx := attempt - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(t.retrySchedule) {
		idx = len(t.retrySchedule) - 1
	}
	return t.retrySchedule[idx]
}

type endlessTimerEntry struct {
	id     uint64
	cancel context.CancelFunc
}

// CancelEndlessTimer cancels any pending cooldown timer waiting to schedule the next endless round.
func (e *Engine) CancelEndlessTimer(topicID string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.cancelEndlessTimerLocked(topicID)
}

func (e *Engine) cancelEndlessTimerLocked(topicID string) {
	e.endless.cancelEpoch[topicID]++
	if entry, ok := e.endless.timers[topicID]; ok {
		entry.cancel()
		delete(e.endless.timers, topicID)
	}
	delete(e.endless.noToolStreak, topicID)
	delete(e.endless.goalRefreshOpen, topicID)
}

func (e *Engine) markEndlessGoalRefreshOpen(topicID string, msg store.Message) {
	if isDirectHumanMessage(msg) {
		e.mu.Lock()
		e.endless.goalRefreshOpen[topicID] = true
		e.mu.Unlock()
	}
}
func (e *Engine) resetEndlessNoToolStreak(topicID string) {
	e.mu.Lock()
	delete(e.endless.noToolStreak, topicID)
	e.mu.Unlock()
}

// OnEndlessDisabled cancels any pending cooldown timer and settles the topic to idle
// immediately if no agent is actively executing a final round.
func (e *Engine) OnEndlessDisabled(topicID string) {
	e.CancelEndlessTimer(topicID)
	e.settleWorkingTopicIfIdle(topicID)
}

func isEndlessFatalStatusNote(note string) bool {
	trimmed := strings.TrimSpace(note)
	if trimmed == "" {
		return false
	}
	for _, prefix := range []string{
		"登录或鉴权失效",
		"模型配置或上下文受限",
		"模型配置不可用",
		"上下文已超模型上限",
		"CLI 不可用或权限受限",
		"配额或额度已用尽",
		"账号准备失败",
		"未找到成员",
	} {
		if strings.Contains(trimmed, prefix) {
			return true
		}
	}
	return false
}

// IsTopicBusy reports whether the topic currently has any active/queued slot or pending endless timer.
func (e *Engine) IsTopicBusy(topicID string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.topicHasBusyLocked(topicID, "") {
		return true
	}
	_, pending := e.endless.timers[topicID]
	return pending
}

// StartEndlessTopic immediately wakes the coordinator for an endless topic if it already has
// conversation history and no agent is currently running or queued in that topic.
func (e *Engine) StartEndlessTopic(ctx context.Context, topicID string) (bool, error) {
	return e.startLoopTopic(ctx, topicID, false)
}

func (e *Engine) updateLoopTopicStatus(ctx context.Context, topicID string, freshLoop bool, status store.TopicStatus, note string) (store.Topic, bool, error) {
	if freshLoop {
		return e.store.UpdateTopicStatusIfFreshLoop(ctx, topicID, status, note)
	}
	return e.store.UpdateTopicStatusIfEndless(ctx, topicID, status, note)
}

func (e *Engine) hasPendingFreshLoopApproval(ctx context.Context, topicID string, freshLoop bool) bool {
	if !freshLoop {
		return false
	}
	n, err := e.store.CountPendingApprovalsByTopic(ctx, topicID)
	return err != nil || n > 0
}

func (e *Engine) startLoopTopic(ctx context.Context, topicID string, freshLoop bool) (bool, error) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return false, err
	}
	active := tp.EndlessMode
	if freshLoop {
		active = tp.FreshLoopMode && tp.Status != store.TopicNeedsReply
	}
	if tp.Archived || !active || strings.TrimSpace(tp.LeadAgentID) == "" {
		return false, nil
	}
	if e.hasPendingFreshLoopApproval(ctx, topicID, freshLoop) {
		return false, nil
	}
	qs, err := e.store.GetTopicQueueState(ctx, topicID)
	if err != nil {
		return false, err
	}
	if qs.Paused {
		return false, nil
	}
	e.mu.Lock()
	_, timerPending := e.endless.timers[topicID]
	busy := e.topicHasBusyLocked(topicID, "") || timerPending
	startEpoch := e.endless.cancelEpoch[topicID]
	e.mu.Unlock()
	if busy {
		return false, nil
	}
	if n, cErr := e.store.CountPendingReturnSubtopics(ctx, topicID); cErr == nil && n > 0 {
		loc := e.resolvedLocale(ctx)
		if saved, ok, uErr := e.updateLoopTopicStatus(ctx, topicID, freshLoop, store.TopicWorking, i18n.Pick(loc, fmt.Sprintf("等待 %d 个子话题回传", n), fmt.Sprintf("Waiting for %d subtopic return(s)", n))); uErr == nil && ok {
			e.publishTopicUpdated(saved)
		}
		return false, nil
	}
	loc := e.resolvedLocale(ctx)
	lead, err := e.getResolvedAgent(ctx, tp.LeadAgentID)
	if err != nil || !lead.IsCallable() {
		return false, fmt.Errorf("%s", i18n.Pick(loc, "统筹成员不可用", "Topic lead is unavailable"))
	}
	var trigger store.Message
	if freshLoop {
		if strings.TrimSpace(tp.FreshLoopPrompt) == "" {
			if _, ok := e.latestPublicTrigger(ctx, topicID); !ok {
				return false, nil
			}
		}
	} else {
		var ok bool
		trigger, ok = e.latestPublicTrigger(ctx, topicID)
		if !ok {
			return false, nil
		}
	}
	round := tp.EndlessRounds
	if freshLoop {
		round = tp.FreshLoopRounds
	}
	if round <= 0 {
		var (
			bumped store.Topic
			ok     bool
			bErr   error
		)
		if freshLoop {
			bumped, ok, bErr = e.store.IncrementTopicFreshLoopRound(ctx, topicID, lead.ID)
		} else {
			bumped, ok, bErr = e.store.IncrementTopicEndlessRound(ctx, topicID, lead.ID)
		}
		if bErr != nil {
			return false, bErr
		}
		if !ok {
			return false, nil
		}
		tp = bumped
		if freshLoop {
			round = tp.FreshLoopRounds
		} else {
			round = tp.EndlessRounds
		}
	}
	round = maxInt(1, round)
	note := i18n.Pick(loc, fmt.Sprintf("%s RSI 进行中（第 %d 轮）", lead.DisplayName, round), fmt.Sprintf("%s in RSI mode (round %d)", lead.DisplayName, round))
	if freshLoop {
		note = i18n.Pick(loc, fmt.Sprintf("%s 冷启循环进行中（第 %d 轮）", lead.DisplayName, round), fmt.Sprintf("%s in Fresh Loop (round %d)", lead.DisplayName, round))
	}
	if saved, ok, uErr := e.updateLoopTopicStatus(ctx, topicID, freshLoop, store.TopicWorking, note); uErr == nil && ok {
		e.publishTopicUpdated(saved)
	}
	if err := e.scheduleLoopDispatch(topicID, lead.ID, lead.DisplayName, trigger, round, freshLoop, freshLoop, 0, startEpoch); err != nil {
		if errors.Is(err, context.Canceled) {
			return false, nil
		}
		return false, err
	}
	return true, nil
}

// RecoverStartupTopics gives interrupted parallel work priority over a fresh
// coordinator round. Ordinary turns still defer to a successfully started lead.
func (e *Engine) RecoverStartupTopics(ctx context.Context, manifest *PlannedRestartManifest, interrupted ...string) []string {
	if len(interrupted) > 0 {
		e.reportStartupInterruptedSubtopics(ctx, manifest, interrupted)
	}
	parallel := map[string]bool{}
	if manifest != nil {
		for _, turn := range manifest.Turns {
			if n := turn.ParallelGroup; n > 0 && n <= len(manifest.ParallelGroups) && manifest.ParallelGroups[n-1].TopicID == turn.TopicID {
				parallel[turn.TopicID] = true
			}
		}
	}
	deferred := map[string]bool{}
	topics, err := e.store.ListActiveEndlessTopics(ctx)
	if err != nil {
		topics = nil
	}
	if freshTopics, fErr := e.store.ListActiveFreshLoopTopics(ctx); fErr == nil {
		topics = append(topics, freshTopics...)
	}
	var resumed []string
	for _, tp := range topics {
		if tp.Status == store.TopicError && isEndlessFatalStatusNote(tp.StatusNote) {
			continue
		}
		if parallel[tp.ID] {
			deferred[tp.ID] = true
			continue
		}
		var (
			started bool
			sErr    error
		)
		if tp.FreshLoopMode {
			started, sErr = e.StartFreshLoopTopic(ctx, tp.ID)
		} else {
			started, sErr = e.StartEndlessTopic(ctx, tp.ID)
		}
		if sErr == nil && started {
			resumed = append(resumed, tp.ID)
		}
	}
	var keepDeferredMsgIDs []string
	if manifest != nil {
		for _, turn := range manifest.Turns {
			if turn.InterruptedMessageID != "" {
				keepDeferredMsgIDs = append(keepDeferredMsgIDs, turn.InterruptedMessageID)
			}
		}
	}
	_ = e.store.DeleteOrphanDeferredApprovals(ctx, keepDeferredMsgIDs)
	if manifest != nil {
		e.recoverPlannedRestartTurns(ctx, *manifest, resumed, deferred)
	}
	return resumed
}

func (e *Engine) latestPublicTrigger(ctx context.Context, topicID string) (store.Message, bool) {
	msgs, err := e.store.ListMessages(ctx, topicID, 0)
	if err != nil {
		return store.Message{}, false
	}
	for i := len(msgs) - 1; i >= 0; i-- {
		m := msgs[i]
		if m.Channel != store.ChannelPublic || m.Status == store.StatusStreaming {
			continue
		}
		if strings.TrimSpace(m.Content) == "" && len(m.Attachments) == 0 && len(m.WorkRefs) == 0 {
			continue
		}
		return m, true
	}
	return store.Message{}, false
}

// continueEndlessIfActive intercepts normal idle settlement when endless mode is enabled on the topic,
// scheduling the coordinator's next autonomous round. Returns true if endless mode owns the transition.
func (e *Engine) continueEndlessIfActive(topicID, finishingAgentID string, reply *store.Message) bool {
	ctx := context.Background()
	e.mu.Lock()
	expired := e.expirePlannedRestartLocked(time.Now().UTC())
	if e.handover.shuttingDown {
		e.mu.Unlock()
		if expired {
			e.deleteExpiredPlannedRestartSetting()
		}
		return false
	}
	startEpoch := e.endless.cancelEpoch[topicID]
	e.mu.Unlock()
	if expired {
		e.deleteExpiredPlannedRestartSetting()
	}

	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil || tp.Archived || strings.TrimSpace(tp.LeadAgentID) == "" || tp.Status == store.TopicError {
		return false
	}
	freshLoop := !tp.EndlessMode && tp.FreshLoopMode
	if !tp.EndlessMode && !freshLoop {
		return false
	}
	if freshLoop && (tp.Status == store.TopicNeedsReply || e.hasPendingFreshLoopApproval(ctx, topicID, true)) {
		return false
	}

	claimID, cancelled, deferToExisting := e.claimEndlessTransition(topicID, finishingAgentID, startEpoch)
	if cancelled {
		return true
	}
	if deferToExisting {
		e.publishTopicUpdated(tp)
		return true
	}

	defer e.releaseEndlessClaim(topicID, claimID)

	if e.isDraining() {
		if reply != nil && reply.ID != "" {
			if onDel := e.getOnDelegate(); onDel != nil {
				onDel(topicID, finishingAgentID, reply.ID, "")
				return true
			}
		}
		return false
	}

	lead, err := e.getResolvedAgent(ctx, tp.LeadAgentID)
	if err != nil || !lead.IsCallable() {
		return false
	}
	loc := e.resolvedLocale(ctx)
	if n, cErr := e.store.CountPendingReturnSubtopics(ctx, topicID); cErr == nil && n > 0 {
		e.resetEndlessNoToolStreak(topicID)
		if !e.endlessEpochCurrent(topicID, startEpoch) {
			return true
		}
		if saved, ok, uErr := e.updateLoopTopicStatus(ctx, topicID, freshLoop, store.TopicWorking, i18n.Pick(loc, fmt.Sprintf("等待 %d 个子话题回传", n), fmt.Sprintf("Waiting for %d subtopic return(s)", n))); uErr == nil && ok {
			e.publishTopicUpdated(saved)
		}
		return true
	}
	if qs, qErr := e.store.GetTopicQueueState(ctx, topicID); qErr == nil && !qs.Paused && len(qs.Items) > 0 {
		e.resetEndlessNoToolStreak(topicID)
		// A finishing reply yields to the upcoming drain. The nil-reply safety
		// net runs after a drain attempt and must settle if nothing launched.
		return reply != nil
	}
	if reply == nil {
		if latest, ok := e.latestPublicTrigger(ctx, topicID); ok && latest.SenderType == store.SenderAgent && latest.Status == store.StatusComplete {
			reply = &latest
		}
	}
	e.mu.Lock()
	if e.endless.cancelEpoch[topicID] != startEpoch {
		e.mu.Unlock()
		return true
	}
	streak := e.endless.noToolStreak[topicID]
	if reply != nil && reply.Usage != nil && reply.Usage.ToolCalls == 0 && reply.Action == nil {
		streak++
	} else {
		streak = 0
	}
	e.endless.noToolStreak[topicID] = streak
	delete(e.endless.goalRefreshOpen, topicID)
	e.mu.Unlock()
	if streak >= 3 {
		if !e.endlessEpochCurrent(topicID, startEpoch) {
			return true
		}
		var afterSeq int64
		if reply != nil {
			afterSeq = reply.Seq
		}
		note := i18n.Pick(loc, fmt.Sprintf("连续 %d 轮无工具/实验推进，已暂停等待纠偏", streak), fmt.Sprintf("Paused after %d consecutive tool-less rounds — awaiting steering", streak))
		var (
			paused store.Topic
			ok     bool
			pErr   error
		)
		if freshLoop {
			paused, ok, pErr = e.store.PauseFreshLoopTopicIfActive(ctx, topicID, lead.ID, afterSeq, note)
		} else {
			paused, ok, pErr = e.store.PauseEndlessTopicIfActive(ctx, topicID, lead.ID, afterSeq, note)
		}
		if pErr == nil && ok {
			e.CancelEndlessTimer(topicID)
			e.publishTopicUpdated(paused)
		}
		return true
	}

	var (
		updated store.Topic
		ok      bool
	)
	if freshLoop {
		updated, ok, err = e.store.IncrementTopicFreshLoopRound(ctx, topicID, lead.ID)
	} else {
		updated, ok, err = e.store.IncrementTopicEndlessRound(ctx, topicID, lead.ID)
	}
	if err != nil || !ok {
		return false
	}
	tp = updated
	if !e.endlessEpochCurrent(topicID, startEpoch) {
		return true
	}
	e.launchNextEndlessRound(ctx, topicID, lead, tp, reply, freshLoop, startEpoch)
	return true
}

func (e *Engine) claimEndlessTransition(topicID, finishingAgentID string, startEpoch uint64) (claimID uint64, cancelled, deferToExisting bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	otherBusy := e.topicHasBusyLocked(topicID, finishingAgentID)
	_, timerPending := e.endless.timers[topicID]
	if e.endless.cancelEpoch[topicID] != startEpoch {
		return 0, true, false
	}
	if otherBusy || timerPending {
		return 0, false, true
	}
	// Atomically claim the topic's endless transition slot while holding e.mu so no
	// concurrent settlement or dispatch can double-increment EndlessRounds.
	e.endless.timerSeq++
	claimID = e.endless.timerSeq
	e.endless.timers[topicID] = endlessTimerEntry{id: claimID, cancel: func() {}}
	return claimID, false, false
}

func (e *Engine) releaseEndlessClaim(topicID string, claimID uint64) {
	e.mu.Lock()
	if cur, ok := e.endless.timers[topicID]; ok && cur.id == claimID {
		delete(e.endless.timers, topicID)
	}
	e.mu.Unlock()
}

func (e *Engine) endlessEpochCurrent(topicID string, epoch uint64) bool {
	e.mu.Lock()
	current := e.endless.cancelEpoch[topicID] == epoch
	e.mu.Unlock()
	return current
}

func (e *Engine) launchNextEndlessRound(
	ctx context.Context,
	topicID string,
	lead store.Agent,
	tp store.Topic,
	reply *store.Message,
	freshLoop bool,
	startEpoch uint64,
) {
	tuning := e.getEndlessTuning()
	freshSession := freshLoop || (tuning.sessionResetKeep > 0 && tp.EndlessRounds > 1 && tp.EndlessRounds%tuning.sessionResetKeep == 0)

	loc := e.resolvedLocale(ctx)
	nextRound := tp.EndlessRounds
	statusNote := i18n.Pick(loc,
		fmt.Sprintf("%s RSI 进行中（第 %d 轮）", lead.DisplayName, nextRound),
		fmt.Sprintf("%s in RSI mode (round %d)", lead.DisplayName, nextRound),
	)
	if freshLoop {
		nextRound = tp.FreshLoopRounds
		statusNote = i18n.Pick(loc,
			fmt.Sprintf("%s 冷启循环进行中（第 %d 轮）", lead.DisplayName, nextRound),
			fmt.Sprintf("%s in Fresh Loop (round %d)", lead.DisplayName, nextRound),
		)
	}
	saved, updatedActive, uErr := e.updateLoopTopicStatus(ctx, topicID, freshLoop, store.TopicWorking, statusNote)
	if uErr != nil || !updatedActive {
		return
	}
	tp = saved
	e.publishTopicUpdated(tp)

	cooldown := tuning.stepDelay
	if reply != nil && reply.Usage != nil {
		if reply.Usage.ToolCalls == 0 && reply.Usage.DurationMS < 4000 {
			cooldown = tuning.noToolCooldown
		}
	}

	var trigger store.Message
	if !freshLoop {
		if reply != nil && reply.ID != "" && reply.Channel == store.ChannelPublic {
			trigger = *reply
		} else if found, ok := e.latestPublicTrigger(ctx, topicID); ok {
			trigger = found
		}
	}

	eventName := "endless.next"
	if freshLoop {
		eventName = "fresh_loop.next"
	}
	applog.Info("engine", eventName, "topic", applog.ShortID(topicID), "lead", lead.ID, "round", nextRound, "fresh", freshSession, "delay", cooldown)
	e.scheduleLoopDispatch(topicID, lead.ID, lead.DisplayName, trigger, nextRound, freshSession, freshLoop, cooldown, startEpoch)
}

func (e *Engine) scheduleEndlessDispatch(
	topicID, leadID, leadName string,
	trigger store.Message,
	round int,
	freshSession bool,
	delay time.Duration,
	expectedEpoch uint64,
) error {
	return e.scheduleLoopDispatch(topicID, leadID, leadName, trigger, round, freshSession, false, delay, expectedEpoch)
}

func (e *Engine) scheduleLoopDispatch(
	topicID, leadID, leadName string,
	trigger store.Message,
	round int,
	freshSession bool,
	freshLoop bool,
	delay time.Duration,
	expectedEpoch uint64,
) error {
	e.mu.Lock()
	if e.handover.shuttingDown || e.endless.cancelEpoch[topicID] != expectedEpoch {
		e.mu.Unlock()
		return context.Canceled
	}
	if prev, ok := e.endless.timers[topicID]; ok {
		prev.cancel()
		delete(e.endless.timers, topicID)
	}
	e.endless.timerSeq++
	entryID := e.endless.timerSeq
	timerCtx, cancel := context.WithCancel(context.Background())
	e.endless.timers[topicID] = endlessTimerEntry{id: entryID, cancel: cancel}
	stopEpoch := e.slotCoord.topicStopEpoch[topicID]
	e.mu.Unlock()

	clearTimer := func() {
		e.mu.Lock()
		if cur, ok := e.endless.timers[topicID]; ok && cur.id == entryID {
			delete(e.endless.timers, topicID)
		}
		e.mu.Unlock()
	}

	dispatch := func() error {
		if timerCtx.Err() != nil {
			clearTimer()
			return context.Canceled
		}
		tp, err := e.store.GetTopic(context.Background(), topicID)
		modeActive := tp.EndlessMode
		if freshLoop {
			modeActive = tp.FreshLoopMode
		}
		if err != nil || tp.Archived || !modeActive || tp.LeadAgentID != leadID {
			clearTimer()
			if err == nil && !tp.Archived {
				e.settleWorkingTopicIfIdle(topicID)
			}
			return context.Canceled
		}
		if e.isDraining() {
			clearTimer()
			return context.Canceled
		}
		loc := e.resolvedLocale(context.Background())
		endlessRound := round
		routingNote := i18n.Pick(loc, fmt.Sprintf("RSI 第 %d 轮", round), fmt.Sprintf("RSI round %d", round))
		errFmtZH, errFmtEN := "%s RSI 入队失败：%v", "%s RSI enqueue failed: %v"
		if freshLoop {
			endlessRound = 0
			routingNote = i18n.Pick(loc, fmt.Sprintf("冷启第 %d 轮", round), fmt.Sprintf("Fresh Loop round %d", round))
			errFmtZH, errFmtEN = "%s 冷启循环入队失败：%v", "%s Fresh Loop enqueue failed: %v"
		}
		err = e.enqueue(queuedTask{
			topicID:             topicID,
			agentID:             leadID,
			trigger:             trigger,
			endlessRound:        endlessRound,
			endlessFreshSession: freshSession,
			freshLoop:           freshLoop,
			routingNote:         routingNote,
			requireStopEpoch:    true,
			stopEpoch:           stopEpoch,
			endlessEpoch:        expectedEpoch,
			endlessTimerID:      entryID,
		})
		clearTimer()
		if err != nil {
			if errors.Is(err, context.Canceled) {
				return err
			}
			e.updateTopicStatus(
				topicID,
				store.TopicError,
				i18n.Pick(
					loc,
					fmt.Sprintf(errFmtZH, leadName, err),
					fmt.Sprintf(errFmtEN, leadName, err),
				),
			)
			return err
		}
		return nil
	}

	if delay <= 0 {
		return dispatch()
	}

	e.mu.Lock()
	if e.handover.shuttingDown || e.endless.timers[topicID].id != entryID {
		e.mu.Unlock()
		cancel()
		return context.Canceled
	}
	e.trackTaskLocked()
	e.mu.Unlock()
	go func() {
		defer e.finishTask()
		defer cancel()
		timer := time.NewTimer(delay)
		defer timer.Stop()
		select {
		case <-timer.C:
			_ = dispatch()
		case <-timerCtx.Done():
			clearTimer()
		}
	}()
	return nil
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func (e *Engine) isTopicEndlessActive(ctx context.Context, topicID string) bool {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return false
	}
	return !tp.Archived && (tp.EndlessMode || tp.FreshLoopMode) && strings.TrimSpace(tp.LeadAgentID) != ""
}

// resumeWaitingParentLoop re-evaluates an autonomous parent loop (RSI or Fresh Loop)
// waiting on sub's return when sub stops or archives without emitting a return message.
func (e *Engine) resumeWaitingParentLoop(ctx context.Context, sub store.Topic) {
	parentID := strings.TrimSpace(sub.ReturnTopicID)
	if parentID == "" || parentID == sub.ID || e.isShuttingDownOrPlannedRestart() || e.isDraining() {
		return
	}
	if qs, qErr := e.store.GetTopicQueueState(ctx, parentID); qErr == nil && qs.Paused {
		return
	}
	e.tryDrainTopic(parentID)
	e.continueEndlessIfActive(parentID, "", nil)
}

func (e *Engine) consumeEndlessGoalRefreshOpen(topicID string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if !e.endless.goalRefreshOpen[topicID] {
		return false
	}
	delete(e.endless.goalRefreshOpen, topicID)
	return true
}

func (e *Engine) hasEndlessTimerLocked(topicID string) bool {
	_, ok := e.endless.timers[topicID]
	return ok
}

func (e *Engine) matchesEndlessTimerLocked(topicID string, epoch, timerID uint64) bool {
	return e.endless.cancelEpoch[topicID] == epoch && e.endless.timers[topicID].id == timerID
}

func (e *Engine) endlessWaitingTopicIDsLocked() []string {
	if len(e.endless.timers) == 0 {
		return nil
	}
	ids := make([]string, 0, len(e.endless.timers))
	for id := range e.endless.timers {
		ids = append(ids, id)
	}
	return ids
}

func (e *Engine) cancelAllEndlessTimersLocked() {
	for topicID, entry := range e.endless.timers {
		e.endless.cancelEpoch[topicID]++
		if entry.cancel != nil {
			entry.cancel()
		}
		delete(e.endless.timers, topicID)
	}
}
