package server

import (
	"context"
	"net/http"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestTopicReadValidationAndCompatibility(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "校验已读水位"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	var msgs []store.Message
	for i := 0; i < 3; i++ {
		msg, err := st.CreateMessage(ctx, store.Message{
			TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent,
			AgentID: "pi", Content: "回复消息", Status: store.StatusComplete,
		})
		if err != nil {
			t.Fatal(err)
		}
		msgs = append(msgs, msg)
	}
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
			t.Fatalf("lastReadSeq=%d unread=%d (want %d, %d)", got.LastReadSeq, got.UnreadCount, wantSeq, wantUnread)
		}
	}
	checkState(msgs[0].Seq, 2)

	// Missing topic returns 404 on /unread.
	postJSON(t, h, "/api/v1/topics/nonexistent-id/unread", nil, http.StatusNotFound, nil)

	// Malformed JSON, type mismatch, trailing tokens, and non-positive upToSeq return 400 without mutating watermark.
	for _, raw := range []string{`{"upToSeq":"12"}`, `{`, `{"upToSeq":2} extra`, `{"upToSeq":2}{}`, `{"upToSeq":0}`, `{"upToSeq":-1}`} {
		postJSON(t, h, "/api/v1/topics/"+tp.ID+"/read", raw, http.StatusBadRequest, nil)
		checkState(msgs[0].Seq, 2)
	}

	// Positive upToSeq advances partially.
	var partial store.Topic
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/read", `{"upToSeq":2}`, http.StatusOK, &partial)
	if partial.LastReadSeq != msgs[1].Seq || partial.UnreadCount != 1 {
		t.Fatalf("partial read: seq=%d unread=%d, want %d/1", partial.LastReadSeq, partial.UnreadCount, msgs[1].Seq)
	}
	checkState(msgs[1].Seq, 1)

	// `{}` / nil / whitespace bodies all mark all messages read.
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/read", `{}`, http.StatusOK, nil)
	checkState(msgs[2].Seq, 0)

	for _, body := range []any{nil, "  \n "} {
		if _, err := st.MarkTopicUnread(ctx, tp.ID); err != nil {
			t.Fatal(err)
		}
		checkState(msgs[1].Seq, 1)
		postJSON(t, h, "/api/v1/topics/"+tp.ID+"/read", body, http.StatusOK, nil)
		checkState(msgs[2].Seq, 0)
	}
}

func TestTopicReadClampsFutureUpToSeq(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "上界钳制回归"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	postRead := func(payload string) store.Topic {
		t.Helper()
		var out store.Topic
		postJSON(t, h, "/api/v1/topics/"+tp.ID+"/read", payload, http.StatusOK, &out)
		return out
	}
	getTopic := func() store.Topic {
		t.Helper()
		var env struct {
			Topic store.Topic `json:"topic"`
		}
		getJSON(t, h, "/api/v1/topics/"+tp.ID, &env)
		return env.Topic
	}

	// 1. Empty topic with huge upToSeq clamps to 0.
	if got := postRead(`{"upToSeq":999999}`); got.LastReadSeq != 0 || got.UnreadCount != 0 {
		t.Fatalf("empty topic huge upToSeq: got seq=%d unread=%d", got.LastReadSeq, got.UnreadCount)
	}

	// Subsequent agent/event/schedule messages each increment unreadCount.
	var lastMsg store.Message
	for idx, sender := range []store.SenderType{store.SenderAgent, store.SenderEvent, store.SenderSchedule} {
		m := store.Message{TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: sender, Content: "新消息", Status: store.StatusComplete}
		if sender == store.SenderAgent {
			m.AgentID = "pi"
		}
		created, err := st.CreateMessage(ctx, m)
		if err != nil {
			t.Fatal(err)
		}
		lastMsg = created
		if cur := getTopic(); cur.LastReadSeq != 0 || cur.UnreadCount != idx+1 {
			t.Fatalf("after %s: seq=%d unread=%d (want 0, %d)", sender, cur.LastReadSeq, cur.UnreadCount, idx+1)
		}
	}

	// 2. Non-empty topic clamps to maxSeq; lower upToSeq does not regress watermark.
	if got := postRead(`{"upToSeq":999999}`); got.LastReadSeq != lastMsg.Seq || got.UnreadCount != 0 {
		t.Fatalf("non-empty clamp: seq=%d unread=%d (want %d, 0)", got.LastReadSeq, got.UnreadCount, lastMsg.Seq)
	}
	if got := postRead(`{"upToSeq":1}`); got.LastReadSeq != lastMsg.Seq || got.UnreadCount != 0 {
		t.Fatalf("monotonic read: seq=%d unread=%d (want %d, 0)", got.LastReadSeq, got.UnreadCount, lastMsg.Seq)
	}

	// 3. New message after huge upToSeq produces unreadCount=1.
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent,
		AgentID: "pi", Content: "越界读之后的新回复", Status: store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	if afterNew := getTopic(); afterNew.LastReadSeq != lastMsg.Seq || afterNew.UnreadCount != 1 {
		t.Fatalf("after new msg: seq=%d unread=%d (want %d, 1)", afterNew.LastReadSeq, afterNew.UnreadCount, lastMsg.Seq)
	}
}

