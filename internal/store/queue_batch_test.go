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

func TestMaterializeQueueBatchAtomicValidationAndSingleRevisionBump(t *testing.T) {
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
	topicBefore, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("get topic before: %v", err)
	}
	a := enqueueTestReturn(t, st, tp.ID, "return A", "claude", time.Millisecond)
	b := enqueueTestReturn(t, st, tp.ID, "return B", "claude", 2*time.Millisecond)
	c := enqueueTestReturn(t, st, tp.ID, "return C", "claude", 3*time.Millisecond)

	before, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || len(before.Items) != 3 {
		t.Fatalf("initial queue state: %+v err=%v", before, err)
	}
	msg := Message{TopicID: tp.ID, Channel: ChannelPublic, SenderType: SenderSystem, SenderName: "子话题回传", Content: "combined A+B", Status: StatusComplete}

	// Wrong target must fail without deleting anything, bumping revision, creating a message or touching timestamps.
	if _, _, err := st.MaterializeQueueBatch(ctx, tp.ID, []string{a.ID, b.ID}, "codex", msg); !errors.Is(err, ErrQueueBatchConflict) {
		t.Fatalf("expected ErrQueueBatchConflict for wrong target, got %v", err)
	}
	assertMaterializeRolledBack(t, st, tp.ID, before.Revision, topicBefore.LastActivityAt, 0, 3)

	// A missing entry must abort the whole batch (no partial delete).
	if _, _, err := st.MaterializeQueueBatch(ctx, tp.ID, []string{a.ID, "q_missing", c.ID}, "claude", msg); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing entry, got %v", err)
	}
	assertMaterializeRolledBack(t, st, tp.ID, before.Revision, topicBefore.LastActivityAt, 0, 3)

	// Valid batch deletes all entries, bumps queue_revision once and inserts the message atomically.
	created, rev, err := st.MaterializeQueueBatch(ctx, tp.ID, []string{a.ID, b.ID, c.ID}, "claude", msg)
	if err != nil {
		t.Fatalf("MaterializeQueueBatch: %v", err)
	}
	if rev != before.Revision+1 {
		t.Fatalf("expected revision +1 (%d), got %d", before.Revision+1, rev)
	}
	if created.ID == "" || created.Seq <= 0 || created.TopicID != tp.ID || created.Channel != ChannelPublic ||
		created.SenderType != SenderSystem || created.Content != msg.Content || created.Status != StatusComplete {
		t.Fatalf("unexpected materialized message: %+v", created)
	}
	final, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || len(final.Items) != 0 || final.Revision != before.Revision+1 {
		t.Fatalf("expected empty queue with single revision bump, got %+v err=%v", final, err)
	}
	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil || len(msgs) != 1 || msgs[0].ID != created.ID {
		t.Fatalf("expected exactly the materialized message in topic, got %+v err=%v", msgs, err)
	}
	if got := st.LatestVisiblePublicSeq(tp.ID); got != created.Seq {
		t.Fatalf("expected public max seq %d after commit, got %d", created.Seq, got)
	}
}

func assertMaterializeRolledBack(t *testing.T, st *Store, topicID string, wantRevision int64, wantActivity time.Time, wantMessages, wantQueue int) {
	t.Helper()
	ctx := context.Background()
	qs, err := st.GetTopicQueueState(ctx, topicID)
	if err != nil || len(qs.Items) != wantQueue || qs.Revision != wantRevision {
		t.Fatalf("expected rolled-back queue (items=%d rev=%d), got items=%d rev=%d err=%v", wantQueue, wantRevision, len(qs.Items), qs.Revision, err)
	}
	msgs, err := st.ListMessages(ctx, topicID, 0)
	if err != nil || len(msgs) != wantMessages {
		t.Fatalf("expected %d messages after rollback, got %d err=%v", wantMessages, len(msgs), err)
	}
	if got := st.LatestVisiblePublicSeq(topicID); got != int64(wantMessages) {
		t.Fatalf("expected public max seq %d after rollback, got %d", wantMessages, got)
	}
	tp, err := st.GetTopic(ctx, topicID)
	if err != nil {
		t.Fatalf("get topic: %v", err)
	}
	if !tp.LastActivityAt.Equal(wantActivity) {
		t.Fatalf("expected last_activity_at unchanged %s, got %s", wantActivity, tp.LastActivityAt)
	}
}

