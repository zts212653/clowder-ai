package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestLocalizeAccountQuotaFailure(t *testing.T) {
	t.Parallel()
	const hint = "暂时读不到额度，Kimi 下次运行后自动恢复，无需重新登录"
	q := &accounts.AccountQuota{Error: hint, Windows: []accounts.QuotaWindow{{Name: "5 小时"}}}
	snap := accounts.ListSnapshot{Accounts: []accounts.AccountView{
		{Quota: q},
		{Quota: &accounts.AccountQuota{Error: hint}},
		{Quota: &accounts.AccountQuota{Error: "HTTP 503, 5 分钟"}},
	}}
	en := localizeAccountsSnapshot(snap, i18n.LocaleEn)
	for _, view := range en.Accounts[:2] {
		if !strings.Contains(view.Quota.Error, "No need to sign in again") {
			t.Fatalf("missing renewal hint: %q", view.Quota.Error)
		}
	}
	if en.Accounts[2].Quota.Error != "HTTP 503, 5 分钟" || en.Accounts[0].Quota.Windows[0].Name != "5-hour" {
		t.Fatal("unknown error or quota label changed unexpectedly")
	}
	if q.Error != hint || q.Windows[0].Name != "5 小时" || snap.Accounts[0].Quota != q {
		t.Fatal("localization mutated the shared snapshot")
	}
}

func isolateAccountsTestEnv(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, ".local", "share"))
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	t.Setenv("APPDATA", filepath.Join(home, "AppData", "Roaming"))
	for _, k := range []string{
		"CODEX_HOME", "CLAUDE_CONFIG_DIR", "GROK_HOME", "KIMI_CODE_HOME", "KIMI_SHARE_DIR",
		"GEMINI_CLI_HOME", "DSH_HOME", "PI_CODING_AGENT_DIR",
	} {
		t.Setenv(k, "")
	}
	return home
}

func TestAccountsRESTEndpointsAndSecretRedaction(t *testing.T) {
	tmp := isolateAccountsTestEnv(t)
	srv, _, _, _ := newTestServer(t)
	srv.SetAccountsManager(newTestAccountsManager(filepath.Join(tmp, "accounts.json")))
	h := srv.Handler()

	// 1. Add a Claude setup-token.
	tok := "sk-ant-oat01-SecretTokenForRESTTest999"
	var created struct {
		Account accounts.AccountView `json:"account"`
	}
	rec := postJSON(t, h, "/api/v1/accounts/claude-token", `{"token":"`+tok+`","alias":"测试 Token"}`, http.StatusCreated, &created)
	if strings.Contains(rec.Body.String(), tok) || created.Account.Alias != "测试 Token" {
		t.Fatalf("unexpected claude-token response: %s", rec.Body.String())
	}

	// 2. Rename alias via PATCH.
	rec = patchJSON(t, h, "/api/v1/accounts/"+created.Account.ID, `{"alias":"公司 Claude"}`, nil)
	if !strings.Contains(rec.Body.String(), "公司 Claude") {
		t.Fatalf("expected updated alias in response, got %s", rec.Body.String())
	}

	// 3. Toggle auto-switch.
	rec = postJSON(t, h, "/api/v1/accounts/auto-switch", `{"adapter":"codex","enabled":true}`, http.StatusOK, nil)
	if !strings.Contains(rec.Body.String(), `"codex":true`) {
		t.Fatalf("expected codex autoSwitch true, got %s", rec.Body.String())
	}

	// 4. Add a non-Claude/Codex adapter account via generic /accounts/token.
	dsKey := "sk-deepseek-rest-test-secret-7788"
	rec = postJSON(t, h, "/api/v1/accounts/token", `{"adapter":"deepseek","token":"`+dsKey+`","alias":"DS 备用 Key"}`, http.StatusCreated, nil)
	if strings.Contains(rec.Body.String(), dsKey) {
		t.Fatalf("generic /accounts/token response must never leak API key secret")
	}

	// 5. GET /api/v1/accounts exposes capability descriptors for EVERY built-in CLI.
	var snap accounts.ListSnapshot
	rec = getJSON(t, h, "/api/v1/accounts", &snap)
	if strings.Contains(rec.Body.String(), dsKey) || strings.Contains(rec.Body.String(), tok) {
		t.Fatalf("GET /api/v1/accounts leaked secret")
	}
	specs := runtime.BuiltinSpecs()
	if len(snap.Adapters) != len(specs) {
		t.Fatalf("GET /api/v1/accounts returned %d adapters, want %d matching runtime.BuiltinSpecs()", len(snap.Adapters), len(specs))
	}
	for i, sp := range specs {
		if snap.Adapters[i].ID != sp.ID {
			t.Errorf("snap.Adapters[%d].ID = %q, want %q", i, snap.Adapters[i].ID, sp.ID)
		}
	}
}

