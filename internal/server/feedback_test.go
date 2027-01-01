package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestMain(m *testing.M) {
	// Subprocess test helpers exit via syscall.Exit to skip TSan's 1000ms
	// atexit_sleep_ms delay on os.Exit(0) under -race while keeping full race
	// detection on all actual test runs.
	if os.Getenv("CLOWDER_FAKE_GH") == "1" {
		syscall.Exit(runFakeGH())
	}
	if cli := os.Getenv("GO_WANT_MANAGED_PROBE_CLI"); cli != "" {
		syscall.Exit(runManagedProbeCLIHelper(cli))
	}
	if os.Getenv("CLOWDER_PLUGIN_HOOK_HELPER") == "1" {
		syscall.Exit(runPluginSyncProvidersHookHelper())
	}
	if os.Getenv("CLOWDER_TEST_CLI_HOOK") == "1" {
		syscall.Exit(runPluginCLIUpdateHookHelper())
	}
	if os.Getenv("CLOWDER_TEST_EXT_HOOKS") == "1" {
		syscall.Exit(runPluginExtHooksHelper())
	}
	if os.Getenv("GO_WANT_SPEECH_HELPER") == "1" {
		syscall.Exit(runSpeechHelper())
	}
	if os.Getenv("CLOWDER_FEEDBACK_HOOK_HELPER") == "1" {
		syscall.Exit(runFeedbackHookHelper())
	}
	restoreHome := procutil.IsolateTestHome()
	restore := i18n.SetHostLocaleForTest(i18n.LocaleZhCN)
	code := m.Run()
	restore()
	restoreHome()
	os.Exit(code)
}

func runFakeGH() int {
	root := os.Getenv("CLOWDER_FAKE_GH_DIR")
	if root == "" {
		return 2
	}
	modeBytes, _ := os.ReadFile(filepath.Join(root, "mode"))
	mode := strings.TrimSpace(string(modeBytes))
	args := os.Args[1:]
	if len(args) < 2 {
		return 2
	}
	if args[0] == "auth" && args[1] == "status" {
		if mode == "logout" {
			return 1
		}
		fmt.Fprintln(os.Stdout, "github.com")
		return 0
	}
	if args[0] != "issue" || args[1] != "create" {
		return 3
	}
	get := func(key string) string {
		for i, v := range args {
			if v == key && i+1 < len(args) {
				return args[i+1]
			}
		}
		return ""
	}
	title, repo, bodyFile := get("--title"), get("-R"), get("--body-file")
	if repo != "zts212653/clowder-ai" || title == "" || bodyFile == "" {
		return 4
	}
	data, err := os.ReadFile(bodyFile)
	if err != nil || len(data) == 0 || !utf8.Valid(data) || bytes.HasPrefix(data, []byte{0xEF, 0xBB, 0xBF}) {
		return 5
	}
	call, _ := json.Marshal(map[string]any{"args": args, "body": string(data), "file": bodyFile})
	_ = os.WriteFile(filepath.Join(root, "call.json"), call, 0o600)
	switch mode {
	case "fail":
		fmt.Fprintln(os.Stderr, "ghp_FAKESECRETCLI123456789012345678901234567890")
		return 1
	case "invalid":
		fmt.Fprintln(os.Stdout, "https://github.com/wrong/repo/issues/123")
		return 0
	default:
		fmt.Fprintln(os.Stdout, "https://github.com/zts212653/clowder-ai/issues/987654")
		return 0
	}
}

type fakeGHFixture struct{ root string }

func (f fakeGHFixture) setMode(t *testing.T, mode string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(f.root, "mode"), []byte(mode), 0o600); err != nil {
		t.Fatalf("write fake gh mode: %v", err)
	}
}

func (f fakeGHFixture) call(t *testing.T) (map[string]any, bool) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(f.root, "call.json"))
	if err == nil {
		var out map[string]any
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatalf("decode fake gh call: %v", err)
		}
		return out, true
	}
	if !os.IsNotExist(err) {
		t.Fatalf("read fake gh call: %v", err)
	}
	bodyBytes, err := os.ReadFile(filepath.Join(f.root, "call.body"))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, false
		}
		t.Fatalf("read fake gh call.body: %v", err)
	}
	if len(bodyBytes) == 0 || !utf8.Valid(bodyBytes) || bytes.HasPrefix(bodyBytes, []byte{0xEF, 0xBB, 0xBF}) {
		t.Fatalf("fake gh received invalid UTF-8 or BOM body")
	}
	fileBytes, _ := os.ReadFile(filepath.Join(f.root, "call.file"))
	argsBytes, _ := os.ReadFile(filepath.Join(f.root, "call.args"))
	rawArgs := strings.Split(strings.TrimRight(string(argsBytes), "\n"), "\n")
	args := make([]any, 0, len(rawArgs))
	for _, a := range rawArgs {
		if a != "" {
			args = append(args, a)
		}
	}
	return map[string]any{"args": args, "body": string(bodyBytes), "file": string(fileBytes)}, true
}

func isolateFeedbackHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("APPDATA", filepath.Join(home, "AppData", "Roaming"))
	t.Setenv("LOCALAPPDATA", filepath.Join(home, "AppData", "Local"))
	for _, k := range []string{"npm_config_cache", "NPM_CONFIG_PREFIX", "PNPM_HOME", "GROK_HOME"} {
		t.Setenv(k, "")
	}
	return home
}