func TestMaterializeQueueBatchRejectsInvalidEntries(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	cases := []struct {
		name  string
		build func(t *testing.T, st *Store, topicID string, offset time.Duration) QueueEntry
	}{
		{"user-source", func(t *testing.T, st *Store, topicID string, offset time.Duration) QueueEntry {
			entry, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{
				TopicID: topicID, SourceType: QueueSourceUser, Content: "human", PendingTargets: []string{"claude"},
				Mode: "execute", CreatedAt: time.Now().UTC().Add(offset),
			})
			if err != nil {
				t.Fatalf("enqueue: %v", err)
			}
			return entry
		}},
		{"multi-target", func(t *testing.T, st *Store, topicID string, offset time.Duration) QueueEntry {
			entry, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{
				TopicID: topicID, SourceType: QueueSourceSystem, Content: "multi", PendingTargets: []string{"claude", "codex"},
				Mode: "execute", CreatedAt: time.Now().UTC().Add(offset),
			})
			if err != nil {
				t.Fatalf("enqueue: %v", err)
			}
			return entry
		}},
		{"materialized", func(t *testing.T, st *Store, topicID string, offset time.Duration) QueueEntry {
			entry, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{
				TopicID: topicID, SourceType: QueueSourceSystem, SourceMessageID: "msg-bound", Content: "bound",
				PendingTargets: []string{"claude"}, Mode: "execute", CreatedAt: time.Now().UTC().Add(offset),
			})
			if err != nil {
				t.Fatalf("enqueue: %v", err)
			}
			return entry
		}},
		{"non-execute-mode", func(t *testing.T, st *Store, topicID string, offset time.Duration) QueueEntry {
			entry, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{
				TopicID: topicID, SourceType: QueueSourceSystem, Content: "ideate", PendingTargets: []string{"claude"},
				Mode: "ideate", CreatedAt: time.Now().UTC().Add(offset),
			})
			if err != nil {
				t.Fatalf("enqueue: %v", err)
			}
			return entry
		}},
		{"critique", func(t *testing.T, st *Store, topicID string, offset time.Duration) QueueEntry {
			entry, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{
				TopicID: topicID, SourceType: QueueSourceSystem, Content: "critique", PendingTargets: []string{"claude"},
				Mode: "execute", Critique: true, CreatedAt: time.Now().UTC().Add(offset),
			})
			if err != nil {
				t.Fatalf("enqueue: %v", err)
			}
			return entry
		}},
		{"attachments", func(t *testing.T, st *Store, topicID string, offset time.Duration) QueueEntry {
			entry, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{
				TopicID: topicID, SourceType: QueueSourceSystem, Content: "att", PendingTargets: []string{"claude"},
				Mode: "execute", Attachments: []Attachment{{ID: "att-1", Name: "x.txt"}},
				CreatedAt: time.Now().UTC().Add(offset),
			})
			if err != nil {
				t.Fatalf("enqueue: %v", err)
			}
			return entry
		}},
		{"priority", func(t *testing.T, st *Store, topicID string, offset time.Duration) QueueEntry {
			entry, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{
				TopicID: topicID, SourceType: QueueSourceSystem, Content: "urgent", PendingTargets: []string{"claude"},
				Mode: "execute", Priority: 1, CreatedAt: time.Now().UTC().Add(offset),
			})
			if err != nil {
				t.Fatalf("enqueue: %v", err)
			}
			return entry
		}},
		{"then-notify", func(t *testing.T, st *Store, topicID string, offset time.Duration) QueueEntry {
			entry, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{
				TopicID: topicID, SourceType: QueueSourceSystem, Content: "then", PendingTargets: []string{"claude"},
				Mode: "execute", ThenNotify: "claude", CreatedAt: time.Now().UTC().Add(offset),
			})
			if err != nil {
				t.Fatalf("enqueue: %v", err)
			}
			return entry
		}},
		{"hop-depth", func(t *testing.T, st *Store, topicID string, offset time.Duration) QueueEntry {
			entry, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{
				TopicID: topicID, SourceType: QueueSourceSystem, Content: "hop", PendingTargets: []string{"claude"},
				Mode: "execute", HopDepth: 1, CreatedAt: time.Now().UTC().Add(offset),
			})
			if err != nil {
				t.Fatalf("enqueue: %v", err)
			}
			return entry
		}},
	}

	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			st, err := Open(filepath.Join(t.TempDir(), "batch-mismatch.db"))
			if err != nil {
				t.Fatalf("open store: %v", err)
			}
			defer st.Close()
			tp, err := st.CreateTopic(ctx, Topic{Title: "batch-mismatch-" + tc.name}, nil)
			if err != nil {
				t.Fatalf("create topic: %v", err)
			}
			topicBefore, _ := st.GetTopic(ctx, tp.ID)
			good := enqueueTestReturn(t, st, tp.ID, "return good", "claude", time.Millisecond)
			bad := tc.build(t, st, tp.ID, 2*time.Millisecond)
			before, _ := st.GetTopicQueueState(ctx, tp.ID)
			msg := Message{TopicID: tp.ID, Channel: ChannelPublic, SenderType: SenderSystem, Content: "combined", Status: StatusComplete}
			if _, _, err := st.MaterializeQueueBatch(ctx, tp.ID, []string{good.ID, bad.ID}, "claude", msg); !errors.Is(err, ErrQueueBatchConflict) {
				t.Fatalf("expected ErrQueueBatchConflict for %s, got %v", tc.name, err)
			}
			assertMaterializeRolledBack(t, st, tp.ID, before.Revision, topicBefore.LastActivityAt, 0, 2)
			after, _ := st.GetTopicQueueState(ctx, tp.ID)
			if len(after.Items) != 2 || after.Items[0].ID != before.Items[0].ID || after.Items[1].ID != before.Items[1].ID {
				t.Fatalf("queue order must stay intact: before=%+v after=%+v", before.Items, after.Items)
			}
		})
	}

	t.Run("empty-and-duplicate-ids", func(t *testing.T) {
		st, err := Open(filepath.Join(t.TempDir(), "batch-ids.db"))
		if err != nil {
			t.Fatalf("open store: %v", err)
		}
		defer st.Close()
		tp, _ := st.CreateTopic(ctx, Topic{Title: "batch-ids"}, nil)
		entry := enqueueTestReturn(t, st, tp.ID, "return only", "claude", time.Millisecond)
		msg := Message{TopicID: tp.ID, Channel: ChannelPublic, SenderType: SenderSystem, Content: "combined", Status: StatusComplete}
		if _, _, err := st.MaterializeQueueBatch(ctx, tp.ID, nil, "claude", msg); !errors.Is(err, ErrQueueBatchConflict) {
			t.Fatalf("empty IDs must conflict, got %v", err)
		}
		if _, _, err := st.MaterializeQueueBatch(ctx, tp.ID, []string{entry.ID, entry.ID}, "claude", msg); !errors.Is(err, ErrQueueBatchConflict) {
			t.Fatalf("duplicate IDs must conflict, got %v", err)
		}
		qs, _ := st.GetTopicQueueState(ctx, tp.ID)
		if len(qs.Items) != 1 {
			t.Fatalf("queue must remain intact, got %+v", qs.Items)
		}
	})
}

