package server

import (
	"net/http"
	"strings"
	"testing"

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
	var noLead, overGoal store.Topic
	postJSON(t, h, "/api/v1/topics", `{"title":"无lead话题"}`, http.StatusCreated, &noLead)
	doJSON(t, h, http.MethodPatch, "/api/v1/topics/"+noLead.ID, `{"title":"不应写入","endlessMode":true}`, http.StatusBadRequest, nil)
	if got, _ := st.GetTopic(t.Context(), noLead.ID); got.Title != "无lead话题" || got.EndlessMode {
		t.Fatalf("half-commit on endlessMode: %+v", got)
	}
	postJSON(t, h, "/api/v1/topics", `{"title":"超长目标话题","leadAgentId":"claude"}`, http.StatusCreated, &overGoal)
	overBody := `{"title":"不应写入","endlessGoal":"` + strings.Repeat("长", store.MaxSummaryRunes+1) + `"}`
	doJSON(t, h, http.MethodPatch, "/api/v1/topics/"+overGoal.ID, overBody, http.StatusBadRequest, nil)
	if got, _ := st.GetTopic(t.Context(), overGoal.ID); got.Title != "超长目标话题" {
		t.Fatalf("half-commit on endlessGoal: %+v", got)
	}
}