func installFakeGH(t *testing.T, mode string) fakeGHFixture {
	t.Helper()
	root := t.TempDir()
	fixture := fakeGHFixture{root: root}
	fixture.setMode(t, mode)
	binDir := filepath.Join(root, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir fake gh bin: %v", err)
	}
	if goruntime.GOOS == "windows" {
		dest := filepath.Join(binDir, "gh.exe")
		exe, err := os.Executable()
		if err != nil {
			t.Fatalf("resolve test executable: %v", err)
		}
		if err := os.Link(exe, dest); err != nil {
			raw, readErr := os.ReadFile(exe)
			if readErr != nil {
				t.Fatalf("read test executable: %v", readErr)
			}
			if writeErr := os.WriteFile(dest, raw, 0o755); writeErr != nil {
				t.Fatalf("write fake gh executable: %v", writeErr)
			}
		}
		_ = os.Chmod(dest, 0o755)
	} else {
		dest := filepath.Join(binDir, "gh")
		script := `#!/bin/sh
root="$CLOWDER_FAKE_GH_DIR"
[ -n "$root" ] || exit 2
mode=$(tr -d '\r\n' < "$root/mode" 2>/dev/null)
[ "$#" -ge 2 ] || exit 2
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  [ "$mode" = "logout" ] && exit 1
  echo "github.com"
  exit 0
fi
if [ "$1" != "issue" ] || [ "$2" != "create" ]; then
  exit 3
fi
title=""; repo=""; bodyfile=""
: > "$root/call.args"
prev=""
for arg in "$@"; do
  printf '%s\n' "$arg" >> "$root/call.args"
  case "$prev" in
    --title) title="$arg" ;;
    -R) repo="$arg" ;;
    --body-file) bodyfile="$arg" ;;
  esac
  prev="$arg"
done
if [ "$repo" != "zts212653/clowder-ai" ] || [ -z "$title" ] || [ -z "$bodyfile" ]; then
  exit 4
fi
[ -s "$bodyfile" ] || exit 5
cp "$bodyfile" "$root/call.body" || exit 5
printf '%s' "$bodyfile" > "$root/call.file"
case "$mode" in
  fail)
    echo "ghp_FAKESECRETCLI123456789012345678901234567890" >&2
    exit 1
    ;;
  invalid)
    echo "https://github.com/wrong/repo/issues/123"
    exit 0
    ;;
  *)
    echo "https://github.com/zts212653/clowder-ai/issues/987654"
    exit 0
    ;;
esac
`
		if err := os.WriteFile(dest, []byte(script), 0o755); err != nil {
			t.Fatalf("write fake gh script: %v", err)
		}
	}
	isolateFeedbackHome(t)
	if goruntime.GOOS == "windows" {
		t.Setenv("PATH", binDir)
	} else {
		t.Setenv("PATH", binDir+string(os.PathListSeparator)+"/bin"+string(os.PathListSeparator)+"/usr/bin")
	}
	t.Setenv("CLOWDER_FAKE_GH", "1")
	t.Setenv("CLOWDER_FAKE_GH_DIR", root)
	return fixture
}

func newFeedbackTestServer(t *testing.T) (*Server, string) {
	t.Helper()
	srv, _, _, dbPath := newTestServer(t)
	srv.SetVersion("v2.0.0")
	srv.SetFeedbackDataPath(dbPath)
	return srv, filepath.Dir(dbPath)
}