func TestMaterializeQueueBatchRollsBackOnMessageInsertFailure(t *testing.T) {
	t.Parallel()
	st, err := Open(filepath.Join(t.TempDir(), "queue-batch-rollback.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, Topic{Title: "batch-rollback"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	baseline, err := st.CreateMessage(ctx, Message{
		TopicID: tp.ID, Channel: ChannelPublic, SenderType: SenderUser, Content: "baseline", Status: StatusComplete,
	})
	if err != nil {
		t.Fatalf("create baseline message: %v", err)
	}
	topicBefore, _ := st.GetTopic(ctx, tp.ID)
	publicBefore := st.LatestVisiblePublicSeq(tp.ID)
	a := enqueueTestReturn(t, st, tp.ID, "return A", "claude", time.Millisecond)
	b := enqueueTestReturn(t, st, tp.ID, "return B", "claude", 2*time.Millisecond)
	before, _ := st.GetTopicQueueState(ctx, tp.ID)

	if _, err := st.db.ExecContext(ctx, `
		CREATE TRIGGER inject_message_insert_fail
		BEFORE INSERT ON messages
		WHEN NEW.content LIKE '%INJECT_FAIL%'
		BEGIN
			SELECT RAISE(ABORT, 'injected message insert failure');
		END`); err != nil {
		t.Fatalf("create failure trigger: %v", err)
	}

	msg := Message{TopicID: tp.ID, Channel: ChannelPublic, SenderType: SenderSystem, Content: "INJECT_FAIL combined", Status: StatusComplete}
	if _, _, err := st.MaterializeQueueBatch(ctx, tp.ID, []string{a.ID, b.ID}, "claude", msg); err == nil {
		t.Fatalf("expected injected insert failure")
	}

	qs, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || len(qs.Items) != 2 || qs.Revision != before.Revision || qs.Items[0].ID != a.ID || qs.Items[1].ID != b.ID {
		t.Fatalf("failed materialize must keep queue rows and revision intact, got %+v err=%v", qs, err)
	}
	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil || len(msgs) != 1 || msgs[0].ID != baseline.ID {
		t.Fatalf("failed materialize must not leave messages, got %+v err=%v", msgs, err)
	}
	if got := st.LatestVisiblePublicSeq(tp.ID); got != publicBefore {
		t.Fatalf("failed materialize must not advance public max seq: before=%d after=%d", publicBefore, got)
	}
	topicAfter, _ := st.GetTopic(ctx, tp.ID)
	if !topicAfter.LastActivityAt.Equal(topicBefore.LastActivityAt) {
		t.Fatalf("failed materialize must not touch last_activity_at: before=%s after=%s", topicBefore.LastActivityAt, topicAfter.LastActivityAt)
	}

	if _, err := st.db.ExecContext(ctx, `DROP TRIGGER inject_message_insert_fail`); err != nil {
		t.Fatalf("drop trigger: %v", err)
	}
	created, rev, err := st.MaterializeQueueBatch(ctx, tp.ID, []string{a.ID, b.ID}, "claude", msg)
	if err != nil || rev != before.Revision+1 || created.ID == "" {
		t.Fatalf("materialize should succeed after trigger removal: created=%+v rev=%d err=%v", created, rev, err)
	}
}
