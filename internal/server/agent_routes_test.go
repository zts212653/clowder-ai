package server

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupMultiRouteAccountVault(t *testing.T, accs []accounts.Account, autoSwitch ...map[string]bool) *accounts.Manager {
	t.Helper()
	dir := t.TempDir()
	vaultPath := filepath.Join(dir, "vault.json")
	vf := accounts.VaultFile{Accounts: accs}
	if len(autoSwitch) > 0 {
		vf.AutoSwitch = autoSwitch[0]
	}
	raw, err := json.Marshal(vf)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(vaultPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return newTestAccountsManager(vaultPath)
}

func TestAgentRoutesReadinessAggregationAndAPI(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()
	resetEarly := now.Add(20 * time.Minute)
	resetLate := now.Add(2 * time.Hour)

	mgr := setupMultiRouteAccountVault(t, []accounts.Account{
		{
			ID: "agy-1", Adapter: accounts.AdapterAntigravity, Alias: "号1", InPool: true,
			LastQuota: &accounts.AccountQuota{
				ReadAt: &now,
				Windows: []accounts.QuotaWindow{
					{Group: "Claude / GPT", Name: "5h", UsedPercent: 100, ResetsAt: &resetLate},
					{Group: "Gemini", Name: "5h", UsedPercent: 15, ResetsAt: &resetLate},
				},
			},
		},
		{
			ID: "agy-2", Adapter: accounts.AdapterAntigravity, Alias: "号2", InPool: true,
			LastQuota: &accounts.AccountQuota{
				ReadAt: &now,
				Windows: []accounts.QuotaWindow{
					{Group: "Claude / GPT", Name: "5h", UsedPercent: 100, ResetsAt: &resetEarly},
					{Group: "Gemini", Name: "5h", UsedPercent: 100, ResetsAt: &resetEarly},
				},
			},
		},
	})

	srv, _, _, _ := newTestServer(t)
	srv.SetAccountsManager(mgr)
	h := srv.Handler()
	srv.harnessState.mu.Lock()
	srv.harnessState.cache = []runtime.DetectedHarness{
		{ID: "antigravity", Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
		{ID: "pi", Installed: false},
	}
	srv.harnessState.mu.Unlock()

	// Create multi-route agent via HTTP API: route 0 Claude exhausted, route 1 Gemini healthy.
	var created store.Agent
	postJSON(t, h, "/api/v1/agents", `{
		"id":"cat-multi","name":"Multi","displayName":"多路由猫","routePolicy":"balance",
		"routes":[
			{"adapter":"antigravity","accountId":"agy-1","model":"claude-opus-5-5","reasoningEffort":"xhigh"},
			{"adapter":"antigravity","accountId":"agy-1","model":"gemini-4-neon","reasoningEffort":"high"}
		],
		"available":true
	}`, http.StatusCreated, &created)
	if created.QuotaExhausted || created.RuntimeUnavailable {
		t.Fatalf("expected agent callable while route[1] has headroom, got unavail=%v exhausted=%v", created.RuntimeUnavailable, created.QuotaExhausted)
	}
	if created.Adapter != "antigravity" || created.Model != "claude-opus-5-5" || len(created.Routes) != 2 {
		t.Fatalf("expected top-level fields synced to route[0], got %+v", created)
	}

	// Update routes so all ready routes are exhausted (agy-1 Claude + agy-2 Claude) and route[2] CLI is missing.
	var updated store.Agent
	patchJSON(t, h, "/api/v1/agents/cat-multi", `{
		"routes":[
			{"adapter":"antigravity","accountId":"agy-1","model":"claude-opus-5-5"},
			{"adapter":"antigravity","accountId":"agy-2","model":"claude-opus-5-5"},
			{"adapter":"pi","model":"openrouter/claude"}
		]
	}`, &updated)
	if updated.RuntimeUnavailable || !updated.QuotaExhausted {
		t.Fatalf("expected aggregated QuotaExhausted=true RuntimeUnavailable=false, got unavail=%v exhausted=%v", updated.RuntimeUnavailable, updated.QuotaExhausted)
	}
	if updated.QuotaResetAt == nil || !updated.QuotaResetAt.Equal(resetEarly) {
		t.Fatalf("expected earliest reset %v, got %v", resetEarly, updated.QuotaResetAt)
	}

	// Reject empty routes array and invalid policy.
	doJSON(t, h, http.MethodPatch, "/api/v1/agents/cat-multi", `{"routes":[]}`, http.StatusBadRequest, nil)
	doJSON(t, h, http.MethodPatch, "/api/v1/agents/cat-multi", `{"routePolicy":"random"}`, http.StatusBadRequest, nil)
}

func TestAgentRoutesBalanceSameModelOnlyAndTopicStickiness(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	now := time.Now().UTC()
	reset := now.Add(time.Hour)
	auth1 := json.RawMessage(`{"token":"t1"}`)
	auth2 := json.RawMessage(`{"token":"t2"}`)

	mgr := setupMultiRouteAccountVault(t, []accounts.Account{
		{
			ID: "agy-1", Adapter: accounts.AdapterAntigravity, Alias: "号1", Auth: auth1, InPool: true,
			LastQuota: &accounts.AccountQuota{
				ReadAt: &now,
				Windows: []accounts.QuotaWindow{
					{Group: "Claude / GPT", Name: "5h", UsedPercent: 85, ResetsAt: &reset},
					{Group: "Gemini", Name: "5h", UsedPercent: 5, ResetsAt: &reset},
				},
			},
		},
		{
			ID: "agy-2", Adapter: accounts.AdapterAntigravity, Alias: "号2", Auth: auth2, InPool: true,
			LastQuota: &accounts.AccountQuota{
				ReadAt: &now,
				Windows: []accounts.QuotaWindow{
					{Group: "Claude / GPT", Name: "5h", UsedPercent: 20, ResetsAt: &reset},
				},
			},
		},
	})

	srv, _, _, _ := newTestServer(t)
	srv.SetAccountsManager(mgr)
	ag := store.Agent{
		ID: "bal-cat", Adapter: "antigravity", Model: "claude-opus-5-5",
		RoutePolicy: store.RoutePolicyBalance,
		Routes: []store.AgentRoute{
			{Adapter: "antigravity", AccountID: "agy-1", Model: "claude-opus-5-5"},
			{Adapter: "antigravity", AccountID: "agy-2", Model: "claude-opus-5-5"},
			{Adapter: "antigravity", AccountID: "agy-1", Model: "gemini-4-neon"}, // 5% used, but downgrade model!
		},
	}

	// Balance picks agy-2 (20% < 85%) and does NOT pick gemini-4-neon (5%) while primary model has headroom.
	b1, err := srv.prepareTurnAccountBinding(ctx, mgr, engine.TurnBindingRequest{TopicID: "t1", Agent: ag})
	if err != nil {
		t.Fatalf("prepare b1: %v", err)
	}
	if b1.Cleanup != nil {
		defer b1.Cleanup()
	}
	if b1.Route == nil || b1.RouteIndex != 1 || b1.Route.AccountID != "agy-2" || b1.Route.Model != "claude-opus-5-5" {
		t.Fatalf("expected balanced pick route[1] agy-2 claude, got idx=%d route=%+v", b1.RouteIndex, b1.Route)
	}

	// Topic stickiness keeps route[0] on an existing topic even though agy-2 has more headroom.
	sticky := ag.Routes[0]
	bSticky, err := srv.prepareTurnAccountBinding(ctx, mgr, engine.TurnBindingRequest{
		TopicID: "t-sticky", Agent: ag, StickyRoute: &sticky,
	})
	if err != nil {
		t.Fatalf("prepare sticky: %v", err)
	}
	if bSticky.Cleanup != nil {
		defer bSticky.Cleanup()
	}
	if bSticky.RouteIndex != 0 || bSticky.Route.AccountID != "agy-1" || bSticky.ResetSession {
		t.Fatalf("expected sticky route[0] without reset, got idx=%d route=%+v reset=%v", bSticky.RouteIndex, bSticky.Route, bSticky.ResetSession)
	}
}

func TestAgentRoutesMultiHopFailoverAcrossAccountModelAndCLI(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "failover.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	var mu sync.Mutex
	type callRec struct {
		adapter   string
		model     string
		sessionID string
		envTag    string
	}
	var calls []callRec

	makeRunner := func(adapter string, fn func(req runtime.RunRequest, emit func(runtime.Event))) runtime.Runner {
		return &runtime.MockRunner{
			Handler: func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				mu.Lock()
				calls = append(calls, callRec{
					adapter:   adapter,
					model:     req.Model,
					sessionID: req.SessionID,
					envTag:    req.Env["TEST_ROUTE_ENV"],
				})
				mu.Unlock()
				fn(req, emit)
			},
		}
	}

	reg := runtime.NewDefaultRegistry()
	reg.Register("antigravity", makeRunner("antigravity", func(req runtime.RunRequest, emit func(runtime.Event)) {
		// Route 0 (acc-1, claude), Route 1 (acc-2, claude), Route 2 (acc-1, gemini) all hit 429.
		emit(runtime.Event{Kind: runtime.EventError, Err: "HTTP 429: quota exhausted for model " + req.Model})
	}))
	reg.Register("pi", makeRunner("pi", func(req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "pi-sess-final", Model: req.Model})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "兜底成功"})
	}))

	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	ag, err := st.CreateAgent(ctx, store.Agent{
		ID: "hop-cat", Name: "Hop", DisplayName: "多跳猫",
		Routes: []store.AgentRoute{
			{Adapter: "antigravity", AccountID: "acc-1", Model: "claude-opus-5-5"},
			{Adapter: "antigravity", AccountID: "acc-2", Model: "claude-opus-5-5"},
			{Adapter: "antigravity", AccountID: "acc-1", Model: "gemini-4-neon"},
			{Adapter: "pi", AccountID: accounts.ProviderKeyBindingPrefix + "or:k1", Model: "openrouter/claude-opus-4-6"},
		},
		Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	labels := map[string]string{"acc-1": "号1", "acc-2": "号2", accounts.ProviderKeyBindingPrefix + "or:k1": "OpenRouter"}
	eng.SetBeforeRunHook(func(ctx context.Context, req engine.TurnBindingRequest) (engine.TurnAccountBinding, error) {
		b, err := srv.prepareTurnAccountBinding(ctx, nil, req)
		if err != nil || b.Route == nil {
			return b, err
		}
		b.AccountLabel = labels[b.Route.AccountID]
		b.ExtraEnv = map[string]string{"TEST_ROUTE_ENV": b.Route.Adapter + ":" + b.Route.AccountID}
		return b, nil
	})
	eng.SetOnQuotaExhaustedHook(func(ctx context.Context, req engine.TurnBindingRequest) (engine.TurnAccountBinding, bool) {
		b, ok := srv.handleTurnQuotaExhausted(ctx, nil, req)
		if !ok || b.Route == nil {
			return b, false
		}
		b.AccountLabel = labels[b.Route.AccountID]
		b.ExtraEnv = map[string]string{"TEST_ROUTE_ENV": b.Route.Adapter + ":" + b.Route.AccountID}
		return b, true
	})

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "failover"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	// Seed a prior session on route 0 to ensure failover clears cli_session_id cleanly.
	r0 := ag.Routes[0]
	_ = st.UpsertAgentSession(ctx, store.AgentSession{TopicID: tp.ID, AgentID: ag.ID, CLISessionID: "old-r0-sess", Route: &r0})

	if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: tp.ID, Content: "@Hop 开始干活"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	mu.Lock()
	if len(calls) != 4 {
		mu.Unlock()
		t.Fatalf("expected 4 hops across all routes, got %d: %+v", len(calls), calls)
	}
	if calls[0].sessionID != "old-r0-sess" || calls[1].sessionID != "" || calls[2].sessionID != "" || calls[3].sessionID != "" {
		mu.Unlock()
		t.Fatalf("expected failover hops to clear cli_session_id, got %+v", calls)
	}
	if calls[3].adapter != "pi" || calls[3].envTag != "pi:"+accounts.ProviderKeyBindingPrefix+"or:k1" {
		mu.Unlock()
		t.Fatalf("expected clean cross-CLI switch to pi with isolated env, got %+v", calls[3])
	}
	mu.Unlock()

	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	var reply store.Message
	for _, m := range msgs {
		if m.SenderType == store.SenderAgent {
			reply = m
		}
	}
	if reply.Status != store.StatusComplete || reply.Usage == nil {
		t.Fatalf("expected completed reply with usage, got status=%s usage=%+v", reply.Status, reply.Usage)
	}
	if reply.Usage.Adapter != "pi" || reply.Usage.Account != "OpenRouter" ||
		reply.Usage.Model != "openrouter/claude-opus-4-6" || reply.Usage.RequestedModel != "claude-opus-5-5" {
		t.Fatalf("unexpected reply usage provenance: %+v", reply.Usage)
	}

	// Subsequent turn in the same topic sticks to route[3] (pi) without re-hitting exhausted route[0..2].
	sess, _ := st.GetAgentSession(ctx, tp.ID, ag.ID)
	if sess.CLISessionID != "pi-sess-final" || sess.Route == nil || sess.Route.Adapter != "pi" || sess.Route.AccountID != accounts.ProviderKeyBindingPrefix+"or:k1" {
		t.Fatalf("expected persisted sticky session on pi route, got %+v", sess)
	}
}

func TestAgentRoutesNoReplayAfterToolUse(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "tool-replay.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	var mu sync.Mutex
	var calls []string
	reg := runtime.NewDefaultRegistry()
	reg.Register("antigravity", &runtime.MockRunner{
		Handler: func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			mu.Lock()
			calls = append(calls, req.Env["TEST_ACC"])
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolName: "write_file", ToolUseID: "t1"})
			emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "t1", ToolOutput: "appended"})
			emit(runtime.Event{Kind: runtime.EventError, Err: "HTTP 429: quota exhausted"})
		},
	})

	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	_, err = st.CreateAgent(ctx, store.Agent{
		ID: "tool-cat", Name: "ToolCat", DisplayName: "工具猫",
		Routes: []store.AgentRoute{
			{Adapter: "antigravity", AccountID: "acc-a", Model: "claude-opus-5-5"},
			{Adapter: "antigravity", AccountID: "acc-b", Model: "claude-opus-5-5"},
		},
		Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	eng.SetBeforeRunHook(func(ctx context.Context, req engine.TurnBindingRequest) (engine.TurnAccountBinding, error) {
		b, err := srv.prepareTurnAccountBinding(ctx, nil, req)
		if b.Route != nil {
			b.ExtraEnv = map[string]string{"TEST_ACC": b.Route.AccountID}
		}
		return b, err
	})
	eng.SetOnQuotaExhaustedHook(func(ctx context.Context, req engine.TurnBindingRequest) (engine.TurnAccountBinding, bool) {
		b, ok := srv.handleTurnQuotaExhausted(ctx, nil, req)
		if ok && b.Route != nil {
			b.ExtraEnv = map[string]string{"TEST_ACC": b.Route.AccountID}
		}
		return b, ok
	})

	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "no-replay"}, nil)
	if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: tp.ID, Content: "@ToolCat 追加一行"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	mu.Lock()
	defer mu.Unlock()
	if len(calls) != 1 || calls[0] != "acc-a" {
		t.Fatalf("expected zero replay after tool execution, got calls=%v", calls)
	}
	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	var reply store.Message
	for _, m := range msgs {
		if m.SenderType == store.SenderAgent {
			reply = m
		}
	}
	if reply.Status != store.StatusError {
		t.Fatalf("expected StatusError after tool+429, got %s", reply.Status)
	}
}

