package engine

import (
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestWorktreeTopicDriveCase(t *testing.T) {
	t.Parallel()
	_, topics := selectRelatedWorktreeTopics([]store.Topic{{Projects: []store.Project{{Path: "e:/Repo"}}}}, buildWorktreeRootSet([]string{"E:/repo"}))
	if len(topics) != 1 {
		t.Fatal(topics)
	}
}
