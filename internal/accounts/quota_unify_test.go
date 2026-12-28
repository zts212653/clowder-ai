package accounts

import (
	"context"
	"encoding/json"
	"errors"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestClaudeQuotaDoesNotMultiplyOnePercentToHundredAndRefreshesOn401(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()

	var refreshCalls int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth/token":
			refreshCalls++
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token":  "sk-ant-oat01-fresh",
				"refresh_token": "rt-fresh",
				"expires_in":    28800,
			})
		case "/api/oauth/usage":
			if r.Header.Get("Authorization") != "Bearer sk-ant-oat01-fresh" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			// 1.0 means 1% used (0..100 scale), NOT 100%!
			_ = json.NewEncoder(w).Encode(map[string]any{
				"extra_usage": map[string]any{"is_enabled": true, "used_credits": 2500, "monthly_limit": 10000, "currency": "USD"},
				"five_hour":   map[string]any{"utilization": 1.0, "resets_at": time.Now().Add(4 * time.Hour).UTC().Format(time.RFC3339)},
				"seven_day":   map[string]any{"utilization": 0.5, "resets_at": time.Now().Add(6 * 24 * time.Hour).UTC().Format(time.RFC3339)},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	m := NewManager(filepath.Join(tmp, "vault", "accounts.json"))
	m.allowKeychain = false
	m.claudeBaseURL = srv.URL
	m.claudeTokenURL = srv.URL + "/oauth/token"
	m.mu.Lock()
	v := m.readVaultLocked()
	v.Accounts = []Account{{
		ID:       "claude-standby",
		Adapter:  AdapterClaude,
		User:     "standby@example.com",
		Email:    "standby@example.com",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		Auth:     json.RawMessage(`{"claudeAiOauth":{"accessToken":"sk-ant-oat01-stale","refreshToken":"rt-old"}}`),
	}}
	_ = m.writeVaultLocked(v)
	m.mu.Unlock()

	view, err := m.ProbeQuota(ctx, "claude-standby")
	if err != nil {
		t.Fatalf("ProbeQuota: %v", err)
	}
	if refreshCalls != 1 {
		t.Fatalf("expected 1 refresh call on 401, got %d", refreshCalls)
	}
	if view.Lapsed != "" {
		t.Fatalf("standby account should NOT be marked lapsed after successful refresh, got %q", view.Lapsed)
	}
	if view.Quota == nil || len(view.Quota.Windows) != 3 || view.Quota.Windows[2].UsedPercent != 25 {
		t.Fatalf("expected 2 quota windows and extra credits, got %+v", view.Quota)
	}
	if view.Quota.Windows[0].UsedPercent != 1.0 {
		t.Fatalf("expected 1%% used (1.0), NOT 100%%, got %.1f", view.Quota.Windows[0].UsedPercent)
	}
	if view.Quota.Windows[1].UsedPercent != 0.5 {
		t.Fatalf("expected 0.5%% used, got %.1f", view.Quota.Windows[1].UsedPercent)
	}
	if isQuotaExhaustedForModel(*view.Quota, time.Now().UTC(), "") {
		t.Fatalf("1%% used must NOT be considered exhausted")
	}

	// Verify refreshed access/refresh token persisted into vault
	m.mu.Lock()
	v2 := m.readVaultLocked()
	m.mu.Unlock()
	if !strings.Contains(string(v2.Accounts[0].Auth), "sk-ant-oat01-fresh") || !strings.Contains(string(v2.Accounts[0].Auth), "rt-fresh") {
		t.Fatalf("expected refreshed tokens persisted to vault, got %s", string(v2.Accounts[0].Auth))
	}
}

func TestUpsertAccountPreservesLapsedWhenHostCredentialsUnchanged(t *testing.T) {
	t.Parallel()
	auth := json.RawMessage(`{"tokens":{"access_token":"expired-tok","refresh_token":""}}`)
	list := []Account{{
		ID:       "codex-1",
		Adapter:  AdapterCodex,
		User:     "a@example.com",
		Email:    "a@example.com",
		Source:   "live",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		Lapsed:   "登录态已过期，请重新登录",
		Auth:     auth,
	}}
	// Host sync reads the exact same unchanged expired credential with Lapsed=""
	incoming := Account{
		ID:       "codex-1",
		Adapter:  AdapterCodex,
		User:     "a@example.com",
		Email:    "a@example.com",
		Source:   "live",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		Auth:     auth,
	}
	out, saved, mutated, credChanged := upsertAccount(list, incoming)
	if saved.Lapsed == "" || out[0].Lapsed == "" {
		t.Fatalf("expected Lapsed preserved for unchanged host credentials, got %+v", saved)
	}
	if mutated || credChanged {
		t.Fatalf("unchanged expired credential must not mutate or fire credentialChanged (mutated=%v, credChanged=%v)", mutated, credChanged)
	}

	// Re-login with NEW auth clears Lapsed and marks credentialChanged=true
	incomingNew := incoming
	incomingNew.Auth = json.RawMessage(`{"tokens":{"access_token":"brand-new-tok","refresh_token":"rt-new"}}`)
	out2, saved2, mutated2, credChanged2 := upsertAccount(out, incomingNew)
	if saved2.Lapsed != "" || out2[0].Lapsed != "" {
		t.Fatalf("expected new auth to clear Lapsed, got %q", saved2.Lapsed)
	}
	if !mutated2 || !credChanged2 {
		t.Fatalf("expected mutated=true credChanged=true on new auth, got mutated=%v credChanged=%v", mutated2, credChanged2)
	}
}

func TestGeminiKimiMoonshotAndDeepSeekUnifiedProbes(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1internal:loadCodeAssist":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"cloudaicompanionProject": "proj-1",
				"currentTier":             map[string]any{"id": "standard", "name": "Gemini Standard"},
			})
		case "/v1internal:retrieveUserQuota":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"buckets": []map[string]any{
					{"modelId": "gemini-2.5-pro", "remainingFraction": 0.75},
				},
			})
		case "/coding/v1/usages":
			if r.Header.Get("Authorization") == "Bearer sk-moonshot-key" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			// Modern Kimi limits[] schema
			_ = json.NewEncoder(w).Encode(map[string]any{
				"limits": []map[string]any{
					{"window": map[string]any{"duration": 300, "timeUnit": "TIME_UNIT_MINUTE"}, "detail": map[string]any{"limit": 100, "used": 30}},
				},
			})
		case "/v1/users/me/balance":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{"available_balance": 42.5},
			})
		case "/user/balance":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"is_available": true,
				"balance_infos": []map[string]any{
					{"currency": "CNY", "total_balance": "15.00", "granted_balance": "5.00", "topped_up_balance": "10.00"},
					{"currency": "USD", "total_balance": "3.20", "granted_balance": "0.00", "topped_up_balance": "3.20"},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	m := NewManager(filepath.Join(tmp, "vault", "accounts.json"))
	m.allowKeychain = false
	m.geminiBaseURL = srv.URL
	m.kimiBaseURL = srv.URL + "/coding/v1"
	m.moonshotBaseURL = srv.URL
	m.deepseekBaseURL = srv.URL

	// 1. Gemini supports quota via shared Code Assist probe
	gemView, err := m.AddTokenAccount(ctx, AdapterGemini, `{"access_token":"gem-tok","refresh_token":"gem-ref"}`, "Gem")
	if err != nil {
		t.Fatal(err)
	}
	gemProbed, err := m.ProbeQuota(ctx, gemView.ID)
	if err != nil || gemProbed.Quota == nil || len(gemProbed.Quota.Windows) == 0 || gemProbed.Quota.Windows[0].UsedPercent != 25.0 {
		t.Fatalf("unexpected gemini quota: err=%v quota=%+v", err, gemProbed.Quota)
	}

	// 2. Kimi modern limits[] schema
	kimiView, err := m.AddTokenAccount(ctx, AdapterKimi, "sk-kimi-coding", "KimiCoding")
	if err != nil {
		t.Fatal(err)
	}
	kimiProbed, err := m.ProbeQuota(ctx, kimiView.ID)
	if err != nil || kimiProbed.Quota == nil || len(kimiProbed.Quota.Windows) == 0 || kimiProbed.Quota.Windows[0].UsedPercent != 30.0 {
		t.Fatalf("unexpected kimi modern quota: err=%v quota=%+v", err, kimiProbed.Quota)
	}

	// 3. Moonshot key does NOT get falsely marked Lapsed
	moonView, err := m.AddTokenAccount(ctx, AdapterKimi, "sk-moonshot-key", "Moonshot")
	if err != nil {
		t.Fatal(err)
	}
	moonProbed, err := m.ProbeQuota(ctx, moonView.ID)
	if err != nil || moonProbed.Lapsed != "" || moonProbed.Quota == nil || !strings.Contains(moonProbed.Quota.Balance, "42.50") {
		t.Fatalf("expected valid Moonshot balance without Lapsed, got err=%v lapsed=%q quota=%+v", err, moonProbed.Lapsed, moonProbed.Quota)
	}

	// 4. DeepSeek preserves both CNY + USD and splits topped-up / granted balances
	dshView, err := m.AddTokenAccount(ctx, AdapterDeepSeek, "sk-dsh-123456", "DSH")
	if err != nil {
		t.Fatal(err)
	}
	dshProbed, err := m.ProbeQuota(ctx, dshView.ID)
	if err != nil || dshProbed.Quota == nil || !strings.Contains(dshProbed.Quota.Balance, "¥15.00") || !strings.Contains(dshProbed.Quota.Balance, "$3.20") {
		t.Fatalf("expected multi-currency DeepSeek balance, got err=%v quota=%+v", err, dshProbed.Quota)
	}

	// 5. Verify LastQuota persists across Manager restart
	m2 := NewManager(filepath.Join(tmp, "vault", "accounts.json"))
	m2.allowKeychain = false
	m2.geminiHomeFn = func() string { return filepath.Join(tmp, "empty-gem") }
	m2.kimiHomeFn = func() string { return filepath.Join(tmp, "empty-kimi") }
	m2.dshHomeFn = func() string { return filepath.Join(tmp, "empty-dsh") }
	m2.codexHomeFn = func() string { return filepath.Join(tmp, "empty-codex") }
	m2.claudeDirFn = func() string { return filepath.Join(tmp, "empty-claude") }
	m2.grokHomeFn = func() string { return filepath.Join(tmp, "empty-grok") }
	m2.devinCredPathFn = func() string { return filepath.Join(tmp, "empty-devin") }
	m2.agyTokenPathFn = func() string { return filepath.Join(tmp, "empty-agy") }
	m2.opencodeAuthPathFn = func() string { return filepath.Join(tmp, "empty-oc") }
	m2.piAgentDirFn = func() string { return filepath.Join(tmp, "empty-pi") }
	snap := m2.List(ctx)
	foundGemQuota := false
	for _, a := range snap.Accounts {
		if a.ID == gemView.ID && a.Quota != nil && len(a.Quota.Windows) > 0 {
			foundGemQuota = true
		}
	}
	if !foundGemQuota {
		t.Fatalf("expected persisted LastQuota to survive Manager restart")
	}
}