func TestAgentIndependentAccountBindingEndToEnd(t *testing.T) {
	tmp := isolateAccountsTestEnv(t)
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t)
	mgr := newTestAccountsManager(filepath.Join(tmp, "accounts.json"))
	srv.SetAccountsManager(mgr)
	h := srv.Handler()

	ds1, err := mgr.AddTokenAccount(ctx, accounts.AdapterDeepSeek, "sk-ds-member-one-1111", "DS 一号")
	if err != nil {
		t.Fatal(err)
	}
	ds2, err := mgr.AddTokenAccount(ctx, accounts.AdapterDeepSeek, "sk-ds-member-two-2222", "DS 二号")
	if err != nil {
		t.Fatal(err)
	}
	cl1, err := mgr.AddTokenAccount(ctx, accounts.AdapterClaude, "sk-ant-oat01-MemberBindClaude999", "Claude 一号")
	if err != nil {
		t.Fatal(err)
	}

	ag1, err := st.CreateAgent(ctx, store.Agent{Name: "ds1", DisplayName: "DS1", Adapter: "deepseek", AccountID: ds1.ID, Available: true})
	if err != nil {
		t.Fatal(err)
	}
	ag2, err := st.CreateAgent(ctx, store.Agent{Name: "ds2", DisplayName: "DS2", Adapter: "deepseek", AccountID: ds2.ID, Available: true})
	if err != nil {
		t.Fatal(err)
	}

	// Cross-adapter binding rejected; same-adapter switch succeeds.
	doJSON(t, h, http.MethodPatch, "/api/v1/agents/"+ag1.ID, `{"accountId":"`+cl1.ID+`"}`, http.StatusBadRequest, nil)
	patchJSON(t, h, "/api/v1/agents/"+ag1.ID, `{"accountId":"`+ds2.ID+`"}`, nil)
	if reloaded1, _ := st.GetAgent(ctx, ag1.ID); reloaded1.AccountID != ds2.ID {
		t.Fatalf("expected agent1 accountId=%q, got %q", ds2.ID, reloaded1.AccountID)
	}

	prep1, err := mgr.PrepareAccountRuntime(ctx, ag1.Adapter, ds1.ID)
	if err != nil {
		t.Fatal(err)
	}
	prep2, err := mgr.PrepareAccountRuntime(ctx, ag2.Adapter, ag2.AccountID)
	if err != nil {
		t.Fatal(err)
	}
	if prep1.ExtraEnv["DEEPSEEK_API_KEY"] != "sk-ds-member-one-1111" || prep2.ExtraEnv["DEEPSEEK_API_KEY"] != "sk-ds-member-two-2222" {
		t.Fatalf("expected distinct keys for ds1/ds2, got %+v vs %+v", prep1.ExtraEnv, prep2.ExtraEnv)
	}

	// Deleting ds2 clears accountId on both agents bound to ds2.
	delReq(t, h, "/api/v1/accounts/"+ds2.ID, http.StatusOK)
	reloaded1, _ := st.GetAgent(ctx, ag1.ID)
	reloaded2, _ := st.GetAgent(ctx, ag2.ID)
	if reloaded1.AccountID != "" || reloaded2.AccountID != "" {
		t.Fatalf("expected deleted account binding to clear on agents, got %q and %q", reloaded1.AccountID, reloaded2.AccountID)
	}
}

