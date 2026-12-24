package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestHTTPListMessagesRawToolEventsParity(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "raw-tools.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	t.Cleanup(func() { _ = srv.Close() })

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Raw Tools Parity"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	wantTools := []store.ToolEvent{{
		ID:       "call-1",
		Type:     "tool_result",
		ToolName: "run_command",
		Output:   strings.Repeat("output line\n", 80),
		Status:   "ok",
	}}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:    tp.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderAgent,
		AgentID:    "antigravity",
		Content:    "completed with tools",
		ToolEvents: wantTools,
		Status:     store.StatusComplete,
	}); err != nil {
		t.Fatalf("create completed msg: %v", err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:    tp.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderUser,
		Content:    "user without tools",
		Status:     store.StatusComplete,
	}); err != nil {
		t.Fatalf("create user msg: %v", err)
	}

	// Normal mode uses RawToolEvents passthrough and must round-trip identical ToolEvents JSON.
	req := httptest.NewRequest(http.MethodGet, "/api/v1/topics/"+tp.ID+"/messages?limit=20", nil)
	req.SetPathValue("id", tp.ID)
	rec := httptest.NewRecorder()
	srv.handleListMessages(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	var payload struct {
		Messages []store.Message `json:"messages"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if len(payload.Messages) != 2 {
		t.Fatalf("expected 2 messages, got %d", len(payload.Messages))
	}
	if !reflect.DeepEqual(payload.Messages[0].ToolEvents, wantTools) {
		t.Fatalf("toolEvents mismatch:\ngot=%+v\nwant=%+v", payload.Messages[0].ToolEvents, wantTools)
	}
	if len(payload.Messages[1].ToolEvents) != 0 {
		t.Fatalf("expected empty toolEvents for user msg, got %+v", payload.Messages[1].ToolEvents)
	}

	// Compact mode must still truncate tool output properly.
	reqCompact := httptest.NewRequest(http.MethodGet, "/api/v1/topics/"+tp.ID+"/messages?limit=20&compact=1", nil)
	reqCompact.SetPathValue("id", tp.ID)
	recCompact := httptest.NewRecorder()
	srv.handleListMessages(recCompact, reqCompact)
	if recCompact.Code != http.StatusOK {
		t.Fatalf("compact status=%d", recCompact.Code)
	}
	var compactPayload struct {
		Messages []store.Message `json:"messages"`
	}
	if err := json.Unmarshal(recCompact.Body.Bytes(), &compactPayload); err != nil {
		t.Fatalf("unmarshal compact response: %v", err)
	}
	if len(compactPayload.Messages[0].ToolEvents[0].Output) >= len(wantTools[0].Output) {
		t.Fatalf("expected compact mode to truncate tool output")
	}
}

func seedServerBench(b *testing.B, topicCount, hotMsgCount int) (*Server, string) {
	b.Helper()
	ctx := context.Background()
	st, err := store.Open(filepath.Join(b.TempDir(), "server-bench.db"))
	if err != nil {
		b.Fatalf("open server bench store: %v", err)
	}
	b.Cleanup(func() { _ = st.Close() })
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	b.Cleanup(func() { _ = srv.Close() })

	projs := make([]store.Project, 5)
	for i := range projs {
		p, err := st.EnsureProject(ctx, fmt.Sprintf("proj-%d", i), b.TempDir())
		if err != nil {
			b.Fatalf("ensure project: %v", err)
		}
		projs[i] = p
	}
	var hotTopicID string
	for i := 0; i < topicCount; i++ {
		status := store.TopicIdle
		if i < 5 {
			status = store.TopicNeedsReply
		}
		tp, err := st.CreateTopic(ctx, store.Topic{
			Title:       fmt.Sprintf("工作台话题 %03d", i),
			Status:      status,
			LeadAgentID: "antigravity",
		}, []string{projs[i%len(projs)].ID})
		if err != nil {
			b.Fatalf("create topic %d: %v", i, err)
		}
		if i == 0 {
			hotTopicID = tp.ID
		}
		if _, err := st.CreateMessage(ctx, store.Message{
			TopicID:    tp.ID,
			Channel:    store.ChannelPublic,
			SenderType: store.SenderAgent,
			AgentID:    "antigravity",
			Content:    "topic latest reply",
			Status:     store.StatusComplete,
		}); err != nil {
			b.Fatalf("create topic msg %d: %v", i, err)
		}
	}

	// Build ~120 KB tool_events per message in the hot topic to match live dogfood load.
	toolChunk := strings.Repeat("command stdout line for http message serialization benchmark\n", 160) // ~9.7 KB
	now := time.Date(2026, 12, 21, 8, 0, 0, 0, time.UTC)
	heavyTools := make([]store.ToolEvent, 12)
	for i := range heavyTools {
		heavyTools[i] = store.ToolEvent{
			ID:        fmt.Sprintf("call-%02d", i),
			Type:      "tool_result",
			ToolName:  "run_command",
			Output:    toolChunk,
			Status:    "ok",
			Timestamp: now,
		}
	}
	for i := 0; i < hotMsgCount; i++ {
		if _, err := st.CreateMessage(ctx, store.Message{
			TopicID:    hotTopicID,
			Channel:    store.ChannelPublic,
			SenderType: store.SenderAgent,
			AgentID:    "antigravity",
			Content:    strings.Repeat("这是一条带工具调用记录的长回复正文内容。", 40),
			ToolEvents: heavyTools,
			Status:     store.StatusComplete,
		}); err != nil {
			b.Fatalf("create hot msg %d: %v", i, err)
		}
	}
	return srv, hotTopicID
}

func BenchmarkHTTPListTopics300(b *testing.B) {
	srv, _ := seedServerBench(b, 300, 0)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/topics", nil)
		rec := httptest.NewRecorder()
		srv.handleListTopics(rec, req)
		if rec.Code != http.StatusOK {
			b.Fatalf("status=%d", rec.Code)
		}
	}
}

func BenchmarkHTTPInbox300(b *testing.B) {
	srv, _ := seedServerBench(b, 300, 0)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/inbox", nil)
		rec := httptest.NewRecorder()
		srv.handleGetInbox(rec, req)
		if rec.Code != http.StatusOK {
			b.Fatalf("status=%d", rec.Code)
		}
	}
}

func BenchmarkHTTPListMessagesPageHeavyTools(b *testing.B) {
	srv, hotTopicID := seedServerBench(b, 10, 40)
	target := "/api/v1/topics/" + hotTopicID + "/messages?limit=20"
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		req := httptest.NewRequest(http.MethodGet, target, nil)
		req.SetPathValue("id", hotTopicID)
		rec := httptest.NewRecorder()
		srv.handleListMessages(rec, req)
		if rec.Code != http.StatusOK {
			b.Fatalf("status=%d", rec.Code)
		}
	}
}

func BenchmarkSSEStream200Deltas(b *testing.B) {
	srv, hotTopicID := seedServerBench(b, 1, 0)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		ctx, cancel := context.WithCancel(context.Background())
		req := httptest.NewRequest(http.MethodGet, "/api/v1/topics/"+hotTopicID+"/events", nil).WithContext(ctx)
		req.SetPathValue("id", hotTopicID)
		rw := newRecordingFlushWriter()
		done := make(chan struct{})
		go func() {
			defer close(done)
			srv.handleTopicEvents(rw, req)
		}()
		waitBenchSSE(b, rw, "event: ready")
		// Keep burst <= defaultBrokerSubBuffer (256) so we measure normal SSE coalesced delivery, not overflow resync.
		for rev := 1; rev <= 200; rev++ {
			srv.engine.Broker().Publish(hotTopicID, engine.SSEEvent{
				Type: "delta",
				Data: map[string]any{
					"messageId": "m-bench",
					"agentId":   "antigravity",
					"kind":      "text",
					"text":      "delta-chunk-",
					"rev":       rev,
				},
			})
		}
		srv.engine.Broker().Publish(hotTopicID, engine.SSEEvent{
			Type: "message_done",
			Data: store.Message{ID: "m-bench", TopicID: hotTopicID, Status: store.StatusComplete},
		})
		waitBenchSSE(b, rw, "event: message_done")
		cancel()
		<-done
	}
}

func waitBenchSSE(b *testing.B, rw *recordingFlushWriter, substr string) {
	b.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !strings.Contains(rw.body(), substr) {
		if time.Now().After(deadline) {
			b.Fatalf("timed out waiting for %q in SSE stream", substr)
		}
		select {
		case <-rw.notify:
		case <-time.After(time.Millisecond):
		}
	}
}
