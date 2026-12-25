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

// launchQueueBatch atomically consumes the batch queue rows and inserts the combined
// public summary in one SQLite transaction, then wakes the target once. If the
// transaction fails nothing is deleted, created or published and the same target is
// blocked for the rest of this drain so later entries cannot jump ahead. After a
// successful commit the rows are already consumed; a concurrent stop/shutdown only
// aborts the in-memory enqueue without leaving duplicate queue rows.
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
	batchEntry := buildSpawnReturnBatchEntry(topicID, batch, loc)
	ids := make([]string, 0, len(batch))
	for _, item := range batch {
		ids = append(ids, item.ID)
	}
	created, _, mErr := e.store.MaterializeQueueBatch(ctx, topicID, ids, targetAgentID, store.Message{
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
		blocked[targetAgentID] = true
		return false, !e.topicDrainStopped(topicID, stopEpoch)
	}
	changed = true
	blocked[targetAgentID] = true
	for _, item := range batch {
		skip[item.ID] = true
	}
	e.broker.Publish(topicID, SSEEvent{Type: "message_created", Data: created})
	e.updateTopicStatus(topicID, store.TopicWorking, fmt.Sprintf("%s 干活中", targetAgentID))
	if err := e.enqueue(queuedTask{
		topicID:          topicID,
		agentID:          targetAgentID,
		trigger:          created,
		handoffGoal:      batchEntry.HandoffGoal,
		routingNote:      batchEntry.RoutingNote,
		requireStopEpoch: true,
		stopEpoch:        stopEpoch,
	}); err != nil {
		applog.Warn("engine", "queue.batch_enqueue_aborted", "topic", applog.ShortID(topicID), "agent", targetAgentID, "batch", len(ids), "err", err)
		e.settleWorkingTopicIfIdle(topicID)
		return changed, !e.topicDrainStopped(topicID, stopEpoch)
	}
	applog.Info("engine", "queue.batch_drained", "topic", applog.ShortID(topicID), "agent", targetAgentID, "batch", len(ids))
	return changed, !e.topicDrainStopped(topicID, stopEpoch)
}
