package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	// PlannedRestartSettingKey is the one-shot short-TTL settings key used to carry
	// active turns across a planned cold restart/update (no extra SQLite table).
	PlannedRestartSettingKey = "planned_restart_handover"

	// PlannedRestartTTL bounds how long a planned-restart handover manifest stays valid.
	PlannedRestartTTL = 5 * time.Minute

	plannedRestartManifestVersion = 1
	defaultPlannedRestartStagger  = 250 * time.Millisecond
)

// PlannedRestartTurn records one active local agent turn interrupted by a
// planned cold restart/update so the successor instance can safely resume it.
type PlannedRestartTurn struct {
	TriggerMessageID     string               `json:"triggerMessageId,omitempty"`
	Channel              store.MessageChannel `json:"channel,omitempty"`
	ParallelGroup        int                  `json:"parallelGroup,omitempty"`
	TopicID              string               `json:"topicId"`
	AgentID              string               `json:"agentId"`
	InterruptedMessageID string               `json:"interruptedMessageId,omitempty"`
	ReturnToAgentID      string               `json:"returnToAgentId,omitempty"`
	HopDepth             int                  `json:"hopDepth,omitempty"`
}

type PlannedRestartParallelGroup struct {
	TriggerID      string                         `json:"triggerId,omitempty"`
	TopicID        string                         `json:"topicId"`
	ThenNotify     string                         `json:"thenNotify"`
	HopDepth       int                            `json:"hopDepth,omitempty"`
	Targets        []string                       `json:"targets"`
	Outcomes       map[string]store.MessageStatus `json:"outcomes,omitempty"`
	SuppressReturn bool                           `json:"suppressReturn,omitempty"`
}

// PlannedRestartManifest is the one-shot handover snapshot persisted into the
// existing `settings` table right before a planned cold restart/update.
type PlannedRestartManifest struct {
	startupReceipts []string                      // created locally before dispatch, never persisted
	ParallelGroups  []PlannedRestartParallelGroup `json:"parallelGroups,omitempty"`
	Version         int                           `json:"version"`
	Reason          string                        `json:"reason,omitempty"`
	CreatedAt       time.Time                     `json:"createdAt"`
	ExpiresAt       time.Time                     `json:"expiresAt"`
	Turns           []PlannedRestartTurn          `json:"turns"`
}

// IsExpired reports whether the planned-restart manifest is past its TTL at now.
func (m PlannedRestartManifest) IsExpired(now time.Time) bool {
	if !m.ExpiresAt.IsZero() {
		return now.After(m.ExpiresAt)
	}
	if !m.CreatedAt.IsZero() {
		return now.After(m.CreatedAt.Add(PlannedRestartTTL))
	}
	return true
}

func plannedRestartCancelMessage(loc i18n.Locale) string {
	return i18n.Pick(
		loc,
		"服务即将退出，5 分钟内重开可自动续接",
		"Service stopping. Reopen within 5 minutes to resume automatically.",
	)
}

func plannedRestartRoutingNote(loc i18n.Locale) string {
	return i18n.Pick(loc, "重启自动续接", "Auto-resumed after restart")
}

func plannedRestartContinuationContent(loc i18n.Locale, agentDisplayName string) string {
	name := strings.TrimSpace(agentDisplayName)
	if name == "" {
		name = "Agent"
	}
	return i18n.Pick(
		loc,
		fmt.Sprintf(
			"服务重启完成，自动续接 @%s 被中断的回合：请先核对当前工作区文件、历史消息与已产生结果，不要重复执行已完成或带副作用的操作（如提交、删除、发版），直接从断点继续完成剩余工作；若已完成请简短汇报。",
			name,
		),
		fmt.Sprintf(
			"Service restart completed; automatically resuming @%s's interrupted turn. First check the current workspace files, conversation history, and existing outputs. Do not repeat completed or side-effectful operations (such as commits, deletions, or releases). Continue directly from where you left off, or report briefly if the work is already complete.",
			name,
		),
	)
}

