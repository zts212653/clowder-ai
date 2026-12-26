//go:build windows

package server

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/storage"
)

func TestRemoveLinkShellDirWindows(t *testing.T) {
	t.Parallel()
	target := t.TempDir()
	sentinel := filepath.Join(target, "keep.txt")
	if err := os.WriteFile(sentinel, []byte("precious"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, rel := range []string{".", "node_modules", "web/node_modules"} {
		path := filepath.Join(t.TempDir(), "shell")
		makeJunction(t, filepath.Join(path, rel), target)
		fi, err := os.Lstat(path)
		if err != nil {
			t.Fatal(err)
		}
		remove := func() error { return removeUntrackedShell(t.Context(), path, fi, storage.UntrackedLinkShell) }
		if rel != "." {
			extra := filepath.Join(path, "README.md")
			if err := os.WriteFile(extra, []byte("keep"), 0600); err != nil {
				t.Fatal(err)
			}
			if remove() == nil {
				t.Fatal("removed nonempty shell")
			}
			if err := procutil.Remove(extra); err != nil {
				t.Fatal(err)
			}
		}
		if err := remove(); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Lstat(path); !os.IsNotExist(err) {
			t.Fatal("shell survived", err)
		}
		if data, err := os.ReadFile(sentinel); err != nil || string(data) != "precious" {
			t.Fatal("target modified", err)
		}
	}
}
