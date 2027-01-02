package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	topicWakesSettingKey    = "topic_wakes_v1"
	defaultTopicWakeMin     = 10 * time.Second
	maxTopicWakeDelay       = 24 * time.Hour
	topicWakeMissedGrace    = 2 * time.Minute
	maxTopicWakePromptRunes = 4000
	topicWakeNotePrefixZh   = "定时唤醒 · "
	topicWakeNotePrefixEn   = "Wake at "
)

var ErrInvalidTopicWake = errors.New("invalid topic wake")

// TopicWake is a lightweight, one-shot delayed wakeup scoped to a single topic.
// At most one pending wake exists per topic; setting a new one replaces the prior wake.
type TopicWake struct {
	ID        string    `json:"id"`
	TopicID   string    `json:"topicId"`
	AgentID   string    `json:"agentId,omitempty"`
	Prompt    string    `json:"prompt"`
	WakeAt    time.Time `json:"wakeAt"`
	CreatedAt time.Time `json:"createdAt"`
}

// SetTopicWakeInput specifies a one-shot topic wakeup using either DelaySeconds (--in)
// or WakeAt (--at RFC3339).
type SetTopicWakeInput struct {
	TopicID      string `json:"topicId"`
	AgentID      string `json:"agentId,omitempty"`
	Prompt       string `json:"prompt"`
	DelaySeconds int64  `json:"delaySeconds,omitempty"`
	WakeAt       string `json:"wakeAt,omitempty"`
}

type topicWakeTimerEntry struct {
	id     string
	wakeAt time.Time
	timer  *time.Timer
}

type engineTopicWakeState struct {
	mu       sync.Mutex
	timers   map[string]topicWakeTimerEntry
	minDelay time.Duration
	now      func() time.Time
}

func (e *Engine) topicWakeNow() time.Time {
	e.topicWake.mu.Lock()
	fn := e.topicWake.now
	e.topicWake.mu.Unlock()
	if fn != nil {
		return fn()
	}
	return time.Now()
}

func (e *Engine) topicWakeMinDelay() time.Duration {
	e.topicWake.mu.Lock()
	d := e.topicWake.minDelay
	e.topicWake.mu.Unlock()
	if d > 0 {
		return d
	}
	return defaultTopicWakeMin
}

// SetTopicWakeConfigForTest overrides the minimum delay and clock for deterministic tests.
func (e *Engine) SetTopicWakeConfigForTest(minDelay time.Duration, now func() time.Time) {
	e.topicWake.mu.Lock()
	e.topicWake.minDelay = minDelay
	e.topicWake.now = now
	e.topicWake.mu.Unlock()
}

func formatTopicWakeStatusNote(wakeAt time.Time, loc i18n.Locale) string {
	hhmm := wakeAt.Local().Format("15:04")
	if i18n.IsEnglish(loc) {
		return topicWakeNotePrefixEn + hhmm
	}
	return topicWakeNotePrefixZh + hhmm
}

func isTopicWakeStatusNote(note string) bool {
	return strings.HasPrefix(note, topicWakeNotePrefixZh) || strings.HasPrefix(note, topicWakeNotePrefixEn)
}

func (e *Engine) loadTopicWakesLocked(ctx context.Context) (map[string]TopicWake, error) {
	raw, err := e.store.GetSetting(ctx, topicWakesSettingKey)
	if err != nil {
		return nil, err
	}
	out := map[string]TopicWake{}
	if strings.TrimSpace(raw) == "" {
		return out, nil
	}
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		applog.Warn("engine", "topic_wake.corrupt_state_reset", "err", err)
		return map[string]TopicWake{}, nil
	}
	return out, nil
}

func (e *Engine) saveTopicWakesLocked(ctx context.Context, wakes map[string]TopicWake) error {
	if len(wakes) == 0 {
		return e.store.DeleteSetting(ctx, topicWakesSettingKey)
	}
	raw, err := json.Marshal(wakes)
	if err != nil {
		return err
	}
	return e.store.SetSetting(ctx, topicWakesSettingKey, string(raw))
}

