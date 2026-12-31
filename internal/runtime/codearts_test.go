package runtime

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestCodeArtsTurnStreamAndAutoApprove(t *testing.T) {
	t.Parallel()
	const authHeader = "Basic Y29kZWFydHM6c2VjcmV0"

	var (
		mu             sync.Mutex
		gotAuth        []string
		gotPrompt      map[string]any
		approvedPermID string
		sseConnected   = make(chan struct{})
		promptPosted   = make(chan struct{})
		permApproved   = make(chan struct{})
		permOnce       sync.Once
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		gotAuth = append(gotAuth, r.Header.Get("Authorization"))
		mu.Unlock()
		if r.Header.Get("Authorization") != authHeader {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/session":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"sess-42"}`))

		case r.Method == http.MethodGet && r.URL.Path == "/event":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			fl, _ := w.(http.Flusher)
			if fl != nil {
				fl.Flush()
			}
			close(sseConnected)
			<-promptPosted
			beforePerm := []string{
				`{"type":"message.updated","properties":{"sessionID":"sess-42","info":{"id":"u1","role":"user"}}}`,
				`{"type":"message.part.updated","properties":{"part":{"id":"pu1","messageID":"u1","sessionID":"sess-42","type":"text","text":"echo user"}}}`,
				`{"type":"message.part.updated","properties":{"part":{"id":"r1","messageID":"a1","sessionID":"sess-42","type":"reasoning","text":"think"}}}`,
				`{"type":"message.part.delta","properties":{"sessionID":"sess-42","messageID":"a1","partID":"r1","delta":" more"}}`,
				`{"type":"permission.asked","properties":{"sessionID":"sess-42","id":"perm-9"}}`,
			}
			for _, line := range beforePerm {
				_, _ = fmt.Fprintf(w, "data: %s\n\n", line)
				if fl != nil {
					fl.Flush()
				}
			}
			select {
			case <-permApproved:
			case <-time.After(3 * time.Second):
			}
			afterPerm := []string{
				`{"type":"message.part.updated","properties":{"part":{"id":"t1","callID":"call-1","messageID":"a1","sessionID":"sess-42","type":"tool","tool":"bash","state":{"status":"running","input":{"cmd":"ls"}}}}}`,
				`{"type":"message.part.updated","properties":{"part":{"id":"t1","callID":"call-1","messageID":"a1","sessionID":"sess-42","type":"tool","tool":"bash","state":{"status":"completed","output":"ok.txt"}}}}`,
				`{"type":"message.part.updated","properties":{"part":{"id":"p1","messageID":"a1","sessionID":"sess-42","type":"text","text":"Hello"}}}`,
				`{"type":"message.part.updated","properties":{"part":{"id":"p1","messageID":"a1","sessionID":"sess-42","type":"text","text":"Hello world"}}}`,
				`{"type":"message.part.updated","properties":{"part":{"id":"sf1","messageID":"a1","sessionID":"sess-42","type":"step-finish","tokens":{"input":10,"output":20,"reasoning":5,"cache":{"read":3,"write":1}},"cost":0.012}}}`,
				`{"type":"session.idle","properties":{"sessionID":"sess-42"}}`,
			}
			for _, line := range afterPerm {
				_, _ = fmt.Fprintf(w, "data: %s\n\n", line)
				if fl != nil {
					fl.Flush()
				}
			}

		case r.Method == http.MethodPost && r.URL.Path == "/session/sess-42/prompt_async":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			gotPrompt = body
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
			close(promptPosted)

		case r.Method == http.MethodPost && r.URL.Path == "/permission/perm-9/reply":
			mu.Lock()
			approvedPermID = "perm-9"
			mu.Unlock()
			permOnce.Do(func() { close(permApproved) })
			w.WriteHeader(http.StatusOK)

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	imgPath := filepath.Join(t.TempDir(), "sample.png")
	if err := os.WriteFile(imgPath, []byte("PNGDATA"), 0o600); err != nil {
		t.Fatal(err)
	}

	client := newCodeArtsLoopbackClient()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	sid, err := openOrResumeCodeArtsSession(ctx, client, srv.URL, authHeader, "/work", "")
	if err != nil || sid != "sess-42" {
		t.Fatalf("open session: sid=%q err=%v", sid, err)
	}

	evCh := make(chan Event, 32)
	streamCodeArtsTurn(ctx, client, srv.URL, authHeader, "/work", sid, RunRequest{
		Model:           "huaweicloud-maas/GLM-5.2",
		ReasoningEffort: "high",
		SystemPrompt:    "SYS",
		Prompt:          "hi",
		Attachments:     []Attachment{{Path: imgPath, IsImage: true, MimeType: "image/png"}},
	}, evCh)
	close(evCh)

	var think, text strings.Builder
	var sawToolUse, sawToolRes, sawUsage, sawDone bool
	for ev := range evCh {
		switch ev.Kind {
		case EventThinkingDelta:
			think.WriteString(ev.Text)
		case EventTextDelta:
			text.WriteString(ev.Text)
		case EventToolUse:
			sawToolUse = ev.ToolUseID == "call-1" && ev.ToolName == "bash" && strings.Contains(ev.ToolInput, `"cmd":"ls"`)
		case EventToolResult:
			sawToolRes = ev.ToolUseID == "call-1" && ev.ToolStatus == "ok" && ev.ToolOutput == "ok.txt"
		case EventUsage:
			sawUsage = ev.InputTokens == 10 && ev.OutputTokens == 20 && ev.ReasoningTokens == 5 && ev.CacheReadTokens == 3
		case EventDone:
			sawDone = true
		case EventError:
			t.Fatalf("unexpected error event: %s", ev.Err)
		}
	}

	if think.String() != "think more" {
		t.Fatalf("thinking = %q, want %q", think.String(), "think more")
	}
	if text.String() != "Hello world" {
		t.Fatalf("text = %q, want %q", text.String(), "Hello world")
	}
	if !sawToolUse || !sawToolRes || !sawUsage || !sawDone {
		t.Fatalf("missing events: toolUse=%v toolRes=%v usage=%v done=%v", sawToolUse, sawToolRes, sawUsage, sawDone)
	}

	// Verify model/variant/image parts sent to prompt_async.
	mu.Lock()
	defer mu.Unlock()
	if gotPrompt["variant"] != "high" {
		t.Fatalf("variant = %v, want high", gotPrompt["variant"])
	}
	modelMap, _ := gotPrompt["model"].(map[string]any)
	if modelMap["providerID"] != "huaweicloud-maas" || modelMap["modelID"] != "GLM-5.2" {
		t.Fatalf("model = %+v", modelMap)
	}
	parts, _ := gotPrompt["parts"].([]any)
	wantDataURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString([]byte("PNGDATA"))
	foundImg := false
	for _, p := range parts {
		pm, _ := p.(map[string]any)
		if pm["type"] == "file" && pm["url"] == wantDataURL {
			foundImg = true
		}
	}
	if !foundImg {
		t.Fatalf("image attachment missing from prompt parts: %+v", parts)
	}
	// Give the best-effort permission goroutine a moment if still finishing.
	deadline := time.Now().Add(time.Second)
	for approvedPermID == "" && time.Now().Before(deadline) {
		mu.Unlock()
		time.Sleep(10 * time.Millisecond)
		mu.Lock()
	}
	if approvedPermID != "perm-9" {
		t.Fatalf("expected auto-approve perm-9, got %q", approvedPermID)
	}
}

func TestCodeArtsResumeSessionErrorClassification(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/session/ok-sess" {
			fmt.Fprint(w, `{"id":"ok-sess"}`)
			return
		}
		if r.URL.Path == "/session/mismatch-sess" {
			fmt.Fprint(w, `{"id":"other-sess"}`)
			return
		}
		var code int
		fmt.Sscanf(r.URL.Path, "/session/%d", &code)
		w.WriteHeader(code)
		if code == 503 {
			fmt.Fprint(w, "failed to read session")
		}
	}))
	defer srv.Close()
	client := newCodeArtsLoopbackClient()
	ctx := t.Context()
	for _, code := range []int{200, 401, 403, 404, 410, 429, 503} {
		_, err := openOrResumeCodeArtsSession(ctx, client, srv.URL, "", "", fmt.Sprint(code))
		if code == 503 && err != nil && strings.Contains(err.Error(), "failed to read session") {
			t.Error("transient response body can trigger session rebuild")
		}
		if err == nil || errors.Is(err, ErrSessionExpired) != (code == 404 || code == 410) {
			t.Errorf("HTTP %d: %v", code, err)
		}
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := openOrResumeCodeArtsSession(canceled, client, srv.URL, "", "", "ok-sess"); !errors.Is(err, context.Canceled) || errors.Is(err, ErrSessionExpired) {
		t.Errorf("cancel: %v", err)
	}
	if sid, err := openOrResumeCodeArtsSession(ctx, client, srv.URL, "Basic x", "/w", "ok-sess"); err != nil || sid != "ok-sess" {
		t.Fatalf("valid resume failed: sid=%q err=%v", sid, err)
	}
	if _, err := openOrResumeCodeArtsSession(ctx, client, srv.URL, "Basic x", "/w", "mismatch-sess"); !errors.Is(err, ErrSessionExpired) {
		t.Fatalf("mismatched session id must return ErrSessionExpired, got %v", err)
	}
}

