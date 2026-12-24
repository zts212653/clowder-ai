//go:build windows

package server

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/storage"
)

func TestRemoveLinkShellDirWindowsPreservesTarget(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	targetDir := filepath.Join(root, "real-node-modules")
	if err := os.MkdirAll(targetDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(targetDir, "keep.txt")
	if err := os.WriteFile(sentinel, []byte("precious"), 0o600); err != nil {
		t.Fatal(err)
	}

	shell := filepath.Join(root, "shell-wt")
	if err := os.MkdirAll(filepath.Join(shell, "web"), 0o755); err != nil {
		t.Fatal(err)
	}
	linkPath := filepath.Join(shell, "web", "node_modules")
	cmd := procutil.CommandContext(context.Background(), "cmd", "/c", "mklink", "/J", linkPath, targetDir)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("mklink /J failed: %v (%s)", err, string(out))
	}

	sfi, err := os.Lstat(shell)
	if err != nil {
		t.Fatal(err)
	}
	if got := storage.ClassifyUntracked(shell, sfi); got != storage.UntrackedLinkShell {
		t.Fatalf("expected link_shell, got %s", got)
	}

	if err := removeLinkShellDirWindows(context.Background(), shell); err != nil {
		t.Fatalf("removeLinkShellDirWindows failed: %v", err)
	}
	if _, err := os.Lstat(shell); !os.IsNotExist(err) {
		t.Fatalf("expected shell dir to be removed, err=%v", err)
	}
	data, err := os.ReadFile(sentinel)
	if err != nil || string(data) != "precious" {
		t.Fatalf("target file must remain intact! data=%q err=%v", string(data), err)
	}
}

func TestRemoveLinkShellDirWindowsRejectsExtraFiles(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	targetDir := filepath.Join(root, "real-nm")
	if err := os.MkdirAll(targetDir, 0o755); err != nil {
		t.Fatal(err)
	}
	shell := filepath.Join(root, "shell-dirty")
	if err := os.MkdirAll(filepath.Join(shell, "web"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(shell, "README.md"), []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	linkPath := filepath.Join(shell, "web", "node_modules")
	cmd := procutil.CommandContext(context.Background(), "cmd", "/c", "mklink", "/J", linkPath, targetDir)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("mklink /J failed: %v (%s)", err, string(out))
	}

	if err := removeLinkShellDirWindows(context.Background(), shell); err == nil {
		t.Fatal("expected removeLinkShellDirWindows to reject directory with extra files")
	}
	if _, err := os.Stat(filepath.Join(shell, "README.md")); err != nil {
		t.Fatalf("README.md must remain untouched: %v", err)
	}
}
