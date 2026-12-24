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
	"testing"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestMain(m *testing.M) {
	if os.Getenv("CLOWDER_FAKE_GH") == "1" {
		os.Exit(runFakeGH())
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
	title := get("--title")
	repo := get("-R")
	bodyFile := get("--body-file")
	if repo != "zts212653/clowder-ai" || title == "" || bodyFile == "" {
		return 4
	}
	data, err := os.ReadFile(bodyFile)
	if err != nil || len(data) == 0 || !utf8.Valid(data) || bytes.HasPrefix(data, []byte{0xEF, 0xBB, 0xBF}) {
		return 5
	}
	call, _ := json.Marshal(map[string]any{
		"args": args,
		"body": string(data),
		"file": bodyFile,
	})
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

type fakeGHFixture struct {
	root string
}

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
	return map[string]any{
		"args": args,
		"body": string(bodyBytes),
		"file": string(fileBytes),
	}, true
}

func isolateFeedbackHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("APPDATA", filepath.Join(home, "AppData", "Roaming"))
	t.Setenv("LOCALAPPDATA", filepath.Join(home, "AppData", "Local"))
	t.Setenv("npm_config_cache", "")
	t.Setenv("NPM_CONFIG_PREFIX", "")
	t.Setenv("PNPM_HOME", "")
	t.Setenv("GROK_HOME", "")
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
		// Lightweight POSIX fake gh avoids launching the ~65MB -race server.test binary repeatedly.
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
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	srv.SetVersion("v2.0.0")
	srv.SetFeedbackDataPath(dbPath)
	t.Cleanup(func() { _ = srv.Close() })
	return srv, dir
}

