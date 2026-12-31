package engine

import (
	"context"
	"errors"
	"fmt"
	"slices"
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
	Content     string              `json:"content"`
	Attachments []store.Attachment  `json:"attachments,omitempty"`
	Quote       *store.MessageQuote `json:"quote,omitempty"`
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

// Pending triggers belong to a later turn, even if another target has already received them.
func (e *Engine) pendingQueuedSourceIDsForAgent(ctx context.Context, topicID, agentID, currentTriggerID string) map[string]bool {
	ids := make(map[string]bool)
	qs, err := e.store.GetTopicQueueState(ctx, topicID)
	if err != nil {
		applog.Warn("engine", "queue.prompt_state_failed", "topic", applog.ShortID(topicID), "err", err)
	}
	for _, item := range qs.Items {
		if item.SourceMessageID != "" && slices.Contains(item.PendingTargets, agentID) {
			ids[item.SourceMessageID] = true
		}
	}
	e.mu.Lock()
	if s := e.slots[slotKey{topicID: topicID, agentID: agentID}]; s != nil {
		for _, task := range s.queue {
			ids[task.trigger.ID] = true
		}
	}
	e.mu.Unlock()
	delete(ids, "")
	delete(ids, currentTriggerID)
	return ids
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
			Quote:       entry.Quote,
		}
	}
	e.publishQueueUpdated(topicID)
	e.scheduleDrainTopic(topicID)
	// Removing a queued target may leave an ingress chain with no remaining hop, so the
	// external subscriber must be told instead of waiting for a reply that never comes.
	e.recordIngressReplies(topicID)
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
	// Clearing the queue drops every pending hop at once; re-evaluate ingress roots here
	// rather than relying on a periodic heartbeat sweep.
	e.recordIngressReplies(topicID)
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
	e.trackTaskLocked()
	e.mu.Unlock()
	if expired {
		e.deleteExpiredPlannedRestartSetting()
	}
	go func() {
		defer e.finishTask()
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
		Quote:       entry.Quote,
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
		e.markEndlessGoalRefreshOpen(entry.TopicID, msg)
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
	var loc i18n.Locale
	if len(plans) > 0 {
		loc = e.resolvedLocale(ctx)
	}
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

		if batch, ok := plans[item.ID]; ok && len(ready) == 1 && ready[0] == item.PendingTargets[0] {
			itemChanged, keepGoing := e.launchQueueBatch(ctx, topicID, stopEpoch, batch, item.PendingTargets[0], loc, blocked, skip)
			if itemChanged {
				changed = true
			}
			if !keepGoing {
				break
			}
			continue
		}

		itemChanged, keepGoing := e.launchQueueTargets(ctx, topicID, stopEpoch, item, ready, blocked)
		if itemChanged {
			changed = true
		}
		for _, agentID := range ready {
			blocked[agentID] = true
		}
		if !keepGoing {
			break
		}
	}

	if changed {
		e.publishQueueUpdated(topicID)
	}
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
			routingNote:      queueReplyRoutingNote(item),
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

func queueReplyRoutingNote(entry store.QueueEntry) string {
	if entry.SourceType == store.QueueSourceUser {
		return ""
	}
	return entry.RoutingNote
}

