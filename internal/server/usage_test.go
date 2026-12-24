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
	st, err := store.Open(filepath.Join(t.TempDir(), "usage.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	runners := runtime.NewDefaultRegistry()
	eng := engine.New(st, runners)
	srv := New(st, eng, runners)
	defer srv.Close()

	ctx := context.Background()

	proj, err := st.EnsureProject(ctx, "demo-proj", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ag, err := st.CreateAgent(ctx, store.Agent{
		Name:        "codex-cat",
		DisplayName: "Codex",
		Adapter:     "codex",
		Model:       "gpt-6-sol",
		Available:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "API 用量测试", PreferredAgentIDs: []string{ag.ID}}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.CreateMessage(ctx, store.Message{
		TopicID:    topic.ID,
		SenderType: store.SenderAgent,
		SenderName: ag.DisplayName,
		AgentID:    ag.ID,
		Content:    "done",
		Status:     store.StatusComplete,
		Usage: &store.Usage{
			InputTokens:     5000,
			OutputTokens:    1200,
			CacheReadTokens: 15000,
			Model:           "gpt-6-sol",
			Adapter:         "codex",
			DurationMS:      3200,
			TTFTMS:          400,
			ToolCalls:       2,
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Summary
	req := httptest.NewRequest(http.MethodGet, "/api/v1/usage/summary?period=7d&tz=Asia/Shanghai", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("summary status=%d body=%s", rec.Code, rec.Body.String())
	}
	var sum usage.SummaryResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &sum); err != nil {
		t.Fatal(err)
	}
	if sum.Totals.Calls != 1 || sum.Totals.TotalTokens != 21200 || sum.Totals.CostUSD <= 0 {
		t.Fatalf("unexpected summary totals: %+v", sum.Totals)
	}

	// 2. Save custom settings (CNY + custom model price)
	payload, _ := json.Marshal(usage.Settings{
		Currency: "CNY",
		USDToCNY: 7.3,
		CustomPrices: map[string]usage.ModelPrice{
			"gpt-6-sol": {Input: 100, Output: 200, CacheRead: 10},
		},
	})
	reqPut := httptest.NewRequest(http.MethodPut, "/api/v1/usage/settings", bytes.NewReader(payload))
	recPut := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recPut, reqPut)
	if recPut.Code != http.StatusOK {
		t.Fatalf("save settings status=%d body=%s", recPut.Code, recPut.Body.String())
	}

	// Verify summary reflects custom price & CNY immediately
	req2 := httptest.NewRequest(http.MethodGet, "/api/v1/usage/summary?period=7d", nil)
	rec2 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec2, req2)
	var sum2 usage.SummaryResponse
	_ = json.Unmarshal(rec2.Body.Bytes(), &sum2)
	if sum2.Currency != "CNY" || sum2.USDToCNY != 7.3 || len(sum2.ByModel) != 1 || sum2.ByModel[0].PriceSource != "custom" {
		t.Fatalf("custom settings not applied: %+v", sum2)
	}

	// 3. Requests & CSV & Heatmap
	reqLed := httptest.NewRequest(http.MethodGet, "/api/v1/usage/requests?period=7d&splitBy=agent", nil)
	recLed := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recLed, reqLed)
	if recLed.Code != http.StatusOK {
		t.Fatalf("requests status=%d", recLed.Code)
	}
	var led usage.LedgerResponse
	_ = json.Unmarshal(recLed.Body.Bytes(), &led)
	if led.TotalRows != 1 || len(led.Rows) != 1 || led.Rows[0].TopicTitle != "API 用量测试" {
		t.Fatalf("unexpected ledger: %+v", led)
	}

	reqCSV := httptest.NewRequest(http.MethodGet, "/api/v1/usage/requests.csv?period=7d", nil)
	recCSV := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recCSV, reqCSV)
	if recCSV.Code != http.StatusOK || !strings.Contains(recCSV.Body.String(), "gpt-6-sol") {
		t.Fatalf("csv failed status=%d", recCSV.Code)
	}

	reqHM := httptest.NewRequest(http.MethodGet, "/api/v1/usage/heatmap?tz=Asia/Shanghai", nil)
	recHM := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recHM, reqHM)
	if recHM.Code != http.StatusOK {
		t.Fatalf("heatmap status=%d", recHM.Code)
	}
}

