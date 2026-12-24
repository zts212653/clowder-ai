//go:build windows

package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestResolveDesktopDownloadsDirWindows(t *testing.T) {
	t.Parallel()
	knownDir := t.TempDir()
	fallbackDir := t.TempDir()
	missingDir := filepath.Join(t.TempDir(), "does-not-exist")

	if got := resolveDesktopDownloadsDir(
		func() (string, error) { return knownDir, nil },
		func() string { return fallbackDir },
		existingDirOrEmpty,
	); got != knownDir {
		t.Fatalf("known folder = %q, want %q", got, knownDir)
	}

	// Falls back when KnownFolderPath fails or points to a non-existent folder.
	if got := resolveDesktopDownloadsDir(
		func() (string, error) { return "", errors.New("shell unavailable") },
		func() string { return fallbackDir },
		existingDirOrEmpty,
	); got != fallbackDir {
		t.Fatalf("fallback on error = %q, want %q", got, fallbackDir)
	}

	if got := resolveDesktopDownloadsDir(
		func() (string, error) { return missingDir, nil },
		func() string { return fallbackDir },
		existingDirOrEmpty,
	); got != fallbackDir {
		t.Fatalf("fallback on missing dir = %q, want %q", got, fallbackDir)
	}

	// Returns empty string when neither exists or target is a regular file.
	regularFile := filepath.Join(t.TempDir(), "not-a-dir")
	if err := os.WriteFile(regularFile, []byte("x"), 0o644); err != nil {
		t.Fatalf("seed regular file: %v", err)
	}
	if got := resolveDesktopDownloadsDir(
		func() (string, error) { return regularFile, nil },
		func() string { return missingDir },
		existingDirOrEmpty,
	); got != "" {
		t.Fatalf("expected empty dir when targets invalid, got %q", got)
	}
}
