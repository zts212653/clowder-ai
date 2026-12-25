package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type DeliveryMode string

const (
	DeliveryAuto      DeliveryMode = "auto"
	DeliveryQueue     DeliveryMode = "queue"
	DeliverySteer     DeliveryMode = "steer"
	DeliveryInterrupt DeliveryMode = "interrupt"
)

type QueueEntryView struct {
	store.QueueEntry
	CanRecall bool `json:"canRecall"`
}

type TopicQueueSnapshot struct {
	TopicID         string           `json:"topicId"`
	Revision        int64            `json:"revision"`
	Paused          bool             `json:"paused"`
	PauseReason     string           `json:"pauseReason,omitempty"`
	Items           []QueueEntryView `json:"items"`
	ActiveAgentIDs  []string         `json:"activeAgentIds"`
	SteerableAgents map[string]bool  `json:"steerableAgents,omitempty"`
}

type DispatchTargetMode string

const (
	DispatchModeNow       DispatchTargetMode = "now"
	DispatchModeSteer     DispatchTargetMode = "steer"
	DispatchModeInterrupt DispatchTargetMode = "interrupt"
	DispatchModeKeep      DispatchTargetMode = "keep"
)

type DispatchTargetAction struct {
	AgentID string             `json:"agentId"`
	Mode    DispatchTargetMode `json:"mode"`
}

// ValidateDeliveryMode validates a user message delivery mode under the Fail-Closed
// contract: empty defaults to auto, known modes pass, non-empty unknown modes error.
func ValidateDeliveryMode(m DeliveryMode) (DeliveryMode, error) {
	switch DeliveryMode(strings.ToLower(strings.TrimSpace(string(m)))) {
	case "", DeliveryAuto:
		return DeliveryAuto, nil
	case DeliveryQueue:
		return DeliveryQueue, nil
	case DeliverySteer:
		return DeliverySteer, nil
	case DeliveryInterrupt:
		return DeliveryInterrupt, nil
	default:
		return "", fmt.Errorf("invalid delivery mode %q (expected auto, queue, steer, or interrupt)", string(m))
	}
}

type DispatchQueueInput struct {
	Targets []DispatchTargetAction `json:"targets"`
}

type DispatchQueueResult struct {
	Queue          TopicQueueSnapshot `json:"queue"`
	Message        *store.Message     `json:"message,omitempty"`
	SteeredIDs     []string           `json:"steeredAgentIds,omitempty"`
	InterruptedIDs []string           `json:"interruptedAgentIds,omitempty"`
	StartedIDs     []string           `json:"startedAgentIds,omitempty"`
	SkippedIDs     []string           `json:"skippedAgentIds,omitempty"`
}

type RecalledDraft struct {
	Content     string             `json:"content"`
	Attachments []store.Attachment `json:"attachments,omitempty"`
}

type DeleteQueueResult struct {
	Queue    TopicQueueSnapshot `json:"queue"`
	Recalled *RecalledDraft     `json:"recalled,omitempty"`
}

func (e *Engine) topicDrainLock(topicID string) *sync.Mutex {
	e.topicDrain.mu.Lock()
	defer e.topicDrain.mu.Unlock()
	if e.topicDrain.locks == nil {
		e.topicDrain.locks = map[string]*sync.Mutex{}
	}
	m := e.topicDrain.locks[topicID]
	if m == nil {
		m = &sync.Mutex{}
		e.topicDrain.locks[topicID] = m
	}
	return m
}

func (e *Engine) buildQueueSnapshot(ctx context.Context, topicID string) (TopicQueueSnapshot, error) {
	qs, err := e.store.GetTopicQueueState(ctx, topicID)
	if err != nil {
		return TopicQueueSnapshot{}, err
	}
	items := make([]QueueEntryView, 0, len(qs.Items))
	for _, it := range qs.Items {
		items = append(items, QueueEntryView{
			QueueEntry: it,
			CanRecall:  it.CanRecall(),
		})
	}
	agents, _ := e.listResolvedAgents(ctx)
	steerable := make(map[string]bool, len(agents))
	for _, a := range agents {
		steerable[a.ID] = runtime.AdapterSupportsSteer(a.Adapter)
	}
	active := e.ActiveAgents(topicID)
	if active == nil {
		active = []string{}
	}
	return TopicQueueSnapshot{
		TopicID:         qs.TopicID,
		Revision:        qs.Revision,
		Paused:          qs.Paused,
		PauseReason:     qs.PauseReason,
		Items:           items,
		ActiveAgentIDs:  active,
		SteerableAgents: steerable,
	}, nil
}