func doFeedbackRequest(t *testing.T, ts *httptest.Server, method, path string, body any) (int, map[string]any) {
	t.Helper()
	var reader *bytes.Reader
	if body == nil {
		reader = bytes.NewReader(nil)
	} else {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal request: %v", err)
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, ts.URL+path, reader)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return resp.StatusCode, out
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

func TestFeedbackStatusAndSubmitWithFakeGH(t *testing.T) {
	fixture := installFakeGH(t, "ok")
	srv, dir := newFeedbackTestServer(t)
	logPath := filepath.Join(dir, "server.log")
	logData := strings.Join([]string{
		`2026-12-18 11:30:58.335 INF [app] Clowder AI dev listening on http://127.0.0.1:49327 (db: E:\work\clowder.db)`,
		`2026-12-18 11:31:00.000 WRN [http] request.slow method=GET path=/api token=ghp_LOGFAKESECRET12345678901234567890`,
		`2026-12-18 11:31:01.000 ERR [engine] failed reading C:\Users\张三\我的 项目\config.json Authorization: Bearer LOGSECRET123456789`,
	}, "\n") + "\n"
	if err := os.WriteFile(logPath, []byte(logData), 0o644); err != nil {
		t.Fatalf("write log fixture: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	code, status := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/status", nil)
	if code != http.StatusOK {
		t.Fatalf("status code = %d body=%v", code, status)
	}
	if status["version"] != "v2.0.0" || status["os"] != goruntime.GOOS {
		t.Fatalf("unexpected env status: %v", status)
	}
	if status["ghInstalled"] != true || status["ghLoggedIn"] != true {
		t.Fatalf("expected gh installed+logged in, got %v", status)
	}
	if _, hasLog := status["logSummary"]; hasLog {
		t.Fatalf("status must not read or include server log summary by default: %v", status)
	}
	code, logResp := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/log-summary", nil)
	if code != http.StatusOK {
		t.Fatalf("log summary code = %d body=%v", code, logResp)
	}
	logSummary, _ := logResp["logSummary"].(string)
	if logSummary == "" {
		t.Fatalf("expected sanitized log summary")
	}
	for _, bad := range []string{
		"LOGFAKESECRET", "LOGSECRET", "ghp_", "Bearer LOG",
		`C:\Users\张三`, "我的 项目", "E:\\work\\clowder.db",
	} {
		if strings.Contains(logSummary, bad) {
			t.Fatalf("log summary leaked %q: %s", bad, logSummary)
		}
	}
	if strings.Contains(logSummary, "INF [app]") {
		t.Fatalf("log summary should only contain errors/warnings: %s", logSummary)
	}
	if !strings.Contains(logSummary, "WRN [http]") || !strings.Contains(logSummary, "ERR [engine]") {
		t.Fatalf("expected WRN/ERR lines in summary: %s", logSummary)
	}
	if recs, ok := status["records"].([]any); !ok || len(recs) != 0 {
		t.Fatalf("expected empty records array, got %#v", status["records"])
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
	code, submit := doFeedbackRequest(t, ts, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type":               "bug",
		"title":              title,
		"description":        description,
		"analysisTopicId":    "topic-123",
		"analysisTopicTitle": "反馈分析：崩溃 sk-proj-TITLESECRET1234567890",
	})
	if code != http.StatusOK {
		t.Fatalf("submit code = %d body=%v", code, submit)
	}
	if submit["historySaved"] != true {
		t.Fatalf("expected historySaved=true: %v", submit)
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
		t.Fatalf("expected fake gh call.json")
	}
	args, _ := call["args"].([]any)
	joinedArgs := fmt.Sprint(args)
	if !strings.Contains(joinedArgs, "issue") || !strings.Contains(joinedArgs, "create") ||
		!strings.Contains(joinedArgs, "zts212653/clowder-ai") {
		t.Fatalf("unexpected gh args: %v", args)
	}
	bodyText, _ := call["body"].(string)
	if !utf8.ValidString(bodyText) || strings.HasPrefix(bodyText, "\ufeff") {
		t.Fatalf("body must be UTF-8 without BOM")
	}
	for _, bad := range []string{
		"title-secret-123456789", "TITLESECRET", "LOGFAKESECRET",
		"github_pat_11ABCDEFG", "sk-proj-SECRET", "plain-token-value", "supersecret",
		"fake-value-12345", "my private value", "colon-secret-value", "assign secret value",
		`C:\Users\张三`, "我的 项目", "/Users/alice/private", "E:\\work\\clowder.db",
	} {
		if strings.Contains(bodyText, bad) {
			t.Fatalf("issue body leaked %q:\n%s", bad, bodyText)
		}
	}
	for _, want := range []string{"[REDACTED]", "[本地路径]", "### 标题", "### 问题类型", "Bug", "### 问题描述", "### 环境", "v2.0.0", feedbackOSLabel(goruntime.GOOS)} {
		if !strings.Contains(bodyText, want) {
			t.Fatalf("issue body missing %q:\n%s", want, bodyText)
		}
	}
	if !strings.Contains(bodyText, "后报错") {
		t.Fatalf("trailing prose after spaced path should stay intact:\n%s", bodyText)
	}
	if !strings.Contains(bodyText, "then normal prose 仍保留") {
		t.Fatalf("normal prose after path should stay intact:\n%s", bodyText)
	}
	if !strings.Contains(bodyText, "后点击崩溃仍保留") {
		t.Fatalf("Chinese prose after path should stay intact:\n%s", bodyText)
	}
	if !strings.Contains(bodyText, "下一行描述保持完整") {
		t.Fatalf("next line after path must not be swallowed:\n%s", bodyText)
	}
	if strings.Contains(bodyText, "request.slow") || strings.Contains(bodyText, "failed reading") {
		t.Fatalf("server log lines must not be included in default GitHub submission:\n%s", bodyText)
	}
	tmpFile, _ := call["file"].(string)
	if tmpFile == "" {
		t.Fatalf("missing temp body file path")
	}
	if _, err := os.Stat(tmpFile); !os.IsNotExist(err) {
		t.Fatalf("expected temp body file cleaned up, stat err=%v", err)
	}

	historyRaw, err := os.ReadFile(filepath.Join(dir, "feedback.json"))
	if err != nil {
		t.Fatalf("read feedback history: %v", err)
	}
	if strings.Contains(string(historyRaw), "TITLESECRET") || strings.Contains(string(historyRaw), "sk-proj-SECRET") {
		t.Fatalf("history file leaked unredacted data: %s", historyRaw)
	}
	var history feedbackHistoryFile
	if err := json.Unmarshal(historyRaw, &history); err != nil {
		t.Fatalf("decode feedback history: %v", err)
	}
	if len(history.Records) != 1 || history.Records[0].Number != 987654 ||
		history.Records[0].AnalysisTopicID != "topic-123" {
		t.Fatalf("unexpected history records: %+v", history.Records)
	}

	// Explicitly unchecked environment must be omitted from every report path.
	code, submit2 := doFeedbackRequest(t, ts, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type":           "feature",
		"title":          "希望支持快捷键",
		"description":    "希望可以自定义打开反馈的快捷键。",
		"includeVersion": false,
		"includeOS":      false,
	})
	if code != http.StatusOK {
		t.Fatalf("second submit code = %d body=%v", code, submit2)
	}
	call2, ok := fixture.call(t)
	if !ok {
		t.Fatalf("expected second fake gh call")
	}
	body2, _ := call2["body"].(string)
	if strings.Contains(body2, "v2.0.0") || strings.Contains(body2, "Windows") ||
		strings.Contains(body2, "### 环境") {
		t.Fatalf("unchecked environment leaked into body:\n%s", body2)
	}
	if !strings.Contains(body2, "功能建议") {
		t.Fatalf("expected feature type label in body:\n%s", body2)
	}

	code, status2 := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/status", nil)
	if code != http.StatusOK {
		t.Fatalf("second status code = %d", code)
	}
	recs, _ := status2["records"].([]any)
	if len(recs) != 2 {
		t.Fatalf("expected 2 records in status, got %d", len(recs))
	}
}

func TestFeedbackHandlersRejectNonLoopbackRequests(t *testing.T) {
	srv, _ := newFeedbackTestServer(t)
	handler := srv.Handler()
	t.Setenv("PATH", t.TempDir())
	for _, ep := range [][2]string{
		{http.MethodGet, "/api/v1/feedback/status"},
		{http.MethodGet, "/api/v1/feedback/log-summary"},
		{http.MethodPost, "/api/v1/feedback/submit"},
	} {
		for _, src := range []struct{ remote, header string }{
			{remote: "192.168.1.50:51234"},
			{remote: "127.0.0.1:54321", header: "X-Forwarded-For"},
			{remote: "127.0.0.1:54321", header: "Forwarded"},
			{remote: "127.0.0.1:54321", header: "X-Real-IP"},
		} {
			req := httptest.NewRequest(ep[0], ep[1], strings.NewReader("{"))
			req.Host = "127.0.0.1"
			req.RemoteAddr = src.remote
			if src.header != "" {
				req.Header.Set(src.header, "203.0.113.5")
			}
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("%s %s %s status = %d body=%s", ep[0], ep[1], src.remote, rec.Code, rec.Body.String())
			}
		}
	}
}

