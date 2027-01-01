package runtime

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestMain(m *testing.M) {
	if mode := os.Getenv("GO_PARITY_HELPER"); mode != "" {
		runParityHelper(mode)
		os.Exit(0)
	}
	if os.Getenv("GO_WANT_ACP_LOGIN_HELPER") == "1" {
		runACPLoginHelper()
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func runACPLoginHelper() {
	mode := os.Getenv("ACP_LOGIN_HELPER_MODE")
	hasAgentType := false
	for _, a := range os.Args[1:] {
		if a == "--agent-type" {
			hasAgentType = true
		}
	}
	if mode == "fallback-plain-acp" && hasAgentType {
		fmt.Fprintln(os.Stderr, "error: unexpected argument '--agent-type' found")
		os.Exit(2)
	}

	sc := bufio.NewScanner(os.Stdin)
	for sc.Scan() {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if json.Unmarshal(sc.Bytes(), &req) != nil {
			continue
		}
		switch req.Method {
		case "initialize":
			methods := `[{"id":"devin-browser","name":"Log in with browser","description":"Sign in via your browser"}]`
			if mode == "missing-method" {
				methods = `[{"id":"other-method","name":"Other","description":"Other"}]`
			}
			fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"authMethods":%s}}`+"\n", string(req.ID), methods)
		case "authenticate":
			switch mode {
			case "ok-shim":
				fmt.Fprintln(os.Stderr, "[clowder-auth-url] https://app.devin.ai/auth/cli/continue?state=xyz")
				time.Sleep(150 * time.Millisecond)
				fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{}}`+"\n", string(req.ID))
			case "ok-browser", "fallback-plain-acp":
				fmt.Fprintln(os.Stderr, "2026-12-19T08:59:12.373Z INFO chisel_agent::acp_shared::auth: ACP: Starting browser-based PKCE authentication flow")
				fmt.Fprintln(os.Stderr, "2026-12-19T08:59:12.562Z WARN chisel_agent::acp_shared::auth: Devin host unreachable, using windsurf.com login fallback")
				time.Sleep(600 * time.Millisecond)
				fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{}}`+"\n", string(req.ID))
			case "rpc-error":
				fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"Authentication token exchange failed"}}`+"\n", string(req.ID))
			case "hang-for-cancel":
				fmt.Fprintln(os.Stderr, "waiting for browser callback")
				// Block until stdin closes or process is terminated.
				for sc.Scan() {
				}
				return
			default:
				fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{}}`+"\n", string(req.ID))
			}
		}
	}
}

func TestParseLoginOutput(t *testing.T) {
	t.Parallel()
	// 1. Grok OAuth output with callback paste prompt.
	oauthRaw := "\nSigning in with Grok...\n\nOpen this URL to sign in:\n  https://auth.x.ai/oauth2/authorize?response_type=code&client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A57671%2Fcallback\n\nPaste the URL here if it doesn't connect:\n"
	u, code, accepts := parseLoginOutput(oauthRaw)
	if !strings.HasPrefix(u, "https://auth.x.ai/oauth2/authorize?") {
		t.Fatalf("unexpected oauth url: %q", u)
	}
	if code != "" {
		t.Fatalf("expected empty code for oauth flow, got %q", code)
	}
	if !accepts {
		t.Fatalf("expected acceptsInput=true for callback paste prompt")
	}

	// 2. Grok device-code output.
	devRaw := "\nTo sign in, open this URL in your browser:\n\n  https://accounts.x.ai/oauth2/device?user_code=2Y3Z-2VC5\n\nConfirm this code in your browser:\n  2Y3Z-2VC5\n"
	u, code, accepts = parseLoginOutput(devRaw)
	if u != "https://accounts.x.ai/oauth2/device?user_code=2Y3Z-2VC5" {
		t.Fatalf("unexpected device url: %q", u)
	}
	if code != "2Y3Z-2VC5" {
		t.Fatalf("expected user_code 2Y3Z-2VC5, got %q", code)
	}
	if accepts {
		t.Fatalf("expected acceptsInput=false for device flow")
	}

	// 3. Error line containing endpoint URL must NOT be misclassified as auth URL.
	errRaw := "Error: error sending request for url (https://auth.x.ai/oauth2/device/code): connection refused\n"
	u, _, _ = parseLoginOutput(errRaw)
	if u != "" {
		t.Fatalf("expected error URL ignored, got %q", u)
	}

	// 4. Browser shim capture overrides fallback parsing.
	shimRaw := "Launching browser...\n[clowder-auth-url] https://claude.ai/oauth/authorize?state=xyz\n"
	u, _, _ = parseLoginOutput(shimRaw)
	if u != "https://claude.ai/oauth/authorize?state=xyz" {
		t.Fatalf("expected shim url, got %q", u)
	}
}

func TestLoginManagerLifecycle(t *testing.T) {
	t.Parallel()
	if goruntime.GOOS == "windows" {
		t.Skip("requires POSIX sh fake login CLI")
	}
	dir := t.TempDir()
	fakeCLI := filepath.Join(dir, "fake-login.sh")
	script := `#!/bin/sh
echo "Open this URL to sign in:" >&2
echo "  https://auth.example.com/login?state=123" >&2
echo "Paste the URL here if it doesn't connect:" >&2
if read -r callback; then
  case "$callback" in
    *code=ok*)
      echo "Signed in!" >&2
      exit 0
      ;;
    *)
      echo "Error: invalid callback" >&2
      exit 1
      ;;
  esac