func TestUsageRequestsCSVFormulaInjectionAndHeaders(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "usage-csv.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	runners := runtime.NewDefaultRegistry()
	eng := engine.New(st, runners)
	srv := New(st, eng, runners)
	defer srv.Close()

	ctx := context.Background()

	proj, err := st.EnsureProject(ctx, "+proj-danger", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ag, err := st.CreateAgent(ctx, store.Agent{
		Name:        "agent-csv",
		DisplayName: "@agent-bot",
		Adapter:     "codex",
		Model:       "-model-v1",
		Available:   true,
	})
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name         string
		topicTitle   string
		model        string
		adapter      string
		errorText    string
		wantTopic    string
		wantModel    string
		wantAdapter  string
		wantError    string
		inputTokens  int
		outputTokens int
	}{
		{
			name:         "issue-170-repro-equals-quotes-commas",
			topicTitle:   `=1+1,"a,b",c`,
			model:        "-model-v1",
			adapter:      "codex",
			errorText:    "\t=HYPERLINK(\"http://example.com\")",
			wantTopic:    `'=1+1,"a,b",c`,
			wantModel:    "'-model-v1",
			wantAdapter:  "codex",
			wantError:    "'\t=HYPERLINK(\"http://example.com\")",
			inputTokens:  120,
			outputTokens: 32,
		},
		{
			name:         "leading-spaces-and-cr-and-newlines",
			topicTitle:   "+SUM(1,2)\nline2",
			model:        "@cmd",
			adapter:      "-codex",
			errorText:    "   +cmd|' /C calc'!A0",
			wantTopic:    "'+SUM(1,2)\nline2",
			wantModel:    "'@cmd",
			wantAdapter:  "'-codex",
			wantError:    "'   +cmd|' /C calc'!A0",
			inputTokens:  200,
			outputTokens: 50,
		},
		{
			name:         "leading-cr-error",
			topicTitle:   "-2+3",
			model:        "=model",
			adapter:      "codex",
			errorText:    "\r=1+1",
			wantTopic:    "'-2+3",
			wantModel:    "'=model",
			wantAdapter:  "codex",
			wantError:    "'\r=1+1",
			inputTokens:  250,
			outputTokens: 60,
		},
		{
			name:         "normal-text-with-commas-quotes-newlines-unchanged",
			topicTitle:   "正常标题, \"带引号\"\n第二行",
			model:        "gpt-6-sol",
			adapter:      "codex",
			errorText:    "rate limited: a=b, retry-after=5",
			wantTopic:    "正常标题, \"带引号\"\n第二行",
			wantModel:    "gpt-6-sol",
			wantAdapter:  "codex",
			wantError:    "rate limited: a=b, retry-after=5",
			inputTokens:  300,
			outputTokens: 80,
		},
	}

	for _, tc := range cases {
		topic, err := st.CreateTopic(ctx, store.Topic{Title: tc.topicTitle, PreferredAgentIDs: []string{ag.ID}}, []string{proj.ID})
		if err != nil {
			t.Fatalf("%s: create topic: %v", tc.name, err)
		}
		_, err = st.CreateMessage(ctx, store.Message{
			TopicID:    topic.ID,
			SenderType: store.SenderAgent,
			SenderName: ag.DisplayName,
			AgentID:    ag.ID,
			Content:    "ok",
			Status:     store.StatusComplete,
			ErrorText:  tc.errorText,
			Usage: &store.Usage{
				InputTokens:  tc.inputTokens,
				OutputTokens: tc.outputTokens,
				Model:        tc.model,
				Adapter:      tc.adapter,
				DurationMS:   8005,
				TTFTMS:       4,
				ToolCalls:    2,
			},
		})
		if err != nil {
			t.Fatalf("%s: create message: %v", tc.name, err)
		}
	}

	reqCSV := httptest.NewRequest(http.MethodGet, `/api/v1/usage/requests.csv?period=7d&tz=UTC`, nil)
	recCSV := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recCSV, reqCSV)

	if recCSV.Code != http.StatusOK {
		t.Fatalf("csv status=%d body=%s", recCSV.Code, recCSV.Body.String())
	}
	if got := recCSV.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("X-Content-Type-Options=%q want %q", got, "nosniff")
	}
	if got := recCSV.Header().Get("Content-Type"); got != "text/csv; charset=utf-8" {
		t.Fatalf("Content-Type=%q want text/csv; charset=utf-8", got)
	}

	raw := recCSV.Body.Bytes()
	if !bytes.HasPrefix(raw, []byte{0xEF, 0xBB, 0xBF}) {
		t.Fatalf("expected UTF-8 BOM prefix")
	}
	// Verify raw RFC 4180 escaping on the Issue #170 repro string.
	if !strings.Contains(string(raw), `"'=1+1,""a,b"",c"`) {
		t.Fatalf("expected neutralized and RFC4180-quoted repro cell in CSV:\n%s", string(raw))
	}

	rows, err := csv.NewReader(bytes.NewReader(raw[3:])).ReadAll()
	if err != nil {
		t.Fatalf("parse CSV: %v\nraw:\n%s", err, string(raw))
	}
	if len(rows) != 1+len(cases) {
		t.Fatalf("rows=%d want %d", len(rows), 1+len(cases))
	}

	// Build map by input_tokens (unique per case) since rows are newest-first.
	byInput := make(map[string][]string, len(cases))
	for _, r := range rows[1:] {
		if len(r) != 20 {
			t.Fatalf("unexpected column count %d: %#v", len(r), r)
		}
		byInput[r[7]] = r
	}

	for _, tc := range cases {
		key := ""
		switch tc.inputTokens {
		case 120:
			key = "120"
		case 200:
			key = "200"
		case 250:
			key = "250"
		case 300:
			key = "300"
		}
		row := byInput[key]
		if row == nil {
			t.Fatalf("%s: missing row for input_tokens=%s", tc.name, key)
		}
		// Column 0: standard RFC3339 time must not be quoted with leading apostrophe.
		if strings.HasPrefix(row[0], "'") {
			t.Fatalf("%s: time column unexpectedly prefixed: %q", tc.name, row[0])
		}
		if row[1] != tc.wantTopic {
			t.Fatalf("%s: topic=%q want %q", tc.name, row[1], tc.wantTopic)
		}
		if row[2] != "'+proj-danger" {
			t.Fatalf("%s: project=%q want %q", tc.name, row[2], "'+proj-danger")
		}
		if row[3] != "'@agent-bot" {
			t.Fatalf("%s: agent=%q want %q", tc.name, row[3], "'@agent-bot")
		}
		if row[4] != tc.wantAdapter {
			t.Fatalf("%s: adapter=%q want %q", tc.name, row[4], tc.wantAdapter)
		}
		if row[5] != tc.wantModel {
			t.Fatalf("%s: model=%q want %q", tc.name, row[5], tc.wantModel)
		}
		if row[6] != "complete" {
			t.Fatalf("%s: status=%q want complete", tc.name, row[6])
		}
		// Numeric columns must remain raw numbers without leading single quote.
		for _, idx := range []int{7, 8, 9, 10, 11, 12, 13, 15, 16, 17, 18} {
			if strings.HasPrefix(row[idx], "'") {
				t.Fatalf("%s: numeric col %d unexpectedly prefixed: %q", tc.name, idx, row[idx])
			}
		}
		if row[15] != "8005" || row[16] != "4" || row[18] != "2" {
			t.Fatalf("%s: unexpected numeric metrics duration=%q ttft=%q tools=%q", tc.name, row[15], row[16], row[18])
		}
		if row[19] != tc.wantError {
			t.Fatalf("%s: error=%q want %q", tc.name, row[19], tc.wantError)
		}
	}

	// Verify Content-Disposition sanitizes hostile period characters.
	reqBadPeriod := httptest.NewRequest(http.MethodGet, "/api/v1/usage/requests.csv?period=7d%22%3Bevil", nil)
	recBadPeriod := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recBadPeriod, reqBadPeriod)
	disp := recBadPeriod.Header().Get("Content-Disposition")
	if strings.Contains(disp, ";evil") || strings.Count(disp, `"`) != 2 {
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
	t.Setenv("HOME", tmp)
	t.Setenv("USERPROFILE", tmp)
	t.Setenv("CLOWDER_HOST_HOME", "")
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(tmp, ".config"))
	t.Setenv("XDG_DATA_HOME", filepath.Join(tmp, ".local", "share"))
	t.Setenv("CODEX_HOME", filepath.Join(tmp, ".codex"))
	t.Setenv("GROK_HOME", filepath.Join(tmp, ".grok"))
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(tmp, ".claude"))
	st, err := store.Open(filepath.Join(tmp, "clowder.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	mgr := accounts.NewManager(filepath.Join(tmp, "accounts.json"))
	// Import two Antigravity accounts via isolated dirs: first becomes live/active-like, second stays secondary.
	agyIso1 := t.TempDir()
	agyIso2 := t.TempDir()
	writeMultiAcctTestFile(t, filepath.Join(agyIso1, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
		`{"id_token_email":"first@gmail.com","token":{"access_token":"a1","refresh_token":"r1"}}`)
	writeMultiAcctTestFile(t, filepath.Join(agyIso2, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
		`{"id_token_email":"second@gmail.com","token":{"access_token":"a2","refresh_token":"r2"}}`)

	v1, err := mgr.ImportFromIsolatedDir(ctx, accounts.AdapterAntigravity, agyIso1, "主号")
	if err != nil {
		t.Fatalf("import agy1: %v", err)
	}
	v2, err := mgr.ImportFromIsolatedDir(ctx, accounts.AdapterAntigravity, agyIso2, "备号")
	if err != nil {
		t.Fatalf("import agy2: %v", err)
	}

	// Import two Codex accounts as well (proving multi-account works beyond Antigravity).
	codexIso1 := t.TempDir()
	codexIso2 := t.TempDir()
	writeMultiAcctTestFile(t, filepath.Join(codexIso1, "auth.json"),
		`{"tokens":{"access_token":"c1","id_token":"","account_id":"acct-1"},"email":"codex1@example.com"}`)
	writeMultiAcctTestFile(t, filepath.Join(codexIso2, "auth.json"),
		`{"tokens":{"access_token":"c2","id_token":"","account_id":"acct-2"},"email":"codex2@example.com"}`)
	c1, err := mgr.ImportFromIsolatedDir(ctx, accounts.AdapterCodex, codexIso1, "")
	if err != nil {
		t.Fatalf("import codex1: %v", err)
	}
	c2, err := mgr.ImportFromIsolatedDir(ctx, accounts.AdapterCodex, codexIso2, "")
	if err != nil {
		t.Fatalf("import codex2: %v", err)
	}

	s := New(st, nil, nil)
	defer s.Close()
	s.SetAccountsManager(mgr)

	enriched := s.quotas.Snapshot(ctx, 0)
	// The OS credential store may also contain unrelated adapters.
	var imported []usage.QuotaCard
	for _, card := range enriched.Cards {
		if card.Provider == "codex" || card.Provider == "agy" {
			imported = append(imported, card)
		}
	}
	enriched.Cards = imported
	if len(enriched.Cards) != 4 {
		t.Fatalf("unexpected account cards: %+v", enriched.Cards)
	}
	if enriched.Cards[0].Provider != "codex" || enriched.Cards[0].AccountID != c1.ID || enriched.Cards[0].Alias != "" {
		t.Fatalf("card[0] mismatch: %+v", enriched.Cards[0])
	}
	if enriched.Cards[1].Provider != "codex" || enriched.Cards[1].AccountID != c2.ID {
		t.Fatalf("card[1] should be secondary codex right beside primary, got: %+v", enriched.Cards[1])
	}
	if enriched.Cards[2].Provider != "agy" || enriched.Cards[2].AccountID != v1.ID || enriched.Cards[2].Alias != "主号" {
		t.Fatalf("card[2] mismatch: %+v", enriched.Cards[2])
	}
	if enriched.Cards[3].Provider != "agy" || enriched.Cards[3].AccountID != v2.ID || enriched.Cards[3].Alias != "备号" {
		t.Fatalf("card[3] should be secondary agy right beside primary, got: %+v", enriched.Cards[3])
	}

	// Verify HTTP endpoint GET /api/v1/usage/quotas returns valid JSON with accountId.
	req := httptest.NewRequest(http.MethodGet, "/api/v1/usage/quotas?days=0&provider=codex", nil)
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/usage/quotas status=%d body=%s", rec.Code, rec.Body.String())
	}
	var got usage.QuotasResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode response: %v", err)
	}
}

func TestQuotaHistorySSEAndDefaults(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := time.Now().UTC()
	card := usage.QuotaCard{Provider: "opencode-go", Name: "OpenCode Go", Windows: []usage.QuotaWindow{{Name: "5 小时", UsedPercent: 25}}}
	cache, err := json.Marshal(map[string]any{"lastSweepAt": now, "entries": map[string]any{card.Provider: map[string]any{"card": card, "cachedAt": now}}})
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetSetting(ctx, "usage_quotas_cache_v1", string(cache)); err != nil {
		t.Fatal(err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	s := New(st, eng, reg)
	defer s.Close()
	s.quotas.RecordCardSnapshots(ctx, card, now.AddDate(0, 0, -20))
	events, stop := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer stop()
	s.publishEnrichedUsageQuotas(ctx)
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
		w := httptest.NewRecorder()
		s.handleUsageQuotas(w, httptest.NewRequest("GET", "/"+query, nil))
		var res usage.QuotasResponse
		if json.Unmarshal(w.Body.Bytes(), &res) != nil || len(res.Cards) != 1 || len(res.Cards[0].Windows[0].History) != want {
			t.Fatal(w.Body.String())
		}
	}
}

func TestAccountQuotaSharedAcrossEndpoints(t *testing.T) {
	tmp := t.TempDir()
	for _, key := range []string{"HOME", "USERPROFILE", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "CLOWDER_HOST_HOME"} {
		t.Setenv(key, tmp)
	}
	ctx := context.Background()
	var calls atomic.Int32
	var expired atomic.Bool
	started := make(chan struct{})
	release := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			close(started)
			<-release
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()
	const adapter = "quota-test"
	const id = "quota-test-user"
	runtime.RegisterPluginSpecs([]runtime.AdapterSpec{{ID: adapter}})
	defer runtime.RegisterPluginSpecs(nil)
	driver := accounts.NewPluginDriver(accounts.PluginDriverConfig{ID: adapter, AccountKind: "account", SupportsQuota: true, SupportsAutoSwitch: true,
		ReadLiveHook: func(context.Context, string) ([]accounts.Account, string, bool) {
			return []accounts.Account{{ID: id, User: "user", Auth: json.RawMessage("{}")}}, id, true
		},
		ProbeQuotaHook: func(ctx context.Context, acc accounts.Account, active bool, now time.Time) (accounts.AccountQuota, bool, bool) {
			req, _ := http.NewRequestWithContext(ctx, "GET", upstream.URL, nil)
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
		}})
	accounts.RegisterPluginDrivers([]accounts.AccountDriver{driver})
	defer accounts.RegisterPluginDrivers(nil)
	mgr := accounts.NewManager(filepath.Join(tmp, "accounts.json"))
	cold := mgr.Snapshot()
	found := false
	for _, a := range cold.Accounts {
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
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	s := New(st, eng, reg)
	defer s.Close()
	s.SetAccountsManager(mgr)
	events, stop := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer stop()
	var wg sync.WaitGroup
	leader, stopLeader := context.WithCancel(ctx)
	defer stopLeader()
	wg.Go(func() { s.quotas.GetQuotas(leader, true, adapter, 1) })
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		close(release)
		t.Fatal("account probe did not reach upstream")
	}
	stopLeader()
	wg.Go(func() { mgr.MaybeAutoSwitchForModel(ctx, adapter, "", false) })
	// A cancelled waiter must leave the original request alive.
	waiter, cancel := context.WithTimeout(ctx, time.Second)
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
	get := func(path string, dst any) {
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, httptest.NewRequest("GET", "/api/v1/"+path, nil))
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), dst) != nil {
			t.Fatal(w.Body.String())
		}
	}
	var snap accounts.ListSnapshot
	get("accounts?snapshot=1", &snap)
	var quotas usage.QuotasResponse
	get("usage/quotas?provider="+adapter+"&days=1", &quotas)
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
	if card.AccountID != id || !q.ReadAt.Equal(*card.ReadAt) || win.UsedPercent != q.Windows[0].UsedPercent || !win.ResetsAt.Equal(*q.Windows[0].ResetsAt) || len(win.History) == 0 {
		t.Fatalf("inconsistent reading or missing history: %+v %+v", q, card)
	}
	if calls.Load() != 1 {
		t.Fatalf("upstream requests: %d", calls.Load())
	}
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, httptest.NewRequest("POST", "/api/v1/accounts/"+id+"/refresh", nil))
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	quotas = usage.QuotasResponse{}
	get("usage/quotas?provider="+adapter, &quotas)
	if len(quotas.Cards) != 1 || !quotas.Cards[0].ReadAt.After(*card.ReadAt) || calls.Load() != 2 {
		t.Fatalf("manual refresh did not propagate: %+v, requests=%d", quotas, calls.Load())
	}

	expired.Store(true)
	w = httptest.NewRecorder()
	s.Handler().ServeHTTP(w, httptest.NewRequest("POST", "/api/v1/accounts/"+id+"/refresh", nil))
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	quotas = usage.QuotasResponse{}
	get("usage/quotas?provider="+adapter, &quotas)
	if len(quotas.Cards) != 1 || !quotas.Cards[0].Lapsed || len(quotas.Cards[0].Windows) == 0 {
		t.Fatalf("missing lapsed state with cached windows: %+v", quotas)
	}
}
