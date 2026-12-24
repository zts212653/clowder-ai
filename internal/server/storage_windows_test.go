package server

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/storage"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestStorageWorktreeSharingViolation(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	repo := t.TempDir()
	tree := filepath.Join(t.TempDir(), "merged")
	mustRunGit(t, repo, "init", "-b", "main")
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "initial")
	mustRunGit(t, repo, "worktree", "add", "-b", "feature", tree)
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	p, err := st.EnsureProject(ctx, "repo", repo)
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{store: st}
	items, err := s.storageWorktrees(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var target storage.Entry
	for _, e := range items {
		if e.ProjectID == p.ID && e.CleanKind == "merged_worktree" {
			target = e
			break
		}
	}
	if target.Path == "" {
		t.Fatal(items)
	}
	func() {
		// Git for Windows may unregister a partially removed tree. Keep the
		// registration open too so a real retry remains possible.
		for _, name := range []string{"HEAD", "gitdir", "commondir", "index"} {
			h, err := os.Open(filepath.Join(repo, ".git", "worktrees", "merged", name))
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

func TestStorageRechecksUnlinkedJunction(t *testing.T) {
	t.Parallel()
	repo, tree, _ := junctionFixture(t)
	shared := t.TempDir()
	makeJunction(t, filepath.Join(tree, "bin"), shared)
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ctx := t.Context()
	if _, err := st.EnsureProject(ctx, "repo", repo); err != nil {
		t.Fatal(err)
	}
	s := &Server{store: st}
	entries, err := s.storageWorktrees(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if e.CleanKind != "merged_worktree" {
			continue
		}
		if len(e.Status.Ignored) != 1 {
			t.Fatal(e.Status)
		}
		if err := s.storageRemover()(ctx, e, &storage.BranchResult{}); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(shared); err != nil {
			t.Fatal(err)
		}
		return
	}
	t.Fatal(entries)
}
