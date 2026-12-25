package store

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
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

func ptrInt(v int) *int { return &v }

func TestCompactQueueEntriesBatchAtomicSuccess(t *testing.T) {
	t.Parallel()
	st, err := Open(filepath.Join(t.TempDir(), "compact-ok.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, Topic{Title: "compact-ok"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	baseline, err := st.CreateMessage(ctx, Message{TopicID: tp.ID, Channel: ChannelPublic, SenderType: SenderUser, Content: "baseline", Status: StatusComplete})
	if err != nil {
		t.Fatalf("create baseline message: %v", err)
	}
	topicBefore, _ := st.GetTopic(ctx, tp.ID)
	publicBefore := st.LatestVisiblePublicSeq(tp.ID)

	base := time.Now().UTC().Add(time.Hour)
	a, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{
		TopicID: tp.ID, SourceType: QueueSourceSystem, SenderName: "首行发件人", Content: "return A",
		PendingTargets: []string{"claude"}, Mode: "execute", ManualPosition: ptrInt(0), CreatedAt: base,
	})
	if err != nil {
		t.Fatalf("enqueue A: %v", err)
	}
	b, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{
		TopicID: tp.ID, SourceType: QueueSourceSystem, SenderName: "第二行", Content: "return B",
		PendingTargets: []string{"claude"}, Mode: "execute", ManualPosition: ptrInt(1), CreatedAt: base.Add(time.Second),
	})
	if err != nil {
		t.Fatalf("enqueue B: %v", err)
	}
	c, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{
		TopicID: tp.ID, SourceType: QueueSourceSystem, SenderName: "第三行", Content: "return C",
		PendingTargets: []string{"claude"}, Mode: "execute", ManualPosition: ptrInt(2), CreatedAt: base.Add(2 * time.Second),
	})
	if err != nil {
		t.Fatalf("enqueue C: %v", err)
	}
	before, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || len(before.Items) != 3 || before.Items[0].ID != a.ID || before.Items[1].ID != b.ID || before.Items[2].ID != c.ID {
		t.Fatalf("unexpected initial queue: %+v err=%v", before, err)
	}

	out, rev, err := st.CompactQueueEntriesBatch(ctx, tp.ID, before.Revision, []string{a.ID, b.ID, c.ID}, "claude", QueueEntry{
		Content:     "combined A+B+C",
		HandoffGoal: "goal A\n\ngoal B\n\ngoal C",
		RoutingNote: "子话题回传汇总",
	})
	if err != nil {
		t.Fatalf("CompactQueueEntriesBatch: %v", err)
	}
	if rev != before.Revision+1 {
		t.Fatalf("expected revision +1 (%d), got %d", before.Revision+1, rev)
	}
	if !strings.HasPrefix(out.ID, "q_") || out.ID == a.ID || out.ID == b.ID || out.ID == c.ID {
		t.Fatalf("carrier must receive a brand-new id, got %q", out.ID)
	}
	if out.Content != "combined A+B+C" || out.HandoffGoal != "goal A\n\ngoal B\n\ngoal C" || out.RoutingNote != "子话题回传汇总" {
		t.Fatalf("unexpected carrier content: %+v", out)
	}
	if out.SenderName != "首行发件人" {
		t.Fatalf("empty compacted sender must fall back to first row sender, got %q", out.SenderName)
	}
	if len(out.PendingTargets) != 1 || out.PendingTargets[0] != "claude" || out.Mode != "execute" || out.SourceType != QueueSourceSystem || out.SourceMessageID != "" {
		t.Fatalf("unexpected carrier routing fields: %+v", out)
	}
	if out.Priority != 0 || out.Critique || out.HopDepth != 0 || out.ThenNotify != "" || len(out.Attachments) != 0 {
		t.Fatalf("carrier must keep zero-value semantics: %+v", out)
	}
	if out.ManualPosition == nil || *out.ManualPosition != 0 {
		t.Fatalf("carrier must preserve first row manual_position, got %v", out.ManualPosition)
	}
	if !out.CreatedAt.Equal(before.Items[0].CreatedAt) {
		t.Fatalf("carrier must preserve first row created_at: want %s got %s", before.Items[0].CreatedAt, out.CreatedAt)
	}

	after, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || len(after.Items) != 1 || after.Items[0].ID != out.ID || after.Revision != before.Revision+1 {
		t.Fatalf("expected single compacted queue row, got %+v err=%v", after, err)
	}
	for _, oldID := range []string{a.ID, b.ID, c.ID} {
		if _, err := st.GetQueueEntry(ctx, tp.ID, oldID); !errors.Is(err, ErrNotFound) {
			t.Fatalf("old entry %s must be gone, got %v", oldID, err)
		}
	}
	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil || len(msgs) != 1 || msgs[0].ID != baseline.ID {
		t.Fatalf("compaction must not touch messages, got %+v err=%v", msgs, err)
	}
	if got := st.LatestVisiblePublicSeq(tp.ID); got != publicBefore {
		t.Fatalf("compaction must not advance public max seq: before=%d after=%d", publicBefore, got)
	}
	topicAfter, _ := st.GetTopic(ctx, tp.ID)
	if !topicAfter.LastActivityAt.Equal(topicBefore.LastActivityAt) {
		t.Fatalf("compaction must not touch last_activity_at: before=%s after=%s", topicBefore.LastActivityAt, topicAfter.LastActivityAt)
	}
}