func TestAntigravityModelGroupAutoSwitchScoping(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()
	future := now.Add(3 * time.Hour)
	q := AccountQuota{
		Windows: []QuotaWindow{
			{Name: "5 小时", Group: "Gemini Models", UsedPercent: 100.0, ResetsAt: &future},
			{Name: "5 小时", Group: "Claude and GPT models", UsedPercent: 10.0, ResetsAt: &future},
		},
	}
	if !isQuotaExhaustedForModel(q, now, "gemini-4-neon") {
		t.Fatalf("expected Gemini model exhausted when Gemini Models group is at 100%%")
	}
	if isQuotaExhaustedForModel(q, now, "claude-opus-5-5") {
		t.Fatalf("expected Claude model NOT exhausted when Claude and GPT models group is at 10%%")
	}
	_ = os.ErrNotExist
}

func TestClaudePassiveHostOnlyAndRateLimitKeepsTimestamp(t *testing.T) {
	t.Parallel()
	m, _, dir, _ := newIsolatedTestManager(t)
	ctx := context.Background()
	if err := os.WriteFile(filepath.Join(dir, ".credentials.json"), []byte(`{"claudeAiOauth":{"accessToken":"cl-access-1","refreshToken":"cl-ref-1","expiresAt":4102444800000}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(m.claudeProfilePathFn(), []byte(`{"oauthAccount":{"emailAddress":"me@example.com"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	host := m.List(ctx).Accounts[0]
	standby, err := m.AddClaudeSetupToken(ctx, "sk-ant-oat01-AbCdEfGh1234567890", "standby")
	if err != nil {
		t.Fatal(err)
	}
	observe := m.BindClaudeRateLimit(ctx)
	if observe == nil {
		t.Fatal("missing host observer")
	}
	observe(clowderruntime.ClaudeRateLimitInfo{RateLimitType: "five_hour", Utilization: 0.32})
	active := true
	observe(clowderruntime.ClaudeRateLimitInfo{IsUsingOverage: &active})
	for _, a := range m.Snapshot().Accounts {
		if a.ID == host.ID && (a.Quota == nil || len(a.Quota.Windows) != 2 || a.Quota.Windows[1].Display == "") {
			t.Fatal("overage not visible")
		}
	}
	active = false
	observe(clowderruntime.ClaudeRateLimitInfo{IsUsingOverage: &active})
	var stamp *time.Time
	for _, a := range m.Snapshot().Accounts {
		if a.ID == standby.ID && a.Quota != nil && len(a.Quota.Windows) > 0 {
			t.Fatal("standby received host event")
		}
		if a.ID == host.ID && a.Quota != nil && len(a.Quota.Windows) == 1 && a.Quota.Windows[0].UsedPercent == 32 {
			stamp = a.Quota.ReadAt
		}
	}
	if stamp == nil {
		t.Fatal("missing host reading")
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusTooManyRequests) }))
	defer srv.Close()
	m.claudeBaseURL = srv.URL
	a, err := m.ProbeQuota(ctx, host.ID)
	if err != nil || a.Quota == nil || a.Quota.Error == "" || a.Quota.ReadAt == nil || !a.Quota.ReadAt.Equal(*stamp) || len(a.Quota.Windows) != 1 || a.Quota.Windows[0].UsedPercent != 32 {
		t.Fatalf("lost last reading: %+v %v", a.Quota, err)
	}
	if err := os.WriteFile(m.claudeProfilePathFn(), []byte(`{"oauthAccount":{"emailAddress":"other@example.com"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	next := m.ListFresh(ctx)
	var switched string
	for _, a := range next.Accounts {
		if a.Adapter == AdapterClaude && a.Active {
			switched = a.ID
		}
	}
	if switched == "" || switched == host.ID {
		t.Fatal("expected new host")
	}
	observe(clowderruntime.ClaudeRateLimitInfo{RateLimitType: "five_hour", Utilization: 0.88})
	for _, a := range m.Snapshot().Accounts {
		if a.Quota != nil {
			for _, w := range a.Quota.Windows {
				if w.UsedPercent == 88 {
					t.Fatal("late event crossed a switch")
				}
			}
		}
	}
}

func TestQuotaEnvironmentFallback(t *testing.T) {
	m, _, _, _ := newIsolatedTestManager(t)
	t.Setenv("DEEPSEEK_API_KEY", "ds-test")
	t.Setenv("KIMI_API_KEY", "")
	t.Setenv("MOONSHOT_API_KEY", "moon-test")
	found := map[string]bool{}
	for _, a := range m.List(context.Background()).Accounts {
		found[a.Adapter] = a.Active
	}
	if !found[AdapterDeepSeek] || !found[AdapterKimi] {
		t.Fatalf("missing environment accounts: %v", found)
	}
}

func TestCodexQuota401PersistsRotatedCredentials(t *testing.T) {
	t.Parallel()
	m, home, _, _ := newIsolatedTestManager(t)
	path := filepath.Join(home, "auth.json")
	if err := os.WriteFile(path, makeCodexAuthJSON("test@example.com", "pro", "acct", "old", "original"), 0600); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/token":
			_, _ = w.Write([]byte(`{"access_token":"new","refresh_token":"rotated"}`))
		case r.Header.Get("Authorization") == "Bearer new":
			_, _ = w.Write([]byte(`{"plan_type":"pro","rate_limit":{"primary_window":{"used_percent":15,"limit_window_seconds":18000,"reset_after_seconds":3600}}}`))
		default:
			w.WriteHeader(http.StatusUnauthorized)
		}
	}))
	defer srv.Close()
	m.codexBaseURL = srv.URL
	m.codexTokenURL = srv.URL + "/token"
	ctx := context.Background()
	for _, a := range m.List(ctx).Accounts {
		if a.Adapter != AdapterCodex {
			continue
		}
		v, err := m.ProbeQuota(ctx, a.ID)
		if err != nil || v.Quota == nil || len(v.Quota.Windows) == 0 || v.Quota.Windows[0].UsedPercent != 15 {
			t.Fatalf("refresh failed: %+v %v", v.Quota, err)
		}
		for _, file := range []string{path, filepath.Join(filepath.Dir(home), "accounts.json")} {
			b, err := os.ReadFile(file)
			if err != nil || !strings.Contains(string(b), "rotated") {
				t.Fatalf("rotation missing from %s: %v", file, err)
			}
		}
		return
	}
	t.Fatal("missing Codex account")
}

func TestClaudeEnterpriseUsageBased(t *testing.T) {
	t.Parallel()
	for _, profile := range []string{`{"seatTier":"enterprise_usage_based"}`, `{"billingType":"usage_based"}`} {
		m, _, _, _ := newIsolatedTestManager(t)
		m.claudeBaseURL = "http://127.0.0.1:0"
		q, lapsed := (claudeDriver{}).ProbeQuota(context.Background(), m, Account{Auth: json.RawMessage(`{"claudeAiOauth":{"accessToken":"enterprise"}}`), Profile: json.RawMessage(profile)}, true, time.Now())
		if lapsed || q.Error != "" || len(q.Windows) != 1 || q.Windows[0].Display == "" {
			t.Fatalf("usage-based account: %+v", q)
		}
	}
}

func TestGrokQuota401Refresh(t *testing.T) {
	m, _, _, _ := newIsolatedTestManager(t)
	dir := t.TempDir()
	m.grokHomeFn = func() string { return dir }
	t.Setenv("GROK_BIN_DIR", dir)
	for _, name := range []string{"grok", "grok.exe"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("stub"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(dir, "auth.json")
	original := []byte(`{"https://auth.x.ai::cid":{"key":"stale-tok","email":"g@x.ai"}}`)
	if err := os.WriteFile(path, original, 0600); err != nil {
		t.Fatal(err)
	}
	m.runCmdFn = func(ctx context.Context, dir string, env []string, name string, args ...string) ([]byte, []byte, error) {
		if len(args) == 0 || args[0] != "models" {
			return nil, nil, os.ErrNotExist
		}
		return nil, nil, os.WriteFile(path, []byte(`{"https://auth.x.ai::cid":{"key":"fresh-tok","email":"g@x.ai"}}`), 0600)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer fresh-tok" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"config": map[string]any{"currentPeriod": map[string]any{"type": "USAGE_PERIOD_TYPE_WEEKLY", "end": time.Now().Add(48 * time.Hour).UTC().Format(time.RFC3339)}, "creditUsagePercent": 22.5}})
	}))
	defer srv.Close()
	m.grokBaseURL = srv.URL
	q, lapsed := (grokDriver{}).ProbeQuota(context.Background(), m, Account{Auth: original}, true, time.Now())
	if lapsed || q.Error != "" || len(q.Windows) == 0 || q.Windows[0].UsedPercent != 22.5 || !strings.Contains(string(q.UpdatedAuth), "fresh-tok") {
		t.Fatalf("failed to refresh: %+v", q.Windows)
	}
}

func TestInactiveCLIQuotaRequiresIsolation(t *testing.T) {
	m, _, _, _ := newIsolatedTestManager(t)
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	t.Setenv("XAI_API_KEY", "host")
	for _, name := range []string{"devin", "devin.exe", "grok", "grok.exe"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("stub"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	m.runCmdFn = func(_ context.Context, _ string, env []string, name string, _ ...string) ([]byte, []byte, error) {
		if strings.Contains(name, "devin") || strings.Contains(strings.Join(env, "\n"), "XAI_API_KEY=host") {
			t.Errorf("host fallback %s", name)
		}
		return []byte(`{"windows":[{"used_percent":1}]}`), nil, nil
	}
	m.devinLiveSwapForTest = true
	probeDevinStatusCLI(t.Context(), m, devinStoredAuth{CredentialsTOML: "token='fake'"}, false, time.Now())
	acc := Account{Auth: json.RawMessage(`{}`)}
	if _, ok := probeGrokUsageCLI(t.Context(), m, acc, false, time.Now()); !ok {
		t.Fatal("isolated grok failed")
	}
	for _, key := range []string{"TMPDIR", "TMP", "TEMP"} {
		t.Setenv(key, filepath.Join(dir, "missing"))
	}
	if _, ok := probeGrokUsageCLI(t.Context(), m, acc, false, time.Now()); ok {
		t.Error("probe ran without temp directory")
	}
}

func TestBatchRetainsRawHistoryAndResetsElapsedViews(t *testing.T) {
	t.Parallel()
	m, _, _, _ := newIsolatedTestManager(t)
	ctx := context.Background()
	var ids []string
	for _, name := range []string{"first", "second"} {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "auth.json"), makeCodexAuthJSON(name+"@example.com", "pro", name, name, ""), 0600); err != nil {
			t.Fatal(err)
		}
		a, err := m.ImportFromIsolatedDir(ctx, AdapterCodex, dir, name)
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, a.ID)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"plan_type":"pro","rate_limit":{"primary_window":{"used_percent":83,"limit_window_seconds":18000,"reset_at":1600000000}}}`))
	}))
	defer srv.Close()
	m.codexBaseURL = srv.URL
	updates := make(chan []AccountView, 2)
	m.SetQuotaObserver(func(_ context.Context, batch []AccountView) { updates <- batch })
	m.ProbeBatch(ctx, ids, true, 0)
	select {
	case batch := <-updates:
		if len(batch) != 2 {
			t.Fatalf("incomplete update: %d accounts", len(batch))
		}
		for _, a := range batch {
			if a.Quota == nil || len(a.Quota.Windows) != 1 || a.Quota.Windows[0].UsedPercent != 83 {
				t.Fatalf("missing raw history sample: %+v", a.Quota)
			}
		}
	default:
		t.Fatal("missing batch update")
	}
	snap := m.Snapshot()
	for _, id := range ids {
		found := false
		for _, a := range snap.Accounts {
			if a.ID != id {
				continue
			}
			found = true
			if a.Quota == nil || len(a.Quota.Windows) != 1 || a.Quota.Windows[0].UsedPercent != 0 || a.Quota.Windows[0].ResetsAt != nil {
				t.Fatalf("elapsed window: %+v", a.Quota)
			}
		}
		if !found {
			t.Fatalf("missing account %s", id)
		}
	}
}

