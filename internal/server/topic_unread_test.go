package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestTopicUnreadEndpoint(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "unread.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "测试未读接口"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// Mark unread via POST /api/v1/topics/{id}/unread
	resp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/unread", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 OK, got %d", resp.StatusCode)
	}
	var updated store.Topic
	if err := json.NewDecoder(resp.Body).Decode(&updated); err != nil {
		t.Fatal(err)
	}
	if updated.UnreadCount != 1 {
		t.Fatalf("expected unreadCount=1, got %d", updated.UnreadCount)
	}

	// Mark read clears unread back to 0
	respRead, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/read", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer respRead.Body.Close()
	if respRead.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 OK on read, got %d", respRead.StatusCode)
	}
	var cleared store.Topic
	if err := json.NewDecoder(respRead.Body).Decode(&cleared); err != nil {
		t.Fatal(err)
	}
	if cleared.UnreadCount != 0 {
		t.Fatalf("expected unreadCount=0 after read, got %d", cleared.UnreadCount)
	}

	// Missing topic returns 404
	resp404, err := http.Post(ts.URL+"/api/v1/topics/nonexistent-id/unread", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer resp404.Body.Close()
	if resp404.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown topic, got %d", resp404.StatusCode)
	}
}

func TestDecodeJSONAndOptionalJSON(t *testing.T) {
	t.Parallel()
	type payload struct {
		UpToSeq *int64 `json:"upToSeq"`
	}

	if err := decodeJSON(nil, &payload{}); err != io.EOF {
		t.Fatalf("expected io.EOF for nil request in decodeJSON, got %v", err)
	}
	if err := decodeOptionalJSON(nil, &payload{}); err != nil {
		t.Fatalf("expected nil for nil request in decodeOptionalJSON, got %v", err)
	}
	if err := decodeOptionalJSON(&http.Request{}, &payload{}); err != nil {
		t.Fatalf("expected nil for nil body in decodeOptionalJSON, got %v", err)
	}

	for _, body := range []string{"", "   \n\t "} {
		req := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
		var dst payload
		if err := decodeOptionalJSON(req, &dst); err != nil {
			t.Fatalf("expected nil for empty/whitespace body %q, got %v", body, err)
		}
		if dst.UpToSeq != nil {
			t.Fatalf("expected nil UpToSeq for empty body %q, got %v", body, *dst.UpToSeq)
		}
	}

	for _, body := range []string{"{", `{"upToSeq":"12"}`, `{"upToSeq":1} extra`, `{"upToSeq":1}{}`} {
		req := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
		var dst payload
		if err := decodeOptionalJSON(req, &dst); err == nil {
			t.Fatalf("expected error for invalid body %q, got nil", body)
		}
	}

	req := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"upToSeq":7}   `))
	var dst payload
	if err := decodeOptionalJSON(req, &dst); err != nil {
		t.Fatalf("expected valid body with trailing whitespace to succeed, got %v", err)
	}
	if dst.UpToSeq == nil || *dst.UpToSeq != 7 {
		t.Fatalf("expected upToSeq=7, got %+v", dst.UpToSeq)
	}
}

func TestTopicReadValidationAndCompatibility(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "read-validation.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "校验已读水位"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	var msgs []store.Message
	for i := 0; i < 3; i++ {
		msg, err := st.CreateMessage(ctx, store.Message{
			TopicID:    tp.ID,
			Channel:    store.ChannelPublic,
			SenderType: store.SenderAgent,
			AgentID:    "pi",
			Content:    "回复消息",
			Status:     store.StatusComplete,
		})
		if err != nil {
			t.Fatal(err)
		}
		msgs = append(msgs, msg)
	}

	// Advance watermark to msg[0] so 2 messages remain unread.
	if _, err := st.MarkTopicRead(ctx, tp.ID, msgs[0].Seq); err != nil {
		t.Fatal(err)
	}

	checkState := func(wantSeq int64, wantUnread int) {
		t.Helper()
		got, err := st.GetTopic(ctx, tp.ID)
		if err != nil {
			t.Fatal(err)
		}
		if got.LastReadSeq != wantSeq || got.UnreadCount != wantUnread {
			t.Fatalf("unexpected topic state: lastReadSeq=%d unreadCount=%d (want lastReadSeq=%d unreadCount=%d)",
				got.LastReadSeq, got.UnreadCount, wantSeq, wantUnread)
		}
	}
	checkState(msgs[0].Seq, 2)

	// Malformed JSON, type mismatch, trailing tokens, and non-positive upToSeq must all return 400
	// without modifying lastReadSeq or unreadCount.
	invalidPayloads := []string{
		`{"upToSeq":"12"}`,
		`{`,
		`{"upToSeq":2} extra`,
		`{"upToSeq":2}{}`,
		`{"upToSeq":0}`,
		`{"upToSeq":-1}`,
	}
	for _, raw := range invalidPayloads {
		resp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/read", "application/json", strings.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("payload %q: expected 400 Bad Request, got %d", raw, resp.StatusCode)
		}
		checkState(msgs[0].Seq, 2)
	}

	// Explicit positive upToSeq advances only up to that seq.
	respPartial, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/read", "application/json", strings.NewReader(`{"upToSeq":2}`))
	if err != nil {
		t.Fatal(err)
	}
	var partial store.Topic
	if err := json.NewDecoder(respPartial.Body).Decode(&partial); err != nil {
		respPartial.Body.Close()
		t.Fatal(err)
	}
	respPartial.Body.Close()
	if respPartial.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for positive upToSeq, got %d", respPartial.StatusCode)
	}
	if partial.LastReadSeq != msgs[1].Seq || partial.UnreadCount != 1 {
		t.Fatalf("expected partial read seq=%d unread=1, got seq=%d unread=%d", msgs[1].Seq, partial.LastReadSeq, partial.UnreadCount)
	}
	checkState(msgs[1].Seq, 1)

	// Empty JSON object `{}` marks all messages read (backward compatible).
	respObj, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/read", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	respObj.Body.Close()
	if respObj.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for {}, got %d", respObj.StatusCode)
	}
	checkState(msgs[2].Seq, 0)

	// Mark unread again, then verify empty body (nil) and whitespace body mark all read.
	for _, tc := range []struct {
		name string
		body io.Reader
	}{
		{name: "nil body", body: nil},
		{name: "whitespace body", body: strings.NewReader("  \n ")},
	} {
		if _, err := st.MarkTopicUnread(ctx, tp.ID); err != nil {
			t.Fatal(err)
		}
		checkState(msgs[1].Seq, 1)

		resp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/read", "application/json", tc.body)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s: expected 200, got %d", tc.name, resp.StatusCode)
		}
		checkState(msgs[2].Seq, 0)
	}
}

func TestOptionalJSONEndpointsRejectMalformedBody(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "optional-json.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	srv.SetHandoverHandler(func(ctx context.Context, req HandoverRequest) (HandoverResult, error) {
		return HandoverResult{Status: "ok"}, nil
	})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "可选 JSON 校验"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// handleCancel accepts empty body and {}
	for _, body := range []io.Reader{nil, strings.NewReader(`{}`)} {
		resp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/cancel", "application/json", body)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("handleCancel valid optional body: expected 200, got %d", resp.StatusCode)
		}
	}

	cases := []struct {
		name string
		path string
		body string
	}{
		{name: "cancel malformed", path: "/api/v1/topics/" + tp.ID + "/cancel", body: `{`},
		{name: "cancel wrong type", path: "/api/v1/topics/" + tp.ID + "/cancel", body: `{"keepQueue":"yes"}`},
		{name: "cancel trailing", path: "/api/v1/topics/" + tp.ID + "/cancel", body: `{} extra`},
		{name: "approval cancel malformed", path: "/api/v1/approvals/nonexistent/cancel", body: `{`},
		{name: "approval cancel wrong type", path: "/api/v1/approvals/nonexistent/cancel", body: `{"reason":123}`},
		{name: "cli check malformed", path: "/api/v1/cli-updates/check", body: `{`},
		{name: "cli check wrong type", path: "/api/v1/cli-updates/check", body: `{"force":"yes"}`},
		{name: "local handover malformed", path: "/api/v1/local/handover", body: `{`},
	}
	for _, tc := range cases {
		resp, err := http.Post(ts.URL+tc.path, "application/json", strings.NewReader(tc.body))
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("%s (%s): expected 400 Bad Request, got %d", tc.name, tc.path, resp.StatusCode)
		}
	}
}

func TestTopicReadClampsFutureUpToSeq(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "read-clamp.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "上界钳制回归"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	postRead := func(payload string) store.Topic {
		t.Helper()
		resp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/read", "application/json", strings.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("POST /read %q: expected 200 OK, got %d", payload, resp.StatusCode)
		}
		var out store.Topic
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}

	getTopic := func() store.Topic {
		t.Helper()
		resp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /topics/%s: expected 200 OK, got %d", tp.ID, resp.StatusCode)
		}
		var env struct {
			Topic store.Topic `json:"topic"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&env); err != nil {
			t.Fatal(err)
		}
		return env.Topic
	}

	// 1. Empty topic with huge upToSeq must clamp to 0 instead of pushing watermark into the future.
	got := postRead(`{"upToSeq":999999}`)
	if got.LastReadSeq != 0 || got.UnreadCount != 0 {
		t.Fatalf("empty topic huge upToSeq: expected lastReadSeq=0 unread=0, got lastReadSeq=%d unread=%d",
			got.LastReadSeq, got.UnreadCount)
	}

	// Subsequent agent/event/schedule messages must produce unreadCount > 0.
	var lastMsg store.Message
	for idx, sender := range []store.SenderType{store.SenderAgent, store.SenderEvent, store.SenderSchedule} {
		m := store.Message{
			TopicID:    tp.ID,
			Channel:    store.ChannelPublic,
			SenderType: sender,
			Content:    "新消息",
			Status:     store.StatusComplete,
		}
		if sender == store.SenderAgent {
			m.AgentID = "pi"
		}
		created, err := st.CreateMessage(ctx, m)
		if err != nil {
			t.Fatal(err)
		}
		lastMsg = created
		cur := getTopic()
		if cur.LastReadSeq != 0 || cur.UnreadCount != idx+1 {
			t.Fatalf("after %s message: expected lastReadSeq=0 unread=%d, got lastReadSeq=%d unread=%d",
				sender, idx+1, cur.LastReadSeq, cur.UnreadCount)
		}
	}

	// 2. Non-empty topic with huge upToSeq must clamp to current maxSeq.
	got = postRead(`{"upToSeq":999999}`)
	if got.LastReadSeq != lastMsg.Seq || got.UnreadCount != 0 {
		t.Fatalf("non-empty topic huge upToSeq: expected lastReadSeq=%d unread=0, got lastReadSeq=%d unread=%d",
			lastMsg.Seq, got.LastReadSeq, got.UnreadCount)
	}

	// Lower upToSeq does not regress watermark.
	got = postRead(`{"upToSeq":1}`)
	if got.LastReadSeq != lastMsg.Seq || got.UnreadCount != 0 {
		t.Fatalf("monotonic read: expected lastReadSeq=%d unread=0, got lastReadSeq=%d unread=%d",
			lastMsg.Seq, got.LastReadSeq, got.UnreadCount)
	}

	// A new agent message arriving after huge upToSeq must increment unreadCount to 1.
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:    tp.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderAgent,
		AgentID:    "pi",
		Content:    "越界读之后的新回复",
		Status:     store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	afterNew := getTopic()
	if afterNew.LastReadSeq != lastMsg.Seq || afterNew.UnreadCount != 1 {
		t.Fatalf("after new agent msg: expected lastReadSeq=%d unread=1, got lastReadSeq=%d unread=%d",
			lastMsg.Seq, afterNew.LastReadSeq, afterNew.UnreadCount)
	}
}

func TestTopicsReadBatchEndpoint(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "read-batch.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ctx := context.Background()
	tpA, err := st.CreateTopic(ctx, store.Topic{Title: "批量已读 A"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	tpB, err := st.CreateTopic(ctx, store.Topic{Title: "批量已读 B"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	tpUntouched, err := st.CreateTopic(ctx, store.Topic{Title: "不处理 C"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// tpA: 2 agent messages + needs_reply status (batch read must clear unread without changing status).
	var lastMsgA store.Message
	for i := 0; i < 2; i++ {
		msg, err := st.CreateMessage(ctx, store.Message{
			TopicID:    tpA.ID,
			Channel:    store.ChannelPublic,
			SenderType: store.SenderAgent,
			AgentID:    "pi",
			Content:    "回复 A",
			Status:     store.StatusComplete,
		})
		if err != nil {
			t.Fatal(err)
		}
		lastMsgA = msg
	}
	if _, err := st.UpdateTopicStatus(ctx, tpA.ID, store.TopicNeedsReply, "", "请确认"); err != nil {
		t.Fatal(err)
	}

	// tpB: manually marked unread with no messages.
	if _, err := st.MarkTopicUnread(ctx, tpB.ID); err != nil {
		t.Fatal(err)
	}

	// tpUntouched: 1 unread agent message that must remain untouched.
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:    tpUntouched.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderAgent,
		AgentID:    "pi",
		Content:    "回复 C",
		Status:     store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}

	beforeA, err := st.GetTopic(ctx, tpA.ID)
	if err != nil {
		t.Fatal(err)
	}
	beforeB, err := st.GetTopic(ctx, tpB.ID)
	if err != nil {
		t.Fatal(err)
	}
	if beforeA.UnreadCount != 2 || beforeB.UnreadCount != 1 {
		t.Fatalf("unexpected initial unread counts: A=%d B=%d", beforeA.UnreadCount, beforeB.UnreadCount)
	}

	// Malformed payload returns 400.
	respBad, err := http.Post(ts.URL+"/api/v1/topics/read-batch", "application/json", strings.NewReader(`{"topicIds":"bad"}`))
	if err != nil {
		t.Fatal(err)
	}
	respBad.Body.Close()
	if respBad.StatusCode != http.StatusBadRequest {
		t.Fatalf("malformed body: expected 400, got %d", respBad.StatusCode)
	}

	// Empty list succeeds with empty topics slice.
	respEmpty, err := http.Post(ts.URL+"/api/v1/topics/read-batch", "application/json", strings.NewReader(`{"topicIds":[]}`))
	if err != nil {
		t.Fatal(err)
	}
	var emptyOut struct {
		Topics []store.Topic `json:"topics"`
	}
	if err := json.NewDecoder(respEmpty.Body).Decode(&emptyOut); err != nil {
		respEmpty.Body.Close()
		t.Fatal(err)
	}
	respEmpty.Body.Close()
	if respEmpty.StatusCode != http.StatusOK || len(emptyOut.Topics) != 0 {
		t.Fatalf("empty batch: expected 200 and 0 topics, got status=%d len=%d", respEmpty.StatusCode, len(emptyOut.Topics))
	}

	// Batch read with duplicates, blank strings, and nonexistent ID marks A & B cleanly.
	payload, _ := json.Marshal(map[string]any{
		"topicIds": []string{tpA.ID, " ", tpB.ID, tpA.ID, "nonexistent-topic"},
	})
	resp, err := http.Post(ts.URL+"/api/v1/topics/read-batch", "application/json", strings.NewReader(string(payload)))
	if err != nil {
		t.Fatal(err)
	}
	var out struct {
		Topics []store.Topic `json:"topics"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		resp.Body.Close()
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("batch read: expected 200, got %d", resp.StatusCode)
	}
	if len(out.Topics) != 2 {
		t.Fatalf("batch read: expected 2 updated topics, got %d", len(out.Topics))
	}

	byID := make(map[string]store.Topic, len(out.Topics))
	for _, tp := range out.Topics {
		byID[tp.ID] = tp
	}
	gotA := byID[tpA.ID]
	gotB := byID[tpB.ID]
	if gotA.UnreadCount != 0 || gotA.LastReadSeq != lastMsgA.Seq {
		t.Fatalf("tpA after batch read: unread=%d lastReadSeq=%d (want 0, %d)", gotA.UnreadCount, gotA.LastReadSeq, lastMsgA.Seq)
	}
	if gotA.Status != store.TopicNeedsReply || gotA.NeedsReplyNote != "请确认" {
		t.Fatalf("tpA status/note must be preserved: status=%s note=%q", gotA.Status, gotA.NeedsReplyNote)
	}
	if !gotA.UpdatedAt.Equal(beforeA.UpdatedAt) {
		t.Fatalf("tpA updatedAt must not bump: before=%v after=%v", beforeA.UpdatedAt, gotA.UpdatedAt)
	}
	if gotB.UnreadCount != 0 || gotB.LastReadSeq != 0 {
		t.Fatalf("tpB after batch read: unread=%d lastReadSeq=%d (want 0, 0)", gotB.UnreadCount, gotB.LastReadSeq)
	}
	if !gotB.UpdatedAt.Equal(beforeB.UpdatedAt) {
		t.Fatalf("tpB updatedAt must not bump: before=%v after=%v", beforeB.UpdatedAt, gotB.UpdatedAt)
	}

	gotC, err := st.GetTopic(ctx, tpUntouched.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotC.UnreadCount != 1 {
		t.Fatalf("untouched topic must keep unread=1, got %d", gotC.UnreadCount)
	}

	// New agent message after batch read increments unread back to 1.
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:    tpA.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderAgent,
		AgentID:    "pi",
		Content:    "批量已读后的新回复",
		Status:     store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	afterNewA, err := st.GetTopic(ctx, tpA.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterNewA.UnreadCount != 1 {
		t.Fatalf("expected tpA unread=1 after new message, got %d", afterNewA.UnreadCount)
	}
}
