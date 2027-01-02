package server

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

func TestUsageEndpoints(t *testing.T) {
	t.Parallel()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()
	ctx := context.Background()

	proj, err := st.EnsureProject(ctx, "demo-proj", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ag, err := st.CreateAgent(ctx, store.Agent{
		Name: "codex-cat", DisplayName: "Codex", Adapter: "codex", Model: "gpt-6-sol", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "API 用量测试", PreferredAgentIDs: []string{ag.ID}}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: topic.ID, SenderType: store.SenderAgent, SenderName: ag.DisplayName,
		AgentID: ag.ID, Content: "done", Status: store.StatusComplete,
		Usage: &store.Usage{
			InputTokens: 5000, OutputTokens: 1200, CacheReadTokens: 15000,
			Model: "gpt-6-sol", Adapter: "codex", DurationMS: 3200, TTFTMS: 400, ToolCalls: 2,
		},
	}); err != nil {
		t.Fatal(err)
	}

	// 1. Summary
	var sum usage.SummaryResponse
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/usage/summary?period=7d&tz=Asia/Shanghai", nil), http.StatusOK, &sum)
	if sum.Totals.Calls != 1 || sum.Totals.TotalTokens != 21200 || sum.Totals.CostUSD <= 0 {
		t.Fatalf("unexpected summary totals: %+v", sum.Totals)
	}

	// 2. Save custom settings (CNY + custom model price) and verify immediate reflection
	if rec := doReq(t, h, http.MethodPut, "/api/v1/usage/settings", usage.Settings{
		Currency:     "CNY",
		USDToCNY:     7.3,
		CustomPrices: map[string]usage.ModelPrice{"gpt-6-sol": {Input: 100, Output: 200, CacheRead: 10}},
	}); rec.Code != http.StatusOK {
		t.Fatalf("save settings status=%d body=%s", rec.Code, rec.Body.String())
	}
	var sum2 usage.SummaryResponse
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/usage/summary?period=7d", nil), http.StatusOK, &sum2)
	if sum2.Currency != "CNY" || sum2.USDToCNY != 7.3 || len(sum2.ByModel) != 1 || sum2.ByModel[0].PriceSource != "custom" {
		t.Fatalf("custom settings not applied: %+v", sum2)
	}

	// 3. Requests, CSV & Heatmap
	var led usage.LedgerResponse
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/usage/requests?period=7d&splitBy=agent", nil), http.StatusOK, &led)
	if led.TotalRows != 1 || len(led.Rows) != 1 || led.Rows[0].TopicTitle != "API 用量测试" {
		t.Fatalf("unexpected ledger: %+v", led)
	}
	if rec := doReq(t, h, http.MethodGet, "/api/v1/usage/requests.csv?period=7d", nil); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "gpt-6-sol") {
		t.Fatalf("csv failed status=%d", rec.Code)
	}
	if rec := doReq(t, h, http.MethodGet, "/api/v1/usage/heatmap?tz=Asia/Shanghai", nil); rec.Code != http.StatusOK {
		t.Fatalf("heatmap status=%d", rec.Code)
	}
}

