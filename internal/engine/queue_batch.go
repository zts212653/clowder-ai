package engine

import (
	"context"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	maxSpawnReturnBatchBytes  = 16 * 1024
	maxSpawnReturnBatchRunes  = 12000
	spawnReturnBatchSeparator = "\n\n---\n\n"
)

// isBatchableSpawnReturn reports whether an entry is an unmaterialized, single-target
// execute-mode subtopic system return whose fields are fully covered by a batch
// summary. Any other field carrying semantics truncates batching instead of being
// silently dropped.
func isBatchableSpawnReturn(item store.QueueEntry) bool {
	return len(item.PendingTargets) == 1 &&
		item.SourceType == store.QueueSourceSystem &&
		item.SourceMessageID == "" &&
		RoutingMode(item.Mode) == ModeExecute &&
		!item.Critique &&
		len(item.Attachments) == 0 &&
		item.Priority == 0 &&
		strings.TrimSpace(item.ThenNotify) == "" &&
		item.HopDepth == 0
}

type spawnReturnBatchBuilder struct {
	entries []store.QueueEntry
	bytes   int
	runes   int
}

// planSpawnReturnBatches groups consecutive same-target system returns in one
// O(N) pass. Entries for other agents are ignored (preserving their concurrency);
// any non-batchable entry truncates the open group for every agent it targets.
// Groups are split when content + handoff goals exceed the size budget.
func planSpawnReturnBatches(items []store.QueueEntry) map[string][]store.QueueEntry {
	if len(items) < 2 {
		return nil
	}
	sepBytes := len(spawnReturnBatchSeparator) + len("\n\n")
	sepRunes := utf8.RuneCountInString(spawnReturnBatchSeparator) + 2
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
		sizeBytes := len(item.Content) + len(item.HandoffGoal)
		sizeRunes := utf8.RuneCountInString(item.Content) + utf8.RuneCountInString(item.HandoffGoal)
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

type batchReservation struct {
	key    slotKey
	slot   *agentSlot
	ctx    context.Context
	cancel context.CancelFunc
}

// reserveBatchSlot pre-claims an idle local execution slot under e.mu before the
// batch SQLite transaction starts, so DB commit and slot handoff share one boundary.
// It never performs I/O under e.mu. When the slot is busy (local or remote) the
// queued rows stay intact and the target is blocked for this drain pass.
func (e *Engine) reserveBatchSlot(ctx context.Context, topicID, targetAgentID string, stopEpoch uint64, blocked map[string]bool) (*batchReservation, bool) {
	key := slotKey{topicID: topicID, agentID: targetAgentID}
	e.mu.Lock()
	if e.handover.shuttingDown || e.handover.draining || e.handover.resetPending || e.slotCoord.topicStopEpoch[topicID] != stopEpoch {
		e.mu.Unlock()
		return nil, false
	}
	s := e.slots[key]
	if len(e.remoteSlots[key]) > 0 || (s != nil && (s.busy || len(s.queue) > 0)) {
		e.mu.Unlock()
		blocked[targetAgentID] = true
		return nil, true
	}
	if s == nil {
		s = &agentSlot{}
		e.slots[key] = s
	}
	prepCtx, prepCancel := context.WithCancel(ctx)
	s.busy = true
	s.active = prepCancel
	s.activeChannel = store.ChannelPublic
	s.activeCrossTopicDM = false
	s.activeAdapter = ""
	s.activeAccountID = ""
	s.activeMsgID = ""
	s.activeSeg = nil
	s.activeParallel = nil
	s.activeReturnTo = ""
	s.activeFriendDeviceID = ""
	s.activeFriendThreadID = ""
	s.handle = nil
	s.handleReady = nil
	e.wg.Add(1)
	e.mu.Unlock()
	return &batchReservation{key: key, slot: s, ctx: prepCtx, cancel: prepCancel}, true
}

// releaseBatchReservation unwinds a pre-claimed slot after a rolled-back or aborted
// batch. Concurrent tasks queued on the same slot while it was reserved are handed to
// drainSlot instead of being dropped; otherwise the slot is cleared and its waitgroup
// token released.
func (e *Engine) releaseBatchReservation(res *batchReservation) {
	res.cancel()
	e.mu.Lock()
	s := res.slot
	if e.slots[res.key] != s || !s.busy {
		e.mu.Unlock()
		e.wg.Done()
		return
	}
	if len(s.queue) > 0 && !e.handover.shuttingDown && !e.handover.resetPending {
		s.active = nil
		e.mu.Unlock()
		go e.drainSlot(res.key, s)
		return
	}
	s.busy = false
	s.active = nil
	s.activeChannel = ""
	s.activeMsgID = ""
	s.activeSeg = nil
	s.activeParallel = nil
	s.handle = nil
	s.handleReady = nil
	onDrained := e.handover.onSlotDrained
	lastMsgID := s.activeMsgID
	delete(e.slots, res.key)
	e.mu.Unlock()
	if onDrained != nil {
		onDrained(res.key.topicID, res.key.agentID, lastMsgID)
	}
	e.wg.Done()
}

// launchQueueBatch pre-claims the target's idle execution slot, then atomically
// consumes the batch queue rows and inserts the combined public summary in one SQLite
// transaction. On rollback nothing is deleted, created or published and the same
// target stays blocked for this drain pass. On commit the batch task is prepended
// directly into the reserved slot (ignoring MaxQueueDepth), so no stop/cancel or queue
// capacity race can drop the wake-up after the rows are gone.
func (e *Engine) launchQueueBatch(
	ctx context.Context,
	topicID string,
	stopEpoch uint64,
	batch []store.QueueEntry,
	targetAgentID string,
	loc i18n.Locale,
	blocked map[string]bool,
	skip map[string]bool,
) (changed bool, keepGoing bool) {
	if e.topicDrainStopped(topicID, stopEpoch) {
		return false, false
	}
	res, keepGoing := e.reserveBatchSlot(ctx, topicID, targetAgentID, stopEpoch, blocked)
	if res == nil {
		return false, keepGoing
	}
	if e.batchBeforeCommitHookForTest != nil {
		e.batchBeforeCommitHookForTest()
	}
	batchEntry := buildSpawnReturnBatchEntry(topicID, batch, loc)
	ids := make([]string, 0, len(batch))
	for _, item := range batch {
		ids = append(ids, item.ID)
	}
	created, _, mErr := e.store.MaterializeQueueBatch(res.ctx, topicID, ids, targetAgentID, store.Message{
		TopicID:     topicID,
		Channel:     store.ChannelPublic,
		SenderType:  store.SenderSystem,
		SenderName:  strings.TrimSpace(batchEntry.SenderName),
		Content:     batchEntry.Content,
		RoutingNote: batchEntry.RoutingNote,
		Status:      store.StatusComplete,
	})
	if mErr != nil {
		applog.Warn("engine", "queue.batch_materialize_failed", "topic", applog.ShortID(topicID), "agent", targetAgentID, "batch", len(ids), "err", mErr)
		e.releaseBatchReservation(res)
		blocked[targetAgentID] = true
		return false, !e.topicDrainStopped(topicID, stopEpoch)
	}

	task := queuedTask{
		topicID:          topicID,
		agentID:          targetAgentID,
		trigger:          created,
		handoffGoal:      batchEntry.HandoffGoal,
		routingNote:      batchEntry.RoutingNote,
		requireStopEpoch: true,
		stopEpoch:        stopEpoch,
	}
	e.mu.Lock()
	s := res.slot
	stillActive := res.ctx.Err() == nil &&
		!e.handover.shuttingDown && !e.handover.draining && !e.handover.resetPending &&
		e.slotCoord.topicStopEpoch[topicID] == stopEpoch &&
		e.slots[res.key] == s && s.busy
	if stillActive {
		s.queue = append([]queuedTask{task}, s.queue...)
		s.active = nil
		s.activeChannel = store.ChannelPublic
	}
	e.mu.Unlock()
	res.cancel()

	changed = true
	blocked[targetAgentID] = true
	for _, item := range batch {
		skip[item.ID] = true
	}
	e.broker.Publish(topicID, SSEEvent{Type: "message_created", Data: created})
	if !stillActive {
		applog.Warn("engine", "queue.batch_enqueue_aborted", "topic", applog.ShortID(topicID), "agent", targetAgentID, "batch", len(ids), "reason", "stop or cancel after commit")
		e.releaseBatchReservation(res)
		return changed, !e.topicDrainStopped(topicID, stopEpoch)
	}
	if !e.topicDrainStopped(topicID, stopEpoch) {
		e.updateTopicStatus(topicID, store.TopicWorking, fmt.Sprintf("%s 干活中", targetAgentID))
	}
	go e.drainSlot(res.key, s)
	applog.Info("engine", "queue.batch_drained", "topic", applog.ShortID(topicID), "agent", targetAgentID, "batch", len(ids))
	return changed, !e.topicDrainStopped(topicID, stopEpoch)
}
