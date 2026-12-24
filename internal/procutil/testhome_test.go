package procutil

import (
	"os"
	"path/filepath"
	"testing"
)

func TestIsolateTestHomeRedirectsAndRestores(t *testing.T) {
	origHost := filepath.Join(t.TempDir(), "orig-host")
	t.Setenv("HOME", origHost)
	t.Setenv("USERPROFILE", origHost)
	t.Setenv("CODEX_HOME", filepath.Join(origHost, ".codex"))

	cleanup := IsolateTestHome()
	isoHome := HostHomeDir()
	if SamePath(isoHome, origHost) {
		cleanup()
		t.Fatalf("expected isolated HostHomeDir, still got %q", isoHome)
	}
	if uhome, err := os.UserHomeDir(); err != nil || !SamePath(uhome, isoHome) {
		cleanup()
		t.Fatalf("expected os.UserHomeDir()=%q to match isolated home %q (err=%v)", uhome, isoHome, err)
	}
	if v := os.Getenv("CODEX_HOME"); v != "" {
		cleanup()
		t.Fatalf("expected CODEX_HOME to be unset during isolation, got %q", v)
	}

	cleanup()
	if got := HostHomeDir(); !SamePath(got, origHost) {
		t.Fatalf("expected HostHomeDir restored to %q, got %q", origHost, got)
	}
	if got := os.Getenv("CODEX_HOME"); !SamePath(got, filepath.Join(origHost, ".codex")) {
		t.Fatalf("expected CODEX_HOME restored, got %q", got)
	}
	if _, err := os.Stat(isoHome); !os.IsNotExist(err) {
		t.Fatalf("expected isolated temp dir %q removed on cleanup, stat err=%v", isoHome, err)
	}
}