func TestCodeArtsEphemeralHookAndStaleLegacyCleanup(t *testing.T) {
	t.Parallel()
	cfgDir := t.TempDir()
	staleLegacyHook := filepath.Join(cfgDir, "nonexistent-old-plugin", "codearts-provider-hook.mjs")
	cfgPath := filepath.Join(cfgDir, codeartsConfigFileName)
	rawCfg := map[string]any{
		"provider": map[string]any{"clowder-ds": map[string]any{"name": "DeepSeek"}},
		"plugin":   []string{staleLegacyHook, "/keep/other-plugin.mjs"},
	}
	b, _ := json.Marshal(rawCfg)
	if err := os.WriteFile(cfgPath, b, 0o600); err != nil {
		t.Fatal(err)
	}

	tmpDir, tmpCfg := prepareCodeArtsEphemeralHookConfig(cfgDir, "")
	if tmpDir == "" || tmpCfg == "" {
		t.Fatal("expected ephemeral config copy with live hook")
	}
	defer os.RemoveAll(tmpDir)

	outRaw, err := os.ReadFile(tmpCfg)
	if err != nil {
		t.Fatal(err)
	}
	var outDoc struct {
		Plugin []string `json:"plugin"`
	}
	if err := json.Unmarshal(outRaw, &outDoc); err != nil {
		t.Fatal(err)
	}
	if len(outDoc.Plugin) != 2 || outDoc.Plugin[0] != "/keep/other-plugin.mjs" {
		t.Fatalf("expected stale legacy hook dropped and new hook appended, got %v", outDoc.Plugin)
	}
	if _, err := os.Stat(outDoc.Plugin[1]); err != nil {
		t.Fatalf("expected generated hook script to exist: %v", err)
	}
}