func TestFeedbackSubmitFailureDoesNotRecordOrLeakGHOutput(t *testing.T) {
	fixture := installFakeGH(t, "fail")
	srv, dir := newFeedbackTestServer(t)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	code, resp := doFeedbackRequest(t, ts, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type":        "bug",
		"title":       "提交失败测试",
		"description": "确认失败时不会落记录，也不泄漏 gh 原始输出。",
	})
	if code == http.StatusOK {
		t.Fatalf("expected failed submit status, got 200 body=%v", resp)
	}
	respText := fmt.Sprint(resp)
	if strings.Contains(respText, "FAKESECRET") || strings.Contains(respText, "ghp_FAKE") {
		t.Fatalf("response leaked gh stderr: %v", resp)
	}
	if _, ok := fixture.call(t); !ok {
		t.Fatalf("expected fake gh issue create invocation")
	}
	call, _ := fixture.call(t)
	tmpFile, _ := call["file"].(string)
	if _, err := os.Stat(tmpFile); !os.IsNotExist(err) {
		t.Fatalf("expected temp file cleaned after failed submit, err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "feedback.json")); !os.IsNotExist(err) {
		t.Fatalf("failed submit must not persist a feedback record, err=%v", err)
	}
	code, status := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/status", nil)
	if code != http.StatusOK {
		t.Fatalf("status code = %d", code)
	}
	if recs, _ := status["records"].([]any); len(recs) != 0 {
		t.Fatalf("expected no records after failure, got %v", status["records"])
	}

	fixture.setMode(t, "invalid")
	_ = os.Remove(filepath.Join(fixture.root, "call.json"))
	code, resp = doFeedbackRequest(t, ts, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type":        "bug",
		"title":       "错误链接测试",
		"description": "gh 返回错误仓库链接时不应记录也不应返回该链接。",
	})
	if code == http.StatusOK {
		t.Fatalf("expected invalid URL submit failure, got 200 body=%v", resp)
	}
	if strings.Contains(fmt.Sprint(resp), "wrong/repo") || strings.Contains(fmt.Sprint(resp), "issues/123") {
		t.Fatalf("invalid gh output leaked to response: %v", resp)
	}
	if _, err := os.Stat(filepath.Join(dir, "feedback.json")); !os.IsNotExist(err) {
		t.Fatalf("invalid URL submit must not persist a record, err=%v", err)
	}
}

