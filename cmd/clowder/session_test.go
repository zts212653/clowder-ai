package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestSessionCLISearchDedupPrivacyAndRead(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")

	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	if err := st.SeedDefaultAgents(ctx); err != nil {
		t.Fatalf("seed agents: %v", err)
	}
	proj, err := st.EnsureProject(ctx, "demo", t.TempDir())
	if err != nil {
		t.Fatalf("proj: %v", err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "猫咖历史联调"}, []string{proj.ID})
	if err != nil {
		t.Fatalf("topic: %v", err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:    topic.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderUser,
		SenderName: "你",
		Content:    "我们今天敲定了 cross-cli-keyword 方案",
		Status:     store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:          topic.ID,
		Channel:          store.ChannelDM,
		SenderType:       store.SenderAgent,
		SenderName:       "Claude",
		AgentID:          "claude",
		RecipientAgentID: "codex",
		Content:          "私聊口令 dm-only-cross-cli-keyword",
		Status:           store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	// Mark sess-dup as already tracked by Clowder so external scan deduplicates it.
	if err := st.UpsertAgentSession(ctx, store.AgentSession{
		TopicID:      topic.ID,
		AgentID:      "claude",
		CLISessionID: "sess-dup",
		LastSeenSeq:  1,
	}); err != nil {
		t.Fatal(err)
	}
	_ = st.Close()

	claudeDir := filepath.Join(tmp, "claude", "-tmp-other")
	if err := os.MkdirAll(claudeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Duplicate session (should be skipped)
	if err := os.WriteFile(filepath.Join(claudeDir, "sess-dup.jsonl"), []byte(
		`{"type":"user","cwd":"/tmp/demo-repo","sessionId":"sess-dup","timestamp":"2026-12-14T10:00:00Z","message":{"role":"user","content":"cross-cli-keyword dup"}}`+"\n",
	), 0o644); err != nil {
		t.Fatal(err)
	}
	// External standalone session in another repo (should be found by default full-machine search)
	if err := os.WriteFile(filepath.Join(claudeDir, "sess-ext.jsonl"), []byte(
		`{"type":"user","cwd":"/tmp/other-repo","sessionId":"sess-ext","timestamp":"2026-12-14T10:05:00Z","message":{"role":"user","content":"外部终端里的 cross-cli-keyword 讨论"}}`+"\n"+
			`{"type":"assistant","cwd":"/tmp/other-repo","sessionId":"sess-ext","timestamp":"2026-12-14T10:06:00Z","message":{"role":"assistant","content":[{"type":"text","text":"记录下来了第二轮回复"}]}}`+"\n",
	), 0o644); err != nil {
		t.Fatal(err)
	}

	dirs := runtime.SessionScanDirs{
		ClaudeDir:      filepath.Join(tmp, "claude"),
		CodexDir:       filepath.Join(tmp, "codex-empty"),
		AntigravityDir: filepath.Join(tmp, "agy-empty"),
		GeminiDir:      filepath.Join(tmp, "gemini-empty"),
	}

	// Simulate an unrelated agent ("gemini") running search with flags placed AFTER positional query.
	t.Setenv("CLOWDER_DATA_PATH", dbPath)
	t.Setenv("CLOWDER_AGENT_ID", "gemini")

	var out bytes.Buffer
	if err := runSessionCLIWithDirs([]string{"search", "cross-cli-keyword", "--json", "--limit", "10"}, dbPath, dirs, &out); err != nil {
		t.Fatalf("search failed: %v", err)
	}
	var payload struct {
		Hits []unifiedSessionHit `json:"hits"`
	}
	if err := json.Unmarshal(out.Bytes(), &payload); err != nil {
		t.Fatalf("unmarshal json: %v\nraw: %s", err, out.String())
	}
	if len(payload.Hits) != 2 {
		t.Fatalf("expected 2 hits (1 clowder public + 1 external claude, excluding dup & unrelated dm), got %d: %+v", len(payload.Hits), payload.Hits)
	}
	for _, h := range payload.Hits {
		if strings.Contains(h.Ref, "sess-dup") {
			t.Fatalf("duplicate claude session was not excluded: %+v", h)
		}
		if strings.Contains(h.Snippet, "dm-only-cross-cli-keyword") {
			t.Fatalf("unrelated agent saw private DM: %+v", h)
		}
	}

	// Read external claude session with --turns 1-2
	out.Reset()
	if err := runSessionCLIWithDirs([]string{"read", "claude:sess-ext", "--turns", "1-2"}, dbPath, dirs, &out); err != nil {
		t.Fatalf("read external failed: %v", err)
	}
	if !strings.Contains(out.String(), "外部终端里的 cross-cli-keyword 讨论") || !strings.Contains(out.String(), "记录下来了第二轮回复") {
		t.Fatalf("unexpected external read output:\n%s", out.String())
	}

	// Read clowder topic as unrelated agent "gemini" must hide claude<->codex DM.
	out.Reset()
	if err := runSessionCLIWithDirs([]string{"read", "clowder:" + topic.ID}, dbPath, dirs, &out); err != nil {
		t.Fatalf("read clowder failed: %v", err)
	}
	if !strings.Contains(out.String(), "cross-cli-keyword 方案") {
		t.Fatalf("expected public message in clowder read:\n%s", out.String())
	}
	if strings.Contains(out.String(), "dm-only-cross-cli-keyword") {
		t.Fatalf("unrelated agent read private DM:\n%s", out.String())
	}
}

func TestSessionClowderEvidence(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "clowder.db")
	st, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "Evidence"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	add := func(m store.Message) store.Message {
		m.TopicID = topic.ID
		saved, e := st.CreateMessage(ctx, m)
		if e != nil {
			t.Fatal(e)
		}
		return saved
	}
	add(store.Message{SenderType: store.SenderUser, Content: "review request"})
	code := 1
	add(store.Message{SenderType: store.SenderAgent, ToolEvents: []store.ToolEvent{
		{ID: "c1", Type: "tool_use", ToolName: "shell", Input: "hidden input", Status: "pending"},
		{ID: "c1", Type: "tool_result", ToolName: "shell", Status: "error", ExitCode: &code, DurationMS: 2954, Output: "test failed\nhidden output"},
		{Type: "thinking", Output: "hidden thought"},
	}})
	add(store.Message{SenderType: store.SenderAgent, Status: store.StatusInterrupted, ErrorText: "probe stopped"})
	add(store.Message{SenderType: store.SenderAgent, Content: "ordinary reply"})
	a, err := st.CreateApproval(ctx, store.Approval{TopicID: topic.ID, Kind: store.ApprovalKindDecision, ActionType: "decision.choice", Title: "Next step", Status: store.ApprovalRejected, DecisionReason: "review previous sessions", PayloadJSON: `{"private":"hidden payload"}`})
	if err != nil {
		t.Fatal(err)
	}
	card := add(store.Message{SenderType: store.SenderSystem, ApprovalID: a.ID})
	if err := st.SetApprovalCardMessage(ctx, a.ID, card.ID); err != nil {
		t.Fatal(err)
	}
	add(store.Message{SenderType: store.SenderSystem, TriggerMessageID: card.ID, Content: "decision receipt"})
	add(store.Message{SenderType: store.SenderAgent, Channel: store.ChannelDM, AgentID: "claude", RecipientAgentID: "codex", PingReason: "hidden ping"})
	add(store.Message{SenderType: store.SenderAgent, Action: &store.ActionIntent{Action: "parallel", Dispatches: []store.ActionDispatch{{Target: "codex"}}}})
	read := func(args ...string) string {
		t.Helper()
		var out bytes.Buffer
		if err := runSessionCLIWithDirs(append([]string{"read", "clowder:" + topic.ID, "--data", path}, args...), path, runtime.SessionScanDirs{}, &out); err != nil {
			t.Fatal(err)
		}
		return out.String()
	}
	plain := read("--turns", "2-3")
	if !strings.Contains(plain, "无输出正文") || !strings.Contains(plain, "probe stopped") || strings.Contains(plain, "shell") {
		t.Fatal(plain)
	}
	limited := read("--signals", "--json", "--max-chars", "6")
	if !strings.Contains(limited, "review…") || strings.Contains(limited, "shell") {
		t.Fatal(limited)
	}
	full := read("--signals", "--json")
	if strings.Contains(full, "hidden") || strings.Contains(full, "ordinary reply") {
		t.Fatal(full)
	}
	var result struct{ Turns []runtime.SessionTurn }
	if err := json.Unmarshal([]byte(full), &result); err != nil || len(result.Turns) != 6 {
		t.Fatalf("%v %s", err, full)
	}
	turns := result.Turns
	if turns[1].Index != 2 || len(turns[1].Tools) != 1 {
		t.Fatal(full)
	}
	tool := turns[1].Tools[0]
	if tool.ExitCode == nil || *tool.ExitCode != 1 || tool.DurationMS != 2954 || tool.Error != "test failed" || tool.Status != "error" {
		t.Fatal(full)
	}
	if turns[4].Index != 6 || !strings.Contains(turns[4].Text, "自定义回复") || !strings.Contains(turns[4].Text, a.DecisionReason) || !strings.Contains(turns[5].Text, "codex") {
		t.Fatal(full)
	}
	detail := read("--include-tools", "--turns", "2")
	if !strings.Contains(detail, "shell [error] exit=1 2954ms") || strings.Contains(detail, "hidden") {
		t.Fatal(detail)
	}
}