func TestCodeArtsSplitStartupURL(t *testing.T) {
	t.Parallel()
	closed := make(chan struct{}, 1)
	srv := httptest.NewUnstartedServer(http.NotFoundHandler())
	srv.Config.ConnState = func(_ net.Conn, s http.ConnState) {
		if s == http.StateClosed {
			closed <- struct{}{}
		}
	}
	srv.Start()
	defer srv.Close()
	bin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	_, err = (&CodeArtsRunner{Binary: bin}).Run(ctx, RunRequest{Cwd: dir, SessionID: "missing", Env: map[string]string{"GO_PARITY_HELPER": "split-url", "TEST_URL": srv.URL, "KERNEL_CONFIG_DIR": dir}})
	var status *codeartsHTTPError
	if !errors.Is(err, ErrSessionExpired) || !errors.As(err, &status) || status.Status != 404 {
		t.Fatalf("did not reach announced port: %v", err)
	}
	select {
	case <-closed:
	case <-ctx.Done():
		t.Error("idle connection survived runner shutdown")
	}
}

func TestCodeArtsConcurrentTrust(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	path := filepath.Join(dir, "settings.json")
	var wg sync.WaitGroup
	for i := range 12 {
		wg.Go(func() { ensureCodeArtsTrustedFolder(dir, filepath.Join(dir, fmt.Sprint(i))) })
	}
	wg.Wait()
	var doc struct {
		Security struct{ TrustedFolders []string }
	}
	raw, err := os.ReadFile(path)
	if err != nil || json.Unmarshal(raw, &doc) != nil || len(doc.Security.TrustedFolders) != 12 {
		t.Errorf("lost trust updates: %s %v", raw, err)
	}
}