func TestManagerCloseCancelsDetachedQuotaProbeAndPreventsVaultRecreate(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	vaultDir := filepath.Join(tmp, "vault")
	vaultPath := filepath.Join(vaultDir, "accounts.json")

	probeStarted := make(chan struct{}, 1)
	probeCanceled := make(chan struct{}, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case probeStarted <- struct{}{}:
		default:
		}
		<-r.Context().Done()
		select {
		case probeCanceled <- struct{}{}:
		default:
		}
	}))
	defer srv.Close()

	m := NewManager(vaultPath)
	m.allowKeychain = false
	m.claudeBaseURL = srv.URL
	m.mu.Lock()
	v := m.readVaultLocked()
	v.Accounts = []Account{{
		ID:       "claude-bg",
		Adapter:  AdapterClaude,
		User:     "bg@example.com",
		Email:    "bg@example.com",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		Auth:     json.RawMessage(`{"claudeAiOauth":{"accessToken":"sk-ant-oat01-bg","refreshToken":"rt-bg"}}`),
	}}
	if err := m.writeVaultLocked(v); err != nil {
		m.mu.Unlock()
		t.Fatalf("seed vault: %v", err)
	}
	m.mu.Unlock()

	reqCtx, reqCancel := context.WithCancel(context.Background())
	reqDone := make(chan error, 1)
	go func() {
		_, err := m.ProbeQuota(reqCtx, "claude-bg")
		reqDone <- err
	}()

	select {
	case <-probeStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("quota probe never started")
	}

	// Simulate caller canceling its request before manager shutdown (e.g. QuotaService.Close).
	reqCancel()
	select {
	case err := <-reqDone:
		if err == nil {
			t.Fatal("expected caller ProbeQuota to fail after request cancellation")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("caller ProbeQuota did not return on cancellation")
	}

	// Close must cancel the detached probe and wait for it to finish.
	closeDone := make(chan struct{})
	go func() {
		m.Close()
		close(closeDone)
	}()
	select {
	case <-probeCanceled:
	case <-time.After(3 * time.Second):
		t.Fatal("Manager.Close did not cancel detached quota probe")
	}
	select {
	case <-closeDone:
	case <-time.After(3 * time.Second):
		t.Fatal("Manager.Close did not finish draining detached quota probe")
	}

	// Removing vaultDir afterwards must stay removed (no stray goroutine recreating accounts.json).
	if err := os.RemoveAll(vaultDir); err != nil {
		t.Fatalf("remove vaultDir: %v", err)
	}
	time.Sleep(50 * time.Millisecond)
	if _, err := os.Stat(vaultDir); !os.IsNotExist(err) {
		t.Fatalf("vaultDir unexpectedly recreated after Manager.Close: %v", err)
	}
}