func TestUsageEndpointsResolveHarnessCanonicalModel(t *testing.T) {
	t.Parallel()
	srv, st, _, _ := newTestServer(t)
	srv.harnessState.mu.Lock()
	srv.harnessState.cache = []runtime.DetectedHarness{{
		ID: "profile-cli",
		ModelOptions: []runtime.ModelOption{{
			ID: "a1b2c3d4e5f6", Label: "Profile A", ResolvedModel: "vendor-model-alpha",
		}},
	}}
	srv.harnessState.mu.Unlock()
	h := srv.Handler()
	ctx := context.Background()

	ag, err := st.CreateAgent(ctx, store.Agent{
		Name: "p1", DisplayName: "ProfileCLI", Adapter: "profile-cli", Model: "a1b2c3d4e5f6", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "归并接口测试", PreferredAgentIDs: []string{ag.ID}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range []string{"a1b2c3d4e5f6", "vendor/a1b2c3d4e5f6", "vendor-model-alpha"} {
		if _, err := st.CreateMessage(ctx, store.Message{
			TopicID: topic.ID, SenderType: store.SenderAgent, SenderName: ag.DisplayName,
			AgentID: ag.ID, Content: "done", Status: store.StatusComplete,
			Usage: &store.Usage{InputTokens: 1000, OutputTokens: 200, Model: m, Adapter: "profile-cli"},
		}); err != nil {
			t.Fatal(err)
		}
	}

	var sum usage.SummaryResponse
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/usage/summary?period=7d", nil), http.StatusOK, &sum)
	if len(sum.ByModel) != 1 || sum.ByModel[0].Model != "vendor-model-alpha" || sum.ByModel[0].Totals.Calls != 3 {
		t.Fatalf("expected merged canonical model in summary, got %+v", sum.ByModel)
	}

	var led usage.LedgerResponse
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/usage/requests?period=7d&model=vendor-model-alpha", nil), http.StatusOK, &led)
	if led.TotalRows != 3 || len(led.Models) != 1 || led.Models[0].ID != "vendor-model-alpha" {
		t.Fatalf("expected merged ledger filter/facets, got total=%d models=%+v", led.TotalRows, led.Models)
	}

	recCSV := doReq(t, h, http.MethodGet, "/api/v1/usage/requests.csv?period=7d", nil)
	if recCSV.Code != http.StatusOK || strings.Contains(recCSV.Body.String(), "a1b2c3d4e5f6") || !strings.Contains(recCSV.Body.String(), "vendor-model-alpha") {
		t.Fatalf("csv should export canonical model: status=%d body=%s", recCSV.Code, recCSV.Body.String())
	}
}

func TestUsageBillingResolverClassifiesAccountsAndProviderKeys(t *testing.T) {
	t.Parallel()
	snap := accounts.ListSnapshot{
		Accounts: []accounts.AccountView{
			{ID: "c1", Adapter: accounts.AdapterCodex, Alias: "主号", AuthKind: accounts.AuthKindOAuth},
			{ID: "d1", Adapter: accounts.AdapterDeepSeek, Email: "DS@Example.com", AuthKind: accounts.AuthKindAPIKey},
			{ID: "p1", Adapter: accounts.AdapterPi, User: "pi-ultra", Plan: "Ultra", AuthKind: accounts.AuthKindProfile},
			{ID: "p2", Adapter: accounts.AdapterPi, Alias: "Pi BYOK", AuthKind: accounts.AuthKindProfile},
		},
		Providers: []accounts.APIProviderView{
			{Name: "Shared", Keys: []accounts.APIProviderKeyView{{Alias: "默认 Key"}, {Alias: "KeyB"}}},
			{Name: "Go Sub", Preset: "opencode-go", BaseURL: "https://opencode.ai/inference/go", Keys: []accounts.APIProviderKeyView{{Alias: "默认 Key"}, {Alias: "KeyB"}}},
		},
	}
	resolve := billingResolverFromSnapshot(snap)
	cases := []struct{ adapter, account, want string }{
		{"codex", "主号", "subscription"}, {"deepseek", "ds@example.com", "api"},
		{"pi", "pi-ultra", "subscription"}, {"pi", "Pi BYOK", "unknown"},
		{"opencode", "Shared", "api"}, {"codex", "Shared · KeyB", "api"},
		{"opencode", "Go Sub", "subscription"}, {"deepseek", "Go Sub · KeyB", "subscription"},
		{"codex", "", "unknown"}, {"codex", "missing", "unknown"},
	}
	for _, tc := range cases {
		if got := resolve(tc.adapter, tc.account); got != tc.want {
			t.Errorf("%s/%s: got %q want %q", tc.adapter, tc.account, got, tc.want)
		}
	}
}

func TestUsageRequestsCSVFormulaInjectionAndHeaders(t *testing.T) {
	t.Parallel()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()
	ctx := context.Background()

	proj, err := st.EnsureProject(ctx, "+proj-danger", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ag, err := st.CreateAgent(ctx, store.Agent{
		Name: "agent-csv", DisplayName: "@agent-bot", Adapter: "codex", Model: "-model-v1", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name, topicTitle, model, adapter, errorText  string
		wantTopic, wantModel, wantAdapter, wantError string
		inputTokens, outputTokens                    int
	}{
		{
			"issue-170-repro-equals-quotes-commas",
			`=1+1,"a,b",c`, "-model-v1", "codex", "\t=HYPERLINK(\"http://example.com\")",
			`'=1+1,"a,b",c`, "'-model-v1", "codex", "'\t=HYPERLINK(\"http://example.com\")",
			120, 32,
		},
		{
			"leading-spaces-and-cr-and-newlines",
			"+SUM(1,2)\nline2", "@cmd", "-codex", "   +cmd|' /C calc'!A0",
			"'+SUM(1,2)\nline2", "'@cmd", "'-codex", "'   +cmd|' /C calc'!A0",
			200, 50,
		},
		{
			"leading-cr-error",
			"-2+3", "=model", "codex", "\r=1+1",
			"'-2+3", "'=model", "codex", "'\r=1+1",
			250, 60,
		},
		{
			"normal-text-with-commas-quotes-newlines-unchanged",
			"正常标题, \"带引号\"\n第二行", "gpt-6-sol", "codex", "rate limited: a=b, retry-after=5",
			"正常标题, \"带引号\"\n第二行", "gpt-6-sol", "codex", "rate limited: a=b, retry-after=5",
			300, 80,
		},
	}

	for _, tc := range cases {
		topic, err := st.CreateTopic(ctx, store.Topic{Title: tc.topicTitle, PreferredAgentIDs: []string{ag.ID}}, []string{proj.ID})
		if err != nil {
			t.Fatalf("%s: create topic: %v", tc.name, err)
		}
		if _, err := st.CreateMessage(ctx, store.Message{
			TopicID: topic.ID, SenderType: store.SenderAgent, SenderName: ag.DisplayName,
			AgentID: ag.ID, Content: "ok", Status: store.StatusComplete, ErrorText: tc.errorText,
			Usage: &store.Usage{
				InputTokens: tc.inputTokens, OutputTokens: tc.outputTokens,
				Model: tc.model, Adapter: tc.adapter, DurationMS: 8005, TTFTMS: 4, ToolCalls: 2,
			},
		}); err != nil {
			t.Fatalf("%s: create message: %v", tc.name, err)
		}
	}

	recCSV := doReq(t, h, http.MethodGet, `/api/v1/usage/requests.csv?period=7d&tz=UTC`, nil)
	if recCSV.Code != http.StatusOK {
		t.Fatalf("csv status=%d body=%s", recCSV.Code, recCSV.Body.String())
	}
	if got := recCSV.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("X-Content-Type-Options=%q want nosniff", got)
	}
	if got := recCSV.Header().Get("Content-Type"); got != "text/csv; charset=utf-8" {
		t.Fatalf("Content-Type=%q want text/csv; charset=utf-8", got)
	}

	raw := recCSV.Body.Bytes()
	if !bytes.HasPrefix(raw, []byte{0xEF, 0xBB, 0xBF}) {
		t.Fatal("expected UTF-8 BOM prefix")
	}
	if !strings.Contains(string(raw), `"'=1+1,""a,b"",c"`) {
		t.Fatalf("expected neutralized and RFC4180-quoted repro cell in CSV:\n%s", string(raw))
	}

	rows, err := csv.NewReader(bytes.NewReader(raw[3:])).ReadAll()
	if err != nil || len(rows) != 1+len(cases) {
		t.Fatalf("parse CSV: rows=%d err=%v\nraw:\n%s", len(rows), err, string(raw))
	}
	byInput := make(map[string][]string, len(cases))
	for _, r := range rows[1:] {
		if len(r) != 21 {
			t.Fatalf("unexpected column count %d: %#v", len(r), r)
		}
		byInput[r[7]] = r
	}

	for _, tc := range cases {
		row := byInput[strconv.Itoa(tc.inputTokens)]
		if row == nil {
			t.Fatalf("%s: missing row for input_tokens=%d", tc.name, tc.inputTokens)
		}
		if strings.HasPrefix(row[0], "'") {
			t.Fatalf("%s: time column unexpectedly prefixed: %q", tc.name, row[0])
		}
		if row[1] != tc.wantTopic || row[2] != "'+proj-danger" || row[3] != "'@agent-bot" ||
			row[4] != tc.wantAdapter || row[5] != tc.wantModel || row[6] != "complete" || row[19] != tc.wantError || row[20] != "unknown" {
			t.Fatalf("%s: row mismatch: %#v", tc.name, row)
		}
		for _, idx := range []int{7, 8, 9, 10, 11, 12, 13, 15, 16, 17, 18} {
			if strings.HasPrefix(row[idx], "'") {
				t.Fatalf("%s: numeric col %d unexpectedly prefixed: %q", tc.name, idx, row[idx])
			}
		}
		if row[15] != "8005" || row[16] != "4" || row[18] != "2" {
			t.Fatalf("%s: unexpected numeric metrics duration=%q ttft=%q tools=%q", tc.name, row[15], row[16], row[18])
		}
	}

	// Verify Content-Disposition sanitizes hostile period characters.
	recBad := doReq(t, h, http.MethodGet, "/api/v1/usage/requests.csv?period=7d%22%3Bevil", nil)
	if disp := recBad.Header().Get("Content-Disposition"); strings.Contains(disp, ";evil") || strings.Count(disp, `"`) != 2 {
		t.Fatalf("Content-Disposition not sanitized: %q", disp)
	}
}

func writeMultiAcctTestFile(t *testing.T, p, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		t.Fatalf("mkdir %s: %v", p, err)
	}
	if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
		t.Fatalf("write %s: %v", p, err)
	}
}

func TestQuotaSnapshotIncludesSecondaryAccountsAcrossHarnesses(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	for k, v := range map[string]string{
		"HOME": tmp, "USERPROFILE": tmp,
		"XDG_CONFIG_HOME": filepath.Join(tmp, ".config"), "XDG_DATA_HOME": filepath.Join(tmp, ".local", "share"),
		"CODEX_HOME": filepath.Join(tmp, ".codex"), "GROK_HOME": filepath.Join(tmp, ".grok"),
		"CLAUDE_CONFIG_DIR": filepath.Join(tmp, ".claude"),
	} {
		t.Setenv(k, v)
	}

	srv, _, _, _ := newTestServer(t)
	mgr := newTestAccountsManager(filepath.Join(tmp, "accounts.json"))

	importAcc := func(adapter, relPath, body, alias string) accounts.AccountView {
		iso := t.TempDir()
		writeMultiAcctTestFile(t, filepath.Join(iso, relPath), body)
		acc, err := mgr.ImportFromIsolatedDir(ctx, adapter, iso, alias)
		if err != nil {
			t.Fatalf("import %s: %v", adapter, err)
		}
		return acc
	}
	agyRel := filepath.Join(".gemini", "antigravity-cli", "antigravity-oauth-token")
	v1 := importAcc(accounts.AdapterAntigravity, agyRel, `{"id_token_email":"first@gmail.com","token":{"access_token":"a1","refresh_token":"r1"}}`, "主号")
	v2 := importAcc(accounts.AdapterAntigravity, agyRel, `{"id_token_email":"second@gmail.com","token":{"access_token":"a2","refresh_token":"r2"}}`, "备号")
	c1 := importAcc(accounts.AdapterCodex, "auth.json", `{"tokens":{"access_token":"c1","id_token":"","account_id":"acct-1"},"email":"codex1@example.com"}`, "")
	c2 := importAcc(accounts.AdapterCodex, "auth.json", `{"tokens":{"access_token":"c2","id_token":"","account_id":"acct-2"},"email":"codex2@example.com"}`, "")

	srv.SetAccountsManager(mgr)
	var imported []usage.QuotaCard
	for _, card := range srv.quotas.Snapshot(ctx, 0).Cards {
		if card.Provider == "codex" || card.Provider == "agy" {
			imported = append(imported, card)
		}
	}
	if len(imported) != 4 ||
		imported[0].Provider != "codex" || imported[0].AccountID != c1.ID || imported[0].Alias != "" ||
		imported[1].Provider != "codex" || imported[1].AccountID != c2.ID ||
		imported[2].Provider != "agy" || imported[2].AccountID != v1.ID || imported[2].Alias != "主号" ||
		imported[3].Provider != "agy" || imported[3].AccountID != v2.ID || imported[3].Alias != "备号" {
		t.Fatalf("unexpected account cards: %+v", imported)
	}

	var got usage.QuotasResponse
	mustJSON(t, doReq(t, srv.Handler(), http.MethodGet, "/api/v1/usage/quotas?days=0&provider=codex", nil), http.StatusOK, &got)
}

func TestQuotaHistorySSEAndDefaults(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := time.Now().UTC()
	card := usage.QuotaCard{Provider: "opencode-go", Name: "OpenCode Go", Windows: []usage.QuotaWindow{{Name: "5 小时", UsedPercent: 25}}}
	cache, _ := json.Marshal(map[string]any{"lastSweepAt": now, "entries": map[string]any{card.Provider: map[string]any{"card": card, "cachedAt": now}}})
	if err := st.SetSetting(ctx, "usage_quotas_cache_v1", string(cache)); err != nil {
		t.Fatal(err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	srv.quotas.RecordCardSnapshots(ctx, card, now.AddDate(0, 0, -20))
	events, stop := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer stop()
	srv.publishEnrichedUsageQuotas(ctx)
	select {
	case e := <-events:
		res, ok := e.Data.(usage.QuotasResponse)
		if !ok || len(res.Cards) != 1 || len(res.Cards[0].Windows[0].History) != 1 {
			t.Fatalf("SSE history missing: %+v", e)
		}
	case <-time.After(time.Second):
		t.Fatal("missing SSE")
	}
	for query, want := range map[string]int{"?provider=opencode_go": 1, "?provider=opencodego&days=0": 0} {
		var res usage.QuotasResponse
		mustJSON(t, doReq(t, srv.Handler(), http.MethodGet, "/api/v1/usage/quotas"+query, nil), http.StatusOK, &res)
		if len(res.Cards) != 1 || len(res.Cards[0].Windows[0].History) != want {
			t.Fatalf("query %s: unexpected history count %+v", query, res.Cards)
		}
	}
}

func TestAccountQuotaSharedAcrossEndpoints(t *testing.T) {
	t.Run("background quota recovery", func(t *testing.T) {
		tmp := isolateAccountsTestEnv(t)
		const adp = "quota-test"
		runtime.RegisterPluginSpecs([]runtime.AdapterSpec{{ID: adp}})
		defer runtime.RegisterPluginSpecs(nil)
		driver := accounts.NewPluginDriver(accounts.PluginDriverConfig{
			ID: adp, AccountKind: "account", SupportsQuota: true, SupportsAutoSwitch: true,
			ReadLiveHook: func(context.Context, string) ([]accounts.Account, string, bool) {
				return []accounts.Account{{ID: "a", User: "a", InPool: true, Auth: json.RawMessage("{}")}, {ID: "b", User: "b", InPool: true, Auth: json.RawMessage("{}")}}, "a", true
			},
			ProbeQuotaHook: func(_ context.Context, _ accounts.Account, active bool, now time.Time) (accounts.AccountQuota, bool, bool) {
				return accounts.AccountQuota{ReadAt: &now, Held: active, Windows: []accounts.QuotaWindow{{Name: "weekly", UsedPercent: 10}}}, false, true
			},
		})
		accounts.RegisterPluginDrivers([]accounts.AccountDriver{driver})
		defer accounts.RegisterPluginDrivers(nil)
		m := newTestAccountsManager(filepath.Join(tmp, "accounts.json"))
		defer m.Close()
		if _, err := m.SetAutoSwitch(adp, true); err != nil {
			t.Fatal(err)
		}
		s := &Server{}
		s.accounts.Store(m)
		a := store.Agent{ID: "test", Adapter: adp, Available: true}
		s.ReportAgentQuotaExhausted(a, "quota")
		done := make(chan int, 2)
		m.SetQuotaObserver(func(ctx context.Context, views []accounts.AccountView) {
			s.ReconcileQuotaObserverUpdates(ctx, views)
			done <- len(views)
		})
		qs := usage.NewQuotaService(nil)
		defer qs.Close()
		qs.SetAccountQuotaSource(accountQuotaSource{m})
		for _, force := range []bool{false, true} {
			qs.TriggerBackgroundRefresh(adp, force)
			select {
			case n := <-done:
				if (n == 2) != force || s.EvaluateAgentsReadiness(t.Context(), []store.Agent{a})[0].QuotaExhausted == force {
					t.Fatalf("force=%v probed=%d", force, n)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("no quota refresh")
			}
		}
		a.AccountID = "a"
		if _, ok := s.handleTurnQuotaExhausted(t.Context(), m, engine.TurnBindingRequest{Agent: a, ErrorKind: engine.ErrorKindQuotaExhausted, MidTurn: true, FailedAccountID: "b"}); ok {
			t.Fatal("pinned account switched")
		}
	})
	tmp := t.TempDir()
	for _, key := range []string{"HOME", "USERPROFILE", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME"} {
		t.Setenv(key, tmp)
	}
	ctx := context.Background()
	var calls atomic.Int32
	var expired atomic.Bool
	started, release := make(chan struct{}), make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			close(started)
			<-release
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()
	const adapter, id = "quota-test", "quota-test-user"
	runtime.RegisterPluginSpecs([]runtime.AdapterSpec{{ID: adapter}})
	defer runtime.RegisterPluginSpecs(nil)
	driver := accounts.NewPluginDriver(accounts.PluginDriverConfig{
		ID: adapter, AccountKind: "account", SupportsQuota: true, SupportsAutoSwitch: true,
		ReadLiveHook: func(context.Context, string) ([]accounts.Account, string, bool) {
			return []accounts.Account{{ID: id, User: "user", Auth: json.RawMessage("{}")}}, id, true
		},
		ProbeQuotaHook: func(ctx context.Context, acc accounts.Account, active bool, now time.Time) (accounts.AccountQuota, bool, bool) {
			req, _ := http.NewRequestWithContext(ctx, http.MethodGet, upstream.URL, nil)
			resp, err := upstream.Client().Do(req)
			if err != nil {
				return accounts.AccountQuota{Error: err.Error()}, false, true
			}
			defer resp.Body.Close()
			reset := now.Add(time.Hour)
			if expired.Load() {
				return accounts.AccountQuota{ReadAt: &now, Error: "unauthorized", Windows: []accounts.QuotaWindow{{Name: "weekly", UsedPercent: 37, ResetsAt: &reset}}}, true, true
			}
			return accounts.AccountQuota{ReadAt: &now, Windows: []accounts.QuotaWindow{{Name: "weekly", UsedPercent: 37, ResetsAt: &reset}}}, false, true
		},
	})
	accounts.RegisterPluginDrivers([]accounts.AccountDriver{driver})
	defer accounts.RegisterPluginDrivers(nil)

	mgr := newTestAccountsManager(filepath.Join(tmp, "accounts.json"))
	found := false
	for _, a := range mgr.Snapshot().Accounts {
		if a.ID == id && a.Active {
			found = true
		}
	}
	if !found {
		t.Fatal("first snapshot missing active account")
	}
	if _, err := mgr.SetAutoSwitch(adapter, true); err != nil {
		t.Fatal(err)
	}

	srv, _, eng, _ := newTestServer(t)
	srv.SetAccountsManager(mgr)
	h := srv.Handler()
	events, stop := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer stop()

	var wg sync.WaitGroup
	leader, stopLeader := context.WithCancel(ctx)
	defer stopLeader()
	wg.Go(func() { srv.quotas.GetQuotas(leader, true, adapter, 1) })
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		close(release)
		t.Fatal("account probe did not reach upstream")
	}
	stopLeader()
	wg.Go(func() { mgr.MaybeAutoSwitchForModel(ctx, adapter, "", false) })
	waiter, cancel := context.WithTimeout(ctx, 50*time.Millisecond)
	_, waitErr := mgr.ProbeQuota(waiter, id)
	cancel()
	if !errors.Is(waitErr, context.DeadlineExceeded) {
		t.Errorf("waiting probe: %v", waitErr)
	}
	close(release)
	wg.Wait()
	select {
	case event := <-events:
		if event.Type != "usage_quotas_updated" {
			t.Errorf("unexpected event: %s", event.Type)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("missing quota update")
	}

	var snap accounts.ListSnapshot
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/accounts?snapshot=1", nil), http.StatusOK, &snap)
	var quotas usage.QuotasResponse
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/usage/quotas?provider="+adapter+"&days=1", nil), http.StatusOK, &quotas)
	var q *accounts.AccountQuota
	for _, a := range snap.Accounts {
		if a.ID == id {
			q = a.Quota
		}
	}
	if q == nil || len(q.Windows) != 1 || len(quotas.Cards) != 1 || len(quotas.Cards[0].Windows) != 1 {
		t.Fatalf("missing shared reading: %+v %+v", q, quotas)
	}
	card := quotas.Cards[0]
	win := card.Windows[0]
	if card.AccountID != id || !q.ReadAt.Equal(*card.ReadAt) || win.UsedPercent != q.Windows[0].UsedPercent ||
		!win.ResetsAt.Equal(*q.Windows[0].ResetsAt) || len(win.History) == 0 || calls.Load() != 1 {
		t.Fatalf("inconsistent reading/history or calls=%d: %+v %+v", calls.Load(), q, card)
	}

	if rec := doReq(t, h, http.MethodPost, "/api/v1/accounts/"+id+"/refresh", nil); rec.Code != http.StatusOK {
		t.Fatal(rec.Body.String())
	}
	quotas = usage.QuotasResponse{}
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/usage/quotas?provider="+adapter, nil), http.StatusOK, &quotas)
	if len(quotas.Cards) != 1 || !quotas.Cards[0].ReadAt.After(*card.ReadAt) || calls.Load() != 2 {
		t.Fatalf("manual refresh did not propagate: %+v, requests=%d", quotas, calls.Load())
	}

	expired.Store(true)
	if rec := doReq(t, h, http.MethodPost, "/api/v1/accounts/"+id+"/refresh", nil); rec.Code != http.StatusOK {
		t.Fatal(rec.Body.String())
	}
	quotas = usage.QuotasResponse{}
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/usage/quotas?provider="+adapter, nil), http.StatusOK, &quotas)
	if len(quotas.Cards) != 1 || !quotas.Cards[0].Lapsed || len(quotas.Cards[0].Windows) == 0 {
		t.Fatalf("missing lapsed state with cached windows: %+v", quotas)
	}
}

func TestBackgroundQuotaReminder(t *testing.T) {
	tmp := t.TempDir()
	for _, k := range []string{"HOME", "USERPROFILE", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME"} {
		t.Setenv(k, tmp)
	}
	const adapter = "quota-test"
	runtime.RegisterPluginSpecs([]runtime.AdapterSpec{{ID: adapter}})
	defer runtime.RegisterPluginSpecs(nil)
	driver := accounts.NewPluginDriver(accounts.PluginDriverConfig{
		ID: adapter, AccountKind: "account", SupportsQuota: true, SupportsAutoSwitch: true,
		ReadLiveHook: func(context.Context, string) ([]accounts.Account, string, bool) {
			var list []accounts.Account
			for _, id := range []string{"current", "spare", "other"} {
				list = append(list, accounts.Account{ID: id, User: id, InPool: true, Auth: json.RawMessage("{}")})
			}
			return list, "current", true
		},
		ProbeQuotaHook: func(_ context.Context, acc accounts.Account, active bool, now time.Time) (accounts.AccountQuota, bool, bool) {
			reset := now.Add(2 * time.Hour)
			if active {
				reset = now.Add(48 * time.Hour)
			}
			return accounts.AccountQuota{ReadAt: &now, Windows: []accounts.QuotaWindow{
				{Group: "Gemini Models", Name: "7 天", UsedPercent: 70, SpanSeconds: 604800, ResetsAt: &reset},
				{Group: "Claude and GPT models", Name: "7 天", UsedPercent: 71, SpanSeconds: 604800, ResetsAt: &reset},
				{Group: "Gemini Models", Name: "5 小时", SpanSeconds: 18000, ResetsAt: &reset},
			}}, false, true
		},
	})
	accounts.RegisterPluginDrivers([]accounts.AccountDriver{driver})
	defer accounts.RegisterPluginDrivers(nil)
	mgr := newTestAccountsManager(filepath.Join(tmp, "accounts.json"))
	defer mgr.Close()
	source := accountQuotaSource{mgr}
	for n := 1; n <= 2; n++ {
		source.RefreshAccountQuotas(context.Background(), "", "", false, time.Minute, true)
		reads, alerts := 0, 0
		cards := source.AccountQuotaCards()
		for _, c := range cards {
			if c.ReadAt != nil {
				reads++
			}
			for i, w := range c.Windows {
				if w.ResetSoon {
					alerts++
					if *c.Active || i != 0 {
						t.Fatalf("wrong pool: %+v", c)
					}
				}
			}
		}
		if reads != n+1 || alerts != 1 {
			t.Fatalf("sweep %d: %+v", n, cards)
		}
	}
}