func (e *Engine) publishQueueUpdated(topicID string) {
	snap, err := e.buildQueueSnapshot(context.Background(), topicID)
	if err != nil {
		return
	}
	e.broker.Publish(topicID, SSEEvent{Type: "queue_updated", Data: snap})
}

func (e *Engine) GetTopicQueue(ctx context.Context, topicID string) (TopicQueueSnapshot, error) {
	return e.buildQueueSnapshot(ctx, topicID)
}

func (e *Engine) ReorderTopicQueue(ctx context.Context, topicID string, expectedRevision int64, orderedIDs []string) (TopicQueueSnapshot, error) {
	mu := e.topicDrainLock(topicID)
	mu.Lock()
	if _, err := e.store.ReorderTopicQueue(ctx, topicID, expectedRevision, orderedIDs); err != nil {
		mu.Unlock()
		return TopicQueueSnapshot{}, err
	}
	mu.Unlock()
	e.publishQueueUpdated(topicID)
	e.scheduleDrainTopic(topicID)
	return e.buildQueueSnapshot(ctx, topicID)
}

func (e *Engine) DeleteTopicQueueEntry(ctx context.Context, topicID, entryID string, recall bool) (DeleteQueueResult, error) {
	mu := e.topicDrainLock(topicID)
	mu.Lock()
	entry, _, err := e.store.DeleteQueueEntry(ctx, topicID, entryID)
	mu.Unlock()
	if err != nil {
		return DeleteQueueResult{}, err
	}
	var recalled *RecalledDraft
	if recall && entry.CanRecall() {
		recalled = &RecalledDraft{
			Content:     entry.Content,
			Attachments: entry.Attachments,
		}
	}
	e.publishQueueUpdated(topicID)
	e.scheduleDrainTopic(topicID)
	snap, err := e.buildQueueSnapshot(ctx, topicID)
	if err != nil {
		return DeleteQueueResult{}, err
	}
	return DeleteQueueResult{
		Queue:    snap,
		Recalled: recalled,
	}, nil
}

func (e *Engine) ClearTopicQueue(ctx context.Context, topicID string) (TopicQueueSnapshot, error) {
	mu := e.topicDrainLock(topicID)
	mu.Lock()
	_, _, err := e.store.ClearTopicQueue(ctx, topicID)
	mu.Unlock()
	if err != nil {
		return TopicQueueSnapshot{}, err
	}
	// If queue was paused and is now empty, clear pause state so future entries behave cleanly.
	_, _ = e.store.SetTopicQueuePaused(ctx, topicID, false, "")
	e.publishQueueUpdated(topicID)
	return e.buildQueueSnapshot(ctx, topicID)
}

func (e *Engine) SetTopicQueuePaused(ctx context.Context, topicID string, paused bool, reason string) (TopicQueueSnapshot, error) {
	mu := e.topicDrainLock(topicID)
	mu.Lock()
	if _, err := e.store.SetTopicQueuePaused(ctx, topicID, paused, reason); err != nil {
		mu.Unlock()
		return TopicQueueSnapshot{}, err
	}
	mu.Unlock()
	e.publishQueueUpdated(topicID)
	if !paused {
		e.scheduleDrainTopic(topicID)
	}
	return e.buildQueueSnapshot(ctx, topicID)
}

// PausePendingQueuesOnStartup marks every topic with leftover pending queue items as paused
// after a non-handover restart so queued tasks wait for explicit human confirmation.
func (e *Engine) PausePendingQueuesOnStartup(ctx context.Context) []string {
	ids, err := e.store.PausePendingQueuesOnCrash(ctx, "上次服务重启，已自动暂停未执行排队，点击继续恢复")
	if err != nil || len(ids) == 0 {
		return nil
	}
	for _, id := range ids {
		e.publishQueueUpdated(id)
	}
	return ids
}

