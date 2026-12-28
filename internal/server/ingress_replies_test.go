package server

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestIngressReplyStream(t *testing.T) {
	t.Parallel()
	s, eng := setupIngressTestServer(t)
	h := s.Handler()
	var created struct {
		Token string `json:"token"`
	}
	postJSON(t, h, "/api/v1/ingress/sources", map[string]any{"id": "pilot", "name": "Pilot", "defaultTargets": []string{"codex"}, "defaultMode": "wake"}, 201, &created)
	auth := withHeader("Authorization", "Bearer "+created.Token)
	const url = "/api/v1/ingest/pilot/events"
	for _, path := range []string{url, "/api/v1/ingest/other/events"} {
		if rec := doReq(t, h, "GET", path, nil, withHeader("Authorization", "Bearer wrong")); rec.Code != 401 {
			t.Fatal(rec.Code)
		}
	}
	if rec := doReq(t, h, "GET", url+"?after=bad", nil, auth); rec.Code != 400 {
		t.Fatal(rec.Code)
	}
	if rec := doReq(t, h, "GET", "/api/v1/local/events/pilot/events", nil, withRemoteAddr("192.0.2.1:42")); rec.Code != 403 {
		t.Fatal(rec.Code)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	deadline := func(r *http.Request) { *r = *r.WithContext(ctx) }
	assertClosed := func(id, cursor string) {
		t.Helper()
		rec := doReq(t, h, "GET", url+"?requestMessageId="+id, nil, auth, deadline, withHeader("Last-Event-ID", cursor))
		if ctx.Err() != nil || rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), "event: reply") {
			t.Fatalf("expected empty stream for %s: %d %s %v", id, rec.Code, rec.Body.String(), ctx.Err())
		}
	}
	var after string
	for i := range 2 {
		var res engine.EventResult
		postJSON(t, h, "/api/v1/ingest/pilot", map[string]any{"body": "test", "topicKey": "thread"}, 202, &res, auth)
		eng.Wait()
		rows, err := s.store.IngressReplies(ctx, "pilot", res.MessageID, false, 0)
		if err != nil || len(rows) == 0 {
			t.Fatalf("no replies: %+v %v", res, err)
		}
		rec := doReq(t, h, "GET", url+"?requestMessageId="+res.MessageID, nil, auth, deadline, withHeader("Last-Event-ID", after))
		body := rec.Body.String()
		last := rows[len(rows)-1]
		after = strconv.FormatInt(last.Cursor, 10)
		if rec.Code != 200 || !strings.Contains(body, "id: "+after+"\nevent: reply\n") || !strings.Contains(body, `"final":true`) || !strings.Contains(body, res.MessageID) {
			t.Fatalf("%d: %s", i, body)
		}
		assertClosed(res.MessageID, after)
	}
	var recorded engine.EventResult
	mustJSON(t, doReq(t, h, "POST", "/api/v1/ingest/pilot", map[string]any{"body": "record", "mode": "record"}, auth), http.StatusAccepted, &recorded)
	assertClosed(recorded.MessageID, "")
	local, err := eng.IngestEvent(ctx, engine.EventInput{Local: true, SourceID: "pilot", Targets: []string{"codex"}, Mode: store.EventModeWake, Body: "local"})
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if rows, err := s.store.IngressReplies(ctx, "pilot", local.MessageID, false, 0); err != nil || len(rows) != 0 {
		t.Fatalf("local leak %+v %v", rows, err)
	}
	rec := doReq(t, h, "GET", "/api/v1/local/events/pilot/events?requestMessageId="+local.MessageID, nil, withLocal, deadline)
	if !strings.Contains(rec.Body.String(), `"final":true`) {
		t.Fatal(rec.Body.String())
	}
}
