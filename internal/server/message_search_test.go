package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestHandleTopicMessageSearch(t *testing.T) {
	t.Parallel()
	srv, st, _, _ := newTestServer(t)
	ctx := context.Background()

	topic, err := st.CreateTopic(ctx, store.Topic{Title: "API查找测试"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	u1, _ := st.CreateMessage(ctx, store.Message{
		TopicID:    topic.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderUser,
		SenderName: "丰哥",
		Content:    "第一条用户消息",
		Status:     store.StatusComplete,
	})
	_, _ = st.CreateMessage(ctx, store.Message{
		TopicID:    topic.ID,
		Channel:    store.ChannelDM,
		SenderType: store.SenderAgent,
		AgentID:    "cat-dm",
		SenderName: "私聊猫",
		Content:    "秘密",
		Status:     store.StatusComplete,
	})
	a1, _ := st.CreateMessage(ctx, store.Message{
		TopicID:    topic.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderAgent,
		AgentID:    "cat-a",
		SenderName: "宪宪",
		Content:    "收到丰哥",
		Status:     store.StatusComplete,
	})

	// Empty q + senderType=user
	req := httptest.NewRequest(http.MethodGet, "/api/v1/topics/"+topic.ID+"/message-search?senderType=user&limit=10", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	var listRes store.TopicMessageSearchResult
	if err := json.Unmarshal(rec.Body.Bytes(), &listRes); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(listRes.Hits) != 1 || listRes.Hits[0].MessageID != u1.ID {
		t.Fatalf("unexpected hits: %+v", listRes.Hits)
	}
	if len(listRes.Speakers) != 1 || listRes.Speakers[0].AgentID != "cat-a" {
		t.Fatalf("unexpected speakers: %+v", listRes.Speakers)
	}

	// Context around u1
	reqCtx := httptest.NewRequest(http.MethodGet, "/api/v1/topics/"+topic.ID+"/message-search?aroundSeq=1&window=5", nil)
	recCtx := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recCtx, reqCtx)
	if recCtx.Code != http.StatusOK {
		t.Fatalf("context status=%d body=%s", recCtx.Code, recCtx.Body.String())
	}
	var ctxRes store.TopicMessageContextResult
	if err := json.Unmarshal(recCtx.Body.Bytes(), &ctxRes); err != nil {
		t.Fatalf("decode context: %v", err)
	}
	if len(ctxRes.Messages) != 2 || ctxRes.Messages[0].MessageID != u1.ID || ctxRes.Messages[1].MessageID != a1.ID {
		t.Fatalf("unexpected context messages: %+v", ctxRes.Messages)
	}

	// Invalid senderType & invalid context cursors
	for _, path := range []string{
		"/api/v1/topics/" + topic.ID + "/message-search?senderType=system",
		"/api/v1/topics/" + topic.ID + "/message-search?aroundSeq=abc",
		"/api/v1/topics/" + topic.ID + "/message-search?aroundSeq=-1",
		"/api/v1/topics/" + topic.ID + "/message-search?beforeSeq=0",
		"/api/v1/topics/" + topic.ID + "/message-search?afterSeq=bad",
		"/api/v1/topics/" + topic.ID + "/message-search?mode=context",
	} {
		reqBad := httptest.NewRequest(http.MethodGet, path, nil)
		recBad := httptest.NewRecorder()
		srv.Handler().ServeHTTP(recBad, reqBad)
		if recBad.Code != http.StatusBadRequest {
			t.Fatalf("%s: expected 400, got %d body=%s", path, recBad.Code, recBad.Body.String())
		}
	}
}