func doFeedbackRequest(t *testing.T, h http.Handler, method, path string, body any) (int, map[string]any) {
	t.Helper()
	rec := doReq(t, h, method, path, body, withLocal)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func feedbackRecordFromResponse(t *testing.T, resp map[string]any) map[string]any {
	t.Helper()
	rec, ok := resp["record"].(map[string]any)
	if !ok {
		t.Fatalf("expected record object in response: %v", resp)
	}
	if _, dup := resp["url"]; dup {
		t.Fatalf("response duplicated record fields at top level: %v", resp)
	}
	return rec
}

func mountFeedbackPlugin(t *testing.T, srv *Server, dir string, mf plugins.Manifest, extraFiles map[string]string) *plugins.Manager {
	t.Helper()
	pluginsDir := filepath.Join(dir, "plugins")
	pdir := filepath.Join(pluginsDir, mf.ID)
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, content := range extraFiles {
		mode := os.FileMode(0o644)
		if strings.HasSuffix(name, ".sh") {
			mode = 0o755
		}
		if err := os.WriteFile(filepath.Join(pdir, name), []byte(content), mode); err != nil {
			t.Fatal(err)
		}
	}
	raw, _ := json.MarshalIndent(mf, "", "  ")
	if err := os.WriteFile(filepath.Join(pdir, plugins.ManifestFileName), raw, 0o644); err != nil {
		t.Fatal(err)
	}
	pm := plugins.NewManager(pluginsDir, nil)
	pm.SetBundledDirs()
	pm.Reload()
	srv.SetPluginsManager(pm)
	return pm
}

func TestFeedbackStatusAndSubmitWithFakeGH(t *testing.T) {
	fixture := installFakeGH(t, "ok")
	srv, dir := newFeedbackTestServer(t)
	h := srv.Handler()

	// Seed server.log with > feedbackLogLineLimit lines + secrets to verify both redaction & line capping.
	logLines := []string{
		`2026-12-18 11:30:58.335 INF [app] Clowder AI dev listening on http://127.0.0.1:49327 (db: E:\work\clowder.db)`,
	}
	for i := 0; i < 8; i++ {
		logLines = append(logLines, fmt.Sprintf(`2026-12-18 11:31:0%d.000 WRN [http] request.slow %d token=ghp_LOGFAKESECRET12345678901234567890 path=/Users/alice/private/%d.log`, i, i, i))
	}
	logLines = append(logLines, `2026-12-18 11:31:09.000 ERR [engine] failed reading C:\Users\张三\我的 项目\config.json Authorization: Bearer LOGSECRET123456789 {"apiKey":"sk-LIMITSECRET1234567890"}`)
	if err := os.WriteFile(filepath.Join(dir, "server.log"), []byte(strings.Join(logLines, "\n")+"\n"), 0o644); err != nil {
		t.Fatalf("write log fixture: %v", err)
	}

	code, status := doFeedbackRequest(t, h, http.MethodGet, "/api/v1/feedback/status", nil)
	if code != http.StatusOK || status["version"] != "v2.0.0" || status["os"] != goruntime.GOOS ||
		status["ghInstalled"] != true || status["ghLoggedIn"] != true {
		t.Fatalf("unexpected env status: code=%d body=%v", code, status)
	}
	if _, hasLog := status["logSummary"]; hasLog {
		t.Fatalf("status must not include server log summary by default: %v", status)
	}
	if recs, ok := status["records"].([]any); !ok || len(recs) != 0 {
		t.Fatalf("expected empty records array, got %#v", status["records"])
	}

	code, logResp := doFeedbackRequest(t, h, http.MethodGet, "/api/v1/feedback/log-summary", nil)
	if code != http.StatusOK {
		t.Fatalf("log summary code = %d body=%v", code, logResp)
	}
	logSummary, _ := logResp["logSummary"].(string)
	summaryLines := strings.Split(strings.TrimSpace(logSummary), "\n")
	if logSummary == "" || len(summaryLines) > feedbackLogLineLimit {
		t.Fatalf("expected non-empty capped log summary (<=%d lines), got %d: %s", feedbackLogLineLimit, len(summaryLines), logSummary)
	}
	assertNoStrings(t, "log summary", logSummary,
		"INF [app]", "LOGFAKESECRET", "LOGSECRET", "ghp_", "sk-LIMIT", "Bearer LOG",
		`C:\Users\张三`, "我的 项目", "E:\\work\\clowder.db", "/Users/alice/private")
	if !strings.Contains(logSummary, "WRN [http]") || !strings.Contains(logSummary, "ERR [engine]") {
		t.Fatalf("expected WRN/ERR lines in summary: %s", logSummary)
	}

	title := `崩溃 Bearer title-secret-123456789 ghp_TITLESECRET12345678901234567890`
	description := strings.Join([]string{
		`点击按钮后崩溃，发生在 C:\Users\张三\我的 项目\secret.txt`,
		`另一次打开 C:\Users\李四\我的 项目 后报错`,
		`路径 C:\Users\alice\app.log then normal prose 仍保留`,
		`路径 C:\Users\alice\app 后点击崩溃仍保留`,
		"路径 /Users/alice/app.log\n下一行描述保持完整",
		`另见 /Users/alice/private/app.log 与 github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz`,
		`配置 {"apiKey":"sk-proj-SECRET1234567890ABCDE","token":"plain-token-value"} 和 password=supersecret`,
		`配置 api_key="fake-value-12345" 和 token='my private value'`,
		`另试 api_key: "colon-secret-value" 与 token := "assign secret value"`,
	}, "\n")
	code, submit := doFeedbackRequest(t, h, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type": "bug", "title": title, "description": description,
		"analysisTopicId": "topic-123", "analysisTopicTitle": "反馈分析：崩溃 sk-proj-TITLESECRET1234567890",
	})
	if code != http.StatusOK || submit["historySaved"] != true {
		t.Fatalf("submit code=%d body=%v", code, submit)
	}
	record := feedbackRecordFromResponse(t, submit)
	if record["url"] != "https://github.com/zts212653/clowder-ai/issues/987654" {
		t.Fatalf("unexpected submit url: %v", submit)
	}
	if n, ok := record["number"].(float64); !ok || int(n) != 987654 {
		t.Fatalf("unexpected submit number: %v", record["number"])
	}
	if record["title"] == title || strings.Contains(fmt.Sprint(submit), "TITLESECRET") {
		t.Fatalf("response leaked unredacted title: %v", submit)
	}

	call, ok := fixture.call(t)
	if !ok {
		t.Fatal("expected fake gh call")
	}
	joinedArgs := fmt.Sprint(call["args"])
	if !strings.Contains(joinedArgs, "issue") || !strings.Contains(joinedArgs, "create") || !strings.Contains(joinedArgs, "zts212653/clowder-ai") {
		t.Fatalf("unexpected gh args: %v", call["args"])
	}
	bodyText, _ := call["body"].(string)
	if !utf8.ValidString(bodyText) || strings.HasPrefix(bodyText, "\ufeff") {
		t.Fatal("body must be UTF-8 without BOM")
	}
	assertNoStrings(t, "issue body", bodyText,
		"title-secret-123456789", "TITLESECRET", "LOGFAKESECRET",
		"github_pat_11ABCDEFG", "sk-proj-SECRET", "plain-token-value", "supersecret",
		"fake-value-12345", "my private value", "colon-secret-value", "assign secret value",
		`C:\Users\张三`, "我的 项目", "/Users/alice/private", "E:\\work\\clowder.db",
		"request.slow", "failed reading")
	for _, want := range []string{
		"[REDACTED]", "[本地路径]", "### 标题", "### 问题类型", "Bug", "### 问题描述", "### 环境",
		"v2.0.0", feedbackOSLabel(goruntime.GOOS),
		"后报错", "then normal prose 仍保留", "后点击崩溃仍保留", "下一行描述保持完整",
	} {
		if !strings.Contains(bodyText, want) {
			t.Fatalf("issue body missing %q:\n%s", want, bodyText)
		}
	}
	if tmpFile, _ := call["file"].(string); tmpFile == "" {
		t.Fatal("missing temp body file path")
	} else if _, err := os.Stat(tmpFile); !os.IsNotExist(err) {
		t.Fatalf("expected temp body file cleaned up, stat err=%v", err)
	}

	historyRaw, err := os.ReadFile(filepath.Join(dir, "feedback.json"))
	if err != nil {
		t.Fatalf("read feedback history: %v", err)
	}
	assertNoStrings(t, "history file", string(historyRaw), "TITLESECRET", "sk-proj-SECRET")
	var history feedbackHistoryFile
	if err := json.Unmarshal(historyRaw, &history); err != nil || len(history.Records) != 1 ||
		history.Records[0].Number != 987654 || history.Records[0].AnalysisTopicID != "topic-123" {
		t.Fatalf("unexpected history: %+v err=%v", history.Records, err)
	}

	// Explicitly unchecked environment must be omitted.
	code, submit2 := doFeedbackRequest(t, h, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type": "feature", "title": "希望支持快捷键", "description": "希望可以自定义打开反馈的快捷键。",
		"includeVersion": false, "includeOS": false,
	})
	if code != http.StatusOK {
		t.Fatalf("second submit code = %d body=%v", code, submit2)
	}
	call2, ok := fixture.call(t)
	if !ok {
		t.Fatal("expected second fake gh call")
	}
	body2, _ := call2["body"].(string)
	assertNoStrings(t, "unchecked env body", body2, "v2.0.0", "Windows", "### 环境")
	if !strings.Contains(body2, "功能建议") {
		t.Fatalf("expected feature type label in body:\n%s", body2)
	}
	code, status2 := doFeedbackRequest(t, h, http.MethodGet, "/api/v1/feedback/status", nil)
	if recs, _ := status2["records"].([]any); code != http.StatusOK || len(recs) != 2 {
		t.Fatalf("expected 2 records in status, got code=%d len=%d", code, len(recs))
	}
}