// SetPlannedRestartStagger overrides the delay between dispatching multiple resumed
// turns after a planned restart (used in deterministic tests).
func (e *Engine) SetPlannedRestartStagger(d time.Duration) {
	e.mu.Lock()
	if d < 0 {
		d = 0
	}
	e.plannedRestart.stagger = d
	e.mu.Unlock()
}

// SetPlannedRestartTTL overrides how long a prepared planned-restart state and
// manifest stay valid before automatically expiring (used in deterministic tests).
// Non-positive durations restore the default PlannedRestartTTL.
func (e *Engine) SetPlannedRestartTTL(d time.Duration) {
	e.mu.Lock()
	if d <= 0 {
		d = PlannedRestartTTL
	}
	e.plannedRestart.ttl = d
	e.mu.Unlock()
}

func (e *Engine) clearPlannedRestartLocked() {
	if e.plannedRestart.active != nil {
		close(e.plannedRestart.active)
		e.plannedRestart.active = nil
	}
	e.plannedRestart.expiresAt = time.Time{}
	if e.plannedRestart.setShuttingDown {
		e.plannedRestart.setShuttingDown = false
		e.handover.shuttingDown = false
		e.handover.shutdownCh = make(chan struct{})
	}
}

func (e *Engine) isPlannedRestartActive() bool {
	e.mu.Lock()
	expired := e.expirePlannedRestartLocked(time.Now().UTC())
	active := e.plannedRestart.active != nil
	e.mu.Unlock()
	if expired {
		e.deleteExpiredPlannedRestartSetting()
	}
	return active
}

func (e *Engine) expirePlannedRestartLocked(now time.Time) bool {
	if e.plannedRestart.active == nil || e.plannedRestart.expiresAt.IsZero() || !now.After(e.plannedRestart.expiresAt) {
		return false
	}
	e.clearPlannedRestartLocked()
	return true
}

func (e *Engine) deleteExpiredPlannedRestartSetting() {
	applog.Info("engine", "planned_restart.auto_expired")
	_ = e.removePlannedRestart(context.Background(), true)
}