func TestCompactQueueEntriesBatchValidationAndRollback(t *testing.T) {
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
			st, err := Open(filepath.Join(t.TempDir(), "compact-invalid.db"))
			if err != nil {
				t.Fatalf("open store: %v", err)
			}
			defer st.Close()
			tp, _ := st.CreateTopic(ctx, Topic{Title: "compact-invalid-" + tc.name}, nil)
			topicBefore, _ := st.GetTopic(ctx, tp.ID)
			good := enqueueTestReturn(t, st, tp.ID, "return good", "claude", time.Millisecond)
			bad := tc.build(t, st, tp.ID, 2*time.Millisecond)
			before, _ := st.GetTopicQueueState(ctx, tp.ID)
			_, _, err = st.CompactQueueEntriesBatch(ctx, tp.ID, before.Revision, []string{good.ID, bad.ID}, "claude", QueueEntry{
				Content: "combined", RoutingNote: "子话题回传汇总",
			})
			if !errors.Is(err, ErrQueueBatchConflict) {
				t.Fatalf("expected ErrQueueBatchConflict for %s, got %v", tc.name, err)
			}
			assertCompactRolledBack(t, st, tp.ID, before, topicBefore.LastActivityAt)
		})
	}

	t.Run("wrong-target-arg", func(t *testing.T) {
		st, _ := Open(filepath.Join(t.TempDir(), "compact-target.db"))
		defer st.Close()
		tp, _ := st.CreateTopic(ctx, Topic{Title: "compact-target"}, nil)
		topicBefore, _ := st.GetTopic(ctx, tp.ID)
		a := enqueueTestReturn(t, st, tp.ID, "A", "claude", time.Millisecond)
		b := enqueueTestReturn(t, st, tp.ID, "B", "claude", 2*time.Millisecond)
		before, _ := st.GetTopicQueueState(ctx, tp.ID)
		_, _, err := st.CompactQueueEntriesBatch(ctx, tp.ID, before.Revision, []string{a.ID, b.ID}, "codex", QueueEntry{Content: "combined"})
		if !errors.Is(err, ErrQueueBatchConflict) {
			t.Fatalf("expected ErrQueueBatchConflict for wrong target, got %v", err)
		}
		assertCompactRolledBack(t, st, tp.ID, before, topicBefore.LastActivityAt)
	})

	t.Run("missing-entry", func(t *testing.T) {
		st, _ := Open(filepath.Join(t.TempDir(), "compact-missing.db"))
		defer st.Close()
		tp, _ := st.CreateTopic(ctx, Topic{Title: "compact-missing"}, nil)
		topicBefore, _ := st.GetTopic(ctx, tp.ID)
		a := enqueueTestReturn(t, st, tp.ID, "A", "claude", time.Millisecond)
		b := enqueueTestReturn(t, st, tp.ID, "B", "claude", 2*time.Millisecond)
		before, _ := st.GetTopicQueueState(ctx, tp.ID)
		_, _, err := st.CompactQueueEntriesBatch(ctx, tp.ID, before.Revision, []string{a.ID, "q_missing", b.ID}, "claude", QueueEntry{Content: "combined"})
		if !errors.Is(err, ErrNotFound) {
			t.Fatalf("expected ErrNotFound for missing entry, got %v", err)
		}
		assertCompactRolledBack(t, st, tp.ID, before, topicBefore.LastActivityAt)
	})

	t.Run("bad-ids", func(t *testing.T) {
		st, _ := Open(filepath.Join(t.TempDir(), "compact-ids.db"))
		defer st.Close()
		tp, _ := st.CreateTopic(ctx, Topic{Title: "compact-ids"}, nil)
		a := enqueueTestReturn(t, st, tp.ID, "A", "claude", time.Millisecond)
		b := enqueueTestReturn(t, st, tp.ID, "B", "claude", 2*time.Millisecond)
		before, _ := st.GetTopicQueueState(ctx, tp.ID)
		for _, ids := range [][]string{{a.ID}, {}, {"", a.ID}, {a.ID, a.ID}, {a.ID, b.ID, a.ID}} {
			if _, _, err := st.CompactQueueEntriesBatch(ctx, tp.ID, before.Revision, ids, "claude", QueueEntry{Content: "combined"}); !errors.Is(err, ErrQueueBatchConflict) {
				t.Fatalf("expected ErrQueueBatchConflict for ids %v, got %v", ids, err)
			}
		}
		after, _ := st.GetTopicQueueState(ctx, tp.ID)
		if len(after.Items) != 2 || after.Revision != before.Revision {
			t.Fatalf("bad ids must not touch queue, got %+v", after)
		}
	})

	t.Run("revision-conflict", func(t *testing.T) {
		st, _ := Open(filepath.Join(t.TempDir(), "compact-rev.db"))
		defer st.Close()
		tp, _ := st.CreateTopic(ctx, Topic{Title: "compact-rev"}, nil)
		topicBefore, _ := st.GetTopic(ctx, tp.ID)
		a := enqueueTestReturn(t, st, tp.ID, "A", "claude", time.Millisecond)
		b := enqueueTestReturn(t, st, tp.ID, "B", "claude", 2*time.Millisecond)
		before, _ := st.GetTopicQueueState(ctx, tp.ID)
		_, _, err := st.CompactQueueEntriesBatch(ctx, tp.ID, before.Revision+5, []string{a.ID, b.ID}, "claude", QueueEntry{Content: "combined"})
		if !errors.Is(err, ErrQueueRevisionConflict) {
			t.Fatalf("expected ErrQueueRevisionConflict for stale revision, got %v", err)
		}
		assertCompactRolledBack(t, st, tp.ID, before, topicBefore.LastActivityAt)
	})

	t.Run("paused-topic", func(t *testing.T) {
		st, _ := Open(filepath.Join(t.TempDir(), "compact-paused.db"))
		defer st.Close()
		tp, _ := st.CreateTopic(ctx, Topic{Title: "compact-paused"}, nil)
		topicBefore, _ := st.GetTopic(ctx, tp.ID)
		a := enqueueTestReturn(t, st, tp.ID, "A", "claude", time.Millisecond)
		b := enqueueTestReturn(t, st, tp.ID, "B", "claude", 2*time.Millisecond)
		if _, err := st.SetTopicQueuePaused(ctx, tp.ID, true, "paused"); err != nil {
			t.Fatalf("pause topic: %v", err)
		}
		before, _ := st.GetTopicQueueState(ctx, tp.ID)
		_, _, err := st.CompactQueueEntriesBatch(ctx, tp.ID, before.Revision, []string{a.ID, b.ID}, "claude", QueueEntry{Content: "combined"})
		if !errors.Is(err, ErrQueueRevisionConflict) {
			t.Fatalf("expected ErrQueueRevisionConflict for paused topic, got %v", err)
		}
		after, _ := st.GetTopicQueueState(ctx, tp.ID)
		if !after.Paused || len(after.Items) != 2 || after.Revision != before.Revision {
			t.Fatalf("paused conflict must preserve queue, got %+v", after)
		}
		topicAfter, _ := st.GetTopic(ctx, tp.ID)
		if !topicAfter.LastActivityAt.Equal(topicBefore.LastActivityAt) {
			t.Fatalf("paused conflict must not touch last_activity_at")
		}
	})
}

func assertCompactRolledBack(t *testing.T, st *Store, topicID string, before TopicQueueState, wantActivity time.Time) {
	t.Helper()
	ctx := context.Background()
	qs, err := st.GetTopicQueueState(ctx, topicID)
	if err != nil || len(qs.Items) != len(before.Items) || qs.Revision != before.Revision {
		t.Fatalf("expected rolled-back queue rev=%d items=%d, got rev=%d items=%d err=%v", before.Revision, len(before.Items), qs.Revision, len(qs.Items), err)
	}
	for i := range before.Items {
		if qs.Items[i].ID != before.Items[i].ID {
			t.Fatalf("queue row %d changed: before=%s after=%s", i, before.Items[i].ID, qs.Items[i].ID)
		}
	}
	msgs, _ := st.ListMessages(ctx, topicID, 0)
	if len(msgs) != 0 {
		t.Fatalf("compaction failure must not create messages, got %+v", msgs)
	}
	tp, _ := st.GetTopic(ctx, topicID)
	if !tp.LastActivityAt.Equal(wantActivity) {
		t.Fatalf("compaction failure must not touch last_activity_at: before=%s after=%s", wantActivity, tp.LastActivityAt)
	}
}
