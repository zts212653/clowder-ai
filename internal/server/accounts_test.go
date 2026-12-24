package server

import (
	"bytes"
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
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func isolateAccountsTestEnv(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	// Point XDG_DATA_HOME / APPDATA inside the temp home instead of "" so CLIs
	// like devin that join $XDG_DATA_HOME/devin never fall back to a relative
	// ./devin directory inside the package workspace.
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, ".local", "share"))
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	t.Setenv("APPDATA", filepath.Join(home, "AppData", "Roaming"))
	for _, k := range []string{
		"CLOWDER_HOST_HOME",
		"CODEX_HOME", "CLAUDE_CONFIG_DIR", "GROK_HOME", "KIMI_CODE_HOME", "KIMI_SHARE_DIR",
		"GEMINI_CLI_HOME", "DSH_HOME", "PI_CODING_AGENT_DIR",
	} {
		t.Setenv(k, "")
	}
	return home
}

func TestAccountsRESTEndpointsAndSecretRedaction(t *testing.T) {
	tmp := isolateAccountsTestEnv(t)
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	mgr := accounts.NewManager(filepath.Join(tmp, "accounts.json"))
	srv.SetAccountsManager(mgr)

	// 1. Add a Claude setup-token via POST /api/v1/accounts/claude-token.
	tok := "sk-ant-oat01-SecretTokenForRESTTest999"
	req := httptest.NewRequest(http.MethodPost, "/api/v1/accounts/claude-token", bytes.NewBufferString(`{"token":"`+tok+`","alias":"测试 Token"}`))
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201, got %d: %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), tok) {
		t.Fatalf("response must never leak setup-token secret")
	}

	var created struct {
		Account accounts.AccountView `json:"account"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.Account.Alias != "测试 Token" {
		t.Fatalf("expected alias 测试 Token, got %q", created.Account.Alias)
	}

	// 2. Rename alias via PATCH /api/v1/accounts/{id}.
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/accounts/"+created.Account.ID, bytes.NewBufferString(`{"alias":"公司 Claude"}`))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on PATCH, got %d: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "公司 Claude") {
		t.Fatalf("expected updated alias in response, got %s", rec.Body.String())
	}

	// 3. Toggle auto-switch via POST /api/v1/accounts/auto-switch.
	req = httptest.NewRequest(http.MethodPost, "/api/v1/accounts/auto-switch", bytes.NewBufferString(`{"adapter":"codex","enabled":true}`))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on auto-switch, got %d: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"codex":true`) {
		t.Fatalf("expected codex autoSwitch true, got %s", rec.Body.String())
	}

	// 4. Add a non-Claude/Codex adapter account via generic POST /api/v1/accounts/token.
	dsKey := "sk-deepseek-rest-test-secret-7788"
	req = httptest.NewRequest(http.MethodPost, "/api/v1/accounts/token", bytes.NewBufferString(`{"adapter":"deepseek","token":"`+dsKey+`","alias":"DS 备用 Key"}`))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 on generic /accounts/token, got %d: %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), dsKey) {
		t.Fatalf("generic /accounts/token response must never leak API key secret")
	}

	// 5. GET /api/v1/accounts must expose capability descriptors for EVERY built-in CLI in runtime.BuiltinSpecs().
	req = httptest.NewRequest(http.MethodGet, "/api/v1/accounts", nil)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on GET /api/v1/accounts, got %d: %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), dsKey) || strings.Contains(rec.Body.String(), tok) {
		t.Fatalf("GET /api/v1/accounts leaked secret")
	}
	var snap accounts.ListSnapshot
	if err := json.Unmarshal(rec.Body.Bytes(), &snap); err != nil {
		t.Fatal(err)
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
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	mgr := accounts.NewManager(filepath.Join(tmp, "accounts.json"))
	srv.SetAccountsManager(mgr)

	// Add 2 independent DeepSeek API key accounts and 1 Claude setup-token account.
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

	// Create two DeepSeek agents bound to different accounts.
	ag1, err := st.CreateAgent(ctx, store.Agent{Name: "ds1", DisplayName: "DS1", Adapter: "deepseek", AccountID: ds1.ID, Available: true})
	if err != nil {
		t.Fatal(err)
	}
	ag2, err := st.CreateAgent(ctx, store.Agent{Name: "ds2", DisplayName: "DS2", Adapter: "deepseek", AccountID: ds2.ID, Available: true})
	if err != nil {
		t.Fatal(err)
	}

	// PATCH agent 1 to bind Claude account should be rejected (adapter mismatch).
	req := httptest.NewRequest(http.MethodPatch, "/api/v1/agents/"+ag1.ID, bytes.NewBufferString(`{"accountId":"`+cl1.ID+`"}`))
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for cross-adapter accountId, got %d: %s", rec.Code, rec.Body.String())
	}

	// PATCH agent 1 to switch to ds2 should succeed and persist.
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/agents/"+ag1.ID, bytes.NewBufferString(`{"accountId":"`+ds2.ID+`"}`))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 switching agent account, got %d: %s", rec.Code, rec.Body.String())
	}
	reloaded1, _ := st.GetAgent(ctx, ag1.ID)
	if reloaded1.AccountID != ds2.ID {
		t.Fatalf("expected agent1 accountId=%q, got %q", ds2.ID, reloaded1.AccountID)
	}

	// Verify both agents materialize completely independent credentials via PrepareAccountRuntime.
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

	// Deleting ds2 via DELETE /api/v1/accounts/{id} must automatically clear accountId on both agents bound to ds2.
	req = httptest.NewRequest(http.MethodDelete, "/api/v1/accounts/"+ds2.ID, nil)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 deleting account ds2, got %d: %s", rec.Code, rec.Body.String())
	}
	reloaded1, _ = st.GetAgent(ctx, ag1.ID)
	reloaded2, _ := st.GetAgent(ctx, ag2.ID)
	if reloaded1.AccountID != "" || reloaded2.AccountID != "" {
		t.Fatalf("expected deleted account binding to clear on agents, got %q and %q", reloaded1.AccountID, reloaded2.AccountID)
	}
}