// PreparePlannedRestart synchronously flushes all active streams, snapshots currently
// running local turns (excluding upstream hot-handover slots), persists a
// one-shot short-TTL manifest into `settings`, and marks the engine so subsequent
// shutdown cancellation records a clear planned-restart interruption reason.
func (e *Engine) PreparePlannedRestart(ctx context.Context, reason string) (PlannedRestartManifest, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	e.FlushActiveStreams()

	e.plannedRestart.ioMu.Lock()
	defer e.plannedRestart.ioMu.Unlock()

	trimmedReason := strings.TrimSpace(reason)

	e.mu.Lock()
	var groups []PlannedRestartParallelGroup
	indices := map[*parallelGroup]int{}
	turns := make([]PlannedRestartTurn, 0, len(e.slots))
	for k, s := range e.slots {
		if s == nil || !s.busy {
			continue
		}
		turn := PlannedRestartTurn{TopicID: k.topicID, AgentID: k.agentID, Channel: s.effectiveChannel(), InterruptedMessageID: s.activeMsgID,
			TriggerMessageID: s.activeTriggerID, ReturnToAgentID: s.activeReturnTo, HopDepth: s.hopDepth}
		g := s.activeParallel
		if s.active == nil {
			if len(s.queue) == 0 {
				continue
			}
			q := s.queue[0]
			turn.TriggerMessageID, turn.ReturnToAgentID, turn.HopDepth, g = q.trigger.ID, q.returnToAgentID, q.hopDepth, q.parallel
		}
		if g != nil && !g.finalized && !g.voided && e.topicStopEpochLocked(k.topicID) == g.stopEpoch {
			if _, ok := indices[g]; !ok {
				snapshot := PlannedRestartParallelGroup{
					TopicID: g.topicID, ThenNotify: g.thenNotify, TriggerID: g.triggerID, HopDepth: g.hopDepth,
					Targets: slices.Clone(g.targets), Outcomes: maps.Clone(g.outcomes), SuppressReturn: g.suppressReturn,
				}
				complete := true
				for _, id := range g.targets {
					if _, done := g.outcomes[id]; done {
						continue
					}
					peer := e.slots[slotKey{topicID: g.topicID, agentID: id}]
					if peer == nil || peer.active == nil || peer.activeParallel != g || peer.effectiveChannel() != store.ChannelPublic {
						complete = false
						applog.Warn("engine", "planned_restart.parallel_skipped", "topic", applog.ShortID(g.topicID), "agent", id, "reason", "missing active turn")
						break
					}
					snapshot.SuppressReturn = snapshot.SuppressReturn || peer.pingReason != "" || peer.proposedApproval
				}
				indices[g] = 0
				if complete {
					groups = append(groups, snapshot)
					indices[g] = len(groups)
				}
			}
		}
		turn.ParallelGroup = indices[g]
		turns = append(turns, turn)
	}
	for _, turn := range e.plannedRestart.pending {
		turn.ParallelGroup = 0 // indices belong to the previous manifest
		turns = append(turns, turn)
	}
	turns, _ = dedupePlannedRestartTurns(turns)
	sort.Slice(turns, func(i, j int) bool {
		if turns[i].TopicID != turns[j].TopicID {
			return turns[i].TopicID < turns[j].TopicID
		}
		return turns[i].AgentID < turns[j].AgentID
	})
	now := time.Now().UTC()
	prevActive := e.plannedRestart.active
	prevExpiresAt := e.plannedRestart.expiresAt
	expiresAt := now.Add(e.plannedRestart.ttl)
	if prevActive == nil {
		e.plannedRestart.active = make(chan struct{})
	}
	e.plannedRestart.expiresAt = expiresAt
	e.mu.Unlock()

	manifest := PlannedRestartManifest{Version: plannedRestartManifestVersion, Reason: trimmedReason,
		CreatedAt: now, ExpiresAt: expiresAt, Turns: turns, ParallelGroups: groups}
	raw, err := json.Marshal(manifest)
	if err == nil {
		err = e.store.SetSetting(ctx, PlannedRestartSettingKey, string(raw))
	}
	if err != nil {
		e.mu.Lock()
		if prevActive == nil {
			e.clearPlannedRestartLocked()
		}
		e.plannedRestart.expiresAt = prevExpiresAt
		e.mu.Unlock()
		return PlannedRestartManifest{}, fmt.Errorf("persist planned restart manifest: %w", err)
	}
	e.plannedRestart.turns = slices.Clone(turns)
	applog.Info("engine", "planned_restart.prepared", "reason", trimmedReason, "turns", len(turns))
	return manifest, nil
}

// ClearPlannedRestart removes any pending planned-restart manifest and resets the
// engine's planned-restart shutdown flag (used when a scheduled relaunch fails).
func (e *Engine) ClearPlannedRestart(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	return e.removePlannedRestart(ctx, false)
}

func (e *Engine) removePlannedRestart(ctx context.Context, expired bool) error {
	e.plannedRestart.ioMu.Lock()
	e.mu.Lock()
	if expired && e.plannedRestart.active != nil { // A newer snapshot won the race.
		e.mu.Unlock()
		e.plannedRestart.ioMu.Unlock()
		return nil
	}
	e.clearPlannedRestartLocked()
	stopping := e.isShuttingDownLocked()
	e.mu.Unlock()
	turns := e.plannedRestart.turns
	e.plannedRestart.turns = nil
	var err error
	if e.store != nil {
		err = e.store.DeleteSetting(ctx, PlannedRestartSettingKey)
	}
	e.plannedRestart.ioMu.Unlock()

	if !stopping {
		for i, t := range turns {
			if i == 0 || turns[i-1].TopicID != t.TopicID {
				e.settleWorkingTopicIfIdle(t.TopicID)
			}
		}
	}
	return err
}