func (e *Engine) buildQuotedSteerArgsForLocale(
	ctx context.Context,
	topicID, senderLabel, content string,
	attachments []store.Attachment,
	quote *store.MessageQuote,
	loc i18n.Locale,
	referencedTopics ...ReferencedTopicHint,
) (string, []runtime.Attachment) {
	steerContent := content
	if qBlock := e.formatLocalQuoteBlock(ctx, topicID, quote, loc); qBlock != "" {
		if steerContent != "" {
			steerContent = qBlock + "\n\n" + steerContent
		} else {
			steerContent = qBlock
		}
	}
	return buildSteerArgsForLocale(senderLabel, steerContent, attachments, loc, referencedTopics...)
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

const (
	maxSpawnReturnBatchBytes  = 16 * 1024
	maxSpawnReturnBatchRunes  = 12000
	spawnReturnBatchSeparator = "\n\n---\n\n"
)

func planSpawnReturnBatches(items []store.QueueEntry) map[string][]store.QueueEntry {
	plans := map[string][]store.QueueEntry{}
	if len(items) < 2 {
		return plans
	}
	type group struct {
		entries      []store.QueueEntry
		bytes, runes int
	}
	sepB, sepR := len(spawnReturnBatchSeparator)+2, utf8.RuneCountInString(spawnReturnBatchSeparator)+2
	open := map[string]*group{}
	flush := func(id string) {
		if g := open[id]; g != nil {
			delete(open, id)
			if len(g.entries) > 1 {
				plans[g.entries[0].ID] = g.entries
			}
		}
	}
	for _, it := range items {
		if len(it.PendingTargets) != 1 || it.SourceType != store.QueueSourceSystem ||
			it.SourceMessageID != "" || RoutingMode(it.Mode) != ModeExecute || it.Critique ||
			len(it.Attachments) != 0 || it.Priority != 0 || strings.TrimSpace(it.ThenNotify) != "" || it.HopDepth != 0 {
			for _, id := range it.PendingTargets {
				flush(id)
			}
			continue
		}
		id := it.PendingTargets[0]
		b, r := len(it.Content)+len(it.HandoffGoal), utf8.RuneCountInString(it.Content)+utf8.RuneCountInString(it.HandoffGoal)
		g := open[id]
		if g != nil && (g.bytes+sepB+b > maxSpawnReturnBatchBytes || g.runes+sepR+r > maxSpawnReturnBatchRunes) {
			flush(id)
			g = nil
		}
		if g == nil {
			open[id] = &group{entries: []store.QueueEntry{it}, bytes: b, runes: r}
			continue
		}
		g.entries, g.bytes, g.runes = append(g.entries, it), g.bytes+sepB+b, g.runes+sepR+r
	}
	for id := range open {
		flush(id)
	}
	return plans
}
func (e *Engine) launchQueueBatch(ctx context.Context, topicID string, stopEpoch uint64, batch []store.QueueEntry, targetAgentID string, loc i18n.Locale, blocked, skip map[string]bool) (changed, keepGoing bool) {
	if e.topicDrainStopped(topicID, stopEpoch) {
		return false, false
	}
	blocked[targetAgentID] = true
	senderName := ""
	var contents, goals []string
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
	}
	if senderName == "" {
		senderName = i18n.Pick(loc, "子话题回传", "Subtopic Return")
	}
	content, goal := strings.Join(contents, spawnReturnBatchSeparator), strings.Join(goals, "\n\n")
	note := i18n.Pick(loc, "子话题回传汇总", "Subtopic return summary")
	trigger := store.Message{TopicID: topicID, SenderType: store.SenderSystem, SenderName: senderName, Content: content, RoutingNote: note, Status: store.StatusComplete}
	e.updateTopicStatus(topicID, store.TopicWorking, fmt.Sprintf("%s 干活中", targetAgentID))
	if err := e.enqueue(queuedTask{
		topicID: topicID, agentID: targetAgentID, trigger: trigger,
		handoffGoal: goal, routingNote: note, requireStopEpoch: true, stopEpoch: stopEpoch,
	}); err != nil {
		e.settleWorkingTopicIfIdle(topicID)
		applog.Warn("engine", "queue.batch_enqueue_failed", "topic", applog.ShortID(topicID), "agent", targetAgentID, "batch", len(batch), "err", err)
		return false, !e.topicDrainStopped(topicID, stopEpoch)
	}
	ids := make([]string, len(batch))
	for i, item := range batch {
		ids[i], skip[item.ID] = item.ID, true
	}
	if err := e.store.DeleteQueueEntries(ctx, topicID, ids); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return true, !e.topicDrainStopped(topicID, stopEpoch)
		}
		applog.Warn("engine", "queue.batch_delete_failed", "topic", applog.ShortID(topicID), "agent", targetAgentID, "batch", len(ids), "err", err)
		reason := i18n.Pick(loc, "已投递但删除失败，手动恢复可能重复投递", "Delivered but removal failed. Resuming may duplicate delivery.")
		if _, pErr := e.store.SetTopicQueuePaused(ctx, topicID, true, reason); pErr != nil {
			applog.Warn("engine", "queue.batch_pause_failed", "topic", applog.ShortID(topicID), "err", pErr)
		}
		return true, false
	}
	return true, !e.topicDrainStopped(topicID, stopEpoch)
}
