package store

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func enqueueTestReturn(t *testing.T, st *Store, topicID, content, target string, offset time.Duration) QueueEntry {
	t.Helper()
	entry, _, err := st.EnqueueTopicEntry(context.Background(), QueueEntry{
		TopicID:        topicID,
		SourceType:     QueueSourceSystem,
		SenderName:     "子话题回传",
		Content:        content,
		PendingTargets: []string{target},
		Mode:           "execute",
		CreatedAt:      time.Now().UTC().Add(offset),
	})
	if err != nil {
		t.Fatalf("enqueue %q: %v", content, err)
	}
	return entry
}

func TestConsumeQueueEntriesBatchAtomicValidationAndSingleRevisionBump(t *testing.T) {
	t.Parallel()
	st, err := Open(filepath.Join(t.TempDir(), "queue-batch.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, Topic{Title: "batch-store-test"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	a := enqueueTestReturn(t, st, tp.ID, "return A", "claude", time.Millisecond)
	b := enqueueTestReturn(t, st, tp.ID, "return B", "claude", 2*time.Millisecond)
	c := enqueueTestReturn(t, st, tp.ID, "return C", "claude", 3*time.Millisecond)

	before, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || len(before.Items) != 3 {
		t.Fatalf("initial queue state: %+v err=%v", before, err)
	}

	// Wrong target must fail without deleting anything or bumping the revision.
	if _, err := st.ConsumeQueueEntriesBatch(ctx, tp.ID, []string{a.ID, b.ID}, "codex"); !errors.Is(err, ErrQueueBatchConflict) {
		t.Fatalf("expected ErrQueueBatchConflict for wrong target, got %v", err)
	}
	afterConflict, _ := st.GetTopicQueueState(ctx, tp.ID)
	if len(afterConflict.Items) != 3 || afterConflict.Revision != before.Revision {
		t.Fatalf("conflict must keep queue intact, got %+v", afterConflict)
	}

	// A missing entry must abort the whole batch (no partial delete).
	if _, err := st.ConsumeQueueEntriesBatch(ctx, tp.ID, []string{a.ID, "q_missing", c.ID}, "claude"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing entry, got %v", err)
	}
	afterMissing, _ := st.GetTopicQueueState(ctx, tp.ID)
	if len(afterMissing.Items) != 3 || afterMissing.Revision != before.Revision {
		t.Fatalf("missing entry must keep queue intact, got %+v", afterMissing)
	}

	// Valid batch deletes all entries and bumps queue_revision exactly once.
	rev, err := st.ConsumeQueueEntriesBatch(ctx, tp.ID, []string{a.ID, b.ID, c.ID}, "claude")
	if err != nil {
		t.Fatalf("ConsumeQueueEntriesBatch: %v", err)
	}
	if rev != before.Revision+1 {
		t.Fatalf("expected revision +1 (%d), got %d", before.Revision+1, rev)
	}
	final, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || len(final.Items) != 0 || final.Revision != before.Revision+1 {
		t.Fatalf("expected empty queue with single revision bump, got %+v err=%v", final, err)
	}
}

func TestConsumeQueueEntriesBatchRejectsMaterializedOrNonSystemEntries(t *testing.T) {
	t.Parallel()
	st, err := Open(filepath.Join(t.TempDir(), "queue-batch-mismatch.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, Topic{Title: "batch-mismatch"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	sysEntry := enqueueTestReturn(t, st, tp.ID, "return A", "claude", time.Millisecond)
	userEntry, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{
		TopicID:        tp.ID,
		SourceType:     QueueSourceUser,
		Content:        "human message",
		PendingTargets: []string{"claude"},
		CreatedAt:      time.Now().UTC().Add(2 * time.Millisecond),
	})
	if err != nil {
		t.Fatalf("enqueue user: %v", err)
	}
	multiEntry, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{
		TopicID:        tp.ID,
		SourceType:     QueueSourceSystem,
		Content:        "multi target",
		PendingTargets: []string{"claude", "codex"},
		CreatedAt:      time.Now().UTC().Add(3 * time.Millisecond),
	})
	if err != nil {
		t.Fatalf("enqueue multi: %v", err)
	}

	for _, badID := range []string{userEntry.ID, multiEntry.ID} {
		if _, err := st.ConsumeQueueEntriesBatch(ctx, tp.ID, []string{sysEntry.ID, badID}, "claude"); !errors.Is(err, ErrQueueBatchConflict) {
			t.Fatalf("entry %s: expected ErrQueueBatchConflict, got %v", badID, err)
		}
	}
	// Binding a source message (already materialized) must also be rejected.
	if _, _, _, err := st.ClaimQueueEntryTargets(ctx, tp.ID, sysEntry.ID, nil, "msg_already_bound"); err != nil {
		t.Fatalf("bind source message: %v", err)
	}
	if _, err := st.ConsumeQueueEntriesBatch(ctx, tp.ID, []string{sysEntry.ID}, "claude"); !errors.Is(err, ErrQueueBatchConflict) {
		t.Fatalf("expected ErrQueueBatchConflict for materialized entry, got %v", err)
	}
}