// ConsumePlannedRestartManifest atomically reads and deletes the one-shot planned
// restart manifest from `settings`. Expired manifests are discarded and return ok=false.
func ConsumePlannedRestartManifest(ctx context.Context, st *store.Store) (PlannedRestartManifest, bool, error) {
	if st == nil {
		return PlannedRestartManifest{}, false, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	raw, found, err := st.ConsumeSetting(ctx, PlannedRestartSettingKey)
	if err != nil || !found {
		return PlannedRestartManifest{}, false, err
	}
	if strings.TrimSpace(raw) == "" {
		return PlannedRestartManifest{}, false, nil
	}
	var manifest PlannedRestartManifest
	if err := json.Unmarshal([]byte(raw), &manifest); err != nil {
		return PlannedRestartManifest{}, false, fmt.Errorf("decode planned restart manifest: %w", err)
	}
	if manifest.IsExpired(time.Now().UTC()) {
		applog.Info("engine", "planned_restart.expired", "reason", manifest.Reason, "turns", len(manifest.Turns))
		return PlannedRestartManifest{}, false, nil
	}
	return manifest, true, nil
}

// RecoverPlannedRestartTurns asynchronously resumes eligible interrupted turns
// from a consumed planned-restart manifest with slight staggering so server startup is
// never blocked. Single turn failures are logged and never abort other turns.
func (e *Engine) RecoverPlannedRestartTurns(ctx context.Context, manifest PlannedRestartManifest, skipTopicIDs []string) {
	e.recoverPlannedRestartTurns(ctx, manifest, skipTopicIDs, nil)
}

func (e *Engine) recoverPlannedRestartTurns(ctx context.Context, manifest PlannedRestartManifest, skipTopicIDs []string, deferredEndless map[string]bool) {
	if len(manifest.Turns) == 0 {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}

	skipTopics := make(map[string]bool, len(skipTopicIDs))
	for _, id := range skipTopicIDs {
		if id = strings.TrimSpace(id); id != "" {
			skipTopics[id] = true
		}
	}

	deduped, manifestInterruptedMsgIDs := dedupePlannedRestartTurns(manifest.Turns)
	for _, id := range manifest.startupReceipts {
		manifestInterruptedMsgIDs[id] = true
	}
	if len(deduped) == 0 {
		return
	}
	e.RegisterRestartTurns(deduped)

	e.mu.Lock()
	if e.isShuttingDownLocked() {
		e.mu.Unlock()
		return
	}
	groups := e.initPlannedRestartGroupsLocked(manifest)
	stagger := e.plannedRestart.stagger
	shutdownCh := e.handover.shutdownCh
	e.trackTaskLocked()
	e.mu.Unlock()

	go func() {
		defer e.finishTask()
		defer func() { e.mu.Lock(); e.plannedRestart.pending = nil; e.mu.Unlock() }()
		e.runPlannedRestartRecovery(ctx, manifest, deduped, groups, skipTopics, manifestInterruptedMsgIDs, deferredEndless, stagger, shutdownCh)
	}()
}

func dedupePlannedRestartTurns(turns []PlannedRestartTurn) ([]PlannedRestartTurn, map[string]bool) {
	seen := make(map[slotKey]bool, len(turns))
	deduped := make([]PlannedRestartTurn, 0, len(turns))
	manifestInterruptedMsgIDs := make(map[string]bool, len(turns))
	for _, turn := range turns {
		turn.TopicID = strings.TrimSpace(turn.TopicID)
		turn.AgentID = strings.TrimSpace(turn.AgentID)
		turn.InterruptedMessageID = strings.TrimSpace(turn.InterruptedMessageID)
		turn.ReturnToAgentID = strings.TrimSpace(turn.ReturnToAgentID)
		if turn.InterruptedMessageID != "" {
			manifestInterruptedMsgIDs[turn.InterruptedMessageID] = true
		}
		if turn.TopicID == "" || turn.AgentID == "" {
			continue
		}
		key := slotKey{topicID: turn.TopicID, agentID: turn.AgentID}
		if seen[key] {
			continue
		}
		seen[key] = true
		deduped = append(deduped, turn)
	}
	return deduped, manifestInterruptedMsgIDs
}

func (e *Engine) initPlannedRestartGroupsLocked(manifest PlannedRestartManifest) map[int]*parallelGroup {
	groups := map[int]*parallelGroup{}
	for i, p := range manifest.ParallelGroups {
		outcomes := map[string]store.MessageStatus{}
		maps.Copy(outcomes, p.Outcomes)
		groups[i+1] = &parallelGroup{
			topicID: p.TopicID, targets: p.Targets, thenNotify: p.ThenNotify,
			triggerID: p.TriggerID, hopDepth: p.HopDepth, outcomes: outcomes, suppressReturn: p.SuppressReturn,
			stopEpoch: e.topicStopEpochLocked(p.TopicID),
		}
	}
	return groups
}

func (e *Engine) precheckPlannedRestartGroups(
	ctx context.Context,
	manifest PlannedRestartManifest,
	deduped []PlannedRestartTurn,
	groups map[int]*parallelGroup,
	skipTopics, manifestInterruptedMsgIDs, deferredEndless map[string]bool,
) (map[slotKey]*store.Message, map[*parallelGroup]int) {
	// Check the whole batch before any backfill can trigger a summary.
	completed := map[slotKey]*store.Message{}
	pending := map[slotKey]*parallelGroup{}
	for _, turn := range deduped {
		g := groups[turn.ParallelGroup]
		if g == nil {
			continue
		}
		pending[slotKey{topicID: turn.TopicID, agentID: turn.AgentID}] = g
		msg, ok := e.restartMessage(ctx, manifest, turn, g, manifestInterruptedMsgIDs, nil)
		tp, err := e.store.GetTopic(ctx, turn.TopicID)
		if !ok || err != nil || tp.Archived || skipTopics[turn.TopicID] || turn.TopicID != g.topicID || !slices.Contains(g.targets, turn.AgentID) {
			e.voidRestartGroup(g, turn.AgentID, "superseded or unavailable")
			continue
		}
		if msg != nil && (msg.Status == store.StatusComplete || msg.Status == store.StatusError) {
			completed[slotKey{topicID: turn.TopicID, agentID: turn.AgentID}] = msg
		}
	}
	for _, g := range groups {
		for _, id := range g.targets {
			_, done := g.outcomes[id]
			if done == (pending[slotKey{topicID: g.topicID, agentID: id}] == g) {
				e.voidRestartGroup(g, id, "unmatched turn")
			}
		}
	}
	for _, turn := range deduped {
		if msg := completed[slotKey{topicID: turn.TopicID, agentID: turn.AgentID}]; msg != nil {
			e.mu.Lock()
			g := groups[turn.ParallelGroup]
			e.finishLocked(queuedTask{agentID: turn.AgentID, parallel: g}, msg.Status, msg.PingReason != "" || msg.Action != nil)
			if g.finalized {
				delete(deferredEndless, g.topicID)
			}
			e.mu.Unlock()
		}
	}
	// Keep the topic busy across gaps between staggered siblings.
	last := map[*parallelGroup]int{}
	for i, turn := range deduped {
		if g := groups[turn.ParallelGroup]; g != nil && !g.voided && !g.finalized && completed[slotKey{topicID: turn.TopicID, agentID: turn.AgentID}] == nil {
			last[g] = i
		}
	}
	return completed, last
}

func (e *Engine) runPlannedRestartRecovery(
	ctx context.Context,
	manifest PlannedRestartManifest,
	deduped []PlannedRestartTurn,
	groups map[int]*parallelGroup,
	skipTopics, manifestInterruptedMsgIDs, deferredEndless map[string]bool,
	stagger time.Duration,
	shutdownCh chan struct{},
) {
	batchCreatedMsgIDs := make(map[string]bool, len(deduped))
	completed, last := e.precheckPlannedRestartGroups(ctx, manifest, deduped, groups, skipTopics, manifestInterruptedMsgIDs, deferredEndless)

	e.mu.Lock()
	for g := range last {
		e.slotCoord.pendingParallelFinals[g.topicID]++
	}
	e.mu.Unlock()
	defer func() {
		for g := range last {
			e.voidRestartGroup(g, "", "recovery interrupted")
			e.releaseParallelTopic(g.topicID)
		}
	}()

	skipped := map[string]bool{}
	dispatched := 0
	for idx, turn := range deduped {
		g := groups[turn.ParallelGroup]
		if completed[slotKey{topicID: turn.TopicID, agentID: turn.AgentID}] != nil {
			continue
		}
		if dispatched > 0 && stagger > 0 {
			timer := time.NewTimer(stagger)
			select {
			case <-timer.C:
			case <-shutdownCh:
				timer.Stop()
				return
			case <-ctx.Done():
				timer.Stop()
				return
			}
		}
		if !e.lockRestartDispatch(ctx, shutdownCh) {
			return
		}
		ok := e.recoverOnePlannedRestartTurn(ctx, manifest, turn, skipTopics, manifestInterruptedMsgIDs, batchCreatedMsgIDs, g)
		e.mu.Lock()
		delete(e.plannedRestart.pending, slotKey{turn.TopicID, turn.AgentID})
		e.mu.Unlock()
		e.plannedRestart.ioMu.Unlock()
		if ok {
			dispatched++
			if turn.Channel != store.ChannelDM {
				delete(deferredEndless, turn.TopicID)
			}
		} else {
			skipped[turn.TopicID] = true
			_ = e.store.DeleteDeferredApprovalsByMessages(ctx, turn.TopicID, []string{turn.InterruptedMessageID})
			if g != nil {
				e.voidRestartGroup(g, turn.AgentID, "resume skipped or failed")
			}
		}
		if end, held := last[g]; held && idx == end {
			delete(last, g)
			e.releaseParallelTopic(g.topicID)
		}
	}

	for id := range skipped {
		e.settleWorkingTopicIfIdle(id)
	}

	// No worker or summary took over. Restore normal startup for an eligible
	// endless topic, unless the user stopped it during staggered recovery.
	for _, g := range groups {
		if !deferredEndless[g.topicID] {
			continue
		}
		delete(deferredEndless, g.topicID)
		e.mu.Lock()
		stopped := e.isStoppingLocked() || e.topicStopEpochLocked(g.topicID) != g.stopEpoch
		e.mu.Unlock()
		if !stopped && ctx.Err() == nil {
			_, _ = e.StartEndlessTopic(ctx, g.topicID)
		}
	}
}

func (e *Engine) RegisterRestartTurns(turns []PlannedRestartTurn) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.plannedRestart.pending != nil {
		return
	}
	e.plannedRestart.pending = make(map[slotKey]PlannedRestartTurn, len(turns))
	for _, turn := range turns {
		e.plannedRestart.pending[slotKey{turn.TopicID, turn.AgentID}] = turn
	}
}

