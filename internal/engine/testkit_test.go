package engine

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func defaultTestAgents() []store.Agent {
	return []store.Agent{
		{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Aliases: []string{"claude", "opus"}, Available: true},
		{ID: "codex", Name: "codex", DisplayName: "Codex", Adapter: "mock", Aliases: []string{"codex", "gpt"}, Available: true},
		{ID: "gemini", Name: "gemini", DisplayName: "Gemini", Adapter: "mock", Aliases: []string{"gemini"}, Available: true},
	}
}

func openTestStore(t testing.TB, dbPath string) *store.Store {
	t.Helper()
	if dbPath == "" {
		dbPath = filepath.Join(t.TempDir(), "test.db")
	}
	st, err := store.OpenTest(dbPath)
	if err != nil {
		t.Fatalf("open store %s: %v", dbPath, err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func seedAgents(t testing.TB, st *store.Store, agents ...store.Agent) {
	t.Helper()
	ctx := context.Background()
	for _, a := range agents {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatalf("create agent %s: %v", a.ID, err)
		}
	}
}

func newMockEngine(st *store.Store, handler func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event))) *Engine {
	mock := runtime.NewMockRunner()
	mock.Handler = handler
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	return New(st, reg)
}

func newSteerMockEngine(st *store.Store, steerHandler func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event))) *Engine {
	mock := runtime.NewMockRunner()
	mock.SteerHandler = steerHandler
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	return New(st, reg)
}

func setupTestEngine(t *testing.T, handler func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event))) (*Engine, *store.Store) {
	t.Helper()
	return setupTestEngineWithAgents(t, handler, defaultTestAgents()...)
}

func cleanupEngine(t *testing.T, eng *Engine) {
	t.Helper()
	t.Cleanup(func() {
		eng.CancelAll()
		eng.Wait()
	})
}

func setupTestEngineWithAgents(t *testing.T, handler func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)), agents ...store.Agent) (*Engine, *store.Store) {
	t.Helper()
	st := openTestStore(t, "")
	seedAgents(t, st, agents...)
	eng := newMockEngine(st, handler)
	cleanupEngine(t, eng)
	return eng, st
}

func setupEngineWithSelf(t *testing.T, handler func(eng *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)), agents ...store.Agent) (*Engine, *store.Store) {
	t.Helper()
	if len(agents) == 0 {
		agents = defaultTestAgents()
	}
	st := openTestStore(t, "")
	seedAgents(t, st, agents...)
	var eng *Engine
	eng = newMockEngine(st, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if handler != nil {
			handler(eng, ctx, req, emit)
		}
	})
	cleanupEngine(t, eng)
	return eng, st
}

func setupSteerTestEngine(t *testing.T, steerHandler func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event))) (*Engine, *store.Store) {
	t.Helper()
	st := openTestStore(t, filepath.Join(t.TempDir(), "steer.db"))
	seedAgents(t, st,
		store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Aliases: []string{"claude"}, Available: true},
		store.Agent{ID: "codex", Name: "codex", DisplayName: "Codex", Adapter: "mock", Aliases: []string{"codex"}, Available: true},
		store.Agent{ID: "gemini", Name: "gemini", DisplayName: "Gemini", Adapter: "static_mock", Aliases: []string{"gemini"}, Available: true},
	)
	steerMock := runtime.NewMockRunner()
	steerMock.SteerHandler = steerHandler
	staticMock := runtime.NewMockRunner()
	staticMock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		time.Sleep(40 * time.Millisecond)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "static-reply:" + req.AgentID})
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", steerMock)
	reg.Register("static_mock", staticMock)
	eng := New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder", "/tmp/test-clowder.db")
	cleanupEngine(t, eng)
	return eng, st
}

func mustTopic(t testing.TB, st *store.Store, tp store.Topic, projectIDs ...string) store.Topic {
	t.Helper()
	created, err := st.CreateTopic(context.Background(), tp, projectIDs)
	if err != nil {
		t.Fatalf("create topic %q: %v", tp.Title, err)
	}
	return created
}

func mustTopicTitle(t testing.TB, st *store.Store, title string) store.Topic {
	t.Helper()
	return mustTopic(t, st, store.Topic{Title: title})
}

