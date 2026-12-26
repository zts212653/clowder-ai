package server

import (
	"context"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestSearchHTTP_PerTopicIncludeWorksAndOffset(t *testing.T) {
	t.Parallel()
	srv, st, _, _ := newTestServer(t)
	ctx := context.Background()

	tp1, err := st.CreateTopic(ctx, store.Topic{Title: "热帖一"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic 1: %v", err)
	}
	tp2, err := st.CreateTopic(ctx, store.Topic{Title: "热帖二"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic 2: %v", err)
	}
	for i := 0; i < 6; i++ {
		if _, err := st.CreateMessage(ctx, store.Message{
			TopicID: tp1.ID, SenderType: store.SenderUser,
			Content: "http_search_needle 热帖一内容", Status: store.StatusComplete,
		}); err != nil {
			t.Fatalf("CreateMessage tp1: %v", err)
		}
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp2.ID, SenderType: store.SenderUser,
		Content: "http_search_needle 热帖二内容", Status: store.StatusComplete,
	}); err != nil {
		t.Fatalf("CreateMessage tp2: %v", err)
	}
	if _, _, err := st.PublishWork(ctx, store.PublishWorkParams{
		Slug: "http-search-work", Title: "http_search_needle 作品", Kind: store.WorkKindHTML,
		TopicID: tp1.ID, TopicTitle: tp1.Title, FileName: "index.html", MimeType: "text/html",
	}, func(_ string, _ int) (string, int64, error) {
		return "works/http-search-work/v1/index.html", 11, nil
	}); err != nil {
		t.Fatalf("PublishWork: %v", err)
	}

	q := url.QueryEscape("http_search_needle")
	var flat store.SearchResult
	getJSON(t, srv.Handler(), "/api/v1/search?q="+q, &flat)
	if len(flat.Messages) != 7 || len(flat.Works) != 0 || flat.HasMoreMessages {
		t.Fatalf("default flat contract changed: msgs=%d works=%d hasMore=%v", len(flat.Messages), len(flat.Works), flat.HasMoreMessages)
	}

	var grouped store.SearchResult
	getJSON(t, srv.Handler(), "/api/v1/search?q="+q+"&per_topic=1&include_works=1", &grouped)
	if len(grouped.Messages) != 2 || len(grouped.Works) != 1 || grouped.Works[0].Slug != "http-search-work" {
		t.Fatalf("grouped+works unexpected: msgs=%d works=%+v", len(grouped.Messages), grouped.Works)
	}

	var clamped store.SearchResult
	getJSON(t, srv.Handler(), "/api/v1/search?q="+q+"&per_topic=9&include_works=true", &clamped)
	tp1Rows := 0
	for _, m := range clamped.Messages {
		if m.TopicID == tp1.ID {
			tp1Rows++
		}
	}
	if tp1Rows != 5 || len(clamped.Messages) != 6 {
		t.Fatalf("per_topic clamp to 5 failed: tp1Rows=%d total=%d", tp1Rows, len(clamped.Messages))
	}

	var page1, page2 store.SearchResult
	getJSON(t, srv.Handler(), "/api/v1/search?q="+q+"&topic_id="+url.QueryEscape(tp1.ID)+"&limit=4", &page1)
	if len(page1.Messages) != 4 || !page1.HasMoreMessages {
		t.Fatalf("page1 unexpected: len=%d hasMore=%v", len(page1.Messages), page1.HasMoreMessages)
	}
	getJSON(t, srv.Handler(), "/api/v1/search?q="+q+"&topic_id="+url.QueryEscape(tp1.ID)+"&limit=4&offset=4", &page2)
	if len(page2.Messages) != 2 || page2.HasMoreMessages {
		t.Fatalf("page2 unexpected: len=%d hasMore=%v", len(page2.Messages), page2.HasMoreMessages)
	}
	seen := map[string]bool{}
	for _, m := range append(page1.Messages, page2.Messages...) {
		if seen[m.MessageID] {
			t.Fatalf("duplicate message in HTTP pagination: %s", m.MessageID)
		}
		seen[m.MessageID] = true
	}
}

func TestSearchTopicPublicBrowse(t *testing.T) {
	t.Parallel()
	srv, st, _, _ := newTestServer(t)
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "browse"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range []store.Message{
		{SenderType: store.SenderAgent, AgentID: "old", Content: "public"},
		{SenderType: store.SenderAgent, AgentID: "private", Channel: store.ChannelDM, Content: "secret"},
		{SenderType: store.SenderUser, Content: "   "},
		{SenderType: store.SenderUser, Attachments: []store.Attachment{{ID: "att", Name: "photo.png", MimeType: "image/png"}}},
	} {
		m.TopicID, m.Status = tp.ID, store.StatusComplete
		if _, err := st.CreateMessage(ctx, m); err != nil {
			t.Fatal(err)
		}
	}
	path := "/api/v1/search?topic_id=" + tp.ID
	for _, tc := range []struct {
		filter string
		count  int
	}{{"", 2}, {"&channel=public&sender_type=user", 1}, {"&sender_type=agent&agent_id=old", 1}, {"&channel=dm&q=secret", 0}} {
		var res store.SearchResult
		getJSON(t, srv.Handler(), path+"&include_speakers=1"+tc.filter, &res)
		if len(res.Messages) != tc.count || len(res.Speakers) != 1 || res.Speakers[0].AgentID != "old" {
			t.Fatalf("%s: %+v", tc.filter, res)
		}
	}
	w := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, httptest.NewRequest("GET", path+"&sender_type=system", nil))
	if w.Code != 400 {
		t.Fatalf("status %d", w.Code)
	}
}