func (e *Engine) hasPendingRestartLocked(key slotKey) bool {
	_, ok := e.plannedRestart.pending[key]
	return ok
}

func (e *Engine) deletePendingRestartLocked(key slotKey) {
	delete(e.plannedRestart.pending, key)
}

func (e *Engine) forEachPendingRestartLocked(fn func(slotKey, PlannedRestartTurn)) {
	for k, t := range e.plannedRestart.pending {
		fn(k, t)
	}
}

func (e *Engine) hasPendingQueueTarget(ctx context.Context, topicID, agentID string) (bool, error) {
	qs, err := e.store.GetTopicQueueState(ctx, topicID)
	if err != nil {
		return false, err
	}
	for _, item := range qs.Items {
		if slices.Contains(item.PendingTargets, agentID) {
			return true, nil
		}
	}
	return false, nil
}

func isSupersedingAfterRestart(m store.Message, turn PlannedRestartTurn) bool {
	if turn.Channel == store.ChannelDM {
		return m.Channel == store.ChannelDM && dmVisibleToAgent(m, turn.AgentID)
	}
	if m.Channel != store.ChannelPublic {
		return false
	}
	switch m.SenderType {
	case store.SenderAgent:
		return m.AgentID == turn.AgentID
	case store.SenderUser, store.SenderEvent, store.SenderSchedule, store.SenderSystem:
		return true
	}
	return false
}