func TestSelectPreferredClaudeOAuth(t *testing.T) {
	t.Parallel()
	oauth := func(tok string, exp int64) []byte {
		b, _ := json.Marshal(map[string]any{
			"claudeAiOauth": map[string]any{
				"accessToken":  tok,
				"refreshToken": "rt-" + tok,
				"expiresAt":    exp,
			},
		})
		return b
	}
	cases := []struct {
		name    string
		file    []byte
		kc      []byte
		wantTok string
	}{
		{"keychain fresher than stale file", oauth("file-old", 1700000000000), oauth("kc-new", 1800000000000), "kc-new"},
		{"file fresher than keychain", oauth("file-new", 1900000000000), oauth("kc-old", 1800000000000), "file-new"},
		{"equal expiry prefers keychain", oauth("file-eq", 1800000000000), oauth("kc-eq", 1800000000000), "kc-eq"},
		{"invalid file falls back to valid keychain", []byte("{}"), oauth("kc-valid", 1800000000000), "kc-valid"},
		{"invalid keychain falls back to valid file", oauth("file-valid", 1800000000000), []byte("not-json"), "file-valid"},
		{"seconds normalized against millis", oauth("file-sec", 1700000000), oauth("kc-ms", 1800000000000), "kc-ms"},
		{"only file", oauth("file-only", 1800000000000), nil, "file-only"},
		{"only keychain", nil, oauth("kc-only", 1800000000000), "kc-only"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := selectPreferredClaudeOAuth(tc.file, tc.kc)
			if !strings.Contains(string(got), tc.wantTok) {
				t.Fatalf("selectPreferredClaudeOAuth() = %s, want token %q", string(got), tc.wantTok)
			}
		})
	}
}

