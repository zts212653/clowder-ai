package updater

import (
	"archive/zip"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
)

func TestInstallDesktopFromZipWindowsLockRollbackAndRetry(t *testing.T) {
	t.Parallel()
	if runtime.GOOS != "windows" {
		t.Skip("windows-only lock retry test")
	}
	dir := t.TempDir()
	desktop, cli := filepath.Join(dir, "clowder-desktop.exe"), filepath.Join(dir, "clowder.exe")
	for name, content := range map[string]string{"clowder-desktop.exe": "old-desktop", "clowder.exe": "old-cli"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	zipPath := buildDesktopZip(t, "new-desktop", "new-cli")
	inst := &DesktopInstall{Kind: DesktopKindWinDir, Path: desktop, CLIBinPath: cli}
	lock, err := os.Open(cli)
	if err != nil {
		t.Fatal(err)
	}
	err = installDesktopFromZip(zipPath, inst)
	if err == nil || !strings.Contains(err.Error(), "请关闭") || !strings.Contains(err.Error(), "后重试") {
		t.Fatalf("expected gentle close-and-retry hint, got: %v", err)
	}
	var errno syscall.Errno
	if !errors.As(err, &errno) {
		t.Fatalf("expected original syscall error to remain traceable, got: %v", err)
	}
	assertDir(t, dir, map[string]string{"clowder-desktop.exe": "old-desktop", "clowder.exe": "old-cli"})
	if err := lock.Close(); err != nil {
		t.Fatal(err)
	}
	if err := installDesktopFromZip(zipPath, inst); err != nil {
		t.Fatalf("retry after releasing lock failed: %v", err)
	}
	assertDir(t, dir, map[string]string{"clowder-desktop.exe": "new-desktop", "clowder.exe": "new-cli"})
}

func TestNsisUninstallDeletesOnlyWrittenArtifacts(t *testing.T) {
	t.Parallel()
	srcBytes, err := os.ReadFile(filepath.Join("..", "..", "build", "desktop", "windows", "nsis", "project.nsi"))
	if err != nil {
		t.Fatal(err)
	}
	src := string(srcBytes)
	if strings.Contains(src, `$AppData`) {
		t.Fatalf("uninstall script must not contain %q", `$AppData`)
	}
	for _, rawLine := range strings.Split(src, "\n") {
		line := strings.TrimSpace(rawLine)
		if strings.Contains(line, `RMDir /r`) && line != `RMDir /r "$INSTDIR\bundled-plugins"` {
			t.Fatalf("uninstall script must not recursively remove anything other than bundled-plugins, found %q", line)
		}
	}
	for _, want := range []string{`Delete "$INSTDIR\${PRODUCT_EXECUTABLE}"`, `Delete "$INSTDIR\clowder.exe"`, `Delete "$SMPROGRAMS\${INFO_PRODUCTNAME}.lnk"`, `Delete "$DESKTOP\${INFO_PRODUCTNAME}.lnk"`, `!insertmacro wails.deleteUninstaller`, `RMDir "$INSTDIR"`} {
		if !strings.Contains(src, want) {
			t.Fatalf("uninstall script missing %q", want)
		}
	}
}

func TestNsisInstallClearsMandatoryIntegrity(t *testing.T) {
	t.Parallel()
	srcBytes, err := os.ReadFile(filepath.Join("..", "..", "build", "desktop", "windows", "nsis", "project.nsi"))
	if err != nil {
		t.Fatal(err)
	}
	src := string(srcBytes)
	if strings.Contains(src, "/setintegritylevel") {
		t.Fatalf("NSIS install script must not stamp an explicit integrity level via icacls /setintegritylevel")
	}
	for _, want := range []string{
		`System::Call 'advapi32::SetNamedSecurityInfoW(w "$INSTDIR", i 1, i 0x10, p 0, p 0, p 0, p 0) i.r0'`,
		`System::Call 'advapi32::SetNamedSecurityInfoW(w "$INSTDIR\${PRODUCT_EXECUTABLE}", i 1, i 0x10, p 0, p 0, p 0, p 0) i.r0'`,
		`System::Call 'advapi32::SetNamedSecurityInfoW(w "$INSTDIR\clowder.exe", i 1, i 0x10, p 0, p 0, p 0, p 0) i.r0'`,
	} {
		if !strings.Contains(src, want) {
			t.Fatalf("NSIS install script missing %q", want)
		}
	}
}

func TestNsisUsesSolidLZMACompression(t *testing.T) {
	t.Parallel()
	srcBytes, err := os.ReadFile(filepath.Join("..", "..", "build", "desktop", "windows", "nsis", "project.nsi"))
	if err != nil {
		t.Fatal(err)
	}
	src := string(srcBytes)
	for _, want := range []string{"SetCompressor /SOLID lzma", "SetCompressorDictSize 64"} {
		if !strings.Contains(src, want) {
			t.Fatalf("NSIS install script missing %q", want)
		}
	}
}

func buildDesktopZip(t *testing.T, desktop, cli string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "Clowder-AI_windows_amd64.zip")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	for name, content := range map[string]string{"clowder-desktop.exe": desktop, "clowder.exe": cli} {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := errors.Join(zw.Close(), f.Close()); err != nil {
		t.Fatal(err)
	}
	return path
}

func assertDir(t *testing.T, dir string, want map[string]string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != len(want) {
		t.Fatalf("unexpected entries in %s: %v", dir, entries)
	}
	for name, content := range want {
		if got, err := os.ReadFile(filepath.Join(dir, name)); err != nil || string(got) != content {
			t.Fatalf("%s = %q err=%v, want %q", name, got, err, content)
		}
	}
}

func TestNsisUpgradeContract(t *testing.T) {
	t.Parallel()
	read := func(name string) string {
		t.Helper()
		data, err := os.ReadFile(filepath.Join("..", "..", "build", "desktop", "windows", "nsis", name))
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	src, tools := read("project.nsi"), read("wails_tools.nsh")
	for _, field := range []string{"InstallLocation", "DisplayIcon"} {
		if !strings.Contains(src, `HKCU "${UNINST_KEY}" "`+field+`"`) {
			t.Errorf("missing installation lookup via %s", field)
		}
	}
	for _, hive := range []string{"HKCU", "HKLM"} {
		if !strings.Contains(tools, "WriteRegStr "+hive+` "${UNINST_KEY}" "InstallLocation" "$INSTDIR"`) {
			t.Errorf("missing installation directory in %s", hive)
		}
	}
	before, _, found := strings.Cut(src, "!insertmacro wails.files")
	if !found || !strings.Contains(before, "AllowSkipFiles off") || !strings.Contains(before, "FileOpen") {
		t.Error("check write access before replacing files and disallow skipping")
	}
	if strings.Contains(strings.ToLower(src+tools), "taskkill") {
		t.Error("installer must not force-stop running processes")
	}
}
