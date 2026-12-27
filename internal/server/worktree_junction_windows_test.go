package server

import (
	"context"

	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/storage"
	"golang.org/x/sys/windows"
)

func junctionFixture(t *testing.T) (string, string, worktreeEntryView) {
	t.Helper()
	repo, tree := t.TempDir(), filepath.Join(t.TempDir(), "feature")
	mustRunGit(t, repo, "init", "-b", "main")
	if err := os.WriteFile(filepath.Join(repo, ".gitignore"), []byte("bin/\n"), 0600); err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, repo, "add", ".gitignore")
	mustRunGit(t, repo, "commit", "-m", "base")
	mustRunGit(t, repo, "worktree", "add", "-b", "feature", tree)
	_, list, err := listProjectGitWorktrees(t.Context(), repo)
	if err != nil || len(list) != 2 {
		t.Fatal(err, list)
	}
	return repo, tree, worktreeEntryView{Head: list[1].Head, Branch: "feature", Path: list[1].Path, Removable: true}
}
func makeJunction(t *testing.T, path, target string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if out, err := procutil.Command("cmd", "/c", "mklink", "/J", path, target).CombinedOutput(); err != nil {
		t.Fatal(err, string(out))
	}
}

// serial: t.Parallel() is invoked inside testJunctionRemoval
func TestWorktreeJunctionRemoval(t *testing.T) { testJunctionRemoval(t, false) }

// serial: t.Parallel() is invoked inside testJunctionRemoval
func TestWorktreeJunctionMixed(t *testing.T) {
	testJunctionRemoval(t, true)
}
func testJunctionRemoval(t *testing.T, mixed bool) {
	t.Parallel()
	repo, tree, w := junctionFixture(t)
	shared := t.TempDir()
	sentinel := filepath.Join(shared, "sentinel")
	if err := os.WriteFile(sentinel, []byte("safe"), 0600); err != nil {
		t.Fatal(err)
	}
	makeJunction(t, filepath.Join(tree, "bin", "w3", "base", "web", "node_modules"), shared)
	dangling := filepath.Join(tree, "bin", "broken")
	dest := t.TempDir()
	makeJunction(t, dangling, dest)
	if err := procutil.Remove(dest); err != nil {
		t.Fatal(err)
	}
	p, err := windows.UTF16PtrFromString(dangling)
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetFileAttributes(p, windows.FILE_ATTRIBUTE_READONLY); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Lstat(dangling)
	if err != nil || fi.Mode().Perm()&0200 != 0 {
		t.Fatal(err, fi)
	}
	if mixed {
		bin := filepath.Join(tree, "bin")
		deep := filepath.Join(bin, strings.Repeat("pnpm-package-", 10), strings.Repeat("dependency-", 12))
		if err := os.MkdirAll(deep, 0700); err != nil {
			t.Fatal(err)
		}
		rel, err := filepath.Rel(bin, shared)
		if err != nil {
			t.Fatal(err)
		}
		mustRunGit(t, repo, "config", "core.longpaths", "true")
		links := map[string]string{
			filepath.Join(bin, "relative"): rel,
			filepath.Join(bin, "file"):     sentinel,
			filepath.Join(bin, "dir"):      shared,
			filepath.Join(bin, "missing"):  "absent",
			filepath.Join(deep, "link"):    shared,
		}
		for path, target := range links {
			makeTestSymlink(t, target, path)
			if filepath.Dir(path) == bin {
				ptr, err := windows.UTF16PtrFromString(path)
				if err != nil {
					t.Fatal(err)
				}
				if err := windows.SetFileAttributes(ptr, windows.FILE_ATTRIBUTE_READONLY); err != nil {
					t.Fatal(err)
				}
				if fi, err := os.Lstat(path); err != nil || fi.Mode().Perm()&0200 != 0 {
					t.Fatal(err, fi)
				}
			}
		}
	}
	var branch storage.BranchResult
	if err := removeWorktree(t.Context(), repo, "main", w, &branch); err != nil {
		t.Fatalf("%#v %v", err, err)
	}
	if _, err := os.Lstat(tree); !os.IsNotExist(err) || branch.BranchStatus != "deleted" {
		t.Fatal(err, branch)
	}
	data, err := os.ReadFile(sentinel)
	items, listErr := os.ReadDir(shared)
	if err != nil || string(data) != "safe" || listErr != nil || len(items) != 1 {
		t.Fatal(err, listErr, items)
	}
}
func TestWorktreeJunctionBlocked(t *testing.T) {
	t.Parallel()
	_, tree, _ := junctionFixture(t)
	first := filepath.Join(tree, "bin", "first")
	makeJunction(t, first, t.TempDir())
	makeJunction(t, filepath.Join(tree, "unignored"), t.TempDir())
	check := func() {
		err := unlinkJunctions(t.Context(), tree)
		var failure *storage.WorktreeError
		if !errors.As(err, &failure) || failure.Reason != "junction_blocked" || failure.File == "" || strings.Contains(removalMessage(failure.WorktreeResult), tree) {
			t.Fatal(err)
		}
		if _, err := os.Lstat(first); err != nil {
			t.Fatal(err)
		}
	}
	check()
	if err := procutil.Remove(filepath.Join(tree, "unignored")); err != nil {
		t.Fatal(err)
	}
	makeJunction(t, filepath.Join(tree, "bin", "tracked"), t.TempDir())
	oid, err := runGit(t.Context(), tree, "rev-parse", "HEAD:.gitignore")
	if err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, tree, "update-index", "--add", "--cacheinfo", "100644,"+strings.TrimSpace(string(oid))+",bin/tracked/file")
	check()
}

func TestWorktreePartialRemoval(t *testing.T) {
	t.Parallel()
	repo, tree, w := junctionFixture(t)
	mustRunGit(t, repo, "worktree", "remove", tree)
	if err := os.Mkdir(tree, 0700); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		cause  error
		reason string
	}{{nil, "partial_removed"}, {context.DeadlineExceeded, "remove_timeout"}} {
		var failure *storage.WorktreeError
		err := confirmRemoval(t.Context(), repo, "main", w, &storage.BranchResult{}, tc.cause)
		if !errors.As(err, &failure) || failure.Reason != tc.reason || removalMessage(failure.WorktreeResult) == err.Error() {
			t.Fatal(err)
		}
		mustRunGit(t, repo, "show-ref", "--verify", "refs/heads/feature")
	}
}

func TestWorktreeRemovedAtDeadline(t *testing.T) {
	t.Parallel()
	repo, tree, w := junctionFixture(t)
	mustRunGit(t, repo, "worktree", "remove", tree)
	var b storage.BranchResult
	if err := confirmRemoval(t.Context(), repo, "main", w, &b, context.DeadlineExceeded); err != nil || b.BranchStatus != "deleted" {
		t.Fatal(err, b)
	}
}

func makeTestSymlink(t *testing.T, target, path string) {
	t.Helper()
	if err := os.Symlink(target, path); err != nil {
		skipIfWindowsSymlinkPrivilegeErr(t, err)
		t.Fatal(err)
	}
}