fi
exit 1
`
	if err := os.WriteFile(fakeCLI, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	var succeededCount atomic.Int32
	mgr := NewLoginManager(func(adapterID string) {
		if adapterID == "grok" {
			succeededCount.Add(1)
		}
	})
	mgr.resolveSpecForTest = func(adapterID string) (AdapterSpec, string, bool) {
		return AdapterSpec{
			ID:     "grok",
			Label:  "Grok",
			Binary: "grok",
			Auth: &AuthSpec{
				Methods: []AuthMethodSpec{
					{ID: "oauth", Label: "浏览器登录", Args: []string{"login", "--oauth"}},
				},
				CheckAuth: func(_ context.Context, _ string) AuthStatus {
					return AuthStatus{State: AuthStateLoggedIn, Account: "tester@example.com"}
				},
			},
		}, fakeCLI, true
	}

	snap, err := mgr.Start("grok", "oauth")
	if err != nil {
		t.Fatalf("Start failed: %v", err)
	}

	// Wait until authUrl and acceptsInput are parsed.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		cur, ok := mgr.Get(snap.FlowID)
		if !ok {
			t.Fatalf("flow disappeared")
		}
		if cur.AuthURL == "https://auth.example.com/login?state=123" && cur.AcceptsInput {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	if _, err := mgr.SendInput(snap.FlowID, "http://127.0.0.1:57671/callback?code=ok"); err != nil {
		t.Fatalf("SendInput failed: %v", err)
	}

	deadline = time.Now().Add(3 * time.Second)
	var finalSnap LoginFlowSnapshot
	for time.Now().Before(deadline) {
		finalSnap, _ = mgr.Get(snap.FlowID)
		if finalSnap.Status == "succeeded" || finalSnap.Status == "failed" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if finalSnap.Status != "succeeded" || finalSnap.Account != "tester@example.com" {
		t.Fatalf("expected succeeded with account, got %+v", finalSnap)
	}
	if succeededCount.Load() != 1 {
		t.Fatalf("expected onSucceeded callback once, got %d", succeededCount.Load())
	}
}

func TestCheckGrokAuth(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("XAI_API_KEY", "")
	t.Setenv("GROK_HOME", tmp)

	if st := checkGrokAuth(context.Background(), ""); st.State != AuthStateLoggedOut {
		t.Fatalf("missing auth.json should be logged_out, got %+v", st)
	}

	// Expired token -> logged_out.
	_ = os.WriteFile(filepath.Join(tmp, "auth.json"), []byte(`{"key":"tok","email":"a@b.com","expires_at":"2020-01-01T00:00:00Z"}`), 0o600)
	if st := checkGrokAuth(context.Background(), ""); st.State != AuthStateLoggedOut {
		t.Fatalf("expired auth.json should be logged_out, got %+v", st)
	}

	// Valid future token -> logged_in.
	_ = os.WriteFile(filepath.Join(tmp, "auth.json"), []byte(`{"key":"tok","email":"a@b.com","expires_at":"2099-01-01T00:00:00Z"}`), 0o600)
	if st := checkGrokAuth(context.Background(), ""); st.State != AuthStateLoggedIn || st.Account != "a@b.com" {
		t.Fatalf("valid auth.json should be logged_in, got %+v", st)
	}

	// Real Grok Build CLI nested map schema (`{"https://accounts.x.ai": {...}}`).
	_ = os.WriteFile(filepath.Join(tmp, "auth.json"), []byte(`{"https://accounts.x.ai":{"key":"grok-key","email":"nested@x.ai","expires_at":"2099-01-01T00:00:00Z"}}`), 0o600)
	if st := checkGrokAuth(context.Background(), ""); st.State != AuthStateLoggedIn || st.Account != "nested@x.ai" {
		t.Fatalf("nested grok auth.json should be logged_in with email, got %+v", st)
	}

	// Nested map with expired token -> logged_out.
	_ = os.WriteFile(filepath.Join(tmp, "auth.json"), []byte(`{"https://accounts.x.ai":{"key":"grok-key","email":"nested@x.ai","expires_at":"2020-01-01T00:00:00Z"}}`), 0o600)
	if st := checkGrokAuth(context.Background(), ""); st.State != AuthStateLoggedOut {
		t.Fatalf("expired nested grok auth.json should be logged_out, got %+v", st)
	}
}

func TestAllAdaptersHaveAuthCheckAndModelProbe(t *testing.T) {
	t.Parallel()
	specs := BuiltinSpecs()
	if len(specs) < 10 {
		t.Fatalf("expected >=10 builtin specs, got %d", len(specs))
	}
	for _, sp := range specs {
		if sp.Auth == nil || sp.Auth.CheckAuth == nil {
			t.Errorf("adapter %q missing Auth.CheckAuth", sp.ID)
		}
		if sp.ProbeModels == nil {
			t.Errorf("adapter %q missing ProbeModels", sp.ID)
		}
	}
}

func TestParseAntigravityAndDevinAuthOutputs(t *testing.T) {
	t.Parallel()
	st := parseAntigravityAuthOutput("Signed in as alice@example.com (Google OAuth).\n", true)
	if st.State != AuthStateLoggedIn || st.Account != "alice@example.com" {
		t.Fatalf("unexpected agy logged-in status: %+v", st)
	}
	if st := parseAntigravityAuthOutput("Not signed in.\n", false); st.State != AuthStateLoggedOut {
		t.Fatalf("expected agy logged_out, got %+v", st)
	}
	if st := parseAntigravityAuthOutput("unknown flag: --status", false); st.State != AuthStateUnknown {
		t.Fatalf("expected agy unknown on unsupported flag, got %+v", st)
	}

	devinRaw := "Logged in (via Devin).\n\nUser:\n  Email: alice@devin.ai\n\nAccount:\n  Tier: Devin Pro\n"
	dst, ok := parseDevinAuthStatusOutput(devinRaw, true)
	if !ok || dst.State != AuthStateLoggedIn || dst.Account != "alice@devin.ai" || dst.Detail != "Devin Pro" {
		t.Fatalf("unexpected devin status: ok=%v st=%+v", ok, dst)
	}
	dstOut, ok := parseDevinAuthStatusOutput("Not logged in.", false)
	if !ok || dstOut.State != AuthStateLoggedOut {
		t.Fatalf("expected devin logged_out, got ok=%v st=%+v", ok, dstOut)
	}
	// Revoked token prints "Logged in" header followed by "Invalid token".
	dstRevoked, ok := parseDevinAuthStatusOutput("Logged in (via Devin).\nError: Invalid token, try logging out and logging in again.", true)
	if !ok || dstRevoked.State != AuthStateLoggedOut {
		t.Fatalf("expected revoked devin token to be logged_out, got ok=%v st=%+v", ok, dstRevoked)
	}
}

func TestCheckPiKimiOpenCodeDeepSeekGeminiAuth(t *testing.T) {
	// Clear interfering env vars across sub-checks.
	for _, k := range []string{
		"ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY",
		"OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "KIMI_API_KEY", "MOONSHOT_API_KEY",
		"GOOGLE_CLOUD_PROJECT", "GOOGLE_GENAI_USE_VERTEXAI",
	} {
		t.Setenv(k, "")
	}

	// 1. Pi
	piDir := t.TempDir()
	t.Setenv("PI_CODING_AGENT_DIR", piDir)
	if st := checkPiAuth(context.Background(), ""); st.State != AuthStateLoggedOut {
		t.Fatalf("empty pi dir should be logged_out, got %+v", st)
	}
	_ = os.WriteFile(filepath.Join(piDir, "auth.json"), []byte(`{"openai-codex":{"type":"oauth","access":"tok"},"zai-coding-cn":{"type":"api_key","key":"k"}}`), 0o600)
	if st := checkPiAuth(context.Background(), ""); st.State != AuthStateLoggedIn || !strings.Contains(st.Account, "openai-codex") {
		t.Fatalf("populated pi auth.json should be logged_in, got %+v", st)
	}

	// 2. Kimi (legacy config.toml + Kimi Code 2.x credentials/ + strict revoked key + region methods)
	kimiDir := t.TempDir()
	t.Setenv("KIMI_CODE_HOME", kimiDir)
	t.Setenv("KIMI_SHARE_DIR", "")
	if st := checkKimiAuth(context.Background(), ""); st.State != AuthStateLoggedOut {
		t.Fatalf("empty kimi dir should be logged_out, got %+v", st)
	}
	_ = os.MkdirAll(filepath.Join(kimiDir, "credentials"), 0o700)
	// Non-empty access_token with revoked_reason_code must still be rejected.
	_ = os.WriteFile(filepath.Join(kimiDir, "credentials", "kimi-code.json"), []byte(`{"access_token":"stale-tok","revoked_reason_code":"logout"}`), 0o600)
	if st := checkKimiAuth(context.Background(), ""); st.State != AuthStateLoggedOut {
		t.Fatalf("revoked kimi 2.x record should be logged_out, got %+v", st)
	}
	_ = os.WriteFile(filepath.Join(kimiDir, "credentials", "kimi-code.json"), []byte(`{"access_token":"tok-cn","refresh_token":"ref-cn"}`), 0o600)
	if st := checkKimiAuth(context.Background(), ""); st.State != AuthStateLoggedIn {
		t.Fatalf("kimi 2.x credentials/kimi-code.json should be logged_in, got %+v", st)
	}
	// When config.toml binds a global oauth key, a revoked global file must NOT fall back to CN credentials/kimi-code.json.
	globalCfg := "[providers.\"managed:kimi-code\"]\nbase_url = \"https://api.kimi.ai/coding/v1\"\n[providers.\"managed:kimi-code\".oauth]\nstorage = \"file\"\nkey = \"oauth/kimi-code-env-deadbeef\"\noauth_host = \"https://auth.kimi.ai\"\n"
	_ = os.WriteFile(filepath.Join(kimiDir, "config.toml"), []byte(globalCfg), 0o600)
	_ = os.WriteFile(filepath.Join(kimiDir, "credentials", "kimi-code-env-deadbeef.json"), []byte(`{"access_token":"stale","revoked_reason_code":"logout"}`), 0o600)
	if cred, ok := ResolveKimiCredential(kimiDir); ok {
		t.Fatalf("revoked global key must not fall back to CN credential, got %+v", cred)
	}
	_ = os.WriteFile(filepath.Join(kimiDir, "credentials", "kimi-code-env-deadbeef.json"), []byte(`{"access_token":"tok-global"}`), 0o600)
	if cred, ok := ResolveKimiCredential(kimiDir); !ok || cred.RelPath != "credentials/kimi-code-env-deadbeef.json" || cred.Region != "global" {
		t.Fatalf("expected global managed credential, got ok=%v cred=%+v", ok, cred)
	}
	kimiLegacyDir := t.TempDir()
	t.Setenv("KIMI_CODE_HOME", "")
	t.Setenv("KIMI_SHARE_DIR", kimiLegacyDir)
	_ = os.WriteFile(filepath.Join(kimiLegacyDir, "config.toml"), []byte("api_key = \"sk-kimi-123\"\n"), 0o600)
	if st := checkKimiAuth(context.Background(), ""); st.State != AuthStateLoggedIn {
		t.Fatalf("kimi config.toml with api_key should be logged_in, got %+v", st)
	}
	kimiSpec, ok := FindSpec("kimi")
	if !ok || kimiSpec.Auth == nil || len(kimiSpec.Auth.Methods) != 2 ||
		kimiSpec.Auth.Methods[0].ID != "mainland-cn" || !slices.Equal(kimiSpec.Auth.Methods[0].Args, []string{"login", "--region", "mainland-cn"}) ||
		kimiSpec.Auth.Methods[1].ID != "global" || !slices.Equal(kimiSpec.Auth.Methods[1].Args, []string{"login", "--region", "global"}) {
		t.Fatalf("unexpected kimi login methods: %+v", kimiSpec.Auth)
	}

	// 3. OpenCode
	ocData := t.TempDir()
	ocCfg := filepath.Join(t.TempDir(), "opencode.json")
	t.Setenv("XDG_DATA_HOME", ocData)
	t.Setenv("OPENCODE_CONFIG", ocCfg)
	isolateDetectHomeEnv(t, t.TempDir())
	if st := checkOpenCodeAuth(context.Background(), ""); st.State != AuthStateLoggedOut {
		t.Fatalf("empty opencode dir should be logged_out, got %+v", st)
	}
	_ = os.MkdirAll(filepath.Join(ocData, "opencode"), 0o755)
	_ = os.WriteFile(filepath.Join(ocData, "opencode", "auth.json"), []byte(`{"anthropic":{"type":"oauth","access":"tok"}}`), 0o600)
	if st := checkOpenCodeAuth(context.Background(), ""); st.State != AuthStateLoggedIn || st.Account != "anthropic" {
		t.Fatalf("populated opencode auth.json should be logged_in, got %+v", st)
	}

	// 4. DeepSeek (DSH)
	dshDir := t.TempDir()
	t.Setenv("DSH_HOME", dshDir)
	if st := checkDeepSeekAuth(context.Background(), ""); st.State != AuthStateLoggedOut {
		t.Fatalf("empty dsh dir should be logged_out, got %+v", st)
	}
	// Browser-session secret and anonymous device ID under records: do NOT represent
	// a signed-in DeepSeek account and must remain logged_out.
	_ = os.WriteFile(filepath.Join(dshDir, ".credentials.yaml"), []byte(
		"version: 1\nrecords:\n  client-connection/browser-session:\n    payload:\n      secret: s\n  deepseek-account-platform/device:\n    payload:\n      id: dev-123\n  deepseek-account-platform/default:\n    payload:\n      token: \"\"\nrefs:\n  MAGPIE_GATEWAY_KEY: gw-key\n",
	), 0o600)
	if st := checkDeepSeekAuth(context.Background(), ""); st.State != AuthStateLoggedOut {
		t.Fatalf("dsh credentials.yaml without API key or account grant token should be logged_out, got %+v", st)
	}
	// Signed-in DeepSeek Harness Desktop account grant under records.deepseek-account-platform/default
	// must be detected as logged_in (while ExtractDSHAPIKeyFromCredentialsYAML still ignores it).
	accountGrantYAML := "version: 1\nrecords:\n  client-connection/browser-session:\n    payload:\n      secret: s\n  deepseek-account-platform/device:\n    payload:\n      id: dev-123\n  deepseek-account-platform/default:\n    kind: grant\n    payload:\n      version: 1\n      token: secret-tok\n      issuer: https://api.deepseek.com\nrefs:\n  MAGPIE_GATEWAY_KEY: gw-key\n"
	_ = os.WriteFile(filepath.Join(dshDir, ".credentials.yaml"), []byte(accountGrantYAML), 0o600)
	if ExtractDSHAPIKeyFromCredentialsYAML([]byte(accountGrantYAML)) != "" {
		t.Fatalf("ExtractDSHAPIKeyFromCredentialsYAML must not treat desktop account grant as API key")
	}
	if st := checkDeepSeekAuth(context.Background(), ""); st.State != AuthStateLoggedIn || st.Account != "DeepSeek 账号" {
		t.Fatalf("dsh credentials.yaml with desktop account grant should be logged_in, got %+v", st)
	}
	_ = os.WriteFile(filepath.Join(dshDir, ".credentials.yaml"), []byte(
		"version: 1\nrefs:\n  DEEPSEEK_API_KEY: sk-dsh-real-key\n",
	), 0o600)
	if st := checkDeepSeekAuth(context.Background(), ""); st.State != AuthStateLoggedIn || st.Account != "DEEPSEEK_API_KEY" {
		t.Fatalf("dsh credentials.yaml with refs.DEEPSEEK_API_KEY should be logged_in, got %+v", st)
	}

	// 5. Gemini
	gemDir := t.TempDir()
	t.Setenv("GEMINI_CLI_HOME", gemDir)
	if st := checkGeminiAuth(context.Background(), ""); st.State != AuthStateLoggedOut {
		t.Fatalf("empty gemini dir should be logged_out, got %+v", st)
	}
	// Stale google_accounts.json without oauth_creds.json must NOT be treated as logged_in.
	_ = os.WriteFile(filepath.Join(gemDir, "google_accounts.json"), []byte(`{"active":"g@example.com"}`), 0o600)
	if st := checkGeminiAuth(context.Background(), ""); st.State != AuthStateLoggedOut {
		t.Fatalf("gemini google_accounts.json without oauth_creds.json should be logged_out, got %+v", st)
	}
	_ = os.WriteFile(filepath.Join(gemDir, "oauth_creds.json"), []byte(`{"access_token":"ya29.test"}`), 0o600)
	if st := checkGeminiAuth(context.Background(), ""); st.State != AuthStateLoggedIn || st.Account != "g@example.com" {
		t.Fatalf("gemini oauth creds should be logged_in with email, got %+v", st)
	}
}

func TestProbeGeminiModels(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/models" || r.URL.Query().Get("key") != "test-key" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write([]byte(`{"models":[
			{"name":"models/gemini-2.5-pro","displayName":"Gemini 2.5 Pro","supportedGenerationMethods":["generateContent"]},
			{"name":"models/gemini-2.5-flash","displayName":"Gemini 2.5 Flash","supportedGenerationMethods":["generateContent"]},
			{"name":"models/text-embedding-004","displayName":"Embedding","supportedGenerationMethods":["embedContent"]},
			{"name":"models/gemini-embedding-001","displayName":"Gemini Embedding","supportedGenerationMethods":["embedContent"]}
		]}`))
	}))
	defer srv.Close()

	gemDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(gemDir, "settings.json"), []byte(`{"model":{"name":"gemini-2.5-flash"}}`), 0o600)
	t.Setenv("GEMINI_CLI_HOME", gemDir)
	t.Setenv("GEMINI_MODEL", "")
	t.Setenv("GEMINI_API_KEY", "test-key")
	t.Setenv("GEMINI_API_BASE", srv.URL)

	res, ok := probeGeminiModels(context.Background(), "")
	if !ok {
		t.Fatalf("expected probeGeminiModels to succeed")
	}
	if len(res.Options) != 2 {
		t.Fatalf("expected 2 generative gemini models, got %+v", res.Options)
	}
	if res.DefaultModel != "gemini-2.5-flash" || !res.Options[0].IsDefault {
		t.Fatalf("expected gemini-2.5-flash as default first option, got %+v", res)
	}
}

func TestLoginManagerACPLifecycle(t *testing.T) {
	t.Parallel()
	acpHelperOpts := func(mode string) LoginStartOptions {
		return LoginStartOptions{Prepare: func() (map[string]string, []string, error) {
			return map[string]string{"GO_WANT_ACP_LOGIN_HELPER": "1", "ACP_LOGIN_HELPER_MODE": mode}, nil, nil
		}}
	}
	newACPMgr := func(t *testing.T, succeeded *atomic.Int32) *LoginManager {
		t.Helper()
		mgr := NewLoginManager(func(adapterID string) {
			if adapterID == "devin" && succeeded != nil {
				succeeded.Add(1)
			}
		})
		mgr.resolveSpecForTest = func(adapterID string) (AdapterSpec, string, bool) {
			return AdapterSpec{
				ID:     "devin",
				Label:  "Devin",
				Binary: "devin",
				Auth: &AuthSpec{
					Methods: []AuthMethodSpec{
						{
							ID:            "oauth",
							Label:         "浏览器登录",
							Args:          []string{"acp", "--agent-type", "lister", "--process-model", "in-process"},
							ACPAuthMethod: "devin-browser",
						},
					},
					CheckAuth: func(_ context.Context, _ string) AuthStatus {
						return AuthStatus{State: AuthStateLoggedIn, Account: "alice@devin.ai"}
					},
				},
			}, os.Args[0], true
		}
		return mgr
	}

	waitFinal := func(t *testing.T, mgr *LoginManager, flowID string) LoginFlowSnapshot {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			snap, ok := mgr.Get(flowID)
			if !ok {
				t.Fatalf("flow %s disappeared", flowID)
			}
			if snap.Status == "succeeded" || snap.Status == "failed" || snap.Status == "cancelled" {
				return snap
			}
			time.Sleep(20 * time.Millisecond)
		}
		cur, _ := mgr.Get(flowID)
		t.Fatalf("flow %s timed out in status=%q snap=%+v", flowID, cur.Status, cur)
		return LoginFlowSnapshot{}
	}

	t.Run("ok-shim", func(t *testing.T) {
		t.Parallel()
		var count atomic.Int32
		mgr := newACPMgr(t, &count)
		start, err := mgr.StartWithOptions("devin", "oauth", acpHelperOpts("ok-shim"))
		if err != nil {
			t.Fatalf("Start failed: %v", err)
		}
		final := waitFinal(t, mgr, start.FlowID)
		if final.Status != "succeeded" || final.Account != "alice@devin.ai" {
			t.Fatalf("expected succeeded alice@devin.ai, got %+v", final)
		}
		if final.AuthURL != "https://app.devin.ai/auth/cli/continue?state=xyz" {
			t.Fatalf("expected shim authUrl, got %q", final.AuthURL)
		}
		if final.BrowserLaunched {
			t.Fatalf("expected BrowserLaunched=false when shim intercepted URL, got %+v", final)
		}
		if count.Load() != 1 {
			t.Fatalf("expected onSucceeded once, got %d", count.Load())
		}
	})

	t.Run("ok-browser-and-send-input-rejected", func(t *testing.T) {
		t.Parallel()
		var count atomic.Int32
		mgr := newACPMgr(t, &count)
		start, err := mgr.StartWithOptions("devin", "oauth", acpHelperOpts("ok-browser"))
		if err != nil {
			t.Fatalf("Start failed: %v", err)
		}
		var sawLaunched bool
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			cur, _ := mgr.Get(start.FlowID)
			if cur.BrowserLaunched {
				sawLaunched = true
				if _, err := mgr.SendInput(start.FlowID, "raw-text"); err == nil {
					t.Fatalf("expected SendInput to reject raw text on ACP login flow")
				}
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		if !sawLaunched {
			t.Fatalf("expected BrowserLaunched=true via ACP state timer without shim URL")
		}
		final := waitFinal(t, mgr, start.FlowID)
		if final.Status != "succeeded" || final.Account != "alice@devin.ai" || final.UserCode != "" {
			t.Fatalf("unexpected final snap: %+v", final)
		}
	})

	t.Run("missing-method", func(t *testing.T) {
		t.Parallel()
		mgr := newACPMgr(t, nil)
		start, err := mgr.StartWithOptions("devin", "oauth", acpHelperOpts("missing-method"))
		if err != nil {
			t.Fatalf("Start failed: %v", err)
		}
		final := waitFinal(t, mgr, start.FlowID)
		if final.Status != "failed" || !strings.Contains(final.Error, "devin-browser") {
			t.Fatalf("expected failure mentioning devin-browser, got %+v", final)
		}
	})

	t.Run("fallback-plain-acp", func(t *testing.T) {
		t.Parallel()
		var count atomic.Int32
		mgr := newACPMgr(t, &count)
		start, err := mgr.StartWithOptions("devin", "oauth", acpHelperOpts("fallback-plain-acp"))
		if err != nil {
			t.Fatalf("Start failed: %v", err)
		}
		final := waitFinal(t, mgr, start.FlowID)
		if final.Status != "succeeded" || count.Load() != 1 {
			t.Fatalf("expected fallback to plain acp to succeed, got %+v count=%d", final, count.Load())
		}
	})

	t.Run("rpc-error", func(t *testing.T) {
		t.Parallel()
		mgr := newACPMgr(t, nil)
		start, err := mgr.StartWithOptions("devin", "oauth", acpHelperOpts("rpc-error"))
		if err != nil {
			t.Fatalf("Start failed: %v", err)
		}
		final := waitFinal(t, mgr, start.FlowID)
		if final.Status != "failed" || !strings.Contains(final.Error, "授权码换取令牌失败") || !strings.Contains(final.Error, "Authentication token exchange failed") {
			t.Fatalf("expected friendly error preserving raw message, got %+v", final)
		}
	})

	t.Run("restart waits for credential restoration", func(t *testing.T) {
		t.Parallel()
		mgr := newACPMgr(t, nil)
		var restored atomic.Bool
		firstOpts := acpHelperOpts("hang-for-cancel")
		firstOpts.Cleanup = func() { time.Sleep(50 * time.Millisecond); restored.Store(true) }
		first, err := mgr.StartWithOptions("devin", "oauth", firstOpts)
		if err != nil {
			t.Fatal(err)
		}
		mgr.Cancel(first.FlowID)
		second, err := mgr.StartWithOptions("devin", "oauth", LoginStartOptions{Prepare: func() (map[string]string, []string, error) {
			if !restored.Load() {
				t.Error("snapshot taken before previous cleanup")
			}
			return map[string]string{"GO_WANT_ACP_LOGIN_HELPER": "1", "ACP_LOGIN_HELPER_MODE": "hang-for-cancel"}, nil, nil
		}})
		if err != nil {
			t.Fatal(err)
		}
		mgr.Cancel(second.FlowID)
	})
	t.Run("cancel", func(t *testing.T) {
		t.Parallel()
		mgr := newACPMgr(t, nil)
		start, err := mgr.StartWithOptions("devin", "oauth", acpHelperOpts("hang-for-cancel"))
		if err != nil {
			t.Fatalf("Start failed: %v", err)
		}
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			cur, _ := mgr.Get(start.FlowID)
			if cur.BrowserLaunched {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		cancelled, ok := mgr.Cancel(start.FlowID)
		if !ok || cancelled.Status != "cancelled" {
			t.Fatalf("expected cancelled flow, got ok=%v snap=%+v", ok, cancelled)
		}
		final := waitFinal(t, mgr, start.FlowID)
		if final.Status != "cancelled" {
			t.Fatalf("expected flow to remain cancelled, got %+v", final)
		}
	})
}

func TestIngestACPChunkIgnoresNoiseAndExtractsShimURL(t *testing.T) {
	t.Parallel()
	f := &loginFlow{
		snap: LoginFlowSnapshot{Status: "starting"},
	}
	f.ingestACPChunk("2026-12-19T08:59:12.373Z INFO chisel_agent::acp_shared::auth: ACP: Starting browser-based PKCE authentication flow\n")
	f.ingestACPChunk("2026-12-19T08:59:12.562Z WARN chisel_agent::acp_shared::auth: Devin host unreachable, using windsurf.com login fallback\n")
	f.ingestACPChunk("INFO endpoint https://api.devin.ai/v1\n")
	f.ingestACPChunk("code: ABCD-1234\n")
	snap := f.snapshot()
	if snap.AuthURL != "" || snap.UserCode != "" || snap.AcceptsInput {
		t.Fatalf("ACP noise should not populate AuthURL/UserCode/AcceptsInput, got %+v", snap)
	}
	f.ingestACPChunk("[clowder-auth-url] https://app.devin.ai/auth/cli/continue?code_challenge=abc\n")
	snap = f.snapshot()
	if snap.AuthURL != "https://app.devin.ai/auth/cli/continue?code_challenge=abc" || snap.BrowserLaunched {
		t.Fatalf("expected shim URL with BrowserLaunched=false, got %+v", snap)
	}

	// File-backed capture catches URLs even when the CLI spawns `open` with stdio: "ignore".
	shimDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(shimDir, browserShimURLFile), []byte("https://accounts.google.com/o/oauth2/v2/auth?state=123\n"), 0o600)
	f2 := &loginFlow{shimDir: shimDir, snap: LoginFlowSnapshot{Status: "starting", BrowserLaunched: true}}
	snap2 := f2.snapshot()
	if snap2.AuthURL != "https://accounts.google.com/o/oauth2/v2/auth?state=123" || snap2.BrowserLaunched || snap2.Status != "waiting" {
		t.Fatalf("expected file-captured shim URL, got %+v", snap2)
	}

	// ACP auth URL notification (e.g. CodeBuddy `_codebuddy.ai/authUrl`) is captured in-band.
	f3 := &loginFlow{snap: LoginFlowSnapshot{Status: "starting", BrowserLaunched: true}}
	f3.ingestACPNotification("session/update", []byte(`{"url":"https://example.com/ignored"}`))
	if f3.snapshot().AuthURL != "" {
		t.Fatalf("non-auth notification should not set AuthURL: %+v", f3.snapshot())
	}
	f3.ingestACPNotification("_codebuddy.ai/authUrl", []byte(`{"authUrl":"https://copilot.tencent.com/login?platform=CLI&state=abc","provider":"external"}`))
	snap3 := f3.snapshot()
	if snap3.AuthURL != "https://copilot.tencent.com/login?platform=CLI&state=abc" || snap3.BrowserLaunched || snap3.Status != "waiting" {
		t.Fatalf("expected ACP notification authUrl with BrowserLaunched=false, got %+v", snap3)
	}
}

func TestAntigravityProbeFailures(t *testing.T) {
	t.Parallel()
	if got := parseAntigravityAuthOutput("Not signed in.", true); got.State != AuthStateLoggedOut {
		t.Fatal(got)
	}
	for _, out := range []string{"", "context deadline exceeded", "Signed in as alice@example.com", `Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": dial tcp 127.0.0.1:1: connect: connection refused`} {
		if got := parseAntigravityAuthOutput(out, false); got.State != AuthStateUnknown {
			t.Errorf("%q: %+v", out, got)
		}
	}
}