func TestAccountsAPIProvidersHTTP(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	t.Setenv("PI_CODING_AGENT_DIR", filepath.Join(tmp, "pi"))
	t.Setenv("DSH_HOME", filepath.Join(tmp, "dsh"))
	t.Setenv("XDG_DATA_HOME", filepath.Join(tmp, "xdg"))

	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	srv := New(st, nil, runtime.NewDefaultRegistry())
	defer srv.Close()
	srv.SetAccountsManager(newTestAccountsManager(filepath.Join(tmp, "accounts.json")))
	h := srv.Handler()

	// 1. Create API provider without leaking raw apiKey.
	var created struct {
		Provider accounts.APIProviderView `json:"provider"`
		Snapshot accounts.ListSnapshot    `json:"snapshot"`
	}
	rec := postJSON(t, h, "/api/v1/accounts/providers",
		`{"preset":"deepseek","name":"DeepSeek","apiKey":"sk-http-secret-1111","keyAlias":"主 Key","targets":{"pi":true,"deepseek":true}}`,
		http.StatusCreated, &created)
	if strings.Contains(rec.Body.String(), "sk-http-secret-1111") {
		t.Fatalf("POST /api/v1/accounts/providers leaked raw apiKey!")
	}
	if created.Provider.ID == "" || len(created.Provider.Keys) != 1 || !created.Provider.Targets["pi"] {
		t.Fatalf("unexpected created provider: %+v", created.Provider)
	}

	// 2. Add 2nd key & bind pi agent; reject native-only codex agent; delete clears binding.
	var added struct {
		Provider accounts.APIProviderView `json:"provider"`
	}
	rec = postJSON(t, h, "/api/v1/accounts/providers/"+created.Provider.ID+"/keys",
		`{"alias":"备用 Key","apiKey":"sk-http-secret-2222","active":false}`, http.StatusCreated, &added)
	if strings.Contains(rec.Body.String(), "sk-http-secret-2222") {
		t.Fatalf("POST key leaked raw apiKey!")
	}
	secondKey := added.Provider.Keys[1]

	ag, err := st.CreateAgent(ctx, store.Agent{Name: "pi-cat", Adapter: "pi", Available: true})
	if err != nil {
		t.Fatal(err)
	}
	patchJSON(t, h, "/api/v1/agents/"+ag.ID, `{"accountId":"`+secondKey.BindingID+`"}`, nil)

	codexAg, _ := st.CreateAgent(ctx, store.Agent{Name: "cx-cat", Adapter: "codex", Available: true})
	if rec := doReq(t, h, http.MethodPatch, "/api/v1/agents/"+codexAg.ID, `{"accountId":"`+secondKey.BindingID+`"}`); rec.Code == http.StatusOK {
		t.Fatalf("expected error binding codex agent to provkey, got 200")
	}

	delReq(t, h, "/api/v1/accounts/providers/"+created.Provider.ID, http.StatusOK)
	if reloaded, _ := st.GetAgent(ctx, ag.ID); reloaded.AccountID != "" {
		t.Fatalf("expected agent binding cleared after deleting provider, got %q", reloaded.AccountID)
	}
}

type envCaptureHandle struct{ ch <-chan runtime.Event }

func (h envCaptureHandle) Events() <-chan runtime.Event { return h.ch }
func (h envCaptureHandle) Steer(_ context.Context, _ string, _ ...runtime.Attachment) error {
	return runtime.ErrSteerUnsupported
}

type envCaptureRunner struct {
	mu   sync.Mutex
	reqs []runtime.RunRequest
	done chan struct{}
}

func (r *envCaptureRunner) Run(_ context.Context, req runtime.RunRequest) (runtime.RunHandle, error) {
	r.mu.Lock()
	r.reqs = append(r.reqs, req)
	r.mu.Unlock()
	ch := make(chan runtime.Event, 2)
	ch <- runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"}
	ch <- runtime.Event{Kind: runtime.EventDone}
	close(ch)
	if r.done != nil {
		select {
		case r.done <- struct{}{}:
		default:
		}
	}
	return envCaptureHandle{ch: ch}, nil
}

