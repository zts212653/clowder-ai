package engine

import (
	"context"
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
// execute-mode subtopic system return whose semantics are fully covered by a merged
// summary carrier. Any other field carrying meaning truncates batching instead of
// being silently dropped.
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

// planSpawnReturnBatches groups consecutive same-target system returns in one O(N)
// pass. Entries for other agents are ignored (preserving their concurrency); any
// non-batchable entry truncates the open group for every agent it targets. Groups
// are split when content + handoff goals + separators exceed the size budget.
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
	return store.QueueEntry{
		TopicID:        topicID,
		SourceType:     store.QueueSourceSystem,
		SenderName:     senderName,
		Content:        strings.Join(contents, spawnReturnBatchSeparator),
		PendingTargets: []string{batch[0].PendingTargets[0]},
		Mode:           string(ModeExecute),
		HandoffGoal:    strings.Join(goals, "\n\n"),
		RoutingNote:    i18n.Pick(loc, "子话题回传汇总", "Subtopic return summary"),
	}
}

// launchQueueBatch compacts consecutive same-target system returns into one fresh
// queue carrier row inside a single SQLite transaction, then hands the carrier to the
// existing single-entry launch path. On compaction failure original rows stay intact
// and the target is blocked for the remaining drain pass to preserve FIFO. Once
// compacted, old member IDs are skipped and the target stays blocked regardless of
// launch outcome so later same-target entries cannot jump ahead.
func (e *Engine) launchQueueBatch(
	ctx context.Context,
	topicID string,
	stopEpoch uint64,
	expectedRevision int64,
	batch []store.QueueEntry,
	targetAgentID string,
	loc i18n.Locale,
	blocked map[string]bool,
	skip map[string]bool,
) (changed bool, keepGoing bool, revision int64) {
	if e.topicDrainStopped(topicID, stopEpoch) {
		return false, false, 0
	}
	batchEntry := buildSpawnReturnBatchEntry(topicID, batch, loc)
	ids := make([]string, 0, len(batch))
	for _, item := range batch {
		ids = append(ids, item.ID)
	}
	compacted, newRev, err := e.store.CompactQueueEntriesBatch(ctx, topicID, expectedRevision, ids, targetAgentID, batchEntry)
	if err != nil {
		applog.Warn("engine", "queue.batch_compact_failed", "topic", applog.ShortID(topicID), "agent", targetAgentID, "batch", len(ids), "err", err)
		blocked[targetAgentID] = true
		return false, !e.topicDrainStopped(topicID, stopEpoch), 0
	}
	for _, item := range batch {
		skip[item.ID] = true
	}
	_, keepGoing, claimRev := e.launchQueueTargetsTracked(ctx, topicID, stopEpoch, compacted, []string{targetAgentID}, blocked)
	blocked[targetAgentID] = true
	if claimRev > 0 {
		newRev = claimRev
	}
	applog.Info("engine", "queue.batch_compacted", "topic", applog.ShortID(topicID), "agent", targetAgentID, "batch", len(ids))
	return true, keepGoing && !e.topicDrainStopped(topicID, stopEpoch), newRev
}
