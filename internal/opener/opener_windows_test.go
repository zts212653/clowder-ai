//go:build windows

package opener

import (
	"errors"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWindowsExplorerPaths(t *testing.T) {
	t.Parallel()
	for raw, want := range map[string]string{
		"C:/":                  `explorer.exe "C:\"`,
		"D:/a b/../我的, 文件.txt": `explorer.exe /select,"D:\我的, 文件.txt"`,
		"//server/share/a b":   `explorer.exe /select,"\\server\share\a b"`,
	} {
		if got := explorerCommandLine(filepath.Clean(raw)); got != want {
			t.Errorf("%q: got %q, want %q", raw, got, want)
		}
	}
	if err := openOS("https://example.org/\x00ignored"); err == nil {
		t.Fatal("ShellExecute accepted embedded NUL")
	}
}

func TestLaunchResults(t *testing.T) {
	t.Parallel()
	if err := checkLaunch(0); err != nil {
		t.Fatal(err)
	}
	process, err := windows.OpenProcess(windows.SYNCHRONIZE, false, windows.GetCurrentProcessId())
	if err != nil {
		t.Fatal(err)
	}
	if err := checkLaunch(process); err != nil {
		t.Fatal(err)
	}
	for code, want := range map[uint32]error{0: nil, 21: ErrBrowserProfileInUse, 1: ErrBrowserLaunchFailed} {
		err := launchResult(code)
		if !errors.Is(err, want) {
			t.Fatalf("exit %d: %v", code, err)
		}
		var launch *LaunchError
		if want != nil && (!errors.As(err, &launch) || launch.ExitCode != code) {
			t.Fatalf("lost exit code: %v", err)
		}
	}
}
