package updater

import (
	"archive/zip"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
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
		t.Error("installer must not unconditionally shell out to taskkill")
	}
	// Process closing must stay strictly opt-in behind interactive confirmation and never run in /S mode.
	silentIdx := strings.Index(src, "IfSilent cancel")
	promptIdx := strings.Index(src, `MessageBox MB_YESNO|MB_ICONEXCLAMATION "$(CloseRunningPrompt)" IDYES close_running`)
	callIdx := strings.Index(src, "Call CloseRunningProcesses")
	if silentIdx < 0 || promptIdx < 0 || callIdx < 0 || !(silentIdx < promptIdx && promptIdx < callIdx) {
		t.Errorf("expected IfSilent cancel < user confirmation < CloseRunningProcesses, got indices (%d, %d, %d)", silentIdx, promptIdx, callIdx)
	}
	shortcutIdx := strings.Index(src, `CreateShortCut "$DESKTOP\${INFO_PRODUCTNAME}.lnk"`)
	notifyIdx := strings.Index(src, `shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)`)
	if shortcutIdx < 0 || notifyIdx < 0 || notifyIdx <= shortcutIdx {
		t.Errorf("expected SHChangeNotify icon refresh after CreateShortCut, got indices (%d, %d)", shortcutIdx, notifyIdx)
	}
	helper := read("close_running.ps1")
	for _, want := range []string{"clowder-desktop.exe", "clowder.exe", "/system/quit", "/api/v1/local/shutdown", "Stop-Process"} {
		if !strings.Contains(helper, want) {
			t.Errorf("close_running.ps1 missing %q", want)
		}
	}
}

func TestNsisCloseRunningHelperProcess(t *testing.T) {
	t.Parallel()
	if os.Getenv("GO_WANT_NSIS_CLOSE_HELPER") != "1" {
		return
	}
	if stopFile := os.Getenv("GO_NSIS_HELPER_STOP_FILE"); stopFile != "" {
		deadline := time.Now().Add(30 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(stopFile); err == nil {
				os.Exit(0)
			}
			time.Sleep(50 * time.Millisecond)
		}
		os.Exit(0)
	}
	time.Sleep(30 * time.Second)
	os.Exit(0)
}

func copyExeForNsisTest(t *testing.T, src, dst string) {
	t.Helper()
	in, err := os.Open(src)
	if err != nil {
		t.Fatal(err)
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		t.Fatal(err)
	}
	if err := out.Close(); err != nil {
		t.Fatal(err)
	}
}

func startNsisHelperExe(t *testing.T, exePath, stopFile string) (*exec.Cmd, <-chan error) {
	t.Helper()
	cmd := exec.Command(exePath, "-test.run=^TestNsisCloseRunningHelperProcess$")
	procutil.HideWindow(cmd)
	cmd.Env = append(os.Environ(), "GO_WANT_NSIS_CLOSE_HELPER=1")
	if stopFile != "" {
		cmd.Env = append(cmd.Env, "GO_NSIS_HELPER_STOP_FILE="+stopFile)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start helper %s: %v", exePath, err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	t.Cleanup(func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
			<-done
		}
	})
	return cmd, done
}

