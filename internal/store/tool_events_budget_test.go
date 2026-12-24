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
	events := make([]ToolEvent, 0, calls*2+2)
	events = append(events, ToolEvent{
		ID:        "think-1",
		Type:      "thinking",
		ToolName:  "Thinking",
		Output:    strings.Repeat("先检查所有调用路径与边界条件。", 120),
		Status:    "ok",
		Timestamp: now,
	})
	bigContent := strings.Repeat("func processLine() { /* 中文日志测试🚀 */ }\n", 180)
	bigOutput := "HEAD_OK\n" + strings.Repeat("build output line 中文诊断信息\n", 260) + "TAIL_END"
	for i := 0; i < calls; i++ {
		callID := fmt.Sprintf("call-%03d", i)
		inBytes, _ := json.Marshal(map[string]any{
			"Path":    fmt.Sprintf("/repo/internal/pkg/file_%03d.go", i),
			"Content": bigContent,
		})
		exit0 := 0
		events = append(events,
			ToolEvent{
				ID:        callID,
				Type:      "tool_use",
				ToolName:  "write_file",
				Input:     string(inBytes),
				Status:    "ok",
				Timestamp: now.Add(time.Duration(i*2) * time.Second),
			},
			ToolEvent{
				ID:         callID,
				Type:       "tool_result",
				ToolName:   "write_file",
				Output:     bigOutput,
				Status:     "ok",
				ExitCode:   &exit0,
				DurationMS: 45,
				Timestamp:  now.Add(time.Duration(i*2+1) * time.Second),
			},
		)
		if i == calls/2 {
			events = append(events, ToolEvent{
				ID:           "steer-mid",
				Type:         "steer",
				ToolName:     "steer",
				Input:        "人类",
				Output:       "别忘了检查边界用例",
				RefMessageID: "msg-steer-1",
				Timestamp:    now.Add(time.Duration(i*2+1) * time.Second),
			})
		}
	}
	return events
}

func TestToolEventsTotalBudgetBounds300LargeToolCalls(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "budget-300.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	tp, err := st.CreateTopic(ctx, Topic{Title: "300 工具调用上限测试"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	events := buildLargeToolCallEvents(300) // 602 events, > 4 MB raw JSON
	rawUnbounded, err := json.Marshal(events)
	if err != nil {
		t.Fatalf("marshal raw events: %v", err)
	}
	if len(rawUnbounded) < 2*1024*1024 {
		t.Fatalf("expected raw fixture >= 2 MB, got %d bytes", len(rawUnbounded))
	}

	// 1. Pure compaction guarantees strict byte cap, valid JSON/UTF-8, preserved steer & idempotency.
	compacted := CompactToolEventsForStorage(events, MaxPersistedToolEventsBytes)
	compactedRaw, err := json.Marshal(compacted)
	if err != nil {
		t.Fatalf("marshal compacted: %v", err)
	}
	if len(compactedRaw) > MaxPersistedToolEventsBytes {
		t.Fatalf("compacted tool_events_json exceeded cap: got %d > %d", len(compactedRaw), MaxPersistedToolEventsBytes)
	}
	if !utf8.Valid(compactedRaw) {
		t.Fatalf("compacted tool_events_json is not valid UTF-8")
	}
	var sawSteer bool
	for _, ev := range compacted {
		if ev.Type == "steer" && ev.ID == "steer-mid" && ev.Output == "别忘了检查边界用例" {
			sawSteer = true
		}
	}
	if !sawSteer {
		t.Fatalf("expected steer event to be preserved after compaction")
	}
	againRaw, _ := json.Marshal(CompactToolEventsForStorage(compacted, MaxPersistedToolEventsBytes))
	if string(againRaw) != string(compactedRaw) {
		t.Fatalf("expected compaction to be idempotent")
	}

	// 2. Persisting via streaming progress + FinalizeMessage strictly enforces the DB ceiling
	// while keeping content and thinking intact.
	wantContent := "已完成全部 300 步修改并通过验证。"
	wantThinking := strings.Repeat("完整的深度思考链条必须原样保留。", 120)
	msg, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "antigravity",
		Status:     StatusStreaming,
	})
	if err != nil {
		t.Fatalf("create streaming message: %v", err)
	}
	if err := st.UpdateStreamingProgress(ctx, msg.ID, wantContent, wantThinking, events, true, true, true, 10); err != nil {
		t.Fatalf("UpdateStreamingProgress: %v", err)
	}
	var streamColLen int
	if err := st.db.QueryRowContext(ctx, `SELECT length(CAST(tool_events_json AS BLOB)) FROM messages WHERE id = ?`, msg.ID).Scan(&streamColLen); err != nil {
		t.Fatalf("query streaming len: %v", err)
	}
	if streamColLen > MaxPersistedToolEventsBytes {
		t.Fatalf("streaming tool_events_json exceeded cap: %d > %d", streamColLen, MaxPersistedToolEventsBytes)
	}

	msg.Content = wantContent
	msg.Thinking = wantThinking
	msg.ToolEvents = events
	msg.Status = StatusComplete
	if _, err := st.FinalizeMessage(ctx, msg); err != nil {
		t.Fatalf("FinalizeMessage: %v", err)
	}
	var finalRaw string
	if err := st.db.QueryRowContext(ctx, `SELECT tool_events_json FROM messages WHERE id = ?`, msg.ID).Scan(&finalRaw); err != nil {
		t.Fatalf("query final raw: %v", err)
	}
	if len(finalRaw) > MaxPersistedToolEventsBytes {
		t.Fatalf("persisted tool_events_json exceeded cap: %d > %d", len(finalRaw), MaxPersistedToolEventsBytes)
	}
	reloaded, err := st.GetMessage(ctx, msg.ID)
	if err != nil {
		t.Fatalf("GetMessage: %v", err)
	}
	if reloaded.Content != wantContent || reloaded.Thinking != wantThinking {
		t.Fatalf("compaction must not alter content or thinking")
	}
	if len(reloaded.ToolEvents) == 0 {
		t.Fatalf("expected non-empty compacted toolEvents")
	}
}