func (e *Engine) stopTopicWakeTimer(topicID string) {
	e.topicWake.mu.Lock()
	if entry, ok := e.topicWake.timers[topicID]; ok {
		if entry.timer != nil {
			entry.timer.Stop()
		}
		delete(e.topicWake.timers, topicID)
	}
	e.topicWake.mu.Unlock()
}

func (e *Engine) stopAllTopicWakeTimers() {
	e.topicWake.mu.Lock()
	for topicID, entry := range e.topicWake.timers {
		if entry.timer != nil {
			entry.timer.Stop()
		}
		delete(e.topicWake.timers, topicID)
	}
	e.topicWake.mu.Unlock()
}

func (e *Engine) armTopicWakeTimer(w TopicWake) {
	delay := w.WakeAt.Sub(e.topicWakeNow().UTC())
	if delay < 0 {
		delay = 0
	}
	stopEpoch, ok := e.activeStopEpoch(w.TopicID)
	if !ok {
		return
	}
	topicID, wakeID := w.TopicID, w.ID
	e.topicWake.mu.Lock()
	if prev, exists := e.topicWake.timers[topicID]; exists && prev.timer != nil {
		prev.timer.Stop()
	}
	timer := time.AfterFunc(delay, func() {
		e.fireTopicWake(topicID, wakeID, stopEpoch)
	})
	e.topicWake.timers[topicID] = topicWakeTimerEntry{
		id:     wakeID,
		wakeAt: w.WakeAt,
		timer:  timer,
	}
	e.topicWake.mu.Unlock()
	// Re-check stopping state after publishing the timer so a concurrent CancelAll/EnterDrainMode
	// can never miss a timer armed across the lock handoff.
	if e.isStopping() {
		e.topicWake.mu.Lock()
		if cur, exists := e.topicWake.timers[topicID]; exists && cur.id == wakeID {
			if cur.timer != nil {
				cur.timer.Stop()
			}
			delete(e.topicWake.timers, topicID)
		}
		e.topicWake.mu.Unlock()
	}
}

func (e *Engine) pendingWakeStatusNote(topicID string) string {
	e.topicWake.mu.Lock()
	entry, ok := e.topicWake.timers[topicID]
	e.topicWake.mu.Unlock()
	if !ok || entry.wakeAt.IsZero() {
		return ""
	}
	return formatTopicWakeStatusNote(entry.wakeAt, e.resolvedLocale(context.Background()))
}

// GetTopicWake returns the currently armed one-shot wake for topicID, if any.
func (e *Engine) GetTopicWake(ctx context.Context, topicID string) (*TopicWake, error) {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return nil, fmt.Errorf("%w: missing topic id", ErrInvalidTopicWake)
	}
	if _, err := e.store.GetTopic(ctx, topicID); err != nil {
		return nil, err
	}
	e.topicWakeMu.Lock()
	wakes, err := e.loadTopicWakesLocked(ctx)
	e.topicWakeMu.Unlock()
	if err != nil {
		return nil, err
	}
	w, ok := wakes[topicID]
	if !ok {
		return nil, nil
	}
	return &w, nil
}

