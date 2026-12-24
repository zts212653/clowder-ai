package engine

import (
	"context"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestFactoryResetAdmission(t *testing.T) {
	t.Parallel()
	started, release := make(chan struct{}), make(chan struct{})
	e, st := setupTestEngine(t, func(ctx context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		close(started)
		select {
		case <-release:
		case <-ctx.Done():
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
	})
	defer e.Wait()
	defer close(release)
	ctx := context.Background()
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "Reset admission"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	in := PostInput{TopicID: topic.ID, Content: "@codex run"}
	if ids, resume := e.PauseForReset(); len(ids) != 0 || resume == nil {
		t.Fatal("idle reset refused")
	} else {
		if _, err := e.PostUserMessage(ctx, in); err == nil {
			t.Fatal("post accepted while resetting")
		}
		resume()
	}
	if _, err = e.PostUserMessage(ctx, in); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("turn did not start after rollback")
	}
	if ids, resume := e.PauseForReset(); resume != nil || len(ids) != 1 || ids[0] != topic.ID {
		t.Fatalf("active turn did not block reset: %v", ids)
	}
}
