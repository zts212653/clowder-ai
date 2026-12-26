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
	defaultEndlessNoToolPause       = 3
	defaultEndlessReturnRecheck     = 5 * time.Second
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
	returnRecheck    time.Duration
}

func defaultEndlessTuning() endlessTuning {
	return endlessTuning{
		retrySchedule:    append([]time.Duration(nil), defaultEndlessRetrySchedule...),
		noToolCooldown:   defaultEndlessNoToolCooldown,
		stepDelay:        defaultEndlessStepDelay,
		sessionResetKeep: defaultEndlessSessionResetEvery,
		returnRecheck:    defaultEndlessReturnRecheck,
	}
}

// SetEndlessTuningForTest overrides endless-mode delays and session reset cadence for deterministic tests.
func (e *Engine) SetEndlessTuningForTest(retrySchedule []time.Duration, noToolCooldown, stepDelay time.Duration, sessionResetEvery int, returnRecheck ...time.Duration) {
	recheck := defaultEndlessReturnRecheck
	if len(returnRecheck) > 0 && returnRecheck[0] > 0 {
		recheck = returnRecheck[0]
	}
	e.mu.Lock()
	e.endless.tuning = endlessTuning{
		retrySchedule:    append([]time.Duration(nil), retrySchedule...),
		noToolCooldown:   noToolCooldown,
		stepDelay:        stepDelay,
		sessionResetKeep: sessionResetEvery,
		returnRecheck:    recheck,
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

func (e *Engine) replaceEndlessTimerLocked(topicID string) (uint64, context.Context, context.CancelFunc) {
	if prev, ok := e.endless.timers[topicID]; ok {
		prev.cancel()
	}
	e.endless.timerSeq++
	entryID := e.endless.timerSeq
	ctx, cancel := context.WithCancel(context.Background())
	e.endless.timers[topicID] = endlessTimerEntry{id: entryID, cancel: cancel}
	return entryID, ctx, cancel
}

func (e *Engine) clearEndlessTimer(topicID string, entryID uint64) {
	e.mu.Lock()
	if cur, ok := e.endless.timers[topicID]; ok && cur.id == entryID {
		delete(e.endless.timers, topicID)
	}
	e.mu.Unlock()
}

// CancelEndlessTimer cancels any pending cooldown timer waiting to schedule the next endless round.
func (e *Engine) CancelEndlessTimer(topicID string) {
	e.mu.Lock()
	e.endless.cancelEpoch[topicID]++
	if entry, ok := e.endless.timers[topicID]; ok {
		entry.cancel()
		delete(e.endless.timers, topicID)
	}
	delete(e.endless.pendingWait, topicID)
	delete(e.endless.noToolStreak, topicID)
	e.mu.Unlock()
}

// OnEndlessDisabled cancels any pending cooldown timer and settles the topic to idle
// immediately if no agent is actively executing a final round.
func (e *Engine) OnEndlessDisabled(topicID string) {
	e.endlessTransition.Lock()
	defer e.endlessTransition.Unlock()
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
	e.endlessTransition.Lock()
	defer e.endlessTransition.Unlock()
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return false, err
	}
	if tp.Archived || !tp.EndlessMode || strings.TrimSpace(tp.LeadAgentID) == "" {
		return false, nil
	}
	qs, err := e.store.GetTopicQueueState(ctx, topicID)
	if err != nil {
		return false, err
	}
	if qs.Paused {
		return false, nil
	}
	if n, cErr := e.store.CountPendingReturnSubtopics(ctx, topicID); cErr == nil && n > 0 {
		loc := e.resolvedLocale(ctx)
		if saved, ok, uErr := e.store.UpdateTopicStatusIfEndless(ctx, topicID, store.TopicWorking, i18n.Pick(loc, fmt.Sprintf("等待 %d 个子话题回传", n), fmt.Sprintf("Waiting for %d subtopic return(s)", n))); uErr == nil && ok {
			e.publishTopicUpdated(saved)
		}
		e.mu.Lock()
		epoch := e.endless.cancelEpoch[topicID]
		e.mu.Unlock()
		e.scheduleEndlessPendingReturnRecheck(topicID, e.getEndlessTuning().returnRecheck, epoch)
		return false, nil
	}
	loc := e.resolvedLocale(ctx)
	lead, err := e.getResolvedAgent(ctx, tp.LeadAgentID)
	if err != nil || !lead.IsCallable() {
		return false, fmt.Errorf("%s", i18n.Pick(loc, "统筹成员不可用", "Topic lead is unavailable"))
	}

	e.mu.Lock()
	_, timerPending := e.endless.timers[topicID]
	busy := e.topicHasBusyLocked(topicID, "") || timerPending
	e.mu.Unlock()
	if busy {
		return false, nil
	}

	trigger, ok := e.latestPublicTrigger(ctx, topicID)
	if !ok {
		return false, nil
	}

	e.mu.Lock()
	e.endless.cancelEpoch[topicID]++
	e.mu.Unlock()
	if tp.EndlessRounds <= 0 {
		bumped, ok, bErr := e.store.IncrementTopicEndlessRound(ctx, topicID, tp.LeadAgentID)
		if bErr != nil {
			return false, bErr
		}
		if !ok {
			return false, nil
		}
		tp = bumped
	}
	round := maxInt(1, tp.EndlessRounds)
	e.updateTopicStatus(
		topicID,
		store.TopicWorking,
		i18n.Pick(
			loc,
			fmt.Sprintf("%s RSI 进行中（第 %d 轮）", lead.DisplayName, round),
			fmt.Sprintf("%s in RSI mode (round %d)", lead.DisplayName, round),
		),
	)

	err = e.enqueue(queuedTask{
		topicID:      topicID,
		agentID:      lead.ID,
		trigger:      trigger,
		endlessRound: round,
		routingNote:  i18n.Pick(loc, fmt.Sprintf("RSI 第 %d 轮", round), fmt.Sprintf("RSI round %d", round)),
	})
	if err != nil {
		return false, err
	}
	return true, nil
}

// RecoverStartupTopics gives interrupted parallel work priority over a fresh
// coordinator round. Ordinary turns still defer to a successfully started lead.
func (e *Engine) RecoverStartupTopics(ctx context.Context, manifest *PlannedRestartManifest) []string {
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
	var resumed []string
	for _, tp := range topics {
		if tp.Status == store.TopicError && isEndlessFatalStatusNote(tp.StatusNote) {
			continue
		}
		if parallel[tp.ID] {
			deferred[tp.ID] = true
			continue
		}
		started, sErr := e.StartEndlessTopic(ctx, tp.ID)
		if sErr == nil && started {
			resumed = append(resumed, tp.ID)
		}
	}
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
	if err != nil || tp.Archived || !tp.EndlessMode || strings.TrimSpace(tp.LeadAgentID) == "" || tp.Status == store.TopicError {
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

	claimed := true
	defer func() {
		if claimed {
			e.releaseEndlessClaim(topicID, claimID)
		}
	}()

	if e.isDraining() {
		if reply != nil && reply.ID != "" {
			if onDel := e.getOnDelegate(); onDel != nil {
				onDel(topicID, finishingAgentID, reply.ID)
				return true
			}
		}
		return false
	}
	if !e.endlessEpochCurrent(topicID, startEpoch) {
		return true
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
		if saved, ok, uErr := e.store.UpdateTopicStatusIfEndless(ctx, topicID, store.TopicWorking, i18n.Pick(loc, fmt.Sprintf("等待 %d 个子话题回传", n), fmt.Sprintf("Waiting for %d subtopic return(s)", n))); uErr == nil && ok {
			e.publishTopicUpdated(saved)
		}
		e.scheduleEndlessPendingReturnRecheck(topicID, e.getEndlessTuning().returnRecheck, startEpoch)
		return true
	}
	e.mu.Lock()
	if e.endless.cancelEpoch[topicID] != startEpoch {
		e.mu.Unlock()
		return true
	}
	_, pendingWait := e.endless.pendingWait[topicID]
	streak := e.endless.noToolStreak[topicID]
	if reply != nil && reply.Usage != nil && reply.Usage.ToolCalls == 0 && reply.Action == nil && !pendingWait {
		streak++
	} else {
		streak = 0
	}
	e.endless.noToolStreak[topicID] = streak
	e.mu.Unlock()
	if streak >= defaultEndlessNoToolPause {
		e.endlessTransition.Lock()
		defer e.endlessTransition.Unlock()
		if !e.endlessEpochCurrent(topicID, startEpoch) {
			return true
		}
		note := i18n.Pick(loc,
			fmt.Sprintf("连续 %d 轮无工具/实验推进，已暂停等待纠偏", streak),
			fmt.Sprintf("Paused after %d consecutive tool-less rounds — awaiting steering", streak))
		_, _ = e.store.SetTopicEndlessMode(ctx, topicID, false)
		e.CancelEndlessTimer(topicID)
		if saved, uErr := e.store.UpdateTopicStatus(ctx, topicID, store.TopicNeedsReply, note, note); uErr == nil {
			e.publishTopicUpdated(saved)
		}
		return true
	}

	updated, ok, err := e.store.IncrementTopicEndlessRound(ctx, topicID, lead.ID)
	if err != nil {
		return false
	}
	if !ok {
		return true
	}
	tp = updated
	if !e.endlessEpochCurrent(topicID, startEpoch) {
		return true
	}
	e.launchNextEndlessRound(ctx, topicID, lead, tp, reply, startEpoch, &claimed)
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

func (e *Engine) endlessEpochCurrent(topicID string, epoch uint64) bool {
	e.mu.Lock()
	current := e.endless.cancelEpoch[topicID] == epoch
	e.mu.Unlock()
	return current
}

func (e *Engine) releaseEndlessClaim(topicID string, claimID uint64) {
	e.mu.Lock()
	if cur, ok := e.endless.timers[topicID]; ok && cur.id == claimID {
		delete(e.endless.timers, topicID)
	}
	e.mu.Unlock()
}

func (e *Engine) launchNextEndlessRound(
	ctx context.Context,
	topicID string,
	lead store.Agent,
	tp store.Topic,
	reply *store.Message,
	startEpoch uint64,
	claimed *bool,
) {
	tuning := e.getEndlessTuning()
	freshSession := false
	if tuning.sessionResetKeep > 0 && tp.EndlessRounds > 1 && tp.EndlessRounds%tuning.sessionResetKeep == 0 {
		_ = e.store.ClearAgentSession(ctx, topicID, lead.ID)
		freshSession = true
	}
	e.mu.Lock()
	wait, hasWait := e.endless.pendingWait[topicID]
	delete(e.endless.pendingWait, topicID)
	e.mu.Unlock()
	if hasWait && wait.fromAgentID != lead.ID {
		hasWait = false
	}

	loc := e.resolvedLocale(ctx)
	statusNote := i18n.Pick(loc,
		fmt.Sprintf("%s RSI 进行中（第 %d 轮）", lead.DisplayName, tp.EndlessRounds),
		fmt.Sprintf("%s in RSI mode (round %d)", lead.DisplayName, tp.EndlessRounds))
	if hasWait && wait.delay > 0 {
		until := time.Now().Add(wait.delay).Format("15:04")
		reason := truncateHeadTail(strings.TrimSpace(wait.reason), 40)
		zh, en := fmt.Sprintf("%s RSI 休眠等待中（至 %s）", lead.DisplayName, until), fmt.Sprintf("%s in RSI sleep until %s", lead.DisplayName, until)
		if reason != "" {
			zh, en = fmt.Sprintf("%s RSI 休眠等待中（至 %s · %s）", lead.DisplayName, until, reason), fmt.Sprintf("%s in RSI sleep until %s (%s)", lead.DisplayName, until, reason)
		}
		statusNote = i18n.Pick(loc, zh, en)
	}
	saved, updatedEndless, uErr := e.store.UpdateTopicStatusIfEndless(ctx, topicID, store.TopicWorking, statusNote)
	if uErr != nil || !updatedEndless {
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
	if hasWait && wait.delay > 0 {
		cooldown = wait.delay
	}

	var trigger store.Message
	if reply != nil && reply.ID != "" && reply.Channel == store.ChannelPublic {
		trigger = *reply
	} else if found, ok := e.latestPublicTrigger(ctx, topicID); ok {
		trigger = found
	}

	nextRound := tp.EndlessRounds
	*claimed = false
	applog.Info("engine", "endless.next", "topic", applog.ShortID(topicID), "lead", lead.ID, "round", nextRound, "fresh", freshSession, "delay", cooldown)
	e.scheduleEndlessDispatch(topicID, lead.ID, lead.DisplayName, trigger, nextRound, freshSession, cooldown, startEpoch)
}

func (e *Engine) scheduleEndlessDispatch(
	topicID, leadID, leadName string,
	trigger store.Message,
	round int,
	freshSession bool,
	delay time.Duration,
	expectedEpoch uint64,
) {
	e.mu.Lock()
	if e.handover.shuttingDown || e.endless.cancelEpoch[topicID] != expectedEpoch {
		e.mu.Unlock()
		return
	}
	stopEpoch := e.slotCoord.topicStopEpoch[topicID]
	entryID, timerCtx, _ := e.replaceEndlessTimerLocked(topicID)
	e.mu.Unlock()

	clearTimer := func() { e.clearEndlessTimer(topicID, entryID) }

	dispatch := func() {
		if timerCtx.Err() != nil {
			clearTimer()
			return
		}
		tp, err := e.store.GetTopic(context.Background(), topicID)
		if err != nil || tp.Archived || !tp.EndlessMode || tp.LeadAgentID != leadID {
			clearTimer()
			return
		}
		if e.isDraining() {
			clearTimer()
			return
		}
		// Keep the timer slot occupied until enqueue marks the agent slot busy, preventing
		// a concurrent settlement from observing an idle gap and double-incrementing EndlessRounds.
		loc := e.resolvedLocale(context.Background())
		err = e.enqueue(queuedTask{
			topicID:             topicID,
			agentID:             leadID,
			trigger:             trigger,
			endlessRound:        round,
			endlessFreshSession: freshSession,
			routingNote:         i18n.Pick(loc, fmt.Sprintf("RSI 第 %d 轮", round), fmt.Sprintf("RSI round %d", round)),
			requireStopEpoch:    true,
			stopEpoch:           stopEpoch,
		})
		clearTimer()
		if err != nil {
			if errors.Is(err, context.Canceled) {
				return
			}
			e.updateTopicStatus(
				topicID,
				store.TopicError,
				i18n.Pick(
					loc,
					fmt.Sprintf("%s RSI 入队失败：%v", leadName, err),
					fmt.Sprintf("%s RSI enqueue failed: %v", leadName, err),
				),
			)
		}
	}

	if delay <= 0 {
		dispatch()
		return
	}

	e.wg.Add(1)
	go func() {
		defer e.wg.Done()
		timer := time.NewTimer(delay)
		defer timer.Stop()
		select {
		case <-timer.C:
			dispatch()
		case <-timerCtx.Done():
			clearTimer()
		}
	}()
}

func (e *Engine) scheduleEndlessPendingReturnRecheck(topicID string, delay time.Duration, expectedEpoch uint64) {
	e.mu.Lock()
	if e.handover.shuttingDown || e.endless.cancelEpoch[topicID] != expectedEpoch {
		e.mu.Unlock()
		return
	}
	entryID, timerCtx, _ := e.replaceEndlessTimerLocked(topicID)
	e.mu.Unlock()
	e.wg.Add(1)
	go func() {
		defer e.wg.Done()
		timer := time.NewTimer(delay)
		defer timer.Stop()
		select {
		case <-timer.C:
			e.mu.Lock()
			matched := e.endless.timers[topicID].id == entryID
			if matched {
				delete(e.endless.timers, topicID)
			}
			e.mu.Unlock()
			if !matched {
				return
			}
			ctx := context.Background()
			tp, err := e.store.GetTopic(ctx, topicID)
			if err != nil || tp.Archived || !tp.EndlessMode || strings.TrimSpace(tp.LeadAgentID) == "" {
				return
			}
			n, err := e.store.CountPendingReturnSubtopics(ctx, topicID)
			if err != nil {
				return
			}
			if n > 0 {
				e.scheduleEndlessPendingReturnRecheck(topicID, delay, expectedEpoch)
				return
			}
			_, _ = e.StartEndlessTopic(ctx, topicID)
		case <-timerCtx.Done():
			e.clearEndlessTimer(topicID, entryID)
		}
	}()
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
	return !tp.Archived && tp.EndlessMode && strings.TrimSpace(tp.LeadAgentID) != ""
}

func (e *Engine) SetEndlessWait(ctx context.Context, topicID string, delay time.Duration, reason, fromAgentID string) error {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return err
	}
	if tp.Archived || !tp.EndlessMode {
		return errors.New("仅未归档的 RSI 模式话题支持休眠等待")
	}
	if delay < 10*time.Second || delay > 6*time.Hour {
		return errors.New("等待时长需在 10s–6h 之间")
	}
	from := strings.TrimSpace(fromAgentID)
	if from == "" || e.isAgentInActiveDMTurn(topicID, from) || strings.TrimSpace(tp.LeadAgentID) != from {
		return errors.New("仅本话题统筹成员可在非私聊回合设置休眠等待")
	}
	e.mu.Lock()
	e.endless.pendingWait[topicID] = endlessWaitReq{delay: delay, reason: strings.TrimSpace(reason), fromAgentID: from}
	e.mu.Unlock()
	return nil
}

func (e *Engine) resetEndlessNoToolStreak(topicID string) {
	e.mu.Lock()
	delete(e.endless.noToolStreak, topicID)
	e.mu.Unlock()
}