// SetTopicWake persists and arms a one-shot delayed wakeup for topicID, replacing any prior wake.
func (e *Engine) SetTopicWake(ctx context.Context, in SetTopicWakeInput) (TopicWake, error) {
	topicID := strings.TrimSpace(in.TopicID)
	if topicID == "" {
		return TopicWake{}, fmt.Errorf("%w: missing topic id", ErrInvalidTopicWake)
	}
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return TopicWake{}, err
	}
	if tp.Archived {
		return TopicWake{}, fmt.Errorf("%w: cannot set wake on archived topic", ErrInvalidTopicWake)
	}
	prompt := strings.TrimSpace(in.Prompt)
	if prompt == "" {
		return TopicWake{}, fmt.Errorf("%w: prompt is required", ErrInvalidTopicWake)
	}
	if utf8.RuneCountInString(prompt) > maxTopicWakePromptRunes {
		return TopicWake{}, fmt.Errorf("%w: prompt exceeds %d characters", ErrInvalidTopicWake, maxTopicWakePromptRunes)
	}

	hasDelay := in.DelaySeconds != 0
	hasAt := strings.TrimSpace(in.WakeAt) != ""
	if hasDelay == hasAt {
		return TopicWake{}, fmt.Errorf("%w: specify exactly one of delaySeconds or wakeAt", ErrInvalidTopicWake)
	}
	now := e.topicWakeNow().UTC()
	var wakeAt time.Time
	if hasDelay {
		delay := time.Duration(in.DelaySeconds) * time.Second
		minD := e.topicWakeMinDelay()
		if delay < minD || delay > maxTopicWakeDelay {
			return TopicWake{}, fmt.Errorf("%w: delay must be between %s and %s", ErrInvalidTopicWake, minD, maxTopicWakeDelay)
		}
		wakeAt = now.Add(delay)
	} else {
		parsed, pErr := time.Parse(time.RFC3339Nano, strings.TrimSpace(in.WakeAt))
		if pErr != nil {
			return TopicWake{}, fmt.Errorf("%w: invalid wakeAt (expected RFC3339): %v", ErrInvalidTopicWake, pErr)
		}
		wakeAt = parsed.UTC()
		delay := wakeAt.Sub(now)
		minD := e.topicWakeMinDelay()
		if delay < minD || delay > maxTopicWakeDelay {
			return TopicWake{}, fmt.Errorf("%w: wakeAt must be between %s and %s in the future", ErrInvalidTopicWake, minD, maxTopicWakeDelay)
		}
	}

	agentID := strings.TrimSpace(in.AgentID)
	if agentID != "" {
		ag, aErr := e.getResolvedAgent(ctx, agentID)
		if aErr != nil {
			return TopicWake{}, fmt.Errorf("%w: unknown agent %q", ErrInvalidTopicWake, agentID)
		}
		if !ag.IsCallable() {
			return TopicWake{}, fmt.Errorf("%w: agent %q is unavailable", ErrInvalidTopicWake, agentID)
		}
	}

	w := TopicWake{
		ID:        "wake_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:12],
		TopicID:   topicID,
		AgentID:   agentID,
		Prompt:    prompt,
		WakeAt:    wakeAt,
		CreatedAt: now,
	}

	e.topicWakeMu.Lock()
	wakes, err := e.loadTopicWakesLocked(ctx)
	if err != nil {
		e.topicWakeMu.Unlock()
		return TopicWake{}, err
	}
	wakes[topicID] = w
	if err := e.saveTopicWakesLocked(ctx, wakes); err != nil {
		e.topicWakeMu.Unlock()
		return TopicWake{}, err
	}
	e.topicWakeMu.Unlock()

	e.armTopicWakeTimer(w)
	if tp.Status == store.TopicIdle && (tp.StatusNote == "" || isTopicWakeStatusNote(tp.StatusNote)) {
		note := formatTopicWakeStatusNote(w.WakeAt, e.resolvedLocale(ctx))
		if updated, uErr := e.store.UpdateTopicStatus(ctx, topicID, store.TopicIdle, note, ""); uErr == nil {
			e.publishTopicUpdated(updated)
		}
	}
	applog.Info("engine", "topic_wake.armed", "topic", applog.ShortID(topicID), "agent", agentID, "wakeAt", w.WakeAt.Format(time.RFC3339))
	return w, nil
}

// CancelTopicWake disarms and removes any pending one-shot wake for topicID.
func (e *Engine) CancelTopicWake(ctx context.Context, topicID string) (bool, error) {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return false, nil
	}
	e.stopTopicWakeTimer(topicID)

	e.topicWakeMu.Lock()
	wakes, err := e.loadTopicWakesLocked(ctx)
	if err != nil {
		e.topicWakeMu.Unlock()
		return false, err
	}
	_, existed := wakes[topicID]
	if existed {
		delete(wakes, topicID)
		err = e.saveTopicWakesLocked(ctx, wakes)
	}
	e.topicWakeMu.Unlock()
	if err != nil {
		return false, err
	}

	if existed {
		if tp, tErr := e.store.GetTopic(ctx, topicID); tErr == nil && !tp.Archived && tp.Status == store.TopicIdle && isTopicWakeStatusNote(tp.StatusNote) {
			if updated, uErr := e.store.UpdateTopicStatus(ctx, topicID, store.TopicIdle, "", ""); uErr == nil {
				e.publishTopicUpdated(updated)
			}
		}
		applog.Info("engine", "topic_wake.canceled", "topic", applog.ShortID(topicID))
	}
	return existed, nil
}

