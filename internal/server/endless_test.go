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

func TestHTTPEndlessModeValidationTogglePingBlockAndCancel(t *testing.T) {
	t.Parallel()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "endless-http.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	_, err = st.CreateAgent(ctx, store.Agent{
		ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}

	var calls atomic.Int32
	mock := runtime.NewMockRunner()
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		calls.Add(1)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "阶段汇报完成"})
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)

	eng := engine.New(st, reg)
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 0)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Creating an endless topic without leadAgentId must be rejected with 400.
	resp, err := http.Post(ts.URL+"/api/v1/topics", "application/json", strings.NewReader(`{"title":"无效无穷","endlessMode":true}`))
	if err != nil {
		t.Fatalf("post create topic: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 when endlessMode=true without leadAgentId, got %d", resp.StatusCode)
	}

	// 2. Create normal topic with coordinator, post a message so it settles to idle.
	resp, err = http.Post(ts.URL+"/api/v1/topics", "application/json", strings.NewReader(`{"title":"可开启无穷","leadAgentId":"claude"}`))
	if err != nil || resp.StatusCode != http.StatusCreated {
		t.Fatalf("create topic failed: err=%v status=%v", err, resp.StatusCode)
	}
	var tp store.Topic
	_ = json.NewDecoder(resp.Body).Decode(&tp)
	_ = resp.Body.Close()

	resp, err = http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/messages", "application/json", strings.NewReader(`{"content":"先做一轮"}`))
	if err != nil || resp.StatusCode != http.StatusCreated {
		t.Fatalf("post msg failed: err=%v status=%v", err, resp.StatusCode)
	}
	_ = resp.Body.Close()
	eng.Wait()

	if calls.Load() != 1 {
		t.Fatalf("expected 1 normal turn before enabling endless, got %d", calls.Load())
	}

	// 3. PATCH endlessMode=true should immediately wake coordinator and run autonomously.
	req, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/topics/"+tp.ID, bytes.NewBufferString(`{"endlessMode":true}`))
	req.Header.Set("Content-Type", "application/json")
	pResp, err := http.DefaultClient.Do(req)
	if err != nil || pResp.StatusCode != http.StatusOK {
		t.Fatalf("patch endlessMode=true failed: err=%v status=%v", err, pResp.StatusCode)
	}
	var patched store.Topic
	_ = json.NewDecoder(pResp.Body).Decode(&patched)
	_ = pResp.Body.Close()
	if !patched.EndlessMode {
		t.Fatalf("expected endlessMode=true after PATCH")
	}

	// 4. Ping endpoint must reject requests while endlessMode is active.
	pingResp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/ping", "application/json", strings.NewReader(`{"fromAgentId":"claude","reason":"问人类一下"}`))
	if err != nil {
		t.Fatalf("post ping: %v", err)
	}
	_ = pingResp.Body.Close()
	if pingResp.StatusCode == http.StatusOK {
		t.Fatalf("expected ping to be blocked in endless mode, got 200")
	}

	// Wait until autonomous round 2+ executes.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && calls.Load() < 2 {
		time.Sleep(10 * time.Millisecond)
	}
	if calls.Load() < 2 {
		t.Fatalf("expected coordinator to resume autonomously after enabling endless mode, calls=%d", calls.Load())
	}

	// 5. Cancel endpoint must stop and turn off endlessMode.
	cResp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/cancel", "application/json", strings.NewReader(`{}`))
	if err != nil || cResp.StatusCode != http.StatusOK {
		t.Fatalf("post cancel failed: err=%v status=%v", err, cResp.StatusCode)
	}
	_ = cResp.Body.Close()
	eng.Wait()

	finalTP, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("get final topic: %v", err)
	}
	if finalTP.EndlessMode || finalTP.Status != store.TopicIdle {
		t.Fatalf("expected endlessMode=false and idle after Cancel, got endless=%v status=%s", finalTP.EndlessMode, finalTP.Status)
	}
}

func TestHTTPEndlessGoalManualLockAndClear(t *testing.T) {
	t.Parallel()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "endless-goal-http.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	_, err = st.CreateAgent(ctx, store.Agent{
		ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Create topic with manual endlessGoal.
	resp, err := http.Post(ts.URL+"/api/v1/topics", "application/json", strings.NewReader(`{"title":"目标接口测试","leadAgentId":"claude","endlessGoal":"目标：初始人工目标"}`))
	if err != nil || resp.StatusCode != http.StatusCreated {
		t.Fatalf("create topic failed: err=%v status=%v", err, resp.StatusCode)
	}
	var tp store.Topic
	_ = json.NewDecoder(resp.Body).Decode(&tp)
	_ = resp.Body.Close()
	if tp.EndlessGoal != "目标：初始人工目标" || tp.EndlessGoalSource != store.EndlessGoalSourceManual {
		t.Fatalf("unexpected initial goal: %+v", tp)
	}

	// 2. PATCH endlessGoal updates text and keeps manual lock.
	req, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/topics/"+tp.ID, bytes.NewBufferString(`{"endlessGoal":"目标：修订后\n红线：禁手工解法"}`))
	req.Header.Set("Content-Type", "application/json")
	pResp, err := http.DefaultClient.Do(req)
	if err != nil || pResp.StatusCode != http.StatusOK {
		t.Fatalf("patch goal failed: err=%v status=%v", err, pResp.StatusCode)
	}
	var updated store.Topic
	_ = json.NewDecoder(pResp.Body).Decode(&updated)
	_ = pResp.Body.Close()
	if updated.EndlessGoal != "目标：修订后\n红线：禁手工解法" || updated.EndlessGoalSource != store.EndlessGoalSourceManual {
		t.Fatalf("unexpected updated goal: %+v", updated)
	}

	// 3. Clearing endlessGoal resets both goal and source so coordinator can draft again.
	req2, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/topics/"+tp.ID, bytes.NewBufferString(`{"endlessGoal":"   "}`))
	req2.Header.Set("Content-Type", "application/json")
	pResp2, err := http.DefaultClient.Do(req2)
	if err != nil || pResp2.StatusCode != http.StatusOK {
		t.Fatalf("clear goal failed: err=%v status=%v", err, pResp2.StatusCode)
	}
	var cleared store.Topic
	_ = json.NewDecoder(pResp2.Body).Decode(&cleared)
	_ = pResp2.Body.Close()
	if cleared.EndlessGoal != "" || cleared.EndlessGoalSource != "" {
		t.Fatalf("expected cleared goal and source, got %+v", cleared)
	}
}
