package server

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/storage"
)

func TestStorageWorktreeSharingViolation(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	repo, tree, _ := junctionFixture(t)
	s := storageRepo(t, repo)
	target := mergedTarget(t, s)
	func() {
		// Git for Windows may unregister a partially removed tree. Keep the
		// registration open too so a real retry remains possible.
		for _, name := range []string{"HEAD", "gitdir", "commondir", "index"} {
			h, err := os.Open(filepath.Join(repo, ".git", "worktrees", filepath.Base(tree), name))
			if err != nil {
				t.Fatal(err)
			}
			defer h.Close()
		}
		f, err := os.Open(filepath.Join(tree, ".git"))
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		err = s.storageRemover()(ctx, target, &storage.BranchResult{})
		var failure *storage.WorktreeError
		if !errors.As(err, &failure) || failure.Reason != "in_use" || filepath.Base(failure.File) != ".git" {
			t.Fatalf("removal: %#v, %v", failure, err)
		}
	}()
	if err := s.storageRemover()(ctx, target, &storage.BranchResult{}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(tree); !os.IsNotExist(err) {
		t.Fatal(err)
	}
}

func TestStorageRemovesIgnoredJunction(t *testing.T) {
	t.Parallel()
	repo, tree, _ := junctionFixture(t)
	shared := t.TempDir()
	makeJunction(t, filepath.Join(tree, "bin"), shared)
	s := storageRepo(t, repo)
	target := mergedTarget(t, s)
	if len(target.Status.Ignored) != 1 {
		t.Fatal(target.Status)
	}
	if err := s.storageRemover()(t.Context(), target, &storage.BranchResult{}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(shared); err != nil {
		t.Fatal(err)
	}
}