func TestFeedbackStatusGHDetectionAndValidation(t *testing.T) {
	t.Run("logged out", func(t *testing.T) {
		installFakeGH(t, "logout")
		srv, _ := newFeedbackTestServer(t)
		ts := httptest.NewServer(srv.Handler())
		defer ts.Close()
		code, status := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/status", nil)
		if code != http.StatusOK || status["ghInstalled"] != true || status["ghLoggedIn"] != false {
			t.Fatalf("unexpected logout status: code=%d body=%v", code, status)
		}
	})

	t.Run("gh missing", func(t *testing.T) {
		isolateFeedbackHome(t)
		emptyBin := t.TempDir()
		t.Setenv("PATH", emptyBin)
		t.Setenv("CLOWDER_FAKE_GH", "")
		srv, _ := newFeedbackTestServer(t)
		ts := httptest.NewServer(srv.Handler())
		defer ts.Close()
		code, status := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/status", nil)
		if code != http.StatusOK || status["ghInstalled"] != false || status["ghLoggedIn"] != false {
			t.Fatalf("unexpected missing-gh status: code=%d body=%v", code, status)
		}
	})

	t.Run("validation before gh/temp file", func(t *testing.T) {
		fixture := installFakeGH(t, "ok")
		srv, dir := newFeedbackTestServer(t)
		ts := httptest.NewServer(srv.Handler())
		defer ts.Close()
		cases := []map[string]any{
			{"type": "bug", "title": "   ", "description": "有效描述"},
			{"type": "bug", "title": "有效标题", "description": "  "},
			{"type": "unknown", "title": "有效标题", "description": "有效描述"},
		}
		for _, body := range cases {
			code, resp := doFeedbackRequest(t, ts, http.MethodPost, "/api/v1/feedback/submit", body)
			if code != http.StatusBadRequest {
				t.Fatalf("expected 400 for %v, got %d body=%v", body, code, resp)
			}
		}
		if _, ok := fixture.call(t); ok {
			t.Fatalf("gh must not be invoked for invalid feedback")
		}
		if _, err := os.Stat(filepath.Join(dir, "feedback.json")); !os.IsNotExist(err) {
			t.Fatalf("invalid feedback must not persist a record")
		}
	})
}