func TestToolEventsTotalBudgetExtremeCallsFoldsMiddle(t *testing.T) {
	t.Parallel()
	// 800 tool calls = 1600+ events: even bare metadata skeletons exceed 96 KB,
	// triggering Stage 3 middle-step folding while keeping head/tail/steer and strict byte cap.
	events := buildLargeToolCallEvents(800)
	compacted := CompactToolEventsForStorage(events, MaxPersistedToolEventsBytes)
	raw, err := json.Marshal(compacted)
	if err != nil {
		t.Fatalf("marshal compacted: %v", err)
	}
	if len(raw) > MaxPersistedToolEventsBytes {
		t.Fatalf("extreme compacted tool_events_json exceeded cap: %d > %d", len(raw), MaxPersistedToolEventsBytes)
	}
	var sawMarker, sawSteer bool
	for _, ev := range compacted {
		if ev.ID == "compacted-steps" && strings.Contains(ev.Output, "omitted") {
			sawMarker = true
		}
		if ev.Type == "steer" && ev.ID == "steer-mid" {
			sawSteer = true
		}
	}
	if !sawMarker {
		t.Fatalf("expected compacted-steps summary marker for 1600+ events, got %d events", len(compacted))
	}
	if !sawSteer {
		t.Fatalf("expected steer event preserved even under Stage 3 folding")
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
	tp, err := st.CreateTopic(ctx, Topic{Title: "存量瘦身与僵尸表清理"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	doneMsg, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		SenderType: SenderAgent,
		AgentID:    "antigravity",
		Content:    "历史正文关键词UniqueSearchToken",
		Thinking:   "历史完整思考过程",
		Status:     StatusComplete,
	})
	if err != nil {
		t.Fatalf("create done msg: %v", err)
	}
	streamMsg, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		SenderType: SenderAgent,
		AgentID:    "antigravity",
		Content:    "进行中",
		Status:     StatusStreaming,
	})
	if err != nil {
		t.Fatalf("create streaming msg: %v", err)
	}
	_ = st.Close()

	// Inject raw oversized tool_events_json (>300KB), reset migration flag, and create zombie tables.
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	hugeRaw, _ := json.Marshal(buildLargeToolCallEvents(60))
	if len(hugeRaw) <= MaxPersistedToolEventsBytes*2 {
		t.Fatalf("expected hugeRaw > 2x cap, got %d", len(hugeRaw))
	}
	if _, err := rawDB.ExecContext(ctx, `UPDATE messages SET tool_events_json = ? WHERE id IN (?, ?)`, string(hugeRaw), doneMsg.ID, streamMsg.ID); err != nil {
		t.Fatalf("inject huge tool_events_json: %v", err)
	}
	if _, err := rawDB.ExecContext(ctx, `DELETE FROM settings WHERE key = ?`, settingToolEventsCompactedV1); err != nil {
		t.Fatalf("reset compaction flag: %v", err)
	}
	for _, ddl := range []string{
		`CREATE TABLE checklist_items (id TEXT PRIMARY KEY)`,
		`CREATE TABLE topic_tags (topic_id TEXT, tag TEXT)`,
		`CREATE TABLE memories (id TEXT PRIMARY KEY)`,
	} {
		if _, err := rawDB.ExecContext(ctx, ddl); err != nil {
			t.Fatalf("create zombie table %s: %v", ddl, err)
		}
	}
	_ = rawDB.Close()

	// Re-open runs migration: compacts completed oversized rows, spares streaming rows, drops zombie tables.
	st2, err := Open(dbPath)
	if err != nil {
		t.Fatalf("reopen store: %v", err)
	}
	defer st2.Close()

	var doneLen, streamLen int
	if err := st2.db.QueryRowContext(ctx, `SELECT length(CAST(tool_events_json AS BLOB)) FROM messages WHERE id = ?`, doneMsg.ID).Scan(&doneLen); err != nil {
		t.Fatalf("query doneLen: %v", err)
	}
	if err := st2.db.QueryRowContext(ctx, `SELECT length(CAST(tool_events_json AS BLOB)) FROM messages WHERE id = ?`, streamMsg.ID).Scan(&streamLen); err != nil {
		t.Fatalf("query streamLen: %v", err)
	}
	if doneLen > MaxPersistedToolEventsBytes {
		t.Fatalf("expected legacy completed message compacted <= %d, got %d", MaxPersistedToolEventsBytes, doneLen)
	}
	if streamLen != len(hugeRaw) {
		t.Fatalf("expected streaming message untouched by compaction migration, got %d want %d", streamLen, len(hugeRaw))
	}
	reloaded, err := st2.GetMessage(ctx, doneMsg.ID)
	if err != nil {
		t.Fatalf("GetMessage: %v", err)
	}
	if reloaded.Content != "历史正文关键词UniqueSearchToken" || reloaded.Thinking != "历史完整思考过程" {
		t.Fatalf("migration altered content/thinking: %q / %q", reloaded.Content, reloaded.Thinking)
	}
	searchRes, err := st2.Search(ctx, SearchOptions{Query: "UniqueSearchToken", Limit: 10})
	if err != nil || len(searchRes.Messages) != 1 {
		t.Fatalf("expected FTS search intact after compaction, got hits=%d err=%v", len(searchRes.Messages), err)
	}
	for _, zombie := range []string{"checklist_items", "topic_tags", "memories"} {
		var exists int
		if err := st2.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?)`, zombie).Scan(&exists); err != nil {
			t.Fatalf("check zombie %s: %v", zombie, err)
		}
		if exists != 0 {
			t.Fatalf("expected zombie table %s to be dropped on migration", zombie)
		}
	}
}

func TestQuotaSnapshotsRetentionPrunesExpiredAndStaysBounded(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "quota-retention.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	base := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	// Insert 120 days of daily readings (55 days past the 65-day retention window).
	for day := 120; day >= 0; day-- {
		ts := base.Add(-time.Duration(day) * 24 * time.Hour)
		if err := st.InsertQuotaSnapshot(ctx, QuotaSnapshot{
			Provider:    "codex",
			Account:     "acct@example.com",
			WindowName:  "7 天",
			UsedPercent: float64(day % 100),
			RecordedAt:  ts,
		}, 5*time.Minute); err != nil {
			t.Fatalf("insert day -%d: %v", day, err)
		}
	}

	remaining, err := st.ListQuotaSnapshots(ctx, time.Time{})
	if err != nil {
		t.Fatalf("ListQuotaSnapshots: %v", err)
	}
	cutoff := base.Add(-DefaultQuotaSnapshotRetention)
	if len(remaining) == 0 || len(remaining) > 66 {
		t.Fatalf("expected bounded quota_snapshots (<= 66 daily rows), got %d", len(remaining))
	}
	for _, snap := range remaining {
		if snap.RecordedAt.Before(cutoff) {
			t.Fatalf("found expired quota_snapshot %v older than cutoff %v", snap.RecordedAt, cutoff)
		}
	}

	// Explicit PruneQuotaSnapshots removes records before a tighter cutoff.
	deleted, err := st.PruneQuotaSnapshots(ctx, base.Add(-10*24*time.Hour))
	if err != nil {
		t.Fatalf("PruneQuotaSnapshots: %v", err)
	}
	if deleted == 0 {
		t.Fatalf("expected explicit PruneQuotaSnapshots to delete rows older than 10d")
	}
	afterTight, err := st.ListQuotaSnapshots(ctx, time.Time{})
	if err != nil {
		t.Fatalf("ListQuotaSnapshots after tight prune: %v", err)
	}
	if len(afterTight) != 11 { // days 0..10 inclusive
		t.Fatalf("expected 11 snapshots within 10d window, got %d", len(afterTight))
	}

	// Peer check: event_receipts pruning removes stale receipts cleanly.
	oldAt := formatSortableTimestamp(base.Add(-45 * 24 * time.Hour))
	freshAt := formatSortableTimestamp(base.Add(-2 * 24 * time.Hour))
	if _, err := st.db.ExecContext(ctx, `INSERT INTO event_receipts (source_id, idempotency_key, created_at) VALUES ('s1', 'k-old', ?), ('s1', 'k-new', ?)`, oldAt, freshAt); err != nil {
		t.Fatalf("seed event_receipts: %v", err)
	}
	prunedReceipts, err := st.PruneEventReceipts(ctx, base.Add(-DefaultEventReceiptRetention))
	if err != nil {
		t.Fatalf("PruneEventReceipts: %v", err)
	}
	if prunedReceipts != 1 {
		t.Fatalf("expected 1 expired event_receipt pruned, got %d", prunedReceipts)
	}
}