func TestTopicsReadBatchEndpoint(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()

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

	var lastMsgA store.Message
	for i := 0; i < 2; i++ {
		msg, err := st.CreateMessage(ctx, store.Message{
			TopicID: tpA.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent,
			AgentID: "pi", Content: "回复 A", Status: store.StatusComplete,
		})
		if err != nil {
			t.Fatal(err)
		}
		lastMsgA = msg
	}
	if _, err := st.UpdateTopicStatus(ctx, tpA.ID, store.TopicNeedsReply, "", "请确认"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.MarkTopicUnread(ctx, tpB.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: tpUntouched.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent,
		AgentID: "pi", Content: "回复 C", Status: store.StatusComplete,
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

	// Malformed payload -> 400; empty list -> 200 with 0 topics.
	postJSON(t, h, "/api/v1/topics/read-batch", `{"topicIds":"bad"}`, http.StatusBadRequest, nil)
	var emptyOut, out struct {
		Topics []store.Topic `json:"topics"`
	}
	postJSON(t, h, "/api/v1/topics/read-batch", `{"topicIds":[]}`, http.StatusOK, &emptyOut)
	if len(emptyOut.Topics) != 0 {
		t.Fatalf("empty batch: got %d topics", len(emptyOut.Topics))
	}

	// Batch read deduplicates, ignores blanks/missing IDs, preserves needs_reply & updatedAt.
	postJSON(t, h, "/api/v1/topics/read-batch", map[string]any{
		"topicIds": []string{tpA.ID, " ", tpB.ID, tpA.ID, "nonexistent-topic"},
	}, http.StatusOK, &out)
	if len(out.Topics) != 2 {
		t.Fatalf("expected 2 updated topics, got %d", len(out.Topics))
	}
	byID := map[string]store.Topic{}
	for _, tp := range out.Topics {
		byID[tp.ID] = tp
	}
	gotA, gotB := byID[tpA.ID], byID[tpB.ID]
	if gotA.UnreadCount != 0 || gotA.LastReadSeq != lastMsgA.Seq || gotA.Status != store.TopicNeedsReply || gotA.NeedsReplyNote != "请确认" || !gotA.UpdatedAt.Equal(beforeA.UpdatedAt) {
		t.Fatalf("tpA mismatch after batch read: %+v", gotA)
	}
	if gotB.UnreadCount != 0 || gotB.LastReadSeq != 0 || !gotB.UpdatedAt.Equal(beforeB.UpdatedAt) {
		t.Fatalf("tpB mismatch after batch read: %+v", gotB)
	}
	if gotC, err := st.GetTopic(ctx, tpUntouched.ID); err != nil || gotC.UnreadCount != 1 {
		t.Fatalf("untouched topic must keep unread=1, got %+v err=%v", gotC, err)
	}

	// New message after batch read increments unread back to 1.
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: tpA.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent,
		AgentID: "pi", Content: "批量已读后的新回复", Status: store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	if afterNewA, err := st.GetTopic(ctx, tpA.ID); err != nil || afterNewA.UnreadCount != 1 {
		t.Fatalf("expected tpA unread=1 after new message, got %+v err=%v", afterNewA, err)
	}
}