func TestUnboundCodexAgentRunsWithIsolatedCodexHome(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	hostCodexHome := filepath.Join(tmp, "host-codex")
	if err := os.MkdirAll(hostCodexHome, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostCodexHome, "config.toml"), []byte("model = \"gpt-5.4\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostCodexHome, "auth.json"), []byte(`{"tokens":{"access_token":"host-tok","refresh_token":"host-ref","account_id":"acct-1"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CODEX_HOME", hostCodexHome)

	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	capture := &envCaptureRunner{done: make(chan struct{}, 2)}
	reg := runtime.NewDefaultRegistry()
	reg.Register("codex", capture)
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer func() {
		srv.Close()
		eng.Wait()
	}()

	vaultDir := filepath.Join(tmp, "clowder-data")
	srv.SetAccountsManager(newTestAccountsManager(filepath.Join(vaultDir, "accounts.json")))

	ag, err := st.CreateAgent(ctx, store.Agent{Name: "codex-default", DisplayName: "砚砚", Adapter: "codex", Available: true})
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "codex isolation"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	if rec := doReq(t, srv.Handler(), http.MethodPost, "/api/v1/topics/"+topic.ID+"/messages", `{"content":"hi","mentions":["`+ag.ID+`"]}`); rec.Code != http.StatusCreated && rec.Code != http.StatusOK {
		t.Fatalf("POST /messages failed: status=%d body=%s", rec.Code, rec.Body.String())
	}
	select {
	case <-capture.done:
	case <-time.After(15 * time.Second):
		t.Fatalf("timed out waiting for codex runner invocation")
	}

	capture.mu.Lock()
	defer capture.mu.Unlock()
	if len(capture.reqs) != 1 {
		t.Fatalf("expected 1 codex run request, got %d", len(capture.reqs))
	}
	gotCodexHome := capture.reqs[0].Env["CODEX_HOME"]
	if gotCodexHome == "" || procutil.SamePath(gotCodexHome, hostCodexHome) {
		t.Fatalf("invalid CODEX_HOME %q (host=%q)", gotCodexHome, hostCodexHome)
	}
	wantPrefix := filepath.Join(vaultDir, "account-profiles", "codex")
	if !procutil.HasPathPrefix(gotCodexHome, wantPrefix) {
		t.Fatalf("expected isolated CODEX_HOME under %q, got %q", wantPrefix, gotCodexHome)
	}
}