func TestCodeArtsImageBudget(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	var req RunRequest
	for i, n := range []int{3<<20 + 1, 3 << 20, 3 << 20, 1, 0} {
		path := filepath.Join(dir, fmt.Sprint(i))
		if err := os.WriteFile(path, make([]byte, n), 0600); err != nil {
			t.Fatal(err)
		}
		req.Attachments = append(req.Attachments, Attachment{Path: path, IsImage: true})
	}
	parts := buildCodeArtsPromptBody(req)["parts"].([]map[string]any)
	if len(parts) != 3 || !strings.Contains(parts[0]["text"].(string), req.Attachments[3].Path) {
		t.Errorf("got %d inline images, want two with path fallback", len(parts)-1)
	}
}

func TestCodeArtsAuthAndModelParsing(t *testing.T) {
	t.Parallel()
	cfgDir := t.TempDir()
	ctx := withProbeEnv(context.Background(), ProbeEnvOverrides{
		ExtraEnv: map[string]string{"KERNEL_CONFIG_DIR": cfgDir},
		StripEnv: []string{"CODEARTS_CLI_AK", "CODEARTS_CLI_SK", "HW_ACCESS_KEY", "HW_SECRET_KEY"},
	})

	if st := checkCodeArtsAuth(ctx, ""); st.State != AuthStateLoggedOut {
		t.Fatalf("empty dir expected logged_out, got %+v", st)
	}

	// Valid OAuth auth.json with refresh token even when access expires is in the past.
	authDir := filepath.Join(cfgDir, "cli-data")
	_ = os.MkdirAll(authDir, 0o700)
	_ = os.WriteFile(filepath.Join(authDir, "auth.json"), []byte(`{
		"inferhub-provider": {
			"type": "oauth",
			"access": "{\"access_key_id\":\"AK\",\"secret_access_key\":\"SK\"}",
			"refresh": "ref-tok",
			"expires": 1000,
			"accountId": "{\"user_name\":\"alice\",\"domain_name\":\"corp\"}"
		}
	}`), 0o600)
	if st := checkCodeArtsAuth(ctx, ""); st.State != AuthStateLoggedIn || st.Account != "alice" {
		t.Fatalf("refreshable auth expected logged_in(alice), got %+v", st)
	}

	opts := parseCodeArtsModelsOutput("model_id\n-----\nhuaweicloud-maas/GLM-5.2  GLM 5.2\ncustom/my-model\n")
	if len(opts) != 2 || opts[0].Group != "Huawei Cloud MaaS" || opts[1].ID != "custom/my-model" {
		t.Fatalf("unexpected parsed models: %+v", opts)
	}
}

func TestCodeArtsCapturesTrailingErrorAfterIdle(t *testing.T) {
	t.Parallel()
	const authHeader = "Basic Y29kZWFydHM6c2VjcmV0"
	promptPosted := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/event":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			fl, _ := w.(http.Flusher)
			if fl != nil {
				fl.Flush()
			}
			<-promptPosted
			frames := []string{
				`{"type":"session.status","properties":{"sessionID":"s1","status":{"type":"busy"}}}`,
				`{"type":"session.status","properties":{"sessionID":"s1","status":{"type":"idle"}}}`,
				`{"type":"session.idle","properties":{"sessionID":"s1"}}`,
				`{"type":"session.error","properties":{"sessionID":"s1","error":{"name":"UnknownError","data":{"message":"模型列表获取失败，请刷新重试。"}}}}`,
			}
			for _, f := range frames {
				_, _ = fmt.Fprintf(w, "data: %s\n\n", f)
				if fl != nil {
					fl.Flush()
				}
				time.Sleep(10 * time.Millisecond)
			}
		case r.Method == http.MethodPost && r.URL.Path == "/session/s1/prompt_async":
			w.WriteHeader(http.StatusNoContent)
			close(promptPosted)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	evCh := make(chan Event, 16)
	streamCodeArtsTurn(context.Background(), newCodeArtsLoopbackClient(), srv.URL, authHeader, "/w", "s1", RunRequest{Prompt: "hi"}, evCh)
	close(evCh)

	var gotErr string
	for ev := range evCh {
		if ev.Kind == EventError {
			gotErr = ev.Err
		}
		if ev.Kind == EventDone {
			t.Fatalf("expected EventError instead of silent EventDone")
		}
	}
	if !strings.Contains(gotErr, "模型列表获取失败") {
		t.Fatalf("expected trailing session.error captured, got %q", gotErr)
	}
}