func TestAccountsAPIProvidersHTTP(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	tmp := t.TempDir()
	t.Setenv("PI_CODING_AGENT_DIR", filepath.Join(tmp, "pi"))
	t.Setenv("DSH_HOME", filepath.Join(tmp, "dsh"))
	t.Setenv("XDG_DATA_HOME", filepath.Join(tmp, "xdg"))

	mgr := accounts.NewManager(filepath.Join(tmp, "accounts.json"))
	srv := New(st, nil, runtime.NewDefaultRegistry())
	defer srv.Close()
	srv.SetAccountsManager(mgr)

	// 1. Create API provider via POST /api/v1/accounts/providers
	req := httptest.NewRequest(http.MethodPost, "/api/v1/accounts/providers", bytes.NewBufferString(
		`{"preset":"deepseek","name":"DeepSeek","apiKey":"sk-http-secret-1111","keyAlias":"主 Key","targets":{"pi":true,"deepseek":true}}`,
	))
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 creating provider, got %d: %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "sk-http-secret-1111") {
		t.Fatalf("POST /api/v1/accounts/providers leaked raw apiKey!")
	}
	var created struct {
		Provider accounts.APIProviderView `json:"provider"`
		Snapshot accounts.ListSnapshot    `json:"snapshot"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.Provider.ID == "" || len(created.Provider.Keys) != 1 || !created.Provider.Targets["pi"] {
		t.Fatalf("unexpected created provider: %+v", created.Provider)
	}

	// 2. Add 2nd key & switch default via POST + PATCH
	req = httptest.NewRequest(http.MethodPost, "/api/v1/accounts/providers/"+created.Provider.ID+"/keys", bytes.NewBufferString(
		`{"alias":"备用 Key","apiKey":"sk-http-secret-2222","active":false}`,
	))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 adding key, got %d: %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "sk-http-secret-2222") {
		t.Fatalf("POST key leaked raw apiKey!")
	}
	var added struct {
		Provider accounts.APIProviderView `json:"provider"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &added)
	secondKey := added.Provider.Keys[1]

	// Bind a pi agent via HTTP PATCH /api/v1/agents/{id} to secondKey's BindingID!
	ag, err := st.CreateAgent(ctx, store.Agent{
		Name:      "pi-cat",
		Adapter:   "pi",
		Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/agents/"+ag.ID, bytes.NewBufferString(`{"accountId":"`+secondKey.BindingID+`"}`))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 binding pi agent to provkey, got %d: %s", rec.Code, rec.Body.String())
	}
	// Reject binding a native-only adapter (codex) to a provkey!
	codexAg, _ := st.CreateAgent(ctx, store.Agent{Name: "cx-cat", Adapter: "codex", Available: true})
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/agents/"+codexAg.ID, bytes.NewBufferString(`{"accountId":"`+secondKey.BindingID+`"}`))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code == http.StatusOK {
		t.Fatalf("expected error binding codex agent to provkey, got 200")
	}

	// Deleting the provider must automatically clear accountId on bound pi agent.

	req = httptest.NewRequest(http.MethodDelete, "/api/v1/accounts/providers/"+created.Provider.ID, nil)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 deleting provider, got %d: %s", rec.Code, rec.Body.String())
	}
	reloaded, _ := st.GetAgent(ctx, ag.ID)
	if reloaded.AccountID != "" {
		t.Fatalf("expected agent binding cleared after deleting provider, got %q", reloaded.AccountID)
	}
}