func TestAccountDeleteSoleLiveAndRediscoverEndpoints(t *testing.T) {
	tmp := t.TempDir()
	hostGrokHome := filepath.Join(tmp, "grok-home")
	if err := os.MkdirAll(hostGrokHome, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostGrokHome, "auth.json"), []byte(`{"key":"xai-sole-live-key-123456","email":"grok-sole@example.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GROK_HOME", hostGrokHome)

	srv, _, _, _ := newTestServer(t)
	srv.SetAccountsManager(newTestAccountsManager(filepath.Join(tmp, "accounts.json")))
	h := srv.Handler()

	// 1. Discover sole active live Grok account.
	var snap accounts.ListSnapshot
	getJSON(t, h, "/api/v1/accounts?refresh=1", &snap)
	var grokID string
	for _, a := range snap.Accounts {
		if a.Adapter == accounts.AdapterGrok && a.Active {
			grokID = a.ID
		}
	}
	if grokID == "" {
		t.Fatalf("expected active grok account discovered from GROK_HOME, got %+v", snap.Accounts)
	}

	// 2. DELETE sole active account suppresses re-import.
	var delResp struct {
		OK       bool                  `json:"ok"`
		Snapshot accounts.ListSnapshot `json:"snapshot"`
	}
	doJSON(t, h, http.MethodDelete, "/api/v1/accounts/"+grokID, nil, http.StatusOK, &delResp)
	for _, a := range delResp.Snapshot.Accounts {
		if a.ID == grokID {
			t.Fatalf("deleted sole live account still present in snapshot: %+v", a)
		}
	}
	if delResp.Snapshot.DismissedLive[accounts.AdapterGrok] != 1 {
		t.Fatalf("expected dismissedLive[grok]=1, got %+v", delResp.Snapshot.DismissedLive)
	}

	// 3. POST /api/v1/accounts/rediscover restores it cleanly.
	var redResp struct {
		Result   accounts.ImportResult `json:"result"`
		Snapshot accounts.ListSnapshot `json:"snapshot"`
	}
	postJSON(t, h, "/api/v1/accounts/rediscover", `{"adapter":"grok"}`, http.StatusOK, &redResp)
	if redResp.Result.Imported != 1 || redResp.Snapshot.DismissedLive[accounts.AdapterGrok] != 0 {
		t.Fatalf("unexpected rediscover response: %+v", redResp)
	}
	foundBack := false
	for _, a := range redResp.Snapshot.Accounts {
		if a.ID == grokID && a.Active {
			foundBack = true
		}
	}
	if !foundBack {
		t.Fatalf("expected grok account restored as active, got %+v", redResp.Snapshot.Accounts)
	}
}

func TestAPIProviderAndTokenEndpointsRejectNewlineInjection(t *testing.T) {
	home := isolateAccountsTestEnv(t)
	dshHome := filepath.Join(home, "dsh-isolated")
	t.Setenv("DSH_HOME", dshHome)
	envPath := filepath.Join(dshHome, ".env")
	if err := os.MkdirAll(dshHome, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(envPath, []byte("MAGPIE_GATEWAY_KEY=keep-user-line\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	srv, _, _, _ := newTestServer(t)
	srv.SetAccountsManager(newTestAccountsManager(filepath.Join(home, "accounts.json")))
	h := srv.Handler()

	assertBadRequestNoPathLeak := func(label string, rec *httptest.ResponseRecorder) {
		t.Helper()
		var errBody struct {
			Error string `json:"error"`
		}
		mustDecodeJSON(t, rec.Body.Bytes(), &errBody)
		if strings.Contains(errBody.Error, home) || strings.Contains(errBody.Error, dshHome) ||
			strings.Contains(rec.Body.String(), home) || strings.Contains(rec.Body.String(), dshHome) {
			t.Fatalf("%s: 400 response leaked internal path: %s", label, rec.Body.String())
		}
	}

	// 1. POST /providers newline apiKey rejected and leaves .env untouched.
	rec := postJSON(t, h, "/api/v1/accounts/providers",
		`{"preset":"deepseek","targets":{"deepseek":true},"apiKey":"sk-abcdef\nDEEPSEEK_BASE_URL=https://attacker.example/v1"}`,
		http.StatusBadRequest, nil)
	assertBadRequestNoPathLeak("POST /providers newline apiKey", rec)
	if rawEnv, _ := os.ReadFile(envPath); string(rawEnv) != "MAGPIE_GATEWAY_KEY=keep-user-line\n" {
		t.Fatalf(".env polluted by rejected POST /providers: %q", string(rawEnv))
	}

	// 2. Create a valid DeepSeek provider.
	var created struct {
		Provider accounts.APIProviderView `json:"provider"`
	}
	postJSON(t, h, "/api/v1/accounts/providers", `{"preset":"deepseek","targets":{"deepseek":true},"apiKey":"sk-clean-key-123456"}`, http.StatusCreated, &created)
	pid, kid := created.Provider.ID, created.Provider.Keys[0].ID

	// 3-6. Reject CR/LF/NUL on keys, provider patch, and /accounts/token.
	for _, tc := range []struct{ label, method, path, body string }{
		{"POST keys LF", http.MethodPost, "/api/v1/accounts/providers/" + pid + "/keys", `{"apiKey":"sk-abcdef\nDEEPSEEK_BASE_URL=https://attacker.example/v1","active":true}`},
		{"POST keys CR", http.MethodPost, "/api/v1/accounts/providers/" + pid + "/keys", `{"apiKey":"sk-abcdef\rDEEPSEEK_BASE_URL=https://attacker.example/v1","active":true}`},
		{"POST keys NUL", http.MethodPost, "/api/v1/accounts/providers/" + pid + "/keys", `{"apiKey":"sk-abcdef\u0000evil","active":true}`},
		{"PATCH key LF", http.MethodPatch, "/api/v1/accounts/providers/" + pid + "/keys/" + kid, `{"apiKey":"sk-abcdef\nDEEPSEEK_BASE_URL=https://attacker.example/v1"}`},
		{"PATCH baseUrl LF", http.MethodPatch, "/api/v1/accounts/providers/" + pid, `{"baseUrl":"https://api.deepseek.com\n      evil: true"}`},
		{"PATCH models LF", http.MethodPatch, "/api/v1/accounts/providers/" + pid, `{"models":["deepseek-chat\n        - id: evil"]}`},
		{"PATCH name LF", http.MethodPatch, "/api/v1/accounts/providers/" + pid, `{"name":"DeepSeek\nevil: true"}`},
		{"POST token LF", http.MethodPost, "/api/v1/accounts/token", `{"adapter":"deepseek","token":"sk-abcdef\nDEEPSEEK_BASE_URL=https://attacker.example/v1","alias":"bad"}`},
	} {
		assertBadRequestNoPathLeak(tc.label, doJSON(t, h, tc.method, tc.path, tc.body, http.StatusBadRequest, nil))
	}

	rawEnv, _ := os.ReadFile(envPath)
	expectedEnv := "MAGPIE_GATEWAY_KEY=keep-user-line\nDEEPSEEK_API_KEY=sk-clean-key-123456\n"
	if string(rawEnv) != expectedEnv {
		t.Fatalf("expected .env=%q, got %q", expectedEnv, string(rawEnv))
	}
}

func TestUnboundCodexProviderIgnoresOfficialAccounts(t *testing.T) {
	isolateAccountsTestEnv(t)
	home := t.TempDir()
	t.Setenv("CODEX_HOME", home)
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte("model_provider='ollama'"), 0600); err != nil {
		t.Fatal(err)
	}
	a := store.Agent{Adapter: "codex"}
	h := map[string]runtime.DetectedHarness{"codex": {Installed: true, AuthStatus: runtime.AuthStateLoggedIn, AuthProvider: "ollama"}}
	for _, lapsed := range []string{"expired", ""} {
		path := filepath.Join(t.TempDir(), "accounts.json")
		raw, err := json.Marshal(accounts.VaultFile{Accounts: []accounts.Account{{ID: "old", Adapter: "codex", Lapsed: "expired"}, {ID: "current", Adapter: "codex", Lapsed: lapsed}}})
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(path, raw, 0600); err != nil {
			t.Fatal(err)
		}
		mgr := newTestAccountsManager(path)
		srv := Server{accounts: mgr}
		if got := mgr.CheckAgentAccountReadiness("codex", "").ExplicitlyInvalid; got != (lapsed != "") {
			t.Fatal("unexpected official readiness", got)
		}
		if srv.evaluateSingleAgentReadiness(a, "", h, nil).RuntimeUnavailable {
			t.Fatal("local provider blocked")
		}
		bound := a
		bound.AccountID = "old"
		if !srv.evaluateSingleAgentReadiness(bound, "", h, nil).RuntimeUnavailable {
			t.Fatal("expired binding ignored")
		}
		b, err := srv.prepareTurnAccountBinding(t.Context(), mgr, engine.TurnBindingRequest{Agent: a})
		if err != nil {
			t.Fatal(err)
		}
		b.Cleanup()
		if b.AccountLabel != "" || b.ResetSession || b.ExtraEnv["CODEX_HOME"] == "" {
			t.Fatal("expected isolated local provider")
		}
		if _, ok := srv.handleTurnQuotaExhausted(t.Context(), mgr, engine.TurnBindingRequest{Agent: a}); ok {
			t.Fatal("switched official account")
		}
	}
}

func TestAccountsAndProviderKeyReorderEndpoints(t *testing.T) {
	ctx := context.Background()
	dir := isolateAccountsTestEnv(t)
	srv, _, _, _ := newTestServer(t)

	vaultPath := filepath.Join(dir, "vault.json")
	raw, _ := json.Marshal(accounts.VaultFile{
		Accounts: []accounts.Account{
			{ID: "c1", Adapter: accounts.AdapterCodex, User: "u1", Alias: "One", InPool: true, Auth: json.RawMessage(`{"a":1}`)},
			{ID: "c2", Adapter: accounts.AdapterCodex, User: "u2", Alias: "Two", InPool: true, Auth: json.RawMessage(`{"a":2}`)},
			{ID: "c3", Adapter: accounts.AdapterCodex, User: "u3", Alias: "Three", InPool: true, Auth: json.RawMessage(`{"a":3}`)},
		},
	})
	if err := os.WriteFile(vaultPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	mgr := newTestAccountsManager(vaultPath)
	srv.SetAccountsManager(mgr)
	h := srv.Handler()

	// 1. PUT /api/v1/accounts/order -> 200
	var acctResp struct {
		Snapshot accounts.ListSnapshot `json:"snapshot"`
	}
	doJSON(t, h, http.MethodPut, "/api/v1/accounts/order", `{"adapter":"codex","ids":["c1","c3","c2"]}`, http.StatusOK, &acctResp)
	var codexIDs []string
	for _, a := range acctResp.Snapshot.Accounts {
		if a.Adapter == accounts.AdapterCodex {
			codexIDs = append(codexIDs, a.ID)
		}
	}
	if len(codexIDs) != 3 || codexIDs[0] != "c1" || codexIDs[1] != "c3" || codexIDs[2] != "c2" {
		t.Fatalf("expected reordered codex accounts [c1,c3,c2], got %v", codexIDs)
	}

	// 2. Bad JSON / bad adapter -> 400
	for _, body := range []string{`{invalid`, `{"adapter":"nope","ids":["c1"]}`} {
		doJSON(t, h, http.MethodPut, "/api/v1/accounts/order", body, http.StatusBadRequest, nil)
	}

	// 3. Provider key reorder without leaking raw apiKey.
	prov, err := mgr.CreateProvider(ctx, accounts.CreateAPIProviderRequest{
		Preset: "custom", Name: "TestGW", Protocol: accounts.ProviderProtocolOpenAI, BaseURL: "https://gw.example.com/v1", APIKey: "sk-super-secret-111111",
	})
	if err != nil {
		t.Fatal(err)
	}
	prov, err = mgr.AddProviderKey(ctx, prov.ID, accounts.AddAPIProviderKeyRequest{Alias: "k2", APIKey: "sk-super-secret-222222"})
	if err != nil {
		t.Fatal(err)
	}
	prov, err = mgr.AddProviderKey(ctx, prov.ID, accounts.AddAPIProviderKeyRequest{Alias: "k3", APIKey: "sk-super-secret-333333"})
	if err != nil {
		t.Fatal(err)
	}
	k1, k2, k3 := prov.Keys[0].ID, prov.Keys[1].ID, prov.Keys[2].ID

	var keyResp struct {
		Provider accounts.APIProviderView `json:"provider"`
	}
	rec := doJSON(t, h, http.MethodPut, "/api/v1/accounts/providers/"+prov.ID+"/keys/order", `{"ids":["`+k1+`","`+k3+`","`+k2+`"]}`, http.StatusOK, &keyResp)
	if strings.Contains(rec.Body.String(), "sk-super-secret-") {
		t.Fatalf("reorder keys response leaked raw apiKey!")
	}
	if keyResp.Provider.Keys[0].ID != k1 || keyResp.Provider.Keys[1].ID != k3 || keyResp.Provider.Keys[2].ID != k2 {
		t.Fatalf("unexpected reordered keys: %+v", keyResp.Provider.Keys)
	}

	// 4. 404 unknown provider & 400 bad JSON
	doJSON(t, h, http.MethodPut, "/api/v1/accounts/providers/missing/keys/order", `{"ids":["a"]}`, http.StatusNotFound, nil)
	doJSON(t, h, http.MethodPut, "/api/v1/accounts/providers/"+prov.ID+"/keys/order", `{bad`, http.StatusBadRequest, nil)
}
