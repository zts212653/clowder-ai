package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func buildLargeToolCallEvents(calls int) []ToolEvent {
	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	bigIn := strings.Repeat("func processLine() { /* 中文测试🚀 */ }\n", 180)
	bigOut := strings.Repeat("build output line 中文诊断\n", 260)
	events := make([]ToolEvent, 0, calls*2+2)
	events = append(events, ToolEvent{ID: "think-1", Type: "thinking", ToolName: "Thinking", Output: strings.Repeat("深度推理。", 80), Status: "ok", Timestamp: now})
	for i := 0; i < calls; i++ {
		id := fmt.Sprintf("call-%03d", i)
		events = append(events,
			ToolEvent{ID: id, Type: "tool_use", ToolName: "write_file", Input: bigIn, Status: "ok", Timestamp: now.Add(time.Duration(i*2) * time.Second)},
			ToolEvent{ID: id, Type: "tool_result", ToolName: "write_file", Output: bigOut, Status: "ok", Timestamp: now.Add(time.Duration(i*2+1) * time.Second)},
		)
		if i == calls/2 {
			events = append(events, ToolEvent{ID: "steer-mid", Type: "steer", ToolName: "steer", Input: "人类", Output: "别忘了检查边界用例", RefMessageID: "msg-steer-1", Timestamp: now})
		}
	}
	return events
}

func assertCompactedValid(t *testing.T, compacted []ToolEvent, wantSteer bool) []byte {
	t.Helper()
	raw, err := json.Marshal(compacted)
	if err != nil {
		t.Fatalf("marshal compacted: %v", err)
	}
	if len(raw) > MaxPersistedToolEventsBytes || !utf8.Valid(raw) {
		t.Fatalf("invalid compacted payload: len=%d cap=%d utf8=%v", len(raw), MaxPersistedToolEventsBytes, utf8.Valid(raw))
	}
	if wantSteer {
		found := false
		for _, ev := range compacted {
			if ev.Type == "steer" && ev.ID == "steer-mid" && ev.Output == "别忘了检查边界用例" {
				found = true
			}
		}
		if !found {
			t.Fatalf("steer event lost during compaction")
		}
	}
	return raw
}

func TestToolEventsBudgetBoundsCallsAndPreservesCore(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "budget.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	tp, err := st.CreateTopic(ctx, Topic{Title: "工具轨迹上限"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	// 1. 300 large calls (>4MB raw): strict <= 96KB, valid JSON/UTF-8, steer preserved, idempotent.
	events300 := buildLargeToolCallEvents(300)
	compacted := CompactToolEventsForStorage(events300, MaxPersistedToolEventsBytes)
	raw300 := assertCompactedValid(t, compacted, true)
	againRaw, _ := json.Marshal(CompactToolEventsForStorage(compacted, MaxPersistedToolEventsBytes))
	if string(againRaw) != string(raw300) {
		t.Fatalf("compaction must be idempotent")
	}

	// 2. Streaming progress + FinalizeMessage enforce DB ceiling without touching content/thinking.
	wantContent, wantThinking := "已完成 300 步修改。", strings.Repeat("完整思考链条无损保留。", 80)
	msg, err := st.CreateMessage(ctx, Message{TopicID: tp.ID, Channel: ChannelPublic, SenderType: SenderAgent, AgentID: "antigravity", Status: StatusStreaming})
	if err != nil {
		t.Fatalf("create message: %v", err)
	}
	if err := st.UpdateStreamingProgress(ctx, msg.ID, StreamingProgress{Content: new(wantContent), Thinking: new(wantThinking), ToolEvents: &events300, StreamRev: 10}); err != nil {
		t.Fatalf("UpdateStreamingProgress: %v", err)
	}
	var colLen int
	if err := st.db.QueryRowContext(ctx, `SELECT length(CAST(tool_events_json AS BLOB)) FROM messages WHERE id = ?`, msg.ID).Scan(&colLen); err != nil || colLen > MaxPersistedToolEventsBytes {
		t.Fatalf("streaming tool_events_json exceeded cap: len=%d err=%v", colLen, err)
	}
	msg.Content, msg.Thinking, msg.ToolEvents, msg.Status = wantContent, wantThinking, events300, StatusComplete
	if _, err := st.FinalizeMessage(ctx, msg); err != nil {
		t.Fatalf("FinalizeMessage: %v", err)
	}
	if err := st.db.QueryRowContext(ctx, `SELECT length(CAST(tool_events_json AS BLOB)) FROM messages WHERE id = ?`, msg.ID).Scan(&colLen); err != nil || colLen > MaxPersistedToolEventsBytes {
		t.Fatalf("final tool_events_json exceeded cap: len=%d err=%v", colLen, err)
	}
	reloaded, err := st.GetMessage(ctx, msg.ID)
	if err != nil || reloaded.Content != wantContent || reloaded.Thinking != wantThinking || len(reloaded.ToolEvents) == 0 {
		t.Fatalf("finalize corrupted content/thinking/tools: err=%v content=%q thinkingLen=%d tools=%d", err, reloaded.Content, len(reloaded.Thinking), len(reloaded.ToolEvents))
	}

	// 3. Extreme call count (800 calls = 1602 events): drops oldest middle events, keeps head/tail/steer.
	compacted800 := CompactToolEventsForStorage(buildLargeToolCallEvents(800), MaxPersistedToolEventsBytes)
	assertCompactedValid(t, compacted800, true)
	if compacted800[0].ID != "think-1" || compacted800[len(compacted800)-1].ID != "call-799" {
		t.Fatalf("expected head and tail preserved under extreme drop, got head=%q tail=%q", compacted800[0].ID, compacted800[len(compacted800)-1].ID)
	}
	if tiny := CompactToolEventsForStorage(events300, 128); len(marshalToolEventsJSON(tiny)) > 128 {
		t.Fatalf("tiny custom budget violated")
	}
}