// ResumePersistedQueues triggers draining for all unpaused topics with pending queue entries
// (called after a clean hot handover).
func (e *Engine) ResumePersistedQueues(ctx context.Context) {
	ids, err := e.store.ListTopicsWithActivePendingQueue(ctx)
	if err != nil {
		return
	}
	for _, id := range ids {
		e.scheduleDrainTopic(id)
	}
}

// scheduleDrainTopic asynchronously drains topicID while tracking the goroutine
// in e.wg so Engine.Wait / shutdown completes before the store closes.
func (e *Engine) scheduleDrainTopic(topicID string) {
	if topicID == "" {
		return
	}
	e.mu.Lock()
	expired := e.expirePlannedRestartLocked(time.Now().UTC())
	if e.handover.shuttingDown || e.handover.draining {
		e.mu.Unlock()
		if expired {
			e.deleteExpiredPlannedRestartSetting()
		}
		return
	}
	e.wg.Add(1)
	e.mu.Unlock()
	if expired {
		e.deleteExpiredPlannedRestartSetting()
	}
	go func() {
		defer e.wg.Done()
		e.tryDrainTopic(topicID)
	}()
}

// enqueuePersistentEntry persists a queue entry to SQLite, broadcasts queue_updated,
// and triggers topic draining if not paused.
func (e *Engine) enqueuePersistentEntry(ctx context.Context, entry store.QueueEntry) (store.QueueEntry, error) {
	created, _, err := e.store.EnqueueTopicEntry(ctx, entry)
	if err != nil {
		return store.QueueEntry{}, err
	}
	e.publishQueueUpdated(entry.TopicID)
	e.scheduleDrainTopic(entry.TopicID)
	return created, nil
}

// materializeQueueMessage turns a deferred user queue entry into a real public message
// in the messages table the first time any of its targets actually begins execution.
func (e *Engine) materializeQueueMessage(ctx context.Context, entry store.QueueEntry) (store.Message, error) {
	if entry.SourceMessageID != "" {
		msg, err := e.store.GetMessage(ctx, entry.SourceMessageID)
		if err == nil {
			return msg, nil
		}
	}
	senderType := store.SenderUser
	switch entry.SourceType {
	case store.QueueSourceEvent:
		senderType = store.SenderEvent
	case store.QueueSourceSchedule:
		senderType = store.SenderSchedule
	case store.QueueSourceSystem:
		senderType = store.SenderSystem
	}
	msg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:     entry.TopicID,
		SenderType:  senderType,
		SenderName:  strings.TrimSpace(entry.SenderName),
		Content:     entry.Content,
		Attachments: entry.Attachments,
		RoutingNote: entry.RoutingNote,
		Status:      store.StatusComplete,
		HopDepth:    entry.HopDepth,
	})
	if err != nil {
		return store.Message{}, err
	}

	if senderType == store.SenderUser {
		tp, tErr := e.store.GetTopic(ctx, entry.TopicID)
		if tErr == nil {
			tp.NeedsReplyNote = ""
			if tp.Archived {
				tp.Archived = false
				tp.ArchivedAt = nil
			}
			if msg.Seq > tp.LastReadSeq {
				tp.LastReadSeq = msg.Seq
			}
			if tp.Status == store.TopicNeedsReply || tp.Status == store.TopicError {
				tp.Status = store.TopicIdle
				tp.StatusNote = ""
			}
			if tp.TitleSource != store.TitleSourceManual && isPlaceholderTitle(tp.Title) {
				tp.Title = deriveTitleForLocale(entry.Content, entry.Attachments, e.resolvedLocale(ctx))
				tp.TitleSource = store.TitleSourceAuto
			}
			if updated, uErr := e.store.UpdateTopic(ctx, tp); uErr == nil {
				e.publishTopicUpdated(updated)
			}
			if entry.CanRecall() {
				// First-time materialization of a deferred local user message: notify once
				// here (re-scheduling an already materialized entry returns above and skips).
				e.recordPublicUserMessage(tp, msg)
			}
		}
		e.CancelEndlessTimer(entry.TopicID)
	}
	e.broker.Publish(entry.TopicID, SSEEvent{Type: "message_created", Data: msg})
	return msg, nil
}