func TestFeedbackLogSummaryIsLimitedAndRedacted(t *testing.T) {
	installFakeGH(t, "ok")
	srv, dir := newFeedbackTestServer(t)
	var lines []string
	lines = append(lines, `2026-12-18 11:30:58.335 INF [app] Clowder AI dev listening on http://127.0.0.1:49327 (db: E:\work\clowder.db)`)
	for i := 0; i < 8; i++ {
		lines = append(lines, fmt.Sprintf(`2026-12-18 11:31:0%d.000 WRN [http] retry %d token=ghp_LIMITSECRET12345678901234567890 path=/Users/alice/private/%d.log`, i, i, i))
	}
	lines = append(lines, `2026-12-18 11:31:09.000 ERR [engine] final failure {"apiKey":"sk-LIMITSECRET1234567890"}`)
	if err := os.WriteFile(filepath.Join(dir, "server.log"), []byte(strings.Join(lines, "\n")+"\n"), 0o644); err != nil {
		t.Fatalf("write log: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	code, status := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/status", nil)
	if code != http.StatusOK {
		t.Fatalf("status code = %d", code)
	}
	if _, hasLog := status["logSummary"]; hasLog {
		t.Fatalf("status must not include log summary: %v", status)
	}
	code, logResp := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/log-summary", nil)
	if code != http.StatusOK {
		t.Fatalf("log summary code = %d", code)
	}
	summary, _ := logResp["logSummary"].(string)
	summaryLines := strings.Split(strings.TrimSpace(summary), "\n")
	if len(summaryLines) == 0 || len(summaryLines) > feedbackLogLineLimit {
		t.Fatalf("expected limited log summary lines, got %d: %q", len(summaryLines), summary)
	}
	if strings.Contains(summary, "INF [app]") {
		t.Fatalf("info line must not be included in summary: %s", summary)
	}
	for _, bad := range []string{"LIMITSECRET", "ghp_", "sk-LIMIT", "/Users/alice/private"} {
		if strings.Contains(summary, bad) {
			t.Fatalf("summary leaked %q: %s", bad, summary)
		}
	}
	if !strings.Contains(summary, "final failure") {
		t.Fatalf("expected latest error line in summary: %s", summary)
	}
}

func TestFeedbackHistoryIsCappedAtLimit(t *testing.T) {
	installFakeGH(t, "ok")
	srv, dir := newFeedbackTestServer(t)
	records := make([]feedbackRecord, 0, feedbackRecordsLimit+10)
	for i := 0; i < feedbackRecordsLimit+10; i++ {
		records = append(records, feedbackRecord{
			Number:    100 + i,
			URL:       fmt.Sprintf("https://github.com/zts212653/clowder-ai/issues/%d", 100+i),
			Title:     fmt.Sprintf("record %d", i),
			Type:      "bug",
			CreatedAt: "2026-12-18T00:00:00Z",
		})
	}
	raw, _ := json.Marshal(feedbackHistoryFile{Records: records})
	if err := os.WriteFile(filepath.Join(dir, "feedback.json"), raw, 0o600); err != nil {
		t.Fatalf("seed history: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	code, status := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/status", nil)
	if code != http.StatusOK {
		t.Fatalf("status code = %d", code)
	}
	if got, _ := status["records"].([]any); len(got) != feedbackRecordsLimit {
		t.Fatalf("expected status records capped at %d, got %d", feedbackRecordsLimit, len(got))
	}
	code, _ = doFeedbackRequest(t, ts, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type":        "bug",
		"title":       "capped record",
		"description": "ensure persisted history stays capped",
	})
	if code != http.StatusOK {
		t.Fatalf("submit code = %d", code)
	}
	historyRaw, err := os.ReadFile(filepath.Join(dir, "feedback.json"))
	if err != nil {
		t.Fatalf("read history: %v", err)
	}
	var history feedbackHistoryFile
	if err := json.Unmarshal(historyRaw, &history); err != nil {
		t.Fatalf("decode history: %v", err)
	}
	if len(history.Records) != feedbackRecordsLimit || history.Records[0].Number != 987654 {
		t.Fatalf("expected capped history with newest first, got len=%d first=%+v", len(history.Records), history.Records[0])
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
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	code, resp := doFeedbackRequest(t, ts, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type":        "bug",
		"title":       "历史写入失败",
		"description": "Issue 创建成功后本地历史写入失败，仍应返回真实链接。",
	})
	if code != http.StatusOK {
		t.Fatalf("submit code = %d body=%v", code, resp)
	}
	if resp["historySaved"] != false {
		t.Fatalf("expected historySaved=false: %v", resp)
	}
	record := feedbackRecordFromResponse(t, resp)
	if record["url"] != "https://github.com/zts212653/clowder-ai/issues/987654" {
		t.Fatalf("expected real issue link despite history failure: %v", record)
	}
	text := fmt.Sprint(resp)
	if strings.Contains(text, blocker) || strings.Contains(text, "not a directory") {
		t.Fatalf("response leaked local history error: %v", resp)
	}
}

func TestHelperFeedbackHook(t *testing.T) {
	t.Parallel()
	if os.Getenv("CLOWDER_FEEDBACK_HOOK_HELPER") != "1" {
		return
	}
	var req plugins.HookRequest
	if err := json.NewDecoder(os.Stdin).Decode(&req); err != nil {
		t.Fatal(err)
	}
	switch req.Action {
	case "feedback_status":
		fmt.Println(`{"ok":true,"result":{"installed":true,"loggedIn":true}}`)
	case "feedback_submit":
		fmt.Println(`{"ok":true,"result":{"number":77,"url":"https://git.example.com/org/clowder-ai/issues/77"}}`)
	default:
		fmt.Println(`{"ok":false,"error":"unknown"}`)
	}
	os.Exit(0)
}

func TestFeedbackHostPluginOverridesStatusSubmitAndPrompt(t *testing.T) {
	t.Cleanup(func() { engine.SetFeedbackTargetOverride(nil) })

	srv, dir := newFeedbackTestServer(t)
	pluginsDir := filepath.Join(dir, "plugins")
	pdir := filepath.Join(pluginsDir, "forge-fb")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	var hookCmd []string
	if goruntime.GOOS == "windows" {
		exe, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		t.Setenv("CLOWDER_FEEDBACK_HOOK_HELPER", "1")
		hookCmd = []string{exe, "-test.run=^TestHelperFeedbackHook$"}
	} else {
		hookPath := filepath.Join(pdir, "hook.sh")
		hookScript := `#!/bin/sh
req=$(cat)
case "$req" in
  *'"feedback_status"'*) echo '{"ok":true,"result":{"installed":true,"loggedIn":true}}' ;;
  *'"feedback_submit"'*) echo '{"ok":true,"result":{"number":77,"url":"https://git.example.com/org/clowder-ai/issues/77"}}' ;;
  *) echo '{"ok":false,"error":"unknown"}' ;;
esac
`
		if err := os.WriteFile(hookPath, []byte(hookScript), 0o755); err != nil {
			t.Fatal(err)
		}
		hookCmd = []string{hookPath}
	}
	mf := plugins.Manifest{
		SchemaVersion: plugins.ExtensionSchemaVer,
		ID:            "forge-fb",
		Name:          "GitForge Feedback",
		Version:       "1.0.0",
		Kind:          "extension",
		Hook: &plugins.HookSpec{
			Command: hookCmd,
			Actions: []string{"feedback_status", "feedback_submit"},
		},
		Host: &plugins.HostSpec{
			Feedback: &plugins.HostFeedbackSpec{
				Provider:          "GitForge",
				Repo:              "org/clowder-ai",
				RepoURL:           "https://git.example.com/org/clowder-ai",
				IssuesURL:         "https://git.example.com/org/clowder-ai/issues",
				NewIssueURL:       "https://git.example.com/org/clowder-ai/issues/new",
				CLIName:           "forge-cli",
				CLILoginCmd:       "forge-cli auth login",
				PromptCommandHint: "forge-cli issue create -p org/clowder-ai",
			},
		},
	}
	raw, _ := json.MarshalIndent(mf, "", "  ")
	if err := os.WriteFile(filepath.Join(pdir, plugins.ManifestFileName), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	pm := plugins.NewManager(pluginsDir, nil)
	pm.SetBundledDirs()
	pm.Reload()
	srv.SetPluginsManager(pm)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	code, statusResp := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/status", nil)
	if code != http.StatusOK {
		t.Fatalf("status code = %d body=%v", code, statusResp)
	}
	if statusResp["provider"] != "GitForge" || statusResp["cliName"] != "forge-cli" || statusResp["cliLoggedIn"] != true {
		t.Fatalf("unexpected plugin feedback status: %v", statusResp)
	}

	code, subResp := doFeedbackRequest(t, ts, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type":        "feature",
		"title":       "内网反馈测试",
		"description": "验证通过插件提交到 GitForge",
	})
	if code != http.StatusOK {
		t.Fatalf("submit code = %d body=%v", code, subResp)
	}
	if subResp["historySaved"] != true {
		t.Fatalf("expected historySaved=true for plugin feedback record: %v", subResp)
	}
	rec := feedbackRecordFromResponse(t, subResp)
	if rec["url"] != "https://git.example.com/org/clowder-ai/issues/77" {
		t.Fatalf("unexpected submitted record: %v", rec)
	}

	// Verify persisted GitForge record is loaded back on status query.
	code, statusAfter := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/status", nil)
	if code != http.StatusOK {
		t.Fatalf("status after submit code = %d", code)
	}
	recs, _ := statusAfter["records"].([]any)
	if len(recs) != 1 {
		t.Fatalf("expected 1 persisted GitForge feedback record, got %v", statusAfter["records"])
	}

	// Verify system prompt automatically picked up GitForge target via SetPluginsManager.
	prompt := engine.BuildSystemPromptWithLineageAndLocale(store.Agent{ID: "a", Name: "斑斑", DisplayName: "斑斑"}, store.Topic{ID: "t"}, nil, true, nil, "", engine.TopicLineageContext{}, i18n.LocaleZhCN)
	if !strings.Contains(prompt, "GitForge") || !strings.Contains(prompt, "forge-cli issue create") {
		t.Fatalf("expected system prompt to use plugin feedback target:\n%s", prompt)
	}
}

func TestFeedbackHostPluginBrowserAuthFlow(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("node"); err != nil {
		t.Fatalf("node is required for plugin hook test: %v", err)
	}
	t.Cleanup(func() { engine.SetFeedbackTargetOverride(nil) })

	srv, dir := newFeedbackTestServer(t)
	pluginsDir := filepath.Join(dir, "plugins")
	pdir := filepath.Join(pluginsDir, "forge-auth-fb")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	hookScript := `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", c => buf += c);
process.stdin.on("end", () => {
  const req = JSON.parse(buf || "{}");
  const cookies = (req.payload && req.payload.credentials && req.payload.credentials.cookies) || [];
  const sid = (cookies.find(c => c.name === "sso_sid") || {}).value || "";
  if (req.action === "feedback_status") {
    if (sid === "valid-cookie") {
      console.log(JSON.stringify({ ok: true, result: { installed: false, loggedIn: true, authMethod: "browser" } }));
      return;
    }
    if (sid === "expired-cookie") {
      console.log(JSON.stringify({
        ok: true,
        result: { installed: false, loggedIn: false, authExpired: true, authMessage: "登录状态已过期，请重新登录" }
      }));
      return;
    }
    console.log(JSON.stringify({ ok: true, result: { installed: false, loggedIn: false } }));
    return;
  }
  if (req.action === "feedback_submit") {
    if (sid !== "valid-cookie") {
      console.log(JSON.stringify({
        ok: true,
        result: { authRequired: true, authMessage: "登录已失效，请重新登录" }
      }));
      return;
    }
    console.log(JSON.stringify({
      ok: true,
      result: { number: 88, url: "https://git.example.com/org/clowder-ai/issues/88" }
    }));
    return;
  }
  console.log(JSON.stringify({ ok: false, error: "unknown" }));
});
`
	if err := os.WriteFile(filepath.Join(pdir, "hook.mjs"), []byte(hookScript), 0o644); err != nil {
		t.Fatal(err)
	}
	mf := plugins.Manifest{
		SchemaVersion: plugins.ExtensionSchemaVer,
		ID:            "forge-auth-fb",
		Name:          "GitForge Browser Auth",
		Version:       "1.0.0",
		Kind:          "extension",
		Hook: &plugins.HookSpec{
			Command: []string{"node", "hook.mjs"},
			Actions: []string{"feedback_status", "feedback_submit"},
		},
		Host: &plugins.HostSpec{
			Feedback: &plugins.HostFeedbackSpec{
				Provider:    "GitForge",
				Repo:        "org/clowder-ai",
				RepoURL:     "https://git.example.com/org/clowder-ai",
				IssuesURL:   "https://git.example.com/org/clowder-ai/issues",
				NewIssueURL: "https://git.example.com/org/clowder-ai/issues/new",
				CLIName:     "forge-cli",
				Auth: &plugins.HostAppUpdateAuthSpec{
					LoginURL:        "https://git.example.com/org/clowder-ai/issues",
					CookieURL:       "https://git.example.com/",
					ReadyCookieName: "sso_sid",
					Label:           "登录 GitForge",
				},
			},
			PluginSources: []plugins.HostPluginSourceSpec{
				{
					ID:      "forge-src",
					Name:    "GitForge 源",
					RepoURL: "https://git.example.com/org/plugins",
					Auth: &plugins.HostAppUpdateAuthSpec{
						LoginURL:        "https://git.example.com/org/plugins",
						CookieURL:       "https://git.example.com/",
						ReadyCookieName: "sso_sid",
					},
				},
			},
		},
	}
	raw, _ := json.MarshalIndent(mf, "", "  ")
	if err := os.WriteFile(filepath.Join(pdir, plugins.ManifestFileName), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	pm := plugins.NewManager(pluginsDir, nil)
	pm.SetBundledDirs()
	pm.Reload()
	srv.SetPluginsManager(pm)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. No cookie yet -> directReady=false, canBrowserAuth=true, submit returns 401 authRequired.
	code, st := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/status", nil)
	if code != http.StatusOK || st["directReady"] != false || st["canBrowserAuth"] != true || st["authLabel"] != "登录 GitForge" {
		t.Fatalf("unexpected initial status: code=%d body=%v", code, st)
	}
	code, sub := doFeedbackRequest(t, ts, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type":        "bug",
		"title":       "未登录提交",
		"description": "应返回 401 authRequired",
	})
	if code != http.StatusUnauthorized || sub["authRequired"] != true || sub["canBrowserAuth"] != true || sub["pluginId"] != "forge-auth-fb" {
		t.Fatalf("expected 401 authRequired, got code=%d body=%v", code, sub)
	}

	// 2. Saving a cookie via the same-host plugin source immediately makes feedback ready too!
	srcs := pm.ActivePluginSources()
	if len(srcs) != 1 {
		t.Fatalf("expected 1 plugin source, got %d", len(srcs))
	}
	if err := srcs[0].SaveAuthSession(&plugins.AppUpdateAuthSession{
		Cookies: []plugins.AppUpdateCookie{{Name: "sso_sid", Value: "valid-cookie"}},
	}); err != nil {
		t.Fatalf("SaveAuthSession: %v", err)
	}
	code, st = doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/status", nil)
	if code != http.StatusOK || st["directReady"] != true || st["authMethod"] != "browser" || st["cliInstalled"] != false || st["cliLoggedIn"] != false {
		t.Fatalf("expected browser directReady without CLI, got code=%d body=%v", code, st)
	}
	code, sub = doFeedbackRequest(t, ts, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type":        "bug",
		"title":       "免 CLI 提交",
		"description": "复用内置浏览器登录态直接创建 Issue",
	})
	if code != http.StatusOK {
		t.Fatalf("submit failed: code=%d body=%v", code, sub)
	}
	rec := feedbackRecordFromResponse(t, sub)
	if rec["url"] != "https://git.example.com/org/clowder-ai/issues/88" {
		t.Fatalf("unexpected submitted record: %v", rec)
	}

	// 3. Expired cookie reports authExpired=true and clears stale session on disk.
	prov, ok := pm.ActiveFeedbackProvider()
	if !ok {
		t.Fatal("expected active feedback provider")
	}
	if err := prov.SaveAuthSession(&plugins.AppUpdateAuthSession{
		Cookies: []plugins.AppUpdateCookie{{Name: "sso_sid", Value: "expired-cookie"}},
	}); err != nil {
		t.Fatalf("SaveAuthSession expired: %v", err)
	}
	code, st = doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/status", nil)
	if code != http.StatusOK || st["directReady"] != false || st["authExpired"] != true {
		t.Fatalf("expected authExpired=true, got code=%d body=%v", code, st)
	}
	if left, _ := prov.LoadAuthSession(); left != nil {
		t.Fatalf("expected expired session cleared on disk, got %+v", left)
	}
}