func TestAgentRoutesBalanceFailoverAndSessionPromptIsolation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	now := time.Now().UTC()
	reset := now.Add(time.Hour)
	authRaw := json.RawMessage(`{"token":"t"}`)

	makeQuota := func(claudePct, geminiPct float64) *accounts.AccountQuota {
		return &accounts.AccountQuota{
			ReadAt: &now,
			Windows: []accounts.QuotaWindow{
				{Group: "Claude / GPT", Name: "5h", UsedPercent: claudePct, ResetsAt: &reset},
				{Group: "Gemini", Name: "5h", UsedPercent: geminiPct, ResetsAt: &reset},
			},
		}
	}

	mgr := setupMultiRouteAccountVault(t, []accounts.Account{
		{ID: "acc-a", Adapter: accounts.AdapterAntigravity, Alias: "A", Auth: authRaw, InPool: true, LastQuota: makeQuota(65, 10)},
		{ID: "acc-b", Adapter: accounts.AdapterAntigravity, Alias: "B", Auth: authRaw, InPool: true, LastQuota: makeQuota(15, 10)},
		{ID: "acc-low", Adapter: accounts.AdapterAntigravity, Alias: "Low", Auth: authRaw, InPool: true, LastQuota: makeQuota(10, 10)},
		{ID: "acc-mid", Adapter: accounts.AdapterAntigravity, Alias: "Mid", Auth: authRaw, InPool: true, LastQuota: makeQuota(25, 10)},
		{ID: "acc-dead", Adapter: accounts.AdapterAntigravity, Alias: "Dead", Auth: authRaw, InPool: true, LastQuota: makeQuota(100, 100)},
	})

	st, err := store.OpenTest(filepath.Join(t.TempDir(), "isolation.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	type rec struct {
		adapter, model, sessionID, accID, prompt string
	}
	var mu sync.Mutex
	var calls []rec
	bShould429 := true

	reg := runtime.NewDefaultRegistry()
	reg.Register("antigravity", &runtime.MockRunner{
		Handler: func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			accID := req.Env["TEST_ACC"]
			mu.Lock()
			calls = append(calls, rec{"antigravity", req.Model, req.SessionID, accID, req.Prompt})
			failB := bShould429 && accID == "acc-b"
			mu.Unlock()
			if failB {
				emit(runtime.Event{Kind: runtime.EventError, Err: "HTTP 429: quota exhausted"})
				return
			}
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + accID, Model: req.Model})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok:" + accID})
		},
	})
	reg.Register("pi", &runtime.MockRunner{
		Handler: func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			mu.Lock()
			calls = append(calls, rec{"pi", req.Model, req.SessionID, req.Env["TEST_ACC"], req.Prompt})
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-pi", Model: req.Model})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok:pi"})
		},
	})

	eng := engine.New(st, reg)
	eng.SetAccountLaunchStagger(0)
	eng.SetFallbackInstructionsResolver(func(adapter string) string {
		return "CLI_ONLY_" + strings.ToUpper(adapter)
	})
	srv := New(st, eng, reg)
	defer srv.Close()
	srv.SetAccountsManager(mgr)
	srv.harnessState.mu.Lock()
	srv.harnessState.cache = []runtime.DetectedHarness{
		{ID: "antigravity", Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
		{ID: "pi", Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
	}
	srv.harnessState.mu.Unlock()

	eng.SetBeforeRunHook(func(ctx context.Context, req engine.TurnBindingRequest) (engine.TurnAccountBinding, error) {
		b, err := srv.prepareTurnAccountBinding(ctx, mgr, req)
		if b.Route != nil {
			if b.ExtraEnv == nil {
				b.ExtraEnv = map[string]string{}
			}
			b.ExtraEnv["TEST_ACC"] = b.Route.AccountID
		}
		return b, err
	})
	eng.SetOnQuotaExhaustedHook(func(ctx context.Context, req engine.TurnBindingRequest) (engine.TurnAccountBinding, bool) {
		b, ok := srv.handleTurnQuotaExhausted(ctx, mgr, req)
		if ok && b.Route != nil {
			if b.ExtraEnv == nil {
				b.ExtraEnv = map[string]string{}
			}
			b.ExtraEnv["TEST_ACC"] = b.Route.AccountID
		}
		return b, ok
	})

	// Case A: Balance picks B (15%) over A (65%), legacy empty route_json session MUST NOT leak to B,
	// and when B hits 429 it MUST fail over to healthy primary A (not skip A to Gemini!).
	balAg, _ := st.CreateAgent(ctx, store.Agent{
		ID: "bal-fail", Name: "BalFail", DisplayName: "均衡猫", CustomName: true, RoutePolicy: store.RoutePolicyBalance,
		Routes: []store.AgentRoute{
			{Adapter: "antigravity", AccountID: "acc-a", Model: "claude-opus-5-5"},
			{Adapter: "antigravity", AccountID: "acc-b", Model: "claude-opus-5-5"},
			{Adapter: "antigravity", AccountID: "acc-a", Model: "gemini-4-neon"},
		},
		Available: true,
	})
	tpBal, _ := st.CreateTopic(ctx, store.Topic{Title: "bal-fail"}, nil)
	_ = st.UpsertAgentSession(ctx, store.AgentSession{TopicID: tpBal.ID, AgentID: balAg.ID, CLISessionID: "legacy-session-A"})
	_, _ = eng.PostUserMessage(ctx, engine.PostInput{TopicID: tpBal.ID, Content: "@BalFail run"})
	eng.Wait()

	mu.Lock()
	if len(calls) != 2 || calls[0].accID != "acc-b" || calls[0].sessionID != "" ||
		calls[1].accID != "acc-a" || calls[1].model != "claude-opus-5-5" || calls[1].sessionID != "" {
		mu.Unlock()
		t.Fatalf("expected B(no legacy session) -> failover healthy A(claude), got %+v", calls)
	}
	calls = nil
	mu.Unlock()

	// Case B: Idle balance does NOT self-count route[0] concurrency: Low(10%) beats Mid(25%).
	_, _ = st.CreateAgent(ctx, store.Agent{
		ID: "idle-bal", Name: "IdleBal", DisplayName: "空闲均衡", CustomName: true, RoutePolicy: store.RoutePolicyBalance,
		Routes: []store.AgentRoute{
			{Adapter: "antigravity", AccountID: "acc-low", Model: "claude-opus-5-5"},
			{Adapter: "antigravity", AccountID: "acc-mid", Model: "claude-opus-5-5"},
		},
		Available: true,
	})
	tpIdle, _ := st.CreateTopic(ctx, store.Topic{Title: "idle-bal"}, nil)
	_, _ = eng.PostUserMessage(ctx, engine.PostInput{TopicID: tpIdle.ID, Content: "@IdleBal run"})
	eng.Wait()

	mu.Lock()
	if len(calls) != 1 || calls[0].accID != "acc-low" {
		mu.Unlock()
		t.Fatalf("expected idle balance to pick primary acc-low (10%% < 25%%), got %+v", calls)
	}
	calls = nil
	mu.Unlock()

	// Case C: Shrunk single-route agent [acc-b] with leftover session owned by acc-a clears session.
	bShould429 = false
	shrunkAg, _ := st.CreateAgent(ctx, store.Agent{
		ID: "shrunk", Name: "Shrunk", DisplayName: "缩编猫", CustomName: true,
		Adapter: "antigravity", AccountID: "acc-b", Model: "claude-opus-5-5", Available: true,
	})
	tpShrunk, _ := st.CreateTopic(ctx, store.Topic{Title: "shrunk"}, nil)
	oldRouteA := store.AgentRoute{Adapter: "antigravity", AccountID: "acc-a", Model: "claude-opus-5-5"}
	_ = st.UpsertAgentSession(ctx, store.AgentSession{TopicID: tpShrunk.ID, AgentID: shrunkAg.ID, CLISessionID: "stale-A", Route: &oldRouteA})
	_, _ = eng.PostUserMessage(ctx, engine.PostInput{TopicID: tpShrunk.ID, Content: "@Shrunk run"})
	eng.Wait()

	mu.Lock()
	if len(calls) != 1 || calls[0].sessionID != "" {
		mu.Unlock()
		t.Fatalf("expected stale acc-a session cleared on shrunk acc-b agent, got %+v", calls)
	}
	calls = nil
	mu.Unlock()

	// Case D: Initial turn directly picking secondary CLI (pi) receives Pi instructions, NOT Antigravity's.
	_, _ = st.CreateAgent(ctx, store.Agent{
		ID: "cross-cli", Name: "CrossCLI", DisplayName: "跨CLI猫", CustomName: true,
		Routes: []store.AgentRoute{
			{Adapter: "antigravity", AccountID: "acc-dead", Model: "claude-opus-5-5"},
			{Adapter: "pi", Model: "openrouter/claude-opus-4-6"},
		},
		Available: true,
	})
	tpCross, _ := st.CreateTopic(ctx, store.Topic{Title: "cross-cli"}, nil)
	_, _ = eng.PostUserMessage(ctx, engine.PostInput{TopicID: tpCross.ID, Content: "@CrossCLI run"})
	eng.Wait()

	mu.Lock()
	defer mu.Unlock()
	if len(calls) != 1 || calls[0].adapter != "pi" {
		t.Fatalf("expected initial direct pick of pi, got %+v", calls)
	}
	if !strings.Contains(calls[0].prompt, "CLI_ONLY_PI") || strings.Contains(calls[0].prompt, "CLI_ONLY_ANTIGRAVITY") {
		t.Fatalf("expected Pi-specific fallback instructions without Antigravity leak, prompt=%q", calls[0].prompt)
	}
}

func TestSingleRoutePiQuotaReportedOnce(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	mgr := setupMultiRouteAccountVault(t, nil)

	st, err := store.OpenTest(filepath.Join(t.TempDir(), "pi-quota.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	reg.Register("pi", &runtime.MockRunner{
		Handler: func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventError, Err: "HTTP 429: quota exhausted"})
		},
	})
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	srv.SetAccountsManager(mgr)
	srv.harnessState.mu.Lock()
	srv.harnessState.cache = []runtime.DetectedHarness{
		{ID: "pi", Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
	}
	srv.harnessState.mu.Unlock()

	_, err = st.CreateAgent(ctx, store.Agent{
		ID: "pi-single", Name: "PiSingle", DisplayName: "单路由Pi", CustomName: true,
		Adapter: "pi", Model: "openrouter/claude-opus-4-6", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "pi-quota"}, nil)
	if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: tp.ID, Content: "@PiSingle hi"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	exhaustions := srv.snapshotQuotaExhaustions(time.Now().UTC())
	if len(exhaustions) != 1 {
		t.Fatalf("expected 1 quota exhaustion entry, got %d: %+v", len(exhaustions), exhaustions)
	}
	for _, ex := range exhaustions {
		if ex.consecutive != 1 || ex.expiresAt.Sub(ex.recordedAt) != defaultUnverifiableQuotaBackoff[0] {
			t.Fatalf("expected single report (consecutive=1, cooldown=%v), got consecutive=%d cooldown=%v",
				defaultUnverifiableQuotaBackoff[0], ex.consecutive, ex.expiresAt.Sub(ex.recordedAt))
		}
	}
}

