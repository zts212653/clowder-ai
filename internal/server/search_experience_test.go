package server

import (
	"context"
	"net/url"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestSearchHTTP_PerTopicAndIncludeWorks(t *testing.T) {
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
			TopicID:    tp1.ID,
			SenderType: store.SenderUser,
			Content:    "http_search_needle 热帖一内容",
			Status:     store.StatusComplete,
		}); err != nil {
			t.Fatalf("CreateMessage tp1: %v", err)
		}
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:    tp2.ID,
		SenderType: store.SenderUser,
		Content:    "http_search_needle 热帖二内容",
		Status:     store.StatusComplete,
	}); err != nil {
		t.Fatalf("CreateMessage tp2: %v", err)
	}
	if _, _, err := st.PublishWork(ctx, store.PublishWorkParams{
		Slug:       "http-search-work",
		Title:      "http_search_needle 作品",
		Kind:       store.WorkKindHTML,
		TopicID:    tp1.ID,
		TopicTitle: tp1.Title,
		FileName:   "index.html",
		MimeType:   "text/html",
	}, func(_ string, _ int) (string, int64, error) {
		return "works/http-search-work/v1/index.html", 11, nil
	}); err != nil {
		t.Fatalf("PublishWork: %v", err)
	}

	// Default flat contract unchanged (no works, all 7 hits returned).
	var flat store.SearchResult
	getJSON(t, srv.Handler(), "/api/v1/search?q="+url.QueryEscape("http_search_needle"), &flat)
	if len(flat.Messages) != 7 {
		t.Fatalf("expected legacy flat 7 messages, got %d", len(flat.Messages))
	}
	if len(flat.Works) != 0 {
		t.Fatalf("expected works omitted when include_works not set, got %d", len(flat.Works))
	}

	// Grouped + works opt-in.
	var grouped store.SearchResult
	getJSON(t, srv.Handler(), "/api/v1/search?q="+url.QueryEscape("http_search_needle")+"&per_topic=1&include_works=1", &grouped)
	if len(grouped.Messages) != 2 {
		t.Fatalf("expected 2 grouped messages, got %d", len(grouped.Messages))
	}
	if len(grouped.Works) != 1 || grouped.Works[0].Slug != "http-search-work" {
		t.Fatalf("expected 1 matched work, got %+v", grouped.Works)
	}
}