func TestCompactOversizedToolEventsMigrationAndZombieTablesCleanup(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "legacy-bloat.db")
	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	tp, _ := st.CreateTopic(ctx, Topic{Title: "存量瘦身"}, nil)
	doneMsg, _ := st.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderAgent, AgentID: "antigravity", Content: "历史正文UniqueSearchToken", Thinking: "完整思考", Status: StatusComplete})
	streamMsg, _ := st.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderAgent, AgentID: "antigravity", Content: "进行中", Status: StatusStreaming})
	_ = st.Close()

	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	hugeRaw, _ := json.Marshal(buildLargeToolCallEvents(60))
	_, _ = rawDB.ExecContext(ctx, `UPDATE messages SET tool_events_json = ? WHERE id IN (?, ?)`, string(hugeRaw), doneMsg.ID, streamMsg.ID)
	_, _ = rawDB.ExecContext(ctx, `DELETE FROM settings WHERE key = ?`, settingToolEventsCompactedV1)
	for _, ddl := range []string{`CREATE TABLE checklist_items (id TEXT PRIMARY KEY)`, `CREATE TABLE topic_tags (topic_id TEXT, tag TEXT)`, `CREATE TABLE memories (id TEXT PRIMARY KEY)`} {
		_, _ = rawDB.ExecContext(ctx, ddl)
	}
	_ = rawDB.Close()

	st2, err := Open(dbPath)
	if err != nil {
		t.Fatalf("reopen store: %v", err)
	}
	defer st2.Close()

	var doneLen, streamLen int
	_ = st2.db.QueryRowContext(ctx, `SELECT length(CAST(tool_events_json AS BLOB)) FROM messages WHERE id = ?`, doneMsg.ID).Scan(&doneLen)
	_ = st2.db.QueryRowContext(ctx, `SELECT length(CAST(tool_events_json AS BLOB)) FROM messages WHERE id = ?`, streamMsg.ID).Scan(&streamLen)
	if doneLen > MaxPersistedToolEventsBytes || streamLen != len(hugeRaw) {
		t.Fatalf("unexpected migration lengths: done=%d (cap=%d) stream=%d (want=%d)", doneLen, MaxPersistedToolEventsBytes, streamLen, len(hugeRaw))
	}
	if m, err := st2.GetMessage(ctx, doneMsg.ID); err != nil || m.Content != "历史正文UniqueSearchToken" || m.Thinking != "完整思考" {
		t.Fatalf("migration altered content/thinking: err=%v msg=%+v", err, m)
	}
	if res, err := st2.Search(ctx, SearchOptions{Query: "UniqueSearchToken", Limit: 5}); err != nil || len(res.Messages) != 1 {
		t.Fatalf("FTS broken after migration: err=%v hits=%d", err, len(res.Messages))
	}
	for _, zombie := range []string{"checklist_items", "topic_tags", "memories"} {
		var exists int
		_ = st2.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?)`, zombie).Scan(&exists)
		if exists != 0 {
			t.Fatalf("zombie table %s not dropped", zombie)
		}
	}
}

func TestTimeSeriesRetentionPruning(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "retention.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	base := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	for day := 120; day >= 0; day-- {
		if err := st.InsertQuotaSnapshot(ctx, QuotaSnapshot{
			Provider: "codex", Account: "acct@example.com", WindowName: "7 天",
			UsedPercent: float64(day % 100), RecordedAt: base.Add(-time.Duration(day) * 24 * time.Hour),
		}, 5*time.Minute); err != nil {
			t.Fatalf("insert day -%d: %v", day, err)
		}
	}
	remaining, err := st.ListQuotaSnapshots(ctx, time.Time{})
	if err != nil || len(remaining) == 0 || len(remaining) > 66 {
		t.Fatalf("expected bounded quota_snapshots (<=66), got %d err=%v", len(remaining), err)
	}
	if deleted, err := st.PruneQuotaSnapshots(ctx, base.Add(-10*24*time.Hour)); err != nil || deleted == 0 {
		t.Fatalf("PruneQuotaSnapshots failed: deleted=%d err=%v", deleted, err)
	}
	if after, err := st.ListQuotaSnapshots(ctx, time.Time{}); err != nil || len(after) != 11 {
		t.Fatalf("expected 11 snapshots within 10d, got %d err=%v", len(after), err)
	}

	_, _ = st.db.ExecContext(ctx, `INSERT INTO event_receipts (source_id, idempotency_key, created_at) VALUES ('s1', 'k-old', ?), ('s1', 'k-new', ?)`,
		formatSortableTimestamp(base.Add(-45*24*time.Hour)), formatSortableTimestamp(base.Add(-2*24*time.Hour)))
	if pruned, err := st.PruneEventReceipts(ctx, base.Add(-DefaultEventReceiptRetention)); err != nil || pruned != 1 {
		t.Fatalf("expected 1 expired event_receipt pruned, got %d err=%v", pruned, err)
	}
}