func (e *Engine) restartMessage(ctx context.Context, manifest PlannedRestartManifest, turn PlannedRestartTurn, g *parallelGroup, manifestInterruptedMsgIDs, batchCreatedMsgIDs map[string]bool) (*store.Message, bool) {
	msgs, err := e.store.ListMessages(ctx, turn.TopicID, 0)
	if err != nil {
		applog.Warn("engine", "planned_restart.list_messages_failed", "topic", applog.ShortID(turn.TopicID), "agent", turn.AgentID, "err", err)
		return nil, false
	}

	approvalCards := map[string]bool{}
	var interruptedMsg *store.Message
	if i := slices.IndexFunc(msgs, func(m store.Message) bool { return m.ID == turn.InterruptedMessageID }); i >= 0 {
		interruptedMsg = &msgs[i]
	}
	for _, m := range msgs {
		if interruptedMsg != nil && m.Seq <= interruptedMsg.Seq {
			continue
		}
		if manifest.CreatedAt.IsZero() && interruptedMsg == nil {
			continue
		}
		if turn.InterruptedMessageID == "" && turn.TriggerMessageID != "" && m.Channel == normalizeChannel(turn.Channel) {
			if m.ID == turn.TriggerMessageID {
				continue
			}
			if m.SenderType == store.SenderAgent && m.AgentID == turn.AgentID && m.TriggerMessageID == turn.TriggerMessageID {
				if m.Status != store.StatusInterrupted {
					return nil, false
				}
				interruptedMsg = &m
				continue
			}
		}
		if manifestInterruptedMsgIDs[m.ID] || batchCreatedMsgIDs[m.ID] {
			continue
		}
		// Completed siblings are absent from Turns. Only proposal cards carry ApprovalID.
		if g != nil && m.SenderType == store.SenderSystem && m.ApprovalID != "" && slices.Contains(g.targets, m.AgentID) {
			e.mu.Lock()
			approvalCards[m.ID] = true
			g.suppressReturn = true
			e.mu.Unlock()
			continue
		}
		// A decision on a sibling's proposal still supersedes the parallel group.
		if m.SenderType == store.SenderSystem && approvalCards[m.TriggerMessageID] {
			return nil, false
		}
		if !manifest.CreatedAt.IsZero() && !m.CreatedAt.After(manifest.CreatedAt) {
			continue
		}
		if isSupersedingAfterRestart(m, turn) {
			return nil, false
		}
	}

	return interruptedMsg, turn.ParallelGroup == 0 || turn.InterruptedMessageID == "" || interruptedMsg != nil
}

