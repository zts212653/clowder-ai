package store

import (
	"context"
	"path/filepath"
	"testing"
)

func assertFTSIntegrity(t *testing.T, st *Store) {
	t.Helper()
	if _, err := st.db.Exec(`INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')`); err != nil {
		t.Fatalf("messages_fts integrity-check failed: %v", err)
	}
}

func totalDBChanges(t *testing.T, st *Store) int64 {
	t.Helper()
	var n int64
	if err := st.db.QueryRow(`SELECT total_changes()`).Scan(&n); err != nil {
		t.Fatalf("select total_changes(): %v", err)
	}
	return n
}

func ftsMatchCount(t *testing.T, st *Store, token string) int {
	t.Helper()
	var n int
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM messages_fts WHERE messages_fts MATCH ?`, `"`+token+`"`).Scan(&n); err != nil {
		t.Fatalf("fts match %q: %v", token, err)
	}
	return n
}

func TestFTSStreamingProgressZeroIndexWrites(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "fts-streaming.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer st.Close()

	tp, err := st.CreateTopic(ctx, Topic{Title: "FTS 流式零写放大"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	msg, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		SenderName: "Claude",
		AgentID:    "claude",
		Content:    "",
		Status:     StatusStreaming,
	})
	if err != nil {
		t.Fatalf("create streaming message: %v", err)
	}

	// Each UpdateStreamingProgress must touch ONLY the messages row (total_changes delta == 1),
	// triggering zero writes into messages_fts shadow tables.
	chunks := []string{
		"流式第一段内容 stream-alpha-111",
		"流式第一段内容 stream-alpha-111 第二段 stream-beta-222",
		"流式第一段内容 stream-alpha-111 第二段 stream-beta-222 第三段 stream-gamma-333",
	}
	for i, content := range chunks {
		before := totalDBChanges(t, st)
		if err := st.UpdateStreamingProgress(ctx, msg.ID, StreamingProgress{Content: new(content), Thinking: new("思考中")}); err != nil {
			t.Fatalf("UpdateStreamingProgress[%d]: %v", i, err)
		}
		delta := totalDBChanges(t, st) - before
		if delta != 1 {
			t.Fatalf("UpdateStreamingProgress[%d] caused %d SQLite row changes (want exactly 1; FTS trigger must not fire while streaming)", i, delta)
		}
	}

	if got := ftsMatchCount(t, st, "stream-gamma-333"); got != 0 {
		t.Fatalf("streaming message must not be indexed in messages_fts before finalization, got %d hits", got)
	}
	// Short 1-2 rune LIKE search must also exclude streaming drafts to stay consistent with FTS5.
	for _, q := range []string{"流", "流式", "流式第"} {
		res, err := st.Search(ctx, SearchOptions{Query: q})
		if err != nil {
			t.Fatalf("search %q while streaming: %v", q, err)
		}
		if len(res.Messages) != 0 {
			t.Fatalf("search %q while streaming must return 0 message hits, got %+v", q, res.Messages)
		}
	}
	assertFTSIntegrity(t, st)

	// Finalize transitions streaming -> complete and indexes the final content once.
	msg.Content = chunks[len(chunks)-1]
	msg.Status = StatusComplete
	if _, err := st.FinalizeMessage(ctx, msg); err != nil {
		t.Fatalf("FinalizeMessage: %v", err)
	}
	if got := ftsMatchCount(t, st, "stream-gamma-333"); got != 1 {
		t.Fatalf("finalized message must be indexed in messages_fts, got %d hits", got)
	}
	for _, q := range []string{"流", "流式", "流式第"} {
		res, err := st.Search(ctx, SearchOptions{Query: q})
		if err != nil || len(res.Messages) != 1 || res.Messages[0].MessageID != msg.ID {
			t.Fatalf("search %q after finalize expected msg %s, got res=%+v err=%v", q, msg.ID, res.Messages, err)
		}
	}
	assertFTSIntegrity(t, st)
}

func TestFTSLegacyDBMigrationCleansStreamingAndRebuildsTriggers(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "fts-legacy.db")

	// Bootstrap DB, then downgrade triggers to the legacy unconditional DDL.
	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("open initial: %v", err)
	}
	tp, err := st.CreateTopic(ctx, Topic{Title: "旧库 FTS 迁移"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	legacyDDL := `
DROP TRIGGER IF EXISTS messages_fts_ai;
DROP TRIGGER IF EXISTS messages_fts_ad;
DROP TRIGGER IF EXISTS messages_fts_au;

CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages BEGIN
	INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
END;
CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN
	INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
END;
CREATE TRIGGER messages_fts_au AFTER UPDATE OF content ON messages BEGIN
	INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
	INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
END;
`
	if _, err := st.db.ExecContext(ctx, legacyDDL); err != nil {
		t.Fatalf("install legacy triggers: %v", err)
	}

	completeMsg, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		SenderType: SenderUser,
		Content:    "历史已完成消息 legacy-complete-token-888",
		Status:     StatusComplete,
	})
	if err != nil {
		t.Fatalf("create complete: %v", err)
	}
	streamMsg, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		SenderType: SenderAgent,
		AgentID:    "claude",
		Content:    "历史残留流式消息 legacy-streaming-token-999",
		Status:     StatusStreaming,
	})
	if err != nil {
		t.Fatalf("create legacy streaming: %v", err)
	}
	// Under legacy triggers, streaming row WAS indexed into messages_fts.
	if got := ftsMatchCount(t, st, "legacy-streaming-token-999"); got != 1 {
		t.Fatalf("expected legacy trigger to index streaming row before migration, got %d", got)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("close legacy db: %v", err)
	}

	// Re-open with new migration: must rebuild triggers & prune legacy streaming entry in a tx.
	st2, err := Open(dbPath)
	if err != nil {
		t.Fatalf("reopen migrated db: %v", err)
	}
	defer st2.Close()

	assertFTSIntegrity(t, st2)
	if got := ftsMatchCount(t, st2, "legacy-streaming-token-999"); got != 0 {
		t.Fatalf("expected legacy streaming row pruned from messages_fts after migration, got %d", got)
	}
	if got := ftsMatchCount(t, st2, "legacy-complete-token-888"); got != 1 {
		t.Fatalf("expected legacy complete message %s still indexed, got %d", completeMsg.ID, got)
	}

	// Further UpdateStreamingProgress on the legacy streaming message must cause zero FTS writes.
	before := totalDBChanges(t, st2)
	if err := st2.UpdateStreamingProgress(ctx, streamMsg.ID, StreamingProgress{Content: new("历史残留流式消息 legacy-streaming-token-999 续写")}); err != nil {
		t.Fatalf("UpdateStreamingProgress after migration: %v", err)
	}
	if delta := totalDBChanges(t, st2) - before; delta != 1 {
		t.Fatalf("expected total_changes delta=1 after migration, got %d", delta)
	}

	// Status-only crash recovery (MarkInterruptedStreamingMessages) must index the recovered row!
	if _, err := st2.MarkInterruptedStreamingMessages(ctx); err != nil {
		t.Fatalf("MarkInterruptedStreamingMessages: %v", err)
	}
	if got := ftsMatchCount(t, st2, "legacy-streaming-token-999"); got != 1 {
		t.Fatalf("expected status-only recovery to index recovered message, got %d", got)
	}
	assertFTSIntegrity(t, st2)

	// Reopening an already-migrated DB must remain a clean no-op with intact search.
	if err := st2.Close(); err != nil {
		t.Fatalf("close migrated db: %v", err)
	}
	st3, err := Open(dbPath)
	if err != nil {
		t.Fatalf("third open: %v", err)
	}
	defer st3.Close()
	assertFTSIntegrity(t, st3)
	if got := ftsMatchCount(t, st3, "legacy-streaming-token-999"); got != 1 {
		t.Fatalf("expected recovered message still searchable after restart, got %d", got)
	}
}

func TestFTSFullLifecycleConsistency(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "fts-lifecycle.db")
	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	tp, err := st.CreateTopic(ctx, Topic{Title: "全生命周期搜索一致性"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	mustSearch := func(s *Store, query string, wantID string) {
		t.Helper()
		res, sErr := s.Search(ctx, SearchOptions{Query: query})
		if sErr != nil {
			t.Fatalf("search %q: %v", query, sErr)
		}
		if wantID == "" {
			if len(res.Messages) != 0 {
				t.Fatalf("search %q: expected 0 hits, got %+v", query, res.Messages)
			}
			return
		}
		for _, h := range res.Messages {
			if h.MessageID == wantID {
				return
			}
		}
		t.Fatalf("search %q: expected hit %s, got %+v", query, wantID, res.Messages)
	}

	// 1. Streaming -> Finalize(complete)
	mComplete, _ := st.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderAgent, AgentID: "claude", Status: StatusStreaming})
	_ = st.UpdateStreamingProgress(ctx, mComplete.ID, StreamingProgress{Content: new("progress-complete-111")})
	mustSearch(st, "progress-complete-111", "")
	mComplete.Content = "final-complete-111"
	mComplete.Status = StatusComplete
	if _, err := st.FinalizeMessage(ctx, mComplete); err != nil {
		t.Fatalf("finalize complete: %v", err)
	}
	mustSearch(st, "final-complete-111", mComplete.ID)

	// 2. Streaming -> Finalize(error)
	mErr, _ := st.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderAgent, AgentID: "claude", Status: StatusStreaming})
	_ = st.UpdateStreamingProgress(ctx, mErr.ID, StreamingProgress{Content: new("partial-error-222")})
	mErr.Content = "final-error-222"
	mErr.Status = StatusError
	if _, err := st.FinalizeMessage(ctx, mErr); err != nil {
		t.Fatalf("finalize error: %v", err)
	}
	mustSearch(st, "final-error-222", mErr.ID)

	// 3. Streaming -> SealMessageSegment
	mSeal, _ := st.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderAgent, AgentID: "claude", Status: StatusStreaming})
	mSeal.Content = "sealed-segment-333"
	if _, err := st.SealMessageSegment(ctx, mSeal); err != nil {
		t.Fatalf("seal segment: %v", err)
	}
	mustSearch(st, "sealed-segment-333", mSeal.ID)

	// 4. Streaming -> UpdateStreamingProgress -> MarkSpecificStreamingMessagesInterrupted (status-only UPDATE)
	mSpec, _ := st.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderAgent, AgentID: "codex", Status: StatusStreaming})
	_ = st.UpdateStreamingProgress(ctx, mSpec.ID, StreamingProgress{Content: new("interrupted-specific-444")})
	mustSearch(st, "interrupted-specific-444", "")
	st.MarkSpecificStreamingMessagesInterrupted(ctx, []InterruptedSlot{{TopicID: tp.ID, AgentID: "codex", MessageID: mSpec.ID}})
	mustSearch(st, "interrupted-specific-444", mSpec.ID)

	// 5. UpdateMessage edits completed content & removes old term
	mComplete.Content = "edited-complete-555"
	if err := st.UpdateMessage(ctx, mComplete); err != nil {
		t.Fatalf("update message: %v", err)
	}
	mustSearch(st, "final-complete-111", "")
	mustSearch(st, "edited-complete-555", mComplete.ID)

	// 6. Delete streaming message (never indexed) + delete completed message (indexed)
	mDelStream, _ := st.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderAgent, AgentID: "claude", Status: StatusStreaming})
	_ = st.UpdateStreamingProgress(ctx, mDelStream.ID, StreamingProgress{Content: new("deleted-streaming-666")})
	if err := st.DeleteMessage(ctx, mDelStream.ID); err != nil {
		t.Fatalf("delete streaming message: %v", err)
	}
	if err := st.DeleteMessage(ctx, mSeal.ID); err != nil {
		t.Fatalf("delete sealed message: %v", err)
	}
	mustSearch(st, "sealed-segment-333", "")
	assertFTSIntegrity(t, st)

	// 7. Reopen DB after restart: all finalized/error/interrupted messages remain searchable.
	if err := st.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	reopened, err := Open(dbPath)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer reopened.Close()

	assertFTSIntegrity(t, reopened)
	mustSearch(reopened, "edited-complete-555", mComplete.ID)
	mustSearch(reopened, "final-error-222", mErr.ID)
	mustSearch(reopened, "interrupted-specific-444", mSpec.ID)
	mustSearch(reopened, "sealed-segment-333", "")
	mustSearch(reopened, "deleted-streaming-666", "")
}

func TestOpenReadOnlyLegacyDBWithoutStreamRevColumn(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "legacy-no-stream-rev.db")
	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	tp, err := st.CreateTopic(ctx, Topic{Title: "未迁移旧库只读兼容"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	msg, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		SenderType: SenderAgent,
		AgentID:    "claude",
		Content:    "AB",
		Status:     StatusComplete,
	})
	if err != nil {
		t.Fatalf("create message: %v", err)
	}
	// Simulate an unmigrated legacy database created before stream_rev existed.
	if _, err := st.db.ExecContext(ctx, `ALTER TABLE messages DROP COLUMN stream_rev`); err != nil {
		t.Fatalf("drop stream_rev: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	ro, err := OpenReadOnly(dbPath)
	if err != nil {
		t.Fatalf("OpenReadOnly: %v", err)
	}
	defer ro.Close()

	msgs, err := ro.ListMessages(ctx, tp.ID, 0)
	if err != nil || len(msgs) != 1 || msgs[0].Content != "AB" {
		t.Fatalf("ListMessages on legacy read-only db: msgs=%+v err=%v", msgs, err)
	}
	got, err := ro.GetMessage(ctx, msg.ID)
	if err != nil || got.Content != "AB" {
		t.Fatalf("GetMessage on legacy read-only db: got=%+v err=%v", got, err)
	}
	recent, err := ro.ListRecentMessages(ctx, tp.ID, 10)
	if err != nil || len(recent) != 1 || recent[0].Content != "AB" {
		t.Fatalf("ListRecentMessages on legacy read-only db: recent=%+v err=%v", recent, err)
	}
}
