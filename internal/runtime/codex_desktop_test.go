package runtime

import (
	"os"
	"path/filepath"
	goruntime "runtime"
	"testing"
)

func TestCodexDesktopDiscovery(t *testing.T) {
	binDir := t.TempDir()
	isolateDetectHomeEnv(t, t.TempDir())
	t.Setenv("PATH", binDir)
	for _, k := range []string{"CODEX_DESKTOP_ROOT", "NPM_CONFIG_PREFIX", "PNPM_HOME", "FNM_DIR", "NVM_HOME"} {
		t.Setenv(k, "")
	}
	spec, _ := FindSpec("codex")
	if p, ok := ResolveSpecBinary(spec); ok || p != "" {
		t.Fatalf("isolated PATH resolved %q", p)
	}
	root := filepath.Join(t.TempDir(), "Codex.app")
	exe := filepath.Join(root, "Contents", "Resources", "codex")
	if goruntime.GOOS == "windows" {
		root = filepath.Join(t.TempDir(), "OpenAI.Codex_26.1215.2850.0_x64__2p2nqsd0c76g0")
		exe = filepath.Join(root, "app", "resources", "codex.exe")
	}
	if err := os.MkdirAll(filepath.Dir(exe), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(exe, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	primaryRoot := filepath.Join(t.TempDir(), "OpenAI.CodexPrimaryRuntime.v26-1215-108-0_26.1215.108.0_x64__3k8sg7r9htsxt")
	primaryExe := filepath.Join(primaryRoot, "app", "resources", "codex.exe")
	t.Setenv("CODEX_DESKTOP_ROOT", primaryRoot)
	if IsCodexDesktopPath(primaryExe) {
		t.Fatalf("PrimaryRuntime path recognized: %q", primaryExe)
	}
	t.Setenv("CODEX_DESKTOP_ROOT", root)
	if p, ok := ResolveSpecBinary(spec); !ok || p != exe || !IsCodexDesktopPath(p) {
		t.Fatalf("desktop fallback = (%q, %v), want %q", p, ok, exe)
	}
	cli := filepath.Join(binDir, filepath.Base(exe))
	if err := os.WriteFile(cli, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if p, ok := ResolveSpecBinary(spec); !ok || p != cli {
		t.Fatalf("PATH CLI priority = (%q, %v), want %q", p, ok, cli)
	}
}