func (e *Engine) voidRestartGroup(g *parallelGroup, id, reason string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if !g.voided && !g.finalized {
		g.voided = true
		applog.Warn("engine", "planned_restart.parallel_skipped", "topic", applog.ShortID(g.topicID), "agent", id, "reason", reason)
	}
}

func (e *Engine) recoverOnePlannedRestartTurn(
	ctx context.Context,
	manifest PlannedRestartManifest,
	turn PlannedRestartTurn,
	skipTopics map[string]bool,
	manifestInterruptedMsgIDs map[string]bool,
	batchCreatedMsgIDs map[string]bool, g *parallelGroup,
) bool {
	e.mu.Lock()
	_, pending := e.plannedRestart.pending[slotKey{turn.TopicID, turn.AgentID}]
	stopping := !pending || e.isShuttingDownLocked() || (g != nil && g.stopEpoch != e.topicStopEpochLocked(turn.TopicID))
	e.mu.Unlock()
	if stopping || ctx.Err() != nil {
		return false
	}

	if skipTopics[turn.TopicID] && turn.Channel != store.ChannelDM {
		return false
	}

	tp, err := e.store.GetTopic(ctx, turn.TopicID)
	if err != nil || tp.Archived || (turn.Channel != store.ChannelDM && e.hasPendingFreshLoopApproval(ctx, turn.TopicID, tp.FreshLoopMode)) {
		return false
	}

	ag, err := e.getResolvedAgent(ctx, turn.AgentID)
	if err != nil || !ag.IsCallable() {
		return false
	}

	if e.hasSlotBusyOrQueued(turn.TopicID, turn.AgentID) {
		return false
	}
	// Fail closed on queue-state read errors: without the queue state we cannot prove
	// this restart candidate has no pending duplicate, so skip instead of double-running.
	if pending, qErr := e.hasPendingQueueTarget(ctx, turn.TopicID, turn.AgentID); qErr != nil {
		applog.Warn("engine", "planned_restart.queue_state_failed", "topic", applog.ShortID(turn.TopicID), "agent", turn.AgentID, "err", qErr)
		return false
	} else if pending {
		return false
	}

	loc := e.resolvedLocale(ctx)

	interruptedMsg, ok := e.restartMessage(ctx, manifest, turn, g, manifestInterruptedMsgIDs, batchCreatedMsgIDs)
	if !ok {
		return false
	}
	if turn.Channel == store.ChannelDM {
		return e.resumePlannedDM(ctx, turn, interruptedMsg, ag.DisplayName, batchCreatedMsgIDs)
	}
	if interruptedMsg != nil {
		turn.InterruptedMessageID = interruptedMsg.ID
		if interruptedMsg.Channel != store.ChannelPublic || interruptedMsg.Status != store.StatusInterrupted {
			return false
		}
		if strings.TrimSpace(interruptedMsg.ErrorText) == "" {
			stamped := *interruptedMsg
			stamped.ErrorText = plannedRestartCancelMessage(loc)
			_ = e.store.UpdateMessage(ctx, stamped)
		}
	}

	routingNote := plannedRestartRoutingNote(loc)
	sysMsg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:          turn.TopicID,
		Channel:          store.ChannelPublic,
		SenderType:       store.SenderSystem,
		SenderName:       i18n.Pick(loc, "系统", "System"),
		Content:          plannedRestartContinuationContent(loc, ag.DisplayName),
		TriggerMessageID: turn.InterruptedMessageID,
		RoutingNote:      routingNote,
		Status:           store.StatusComplete,
		HopDepth:         turn.HopDepth,
	})
	if err != nil {
		applog.Warn("engine", "planned_restart.create_msg_failed", "topic", applog.ShortID(turn.TopicID), "agent", turn.AgentID, "err", err)
		return false
	}
	batchCreatedMsgIDs[sysMsg.ID] = true
	e.broker.Publish(turn.TopicID, SSEEvent{Type: "message_created", Data: sysMsg})

	e.updateTopicStatus(turn.TopicID, store.TopicWorking, i18n.Pick(loc,
		fmt.Sprintf("%s 重启后自动续接中", ag.DisplayName), fmt.Sprintf("%s auto-resuming after restart", ag.DisplayName)))
	if err := e.enqueue(queuedTask{
		topicID:            turn.TopicID,
		agentID:            turn.AgentID,
		trigger:            sysMsg,
		returnToAgentID:    turn.ReturnToAgentID,
		parallel:           g,
		routingNote:        routingNote,
		hopDepth:           turn.HopDepth,
		restartTurn:        true,
		resumedSourceMsgID: turn.InterruptedMessageID,
	}); err != nil {
		applog.Warn("engine", "planned_restart.enqueue_failed", "topic", applog.ShortID(turn.TopicID), "agent", turn.AgentID, "err", err)
		return false
	}
	applog.Info("engine", "planned_restart.resumed", "topic", applog.ShortID(turn.TopicID), "agent", turn.AgentID, "returnTo", turn.ReturnToAgentID)
	return true
}