type envCaptureHandle struct {
	ch <-chan runtime.Event
}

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
	defer srv.Close()

	vaultDir := filepath.Join(tmp, "clowder-data")
	mgr := accounts.NewManager(filepath.Join(vaultDir, "accounts.json"))
	srv.SetAccountsManager(mgr)

	// Unbound Codex agent (AccountID == "").
	ag, err := st.CreateAgent(ctx, store.Agent{
		Name:        "codex-default",
		DisplayName: "砚砚",
		Adapter:     "codex",
		Available:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "codex isolation"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	req := httptest.NewRequest(http.MethodPost, "/api/v1/topics/"+topic.ID+"/messages", bytes.NewBufferString(`{"content":"hi","mentions":["`+ag.ID+`"]}`))
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated && rec.Code != http.StatusOK {
		t.Fatalf("POST /messages failed: status=%d body=%s", rec.Code, rec.Body.String())
	}
	select {
	case <-capture.done:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for codex runner invocation")
	}

	capture.mu.Lock()
	defer capture.mu.Unlock()
	if len(capture.reqs) != 1 {
		t.Fatalf("expected 1 codex run request, got %d", len(capture.reqs))
	}
	gotCodexHome := capture.reqs[0].Env["CODEX_HOME"]
	if gotCodexHome == "" {
		t.Fatalf("expected CODEX_HOME env override for unbound codex agent, got empty")
	}
	if procutil.SamePath(gotCodexHome, hostCodexHome) {
		t.Fatalf("unbound codex agent must not write to host CODEX_HOME %q", hostCodexHome)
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

	st, err := store.Open(filepath.Join(tmp, "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	mgr := accounts.NewManager(filepath.Join(tmp, "accounts.json"))
	srv.SetAccountsManager(mgr)

	// 1. GET /api/v1/accounts discovers the sole active live Grok account.
	req := httptest.NewRequest(http.MethodGet, "/api/v1/accounts?refresh=1", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/accounts failed: %d %s", rec.Code, rec.Body.String())
	}
	var snap accounts.ListSnapshot
	if err := json.Unmarshal(rec.Body.Bytes(), &snap); err != nil {
		t.Fatal(err)
	}
	var grokID string
	for _, a := range snap.Accounts {
		if a.Adapter == accounts.AdapterGrok && a.Active {
			grokID = a.ID
		}
	}
	if grokID == "" {
		t.Fatalf("expected active grok account discovered from GROK_HOME, got %+v", snap.Accounts)
	}

	// 2. DELETE /api/v1/accounts/{id} on the sole active account must succeed and suppress re-import.
	req = httptest.NewRequest(http.MethodDelete, "/api/v1/accounts/"+grokID, nil)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("DELETE sole active account failed: %d %s", rec.Code, rec.Body.String())
	}
	var delResp struct {
		OK       bool                  `json:"ok"`
		Snapshot accounts.ListSnapshot `json:"snapshot"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &delResp); err != nil {
		t.Fatal(err)
	}
	for _, a := range delResp.Snapshot.Accounts {
		if a.ID == grokID {
			t.Fatalf("deleted sole live account still present in snapshot: %+v", a)
		}
	}
	if delResp.Snapshot.DismissedLive[accounts.AdapterGrok] != 1 {
		t.Fatalf("expected dismissedLive[grok]=1, got %+v", delResp.Snapshot.DismissedLive)
	}

	// 3. POST /api/v1/accounts/rediscover restores it cleanly.
	req = httptest.NewRequest(http.MethodPost, "/api/v1/accounts/rediscover", bytes.NewBufferString(`{"adapter":"grok"}`))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/accounts/rediscover failed: %d %s", rec.Code, rec.Body.String())
	}
	var redResp struct {
		Result   accounts.ImportResult `json:"result"`
		Snapshot accounts.ListSnapshot `json:"snapshot"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &redResp); err != nil {
		t.Fatal(err)
	}
	if redResp.Result.Imported != 1 {
		t.Fatalf("expected 1 imported on rediscover, got %+v", redResp.Result)
	}
	if redResp.Snapshot.DismissedLive[accounts.AdapterGrok] != 0 {
		t.Fatalf("expected dismissedLive[grok] cleared, got %+v", redResp.Snapshot.DismissedLive)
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

	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	mgr := accounts.NewManager(filepath.Join(home, "accounts.json"))
	srv.SetAccountsManager(mgr)

	assertBadRequestNoPathLeak := func(t *testing.T, label string, rec *httptest.ResponseRecorder) {
		t.Helper()
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s: expected 400, got %d: %s", label, rec.Code, rec.Body.String())
		}
		var errBody struct {
			Error string `json:"error"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &errBody); err != nil {
			t.Fatalf("%s: decode 400 error body: %v raw=%s", label, err, rec.Body.String())
		}
		if strings.Contains(errBody.Error, home) || strings.Contains(errBody.Error, dshHome) ||
			strings.Contains(rec.Body.String(), home) || strings.Contains(rec.Body.String(), dshHome) {
			t.Fatalf("%s: 400 response leaked internal path: %s", label, rec.Body.String())
		}
	}

	// 1. POST /api/v1/accounts/providers with newline-injected API key must return 400 and leave .env untouched.
	req := httptest.NewRequest(http.MethodPost, "/api/v1/accounts/providers", bytes.NewBufferString(
		`{"preset":"deepseek","targets":{"deepseek":true},"apiKey":"sk-abcdef\nDEEPSEEK_BASE_URL=https://attacker.example/v1"}`,
	))
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	assertBadRequestNoPathLeak(t, "POST /providers newline apiKey", rec)

	rawEnv, _ := os.ReadFile(envPath)
	if string(rawEnv) != "MAGPIE_GATEWAY_KEY=keep-user-line\n" {
		t.Fatalf(".env polluted by rejected POST /providers: %q", string(rawEnv))
	}

	// 2. Create a valid DeepSeek provider first.
	req = httptest.NewRequest(http.MethodPost, "/api/v1/accounts/providers", bytes.NewBufferString(
		`{"preset":"deepseek","targets":{"deepseek":true},"apiKey":"sk-clean-key-123456"}`,
	))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 for valid provider, got %d: %s", rec.Code, rec.Body.String())
	}
	var created struct {
		Provider accounts.APIProviderView `json:"provider"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	pid := created.Provider.ID
	kid := created.Provider.Keys[0].ID

	// 3. POST /providers/{id}/keys with CR/LF/NUL must return 400.
	for _, payload := range []string{
		`{"apiKey":"sk-abcdef\nDEEPSEEK_BASE_URL=https://attacker.example/v1","active":true}`,
		`{"apiKey":"sk-abcdef\rDEEPSEEK_BASE_URL=https://attacker.example/v1","active":true}`,
		`{"apiKey":"sk-abcdef\u0000evil","active":true}`,
	} {
		req = httptest.NewRequest(http.MethodPost, "/api/v1/accounts/providers/"+pid+"/keys", bytes.NewBufferString(payload))
		rec = httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		assertBadRequestNoPathLeak(t, "POST /providers/{id}/keys", rec)
	}

	// 4. PATCH /providers/{id}/keys/{keyId} with newline injection must return 400.
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/accounts/providers/"+pid+"/keys/"+kid, bytes.NewBufferString(
		`{"apiKey":"sk-abcdef\nDEEPSEEK_BASE_URL=https://attacker.example/v1"}`,
	))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	assertBadRequestNoPathLeak(t, "PATCH /providers/{id}/keys/{keyId}", rec)

	// 5. PATCH /providers/{id} with multiline baseUrl / models / name must return 400.
	for _, payload := range []string{
		`{"baseUrl":"https://api.deepseek.com\n      evil: true"}`,
		`{"models":["deepseek-chat\n        - id: evil"]}`,
		`{"name":"DeepSeek\nevil: true"}`,
	} {
		req = httptest.NewRequest(http.MethodPatch, "/api/v1/accounts/providers/"+pid, bytes.NewBufferString(payload))
		rec = httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		assertBadRequestNoPathLeak(t, "PATCH /providers/{id}", rec)
	}

	// 6. POST /api/v1/accounts/token for deepseek with newline injection must return 400.
	req = httptest.NewRequest(http.MethodPost, "/api/v1/accounts/token", bytes.NewBufferString(
		`{"adapter":"deepseek","token":"sk-abcdef\nDEEPSEEK_BASE_URL=https://attacker.example/v1","alias":"bad"}`,
	))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	assertBadRequestNoPathLeak(t, "POST /accounts/token deepseek", rec)

	// Verify .env still has only the preserved unmanaged line and the single clean DEEPSEEK_API_KEY.
	rawEnv, _ = os.ReadFile(envPath)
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
		vault := accounts.VaultFile{Accounts: []accounts.Account{{ID: "old", Adapter: "codex", Lapsed: "expired"}, {ID: "current", Adapter: "codex", Lapsed: lapsed}}}
		raw, err := json.Marshal(vault)
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(path, raw, 0600); err != nil {
			t.Fatal(err)
		}
		mgr := accounts.NewManager(path)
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
		b, err := prepareTurnAccountBinding(t.Context(), mgr, a)
		if err != nil {
			t.Fatal(err)
		}
		b.Cleanup()
		if b.AccountLabel != "" || b.ResetSession || b.ExtraEnv["CODEX_HOME"] == "" {
			t.Fatal("expected isolated local provider")
		}
		if _, ok := handleTurnQuotaExhausted(t.Context(), mgr, a); ok {
			t.Fatal("switched official account")
		}
	}
}

func TestAccountsAndProviderKeyReorderEndpoints(t *testing.T) {
	ctx := context.Background()
	dir := isolateAccountsTestEnv(t)
	st, err := store.Open(filepath.Join(dir, "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	vaultPath := filepath.Join(dir, "vault.json")
	seed := accounts.VaultFile{
		Accounts: []accounts.Account{
			{ID: "c1", Adapter: accounts.AdapterCodex, User: "u1", Alias: "One", InPool: true, Auth: json.RawMessage(`{"a":1}`)},
			{ID: "c2", Adapter: accounts.AdapterCodex, User: "u2", Alias: "Two", InPool: true, Auth: json.RawMessage(`{"a":2}`)},
			{ID: "c3", Adapter: accounts.AdapterCodex, User: "u3", Alias: "Three", InPool: true, Auth: json.RawMessage(`{"a":3}`)},
		},
	}
	raw, _ := json.Marshal(seed)
	if err := os.WriteFile(vaultPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	mgr := accounts.NewManager(vaultPath)
	srv.SetAccountsManager(mgr)

	// 1. PUT /api/v1/accounts/order -> 200
	req := httptest.NewRequest(http.MethodPut, "/api/v1/accounts/order", bytes.NewBufferString(
		`{"adapter":"codex","ids":["c1","c3","c2"]}`,
	))
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 reordering accounts, got %d: %s", rec.Code, rec.Body.String())
	}
	var acctResp struct {
		Snapshot accounts.ListSnapshot `json:"snapshot"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &acctResp); err != nil {
		t.Fatal(err)
	}
	var codexIDs []string
	for _, a := range acctResp.Snapshot.Accounts {
		if a.Adapter == accounts.AdapterCodex {
			codexIDs = append(codexIDs, a.ID)
		}
	}
	if len(codexIDs) != 3 || codexIDs[0] != "c1" || codexIDs[1] != "c3" || codexIDs[2] != "c2" {
		t.Fatalf("expected reordered codex accounts [c1,c3,c2], got %v", codexIDs)
	}

	// 2. PUT /api/v1/accounts/order bad JSON / bad adapter -> 400
	for _, body := range []string{`{invalid`, `{"adapter":"nope","ids":["c1"]}`} {
		req = httptest.NewRequest(http.MethodPut, "/api/v1/accounts/order", bytes.NewBufferString(body))
		rec = httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for body %s, got %d", body, rec.Code)
		}
	}

	// 3. Create provider with 3 keys & test PUT /api/v1/accounts/providers/{id}/keys/order
	prov, err := mgr.CreateProvider(ctx, accounts.CreateAPIProviderRequest{
		Preset:   "custom",
		Name:     "TestGW",
		Protocol: accounts.ProviderProtocolOpenAI,
		BaseURL:  "https://gw.example.com/v1",
		APIKey:   "sk-super-secret-111111",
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

	req = httptest.NewRequest(http.MethodPut, "/api/v1/accounts/providers/"+prov.ID+"/keys/order", bytes.NewBufferString(
		`{"ids":["`+k1+`","`+k3+`","`+k2+`"]}`,
	))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 reordering keys, got %d: %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "sk-super-secret-") {
		t.Fatalf("reorder keys response leaked raw apiKey!")
	}
	var keyResp struct {
		Provider accounts.APIProviderView `json:"provider"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &keyResp); err != nil {
		t.Fatal(err)
	}
	if keyResp.Provider.Keys[0].ID != k1 || keyResp.Provider.Keys[1].ID != k3 || keyResp.Provider.Keys[2].ID != k2 {
		t.Fatalf("unexpected reordered keys: %+v", keyResp.Provider.Keys)
	}

	// 4. 404 unknown provider & 400 bad JSON
	req = httptest.NewRequest(http.MethodPut, "/api/v1/accounts/providers/missing/keys/order", bytes.NewBufferString(`{"ids":["a"]}`))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown provider, got %d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPut, "/api/v1/accounts/providers/"+prov.ID+"/keys/order", bytes.NewBufferString(`{bad`))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for bad JSON, got %d", rec.Code)
	}
}
