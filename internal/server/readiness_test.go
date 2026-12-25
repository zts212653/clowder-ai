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
	st, err := store.Open(filepath.Join(t.TempDir(), "readiness.db"))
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

	acctMgr := accounts.NewManager(filepath.Join(t.TempDir(), "accounts.json"))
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
	isolateAccountsTestEnv(t)
	st, err := store.Open(filepath.Join(t.TempDir(), "quota-readiness.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	vaultPath := filepath.Join(t.TempDir(), "accounts.json")
	rawVault, err := json.Marshal(accounts.VaultFile{
		Accounts: []accounts.Account{
			{ID: "acc-feng", Adapter: accounts.AdapterAntigravity, User: "feng@example.com", InPool: true},
			{ID: "acc-banban", Adapter: accounts.AdapterAntigravity, User: "banban@example.com", InPool: true},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(vaultPath, rawVault, 0o600); err != nil {
		t.Fatal(err)
	}
	mgr := accounts.NewManager(vaultPath)
	defer mgr.Close()
	srv.SetAccountsManager(mgr)

	ctx := context.Background()
	srv.harnessState.mu.Lock()
	srv.harnessState.cache = []runtime.DetectedHarness{
		{ID: "antigravity", Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
	}
	srv.harnessState.mu.Unlock()

	feng := store.Agent{ID: "fb14f044", Name: "feng", DisplayName: "斑斑·丰", Adapter: "antigravity", AccountID: "acc-feng", Model: "gemini-4-neon", Available: true}
	banban := store.Agent{ID: "antigravity", Name: "banban", DisplayName: "斑斑", Adapter: "antigravity", AccountID: "acc-banban", Model: "gemini-4-neon", Available: true}
	xianxian := store.Agent{ID: "8183ad15", Name: "xianxian", DisplayName: "宪宪", Adapter: "antigravity", AccountID: "acc-feng", Model: "claude-opus-5-5", Available: true}

	// Runtime quota exhaustion marks only the matching (adapter, accountID, modelGroup) member
	// and keeps RuntimeUnavailable=false so humans can still explicitly @mention them.
	srv.ReportAgentQuotaExhausted(feng, "quota exceeded")
	evaluated := srv.EvaluateAgentsReadiness(ctx, []store.Agent{feng, banban, xianxian})
	if !evaluated[0].QuotaExhausted || evaluated[0].RuntimeUnavailable {
		t.Fatalf("expected feng to be QuotaExhausted=true & RuntimeUnavailable=false, got %+v", evaluated[0])
	}
	if evaluated[0].QuotaExhaustedReason == "" {
		t.Fatalf("expected non-empty QuotaExhaustedReason for feng")
	}
	if evaluated[1].QuotaExhausted {
		t.Fatalf("different bound account (banban) must not be marked exhausted: %+v", evaluated[1])
	}
	if evaluated[2].QuotaExhausted {
		t.Fatalf("different model group on same Antigravity account (xianxian claude) must not be marked exhausted: %+v", evaluated[2])
	}

	// A successful turn clears the runtime quota exhaustion immediately.
	srv.ClearAgentQuotaExhausted(feng)
	afterClear := srv.EvaluateAgentsReadiness(ctx, []store.Agent{feng})
	if afterClear[0].QuotaExhausted {
		t.Fatalf("expected feng quota exhaustion cleared after ClearAgentQuotaExhausted")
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
	st, err := store.Open(filepath.Join(t.TempDir(), "probeless-quota.db"))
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

	acctMgr := accounts.NewManager(filepath.Join(t.TempDir(), "accounts.json"))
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
	if srv.adapterSupportsQuotaProbe("delegated-plugin") {
		t.Fatal("expected plugin delegated-plugin without SupportsQuota to report no quota probe")
	}
	if !srv.adapterSupportsQuotaProbe("antigravity") {
		t.Fatal("expected built-in antigravity to report quota probe support")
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
	isolateAccountsTestEnv(t)
	st, err := store.Open(filepath.Join(t.TempDir(), "readiness.db"))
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

// serial: mutates process environment via isolateAccountsTestEnv
func TestReconcileQuotaObserverRecoversUnavailableMember(t *testing.T) {
	isolateAccountsTestEnv(t)
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "readiness-recover.db"))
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
	acctMgr := accounts.NewManager(vaultPath)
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