func (e *Engine) isStopping() bool {
	e.mu.Lock()
	expired := e.expirePlannedRestartLocked(time.Now().UTC())
	stopping := e.handover.shuttingDown || e.handover.draining
	e.mu.Unlock()
	if expired {
		e.deleteExpiredPlannedRestartSetting()
	}
	return stopping
}

func (e *Engine) topicDrainStopped(topicID string, stopEpoch uint64) bool {
	e.mu.Lock()
	stopped := e.handover.shuttingDown || e.handover.draining || e.slotCoord.topicStopEpoch[topicID] != stopEpoch
	e.mu.Unlock()
	return stopped
}

// tryDrainTopic scans persisted queue_entries for topicID in canonical order and launches
// any target agent that is currently idle and not blocked by an earlier entry for the same agent.
func (e *Engine) tryDrainTopic(topicID string) {
	if topicID == "" || e.isStopping() {
		return
	}

	mu := e.topicDrainLock(topicID)
	mu.Lock()
	defer mu.Unlock()

	e.mu.Lock()
	stopping := e.handover.shuttingDown || e.handover.draining
	stopEpoch := e.slotCoord.topicStopEpoch[topicID]
	e.mu.Unlock()
	if stopping {
		return
	}

	ctx := context.Background()
	qs, err := e.store.GetTopicQueueState(ctx, topicID)
	if err != nil {
		if !errors.Is(err, store.ErrNotFound) {
			applog.Warn("engine", "queue.drain_state_failed", "topic", applog.ShortID(topicID), "err", err)
		}
		return
	}
	if qs.Paused || len(qs.Items) == 0 {
		return
	}

	blocked := make(map[string]bool)
	for _, id := range e.ActiveAgents(topicID) {
		blocked[id] = true
	}

	plans := planSpawnReturnBatches(qs.Items)
	loc := e.resolvedLocale(ctx)
	changed := false
	skip := make(map[string]bool)
	for _, item := range qs.Items {
		if skip[item.ID] {
			continue
		}
		if len(item.PendingTargets) == 0 {
			_, _, _ = e.store.DeleteQueueEntry(ctx, topicID, item.ID)
			changed = true
			continue
		}
		var ready []string
		var stillWaiting []string
		for _, agentID := range item.PendingTargets {
			if blocked[agentID] {
				stillWaiting = append(stillWaiting, agentID)
			} else {
				ready = append(ready, agentID)
			}
		}
		// Earlier entries always block later entries targeting the same agent.
		for _, agentID := range stillWaiting {
			blocked[agentID] = true
		}
		if len(ready) == 0 {
			continue
		}

		// For sequential execute mode with multiple targets, drain strictly one target at a time
		// in order, keeping remaining targets queued until the earlier one completes.
		if RoutingMode(item.Mode) == ModeExecute && len(item.PendingTargets) > 1 {
			if blocked[item.PendingTargets[0]] {
				for _, id := range item.PendingTargets {
					blocked[id] = true
				}
				continue
			}
			ready = []string{item.PendingTargets[0]}
			for _, id := range item.PendingTargets[1:] {
				blocked[id] = true
			}
		}

		if isBatchableSpawnReturn(item) && len(ready) == 1 && ready[0] == item.PendingTargets[0] {
			if batch, ok := plans[item.ID]; ok {
				itemChanged, keepGoing, launched := e.launchQueueBatch(ctx, topicID, stopEpoch, batch, item.PendingTargets[0], loc, blocked)
				if itemChanged {
					changed = true
				}
				if launched {
					for _, member := range batch {
						skip[member.ID] = true
					}
				}
				if !keepGoing {
					break
				}
				continue
			}
		}

		itemChanged, keepGoing := e.launchQueueTargets(ctx, topicID, stopEpoch, item, ready, blocked)
		if itemChanged {
			changed = true
		}
		if !keepGoing {
			break
		}
	}

	if changed {
		e.publishQueueUpdated(topicID)
	}
}

const (
	maxSpawnReturnBatchBytes  = 16 * 1024
	maxSpawnReturnBatchRunes  = 12000
	spawnReturnBatchSeparator = "\n\n---\n\n"
)