func TestFeedbackHandlersRejectNonLoopbackRequests(t *testing.T) {
	srv, _ := newFeedbackTestServer(t)
	h := srv.Handler()
	t.Setenv("PATH", t.TempDir())
	for _, ep := range [][2]string{
		{http.MethodGet, "/api/v1/feedback/status"},
		{http.MethodGet, "/api/v1/feedback/log-summary"},
		{http.MethodPost, "/api/v1/feedback/submit"},
		{http.MethodPost, "/api/v1/feedback/records/sync"},
		{http.MethodPost, "/api/v1/feedback/records/remove"},
	} {
		for _, src := range []struct{ remote, header string }{
			{remote: "192.168.1.50:51234"},
			{remote: "127.0.0.1:54321", header: "X-Forwarded-For"},
			{remote: "127.0.0.1:54321", header: "Forwarded"},
			{remote: "127.0.0.1:54321", header: "X-Real-IP"},
		} {
			opts := []func(*http.Request){withLocal, withRemoteAddr(src.remote)}
			if src.header != "" {
				opts = append(opts, func(r *http.Request) { r.Header.Set(src.header, "203.0.113.5") })
			}
			if rec := doReq(t, h, ep[0], ep[1], "{", opts...); rec.Code != http.StatusForbidden {
				t.Fatalf("%s %s %s status = %d body=%s", ep[0], ep[1], src.remote, rec.Code, rec.Body.String())
			}
		}
	}
}

func TestFeedbackSubmitFailureDoesNotRecordOrLeakGHOutput(t *testing.T) {
	fixture := installFakeGH(t, "fail")
	srv, dir := newFeedbackTestServer(t)
	h := srv.Handler()

	code, resp := doFeedbackRequest(t, h, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type": "bug", "title": "提交失败测试", "description": "确认失败时不会落记录，也不泄漏 gh 原始输出。",
	})
	if code == http.StatusOK {
		t.Fatalf("expected failed submit status, got 200 body=%v", resp)
	}
	assertNoStrings(t, "failed submit response", fmt.Sprint(resp), "FAKESECRET", "ghp_FAKE")
	call, ok := fixture.call(t)
	if !ok {
		t.Fatal("expected fake gh issue create invocation")
	}
	if _, err := os.Stat(call["file"].(string)); !os.IsNotExist(err) {
		t.Fatalf("expected temp file cleaned after failed submit, err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "feedback.json")); !os.IsNotExist(err) {
		t.Fatalf("failed submit must not persist a feedback record, err=%v", err)
	}
	if code, status := doFeedbackRequest(t, h, http.MethodGet, "/api/v1/feedback/status", nil); code != http.StatusOK || len(status["records"].([]any)) != 0 {
		t.Fatalf("expected no records after failure: code=%d records=%v", code, status["records"])
	}

	fixture.setMode(t, "invalid")
	_ = os.Remove(filepath.Join(fixture.root, "call.json"))
	code, resp = doFeedbackRequest(t, h, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type": "bug", "title": "错误链接测试", "description": "gh 返回错误仓库链接时不应记录也不应返回该链接。",
	})
	if code == http.StatusOK {
		t.Fatalf("expected invalid URL submit failure, got 200 body=%v", resp)
	}
	assertNoStrings(t, "invalid gh output", fmt.Sprint(resp), "wrong/repo", "issues/123")
	if _, err := os.Stat(filepath.Join(dir, "feedback.json")); !os.IsNotExist(err) {
		t.Fatalf("invalid URL submit must not persist a record, err=%v", err)
	}
}

func TestFeedbackStatusGHDetectionAndValidation(t *testing.T) {
	t.Run("logged out", func(t *testing.T) {
		installFakeGH(t, "logout")
		srv, _ := newFeedbackTestServer(t)
		code, status := doFeedbackRequest(t, srv.Handler(), http.MethodGet, "/api/v1/feedback/status", nil)
		if code != http.StatusOK || status["ghInstalled"] != true || status["ghLoggedIn"] != false {
			t.Fatalf("unexpected logout status: code=%d body=%v", code, status)
		}
	})

	t.Run("gh missing", func(t *testing.T) {
		isolateFeedbackHome(t)
		t.Setenv("PATH", t.TempDir())
		t.Setenv("CLOWDER_FAKE_GH", "")
		srv, _ := newFeedbackTestServer(t)
		code, status := doFeedbackRequest(t, srv.Handler(), http.MethodGet, "/api/v1/feedback/status", nil)
		if code != http.StatusOK || status["ghInstalled"] != false || status["ghLoggedIn"] != false {
			t.Fatalf("unexpected missing-gh status: code=%d body=%v", code, status)
		}
	})

	t.Run("validation before gh/temp file", func(t *testing.T) {
		fixture := installFakeGH(t, "ok")
		srv, dir := newFeedbackTestServer(t)
		h := srv.Handler()
		for _, body := range []map[string]any{
			{"type": "bug", "title": "   ", "description": "有效描述"},
			{"type": "bug", "title": "有效标题", "description": "  "},
			{"type": "unknown", "title": "有效标题", "description": "有效描述"},
		} {
			if code, resp := doFeedbackRequest(t, h, http.MethodPost, "/api/v1/feedback/submit", body); code != http.StatusBadRequest {
				t.Fatalf("expected 400 for %v, got %d body=%v", body, code, resp)
			}
		}
		if _, ok := fixture.call(t); ok {
			t.Fatal("gh must not be invoked for invalid feedback")
		}
		if _, err := os.Stat(filepath.Join(dir, "feedback.json")); !os.IsNotExist(err) {
			t.Fatal("invalid feedback must not persist a record")
		}
	})
}

