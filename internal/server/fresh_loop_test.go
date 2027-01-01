package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestHTTPFreshLoopValidationMutualExclusionAndToggle(t *testing.T) {
	t.Parallel()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "fresh-loop-http.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatalf("create agent: %v", err)
	}

	var calls atomic.Int32
	mock := runtime.NewMockRunner()
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		calls.Add(1)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)

	eng := engine.New(st, reg)
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 0)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Reject freshLoopMode without leadAgentId and reject enabling both modes together.
	for _, body := range []string{
		`{"title":"无统筹","freshLoopMode":true}`,
		`{"title":"双开","leadAgentId":"claude","endlessMode":true,"freshLoopMode":true}`,
	} {
		resp, err := http.Post(ts.URL+"/api/v1/topics", "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatalf("post %s: %v", body, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400 for %s, got %d", body, resp.StatusCode)
		}
	}

	// 2. Create normal topic with lead, enable Fresh Loop + prompt without any prior chat messages.
	resp, err := http.Post(ts.URL+"/api/v1/topics", "application/json", strings.NewReader(`{"title":"冷启话题","leadAgentId":"claude"}`))
	if err != nil || resp.StatusCode != http.StatusCreated {
		t.Fatalf("create topic failed: err=%v status=%v", err, resp.StatusCode)
	}
	var tp store.Topic
	_ = json.NewDecoder(resp.Body).Decode(&tp)
	_ = resp.Body.Close()

	patch := func(payload string) store.Topic {
		req, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/topics/"+tp.ID, bytes.NewBufferString(payload))
		req.Header.Set("Content-Type", "application/json")
		pResp, pErr := http.DefaultClient.Do(req)
		if pErr != nil || pResp.StatusCode != http.StatusOK {
			t.Fatalf("patch %s failed: err=%v status=%v", payload, pErr, pResp.StatusCode)
		}
		var out store.Topic
		_ = json.NewDecoder(pResp.Body).Decode(&out)
		_ = pResp.Body.Close()
		return out
	}

	on := patch(`{"freshLoopMode":true,"freshLoopPrompt":"读 README.md 并推进一步"}`)
	if !on.FreshLoopMode || on.FreshLoopPrompt != "读 README.md 并推进一步" {
		t.Fatalf("expected freshLoopMode=true and prompt persisted, got %+v", on)
	}

	deadline := time.Now().Add(5 * time.Second)
	for calls.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if calls.Load() == 0 {
		t.Fatalf("expected Fresh Loop to wake lead immediately with bootstrap prompt")
	}

	// 3. Switching to RSI disables Fresh Loop atomically; switching off settles cleanly.
	rsi := patch(`{"endlessMode":true}`)
	if !rsi.EndlessMode || rsi.FreshLoopMode {
		t.Fatalf("expected endlessMode=true to disable freshLoopMode, got %+v", rsi)
	}
	off := patch(`{"endlessMode":false}`)
	if off.EndlessMode || off.FreshLoopMode {
		t.Fatalf("expected both modes off, got %+v", off)
	}
	eng.Wait()
}

// The new-topic page turns Fresh Loop on while creating the topic, then posts the first message.
func TestHTTPFreshLoopEnabledAtCreationDeliversFirstMessageOnce(t *testing.T) {
	t.Parallel()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "fresh-loop-create.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	if _, err := st.CreateAgent(context.Background(), store.Agent{
		ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatalf("create agent: %v", err)
	}

	prompts := make(chan string, 16)
	mock := runtime.NewMockRunner()
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		select {
		case prompts <- req.Prompt:
		default:
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := engine.New(st, reg)
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 0)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	post := func(path, body string, out any) {
		resp, err := http.Post(ts.URL+path, "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatalf("post %s: %v", path, err)
		}
		defer resp.Body.Close()
		if resp.StatusCode >= http.StatusBadRequest {
			t.Fatalf("post %s: status %d", path, resp.StatusCode)
		}
		_ = json.NewDecoder(resp.Body).Decode(out)
	}
	var tp store.Topic
	post("/api/v1/topics", `{"title":"冷启","leadAgentId":"claude","freshLoopMode":true,"freshLoopPrompt":"GUIDE"}`, &tp)
	var sent map[string]any
	post("/api/v1/topics/"+tp.ID+"/messages", `{"content":"FIRST"}`, &sent)

	for round, wantFirst := range []bool{true, false} {
		select {
		case got := <-prompts:
			if !strings.Contains(got, "GUIDE") || strings.Contains(got, "FIRST") != wantFirst {
				t.Fatalf("round %d: want guide and first message=%v, got %q", round+1, wantFirst, got)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("round %d never started", round+1)
		}
	}
	if _, err := st.SetTopicFreshLoopMode(context.Background(), tp.ID, false); err != nil {
		t.Fatalf("stop loop: %v", err)
	}
	eng.Wait()
}
