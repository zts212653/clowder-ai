package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestQueueHTTPAPIControlFlow(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "srv-queue.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	started := make(chan struct{}, 1)
	release := make(chan struct{})
	mock := runtime.NewMockRunner()
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		select {
		case started <- struct{}{}:
		default:
		}
		select {
		case <-release:
		case <-ctx.Done():
			emit(runtime.Event{Kind: runtime.EventDone})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
		emit(runtime.Event{Kind: runtime.EventDone})
	}

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	ctx := context.Background()
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "codex", Name: "Codex", DisplayName: "砚砚", Adapter: "mock", Available: true})
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "api-queue"}, nil)

	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	defer close(release)

	// Start active run.
	resp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/messages", "application/json", bytes.NewReader([]byte(`{"content":"@砚砚 first"}`)))
	if err != nil || resp.StatusCode != http.StatusCreated {
		t.Fatalf("post first: err=%v status=%v", err, resp)
	}
	resp.Body.Close()
	<-started

	// Post two queued messages.
	postQueued := func(content string) string {
		b, _ := json.Marshal(map[string]any{"content": content, "delivery": "queue"})
		r, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/messages", "application/json", bytes.NewReader(b))
		if err != nil || r.StatusCode != http.StatusCreated {
			t.Fatalf("post queued: err=%v status=%v", err, r)
		}
		defer r.Body.Close()
		var out engine.PostResult
		_ = json.NewDecoder(r.Body).Decode(&out)
		if !out.Queued || out.QueuedEntry == nil {
			t.Fatalf("expected queued response, got %+v", out)
		}
		return out.QueuedEntry.ID
	}
	id1 := postQueued("@砚砚 q1")
	id2 := postQueued("@砚砚 q2")

	// GET /queue
	getResp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/queue")
	if err != nil || getResp.StatusCode != http.StatusOK {
		t.Fatalf("get queue: err=%v resp=%v", err, getResp)
	}
	var snap engine.TopicQueueSnapshot
	_ = json.NewDecoder(getResp.Body).Decode(&snap)
	getResp.Body.Close()
	if len(snap.Items) != 2 || snap.Items[0].ID != id1 {
		t.Fatalf("unexpected queue snapshot: %+v", snap)
	}

	// PATCH /queue/order
	ordBody, _ := json.Marshal(map[string]any{
		"expectedRevision": snap.Revision,
		"orderedIds":       []string{id2, id1},
	})
	req, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/topics/"+tp.ID+"/queue/order", bytes.NewReader(ordBody))
	ordResp, err := http.DefaultClient.Do(req)
	if err != nil || ordResp.StatusCode != http.StatusOK {
		t.Fatalf("reorder: err=%v status=%v", err, ordResp)
	}
	_ = json.NewDecoder(ordResp.Body).Decode(&snap)
	ordResp.Body.Close()
	if snap.Items[0].ID != id2 {
		t.Fatalf("expected id2 first after reorder, got %+v", snap.Items)
	}

	// DELETE /queue/{id1}?recall=1
	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/topics/"+tp.ID+"/queue/"+id1+"?recall=1", nil)
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil || delResp.StatusCode != http.StatusOK {
		t.Fatalf("recall delete: err=%v status=%v", err, delResp)
	}
	var delOut engine.DeleteQueueResult
	_ = json.NewDecoder(delResp.Body).Decode(&delOut)
	delResp.Body.Close()
	if delOut.Recalled == nil || delOut.Recalled.Content != "@砚砚 q1" || len(delOut.Queue.Items) != 1 {
		t.Fatalf("unexpected recall response: %+v", delOut)
	}

	// Cancel running with keepQueue=true -> keeps id2 and pauses queue.
	cResp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/cancel", "application/json", bytes.NewReader([]byte(`{"keepQueue":true}`)))
	if err != nil || cResp.StatusCode != http.StatusOK {
		t.Fatalf("cancel keepQueue: err=%v status=%v", err, cResp)
	}
	cResp.Body.Close()

	getResp2, _ := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/queue")
	var snap2 engine.TopicQueueSnapshot
	_ = json.NewDecoder(getResp2.Body).Decode(&snap2)
	getResp2.Body.Close()
	if !snap2.Paused || len(snap2.Items) != 1 || snap2.Items[0].ID != id2 {
		t.Fatalf("expected paused queue keeping id2, got %+v", snap2)
	}
}

func TestRunningLocalUserOnly(t *testing.T) {
	t.Parallel()
	srv, _, _, _ := newTestServer(t)
	for _, route := range []struct {
		method, path string
		want         int
	}{
		{http.MethodGet, "/api/v1/running", http.StatusOK},
		{http.MethodPost, "/api/v1/topics/cancel-all", http.StatusNoContent},
	} {
		for _, cli := range []string{"1", ""} {
			rec := doReq(t, srv.Handler(), route.method, route.path, nil, withLocal, withHeader("X-Clowder-CLI", cli))
			want := route.want
			if cli != "" {
				want = http.StatusForbidden
			}
			if rec.Code != want {
				t.Errorf("%s cli=%q: %d, want %d", route.path, cli, rec.Code, want)
			}
		}
	}
}
