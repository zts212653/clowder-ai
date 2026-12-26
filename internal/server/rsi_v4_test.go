package server

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestTopicRSIRemoteTunnelAndWaitEndpoint(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t, store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true})
	h := srv.Handler()

	rec := doReq(t, h, http.MethodPost, "/api/v1/topics", `{"title":"远端RSI","leadAgentId":"claude","endlessMode":true}`, withRemoteTunnel)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("remote create endlessMode status=%d want 403 body=%s", rec.Code, rec.Body.String())
	}
	rec = doReq(t, h, http.MethodPost, "/api/v1/topics", `{"title":"远端目标","leadAgentId":"claude","endlessGoal":"远端篡改"}`, withRemoteTunnel)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("remote create endlessGoal status=%d want 403", rec.Code)
	}

	var tp store.Topic
	postJSON(t, h, "/api/v1/topics", `{"title":"本地RSI","leadAgentId":"claude"}`, http.StatusCreated, &tp)
	for _, body := range []string{`{"endlessMode":true}`, `{"endlessGoal":"远端改目标"}`} {
		rec = doReq(t, h, http.MethodPatch, "/api/v1/topics/"+tp.ID, body, withRemoteTunnel)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("remote PATCH %s status=%d want 403", body, rec.Code)
		}
	}

	rec = doReq(t, h, http.MethodPost, "/api/v1/topics/"+tp.ID+"/wait", `{"durationSec":60}`, withRemoteTunnel)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("remote wait status=%d want 403", rec.Code)
	}
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/wait", `{"durationSec":60,"reason":"未开启"}`, http.StatusBadRequest, nil)
	patchJSON(t, h, "/api/v1/topics/"+tp.ID, `{"endlessMode":true}`, nil)
	rec = doReq(t, h, http.MethodPatch, "/api/v1/topics/"+tp.ID, `{"leadAgentId":""}`, withRemoteTunnel)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("remote clearing lead on endless topic status=%d want 403", rec.Code)
	}
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/wait", `{"durationSec":9}`, http.StatusBadRequest, nil)
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/wait", `{"durationSec":21601}`, http.StatusBadRequest, nil)
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/wait", `{"durationSec":300,"reason":"等外部卡空闲","fromAgentId":"claude"}`, http.StatusOK, nil)

	var patched store.Topic
	patchJSON(t, h, "/api/v1/topics/"+tp.ID, `{"endlessGoal":"本地新目标"}`, &patched)
	if patched.EndlessGoal != "本地新目标" || patched.EndlessGoalSource != store.EndlessGoalSourceManual || !patched.EndlessMode {
		t.Fatalf("local PATCH did not persist goal/mode: %+v", patched)
	}
	patchJSON(t, h, "/api/v1/topics/"+tp.ID, `{"endlessMode":false}`, &patched)
	if patched.EndlessMode {
		t.Fatalf("local PATCH failed to disable endless mode: %+v", patched)
	}
	// Plain title edit must never revive a stopped RSI topic.
	patchJSON(t, h, "/api/v1/topics/"+tp.ID, `{"title":"仅改标题不复活"}`, &patched)
	if patched.EndlessMode || patched.Title != "仅改标题不复活" {
		t.Fatalf("plain title PATCH revived endless mode: %+v", patched)
	}

	// Validation failures must happen before any topic write (no half-commit).
	var noLead store.Topic
	postJSON(t, h, "/api/v1/topics", `{"title":"无lead话题"}`, http.StatusCreated, &noLead)
	doJSON(t, h, http.MethodPatch, "/api/v1/topics/"+noLead.ID, `{"title":"不应写入","endlessMode":true}`, http.StatusBadRequest, nil)
	if got, _ := st.GetTopic(ctx, noLead.ID); got.Title != "无lead话题" || got.EndlessMode {
		t.Fatalf("rejected endlessMode PATCH partially wrote topic: %+v", got)
	}
	var overGoal store.Topic
	postJSON(t, h, "/api/v1/topics", `{"title":"超长目标话题","leadAgentId":"claude"}`, http.StatusCreated, &overGoal)
	overBody := `{"title":"不应写入","endlessGoal":"` + strings.Repeat("长", store.MaxSummaryRunes+1) + `"}`
	doJSON(t, h, http.MethodPatch, "/api/v1/topics/"+overGoal.ID, overBody, http.StatusBadRequest, nil)
	if got, _ := st.GetTopic(ctx, overGoal.ID); got.Title != "超长目标话题" {
		t.Fatalf("rejected endlessGoal PATCH partially wrote topic: %+v", got)
	}
}
