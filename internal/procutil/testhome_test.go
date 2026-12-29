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
	t.Setenv("PNPM_HOME", filepath.Join(origHost, "pnpm"))
	t.Setenv("CODEX_DESKTOP_ROOT", filepath.Join(origHost, "codex-app"))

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
	for _, k := range []string{"CODEX_HOME", "PNPM_HOME", "CODEX_DESKTOP_ROOT"} {
		if v := os.Getenv(k); v != "" {
			cleanup()
			t.Fatalf("expected %s to be unset during isolation, got %q", k, v)
		}
	}

	cleanup()
	if got := HostHomeDir(); !SamePath(got, origHost) {
		t.Fatalf("expected HostHomeDir restored to %q, got %q", origHost, got)
	}
	if got := os.Getenv("CODEX_HOME"); !SamePath(got, filepath.Join(origHost, ".codex")) {
		t.Fatalf("expected CODEX_HOME restored, got %q", got)
	}
	if got := os.Getenv("PNPM_HOME"); !SamePath(got, filepath.Join(origHost, "pnpm")) {
		t.Fatalf("expected PNPM_HOME restored, got %q", got)
	}
	if got := os.Getenv("CODEX_DESKTOP_ROOT"); !SamePath(got, filepath.Join(origHost, "codex-app")) {
		t.Fatalf("expected CODEX_DESKTOP_ROOT restored, got %q", got)
	}
	if _, err := os.Stat(isoHome); !os.IsNotExist(err) {
		t.Fatalf("expected isolated temp dir %q removed on cleanup, stat err=%v", isoHome, err)
	}
}

func TestIsolateTestHomeUnlessSkipsForHelperEnv(t *testing.T) {
	origHost := filepath.Join(t.TempDir(), "orig-host")
	t.Setenv("HOME", origHost)
	t.Setenv("USERPROFILE", origHost)
	t.Setenv("CLOWDER_TEST_HELPER_PROBE", "1")

	cleanup := IsolateTestHomeUnless("CLOWDER_TEST_HELPER_PROBE")
	defer cleanup()
	if got := HostHomeDir(); !SamePath(got, origHost) {
		t.Fatalf("helper env must skip home isolation, got %q want %q", got, origHost)
	}
}