func TestCheckCopilotAuthAndStripJSONC(t *testing.T) {
	t.Parallel()
	stripEnv := []string{"COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"}
	cases := []struct {
		name        string
		env         map[string]string
		config      string
		noFile      bool
		wantState   string
		wantAccount string
	}{
		{name: "missing config", noFile: true, wantState: AuthStateLoggedOut},
		{name: "env token", env: map[string]string{"COPILOT_GITHUB_TOKEN": "gho_env"}, noFile: true, wantState: AuthStateLoggedIn, wantAccount: "COPILOT_GITHUB_TOKEN"},
		{
			name: "1.0.129 jsonc bom comments trailing commas prefers lastLoggedInUser",
			config: "\xef\xbb\xbf// GitHub Copilot CLI configuration\r\n" +
				"/* block comment */\r\n" +
				"{\r\n" +
				"  \"loggedInUsers\": [\r\n" +
				"    {\"host\": \"https://github.com\", \"login\": \"first-user\"}, // inline comment\r\n" +
				"    {\"host\": \"https://github.com\", \"login\": \"wayno9386\",},\r\n" +
				"  ],\r\n" +
				"  \"lastLoggedInUser\": {\"host\": \"https://github.com\", \"login\": \"wayno9386\",},\r\n" +
				"  \"trustedFolders\": [\"C:\\\\Users\\\\wayno\\\\\\\" // keep\"],\r\n" +
				"}\r\n",
			wantState: AuthStateLoggedIn, wantAccount: "wayno9386",
		},
		{name: "camelCase loggedInUsers only", config: "// hdr\n{\"lastLoggedInUser\": null, \"loggedInUsers\": [{\"host\": \"https://github.com\", \"login\": \"alice\"}]}", wantState: AuthStateLoggedIn, wantAccount: "alice"},
		{name: "legacy snake_case last_logged_in_user object", config: `{"last_logged_in_user":{"host":"https://github.com","login":"octocat"}}`, wantState: AuthStateLoggedIn, wantAccount: "octocat"},
		{name: "token with loggedInUsers keeps account", config: `{"oauth_token":"gho_1","loggedInUsers":[{"login":"bob"}]}`, wantState: AuthStateLoggedIn, wantAccount: "bob"},
		{name: "plaintext copilot_tokens map", config: `{"copilot_tokens":{"https://github.com:octocat":"gho_1"}}`, wantState: AuthStateLoggedIn},
		{name: "unauthenticated empty users", config: "// hdr\n{\"storeTokenPlaintext\": true, \"loggedInUsers\": [], \"lastLoggedInUser\": {}}", wantState: AuthStateUnknown},
		{name: "malformed double comma", config: `{"loggedInUsers":[{"login":"a"},,]}`, wantState: AuthStateUnknown},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			dir := t.TempDir()
			if !tc.noFile {
				if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(tc.config), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			extra := map[string]string{"COPILOT_HOME": dir}
			for k, v := range tc.env {
				extra[k] = v
			}
			ctx := withProbeEnv(context.Background(), ProbeEnvOverrides{ExtraEnv: extra, StripEnv: stripEnv})
			got := checkCopilotAuth(ctx, "")
			if got.State != tc.wantState || got.Account != tc.wantAccount {
				t.Fatalf("checkCopilotAuth = %+v, want state=%q account=%q", got, tc.wantState, tc.wantAccount)
			}
		})
	}
}

