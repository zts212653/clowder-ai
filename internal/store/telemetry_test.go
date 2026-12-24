package store

import (
	"context"
	"path/filepath"
	"testing"
	"time"
)

func TestTelemetrySnapshotAggregatesCountsAndTokens(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	// Seed agents (two available, one unavailable)
	for _, a := range []Agent{
		{ID: "a-claude", Name: "Claude", DisplayName: "Claude", Adapter: "claude", Available: true},
		{ID: "a-codex", Name: "Codex", DisplayName: "Codex", Adapter: "codex", Available: true},
		{ID: "a-off", Name: "Off", DisplayName: "Off", Adapter: "kimi", Available: false},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatalf("CreateAgent(%s): %v", a.ID, err)
		}
	}

	proj, err := st.EnsureProject(ctx, "repo", t.TempDir())
	if err != nil {
		t.Fatalf("EnsureProject: %v", err)
	}
	t1, err := st.CreateTopic(ctx, Topic{Title: "T1"}, []string{proj.ID})
	if err != nil {
		t.Fatalf("CreateTopic t1: %v", err)
	}
	t2, err := st.CreateTopic(ctx, Topic{Title: "T2"}, []string{proj.ID})
	if err != nil {
		t.Fatalf("CreateTopic t2: %v", err)
	}

	// Recent user + agent messages in t1
	if _, err := st.CreateMessage(ctx, Message{
		TopicID:    t1.ID,
		SenderType: SenderUser,
		Content:    "hello",
		Status:     StatusComplete,
	}); err != nil {
		t.Fatalf("CreateMessage user: %v", err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID:    t1.ID,
		SenderType: SenderAgent,
		AgentID:    "a-claude",
		Content:    "hi",
		Status:     StatusComplete,
		Usage: &Usage{
			InputTokens:     1000,
			OutputTokens:    200,
			CacheReadTokens: 300,
			Adapter:         "claude",
		},
	}); err != nil {
		t.Fatalf("CreateMessage agent claude: %v", err)
	}
	// Streaming turn must be ignored for completed turns & tokens
	if _, err := st.CreateMessage(ctx, Message{
		TopicID:    t1.ID,
		SenderType: SenderAgent,
		AgentID:    "a-codex",
		Content:    "...",
		Status:     StatusStreaming,
		Usage:      &Usage{InputTokens: 9999},
	}); err != nil {
		t.Fatalf("CreateMessage streaming: %v", err)
	}

	// Old message (> 24h ago) in t2: counted in totals, excluded from 24h window
	oldMsg, err := st.CreateMessage(ctx, Message{
		TopicID:    t2.ID,
		SenderType: SenderAgent,
		AgentID:    "a-codex",
		Content:    "old",
		Status:     StatusComplete,
		Usage: &Usage{
			InputTokens:  4000,
			OutputTokens: 1000,
		},
	})
	if err != nil {
		t.Fatalf("CreateMessage old: %v", err)
	}
	oldTS := formatSortableTimestamp(time.Now().UTC().Add(-48 * time.Hour))
	if _, err := st.db.ExecContext(ctx, `UPDATE messages SET created_at = ? WHERE id = ?`, oldTS, oldMsg.ID); err != nil {
		t.Fatalf("backdate old message: %v", err)
	}

	// Corrupt usage_json must not break json_extract
	corruptMsg, err := st.CreateMessage(ctx, Message{
		TopicID:    t1.ID,
		SenderType: SenderAgent,
		AgentID:    "a-codex",
		Content:    "corrupt",
		Status:     StatusComplete,
	})
	if err != nil {
		t.Fatalf("CreateMessage corrupt: %v", err)
	}
	if _, err := st.db.ExecContext(ctx, `UPDATE messages SET usage_json = '{bad-json' WHERE id = ?`, corruptMsg.ID); err != nil {
		t.Fatalf("write corrupt usage_json: %v", err)
	}

	stats, clis, err := st.TelemetrySnapshot(ctx, time.Now().UTC().Add(-24*time.Hour))
	if err != nil {
		t.Fatalf("TelemetrySnapshot: %v", err)
	}
	if len(clis) != 2 || clis[0] != "claude" || clis[1] != "codex" {
		t.Fatalf("unexpected enabledClis: %+v", clis)
	}
	if stats.TopicsTotal != 2 || stats.ActiveTopics24h != 1 || stats.ProjectsTotal != 1 || stats.AgentsTotal != 2 {
		t.Fatalf("unexpected entity counts: %+v", stats)
	}
	if stats.MessagesTotal != 5 || stats.AgentTurns24h != 2 {
		t.Fatalf("unexpected message/turn counts: %+v", stats)
	}
	if stats.TokensTotal != 6500 || stats.Tokens24h != 1500 || stats.InputTokens24h != 1000 || stats.OutputTokens24h != 200 || stats.CacheReadTokens24h != 300 {
		t.Fatalf("unexpected token totals: %+v", stats)
	}
	if stats.CLITokens24h["claude"] != 1500 || len(stats.CLITokens24h) != 1 {
		t.Fatalf("unexpected cliTokens24h: %+v", stats.CLITokens24h)
	}
}