// isBatchableSpawnReturn reports whether an entry is an unmaterialized, single-target
// execute-mode subtopic system return that can join a consecutive same-target batch.
func isBatchableSpawnReturn(item store.QueueEntry) bool {
	return len(item.PendingTargets) == 1 &&
		item.SourceType == store.QueueSourceSystem &&
		item.SourceMessageID == "" &&
		RoutingMode(item.Mode) == ModeExecute
}

type spawnReturnBatchBuilder struct {
	entries []store.QueueEntry
	bytes   int
	runes   int
}

// planSpawnReturnBatches groups consecutive same-target system returns in one
// O(N) pass. Entries for other agents are ignored (preserving their concurrency);
// any non-batchable entry truncates the open group for every agent it targets.
// Groups are split when the accumulated content would exceed the size budget.
func planSpawnReturnBatches(items []store.QueueEntry) map[string][]store.QueueEntry {
	sepBytes := len(spawnReturnBatchSeparator)
	sepRunes := utf8.RuneCountInString(spawnReturnBatchSeparator)
	open := make(map[string]*spawnReturnBatchBuilder)
	plans := make(map[string][]store.QueueEntry)
	flush := func(agentID string) {
		b := open[agentID]
		if b == nil {
			return
		}
		if len(b.entries) >= 2 {
			plans[b.entries[0].ID] = b.entries
		}
		delete(open, agentID)
	}
	for _, item := range items {
		if len(item.PendingTargets) == 0 {
			continue
		}
		if !isBatchableSpawnReturn(item) {
			for _, agentID := range item.PendingTargets {
				flush(agentID)
			}
			continue
		}
		agentID := item.PendingTargets[0]
		sizeBytes := len(item.Content)
		sizeRunes := utf8.RuneCountInString(item.Content)
		b := open[agentID]
		if b != nil && (b.bytes+sepBytes+sizeBytes > maxSpawnReturnBatchBytes || b.runes+sepRunes+sizeRunes > maxSpawnReturnBatchRunes) {
			flush(agentID)
			b = nil
		}
		if b == nil {
			open[agentID] = &spawnReturnBatchBuilder{entries: []store.QueueEntry{item}, bytes: sizeBytes, runes: sizeRunes}
			continue
		}
		b.entries = append(b.entries, item)
		b.bytes += sepBytes + sizeBytes
		b.runes += sepRunes + sizeRunes
	}
	for agentID := range open {
		flush(agentID)
	}
	return plans
}

func buildSpawnReturnBatchEntry(topicID string, batch []store.QueueEntry, loc i18n.Locale) store.QueueEntry {
	senderName := ""
	contents := make([]string, 0, len(batch))
	goals := make([]string, 0, len(batch))
	notes := make([]string, 0, len(batch))
	seenNotes := make(map[string]bool, len(batch))
	for _, item := range batch {
		if senderName == "" {
			senderName = strings.TrimSpace(item.SenderName)
		}
		if c := strings.TrimSpace(item.Content); c != "" {
			contents = append(contents, c)
		}
		if g := strings.TrimSpace(item.HandoffGoal); g != "" {
			goals = append(goals, g)
		}
		if n := strings.TrimSpace(item.RoutingNote); n != "" && !seenNotes[n] {
			seenNotes[n] = true
			notes = append(notes, n)
		}
	}
	if senderName == "" {
		senderName = i18n.Pick(loc, "子话题回传", "Subtopic Return")
	}
	mergedNote := i18n.Pick(loc, fmt.Sprintf("合并 %d 条子话题回传", len(batch)), fmt.Sprintf("Merged %d subtopic returns", len(batch)))
	if len(notes) > 0 {
		noteSep := "；"
		if i18n.IsEnglish(loc) {
			noteSep = "; "
		}
		mergedNote = strings.Join(notes, noteSep) + " · " + mergedNote
	}
	return store.QueueEntry{
		TopicID:        topicID,
		SourceType:     store.QueueSourceSystem,
		SenderName:     senderName,
		Content:        strings.Join(contents, spawnReturnBatchSeparator),
		PendingTargets: []string{batch[0].PendingTargets[0]},
		Mode:           string(ModeExecute),
		HandoffGoal:    strings.Join(goals, "\n\n"),
		RoutingNote:    mergedNote,
	}
}

