package server

import (
	"net/http"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestRSIV4NarrowWriteAndRemote403(t *testing.T) {
	t.Parallel()
	srv, _, _, _ := newTestServer(t, store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true})
	h := srv.Handler()
	if rec := doReq(t, h, http.MethodPost, "/api/v1/topics", `{"title":"远端","leadAgentId":"claude","endlessMode":true}`, withRemoteTunnel); rec.Code != http.StatusForbidden {
		t.Fatalf("remote create status=%d", rec.Code)
	}
	var tp store.Topic
	postJSON(t, h, "/api/v1/topics", `{"title":"本地","leadAgentId":"claude"}`, http.StatusCreated, &tp)
	patchJSON(t, h, "/api/v1/topics/"+tp.ID, `{"endlessMode":true}`, nil)
	for _, body := range []string{`{"endlessMode":false}`, `{"endlessGoal":"远端"}`, `{"leadAgentId":""}`} {
		if rec := doReq(t, h, http.MethodPatch, "/api/v1/topics/"+tp.ID, body, withRemoteTunnel); rec.Code != http.StatusForbidden {
			t.Fatalf("remote PATCH %s status=%d", body, rec.Code)
		}
	}
	if rec := doReq(t, h, http.MethodPut, "/api/v1/topics/"+tp.ID+"/endless-goal", `{"goal":"远端"}`, withRemoteTunnel); rec.Code != http.StatusForbidden {
		t.Fatalf("remote goal status=%d", rec.Code)
	}
	patchJSON(t, h, "/api/v1/topics/"+tp.ID, `{"endlessMode":false}`, nil)
	patchJSON(t, h, "/api/v1/topics/"+tp.ID, `{"title":"只改标题"}`, &tp)
	if tp.EndlessMode || tp.Title != "只改标题" {
		t.Fatalf("plain title changed mode: %+v", tp)
	}
}