func mustPostInput(t testing.TB, eng *Engine, in PostInput) PostResult {
	t.Helper()
	res, err := eng.PostUserMessage(context.Background(), in)
	if err != nil {
		t.Fatalf("PostUserMessage(%q): %v", in.Content, err)
	}
	return res
}

func mustPost(t testing.TB, eng *Engine, topicID, content string) PostResult {
	t.Helper()
	return mustPostInput(t, eng, PostInput{TopicID: topicID, Content: content})
}

func mustPostWait(t testing.TB, eng *Engine, topicID, content string) PostResult {
	t.Helper()
	res := mustPost(t, eng, topicID, content)
	eng.Wait()
	return res
}

func mustMessages(t testing.TB, st *store.Store, topicID string) []store.Message {
	t.Helper()
	msgs, err := st.ListMessages(context.Background(), topicID, 0)
	if err != nil {
		t.Fatalf("ListMessages(%s): %v", topicID, err)
	}
	return msgs
}

func mustGetTopic(t testing.TB, st *store.Store, topicID string) store.Topic {
	t.Helper()
	tp, err := st.GetTopic(context.Background(), topicID)
	if err != nil {
		t.Fatalf("GetTopic(%s): %v", topicID, err)
	}
	return tp
}

func waitUntil(t testing.TB, timeout time.Duration, cond func() bool, desc string) {
	t.Helper()
	if timeout < 10*time.Second {
		timeout = 10 * time.Second
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for: %s", desc)
}

func waitSignalTimeout[T any](t testing.TB, ch <-chan T, timeout time.Duration, msg string) T {
	t.Helper()
	if timeout < 10*time.Second {
		timeout = 10 * time.Second
	}
	select {
	case v := <-ch:
		return v
	case <-time.After(timeout):
		t.Fatal(msg)
		var zero T
		return zero
	}
}

func waitSignal[T any](t testing.TB, ch <-chan T, msg string) T {
	t.Helper()
	return waitSignalTimeout(t, ch, 10*time.Second, msg)
}

func waitSSE(t testing.TB, evCh <-chan SSEEvent, timeout time.Duration, match func(SSEEvent) bool, desc string) SSEEvent {
	t.Helper()
	if timeout < 10*time.Second {
		timeout = 10 * time.Second
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		select {
		case ev := <-evCh:
			if match(ev) {
				return ev
			}
		case <-timer.C:
			t.Fatalf("timed out waiting for SSE %s", desc)
		}
	}
}

func waitForAgentSSE(t testing.TB, evCh <-chan SSEEvent, wantType, wantAgentID string) {
	t.Helper()
	waitSSE(t, evCh, 5*time.Second, func(ev SSEEvent) bool {
		if ev.Type != wantType {
			return false
		}
		m, ok := ev.Data.(map[string]any)
		return ok && m["agentId"] == wantAgentID
	}, wantType+" from agent "+wantAgentID)
}

func waitForTopicSSEEvent(t testing.TB, ch <-chan SSEEvent, wantType string, timeout time.Duration) SSEEvent {
	t.Helper()
	return waitSSE(t, ch, timeout, func(ev SSEEvent) bool {
		return ev.Type == wantType
	}, "event "+wantType)
}

func waitAgentStatus(t testing.TB, st *store.Store, topicID, agentID string, want store.MessageStatus) store.Message {
	t.Helper()
	var found store.Message
	waitUntil(t, 3*time.Second, func() bool {
		msgs, err := st.ListMessages(context.Background(), topicID, 0)
		if err != nil {
			return false
		}
		for i := len(msgs) - 1; i >= 0; i-- {
			if msgs[i].SenderType == store.SenderAgent && msgs[i].AgentID == agentID && msgs[i].Status == want {
				found = msgs[i]
				return true
			}
		}
		return false
	}, agentID+" status "+string(want))
	return found
}

func waitAgentComplete(t testing.TB, st *store.Store, topicID, agentID string) store.Message {
	t.Helper()
	return waitAgentStatus(t, st, topicID, agentID, store.StatusComplete)
}
