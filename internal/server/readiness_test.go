package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestEvaluateAgentsReadinessAndRoutingIsolation(t *testing.T) {
	isolateAccountsTestEnv(t)
	ctx := context.Background()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "readiness.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	// Seed 4 agents:
	// - claude: installed + logged_in -> ready
	// - codex: installed + unknown -> conservatively ready
	// - deepseek: installed + logged_out (missing API key) -> runtimeUnavailable
	// - grok: not installed -> runtimeUnavailable
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "claude", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "codex", Available: true},
		{ID: "deepseek", Name: "DeepSeek", DisplayName: "DeepSeek", Adapter: "deepseek", Available: true},
		{ID: "grok", Name: "Grok", DisplayName: "Grok", Adapter: "grok", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	acctMgr := newTestAccountsManager(filepath.Join(t.TempDir(), "accounts.json"))
	srv.SetAccountsManager(acctMgr)

	// Add an independent API key for a second DeepSeek member to verify bound-account override.
	dshAcc, err := acctMgr.AddTokenAccount(ctx, accounts.AdapterDeepSeek, "sk-bound-dsh-valid-9999", "Bound DSH")
	if err != nil {
		t.Fatalf("AddTokenAccount: %v", err)
	}
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "deepseek-bound", Name: "DSHBound", DisplayName: "DSHBound",
		Adapter: "deepseek", AccountID: dshAcc.ID, Available: true,
	}); err != nil {
		t.Fatal(err)
	}

	// Inject deterministic harness detection snapshot.
	srv.harnessState.mu.Lock()
	srv.harnessState.cache = []runtime.DetectedHarness{
		{ID: "claude", Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
		{ID: "codex", Installed: true, AuthStatus: runtime.AuthStateUnknown},
		{ID: "deepseek", Installed: true, AuthStatus: runtime.AuthStateLoggedOut, AuthDetail: "未配置 DEEPSEEK_API_KEY"},
		{ID: "grok", Installed: false},
	}
	srv.harnessState.mu.Unlock()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	resp, err := http.Get(ts.URL + "/api/v1/agents")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()

	var out struct {
		Agents []store.Agent `json:"agents"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	byID := map[string]store.Agent{}
	for _, a := range out.Agents {
		byID[a.ID] = a
	}

	if byID["claude"].RuntimeUnavailable {
		t.Fatalf("logged_in claude should be ready, got %+v", byID["claude"])
	}
	if byID["codex"].RuntimeUnavailable {
		t.Fatalf("unknown codex should be conservatively ready, got %+v", byID["codex"])
	}
	if !byID["deepseek"].RuntimeUnavailable || !strings.Contains(byID["deepseek"].RuntimeUnavailableReason, "DEEPSEEK_API_KEY") {
		t.Fatalf("logged_out deepseek should be runtimeUnavailable with detail, got %+v", byID["deepseek"])
	}
	if !byID["deepseek"].Available {
		t.Fatalf("user Available flag must not be mutated for deepseek")
	}
	if !byID["grok"].RuntimeUnavailable || byID["grok"].RuntimeUnavailableReason != "CLI 未安装" {
		t.Fatalf("uninstalled grok should be runtimeUnavailable, got %+v", byID["grok"])
	}
	if byID["deepseek-bound"].RuntimeUnavailable {
		t.Fatalf("agent with valid explicit bound account should remain ready even if default host CLI is logged_out, got %+v", byID["deepseek-bound"])
	}

	// Engine routing & @all must exclude runtime-unavailable agents.
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Readiness routing"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	dec, err := eng.PreviewRouting(ctx, tp.ID, "@all 大家看一下")
	if err != nil {
		t.Fatalf("PreviewRouting: %v", err)
	}
	gotTargets := strings.Join(dec.TargetAgentIDs, ",")
	if strings.Contains(gotTargets, "grok") || strings.Contains(","+gotTargets+",", ",deepseek,") {
		t.Fatalf("@all must exclude runtimeUnavailable deepseek & grok, got %v", dec.TargetAgentIDs)
	}
	if !strings.Contains(gotTargets, "claude") || !strings.Contains(gotTargets, "codex") || !strings.Contains(gotTargets, "deepseek-bound") {
		t.Fatalf("@all should retain ready agents, got %v", dec.TargetAgentIDs)
	}

	// Runtime auth failure hook hides an otherwise ready agent until cleared.
	srv.ReportAgentAuthFailure(byID["claude"], "未配置有效 API Key")
	afterFail, err := srv.listResolvedAgents(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, a := range afterFail {
		if a.ID == "claude" && (!a.RuntimeUnavailable || a.RuntimeUnavailableReason != "未配置有效 API Key") {
			t.Fatalf("expected claude to be runtimeUnavailable after auth failure, got %+v", a)
		}
	}
	srv.ClearAgentAuthFailure(byID["claude"])
	afterClear, err := srv.listResolvedAgents(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, a := range afterClear {
		if a.ID == "claude" && a.RuntimeUnavailable {
			t.Fatalf("expected claude to recover after ClearAgentAuthFailure, got %+v", a)
		}
	}

	srv.harnessState.mu.Lock()
	srv.harnessState.cache = []runtime.DetectedHarness{{ID: "deepseek", Installed: true, AuthStatus: runtime.AuthStateLoggedIn}}
	srv.harnessState.mu.Unlock()
	a := store.Agent{ID: "local", Adapter: "deepseek", Model: `["local","a"]`}
	b := store.Agent{ID: "remote", Adapter: "deepseek", Model: `["remote","b"]`}
	srv.ReportAgentAuthFailure(a, "expired")
	agents := srv.EvaluateAgentsReadiness(ctx, []store.Agent{a, b})
	if !agents[0].RuntimeUnavailable || agents[1].RuntimeUnavailable {
		t.Fatalf("DSH failure leaked: %+v", agents)
	}
	srv.ClearAdapterAuthFailures("deepseek")
	if srv.EvaluateAgentsReadiness(ctx, []store.Agent{a})[0].RuntimeUnavailable {
		t.Fatal("DSH failure not cleared")
	}
}

func TestEvaluateAgentsQuotaExhaustionAwareness(t *testing.T) {
	t.Parallel()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "quota-readiness.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	vaultPath := filepath.Join(t.TempDir(), "accounts.json")
	probeReadAt := time.Now().UTC().Add(-2 * time.Minute)
	claudeResetAt := time.Now().UTC().Add(4 * time.Hour).Truncate(time.Second)
	claudeOnlyExhausted := &accounts.AccountQuota{
		ReadAt: &probeReadAt,
		Windows: []accounts.QuotaWindow{
			{Name: "5 小时", Group: "Gemini Models", UsedPercent: 1.1, ResetsAt: &claudeResetAt},
			{Name: "5 小时", Group: "Claude and GPT models", UsedPercent: 100, ResetsAt: &claudeResetAt},
		},
	}
	rawVault, err := json.Marshal(accounts.VaultFile{
		Accounts: []accounts.Account{
			{ID: "acc-feng", Adapter: accounts.AdapterAntigravity, User: "feng@example.com", InPool: true},
			{ID: "acc-banban", Adapter: accounts.AdapterAntigravity, User: "banban@example.com", InPool: true, LastQuota: claudeOnlyExhausted},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(vaultPath, rawVault, 0o600); err != nil {
		t.Fatal(err)
	}
	mgr := newTestAccountsManager(vaultPath)
	defer mgr.Close()
	srv.SetAccountsManager(mgr)

	ctx := context.Background()
	srv.harnessState.mu.Lock()
	srv.harnessState.cache = []runtime.DetectedHarness{
		{ID: "antigravity", Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
	}
	srv.harnessState.mu.Unlock()

	feng := store.Agent{ID: "fb14f044", Name: "feng", DisplayName: "斑斑·丰", Adapter: "antigravity", AccountID: "acc-feng", Model: "gemini-4-neon", Available: true}
	fengDefault := store.Agent{ID: "agy-feng-def", Name: "feng-def", DisplayName: "默认丰", Adapter: "antigravity", AccountID: "acc-feng", Model: "", Available: true}
	banban := store.Agent{ID: "antigravity", Name: "banban", DisplayName: "斑斑", Adapter: "antigravity", AccountID: "acc-banban", Model: "gemini-4-neon", Available: true}
	banbanDefault := store.Agent{ID: "agy-banban-def", Name: "banban-def", DisplayName: "默认斑", Adapter: "antigravity", AccountID: "acc-banban", Model: "", Available: true}
	banbanClaude := store.Agent{ID: "agy-banban-claude", Name: "banban-claude", DisplayName: "克斑", Adapter: "antigravity", AccountID: "acc-banban", Model: "claude-opus-5-5", Available: true}
	xianxian := store.Agent{ID: "8183ad15", Name: "xianxian", DisplayName: "宪宪", Adapter: "antigravity", AccountID: "acc-feng", Model: "claude-opus-5-5", Available: true}

	// Runtime quota exhaustion marks matching (adapter, accountID, modelGroup) members including default-model Gemini
	// and keeps RuntimeUnavailable=false so humans can still explicitly @mention them.
	srv.ReportAgentQuotaExhausted(feng, "quota exceeded")
	evaluated := srv.EvaluateAgentsReadiness(ctx, []store.Agent{feng, banban, xianxian, fengDefault, banbanDefault, banbanClaude})
	if !evaluated[0].QuotaExhausted || evaluated[0].RuntimeUnavailable || evaluated[0].QuotaExhaustedReason == "" {
		t.Fatalf("expected feng to be QuotaExhausted=true & RuntimeUnavailable=false, got %+v", evaluated[0])
	}
	if evaluated[1].QuotaExhausted || evaluated[4].QuotaExhausted {
		t.Fatalf("different bound account with healthy Gemini pool (explicit & default model) must not be marked exhausted: %+v / %+v", evaluated[1], evaluated[4])
	}
	if evaluated[2].QuotaExhausted {
		t.Fatalf("different model group on same Antigravity account (xianxian claude) must not be marked exhausted: %+v", evaluated[2])
	}
	if !evaluated[3].QuotaExhausted {
		t.Fatalf("default-model Antigravity member on same account must share Gemini runtime cooldown with explicit Gemini member")
	}
	if !evaluated[5].QuotaExhausted || evaluated[5].QuotaResetAt == nil || !evaluated[5].QuotaResetAt.Equal(claudeResetAt) {
		t.Fatalf("explicit Claude member on exhausted Claude/GPT pool must be exhausted with resetAt=%v, got %+v", claudeResetAt, evaluated[5])
	}

	// Live DetectedHarness.DefaultModel (including aliased ResolvedModel) overrides fallback pool scoping.
	for _, tc := range []struct {
		defaultModel string
		model        string
		opts         []runtime.ModelOption
		wantEx       bool
	}{
		{"gemini-4-neon", "", nil, false},
		{"claude-opus-5-5", "", nil, true},
		{"default-alias", "", []runtime.ModelOption{{ID: "default-alias", ResolvedModel: "claude-opus-5-5"}}, true},
		{"default-alias", "", []runtime.ModelOption{{ID: "default-alias", ResolvedModel: "gemini-4-neon"}}, false},
		{"gemini-4-neon", "opus-alias", []runtime.ModelOption{{ID: "opus-alias", ResolvedModel: "claude-opus-5-5"}}, true},
		{"claude-opus-5-5", "gem-alias", []runtime.ModelOption{{ID: "gem-alias", ResolvedModel: "gemini-4-neon"}}, false},
	} {
		srv.harnessState.mu.Lock()
		srv.harnessState.cache = []runtime.DetectedHarness{
			{ID: "antigravity", Installed: true, AuthStatus: runtime.AuthStateLoggedIn, DefaultModel: tc.defaultModel, ModelOptions: tc.opts},
		}
		srv.harnessState.mu.Unlock()
		ag := banbanDefault
		ag.Model = tc.model
		got := srv.EvaluateAgentsReadiness(ctx, []store.Agent{ag})[0]
		if got.QuotaExhausted != tc.wantEx {
			t.Fatalf("defaultModel=%q model=%q: got QuotaExhausted=%v, want %v (%+v)", tc.defaultModel, tc.model, got.QuotaExhausted, tc.wantEx, got)
		}
	}

	// Runtime cooldown for default-model Gemini must NOT borrow Claude pool's resetAt and must clear on fresh Gemini-healthy reconcile.
	srvRec := &Server{}
	srvRec.accounts.Store(mgr)
	srvRec.harnessState.cache = []runtime.DetectedHarness{
		{ID: "antigravity", Installed: true, AuthStatus: runtime.AuthStateLoggedIn, DefaultModel: "gemini-4-neon"},
	}
	srvRec.ReportAgentQuotaExhausted(banbanDefault, "quota exceeded")
	if got := srvRec.EvaluateAgentsReadiness(ctx, []store.Agent{banbanDefault})[0]; !got.QuotaExhausted || (got.QuotaResetAt != nil && got.QuotaResetAt.Equal(claudeResetAt)) {
		t.Fatalf("default-model runtime cooldown must not borrow Claude pool resetAt=%v, got %+v", claudeResetAt, got)
	}
	freshReadAt := time.Now().UTC().Add(time.Second)
	freshQuota := &accounts.AccountQuota{ReadAt: &freshReadAt, Windows: claudeOnlyExhausted.Windows}
	freshVaultPath := filepath.Join(t.TempDir(), "accounts-fresh.json")
	freshVault, _ := json.Marshal(accounts.VaultFile{
		Accounts: []accounts.Account{
			{ID: "acc-banban", Adapter: accounts.AdapterAntigravity, User: "banban@example.com", InPool: true, LastQuota: freshQuota},
		},
	})
	_ = os.WriteFile(freshVaultPath, freshVault, 0o600)
	mgrFresh := newTestAccountsManager(freshVaultPath)
	defer mgrFresh.Close()
	srvRec.accounts.Store(mgrFresh)
	srvRec.ReconcileQuotaObserverUpdates(ctx, []accounts.AccountView{{ID: "acc-banban", Adapter: accounts.AdapterAntigravity, Quota: freshQuota}})
	if got := srvRec.EvaluateAgentsReadiness(ctx, []store.Agent{banbanDefault})[0]; got.QuotaExhausted {
		t.Fatalf("fresh Gemini-healthy probe must clear default-model runtime cooldown even while Claude/GPT pool stays 100%%, got %+v", got)
	}

	// A successful turn clears the runtime quota exhaustion immediately.
	srv.ClearAgentQuotaExhausted(feng)
	afterClear := srv.EvaluateAgentsReadiness(ctx, []store.Agent{feng, fengDefault})
	if afterClear[0].QuotaExhausted || afterClear[1].QuotaExhausted {
		t.Fatalf("expected feng & default-model sibling quota exhaustion cleared after ClearAgentQuotaExhausted")
	}

	// Reason formatting includes reset time when provided.
	now := time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)
	reset := now.Add(90 * time.Minute)
	if got := formatQuotaExhaustedReason("zh-CN", &reset, now); !strings.Contains(got, "恢复") {
		t.Fatalf("expected Chinese reset hint, got %q", got)
	}
	if got := formatQuotaExhaustedReason("en", &reset, now); !strings.Contains(got, "resets") {
		t.Fatalf("expected English reset hint, got %q", got)
	}
}

func TestProbeLessAdapterUsesShortProgressiveCooldownAndAutoExpires(t *testing.T) {
	isolateAccountsTestEnv(t)
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "probeless-quota.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	// Register a delegated plugin CLI harness (no quota probe API)
	// and restore plugin registries on cleanup so sibling tests stay isolated.
	runtime.RegisterPluginSpecs([]runtime.AdapterSpec{
		{ID: "delegated-plugin", Label: "DelegatedPlugin", Binary: "delegated-cli"},
	})
	accounts.RegisterPluginDrivers([]accounts.AccountDriver{
		accounts.NewPluginDriver(accounts.PluginDriverConfig{
			ID:                 "delegated-plugin",
			AccountKind:        "account",
			SupportsQuota:      false,
			SupportsAutoSwitch: true,
		}),
	})
	t.Cleanup(func() {
		runtime.RegisterPluginSpecs(nil)
		accounts.RegisterPluginDrivers(nil)
	})

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	acctMgr := newTestAccountsManager(filepath.Join(t.TempDir(), "accounts.json"))
	defer acctMgr.Close()
	srv.SetAccountsManager(acctMgr)

	ctx := context.Background()
	srv.harnessState.mu.Lock()
	srv.harnessState.cache = []runtime.DetectedHarness{
		{ID: "delegated-plugin", Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
		{ID: "antigravity", Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
	}
	srv.harnessState.mu.Unlock()

	delegated := store.Agent{ID: "delegated-agent", Name: "Delegated", DisplayName: "Delegated", Adapter: "delegated-plugin", Available: true}
	agy := store.Agent{ID: "antigravity", Name: "斑斑", DisplayName: "斑斑", Adapter: "antigravity", Available: true}
	if _, err := st.CreateAgent(ctx, delegated); err != nil {
		t.Fatal(err)
	}

	// Default schedule sanity check: probe-less adapter gets 60s provisional cooldown (not 30m),
	// whereas probe-backed adapter keeps the standard 30m cooldown.
	if srv.agentSupportsQuotaProbe(delegated) {
		t.Fatal("expected plugin delegated-plugin without SupportsQuota to report no quota probe")
	}
	if !srv.agentSupportsQuotaProbe(agy) {
		t.Fatal("expected built-in antigravity to report quota probe support")
	}
	// Provider-key bindings, Pi BYOK profiles, and third-party DSH routes have no native subscription probe.
	for _, nonNative := range []store.Agent{
		{ID: "prov", Adapter: accounts.AdapterDeepSeek, AccountID: accounts.ProviderKeyBindingPrefix + "openrouter:k1"},
		{ID: "pi-byok", Adapter: accounts.AdapterPi},
		{ID: "dsh-ext", Adapter: accounts.AdapterDeepSeek, Model: `["clowder-opencode-go","deepseek-v4.1-flash"]`},
	} {
		if srv.agentSupportsQuotaProbe(nonNative) {
			t.Fatalf("expected agent %+v to use provisional cooldown (no native subscription probe)", nonNative)
		}
	}
	// Third-party DSH route must not inherit official DeepSeek subscription exhaustion.
	nowDSH := time.Now().UTC()
	dshVault := filepath.Join(t.TempDir(), "dsh-accounts.json")
	dshRaw, _ := json.Marshal(accounts.VaultFile{Accounts: []accounts.Account{{
		ID: "dsh-official", Adapter: accounts.AdapterDeepSeek, User: "dsh-1", InPool: true,
		LastQuota: &accounts.AccountQuota{ReadAt: &nowDSH, Held: true},
	}}})
	_ = os.WriteFile(dshVault, dshRaw, 0o600)
	dshMgr := newTestAccountsManager(dshVault)
	defer dshMgr.Close()
	dshSrv := &Server{}
	dshSrv.accounts.Store(dshMgr)
	dshSrv.harnessState.cache = []runtime.DetectedHarness{{ID: accounts.AdapterDeepSeek, Installed: true, AuthStatus: runtime.AuthStateLoggedIn}}
	dshEval := dshSrv.EvaluateAgentsReadiness(ctx, []store.Agent{
		{ID: "dsh-official-member", Adapter: accounts.AdapterDeepSeek, Model: "deepseek-reasoner", Available: true},
		{ID: "dsh-go-member", Adapter: accounts.AdapterDeepSeek, Model: `["clowder-opencode-go","deepseek-v4.1-flash"]`, Available: true},
	})
	if !dshEval[0].QuotaExhausted || dshEval[1].QuotaExhausted {
		t.Fatalf("expected official DSH exhausted and external DSH route isolated, got official=%v external=%v", dshEval[0].QuotaExhausted, dshEval[1].QuotaExhausted)
	}

	srv.ReportAgentQuotaExhausted(agy, "quota exceeded")
	srv.harnessState.quotaExhaustedMu.RLock()
	agyRec := srv.harnessState.quotaExhaustions[memberQuotaFailureKey(agy)]
	srv.harnessState.quotaExhaustedMu.RUnlock()
	if agyRec.provisional || agyRec.expiresAt.Sub(agyRec.recordedAt) < 25*time.Minute {
		t.Fatalf("expected probe-backed antigravity to keep ~30m non-provisional cooldown, got %+v", agyRec)
	}

	// Override provisional backoff to fast test durations and verify:
	// 1. Short provisional cooldown + auto-expiry broadcast without manual clear.
	// 2. Progressive backoff escalation (45ms -> 110ms -> 200ms) across consecutive failures.
	// 3. Full reset back to step 1 after a successful turn clears exhaustion.
	srv.harnessState.quotaExhaustedMu.Lock()
	srv.harnessState.provisionalQuotaBackoff = []time.Duration{45 * time.Millisecond, 110 * time.Millisecond, 200 * time.Millisecond}
	srv.harnessState.quotaExhaustedMu.Unlock()

	evCh, unsub := eng.Broker().Subscribe("*")
	defer unsub()

	srv.ReportAgentQuotaExhausted(delegated, "quota exceeded")
	eval1 := srv.EvaluateAgentsReadiness(ctx, []store.Agent{delegated})
	if !eval1[0].QuotaExhausted {
		t.Fatalf("expected delegated agent to enter short provisional cooldown immediately")
	}
	if !strings.Contains(eval1[0].QuotaExhaustedReason, "自动恢复") {
		t.Fatalf("expected provisional Chinese reason mentioning auto-resume, got %q", eval1[0].QuotaExhaustedReason)
	}
	srv.harnessState.quotaExhaustedMu.RLock()
	rec1 := srv.harnessState.quotaExhaustions[memberQuotaFailureKey(delegated)]
	srv.harnessState.quotaExhaustedMu.RUnlock()
	if !rec1.provisional || rec1.consecutive != 1 || rec1.expiresAt.Sub(rec1.recordedAt) != 45*time.Millisecond {
		t.Fatalf("unexpected first provisional cooldown record: %+v", rec1)
	}

	// Drain initial agents_changed broadcast, then wait for automatic expiry broadcast.
	waitAgentsChanged := func(timeout time.Duration) bool {
		deadline := time.After(timeout)
		for {
			select {
			case ev := <-evCh:
				if ev.Type == "agents_changed" {
					return true
				}
			case <-deadline:
				return false
			}
		}
	}
	if !waitAgentsChanged(500 * time.Millisecond) {
		t.Fatal("expected initial agents_changed broadcast on provisional exhaustion")
	}
	if !waitAgentsChanged(time.Second) {
		t.Fatal("expected automatic agents_changed broadcast when short provisional cooldown expires")
	}
	evalAfterExpiry := srv.EvaluateAgentsReadiness(ctx, []store.Agent{delegated})
	if evalAfterExpiry[0].QuotaExhausted {
		t.Fatalf("expected delegated agent to auto-recover after provisional cooldown expiry, got %+v", evalAfterExpiry[0])
	}

	// Second failure without an intervening success escalates to step 2 (110ms).
	srv.ReportAgentQuotaExhausted(delegated, "quota exceeded")
	srv.harnessState.quotaExhaustedMu.RLock()
	rec2 := srv.harnessState.quotaExhaustions[memberQuotaFailureKey(delegated)]
	srv.harnessState.quotaExhaustedMu.RUnlock()
	if rec2.consecutive != 2 || rec2.expiresAt.Sub(rec2.recordedAt) != 110*time.Millisecond {
		t.Fatalf("expected escalated 2nd cooldown (110ms), got %+v", rec2)
	}

	// A successful turn resets both active cooldown and consecutive escalation counter.
	srv.ClearAgentQuotaExhausted(delegated)
	evalCleared := srv.EvaluateAgentsReadiness(ctx, []store.Agent{delegated})
	if evalCleared[0].QuotaExhausted {
		t.Fatalf("expected ClearAgentQuotaExhausted to clear provisional cooldown immediately")
	}
	srv.ReportAgentQuotaExhausted(delegated, "quota exceeded")
	srv.harnessState.quotaExhaustedMu.RLock()
	rec3 := srv.harnessState.quotaExhaustions[memberQuotaFailureKey(delegated)]
	srv.harnessState.quotaExhaustedMu.RUnlock()
	if rec3.consecutive != 1 || rec3.expiresAt.Sub(rec3.recordedAt) != 45*time.Millisecond {
		t.Fatalf("expected escalation to reset back to step 1 after successful turn, got %+v", rec3)
	}
}

func TestTurnSuccessRefreshesDefaultAuth(t *testing.T) {
	t.Parallel()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "readiness-turn.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	agent := store.Agent{ID: "agy", Adapter: "antigravity", Available: true}
	h := runtime.DetectedHarness{ID: agent.Adapter, Installed: true, AuthStatus: runtime.AuthStateLoggedOut}
	srv.harnessState.cache = []runtime.DetectedHarness{h}
	old := srv.harnessState.cache
	dsh := store.Agent{ID: "local", Adapter: "deepseek", Model: `["local","a"]`}
	codex := store.Agent{ID: "codex", Adapter: "codex"}
	srv.harnessState.detectFn = func(context.Context) []runtime.DetectedHarness {
		fresh := h
		fresh.AuthStatus = runtime.AuthStateLoggedIn
		return []runtime.DetectedHarness{fresh,
			{ID: dsh.Adapter, Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
			{ID: codex.Adapter, Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
		}
	}
	unavailable := func() bool {
		return srv.EvaluateAgentsReadiness(context.Background(), []store.Agent{agent})[0].RuntimeUnavailable
	}
	bound := agent
	bound.ID = "bound"
	bound.AccountID = "other"
	srv.onTurnSuccess(bound)
	srv.lifecycle.bgWG.Wait()
	if !unavailable() {
		t.Fatal("bound success changed default auth")
	}
	srv.ReportAgentAuthFailure(bound, "expired")
	srv.ReportAgentAuthFailure(dsh, "expired")
	srv.ReportAgentAuthFailure(codex, "expired")
	ev, stop := eng.Broker().Subscribe("*")
	defer stop()
	srv.onTurnSuccess(agent)
	srv.lifecycle.bgWG.Wait()
	if old[0].AuthStatus != runtime.AuthStateLoggedOut {
		t.Fatal("refresh mutated the previous snapshot")
	}
	got := srv.EvaluateAgentsReadiness(context.Background(), []store.Agent{bound, dsh, codex})
	if !got[0].RuntimeUnavailable || !got[1].RuntimeUnavailable || got[2].RuntimeUnavailable {
		t.Fatalf("after probe: bound=%v independent=%v default=%v", got[0].RuntimeUnavailable, got[1].RuntimeUnavailable, got[2].RuntimeUnavailable)
	}
	if unavailable() || srv.harnessState.cache[0].AuthStatus != runtime.AuthStateLoggedIn {
		t.Fatal("default auth did not recover")
	}
	select {
	case event := <-ev:
		if event.Type != "agents_changed" {
			t.Fatal(event.Type)
		}
	default:
		t.Fatal("missing agents_changed")
	}
	srv.harnessState.detectFn = func(context.Context) []runtime.DetectedHarness { t.Error("ready turn started a probe"); return nil }
	srv.onTurnSuccess(agent)
	srv.lifecycle.bgWG.Wait()

	srv.harnessState.cache = old
	srv.harnessState.detectFn = func(context.Context) []runtime.DetectedHarness {
		return []runtime.DetectedHarness{{ID: agent.Adapter, Installed: true, AuthStatus: runtime.AuthStateUnknown}}
	}
	srv.onTurnSuccess(agent)
	srv.lifecycle.bgWG.Wait()
	if unavailable() {
		t.Fatal("inconclusive probe hid the default member")
	}
}

func TestReconcileQuotaObserverRecoversUnavailableMember(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "readiness-recover.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	agent, err := st.CreateAgent(ctx, store.Agent{
		ID: "claude-default", Name: "Claude", DisplayName: "Claude", Adapter: "claude", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	vaultPath := filepath.Join(t.TempDir(), "accounts.json")
	acctMgr := newTestAccountsManager(vaultPath)
	srv.SetAccountsManager(acctMgr)
	srv.harnessState.cache = []runtime.DetectedHarness{{ID: "claude", Installed: true, AuthStatus: runtime.AuthStateLoggedIn}}

	raw, _ := json.Marshal(accounts.VaultFile{Accounts: []accounts.Account{{
		ID: "claude-a", Adapter: accounts.AdapterClaude, User: "a@example.com", Lapsed: "登录态已过期，请重新登录",
	}}})
	if err := os.WriteFile(vaultPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	srv.ReportAgentAuthFailure(agent, "expired")
	if !srv.EvaluateAgentsReadiness(ctx, []store.Agent{agent})[0].RuntimeUnavailable {
		t.Fatal("expected agent unavailable while lapsed")
	}

	rawHealthy, _ := json.Marshal(accounts.VaultFile{Accounts: []accounts.Account{{
		ID: "claude-a", Adapter: accounts.AdapterClaude, User: "a@example.com",
	}}})
	if err := os.WriteFile(vaultPath, rawHealthy, 0o600); err != nil {
		t.Fatal(err)
	}
	ev, stop := eng.Broker().Subscribe("*")
	defer stop()

	now := time.Now().UTC()
	srv.ReconcileQuotaObserverUpdates(ctx, []accounts.AccountView{{
		ID: "claude-a", Adapter: accounts.AdapterClaude, Active: true,
		Quota: &accounts.AccountQuota{ReadAt: &now, Windows: []accounts.QuotaWindow{{Name: "5 小时", UsedPercent: 10}}},
	}})
	if srv.EvaluateAgentsReadiness(ctx, []store.Agent{agent})[0].RuntimeUnavailable {
		t.Fatal("expected agent ready after healthy quota observer update")
	}
	select {
	case e := <-ev:
		if e.Type != "agents_changed" {
			t.Fatalf("expected agents_changed, got %q", e.Type)
		}
	default:
		t.Fatal("missing agents_changed broadcast on readiness recovery")
	}
}

func TestQuotaIsolationAndConfirmedHeadroomGuards(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()
	ctx := context.Background()

	// 1. DSH empty-default external tuple & Pi mixed Ultra+BYOK models must never inherit unrelated native exhaustion.
	vaultPath := filepath.Join(t.TempDir(), "accounts.json")
	raw, _ := json.Marshal(accounts.VaultFile{Accounts: []accounts.Account{
		{ID: "ds", Adapter: accounts.AdapterDeepSeek, User: "dsh-official", LastQuota: &accounts.AccountQuota{ReadAt: &now, Held: true}},
		{ID: "mix", Adapter: accounts.AdapterPi, User: "google-ai-ultra", Plan: "Ultra",
			Auth:      json.RawMessage(`{"google-ai-ultra":{"type":"oauth","access":"x"},"zai-coding-cn":{"type":"api_key","key":"y"}}`),
			LastQuota: &accounts.AccountQuota{ReadAt: &now, Plan: "Ultra", Windows: []accounts.QuotaWindow{{Name: "monthly", UsedPercent: 100}}}},
	}})
	if err := os.WriteFile(vaultPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	mgr := newTestAccountsManager(vaultPath)
	defer mgr.Close()
	srv := &Server{}
	srv.accounts.Store(mgr)
	ext := `["clowder-opencode-go","deepseek-v4.1-flash"]`
	srv.harnessState.cache = []runtime.DetectedHarness{
		{ID: accounts.AdapterDeepSeek, Installed: true, AuthStatus: runtime.AuthStateLoggedIn, DefaultModel: ext, ModelOptions: []runtime.ModelOption{{ID: ext, IsDefault: true}}},
		{ID: accounts.AdapterPi, Installed: true, AuthStatus: runtime.AuthStateLoggedIn, DefaultModel: "zai-coding-cn/glm-5"},
	}
	for _, a := range []store.Agent{
		{ID: "dsh-def", Adapter: accounts.AdapterDeepSeek},
		{ID: "dsh-slash", Adapter: accounts.AdapterDeepSeek, Model: "clowder-opencode-go/deepseek-v4.1-flash"},
		{ID: "dsh-bare", Adapter: accounts.AdapterDeepSeek, Model: "deepseek-v4.1-flash"},
		{ID: "pi-byok", Adapter: accounts.AdapterPi, AccountID: "mix", Model: "zai-coding-cn/glm-5"},
		{ID: "pi-def", Adapter: accounts.AdapterPi, AccountID: "mix"},
	} {
		if srv.EvaluateAgentsReadiness(ctx, []store.Agent{a})[0].QuotaExhausted || srv.agentSupportsQuotaProbe(a) {
			t.Fatalf("%s leaked native subscription quota", a.ID)
		}
	}
	// Healthy Ultra observer update must not clear a mixed Pi account's BYOK cooldown.
	piBYOK := store.Agent{ID: "pi-byok", Adapter: accounts.AdapterPi, AccountID: "mix", Model: "zai-coding-cn/glm-5"}
	piKey := memberQuotaFailureKeyForModel(piBYOK, "zai-coding-cn/glm-5")
	srv.harnessState.quotaExhaustions = map[agentQuotaFailureKey]agentQuotaExhaustion{
		piKey: {recordedAt: now.Add(-time.Second), expiresAt: now.Add(time.Minute), provisional: true},
	}
	healthyQ := accounts.AccountQuota{ReadAt: &now, Plan: "Ultra", Windows: []accounts.QuotaWindow{{Name: "monthly", UsedPercent: 10}}}
	srv.ReconcileQuotaObserverUpdates(ctx, []accounts.AccountView{{ID: "mix", Adapter: accounts.AdapterPi, Quota: &healthyQ}})
	if _, kept := srv.harnessState.quotaExhaustions[piKey]; !kept {
		t.Fatal("healthy Ultra observer cleared unrelated Pi BYOK cooldown")
	}

	// 2. Display-only, error, expired-exhausted, and exhausted cards keep cooldown; fresh windows clear it.
	past, future := now.Add(-time.Hour), now.Add(time.Hour)
	for _, tc := range []struct {
		name, adapter, model string
		quota                accounts.AccountQuota
		wantCleared          bool
	}{
		{"pi display-only", accounts.AdapterPi, "zai-coding-cn/glm", accounts.AccountQuota{Windows: []accounts.QuotaWindow{{Name: "已配提供商", Display: "zai-coding-cn"}}}, false},
		{"agy probe error", accounts.AdapterAntigravity, "gemini-4-neon", accounts.AccountQuota{Error: "offline"}, false},
		{"agy other pool full", accounts.AdapterAntigravity, "unknown-alias", accounts.AccountQuota{Windows: []accounts.QuotaWindow{{Group: "Gemini", UsedPercent: 1}, {Group: "Claude", UsedPercent: 100}}}, false},
		{"agy expired pool", accounts.AdapterAntigravity, "gemini-4-neon", accounts.AccountQuota{Windows: []accounts.QuotaWindow{{Group: "Gemini", UsedPercent: 100, ResetsAt: &past}}}, false},
		{"agy fresh window", accounts.AdapterAntigravity, "gemini-4-neon", accounts.AccountQuota{Windows: []accounts.QuotaWindow{{Group: "Gemini", UsedPercent: 2, ResetsAt: &future}}}, true},
		{"claude ungrouped ok", accounts.AdapterClaude, "claude-opus-4-6", accounts.AccountQuota{Windows: []accounts.QuotaWindow{{Name: "5h", UsedPercent: 12}}}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			q := tc.quota
			q.ReadAt = &now
			vp := filepath.Join(t.TempDir(), "a.json")
			b, _ := json.Marshal(accounts.VaultFile{Accounts: []accounts.Account{{ID: "acc", Adapter: tc.adapter, User: "u", LastQuota: &q}}})
			if err := os.WriteFile(vp, b, 0o600); err != nil {
				t.Fatal(err)
			}
			m := newTestAccountsManager(vp)
			defer m.Close()
			s := &Server{}
			s.accounts.Store(m)
			a := store.Agent{ID: "x", AccountID: "acc", Adapter: tc.adapter, Model: tc.model}
			k := memberQuotaFailureKeyForModel(a, tc.model)
			s.harnessState.quotaExhaustions = map[agentQuotaFailureKey]agentQuotaExhaustion{
				k: {recordedAt: now.Add(-time.Second), expiresAt: now.Add(time.Minute)},
			}
			ex := s.EvaluateAgentsReadiness(ctx, []store.Agent{a})[0].QuotaExhausted
			s.ReconcileQuotaObserverUpdates(ctx, []accounts.AccountView{{ID: "acc", Adapter: tc.adapter, Quota: &q}})
			_, kept := s.harnessState.quotaExhaustions[k]
			if ex == tc.wantCleared || kept == tc.wantCleared {
				t.Fatalf("exhausted=%v kept=%v wantCleared=%v", ex, kept, tc.wantCleared)
			}
		})
	}
}

func TestAgentRoutesStickyAuthFailure(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ failure, primary, want string }{
		{"403 Your account must be verified before it can continue using the Gemini API.", "", "pi,agy"},
		{"Your Google account does not have an eligible Google AI Ultra plan.", "", "pi,agy"},
		{"verify-account", "unclassified failure", "pi,agy"},
		{"stopreason=refusal", "", "pi"},
		{"workspace is not trusted", "", "pi"},
	} {
		t.Run(tc.failure, func(t *testing.T) {
			ctx := context.Background()
			srv, st, eng, _ := newTestServer(t)
			reg := srv.runners
			var calls []string
			reg.Register("pi", &runtime.MockRunner{Handler: func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				calls = append(calls, "pi")
				emit(runtime.Event{Kind: runtime.EventError, Err: tc.failure})
			}})
			reg.Register("antigravity", &runtime.MockRunner{Handler: func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				calls = append(calls, "agy")
				if req.SessionID == "old-pi" {
					t.Error("reused Pi session on AGY")
				}
				if tc.primary != "" {
					emit(runtime.Event{Kind: runtime.EventError, Err: tc.primary})
					return
				}
				emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "new-agy"})
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
			}})
			ag, err := st.CreateAgent(ctx, store.Agent{ID: "sticky", Name: "Sticky", DisplayName: "Sticky", Available: true, Routes: []store.AgentRoute{
				{Adapter: "antigravity", Model: "gemini-4-neon"}, {Adapter: "pi", Model: "google/gemini-4-neon"},
			}})
			if err != nil {
				t.Fatal(err)
			}
			tp, err := st.CreateTopic(ctx, store.Topic{Title: "sticky"}, nil)
			if err != nil {
				t.Fatal(err)
			}
			if err = st.UpsertAgentSession(ctx, store.AgentSession{TopicID: tp.ID, AgentID: ag.ID, CLISessionID: "old-pi", Route: &ag.Routes[1]}); err != nil {
				t.Fatal(err)
			}
			run := func() {
				if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: tp.ID, Content: "@Sticky hi"}); err != nil {
					t.Fatal(err)
				}
				eng.Wait()
			}
			run()
			sess, err := st.GetAgentSession(ctx, tp.ID, ag.ID)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Join(calls, ",") != tc.want {
				t.Fatalf("calls %q, want %q", calls, tc.want)
			}
			if tc.primary != "" || tc.want == "pi" {
				if sess.Route != nil || sess.CLISessionID != "" {
					t.Fatalf("stale binding %+v", sess)
				}
				return
			}
			if sess.CLISessionID != "new-agy" {
				t.Fatalf("missing AGY binding %+v", sess)
			}
			srv.harnessState.detectFn = func(context.Context) []runtime.DetectedHarness {
				return []runtime.DetectedHarness{{ID: "pi", Installed: true, AuthStatus: runtime.AuthStateLoggedIn}, {ID: "antigravity", Installed: true, AuthStatus: runtime.AuthStateLoggedIn}}
			}
			srv.ReconcileQuotaObserverUpdates(ctx, []accounts.AccountView{{Adapter: "pi", Active: true, Quota: &accounts.AccountQuota{}}})
			if _, err = srv.getHarnesses(ctx, false); err != nil {
				t.Fatal(err)
			}
			pi := ag.WithRoute(ag.Routes[1])
			unavailable := func() bool { return srv.EvaluateAgentsReadiness(ctx, []store.Agent{pi})[0].RuntimeUnavailable }
			if !unavailable() {
				t.Fatal("probe erased verification failure")
			}
			run()
			if strings.Join(calls, ",") != "pi,agy,agy" {
				t.Fatal(calls)
			}
			srv.ClearAgentAuthFailure(pi)
			if unavailable() {
				t.Fatal("auth recovery blocked by spurious quota cooldown")
			}
		})
	}
}

func TestParseQuotaResetDurationAndReportCooldown(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		in   string
		want time.Duration
		ok   bool
	}{
		{"agy hms", "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h11m39s.", time.Hour + 11*time.Minute + 39*time.Second, true},
		{"agy hours", "Individual quota reached. Resets in 12h.", 12 * time.Hour, true},
		{"agy multi-day hours", "Resets in 120h31m9s.", 120*time.Hour + 31*time.Minute + 9*time.Second, true},
		{"days words and comma", "Quota exceeded, try again in 2 days, 3 hours and 15 minutes.", 51*time.Hour + 15*time.Minute, true},
		{"retry seconds", "HTTP 429: retry in 45s", 45 * time.Second, true},
		{"reject zero", "Resets in 0s.", 0, false},
		{"reject ms suffix", "Resets in 500ms.", 0, false},
		{"reject months suffix", "Resets in 2months.", 0, false},
		{"reject absurdly large", "Resets in 999999h.", 0, false},
		{"no reset text", "HTTP 429: quota exceeded", 0, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := engine.ParseQuotaResetDuration(tc.in)
			if ok != tc.ok || got != tc.want {
				t.Fatalf("engine.ParseQuotaResetDuration(%q) = (%v, %v), want (%v, %v)", tc.in, got, ok, tc.want, tc.ok)
			}
		})
	}

	ctx := context.Background()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "quota-reset.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	srv.harnessState.cache = []runtime.DetectedHarness{
		{ID: accounts.AdapterAntigravity, Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
		{ID: accounts.AdapterDevin, Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
	}

	agy := store.Agent{ID: "agy-1", Adapter: accounts.AdapterAntigravity, AccountID: "acc-1", Model: "gemini-4-neon", Available: true}
	srv.ReportAgentQuotaExhausted(agy, "Individual quota reached. Resets in 1h11m39s.")
	eval := srv.EvaluateAgentsReadiness(ctx, []store.Agent{agy})[0]
	if !eval.QuotaExhausted || eval.QuotaResetAt == nil {
		t.Fatalf("expected parsed resetAt on exhausted agent, got %+v", eval)
	}
	if delta := time.Until(*eval.QuotaResetAt); delta < 70*time.Minute || delta > 73*time.Minute {
		t.Fatalf("expected ~1h11m39s resetAt, got delta=%v", delta)
	}

	// Probe-less adapter with explicit reset duration uses parsed reset instead of provisional backoff.
	devin := store.Agent{ID: "devin-1", Adapter: accounts.AdapterDevin, Available: true}
	srv.ReportAgentQuotaExhausted(devin, "Quota exhausted. Resets in 2h.")
	srv.harnessState.quotaExhaustedMu.RLock()
	rec := srv.harnessState.quotaExhaustions[memberQuotaFailureKeyForModel(devin, srv.resolveAgentQuotaModel(devin))]
	srv.harnessState.quotaExhaustedMu.RUnlock()
	if rec.provisional || rec.resetAt == nil || rec.expiresAt.Sub(rec.recordedAt) != 2*time.Hour {
		t.Fatalf("expected non-provisional 2h cooldown for explicit reset, got %+v", rec)
	}
}