func TestFeedbackHistoryIsCappedAtLimit(t *testing.T) {
	installFakeGH(t, "ok")
	srv, dir := newFeedbackTestServer(t)
	h := srv.Handler()
	records := make([]feedbackRecord, 0, feedbackRecordsLimit+10)
	for i := 0; i < feedbackRecordsLimit+10; i++ {
		records = append(records, feedbackRecord{
			Number: 100 + i, URL: fmt.Sprintf("https://github.com/zts212653/clowder-ai/issues/%d", 100+i),
			Title: fmt.Sprintf("record %d", i), Type: "bug", CreatedAt: "2026-12-18T00:00:00Z",
		})
	}
	raw, _ := json.Marshal(feedbackHistoryFile{Records: records})
	if err := os.WriteFile(filepath.Join(dir, "feedback.json"), raw, 0o600); err != nil {
		t.Fatalf("seed history: %v", err)
	}
	code, status := doFeedbackRequest(t, h, http.MethodGet, "/api/v1/feedback/status", nil)
	if got, _ := status["records"].([]any); code != http.StatusOK || len(got) != feedbackRecordsLimit {
		t.Fatalf("expected status records capped at %d, got code=%d len=%d", feedbackRecordsLimit, code, len(got))
	}
	if code, _ = doFeedbackRequest(t, h, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type": "bug", "title": "capped record", "description": "ensure persisted history stays capped",
	}); code != http.StatusOK {
		t.Fatalf("submit code = %d", code)
	}
	historyRaw, err := os.ReadFile(filepath.Join(dir, "feedback.json"))
	if err != nil {
		t.Fatalf("read history: %v", err)
	}
	var history feedbackHistoryFile
	if err := json.Unmarshal(historyRaw, &history); err != nil || len(history.Records) != feedbackRecordsLimit || history.Records[0].Number != 987654 {
		t.Fatalf("expected capped history with newest first, got len=%d first=%+v err=%v", len(history.Records), history.Records[0], err)
	}
}

func TestFeedbackHistoryWriteFailureStillReturnsIssueLink(t *testing.T) {
	installFakeGH(t, "ok")
	srv, dir := newFeedbackTestServer(t)
	blocker := filepath.Join(dir, "blocker")
	if err := os.WriteFile(blocker, []byte("not a directory"), 0o600); err != nil {
		t.Fatalf("write blocker: %v", err)
	}
	srv.SetFeedbackDataPath(filepath.Join(blocker, "clowder.db"))

	code, resp := doFeedbackRequest(t, srv.Handler(), http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type": "bug", "title": "历史写入失败", "description": "Issue 创建成功后本地历史写入失败，仍应返回真实链接。",
	})
	if code != http.StatusOK || resp["historySaved"] != false {
		t.Fatalf("submit code=%d body=%v", code, resp)
	}
	if rec := feedbackRecordFromResponse(t, resp); rec["url"] != "https://github.com/zts212653/clowder-ai/issues/987654" {
		t.Fatalf("expected real issue link despite history failure: %v", rec)
	}
	assertNoStrings(t, "history error leak", fmt.Sprint(resp), blocker, "not a directory")
}

func runFeedbackHookHelper() int {
	var req plugins.HookRequest
	if err := json.NewDecoder(os.Stdin).Decode(&req); err != nil {
		return 2
	}
	switch req.Action {
	case "feedback_status":
		fmt.Println(`{"ok":true,"result":{"installed":true,"loggedIn":true}}`)
	case "feedback_submit":
		fmt.Println(`{"ok":true,"result":{"number":77,"url":"https://git.example.com/org/clowder-ai/issues/77"}}`)
	default:
		fmt.Println(`{"ok":false,"error":"unknown"}`)
	}
	return 0
}