// ResumeTopicWakes re-arms persisted one-shot topic wakes after startup or hot handover,
// pruning wakes for missing/archived topics or those missed by more than 2 minutes (ADR 015).
func (e *Engine) ResumeTopicWakes(ctx context.Context) int {
	if e.isStopping() {
		return 0
	}
	e.topicWakeMu.Lock()
	wakes, err := e.loadTopicWakesLocked(ctx)
	if err != nil || len(wakes) == 0 {
		e.topicWakeMu.Unlock()
		return 0
	}
	now := e.topicWakeNow().UTC()
	var toArm []TopicWake
	var clearedIdleTopics []string
	dirty := false
	for topicID, w := range wakes {
		tp, tErr := e.store.GetTopic(ctx, topicID)
		if tErr != nil || tp.Archived {
			delete(wakes, topicID)
			dirty = true
			continue
		}
		if now.Sub(w.WakeAt) > topicWakeMissedGrace {
			delete(wakes, topicID)
			dirty = true
			applog.Warn("engine", "topic_wake.skipped_missed", "topic", applog.ShortID(topicID), "wakeAt", w.WakeAt.Format(time.RFC3339))
			if tp.Status == store.TopicIdle && isTopicWakeStatusNote(tp.StatusNote) {
				clearedIdleTopics = append(clearedIdleTopics, topicID)
			}
			continue
		}
		toArm = append(toArm, w)
	}
	if dirty {
		_ = e.saveTopicWakesLocked(ctx, wakes)
	}
	e.topicWakeMu.Unlock()

	for _, topicID := range clearedIdleTopics {
		if updated, uErr := e.store.UpdateTopicStatus(ctx, topicID, store.TopicIdle, "", ""); uErr == nil {
			e.publishTopicUpdated(updated)
		}
	}
	for _, w := range toArm {
		e.armTopicWakeTimer(w)
	}
	return len(toArm)
}

func (e *Engine) topicWakeCanceled(topicID string, stopEpoch uint64) bool {
	return e.topicStopEpochValue(topicID) != stopEpoch
}