// serial: mutates global plugin registries via runtime.RegisterPluginSpecs / accounts.RegisterPluginDrivers.
func TestProbeLessMultiRouteSameAccountModelScopedCooldownAndFailover(t *testing.T) {
	isolateAccountsTestEnv(t)
	ctx := context.Background()

	const pluginID = "probeless-multi-model"
	runtime.RegisterPluginSpecs([]runtime.AdapterSpec{
		{ID: pluginID, Label: "ProbeLess", Binary: "probeless-cli"},
	})
	accounts.RegisterPluginDrivers([]accounts.AccountDriver{
		accounts.NewPluginDriver(accounts.PluginDriverConfig{
			ID:                 pluginID,
			AccountKind:        "account",
			SupportsQuota:      false,
			SupportsAutoSwitch: true,
		}),
	})
	t.Cleanup(func() {
		runtime.RegisterPluginSpecs(nil)
		accounts.RegisterPluginDrivers(nil)
	})

	st, err := store.OpenTest(filepath.Join(t.TempDir(), "probeless-routes.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	var mu sync.Mutex
	var calledModels []string
	reg := runtime.NewDefaultRegistry()
	reg.Register(pluginID, &runtime.MockRunner{
		Handler: func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			mu.Lock()
			calledModels = append(calledModels, req.Model)
			mu.Unlock()
			if req.Model == "model-a" {
				emit(runtime.Event{Kind: runtime.EventError, Err: `[Session Error] {"error":{"message":"Token消耗过快，已达到每日Token上限【16亿】【429】","retry_after":-1}}`})
				return
			}
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.Model, Model: req.Model})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok from " + req.Model})
		},
	})

	eng := engine.New(st, reg)
	eng.SetAccountLaunchStagger(0)
	srv := New(st, eng, reg)
	defer srv.Close()
	srv.harnessState.mu.Lock()
	srv.harnessState.cache = []runtime.DetectedHarness{
		{ID: pluginID, Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
	}
	srv.harnessState.mu.Unlock()

	eng.SetBeforeRunHook(func(ctx context.Context, req engine.TurnBindingRequest) (engine.TurnAccountBinding, error) {
		return srv.prepareTurnAccountBinding(ctx, nil, req)
	})
	eng.SetOnQuotaExhaustedHook(func(ctx context.Context, req engine.TurnBindingRequest) (engine.TurnAccountBinding, bool) {
		return srv.handleTurnQuotaExhausted(ctx, nil, req)
	})

	ag, err := st.CreateAgent(ctx, store.Agent{
		ID: "pm-cat", Name: "PMCat", DisplayName: "多模猫", CustomName: true,
		Routes: []store.AgentRoute{
			{Adapter: pluginID, AccountID: "acct-shared", Model: "model-a"},
			{Adapter: pluginID, AccountID: "acct-shared", Model: "model-b"},
			{Adapter: pluginID, AccountID: "acct-shared", Model: "model-c"},
		},
		Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Turn 1: model-a hits daily token limit -> fails over within the same turn to model-b (same account).
	tp1, _ := st.CreateTopic(ctx, store.Topic{Title: "turn-1"}, nil)
	if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: tp1.ID, Content: "@PMCat 开始"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	mu.Lock()
	got1 := append([]string(nil), calledModels...)
	calledModels = nil
	mu.Unlock()
	if len(got1) != 2 || got1[0] != "model-a" || got1[1] != "model-b" {
		t.Fatalf("expected same-turn failover model-a -> model-b, got %v", got1)
	}

	// Readiness check: model-a is cooled down, while sibling models on the same account stay healthy (agent stays callable).
	eval := srv.EvaluateAgentsReadiness(ctx, []store.Agent{ag})[0]
	if eval.QuotaExhausted {
		t.Fatalf("agent with healthy same-account backup models must not be marked QuotaExhausted: %+v", eval)
	}
	env := srv.snapshotRouteEvalEnv(ctx, time.Now().UTC())
	if !srv.evaluateRouteHealth(ag, ag.Routes[0], env).quotaExhausted {
		t.Fatal("expected failed model-a route to be in cooldown")
	}
	if srv.evaluateRouteHealth(ag, ag.Routes[1], env).quotaExhausted || srv.evaluateRouteHealth(ag, ag.Routes[2], env).quotaExhausted {
		t.Fatal("same-account backup models model-b / model-c must not inherit model-a cooldown")
	}

	// Turn 2 (brand new topic): immediately skips cooled-down model-a and runs on model-b directly.
	tp2, _ := st.CreateTopic(ctx, store.Topic{Title: "turn-2"}, nil)
	if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: tp2.ID, Content: "@PMCat 继续"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	mu.Lock()
	got2 := append([]string(nil), calledModels...)
	mu.Unlock()
	if len(got2) != 1 || got2[0] != "model-b" {
		t.Fatalf("expected fresh topic to skip cooled model-a and pick model-b directly, got %v", got2)
	}

	// Turn 3 on a topic with sticky route pinned to model-b: model-b enters a long TPD retry
	// sleep -> aborted immediately on EventRetry, overrides topic sticky binding, cools model-b
	// only, and fails over in-turn to model-c.
	modelBHits := 0
	reg.Register(pluginID, &runtime.MockRunner{
		Handler: func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			mu.Lock()
			calledModels = append(calledModels, req.Model)
			if req.Model == "model-b" {
				modelBHits++
			}
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.Model, Model: req.Model})
			if req.Model == "model-b" {
				emit(runtime.Event{
					Kind:         runtime.EventRetry,
					RetryPhase:   "start",
					RetryAttempt: 2,
					Err:          `[Session Error] {"error":{"message":"429 Token消耗过快，已达到每日Token上限(TPD)"}}`,
				})
				<-runCtx.Done()
				emit(runtime.Event{Kind: runtime.EventError, Err: "已取消执行"})
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok from " + req.Model})
		},
	})
	mu.Lock()
	calledModels = nil
	mu.Unlock()
	if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: tp2.ID, Content: "@PMCat 下一轮"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	mu.Lock()
	got3 := append([]string(nil), calledModels...)
	gotBHits := modelBHits
	mu.Unlock()
	if gotBHits != 1 || len(got3) != 2 || got3[0] != "model-b" || got3[1] != "model-c" {
		t.Fatalf("expected sticky topic failover model-b -> model-c, got hits=%d calls=%v", gotBHits, got3)
	}
	sessAfter, err := st.GetAgentSession(ctx, tp2.ID, ag.ID)
	if err != nil || sessAfter.Route == nil || sessAfter.Route.Model != "model-c" {
		t.Fatalf("expected topic sticky route updated to model-c, got %+v err=%v", sessAfter.Route, err)
	}
}