func TestFeedbackHostPluginOverridesStatusSubmitAndPrompt(t *testing.T) {
	t.Cleanup(func() { engine.SetFeedbackTargetOverride(nil) })

	srv, dir := newFeedbackTestServer(t)
	var hookCmd []string
	extra := map[string]string{}
	if goruntime.GOOS == "windows" {
		exe, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		t.Setenv("CLOWDER_FEEDBACK_HOOK_HELPER", "1")
		hookCmd = []string{exe}
	} else {
		hookCmd = []string{filepath.Join(dir, "plugins", "forge-fb", "hook.sh")}
		extra["hook.sh"] = `#!/bin/sh
req=$(cat)
case "$req" in
  *'"feedback_status"'*) echo '{"ok":true,"result":{"installed":true,"loggedIn":true}}' ;;
  *'"feedback_submit"'*) echo '{"ok":true,"result":{"number":77,"url":"https://git.example.com/org/clowder-ai/issues/77"}}' ;;
  *) echo '{"ok":false,"error":"unknown"}' ;;
esac
`
	}
	mountFeedbackPlugin(t, srv, dir, plugins.Manifest{
		SchemaVersion: plugins.ExtensionSchemaVer, ID: "forge-fb", Name: "GitForge Feedback", Version: "1.0.0", Kind: "extension",
		Hook: &plugins.HookSpec{Command: hookCmd, Actions: []string{"feedback_status", "feedback_submit"}},
		Host: &plugins.HostSpec{
			Feedback: &plugins.HostFeedbackSpec{
				Provider: "GitForge", Repo: "org/clowder-ai",
				RepoURL: "https://git.example.com/org/clowder-ai", IssuesURL: "https://git.example.com/org/clowder-ai/issues",
				NewIssueURL: "https://git.example.com/org/clowder-ai/issues/new",
				CLIName:     "forge-cli", CLILoginCmd: "forge-cli auth login", PromptCommandHint: "forge-cli issue create -p org/clowder-ai",
			},
		},
	}, extra)
	h := srv.Handler()

	code, statusResp := doFeedbackRequest(t, h, http.MethodGet, "/api/v1/feedback/status", nil)
	if code != http.StatusOK || statusResp["provider"] != "GitForge" || statusResp["cliName"] != "forge-cli" || statusResp["cliLoggedIn"] != true {
		t.Fatalf("unexpected plugin feedback status: code=%d body=%v", code, statusResp)
	}
	code, subResp := doFeedbackRequest(t, h, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type": "feature", "title": "内网反馈测试", "description": "验证通过插件提交到 GitForge",
	})
	if code != http.StatusOK || subResp["historySaved"] != true {
		t.Fatalf("submit code=%d body=%v", code, subResp)
	}
	if rec := feedbackRecordFromResponse(t, subResp); rec["url"] != "https://git.example.com/org/clowder-ai/issues/77" {
		t.Fatalf("unexpected submitted record: %v", rec)
	}
	code, statusAfter := doFeedbackRequest(t, h, http.MethodGet, "/api/v1/feedback/status", nil)
	if recs, _ := statusAfter["records"].([]any); code != http.StatusOK || len(recs) != 1 {
		t.Fatalf("expected 1 persisted GitForge feedback record, got code=%d records=%v", code, statusAfter["records"])
	}

	prompt := engine.BuildSystemPromptWithLineageAndLocale(store.Agent{ID: "a", Name: "斑斑", DisplayName: "斑斑"}, store.Topic{ID: "t"}, nil, true, engine.TopicLineageContext{}, i18n.LocaleZhCN)
	if !strings.Contains(prompt, "GitForge") || !strings.Contains(prompt, "feedback.draft") || strings.Contains(prompt, "forge-cli issue create") {
		t.Fatalf("expected system prompt to use plugin feedback target via feedback.draft without direct CLI bypass:\n%s", prompt)
	}
}

func TestFeedbackHostPluginBrowserAuthFlow(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("node"); err != nil {
		t.Fatalf("node is required for plugin hook test: %v", err)
	}
	t.Cleanup(func() { engine.SetFeedbackTargetOverride(nil) })

	srv, dir := newFeedbackTestServer(t)
	hookScript := `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", c => buf += c);
process.stdin.on("end", () => {
  const req = JSON.parse(buf || "{}");
  const cookies = (req.payload && req.payload.credentials && req.payload.credentials.cookies) || [];
  const sid = (cookies.find(c => c.name === "sso_sid") || {}).value || "";
  if (req.action === "feedback_status") {
    if (sid === "valid-cookie") { console.log(JSON.stringify({ ok: true, result: { installed: false, loggedIn: true, authMethod: "browser" } })); return; }
    if (sid === "expired-cookie") { console.log(JSON.stringify({ ok: true, result: { installed: false, loggedIn: false, authExpired: true, authMessage: "登录状态已过期，请重新登录" } })); return; }
    console.log(JSON.stringify({ ok: true, result: { installed: false, loggedIn: false } }));
    return;
  }
  if (req.action === "feedback_submit") {
    if (sid !== "valid-cookie") { console.log(JSON.stringify({ ok: true, result: { authRequired: true, authMessage: "登录已失效，请重新登录" } })); return; }
    console.log(JSON.stringify({ ok: true, result: { number: 88, url: "https://git.example.com/org/clowder-ai/issues/88" } }));
    return;
  }
  if (req.action === "feedback_sync") {
    if (sid === "expired-cookie") { console.log(JSON.stringify({ ok: true, result: { states: {}, authExpired: true, authMessage: "登录状态已过期，请重新登录" } })); return; }
    console.log(JSON.stringify({ ok: true, result: { states: { "88": "opened" } } }));
    return;
  }
  console.log(JSON.stringify({ ok: false, error: "unknown" }));
});
`
	pm := mountFeedbackPlugin(t, srv, dir, plugins.Manifest{
		SchemaVersion: plugins.ExtensionSchemaVer, ID: "forge-auth-fb", Name: "GitForge Browser Auth", Version: "1.0.0", Kind: "extension",
		Hook: &plugins.HookSpec{Command: []string{"node", "hook.mjs"}, Actions: []string{"feedback_status", "feedback_submit", "feedback_sync"}},
		Host: &plugins.HostSpec{
			Feedback: &plugins.HostFeedbackSpec{
				Provider: "GitForge", Repo: "org/clowder-ai",
				RepoURL: "https://git.example.com/org/clowder-ai", IssuesURL: "https://git.example.com/org/clowder-ai/issues",
				NewIssueURL: "https://git.example.com/org/clowder-ai/issues/new", CLIName: "forge-cli",
				Auth: &plugins.HostAppUpdateAuthSpec{
					LoginURL: "https://git.example.com/org/clowder-ai/issues", CookieURL: "https://git.example.com/",
					ReadyCookieName: "sso_sid", Label: "登录 GitForge",
				},
			},
			PluginSources: []plugins.HostPluginSourceSpec{{
				ID: "forge-src", Name: "GitForge 源", RepoURL: "https://git.example.com/org/plugins",
				Auth: &plugins.HostAppUpdateAuthSpec{LoginURL: "https://git.example.com/org/plugins", CookieURL: "https://git.example.com/", ReadyCookieName: "sso_sid"},
			}},
		},
	}, map[string]string{"hook.mjs": hookScript})
	h := srv.Handler()

	// 1. No cookie -> directReady=false, canBrowserAuth=true, submit returns 401 authRequired.
	code, st := doFeedbackRequest(t, h, http.MethodGet, "/api/v1/feedback/status", nil)
	if code != http.StatusOK || st["directReady"] != false || st["canBrowserAuth"] != true || st["authLabel"] != "登录 GitForge" {
		t.Fatalf("unexpected initial status: code=%d body=%v", code, st)
	}
	code, sub := doFeedbackRequest(t, h, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type": "bug", "title": "未登录提交", "description": "应返回 401 authRequired",
	})
	if code != http.StatusUnauthorized || sub["authRequired"] != true || sub["canBrowserAuth"] != true || sub["pluginId"] != "forge-auth-fb" {
		t.Fatalf("expected 401 authRequired, got code=%d body=%v", code, sub)
	}

	// 2. Saving cookie via same-host plugin source makes feedback ready immediately.
	srcs := pm.ActivePluginSources()
	if len(srcs) != 1 {
		t.Fatalf("expected 1 plugin source, got %d", len(srcs))
	}
	if err := srcs[0].SaveAuthSession(&plugins.AppUpdateAuthSession{Cookies: []plugins.AppUpdateCookie{{Name: "sso_sid", Value: "valid-cookie"}}}); err != nil {
		t.Fatalf("SaveAuthSession: %v", err)
	}
	code, st = doFeedbackRequest(t, h, http.MethodGet, "/api/v1/feedback/status", nil)
	if code != http.StatusOK || st["directReady"] != true || st["authMethod"] != "browser" || st["cliInstalled"] != false || st["cliLoggedIn"] != false {
		t.Fatalf("expected browser directReady without CLI, got code=%d body=%v", code, st)
	}
	code, sub = doFeedbackRequest(t, h, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type": "bug", "title": "免 CLI 提交", "description": "复用内置浏览器登录态直接创建 Issue",
	})
	if code != http.StatusOK || feedbackRecordFromResponse(t, sub)["url"] != "https://git.example.com/org/clowder-ai/issues/88" {
		t.Fatalf("submit failed: code=%d body=%v", code, sub)
	}

	// 3. Expired cookie reports authExpired=true and clears stale session on disk.
	prov, ok := pm.ActiveFeedbackProvider()
	if !ok {
		t.Fatal("expected active feedback provider")
	}
	if err := prov.SaveAuthSession(&plugins.AppUpdateAuthSession{Cookies: []plugins.AppUpdateCookie{{Name: "sso_sid", Value: "expired-cookie"}}}); err != nil {
		t.Fatalf("SaveAuthSession expired: %v", err)
	}
	code, st = doFeedbackRequest(t, h, http.MethodGet, "/api/v1/feedback/status", nil)
	if code != http.StatusOK || st["directReady"] != false || st["authExpired"] != true {
		t.Fatalf("expected authExpired=true, got code=%d body=%v", code, st)
	}
	if left, _ := prov.LoadAuthSession(); left != nil {
		t.Fatalf("expected expired session cleared on disk, got %+v", left)
	}

	// 4. Expired cookie during record sync also reports authExpired=true and clears stale session.
	if err := prov.SaveAuthSession(&plugins.AppUpdateAuthSession{Cookies: []plugins.AppUpdateCookie{{Name: "sso_sid", Value: "expired-cookie"}}}); err != nil {
		t.Fatalf("SaveAuthSession expired for sync: %v", err)
	}
	code, syncBody := doFeedbackRequest(t, h, http.MethodPost, "/api/v1/feedback/records/sync", map[string]any{"force": true})
	if code != http.StatusOK || syncBody["authExpired"] != true {
		t.Fatalf("expected sync authExpired=true, got code=%d body=%v", code, syncBody)
	}
	if left, _ := prov.LoadAuthSession(); left != nil {
		t.Fatalf("expected expired session cleared after sync, got %+v", left)
	}
}

