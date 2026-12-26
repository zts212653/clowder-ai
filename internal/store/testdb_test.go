package store

import (
	"context"
	"path/filepath"
	"testing"
)

func TestOpenTestClonesSchemaAndPreservesExistingDBOnReopen(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "fast.db")

	st, err := OpenTest(dbPath)
	if err != nil {
		t.Fatalf("OpenTest fresh: %v", err)
	}
	tp, err := st.CreateTopic(ctx, Topic{Title: "Persisted Across Reopen"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID: tp.ID, SenderType: SenderUser, Content: "hello template", Status: StatusComplete,
	}); err != nil {
		t.Fatalf("CreateMessage: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	reopened, err := OpenTest(dbPath)
	if err != nil {
		t.Fatalf("OpenTest reopen: %v", err)
	}
	defer reopened.Close()

	got, err := reopened.GetTopic(ctx, tp.ID)
	if err != nil || got.Title != "Persisted Across Reopen" {
		t.Fatalf("reopened topic = %+v err=%v", got, err)
	}
	msgs, err := reopened.ListMessages(ctx, tp.ID, 0)
	if err != nil || len(msgs) != 1 || msgs[0].Content != "hello template" {
		t.Fatalf("reopened messages = %+v err=%v", msgs, err)
	}
}