func TestCheckCodeBuddyAuthAndDomains(t *testing.T) {
	t.Parallel()
	for domain, want := range map[string]string{
		"www.codebuddy.cn":                  "internal",
		"copilot.tencent.com":               "internal",
		"www.codebuddy.ai":                  "external",
		"tencent.sso.codebuddy.cn":          "ioa",
		"acme.sso.copilot.tencent.com":      "cloudhosted",
		"https://www.codebuddy.cn/v2/login": "internal",
		"":                                  "",
	} {
		if got := CodeBuddyInternetEnvForDomain(domain); got != want {
			t.Errorf("CodeBuddyInternetEnvForDomain(%q) = %q, want %q", domain, got, want)
		}
	}

	strip := []string{"CODEBUDDY_API_KEY", "CODEBUDDY_AUTH_TOKEN"}
	sessionJSON := `{"account":{"uid":"u-1","nickname":"Alice"},"auth":{"accessToken":"tok-1","domain":"www.codebuddy.cn"}}`
	cases := []struct {
		name        string
		env         map[string]string
		setup       func(home, cfgDir string)
		wantState   string
		wantAccount string
	}{
		{name: "empty home", wantState: AuthStateLoggedOut},
		{
			name: "local_storage alone is not logged in",
			setup: func(_, cfgDir string) {
				_ = os.MkdirAll(filepath.Join(cfgDir, "local_storage"), 0o700)
				_ = os.WriteFile(filepath.Join(cfgDir, "local_storage", "entry_cfg.info"), []byte(`"internal"`), 0o600)
			},
			wantState: AuthStateLoggedOut,
		},
		{
			name: "native session info file",
			setup: func(home, _ string) {
				p := CodeBuddyAuthPathForHome(home)
				_ = os.MkdirAll(filepath.Dir(p), 0o700)
				_ = os.WriteFile(p, []byte(sessionJSON), 0o600)
			},
			wantState: AuthStateLoggedIn, wantAccount: "Alice",
		},
		{
			name: "logged-out marker overrides session file",
			setup: func(home, _ string) {
				p := CodeBuddyAuthPathForHome(home)
				_ = os.MkdirAll(filepath.Dir(p), 0o700)
				_ = os.WriteFile(p, []byte(sessionJSON), 0o600)
				_ = os.WriteFile(p+".logged-out", []byte("marker"), 0o600)
			},
			wantState: AuthStateLoggedOut,
		},
		{
			name:      "env auth token",
			env:       map[string]string{"CODEBUDDY_AUTH_TOKEN": "jwt-tok"},
			wantState: AuthStateLoggedIn, wantAccount: "CODEBUDDY_AUTH_TOKEN",
		},
		{
			name: "pluginSecrets credentials.json does not count as logged in",
			setup: func(_, cfgDir string) {
				_ = os.MkdirAll(cfgDir, 0o700)
				_ = os.WriteFile(filepath.Join(cfgDir, "credentials.json"), []byte(`{"pluginSecrets":{"demo":"secret"}}`), 0o600)
			},
			wantState: AuthStateLoggedOut,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			home := t.TempDir()
			cfgDir := filepath.Join(home, ".codebuddy")
			if tc.setup != nil {
				tc.setup(home, cfgDir)
			}
			extra := map[string]string{
				"HOME":                 home,
				"USERPROFILE":          home,
				"CODEBUDDY_CONFIG_DIR": cfgDir,
			}
			for k, v := range tc.env {
				extra[k] = v
			}
			ctx := withProbeEnv(context.Background(), ProbeEnvOverrides{ExtraEnv: extra, StripEnv: strip})
			got := checkCodeBuddyAuth(ctx, "")
			if got.State != tc.wantState || got.Account != tc.wantAccount {
				t.Fatalf("checkCodeBuddyAuth = %+v, want state=%q account=%q", got, tc.wantState, tc.wantAccount)
			}
		})
	}
}