func TestFeedbackRecordsSyncGitHubAndPruneAndRemove(t *testing.T) {
	t.Parallel()
	srv, dir := newFeedbackTestServer(t)
	h := srv.Handler()

	var (
		hitMu     sync.Mutex
		hitCounts = map[string]int{}
	)
	ghAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hitMu.Lock()
		hitCounts[r.URL.Path]++
		hitMu.Unlock()
		switch r.URL.Path {
		case "/repos/zts212653/clowder-ai/issues/10":
			_ = json.NewEncoder(w).Encode(map[string]any{"number": 10, "state": "closed"})
		case "/repos/zts212653/clowder-ai/issues/11":
			_ = json.NewEncoder(w).Encode(map[string]any{"number": 11, "state": "open"})
		default:
			http.NotFound(w, r)
		}
	}))
	defer ghAPI.Close()
	srv.diagnostics.feedback.mu.Lock()
	srv.diagnostics.feedback.githubAPIBase = ghAPI.URL
	srv.diagnostics.feedback.mu.Unlock()

	now := time.Now().UTC()
	oldClosed := now.Add(-35 * 24 * time.Hour).Format(time.RFC3339)
	recent := now.Add(-10 * time.Minute).Format(time.RFC3339)
	seed := feedbackHistoryFile{
		Records: []feedbackRecord{
			{Number: 11, URL: "https://github.com/zts212653/clowder-ai/issues/11", Title: "open issue", Type: "bug", CreatedAt: recent},
			{Number: 10, URL: "https://github.com/zts212653/clowder-ai/issues/10", Title: "will close", Type: "feature", CreatedAt: recent},
			{Number: 9, URL: "https://github.com/zts212653/clowder-ai/issues/9", Title: "already closed", Type: "ux", CreatedAt: recent, State: "closed", StateUpdatedAt: recent},
			{Number: 8, URL: "https://github.com/zts212653/clowder-ai/issues/8", Title: "expired closed", Type: "bug", CreatedAt: oldClosed, State: "closed", StateUpdatedAt: oldClosed},
		},
	}
	raw, _ := json.Marshal(seed)
	if err := os.WriteFile(filepath.Join(dir, "feedback.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}

	// First sync: queries #10 and #11, skips already-closed #9, auto-prunes >30d closed #8.
	code, resp := doFeedbackRequest(t, h, http.MethodPost, "/api/v1/feedback/records/sync", map[string]any{})
	if code != http.StatusOK || resp["synced"] != float64(2) {
		t.Fatalf("sync code=%d body=%v", code, resp)
	}
	recs, _ := resp["records"].([]any)
	if len(recs) != 3 {
		t.Fatalf("expected 3 records after pruning expired closed #8, got %d: %v", len(recs), recs)
	}
	if hitCounts["/repos/zts212653/clowder-ai/issues/9"] != 0 {
		t.Fatalf("already-closed #9 must not be queried")
	}
	states := map[int]string{}
	for _, it := range recs {
		m := it.(map[string]any)
		states[int(m["number"].(float64))] = fmt.Sprint(m["state"])
	}
	if states[10] != "closed" || states[11] != "open" || states[9] != "closed" {
		t.Fatalf("unexpected synced states: %v", states)
	}

	// Immediate second auto-sync skips both newly-closed #10 and fresh open #11 (within TTL).
	code, resp2 := doFeedbackRequest(t, h, http.MethodPost, "/api/v1/feedback/records/sync", map[string]any{"force": false})
	if code != http.StatusOK || resp2["synced"] != float64(0) {
		t.Fatalf("expected 0 synced on immediate re-sync, got code=%d body=%v", code, resp2)
	}
	if hitCounts["/repos/zts212653/clowder-ai/issues/10"] != 1 || hitCounts["/repos/zts212653/clowder-ai/issues/11"] != 1 {
		t.Fatalf("expected no extra HTTP calls on cached re-sync, hits=%v", hitCounts)
	}

	// Force sync only re-checks open #11, still skips closed #10 and #9.
	code, resp3 := doFeedbackRequest(t, h, http.MethodPost, "/api/v1/feedback/records/sync", map[string]any{"force": true})
	if code != http.StatusOK || resp3["synced"] != float64(1) {
		t.Fatalf("expected force sync to check only open #11, got code=%d body=%v", code, resp3)
	}
	if hitCounts["/repos/zts212653/clowder-ai/issues/10"] != 1 || hitCounts["/repos/zts212653/clowder-ai/issues/11"] != 2 {
		t.Fatalf("unexpected hit counts after force sync: %v", hitCounts)
	}

	// Non-human request cannot remove records.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/feedback/records/remove", map[string]any{"closedOnly": true}, withLocal, func(r *http.Request) {
		r.Header.Set("X-Clowder-Agent-Id", "codex")
	}); rec.Code != http.StatusForbidden {
		t.Fatalf("expected agent remove rejected with 403, got %d", rec.Code)
	}

	// Clear closed records leaves only open #11.
	code, remClosed := doFeedbackRequest(t, h, http.MethodPost, "/api/v1/feedback/records/remove", map[string]any{"closedOnly": true})
	if code != http.StatusOK || remClosed["removed"] != float64(2) || len(remClosed["records"].([]any)) != 1 {
		t.Fatalf("clear closed failed: code=%d body=%v", code, remClosed)
	}

	// Single record remove clears #11.
	code, remOne := doFeedbackRequest(t, h, http.MethodPost, "/api/v1/feedback/records/remove", map[string]any{
		"url": "https://github.com/zts212653/clowder-ai/issues/11",
	})
	if code != http.StatusOK || remOne["removed"] != float64(1) || len(remOne["records"].([]any)) != 0 {
		t.Fatalf("single remove failed: code=%d body=%v", code, remOne)
	}
}