func (e *Engine) fireTopicWake(topicID, wakeID string, stopEpoch uint64) {
	if !e.startTask() {
		return
	}
	defer e.finishTask()

	ctx := context.Background()
	e.topicWakeMu.Lock()
	if e.isStopping() {
		e.topicWakeMu.Unlock()
		return
	}
	wakes, err := e.loadTopicWakesLocked(ctx)
	if err != nil {
		e.topicWakeMu.Unlock()
		return
	}
	w, ok := wakes[topicID]
	if !ok || w.ID != wakeID {
		e.topicWakeMu.Unlock()
		return
	}
	delete(wakes, topicID)
	_ = e.saveTopicWakesLocked(ctx, wakes)
	e.topicWakeMu.Unlock()

	e.topicWake.mu.Lock()
	if entry, exists := e.topicWake.timers[topicID]; exists && entry.id == wakeID {
		delete(e.topicWake.timers, topicID)
	}
	e.topicWake.mu.Unlock()

	if e.topicWakeCanceled(topicID, stopEpoch) {
		return
	}
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil || tp.Archived {
		return
	}

	// Enforce the same 2-minute missed-run policy while running (e.g. after laptop sleep)
	// as ResumeTopicWakes enforces on startup (ADR 015).
	if e.topicWakeNow().UTC().Sub(w.WakeAt) > topicWakeMissedGrace {
		applog.Warn("engine", "topic_wake.skipped_missed", "topic", applog.ShortID(topicID), "wakeAt", w.WakeAt.Format(time.RFC3339))
		if tp.Status == store.TopicIdle && isTopicWakeStatusNote(tp.StatusNote) {
			if updated, uErr := e.store.UpdateTopicStatus(ctx, topicID, store.TopicIdle, "", ""); uErr == nil {
				e.publishTopicUpdated(updated)
			}
		}
		return
	}

	loc := e.resolvedLocale(ctx)
	senderName := i18n.Pick(loc, "定时唤醒", "Scheduled Wake")
	routingNote := i18n.Pick(loc, "话题定时唤醒", "Topic wake")
	header := i18n.Pick(loc, "[定时唤醒]", "[Scheduled Wake]")
	content := header + "\n" + w.Prompt

	ag, unavailableReason := e.resolveTopicWakeTarget(ctx, tp, strings.TrimSpace(w.AgentID), loc)
	if e.topicWakeCanceled(topicID, stopEpoch) {
		return
	}
	if freshTP, fErr := e.store.GetTopic(ctx, topicID); fErr != nil || freshTP.Archived {
		return
	} else {
		tp = freshTP
	}
	if unavailableReason != "" {
		applog.Warn("engine", "topic_wake.target_unavailable", "topic", applog.ShortID(topicID), "agent", strings.TrimSpace(w.AgentID), "reason", unavailableReason)
		_, _ = e.postUnclaimedReturn(ctx, tp, senderName, content, joinNotes(routingNote, unavailableReason))
		return
	}

	applog.Info("engine", "topic_wake.fired", "topic", applog.ShortID(topicID), "agent", ag.ID)
	if ok, _ := e.tryLiveSteerSystemNotice(ctx, systemLiveSteerInput{
		topicID:     topicID,
		agent:       ag,
		senderName:  senderName,
		content:     content,
		steerText:   content,
		routingNote: routingNote,
		loc:         loc,
	}); ok {
		return
	}

	mu := e.topicDrainLock(topicID)
	mu.Lock()
	if e.topicWakeCanceled(topicID, stopEpoch) {
		mu.Unlock()
		return
	}
	if freshTP, fErr := e.store.GetTopic(ctx, topicID); fErr != nil || freshTP.Archived {
		mu.Unlock()
		return
	}
	_, _, enqErr := e.store.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID:        topicID,
		SourceType:     store.QueueSourceSystem,
		SenderName:     senderName,
		Content:        content,
		PendingTargets: []string{ag.ID},
		Mode:           string(ModeExecute),
		RoutingNote:    routingNote,
	})
	mu.Unlock()
	if enqErr != nil {
		applog.Warn("engine", "topic_wake.enqueue_failed", "topic", applog.ShortID(topicID), "err", enqErr)
		return
	}
	e.publishQueueUpdated(topicID)
	if !e.topicDrainStopped(topicID, stopEpoch) {
		e.tryDrainTopic(topicID)
	}
}

// resolveTopicWakeTarget resolves the target agent for a topic wake.
// An explicit agentID is strictly honored and never reassigned to another agent;
// default routing runs only when no agentID was specified.
func (e *Engine) resolveTopicWakeTarget(ctx context.Context, tp store.Topic, explicitAgentID string, loc i18n.Locale) (store.Agent, string) {
	if explicitAgentID != "" {
		ag, err := e.getResolvedAgent(ctx, explicitAgentID)
		if err != nil || !ag.IsCallable() || ag.QuotaExhausted {
			reason := i18n.Pick(loc, "指定成员不可用，已跳过自动唤醒", "Specified member unavailable; auto-wake skipped")
			if err == nil && ag.QuotaExhausted {
				reason = quotaSkipWakeNote([]store.Agent{ag}, loc)
			}
			return store.Agent{}, reason
		}
		return ag, ""
	}
	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return store.Agent{}, i18n.Pick(loc, "接收成员不可用，已跳过自动唤醒", "Recipient unavailable; auto-wake skipped")
	}
	history, _ := e.store.ListRoutingHistory(ctx, tp.ID)
	targets := ResolveExplicitOrFallbackRouting("", tp, agents, history, true).TargetAgentIDs
	if len(targets) == 0 {
		return store.Agent{}, i18n.Pick(loc, "当前无可用成员，已跳过自动唤醒", "No available member; auto-wake skipped")
	}
	ag, err := e.getResolvedAgent(ctx, targets[0])
	if err != nil || !ag.IsCallable() || ag.QuotaExhausted {
		reason := i18n.Pick(loc, "接收成员不可用，已跳过自动唤醒", "Recipient unavailable; auto-wake skipped")
		if err == nil && ag.QuotaExhausted {
			reason = quotaSkipWakeNote([]store.Agent{ag}, loc)
		}
		return store.Agent{}, reason
	}
	return ag, ""
}
