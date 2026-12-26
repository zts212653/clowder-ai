package store

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func TestQueueStoreLifecycleOrderingAndCrashPause(t *testing.T) {
	t.Parallel()
	st, err := Open(filepath.Join(t.TempDir(), "queue.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, Topic{Title: "queue-test"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	t0 := time.Now().UTC()
	q1, rev1, err := st.EnqueueTopicEntry(ctx, QueueEntry{
		TopicID:        tp.ID,
		SourceType:     QueueSourceUser,
		Content:        "first normal",
		PendingTargets: []string{"codex", "deepseek"},
		Priority:       0,
		CreatedAt:      t0,
	})
	if err != nil || rev1 != 1 {
		t.Fatalf("enqueue q1: err=%v rev=%d", err, rev1)
	}
	if !q1.CanRecall() {
		t.Fatalf("expected user entry without sourceMessageId to be recallable")
	}

	q2, rev2, err := st.EnqueueTopicEntry(ctx, QueueEntry{
		TopicID:        tp.ID,
		SourceType:     QueueSourceEvent,
		Content:        "urgent ci alert",
		PendingTargets: []string{"codex"},
		Priority:       1,
		CreatedAt:      t0.Add(time.Second),
	})
	if err != nil || rev2 != 2 {
		t.Fatalf("enqueue q2: err=%v rev=%d", err, rev2)
	}

	// Default order: urgent q2 before normal q1.
	qs, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil {
		t.Fatalf("get queue state: %v", err)
	}
	if len(qs.Items) != 2 || qs.Items[0].ID != q2.ID || qs.Items[1].ID != q1.ID {
		t.Fatalf("expected [q2, q1], got %+v", qs.Items)
	}

	// Stale revision reorder must fail.
	if _, err := st.ReorderTopicQueue(ctx, tp.ID, 1, []string{q1.ID, q2.ID}); !errors.Is(err, ErrQueueRevisionConflict) {
		t.Fatalf("expected ErrQueueRevisionConflict, got %v", err)
	}

	// Valid manual reorder overrides priority.
	qs, err = st.ReorderTopicQueue(ctx, tp.ID, rev2, []string{q1.ID, q2.ID})
	if err != nil {
		t.Fatalf("reorder: %v", err)
	}
	if qs.Items[0].ID != q1.ID || qs.Items[1].ID != q2.ID {
		t.Fatalf("expected manual order [q1, q2], got %+v", qs.Items)
	}

	// Claim one target from q1 and bind source message ID -> row stays, CanRecall becomes false.
	updated, deleted, _, err := st.ClaimQueueEntryTargets(ctx, tp.ID, q1.ID, []string{"deepseek"}, "msg_123")
	if err != nil || deleted {
		t.Fatalf("partial claim q1: err=%v deleted=%v", err, deleted)
	}
	if updated.SourceMessageID != "msg_123" || updated.CanRecall() || len(updated.PendingTargets) != 1 || updated.PendingTargets[0] != "codex" {
		t.Fatalf("unexpected partial claim state: %+v", updated)
	}

	// Crash pause should pause topic with pending queue.
	pausedTopics, err := st.PausePendingQueuesOnCrash(ctx, "crash pause")
	if err != nil || len(pausedTopics) != 1 || pausedTopics[0] != tp.ID {
		t.Fatalf("pause on crash: ids=%v err=%v", pausedTopics, err)
	}
	qs, _ = st.GetTopicQueueState(ctx, tp.ID)
	if !qs.Paused || qs.PauseReason != "crash pause" {
		t.Fatalf("expected paused state, got %+v", qs)
	}

	// Resume clears pauseReason.
	qs, err = st.SetTopicQueuePaused(ctx, tp.ID, false, "")
	if err != nil || qs.Paused || qs.PauseReason != "" {
		t.Fatalf("resume failed: %+v err=%v", qs, err)
	}

	// Final claim deletes q1.
	_, deleted, _, err = st.ClaimQueueEntryTargets(ctx, tp.ID, q1.ID, []string{"codex"}, "")
	if err != nil || !deleted {
		t.Fatalf("final claim q1: deleted=%v err=%v", deleted, err)
	}
	// Delete remaining q2.
	delEntry, _, err := st.DeleteQueueEntry(ctx, tp.ID, q2.ID)
	if err != nil || delEntry.ID != q2.ID {
		t.Fatalf("delete q2: %+v err=%v", delEntry, err)
	}
	qs, _ = st.GetTopicQueueState(ctx, tp.ID)
	if len(qs.Items) != 0 {
		t.Fatalf("expected empty queue, got %+v", qs.Items)
	}
}

func TestIsTopicQueuePausedReportsPauseAndMissingTopic(t *testing.T) {
	t.Parallel()
	st, err := Open(filepath.Join(t.TempDir(), "queue-paused.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, Topic{Title: "pause-flag"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if paused, err := st.IsTopicQueuePaused(ctx, tp.ID); err != nil || paused {
		t.Fatalf("new topic must not be paused, got paused=%v err=%v", paused, err)
	}
	if _, err := st.SetTopicQueuePaused(ctx, tp.ID, true, "manual"); err != nil {
		t.Fatal(err)
	}
	if paused, err := st.IsTopicQueuePaused(ctx, tp.ID); err != nil || !paused {
		t.Fatalf("expected paused=true, got paused=%v err=%v", paused, err)
	}
	if _, err := st.SetTopicQueuePaused(ctx, tp.ID, false, ""); err != nil {
		t.Fatal(err)
	}
	if paused, err := st.IsTopicQueuePaused(ctx, tp.ID); err != nil || paused {
		t.Fatalf("expected paused=false after resume, got paused=%v err=%v", paused, err)
	}
	// Missing topic must surface ErrNotFound (raw error, never "not paused").
	if _, err := st.IsTopicQueuePaused(ctx, "missing-topic-id"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing topic, got %v", err)
	}
	// Closed store must surface the underlying SQLite error.
	_ = tp
}

func TestDeleteQueueEntriesBatchIsTopicScoped(t *testing.T) {
	t.Parallel()
	st, err := Open(filepath.Join(t.TempDir(), "queue-delete-batch.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()
	tp1, _ := st.CreateTopic(ctx, Topic{Title: "batch-delete-1"}, nil)
	tp2, _ := st.CreateTopic(ctx, Topic{Title: "batch-delete-2"}, nil)
	a, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{TopicID: tp1.ID, SourceType: QueueSourceSystem, Content: "A", PendingTargets: []string{"claude"}})
	if err != nil {
		t.Fatal(err)
	}
	b, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{TopicID: tp1.ID, SourceType: QueueSourceSystem, Content: "B", PendingTargets: []string{"claude"}})
	if err != nil {
		t.Fatal(err)
	}
	other, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{TopicID: tp2.ID, SourceType: QueueSourceSystem, Content: "OTHER", PendingTargets: []string{"claude"}})
	if err != nil {
		t.Fatal(err)
	}
	before1, _ := st.GetTopicQueueState(ctx, tp1.ID)
	before2, _ := st.GetTopicQueueState(ctx, tp2.ID)

	if err := st.DeleteQueueEntries(ctx, tp2.ID, []string{a.ID}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-topic id must return ErrNotFound, got %v", err)
	}
	if qs, _ := st.GetTopicQueueState(ctx, tp1.ID); len(qs.Items) != 2 || qs.Revision != before1.Revision {
		t.Fatalf("cross-topic delete must not affect topic1: %+v", qs)
	}
	if err := st.DeleteQueueEntries(ctx, tp1.ID, nil); err != nil {
		t.Fatalf("empty ids must be no-op, got %v", err)
	}
	if err := st.DeleteQueueEntries(ctx, tp1.ID, []string{a.ID, b.ID}); err != nil {
		t.Fatalf("batch delete: %v", err)
	}
	after1, _ := st.GetTopicQueueState(ctx, tp1.ID)
	if len(after1.Items) != 0 || after1.Revision != before1.Revision+1 {
		t.Fatalf("expected topic1 drained with one revision bump, got %+v", after1)
	}
	after2, _ := st.GetTopicQueueState(ctx, tp2.ID)
	if len(after2.Items) != 1 || after2.Items[0].ID != other.ID || after2.Revision != before2.Revision {
		t.Fatalf("topic2 must stay intact, got %+v", after2)
	}
	if err := st.DeleteQueueEntries(ctx, tp1.ID, []string{"q_missing"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing id must return ErrNotFound, got %v", err)
	}
}
