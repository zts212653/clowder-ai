//go:build windows

package runtime

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestWindowsBrowserInterceptCmdScriptExecutesSafelyWithQuotedOAuthURL(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	shim := filepath.Join(dir, "shim.cmd")
	if err := os.WriteFile(shim, []byte(windowsBrowserInterceptCmdScript()), 0o700); err != nil {
		t.Fatalf("write shim: %v", err)
	}
	wantURL := "https://auth.example.com/oauth/authorize?response_type=code&client_id=abc_123&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fcb&state=xyz!456"
	cmd := exec.Command("cmd.exe")
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow: true,
		CmdLine:    fmt.Sprintf(`cmd.exe /c ""%s" --new-window "%s""`, shim, wantURL),
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("run shim: %v (stderr=%q)", err, stderr.String())
	}
	got := strings.TrimSpace(stderr.String())
	wantLine := "[clowder-auth-url] " + wantURL
	if got != wantLine {
		t.Fatalf("shim stderr = %q, want %q", got, wantLine)
	}
}
