package server

import (
	"context"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestTopicRSIRemoteTunnelAndWaitEndpoint(t *testing.T) {
	t.Parallel()
	srv, st, _, _ := newTestServer(t, store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true})
	h := srv.Handler()
	for _, tc := range []struct{ path, body string }{
		{"/api/v1/topics", `{"title":"远端RSI","leadAgentId":"claude","endlessMode":true}`},
		{"/api/v1/topics", `{"title":"远端目标","leadAgentId":"claude","endlessGoal":"篡改"}`},
	} {
		if rec := doReq(t, h, http.MethodPost, tc.path, tc.body, withRemoteTunnel); rec.Code != http.StatusForbidden {
			t.Fatalf("remote create %s status=%d want 403", tc.body, rec.Code)
		}
	}
	var tp store.Topic
	postJSON(t, h, "/api/v1/topics", `{"title":"本地RSI","leadAgentId":"claude"}`, http.StatusCreated, &tp)
	for _, body := range []string{`{"endlessMode":true}`, `{"endlessGoal":"远端改目标"}`} {
		if rec := doReq(t, h, http.MethodPatch, "/api/v1/topics/"+tp.ID, body, withRemoteTunnel); rec.Code != http.StatusForbidden {
			t.Fatalf("remote PATCH %s status=%d want 403", body, rec.Code)
		}
	}
	if rec := doReq(t, h, http.MethodPost, "/api/v1/topics/"+tp.ID+"/wait", `{"durationSec":60}`, withRemoteTunnel); rec.Code != http.StatusForbidden {
		t.Fatalf("remote wait status=%d want 403", rec.Code)
	}
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/wait", `{"durationSec":60,"reason":"未开启"}`, http.StatusBadRequest, nil)
	patchJSON(t, h, "/api/v1/topics/"+tp.ID, `{"endlessMode":true}`, nil)
	if rec := doReq(t, h, http.MethodPatch, "/api/v1/topics/"+tp.ID, `{"leadAgentId":""}`, withRemoteTunnel); rec.Code != http.StatusForbidden {
		t.Fatalf("remote clear lead on endless topic status=%d want 403", rec.Code)
	}
	for _, body := range []string{`{"durationSec":9}`, `{"durationSec":21601}`} {
		postJSON(t, h, "/api/v1/topics/"+tp.ID+"/wait", body, http.StatusBadRequest, nil)
	}
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/wait", `{"durationSec":60,"reason":"空身份"}`, http.StatusBadRequest, nil)
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/wait", `{"durationSec":300,"reason":"等外部卡空闲","fromAgentId":"claude"}`, http.StatusOK, nil)

	var patched store.Topic
	patchJSON(t, h, "/api/v1/topics/"+tp.ID, `{"endlessGoal":"本地新目标"}`, &patched)
	if patched.EndlessGoal != "本地新目标" || patched.EndlessGoalSource != store.EndlessGoalSourceManual || !patched.EndlessMode {
		t.Fatalf("local PATCH goal/mode: %+v", patched)
	}
	patchJSON(t, h, "/api/v1/topics/"+tp.ID, `{"endlessMode":false}`, &patched)
	if patched.EndlessMode {
		t.Fatalf("disable endless: %+v", patched)
	}
	patchJSON(t, h, "/api/v1/topics/"+tp.ID, `{"title":"仅改标题不复活"}`, &patched)
	if patched.EndlessMode || patched.Title != "仅改标题不复活" {
		t.Fatalf("plain title PATCH revived endless: %+v", patched)
	}

	var noLead store.Topic
	postJSON(t, h, "/api/v1/topics", `{"title":"无lead话题"}`, http.StatusCreated, &noLead)
	doJSON(t, h, http.MethodPatch, "/api/v1/topics/"+noLead.ID, `{"title":"不应写入","endlessMode":true}`, http.StatusBadRequest, nil)
	if got, _ := st.GetTopic(t.Context(), noLead.ID); got.Title != "无lead话题" || got.EndlessMode {
		t.Fatalf("half-commit on endlessMode: %+v", got)
	}
}

func TestRSILeadChangeResumesSleepingTopic(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, mock, _ := newMockTestServer(t,
		store.Agent{ID: "lead-a", Name: "lead-a", DisplayName: "A", Adapter: "mock", Available: true},
		store.Agent{ID: "lead-b", Name: "lead-b", DisplayName: "B", Adapter: "mock", Available: true},
	)
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 0)
	var topicID string
	var aCalls, bCalls atomic.Int32
	startedB := make(chan struct{})
	mock.Handler = func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "lead-b" {
			bCalls.Add(1)
			close(startedB)
			<-runCtx.Done()
			return
		}
		aCalls.Add(1)
		if aCalls.Load() == 1 {
			_ = eng.SetEndlessWait(context.Background(), topicID, time.Hour, "", "lead-a")
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "阶段完成"})
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "换统筹接棒", LeadAgentID: "lead-a", EndlessMode: true, EndlessRounds: 2}, nil)
	if err != nil {
		t.Fatal(err)
	}
	topicID = tp.ID
	h := srv.Handler()
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/messages", `{"content":"开始"}`, http.StatusCreated, nil)
	var sleeping store.Topic
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		sleeping, _ = st.GetTopic(ctx, tp.ID)
		if strings.Contains(sleeping.StatusNote, "休眠等待中") {
			break
		}
	}
	if !strings.Contains(sleeping.StatusNote, "休眠等待中") {
		t.Fatalf("lead A did not enter sleep wait: %+v", sleeping)
	}
	beforeRounds := sleeping.EndlessRounds
	patchJSON(t, h, "/api/v1/topics/"+tp.ID, `{"leadAgentId":"lead-b"}`, nil)
	select {
	case <-startedB:
	case <-time.After(5 * time.Second):
		t.Fatal("new lead B did not take over")
	}
	cur, err := st.GetTopic(ctx, tp.ID)
	if err != nil || cur.LeadAgentID != "lead-b" || !cur.EndlessMode || cur.EndlessRounds != beforeRounds || aCalls.Load() != 1 || bCalls.Load() != 1 {
		t.Fatalf("lead change must preserve rounds and hand off: %+v err=%v a=%d b=%d", cur, err, aCalls.Load(), bCalls.Load())
	}
	eng.Cancel(tp.ID, "")
	eng.Wait()
}