// launchQueueBatch merges consecutive same-target system returns into one public
// summary message and wakes the target once. On stop or enqueue failure the original
// queue rows stay intact; the combined message is published only after enqueue succeeds.
func (e *Engine) launchQueueBatch(
	ctx context.Context,
	topicID string,
	stopEpoch uint64,
	batch []store.QueueEntry,
	targetAgentID string,
	loc i18n.Locale,
	blocked map[string]bool,
) (changed bool, keepGoing bool, launched bool) {
	if e.topicDrainStopped(topicID, stopEpoch) {
		return false, false, false
	}
	batchEntry := buildSpawnReturnBatchEntry(topicID, batch, loc)
	triggerMsg, mErr := e.store.CreateMessage(ctx, store.Message{
		TopicID:     topicID,
		Channel:     store.ChannelPublic,
		SenderType:  store.SenderSystem,
		SenderName:  strings.TrimSpace(batchEntry.SenderName),
		Content:     batchEntry.Content,
		RoutingNote: batchEntry.RoutingNote,
		Status:      store.StatusComplete,
	})
	if mErr != nil {
		return false, true, false
	}
	if e.topicDrainStopped(topicID, stopEpoch) {
		_ = e.store.DeleteMessage(ctx, triggerMsg.ID)
		return false, false, false
	}

	e.updateTopicStatus(topicID, store.TopicWorking, fmt.Sprintf("%s 干活中", targetAgentID))
	if err := e.enqueue(queuedTask{
		topicID:          topicID,
		agentID:          targetAgentID,
		trigger:          triggerMsg,
		handoffGoal:      batchEntry.HandoffGoal,
		routingNote:      batchEntry.RoutingNote,
		requireStopEpoch: true,
		stopEpoch:        stopEpoch,
	}); err != nil {
		_ = e.store.DeleteMessage(ctx, triggerMsg.ID)
		e.settleWorkingTopicIfIdle(topicID)
		blocked[targetAgentID] = true
		return false, !e.topicDrainStopped(topicID, stopEpoch), false
	}

	e.broker.Publish(topicID, SSEEvent{Type: "message_created", Data: triggerMsg})
	blocked[targetAgentID] = true

	ids := make([]string, 0, len(batch))
	for _, item := range batch {
		ids = append(ids, item.ID)
	}
	if _, cErr := e.store.ConsumeQueueEntriesBatch(ctx, topicID, ids, targetAgentID); cErr != nil {
		applog.Warn("engine", "queue.batch_consume_failed", "topic", applog.ShortID(topicID), "agent", targetAgentID, "batch", len(ids), "err", cErr)
	} else {
		changed = true
		applog.Info("engine", "queue.batch_drained", "topic", applog.ShortID(topicID), "agent", targetAgentID, "batch", len(ids))
	}
	return changed, !e.topicDrainStopped(topicID, stopEpoch), true
}

