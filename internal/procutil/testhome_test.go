package procutil

import (
	"os"
	"path/filepath"
	"strings"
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

func TestIsolatedTestEnvSanitizesHostPathsAndSecrets(t *testing.T) {
	t.Parallel()
	homeDir := t.TempDir()
	binDir := t.TempDir()
	base := []string{
		"HOME=/real/home",
		"USERPROFILE=/real/win",
		"HOMEDRIVE=C:",
		`HOMEPATH=\Users\dev`,
		"Path=/usr/bin:/opt/homebrew/bin",
		"CURSOR_CONFIG_DIR=/real/.cursor",
		"KERNEL_CONFIG_DIR=/real/.codeartsdoer",
		"CODEX_HOME=/real/.codex",
		"DEEPSEEK_API_KEY=sk-secret",
		"CLOWDER_API_URL=http://127.0.0.1:3030",
		"FUTURE_CLI_HOME=/real/.future",
		"TMPDIR=/var/tmp",
		`SystemRoot=C:\Windows`,
	}
	got := IsolatedTestEnv(base, homeDir, binDir, "CLOWDER_MOCK_DELAY_MS=500")
	m := make(map[string]string, len(got))
	pathCount := 0
	for _, kv := range got {
		k, v, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		if strings.EqualFold(k, "PATH") {
			pathCount++
		}
		m[k] = v
	}
	if pathCount != 1 || m["PATH"] != binDir {
		t.Fatalf("expected single PATH=%q, got count=%d path=%q", binDir, pathCount, m["PATH"])
	}
	if m["HOME"] != homeDir || m["USERPROFILE"] != homeDir {
		t.Fatalf("expected redirected home %q, got HOME=%q USERPROFILE=%q", homeDir, m["HOME"], m["USERPROFILE"])
	}
	if m["TMPDIR"] != "/var/tmp" || m["SystemRoot"] != `C:\Windows` || m["CLOWDER_MOCK_DELAY_MS"] != "500" {
		t.Fatalf("unexpected allowlisted/extra vars: %+v", m)
	}
	for _, stripped := range []string{"HOMEDRIVE", "HOMEPATH", "CURSOR_CONFIG_DIR", "KERNEL_CONFIG_DIR", "CODEX_HOME", "DEEPSEEK_API_KEY", "CLOWDER_API_URL", "FUTURE_CLI_HOME"} {
		if _, exists := m[stripped]; exists {
			t.Fatalf("expected %s excluded from allowlisted isolated env", stripped)
		}
	}
}