func TestNsisCloseRunningScriptGracefulAndScopedFallback(t *testing.T) {
	t.Parallel()
	if runtime.GOOS != "windows" {
		t.Skip("windows-only NSIS helper test")
	}
	selfExe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	scriptPath, err := filepath.Abs(filepath.Join("..", "..", "build", "desktop", "windows", "nsis", "close_running.ps1"))
	if err != nil {
		t.Fatal(err)
	}

	installDir := filepath.Join(t.TempDir(), "旧版 Clowder")
	otherDir := filepath.Join(t.TempDir(), "other install")
	dataDir := t.TempDir()
	for _, dir := range []string{installDir, otherDir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	desktopExe := filepath.Join(installDir, "clowder-desktop.exe")
	cliExe := filepath.Join(installDir, "clowder.exe")
	decoyExe := filepath.Join(otherDir, "clowder-desktop.exe")
	copyExeForNsisTest(t, selfExe, desktopExe)
	copyExeForNsisTest(t, selfExe, cliExe)
	copyExeForNsisTest(t, selfExe, decoyExe)

	desktopStopFile := filepath.Join(dataDir, "desktop-stop")
	desktopProc, _ := startNsisHelperExe(t, desktopExe, desktopStopFile)
	cliProc, _ := startNsisHelperExe(t, cliExe, "")
	decoyProc, decoyDone := startNsisHelperExe(t, decoyExe, "")

	var quitCalled, shutdownCalled atomic.Bool
	const quitToken = "test-nsis-quit-token"
	desktopSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/system/quit" && r.Header.Get("X-Clowder-Desktop-Token") == quitToken {
			quitCalled.Store(true)
			_ = os.WriteFile(desktopStopFile, []byte("stop"), 0o600)
			w.WriteHeader(http.StatusAccepted)
			return
		}
		http.Error(w, "unexpected", http.StatusBadRequest)
	}))
	defer desktopSrv.Close()

	// Backend server intentionally ignores shutdown (returns 403) so the script must fall back
	// to scoped Stop-Process for clowder.exe while keeping the decoy in otherDir untouched.
	backendSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/api/v1/local/shutdown" {
			shutdownCalled.Store(true)
			http.Error(w, "unmanaged", http.StatusForbidden)
			return
		}
		http.Error(w, "unexpected", http.StatusBadRequest)
	}))
	defer backendSrv.Close()

	desktopURL, err := url.Parse(desktopSrv.URL)
	if err != nil {
		t.Fatal(err)
	}
	controlPort, err := strconv.Atoi(desktopURL.Port())
	if err != nil {
		t.Fatal(err)
	}

	desktopState, _ := json.Marshal(map[string]any{
		"pid":         desktopProc.Process.Pid,
		"controlPort": controlPort,
		"quitToken":   quitToken,
	})
	if err := os.WriteFile(filepath.Join(dataDir, "desktop.json"), desktopState, 0o600); err != nil {
		t.Fatal(err)
	}
	serverState, _ := json.Marshal(map[string]any{
		"pid":  cliProc.Process.Pid,
		"addr": backendSrv.URL,
	})
	if err := os.WriteFile(filepath.Join(dataDir, "server.json"), serverState, 0o600); err != nil {
		t.Fatal(err)
	}

	// Give helper processes a moment to finish spawning.
	time.Sleep(200 * time.Millisecond)

	ps := resolveWindowsPowerShell()
	runCmd := exec.Command(ps, "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-InstallDir", installDir, "-DataDir", dataDir)
	procutil.HideWindow(runCmd)
	if out, err := runCmd.CombinedOutput(); err != nil {
		t.Fatalf("close_running.ps1 failed: %v\n%s", err, out)
	}

	if !quitCalled.Load() {
		t.Error("expected graceful POST /system/quit to be attempted for matching desktop PID")
	}
	if !shutdownCalled.Load() {
		t.Error("expected graceful POST /api/v1/local/shutdown to be attempted for matching CLI PID")
	}
	if _, err := os.Stat(filepath.Join(dataDir, "keep-backend-on-quit.json")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("keep-backend-on-quit.json should be cleaned up, stat err=%v", err)
	}

	// Both target files in installDir must now be writable.
	for _, target := range []string{desktopExe, cliExe} {
		f, err := os.OpenFile(target, os.O_RDWR, 0)
		if err != nil {
			t.Fatalf("expected %s to be writable after close_running.ps1, got: %v", target, err)
		}
		_ = f.Close()
	}

	// Decoy process in another directory must remain alive.
	select {
	case waitErr := <-decoyDone:
		t.Fatalf("decoy process in unrelated directory was unexpectedly stopped (pid=%d, waitErr=%v)", decoyProc.Process.Pid, waitErr)
	default:
	}
}