func TestFeedbackRecordsSyncPluginHook(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("node"); err != nil {
		t.Fatalf("node is required for plugin hook test: %v", err)
	}
	t.Cleanup(func() { engine.SetFeedbackTargetOverride(nil) })

	srv, dir := newFeedbackTestServer(t)
	hookScript := `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", c => buf += c);
process.stdin.on("end", () => {
  const req = JSON.parse(buf || "{}");
  if (req.action === "feedback_sync") {
    const nums = (req.payload && req.payload.numbers) || [];
    const states = {};
    for (const n of nums) states[String(n)] = n === 1 ? "closed" : "opened";
    console.log(JSON.stringify({ ok: true, result: { states } }));
    return;
  }
  console.log(JSON.stringify({ ok: true, result: { installed: true, loggedIn: true } }));
});
`
	mountFeedbackPlugin(t, srv, dir, plugins.Manifest{
		SchemaVersion: plugins.ExtensionSchemaVer, ID: "forge-sync-fb", Name: "GitForge Sync", Version: "1.0.0", Kind: "extension",
		Hook: &plugins.HookSpec{Command: []string{"node", "hook.mjs"}, Actions: []string{"feedback_status", "feedback_sync"}},
		Host: &plugins.HostSpec{
			Feedback: &plugins.HostFeedbackSpec{
				Provider: "GitForge", Repo: "org/clowder-ai",
				RepoURL: "https://git.example.com/org/clowder-ai", IssuesURL: "https://git.example.com/org/clowder-ai/issues",
			},
		},
	}, map[string]string{"hook.mjs": hookScript})

	now := time.Now().UTC().Format(time.RFC3339)
	seed := feedbackHistoryFile{
		Records: []feedbackRecord{
			{Number: 1, URL: "https://git.example.com/org/clowder-ai/issues/1", Title: "closed in forge", Type: "bug", CreatedAt: now},
			{Number: 2, URL: "https://git.example.com/org/clowder-ai/issues/2", Title: "open in forge", Type: "ux", CreatedAt: now},
		},
	}
	raw, _ := json.Marshal(seed)
	if err := os.WriteFile(filepath.Join(dir, "feedback.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}

	code, resp := doFeedbackRequest(t, srv.Handler(), http.MethodPost, "/api/v1/feedback/records/sync", map[string]any{})
	if code != http.StatusOK || resp["synced"] != float64(2) {
		t.Fatalf("plugin sync failed: code=%d body=%v", code, resp)
	}
	recs := resp["records"].([]any)
	states := map[int]string{}
	for _, it := range recs {
		m := it.(map[string]any)
		states[int(m["number"].(float64))] = fmt.Sprint(m["state"])
	}
	if states[1] != "closed" || states[2] != "open" {
		t.Fatalf("unexpected plugin synced states: %v", states)
	}
}