func TestClaudeLapsedRecoveryViaRateLimitProbeAllAndKeychain(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, _, claudeDir, _ := newIsolatedTestManager(t)

	staleAuth := `{"claudeAiOauth":{"accessToken":"tok-stale","refreshToken":"rt-stale","expiresAt":1700000000000}}`
	freshAuth := `{"claudeAiOauth":{"accessToken":"tok-fresh","refreshToken":"rt-fresh","expiresAt":4102444800000}}`
	if err := os.WriteFile(filepath.Join(claudeDir, ".credentials.json"), []byte(staleAuth), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(m.claudeProfilePathFn(), []byte(`{"oauthAccount":{"emailAddress":"selfheal@example.com"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	var probedTokens []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tok := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		probedTokens = append(probedTokens, tok)
		if tok == "tok-fresh" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"five_hour": map[string]any{"utilization": 12.0, "resets_at": time.Now().Add(time.Hour).UTC().Format(time.RFC3339)},
			})
			return
		}
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer srv.Close()
	m.claudeBaseURL = srv.URL
	m.claudeTokenURL = srv.URL + "/oauth/token"

	host := m.List(ctx).Accounts[0]
	// Seed an inactive lapsed account to ensure ProbeAll skips inactive lapsed entries.
	m.mu.Lock()
	v := m.readVaultLocked()
	v.Accounts[0].Lapsed = "登录态已过期，请重新登录"
	v.Accounts = append(v.Accounts, Account{
		ID: "claude-inactive-lapsed", Adapter: AdapterClaude, User: "dead@example.com",
		Lapsed: "登录态已过期，请重新登录", InPool: true,
		Auth: json.RawMessage(`{"claudeAiOauth":{"accessToken":"tok-dead","refreshToken":"rt-dead","expiresAt":1600000000000}}`),
	})
	_ = m.writeVaultLocked(v)
	m.mu.Unlock()

	// 1. Passive rate_limit_event clears Lapsed and syncs rotated host credentials.
	observe := m.BindClaudeRateLimit(ctx)
	if observe == nil {
		t.Fatal("missing rate limit observer")
	}
	if err := os.WriteFile(filepath.Join(claudeDir, ".credentials.json"), []byte(freshAuth), 0o600); err != nil {
		t.Fatal(err)
	}
	observe(clowderruntime.ClaudeRateLimitInfo{RateLimitType: "five_hour", Utilization: 0.25})
	m.mu.Lock()
	vAfterRL := m.readVaultLocked()
	m.mu.Unlock()
	if vAfterRL.Accounts[0].Lapsed != "" || !strings.Contains(string(vAfterRL.Accounts[0].Auth), "tok-fresh") {
		t.Fatalf("expected observeClaudeRateLimit to clear Lapsed & sync fresh auth, got lapsed=%q auth=%s", vAfterRL.Accounts[0].Lapsed, string(vAfterRL.Accounts[0].Auth))
	}

	// 2. Manual ProbeAll re-probes active lapsed account (recovering it) while skipping inactive lapsed accounts.
	m.mu.Lock()
	v2 := m.readVaultLocked()
	v2.Accounts[0].Lapsed = "登录态已过期，请重新登录"
	_ = m.writeVaultLocked(v2)
	m.mu.Unlock()

	snap := m.ProbeAll(ctx)
	for _, a := range snap.Accounts {
		if a.ID == host.ID && a.Lapsed != "" {
			t.Fatalf("expected ProbeAll to re-probe and recover active account, still lapsed=%q", a.Lapsed)
		}
		if a.ID == "claude-inactive-lapsed" && a.Lapsed == "" {
			t.Fatalf("expected inactive lapsed account to stay lapsed")
		}
	}
	for _, tok := range probedTokens {
		if tok == "tok-dead" {
			t.Fatalf("ProbeAll should skip inactive lapsed account, probed tokens=%v", probedTokens)
		}
	}

	// 3. On macOS, fresher Keychain token overrides stale .credentials.json and isolates custom CLAUDE_CONFIG_DIR.
	if runtime.GOOS == "darwin" {
		if err := os.WriteFile(filepath.Join(claudeDir, ".credentials.json"), []byte(staleAuth), 0o600); err != nil {
			t.Fatal(err)
		}
		m.allowKeychain = true
		m.runCmdFn = func(_ context.Context, _ string, _ []string, name string, args ...string) ([]byte, []byte, error) {
			if name == "security" && len(args) >= 3 && args[0] == "find-generic-password" && args[1] == "-s" && args[2] == "Claude Code-credentials" {
				return []byte(freshAuth), nil, nil
			}
			return nil, nil, errors.New("not found")
		}
		m.mu.Lock()
		v3 := m.readVaultLocked()
		v3.Accounts[0].Auth = json.RawMessage(staleAuth)
		v3.Accounts[0].Lapsed = "登录态已过期，请重新登录"
		_ = m.writeVaultLocked(v3)
		m.mu.Unlock()

		refreshed := m.ListFresh(ctx)
		for _, a := range refreshed.Accounts {
			if a.ID == host.ID && a.Lapsed != "" {
				t.Fatalf("expected fresher macOS Keychain credential to beat stale .credentials.json and clear Lapsed, got %q", a.Lapsed)
			}
		}
		// Custom dir must query its hashed service instead of default "Claude Code-credentials".
		customDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(customDir, ".credentials.json"), []byte(staleAuth), 0o600); err != nil {
			t.Fatal(err)
		}
		gotAuth, _, ok := m.readClaudeOAuthLive(ctx, customDir, true)
		if !ok || !strings.Contains(string(gotAuth), "tok-stale") {
			t.Fatalf("expected customDir to stay isolated from default Keychain, got ok=%v auth=%s", ok, string(gotAuth))
		}
	}
}
