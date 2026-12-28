package engine

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// TestIngressReplyForwardedToSourceCommand drives the full loop: an external event
// wakes a mock agent, the agent's completed public reply is handed to the source's
// replyCommand as JSON on stdin. The command is this test binary re-invoked with a
// helper entry point (see TestIngressReplyCommandHelper) so no shell is involved.
func TestIngressReplyForwardedToSourceCommand(t *testing.T) {
	t.Parallel()
	outPath := filepath.Join(t.TempDir(), "reply.json")
	helperArgs := []string{
		"-test.run=^TestIngressReplyCommandHelper$", "--",
		"--out", outPath,
	}
	cmd := append([]string{os.Args[0]}, helperArgs...)

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "R42 的登录超时在 run.log 第 84 行。"})
	})
	ctx := context.Background()
	if _, err := st.CreateIngressSource(ctx, store.IngressSourceSecret{IngressSource: store.IngressSource{
		ID:           "pilot",
		Name:         "Pilot",
		ReplyCommand: cmd,
		Enabled:      true,
	}}); err != nil {
		t.Fatalf("create ingress source: %v", err)
	}

	res, err := eng.IngestEvent(ctx, EventInput{
		SourceID:       "pilot",
		SourceName:     "Pilot",
		IdempotencyKey: "thread-1:req-1",
		EventType:      "pilot.task",
		Title:          "查 R42 的登录超时",
		Body:           "请只读检查 run.log，告诉我第一处报错。",
		TopicKey:       "thread-1",
		Targets:        []string{"claude"},
		Mode:           store.EventModeWake,
	})
	if err != nil {
		t.Fatalf("ingest: %v", err)
	}
	if res.Action != "woken" {
		t.Fatalf("expected woken, got %+v", res)
	}
	eng.Wait()

	var payload IngressReply
	deadline := time.Now().Add(20 * time.Second)
	for {
		raw, err := os.ReadFile(outPath)
		if err == nil && json.Unmarshal(raw, &payload) == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("reply command did not write %s: %v", outPath, err)
		}
		time.Sleep(50 * time.Millisecond)
	}

	if payload.SourceID != "pilot" || payload.SourceName != "Pilot" {
		t.Fatalf("source = %q/%q", payload.SourceID, payload.SourceName)
	}
	if payload.TopicID != res.TopicID || payload.MessageID == "" || payload.MessageID == res.MessageID {
		t.Fatalf("payload must point at the agent reply, not the event message: %+v (event msg %s)", payload, res.MessageID)
	}
	if payload.AgentID != "claude" || payload.Content != "R42 的登录超时在 run.log 第 84 行。" {
		t.Fatalf("unexpected agent/content: %+v", payload)
	}
	if payload.ExternalID != "thread-1:req-1" || payload.TopicKey != "thread-1" || payload.EventType != "pilot.task" {
		t.Fatalf("event provenance not echoed: %+v", payload)
	}
	if payload.RequestTitle != "查 R42 的登录超时" || payload.RequestBody != "请只读检查 run.log，告诉我第一处报错。" {
		t.Fatalf("request title/body not recovered: %+v", payload)
	}
	if payload.RequestID != res.MessageID {
		t.Fatalf("request id must reference the event message, got %+v", payload)
	}
	if _, err := time.Parse(time.RFC3339Nano, payload.CreatedAt); err != nil {
		t.Fatalf("createdAt not RFC3339: %q", payload.CreatedAt)
	}
}

// TestIngressReplyCommandHelper is the child-process side of the test above. It is
// skipped unless the engine passes it a document on stdin (never under plain go test).
func TestIngressReplyCommandHelper(t *testing.T) {
	var out string
	for i, a := range os.Args {
		if a == "--out" && i+1 < len(os.Args) {
			out = os.Args[i+1]
		}
	}
	if out == "" {
		t.Skip("helper entry point for TestIngressReplyForwardedToSourceCommand")
	}
	if os.Getenv(IngressReplyEnv) != "1" {
		t.Fatalf("expected %s=1 in reply command environment", IngressReplyEnv)
	}
	var payload IngressReply
	if err := json.NewDecoder(os.Stdin).Decode(&payload); err != nil {
		t.Fatalf("decode stdin: %v", err)
	}
	raw, _ := json.Marshal(payload)
	if err := os.WriteFile(out, raw, 0o600); err != nil {
		t.Fatalf("write out: %v", err)
	}
}

func TestIngressReplyRequiresDirectEnabledWake(t *testing.T) {
	t.Parallel()
	eng, st := setupTestEngine(t, func(context.Context, runtime.RunRequest, func(runtime.Event)) {})
	ctx := context.Background()
	src, err := st.CreateIngressSource(ctx, store.IngressSourceSecret{IngressSource: store.IngressSource{
		ID: "pilot", Enabled: true, ReplyCommand: []string{"node", "bridge.mjs"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	tp := store.Topic{ID: "same-topic"}
	wake := store.Message{ID: "first", TopicID: tp.ID, SenderType: store.SenderEvent,
		EventMeta: &store.EventMeta{SourceID: src.ID, Mode: store.EventModeWake}}
	reply := store.Message{TopicID: tp.ID, TriggerMessageID: wake.ID, Channel: store.ChannelPublic,
		Status: store.StatusComplete, Content: "answer"}
	check := func(req store.Message, want bool) {
		t.Helper()
		cmd, payload := eng.ingressReply(ctx, tp, req, reply)
		if (len(cmd) != 0) != want || (want && payload.RequestID != wake.ID) {
			t.Fatalf("trigger %s: command %q payload %+v", req.ID, cmd, payload)
		}
	}
	check(wake, true)
	later := wake
	later.ID = "second"
	check(later, false)
	human := store.Message{TopicID: tp.ID, ID: "human", SenderType: store.SenderUser}
	reply.TriggerMessageID = human.ID
	check(human, false)
	reply.TriggerMessageID = wake.ID
	src.Enabled = false
	if _, err := st.UpdateIngressSource(ctx, store.IngressSourceSecret{IngressSource: src}, false, false); err != nil {
		t.Fatal(err)
	}
	check(wake, false)
}