func (e *Engine) launchQueueTargets(
	ctx context.Context,
	topicID string,
	stopEpoch uint64,
	item store.QueueEntry,
	ready []string,
	blocked map[string]bool,
) (changed bool, keepGoing bool) {
	if e.topicDrainStopped(topicID, stopEpoch) {
		return false, false
	}
	triggerMsg, mErr := e.materializeQueueMessage(ctx, item)
	if mErr != nil {
		return false, true
	}
	// If stopping or topic was canceled right after materializing a fresh message,
	// bind triggerMsg.ID onto the existing queue entry (no-op if Cancel cleared it)
	// without deducting any target so restarts reuse it instead of duplicating.
	if e.topicDrainStopped(topicID, stopEpoch) {
		if item.SourceMessageID == "" && triggerMsg.ID != "" {
			if _, _, _, err := e.store.ClaimQueueEntryTargets(ctx, topicID, item.ID, nil, triggerMsg.ID); err == nil {
				changed = true
			}
		}
		return changed, false
	}

	// Mark topic working strictly BEFORE spawning slot workers so a fast-completing
	// turn cannot settle to idle and then be overwritten by a late TopicWorking write.
	e.updateTopicStatus(topicID, store.TopicWorking, fmt.Sprintf("%s 干活中", strings.Join(ready, "、")))

	var launched []string
	for _, agentID := range ready {
		effortOv, returnTo := handoffMetaFromTrigger(item.SourceType, triggerMsg, agentID)
		if err := e.enqueue(queuedTask{
			topicID:          topicID,
			agentID:          agentID,
			trigger:          triggerMsg,
			critique:         item.Critique,
			handoffGoal:      item.HandoffGoal,
			effortOverride:   effortOv,
			returnToAgentID:  returnTo,
			routingNote:      item.RoutingNote,
			hopDepth:         item.HopDepth,
			requireStopEpoch: true,
			stopEpoch:        stopEpoch,
		}); err != nil {
			continue
		}
		launched = append(launched, agentID)
		blocked[agentID] = true
	}

	if len(launched) == 0 {
		// Every target failed to enqueue (e.g. concurrent Cancel / CancelAll): revert
		// TopicWorking when no other slot is busy and bind source_message_id on the
		// original row without deducting targets or splitting serial entries.
		e.settleWorkingTopicIfIdle(topicID)
		if item.SourceMessageID == "" && triggerMsg.ID != "" {
			if _, _, _, err := e.store.ClaimQueueEntryTargets(ctx, topicID, item.ID, nil, triggerMsg.ID); err == nil {
				changed = true
			}
		}
		return changed, !e.topicDrainStopped(topicID, stopEpoch)
	}

	// Deduct only the targets that actually entered a slot (while still holding
	// topicDrainLock so any trailing tryDrainTopic from a fast turn waits for this commit).
	if _, _, _, cErr := e.store.ClaimQueueEntryTargets(ctx, topicID, item.ID, launched, triggerMsg.ID); cErr == nil {
		changed = true
	}
	return changed, !e.topicDrainStopped(topicID, stopEpoch)
}

func handoffMetaFromTrigger(sourceType store.QueueSourceType, trigger store.Message, targetAgentID string) (effortOverride, returnTo string) {
	if sourceType != store.QueueSourceHandoff || trigger.Action == nil {
		return "", ""
	}
	effortOverride = strings.TrimSpace(trigger.Action.Effort)
	if trigger.Action.Action == "handoff" && len(trigger.Action.Targets) == 1 && trigger.Action.Targets[0] == targetAgentID {
		if tn := strings.TrimSpace(trigger.Action.ThenNotify); tn != "" && !strings.EqualFold(tn, "human") && tn != targetAgentID {
			returnTo = tn
		}
	}
	return effortOverride, returnTo
}

func buildSteerArgsForLocale(senderLabel, content string, attachments []store.Attachment, loc i18n.Locale, referencedTopics ...ReferencedTopicHint) (string, []runtime.Attachment) {
	var steerBuilder strings.Builder
	if i18n.IsEnglish(loc) {
		fmt.Fprintf(&steerBuilder, "[Mid-turn update · from %s]", senderLabel)
	} else {
		fmt.Fprintf(&steerBuilder, "[人类中途补充 · 来自 %s]", senderLabel)
	}
	if content != "" {
		fmt.Fprintf(&steerBuilder, "\n%s", content)
	}
	if attBlock := formatAttachmentBlockForLocale(attachments, loc); attBlock != "" {
		fmt.Fprintf(&steerBuilder, "\n\n%s", attBlock)
	}
	if refBlock := formatReferencedTopicsBlockForLocale(referencedTopics, loc); refBlock != "" {
		fmt.Fprintf(&steerBuilder, "\n\n%s", refBlock)
	}
	rtAttachments := toRuntimeAttachments(attachments)
	if _, refImgs := extractReferencedLocalPaths(content, "", nil, rtAttachments); len(refImgs) > 0 {
		rtAttachments = append(rtAttachments, refImgs...)
	}
	return steerBuilder.String(), rtAttachments
}

// CancelRunningKeepQueue stops currently running agent slot(s) in the topic without deleting
// persisted queue_entries. If no other agents remain active and queued items exist, the topic
// queue is automatically paused so subsequent items do not immediately auto-fire until resumed.
func (e *Engine) CancelRunningKeepQueue(topicID, agentID string) {
	e.cancelTopic(topicID, agentID, true)
}
