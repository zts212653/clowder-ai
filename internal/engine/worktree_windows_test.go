package engine

import (
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestWorktreeTopicDriveCase(t *testing.T) {
	t.Parallel()
	matched := matchWorktreeProjectIDs([]store.Project{{ID: "p1", Path: "e:/Repo"}}, buildWorktreeRootSet([]string{"E:/repo"}))
	if len(matched) != 1 || matched[0] != "p1" {
		t.Fatal(matched)
	}
}
