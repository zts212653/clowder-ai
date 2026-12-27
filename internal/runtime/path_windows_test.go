//go:build windows

package runtime

import (
	"os"
	"path/filepath"
	"testing"
)

func TestExpandWindowsEnvVars(t *testing.T) {
	t.Setenv("TEST_CUSTOM_ROOT", `D:\Tools`)
	got := expandWindowsEnvVars(`%TEST_CUSTOM_ROOT%\node_global;%NVM_SYMLINK%`, map[string]string{
		"NVM_SYMLINK": `C:\nvm4w\nodejs`,
	})
	want := `D:\Tools\node_global;C:\nvm4w\nodejs`
	if got != want {
		t.Fatalf("expandWindowsEnvVars = %q, want %q", got, want)
	}
}

func TestResolveCLIBinaryDiscoversNvmWindows(t *testing.T) {
	home := t.TempDir()
	isolateDetectHomeEnv(t, home)
	t.Setenv("PATH", t.TempDir())
	t.Setenv("NVM_SYMLINK", "")

	nvmRoot := filepath.Join(os.Getenv("APPDATA"), "nvm")
	v20 := filepath.Join(nvmRoot, "v20.11.0")
	v22 := filepath.Join(nvmRoot, "v22.15.0")
	if err := os.MkdirAll(v20, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(v22, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(v20, "claude.cmd"), []byte("@echo off\r\n"), 0o755)
	_ = os.WriteFile(filepath.Join(v22, "claude.cmd"), []byte("@echo off\r\n"), 0o755)

	got, ok := ResolveCLIBinary("claude")
	want := filepath.Join(v22, "claude.cmd")
	if !ok || got != want {
		t.Fatalf("expected newest nvm-windows claude %q, got %q (ok=%v)", want, got, ok)
	}
}

func TestPathIncludesSystemDirsWindows(t *testing.T) {
	t.Parallel()
	if pathIncludesSystemDirs(`C:\Users\demo\temp-isolated-bin`) {
		t.Fatalf("isolated test PATH must not match system dirs")
	}
	if !pathIncludesSystemDirs(`C:\WINDOWS\system32;C:\WINDOWS`) {
		t.Fatalf("standard Windows System32 PATH must match system dirs")
	}
}

// serial: mutates package-level Windows desktop registry caches
func TestResetPlatformPATHCacheClearsWindowsDesktopCaches(t *testing.T) {
	calls := 0
	got := winDSHRegCache.get(winDesktopRegistryCacheTTL, func() []string {
		calls++
		return []string{`C:\Fake\DSH`}
	})
	_ = winDSHRegCache.get(winDesktopRegistryCacheTTL, func() []string {
		calls++
		return []string{`C:\Unexpected`}
	})
	if calls != 1 || len(got) != 1 || got[0] != `C:\Fake\DSH` {
		t.Fatalf("expected TTL cache hit on second call (calls=%d, got=%v)", calls, got)
	}
	_ = winCodexRegCache.get(winDesktopRegistryCacheTTL, func() string { return `C:\Fake\codex.exe` })

	resetPlatformPATHCache()

	if !winDSHRegCache.loadedAt.IsZero() || winDSHRegCache.val != nil {
		t.Fatalf("expected resetPlatformPATHCache to clear DSH desktop registry cache")
	}
	if !winCodexRegCache.loadedAt.IsZero() || winCodexRegCache.val != "" {
		t.Fatalf("expected resetPlatformPATHCache to clear Codex AppModel registry cache")
	}
}
