package runtime

import (
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	goruntime "runtime"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

var (
	oscEscapeRe         = regexp.MustCompile(`\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`)
	httpURLRe           = regexp.MustCompile(`https?://[^\s<>"'` + "`" + `\)\]]+`)
	failedURLLineRe     = regexp.MustCompile(`(?i)\b(?:error|failed|unable to|cannot|refused|timed out)\b`)
	deviceCodeLabeledRe = regexp.MustCompile(`(?i)(?:code|enter|confirm)[^A-Z0-9]{0,28}\b([A-Z0-9]{3,5}-[A-Z0-9]{3,5})\b`)
	deviceCodeLineRe    = regexp.MustCompile(`^\s*([A-Z0-9]{3,5}-[A-Z0-9]{3,5})\s*$`)
	acceptsInputRe      = regexp.MustCompile(`(?i)(?:paste\s+(?:the\s+)?(?:authorization\s+)?(?:url|code|redirect|callback|token)|enter\s+(?:the\s+)?(?:authorization\s+)?(?:code|url|token)|if it doesn't connect)`)
)

func (f *loginFlow) ingestChunk(chunk string) {
	cleaned := cleanTerminalChunk(chunk)
	if cleaned == "" {
		return
	}

	f.mu.Lock()
	defer f.mu.Unlock()

	f.rawAccum.WriteString(cleaned)
	full := f.rawAccum.String()
	if len(full) > loginOutputMaxBytes {
		full = full[len(full)-loginOutputMaxBytes:]
	}
	f.snap.Output = strings.TrimSpace(full)

	parsedURL, parsedCode, acceptsInput := parseLoginOutput(full)
	if parsedURL != "" && (f.snap.AuthURL == "" || len(parsedURL) > len(f.snap.AuthURL)) {
		f.snap.AuthURL = parsedURL
	}
	if parsedCode != "" {
		f.snap.UserCode = parsedCode
	}
	if acceptsInput {
		f.snap.AcceptsInput = true
	}
	if f.snap.Status == "starting" && (f.snap.AuthURL != "" || f.snap.UserCode != "" || f.snap.Output != "") {
		f.snap.Status = "waiting"
	}
}

const browserShimURLFile = "captured-auth-url.txt"

// syncCapturedShimURL reads URLs recorded by the browser-open shim into a file
// beside the shim executable. This catches CLIs (such as Gemini CLI) that spawn
// `open` / `xdg-open` with `stdio: "ignore"`, which discards the shim's stderr.
func (f *loginFlow) syncCapturedShimURL() {
	if f == nil || strings.TrimSpace(f.shimDir) == "" {
		return
	}
	f.mu.Lock()
	active := f.snap.Status == "starting" || f.snap.Status == "waiting"
	shimDir := f.shimDir
	f.mu.Unlock()
	if !active {
		return
	}
	raw, err := os.ReadFile(filepath.Join(shimDir, browserShimURLFile))
	if err != nil || len(raw) == 0 {
		return
	}
	var latest string
	for _, ln := range strings.Split(string(raw), "\n") {
		u := strings.TrimSpace(ln)
		if strings.HasPrefix(u, "http://") || strings.HasPrefix(u, "https://") {
			latest = u
		}
	}
	if latest == "" {
		return
	}
	f.recordInterceptedAuthURL(latest)
}

func (f *loginFlow) recordInterceptedAuthURL(rawURL string) {
	u := strings.TrimSpace(rawURL)
	if !strings.HasPrefix(u, "http://") && !strings.HasPrefix(u, "https://") {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.recordInterceptedAuthURLLocked(u)
}

func (f *loginFlow) recordInterceptedAuthURLLocked(u string) {
	f.shimIntercepted = true
	f.snap.BrowserLaunched = false
	if f.snap.AuthURL == "" || len(u) > len(f.snap.AuthURL) {
		f.snap.AuthURL = u
	}
	if f.snap.Status == "starting" {
		f.snap.Status = "waiting"
	}
}

// createBrowserInterceptShim creates a temporary directory with a browser-open shim
// (`open` on macOS, `xdg-open` on Linux, and `clowder-browser-shim` for BROWSER).
// When a login CLI tries to auto-open an http(s) URL on the server machine, the shim
// prints the URL to stderr (`[clowder-auth-url] <url>`) and exits 0 instead of popping
// up a stray desktop window — letting the Clowder UI open it in the user's active browser.
func createBrowserInterceptShim() (string, string, error) {
	dir, err := os.MkdirTemp("", "clowder-login-shim-*")
	if err != nil {
		return "", "", err
	}
	if goruntime.GOOS == "windows" {
		// Prefer a native .exe hardlink/copy of companion clowder.exe over a .cmd
		// script: Windows CreateProcessW runs .cmd files through cmd.exe /c, which
		// splits unquoted OAuth URLs on '&' and '=' before the script even starts.
		if cliExe := findCompanionClowderCLIWindows(); cliExe != "" {
			shimExe := filepath.Join(dir, "clowder-browser-shim.exe")
			if err := hardlinkOrCopyFile(cliExe, shimExe); err == nil {
				return dir, shimExe, nil
			}
		}
		cmdScript := windowsBrowserInterceptCmdScript()
		shimPath := filepath.Join(dir, "clowder-browser-shim.cmd")
		if err := os.WriteFile(shimPath, []byte(cmdScript), 0o700); err != nil {
			_ = procutil.RemoveAll(dir)
			return "", "", err
		}
		return dir, shimPath, nil
	}
	shimScript := `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    http://*|https://*)
      printf '%s\n' "$arg" >> "$(dirname "$0")/` + browserShimURLFile + `" 2>/dev/null || true
      printf '\n[clowder-auth-url] %s\n' "$arg" >&2
      exit 0
      ;;
  esac
done
exit 0
`
	shimPath := filepath.Join(dir, "clowder-browser-shim")
	if err := os.WriteFile(shimPath, []byte(shimScript), 0o700); err != nil {
		_ = procutil.RemoveAll(dir)
		return "", "", err
	}
	if goruntime.GOOS == "darwin" {
		_ = os.WriteFile(filepath.Join(dir, "open"), []byte(shimScript), 0o700)
	} else {
		_ = os.WriteFile(filepath.Join(dir, "xdg-open"), []byte(shimScript), 0o700)
	}
	return dir, shimPath, nil
}

// findCompanionClowderCLIWindows locates the console-subsystem clowder.exe
// binary (excluding clowder-desktop.exe, which is built with -H windowsgui and
// has no stderr).
func findCompanionClowderCLIWindows() string {
	isCLIBin := func(p string) bool {
		p = strings.TrimSpace(p)
		if p == "" {
			return false
		}
		if !strings.EqualFold(filepath.Base(p), "clowder.exe") {
			return false
		}
		st, err := os.Stat(p)
		return err == nil && !st.IsDir()
	}
	if envBin := strings.TrimSpace(os.Getenv("CLOWDER_BIN")); isCLIBin(envBin) {
		return envBin
	}
	if exe, err := os.Executable(); err == nil && exe != "" {
		if isCLIBin(exe) {
			return exe
		}
		cand := filepath.Join(filepath.Dir(exe), "clowder.exe")
		if isCLIBin(cand) {
			return cand
		}
	}
	if p, ok := ResolveCLIBinary("clowder"); ok && isCLIBin(p) {
		return p
	}
	return ""
}

func hardlinkOrCopyFile(src, dst string) error {
	if err := os.Link(src, dst); err == nil {
		return nil
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = procutil.Remove(dst)
		return err
	}
	return out.Close()
}

// windowsBrowserInterceptCmdScript generates a fallback .cmd shim when no
// companion clowder.exe is present (safe for quoted URL arguments).
func windowsBrowserInterceptCmdScript() string {
	return "@echo off\r\n" +
		":loop\r\n" +
		"if \"%~1\"==\"\" goto :eof\r\n" +
		"setlocal DisableDelayedExpansion\r\n" +
		"set \"arg=%~1\"\r\n" +
		"setlocal EnableDelayedExpansion\r\n" +
		"if /i \"!arg:~0,7!\"==\"http://\" (\r\n" +
		"  >>\"%~dp0captured-auth-url.txt\" echo !arg!\r\n" +
		"  echo [clowder-auth-url] !arg! 1>&2\r\n" +
		"  endlocal & endlocal & exit /b 0\r\n" +
		")\r\n" +
		"if /i \"!arg:~0,8!\"==\"https://\" (\r\n" +
		"  >>\"%~dp0captured-auth-url.txt\" echo !arg!\r\n" +
		"  echo [clowder-auth-url] !arg! 1>&2\r\n" +
		"  endlocal & endlocal & exit /b 0\r\n" +
		")\r\n" +
		"endlocal\r\n" +
		"endlocal\r\n" +
		"shift\r\n" +
		"goto :loop\r\n"
}

func buildLoginEnvWithOptions(shimDir, shimPath string, extra map[string]string, strip []string) []string {
	stripSet := map[string]bool{}
	for _, k := range strip {
		stripSet[strings.ToUpper(strings.TrimSpace(k))] = true
	}
	overrideSet := map[string]bool{}
	for k := range extra {
		overrideSet[strings.ToUpper(strings.TrimSpace(k))] = true
	}
	var out []string
	var curPath string
	for _, kv := range os.Environ() {
		k, v, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		uk := strings.ToUpper(k)
		if stripSet[uk] || overrideSet[uk] {
			continue
		}
		switch uk {
		case "PATH":
			curPath = v
			continue
		case "BROWSER", "NO_COLOR", "CLICOLOR", "CLICOLOR_FORCE", "FORCE_COLOR":
			continue
		}
		out = append(out, kv)
	}
	newPath := shimDir
	if curPath != "" {
		newPath = shimDir + string(os.PathListSeparator) + curPath
	}
	out = append(out,
		"PATH="+newPath,
		"BROWSER="+shimPath,
		"NO_COLOR=1",
		"CLICOLOR=0",
		"TERM=dumb",
	)
	for k, v := range extra {
		out = append(out, k+"="+v)
	}
	return out
}

func cleanTerminalChunk(s string) string {
	s = oscEscapeRe.ReplaceAllString(s, "")
	s = ansiEscapeRe.ReplaceAllString(s, "")
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	return s
}

// parseAuthURL separates explicit browser-shim URLs (`[clowder-auth-url] ...`) from
// fallback URLs detected in terminal output lines.
func parseAuthURL(raw string) (shimURL, fallbackURL string) {
	lines := strings.Split(raw, "\n")

	// Prefer explicit URL captured by our browser shim if present.
	for _, ln := range lines {
		t := strings.TrimSpace(ln)
		if strings.HasPrefix(t, "[clowder-auth-url] ") {
			u := strings.TrimRight(strings.TrimSpace(strings.TrimPrefix(t, "[clowder-auth-url] ")), ".,;:")
			if strings.HasPrefix(u, "http://") || strings.HasPrefix(u, "https://") {
				shimURL = u
			}
		}
	}
	if shimURL != "" {
		return shimURL, ""
	}

	for i := 0; i < len(lines); i++ {
		ln := lines[i]
		if failedURLLineRe.MatchString(ln) {
			continue
		}
		m := httpURLRe.FindString(ln)
		if m == "" {
			continue
		}
		// Stitch wrapped URL continuation lines (pure non-space URL characters on next line).
		var fullBuf strings.Builder
		fullBuf.WriteString(m)
		for j := i + 1; j < len(lines); j++ {
			next := strings.TrimSpace(lines[j])
			if next == "" || strings.ContainsAny(next, " \t") {
				break
			}
			if strings.HasPrefix(next, "http://") || strings.HasPrefix(next, "https://") || strings.HasPrefix(next, "[") {
				break
			}
			if strings.HasSuffix(next, ":") || failedURLLineRe.MatchString(next) {
				break
			}
			if isURLContinuation(next) {
				fullBuf.WriteString(next)
				i = j
			} else {
				break
			}
		}
		full := strings.TrimRight(fullBuf.String(), ".,;:")
		if isLikelyAuthURL(full) {
			return "", full
		}
	}
	return "", ""
}

// parseLoginOutput extracts the sign-in URL, optional device code, and whether the CLI
// accepts manual callback URL / code pasted into stdin.
func parseLoginOutput(raw string) (authURL, userCode string, acceptsInput bool) {
	lines := strings.Split(raw, "\n")
	shimURL, fallbackURL := parseAuthURL(raw)
	if shimURL != "" {
		authURL = shimURL
	} else {
		authURL = fallbackURL
	}

	if authURL != "" {
		if u, err := url.Parse(authURL); err == nil {
			for _, key := range []string{"user_code", "code"} {
				if v := strings.TrimSpace(u.Query().Get(key)); v != "" && len(v) <= 16 && strings.Contains(v, "-") {
					userCode = v
					break
				}
			}
		}
	}

	if userCode == "" {
		if m := deviceCodeLabeledRe.FindStringSubmatch(raw); len(m) == 2 {
			userCode = m[1]
		}
	}
	if userCode == "" {
		for _, ln := range lines {
			if m := deviceCodeLineRe.FindStringSubmatch(ln); len(m) == 2 {
				userCode = m[1]
				break
			}
		}
	}

	acceptsInput = acceptsInputRe.MatchString(raw)
	return authURL, userCode, acceptsInput
}

func isURLContinuation(s string) bool {
	if len(s) < 4 {
		return false
	}
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') {
			continue
		}
		switch r {
		case '-', '_', '.', '~', '%', '&', '=', '+', '/', '?', '#', ':', '@':
			continue
		default:
			return false
		}
	}
	return true
}

func isLikelyAuthURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return false
	}
	host := strings.ToLower(u.Hostname())
	if host == "127.0.0.1" || host == "localhost" || host == "::1" {
		return false
	}
	return true
}

func extractLoginErrorMessage(output string) string {
	lines := strings.Split(strings.TrimSpace(output), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		ln := strings.TrimSpace(lines[i])
		if ln == "" || strings.HasPrefix(ln, "[clowder-auth-url]") {
			continue
		}
		if failedURLLineRe.MatchString(ln) {
			return ln
		}
	}
	for i := len(lines) - 1; i >= 0; i-- {
		ln := strings.TrimSpace(lines[i])
		if ln != "" && !strings.HasPrefix(ln, "[clowder-auth-url]") {
			return ln
		}
	}
	return ""
}
