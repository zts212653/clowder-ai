package usage

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func openTestStore(t *testing.T) *store.Store {
	t.Helper()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func TestPricingCatalogAndCustomOverride(t *testing.T) {
	t.Parallel()
	p := NewPricer(nil)
	// Bundled models.dev catalog must resolve major Claude/OpenAI/Gemini models.
	mp, ok := p.Lookup("claude-sonnet-4-6")
	if !ok || mp.Input <= 0 || mp.Output <= 0 {
		t.Fatalf("expected catalog price for claude-sonnet-4-6, got %+v ok=%v", mp, ok)
	}
	// Prefix / date / effort stripping fallback.
	if _, ok := p.Lookup("anthropic/claude-sonnet-4-6-20260201-high"); !ok {
		t.Fatalf("expected fuzzy match for prefixed dated model")
	}

	u := &store.Usage{
		InputTokens:      1_000_000,
		OutputTokens:     500_000,
		CacheReadTokens:  2_000_000,
		CacheWriteTokens: 100_000,
	}
	cost, priced, src := p.Cost("claude-sonnet-4-6", u)
	if !priced || src != "catalog" || cost <= 0 {
		t.Fatalf("expected catalog cost > 0, got cost=%f priced=%v src=%s", cost, priced, src)
	}

	// Custom price overrides catalog retroactively.
	pCustom := NewPricer(map[string]ModelPrice{
		"claude-sonnet-4-6": {Input: 10, Output: 20, CacheRead: 1, CacheWrite: 5},
	})
	cost2, priced2, src2 := pCustom.Cost("claude-sonnet-4-6", u)
	want := 10.0 + 10.0 + 2.0 + 0.5
	if !priced2 || src2 != "custom" || (cost2-want) > 1e-6 || (want-cost2) > 1e-6 {
		t.Fatalf("custom cost mismatch: got %f want %f src=%s", cost2, want, src2)
	}
}

func TestSummaryLedgerHeatmapAndCSV(t *testing.T) {
	t.Parallel()
	st := openTestStore(t)
	ctx := context.Background()

	proj, err := st.EnsureProject(ctx, "clowder", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ag, err := st.CreateAgent(ctx, store.Agent{
		Name:        "claude-cat",
		DisplayName: "克劳德",
		Adapter:     "claude",
		Model:       "claude-sonnet-4-6",
		Color:       "#2383e2",
		Available:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "测试用量话题", PreferredAgentIDs: []string{ag.ID}}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	// Insert two complete agent messages and one error message.
	m1, err := st.CreateMessage(ctx, store.Message{
		TopicID:    topic.ID,
		SenderType: store.SenderAgent,
		SenderName: ag.DisplayName,
		AgentID:    ag.ID,
		Content:    "ok 1",
		Status:     store.StatusComplete,
		Usage: &store.Usage{
			InputTokens:      1000,
			OutputTokens:     400,
			CacheReadTokens:  9000,
			CacheWriteTokens: 500,
			ReasoningTokens:  120,
			Model:            "claude-sonnet-4-6",
			Adapter:          "claude",
			DurationMS:       4500,
			TTFTMS:           500,
			ToolCalls:        3,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.CreateMessage(ctx, store.Message{
		TopicID:    topic.ID,
		SenderType: store.SenderAgent,
		SenderName: ag.DisplayName,
		AgentID:    ag.ID,
		Content:    "",
		Status:     store.StatusError,
		ErrorText:  "rate limited",
		Usage: &store.Usage{
			Model:      "claude-sonnet-4-6",
			Adapter:    "claude",
			DurationMS: 800,
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	now := m1.CreatedAt.Add(time.Minute)
	sum, err := BuildSummary(ctx, st, "7d", "", "", time.UTC, now)
	if err != nil {
		t.Fatal(err)
	}
	if sum.Totals.Calls != 2 || sum.Totals.Errors != 1 {
		t.Fatalf("unexpected calls/errors: %+v", sum.Totals)
	}
	if sum.Totals.TotalTokens != 10900 || sum.Totals.CacheReadTokens != 9000 || sum.Totals.ToolCalls != 3 {
		t.Fatalf("unexpected token totals: %+v", sum.Totals)
	}
	if sum.Totals.CacheHitRate < 0.8 || sum.Totals.CacheHitRate > 0.9 {
		t.Fatalf("unexpected cache hit rate: %f", sum.Totals.CacheHitRate)
	}
	if sum.Totals.MedianTPS != 100.0 || sum.Totals.MedianTTFTMS != 500 {
		t.Fatalf("expected 100 tok/s and 500ms ttft, got %+v", sum.Totals)
	}
	if len(sum.ByAgent) != 1 || len(sum.ByModel) != 1 || len(sum.ByProject) != 1 || len(sum.ByTopic) != 1 {
		t.Fatalf("unexpected groupings: agents=%d models=%d projects=%d topics=%d",
			len(sum.ByAgent), len(sum.ByModel), len(sum.ByProject), len(sum.ByTopic))
	}

	// Ledger filtering by status=error
	led, err := BuildLedger(ctx, st, "7d", "", "", Filter{Status: "error", Loc: time.UTC}, 0, 20, now)
	if err != nil {
		t.Fatal(err)
	}
	if led.TotalRows != 1 || len(led.Rows) != 1 || led.Rows[0].Status != "error" {
		t.Fatalf("unexpected filtered ledger: %+v", led)
	}

	// Heatmap covers 53 weeks (~365..371 days) and records today's tokens.
	hm, err := BuildHeatmap(ctx, st, Filter{Loc: time.UTC}, now)
	if err != nil {
		t.Fatal(err)
	}
	if len(hm.Days) < 365 || hm.MaxTokens != 10900 {
		t.Fatalf("unexpected heatmap: days=%d maxTokens=%d", len(hm.Days), hm.MaxTokens)
	}

	// CSV export
	var buf bytes.Buffer
	if err := WriteCSV(ctx, st, &buf, "7d", "", "", Filter{Loc: time.UTC}, now); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(buf.String(), "claude-sonnet-4-6") || !strings.Contains(buf.String(), "测试用量话题") {
		t.Fatalf("CSV missing expected fields: %s", buf.String())
	}

	// Legacy row with no model recorded must not fabricate "<adapter>-default" or pollute unpricedModels.
	agNoModel, err := st.CreateAgent(ctx, store.Agent{
		Name: "legacy-codex", DisplayName: "Legacy Codex", Adapter: "codex", Model: "", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.CreateMessage(ctx, store.Message{
		TopicID: topic.ID, SenderType: store.SenderAgent, SenderName: agNoModel.DisplayName,
		AgentID: agNoModel.ID, Content: "legacy", Status: store.StatusComplete,
		Usage: &store.Usage{InputTokens: 500, OutputTokens: 50},
	})
	if err != nil {
		t.Fatal(err)
	}
	sumLegacy, err := BuildSummary(ctx, st, "7d", "", "", time.UTC, time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range sumLegacy.ByModel {
		if m.Model == "codex-default" {
			t.Fatalf("must not fabricate codex-default model name: %+v", m)
		}
	}
	if len(sumLegacy.UnpricedModels) != 0 {
		t.Fatalf("empty legacy model must not appear in unpricedModels: %+v", sumLegacy.UnpricedModels)
	}
	ledUnknown, err := BuildLedger(ctx, st, "7d", "", "", Filter{Model: "__unknown__", Loc: time.UTC}, 0, 20, time.Now().Add(time.Minute))
	if err != nil || ledUnknown.TotalRows != 1 {
		t.Fatalf("expected 1 __unknown__ model row, got total=%d err=%v", ledUnknown.TotalRows, err)
	}
}

func isolateQuotaServiceForTest(t *testing.T, st *store.Store) *QuotaService {
	t.Helper()
	emptyDir := t.TempDir()
	qs := NewQuotaService(st)
	t.Cleanup(qs.Close)

	qs.piAgentDirFn = func() string { return emptyDir }
	qs.openCodeAuthPathFn = func() string { return "" }
	qs.envLookupFn = func(string) string { return "" }

	return qs
}

func TestQuotaPersistentCacheAndStaleWhileRevalidate(t *testing.T) {
	t.Parallel()
	st := openTestStore(t)
	ctx := context.Background()

	var usedPct atomic.Int64
	usedPct.Store(20)
	var hits atomic.Int64
	var delayMs atomic.Int64

	futureReset := time.Now().Add(4 * time.Hour).Unix()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if d := delayMs.Load(); d > 0 {
			time.Sleep(time.Duration(d) * time.Millisecond)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": map[string]any{"level": "pro", "limits": []map[string]any{{"type": "TOKENS_LIMIT", "unit": 3, "number": 5, "percentage": float64(usedPct.Load()), "nextResetTime": futureReset * 1000}}}})
	}))
	defer srv.Close()

	// 1. Initial populate persists into SQLite.
	qs1 := isolateQuotaServiceForTest(t, st)
	qs1.zaiCNBaseURL = srv.URL
	qs1.envLookupFn = func(k string) string {
		if k == "ZHIPU_API_KEY" {
			return "tok-1"
		}
		return ""
	}

	resp1 := qs1.GetQuotas(ctx, false, "", 0)
	if len(resp1.Cards) != 1 || resp1.Cards[0].Windows[0].UsedPercent != 20 {
		t.Fatalf("unexpected initial quotas: %+v", resp1)
	}
	if hits.Load() != 1 {
		t.Fatalf("expected 1 probe hit on cold start, got %d", hits.Load())
	}

	// 2. Simulate restart: a brand-new QuotaService loads the persisted snapshot from SQLite
	// and serves it immediately without issuing any network call while within TTL.
	qs2 := isolateQuotaServiceForTest(t, st)
	qs2.zaiCNBaseURL = srv.URL
	qs2.envLookupFn = func(k string) string {
		if k == "ZHIPU_API_KEY" {
			return "tok-1"
		}
		return ""
	}

	resp2 := qs2.GetQuotas(ctx, false, "", 0)
	if len(resp2.Cards) != 1 || resp2.Cards[0].Windows[0].UsedPercent != 20 || resp2.Refreshing {
		t.Fatalf("expected immediate fresh persisted cache after restart, got %+v", resp2)
	}
	if hits.Load() != 1 {
		t.Fatalf("expected zero network probes when persisted cache is still fresh, got %d", hits.Load())
	}

	// 3. Expire cache and verify stale-while-revalidate returns cached 20% immediately
	// while refreshing to 65% in the background and firing onUpdated.
	usedPct.Store(65)
	delayMs.Store(40)
	updatedCh := make(chan QuotasResponse, 4)
	qs2.SetOnUpdated(func(r QuotasResponse) {
		updatedCh <- r
	})
	qs2.mu.Lock()
	staleAt := time.Now().UTC().Add(-10 * time.Minute)
	qs2.cachedAt["zai"] = staleAt
	qs2.lastSweepAt = staleAt
	qs2.mu.Unlock()

	swrStart := time.Now()
	resp3 := qs2.GetQuotas(ctx, false, "", 0)
	if time.Since(swrStart) >= 35*time.Millisecond {
		t.Fatalf("stale-while-revalidate blocked for %v instead of returning cached cards immediately", time.Since(swrStart))
	}
	if len(resp3.Cards) != 1 || resp3.Cards[0].Windows[0].UsedPercent != 20 || !resp3.Refreshing {
		t.Fatalf("expected stale cached 20%% with Refreshing=true, got %+v", resp3)
	}

	select {
	case pushed := <-updatedCh:
		if pushed.Refreshing {
			t.Fatalf("expected pushed SSE snapshot to have Refreshing=false, got %+v", pushed)
		}
		if len(pushed.Cards) != 1 || pushed.Cards[0].Windows[0].UsedPercent != 65 {
			t.Fatalf("expected background refresh to push updated 65%%, got %+v", pushed)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for background SWR update notification")
	}

	// 4. Removing local credentials clears the obsolete card on next refresh.
	delayMs.Store(0)
	qs2.envLookupFn = func(string) string { return "" }
	resp4 := qs2.GetQuotas(ctx, true, "", 0)
	if len(resp4.Cards) != 0 {
		t.Fatalf("expected logged-out provider card to be removed, got %+v", resp4)
	}
}

func TestQuotaBackgroundRefreshLoopAndSingleflight(t *testing.T) {
	t.Parallel()
	st := openTestStore(t)

	var hits atomic.Int64
	var inProbe atomic.Int32
	var maxConcurrent atomic.Int32
	futureReset := time.Now().Add(4 * time.Hour).Unix()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cur := inProbe.Add(1)
		defer inProbe.Add(-1)
		for {
			prev := maxConcurrent.Load()
			if cur <= prev || maxConcurrent.CompareAndSwap(prev, cur) {
				break
			}
		}
		select {
		case <-time.After(25 * time.Millisecond):
		case <-r.Context().Done():
			return
		}
		n := hits.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": map[string]any{"level": "pro", "limits": []map[string]any{{"type": "TOKENS_LIMIT", "unit": 3, "number": 5, "percentage": float64(10 + n*5), "nextResetTime": futureReset * 1000}}}})
	}))
	defer srv.Close()

	qs := isolateQuotaServiceForTest(t, st)
	qs.zaiCNBaseURL = srv.URL
	qs.envLookupFn = func(k string) string {
		if k == "ZHIPU_API_KEY" {
			return "tok-1"
		}
		return ""
	}

	qs.ttl = 20 * time.Millisecond
	qs.bgInitDelay = 10 * time.Millisecond
	qs.bgInterval = 30 * time.Millisecond

	// Verify concurrent forced refreshes deduplicate into a single probe.
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := qs.GetQuotas(context.Background(), true, "zai", 0)
			if len(r.Cards) != 1 {
				t.Errorf("expected 1 card from concurrent refresh, got %+v", r)
			}
		}()
	}
	wg.Wait()
	if maxConcurrent.Load() > 1 {
		t.Fatalf("expected singleflight deduplication (max concurrency 1), got %d", maxConcurrent.Load())
	}

	// Start periodic background refresh and confirm it advances automatically without UI reads.
	beforeBg := hits.Load()
	pushedCh := make(chan QuotasResponse, 16)
	qs.SetOnUpdated(func(r QuotasResponse) {
		select {
		case pushedCh <- r:
		default:
		}
	})
	qs.StartBackgroundRefresh()

	gotUpdate := false
	deadline := time.After(3 * time.Second)
	for !gotUpdate {
		select {
		case r := <-pushedCh:
			if len(r.Cards) == 1 && hits.Load() >= beforeBg+2 {
				gotUpdate = true
			}
		case <-deadline:
			t.Fatalf("expected background refresh loop to run periodically (before=%d now=%d)", beforeBg, hits.Load())
		}
	}

	qs.StopBackgroundRefresh()
	afterStop := hits.Load()
	time.Sleep(80 * time.Millisecond)
	if hits.Load() != afterStop {
		t.Fatalf("expected no probes after StopBackgroundRefresh (stopped=%d now=%d)", afterStop, hits.Load())
	}
}

func TestPricerTupleLookupCustomPriorityAndCatalogFallback(t *testing.T) {
	t.Parallel()
	catalog := NewPricer(nil)
	bare, ok := catalog.Lookup("deepseek-v4-flash")
	if !ok || bare.Input <= 0 || bare.Output <= 0 {
		t.Fatalf("bundled deepseek-v4-flash price missing: %+v", bare)
	}
	for _, key := range []string{`["deepseek-official","deepseek-v4-flash"]`, "deepseek-official/deepseek-v4-flash"} {
		if got, ok := catalog.Lookup(key); !ok || got != bare {
			t.Fatalf("Lookup(%q) = %+v ok=%v, want bundled %+v", key, got, ok, bare)
		}
	}
	provider := ModelPrice{Input: 1, Output: 2, CacheRead: 0.5, CacheWrite: 0.25}
	custom := NewPricer(map[string]ModelPrice{
		"deepseek-official/deepseek-v4-flash": provider,
		"deepseek-v4-flash":                   {Input: 9, Output: 9},
	})
	provider.Source = "custom"
	if got, ok := custom.Lookup(`["deepseek-official","deepseek-v4-flash"]`); !ok || got != provider {
		t.Fatalf("provider custom tuple price = %+v ok=%v, want %+v", got, ok, provider)
	}
	if got, ok := custom.Lookup(`["deepseek-account","deepseek-v4-flash"]`); !ok || got.Input != 9 || got.Output != 9 {
		t.Fatalf("bare custom fallback = %+v ok=%v", got, ok)
	}
}

func TestTupleUsagePricingDisplayAndFilters(t *testing.T) {
	t.Parallel()
	const tuple = `["deepseek-official","deepseek-v4-flash"]`
	custom := map[string]ModelPrice{"deepseek-official/deepseek-v4-flash": {Input: 1, Output: 2, CacheRead: 0.5, CacheWrite: 0.25}}
	usage := &store.Usage{Model: tuple, Adapter: "deepseek", InputTokens: 1_000_000, OutputTokens: 500_000, CacheReadTokens: 1_000_000, CacheWriteTokens: 1_000_000}
	enriched := enrichRows(context.Background(), []store.UsageCallRow{{AgentModel: tuple, Usage: usage}}, NewPricer(custom))
	if len(enriched) != 1 || enriched[0].model != "deepseek-v4-flash" || enriched[0].priceSource != "custom" || enriched[0].costUSD != 2.75 {
		t.Fatalf("enrichRows tuple = %+v", enriched)
	}

	st := openTestStore(t)
	ctx := t.Context()
	ag, err := st.CreateAgent(ctx, store.Agent{Name: "dsh-cat", DisplayName: "DSH Cat", Adapter: "deepseek", Model: tuple, Available: true})
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "tuple usage"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := SaveSettings(ctx, st, Settings{Currency: "USD", CustomPrices: custom}); err != nil {
		t.Fatal(err)
	}
	msg, err := st.CreateMessage(ctx, store.Message{TopicID: topic.ID, SenderType: store.SenderAgent, SenderName: ag.DisplayName, AgentID: ag.ID, Content: "tuple", Status: store.StatusComplete, Usage: usage})
	if err != nil {
		t.Fatal(err)
	}
	now := msg.CreatedAt.Add(time.Minute)

	sum, err := BuildSummary(ctx, st, "7d", "", "", time.UTC, now)
	if err != nil {
		t.Fatal(err)
	}
	if len(sum.UnpricedModels) != 0 || sum.Totals.CostUSD != 2.75 || len(sum.ByModel) != 1 || sum.ByModel[0].Model != "deepseek-v4-flash" || sum.ByModel[0].PriceSource != "custom" || sum.ByModel[0].Totals.CostUSD != 2.75 {
		t.Fatalf("summary tuple = %+v", sum)
	}
	led, err := BuildLedger(ctx, st, "7d", "", "", Filter{Model: "deepseek-v4-flash", Loc: time.UTC}, 0, 20, now)
	if err != nil {
		t.Fatal(err)
	}
	if led.TotalRows != 1 || len(led.Rows) != 1 || led.Rows[0].Model != "deepseek-v4-flash" || led.Rows[0].PriceSource != "custom" || led.Rows[0].CostUSD != 2.75 || len(led.Models) != 1 || led.Models[0].ID != "deepseek-v4-flash" || len(led.Series) != 1 || led.Series[0].Key != "deepseek-v4-flash" {
		t.Fatalf("ledger tuple = %+v", led)
	}
	if filtered, err := BuildLedger(ctx, st, "7d", "", "", Filter{Query: "deepseek-v4-flash", Loc: time.UTC}, 0, 20, now); err != nil || filtered.TotalRows != 1 {
		t.Fatalf("query filter = %+v err=%v", filtered, err)
	}
}

func TestQuotaCacheDropsLegacyAccountCards(t *testing.T) {
	t.Parallel()
	st := openTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	cache := persistedQuotaCache{Entries: map[string]persistedQuotaEntry{}, LastSweepAt: now}
	for _, provider := range []string{"codex", "opencode-go"} {
		cache.Entries[provider] = persistedQuotaEntry{Card: QuotaCard{Provider: provider, ReadAt: &now}, CachedAt: now}
	}
	raw, err := json.Marshal(cache)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetSetting(ctx, settingsKeyQuotaCache, string(raw)); err != nil {
		t.Fatal(err)
	}
	qs := NewQuotaService(st)
	defer qs.Close()
	qs.SeedDirectCard(QuotaCard{Provider: "opencode-go", ReadAt: &now, Windows: []QuotaWindow{{Name: "weekly", UsedPercent: 23}}}, now)
	resp := qs.Snapshot(ctx, 1)
	if len(resp.Cards) != 1 || resp.Cards[0].Provider != "opencode-go" || len(resp.Cards[0].Windows) != 1 || len(resp.Cards[0].Windows[0].History) != 1 {
		t.Fatalf("unexpected persisted quota or history: %+v", resp)
	}
	saved, err := st.GetSetting(ctx, settingsKeyQuotaCache)
	if err != nil || strings.Contains(saved, "codex") {
		t.Fatalf("legacy account still in direct cache: %s (%v)", saved, err)
	}
}

func TestComputeTPSAcrossAdaptersAndLegacy(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name           string
		output         int
		durationMS     int64
		apiDurationMS  int64
		toolDurationMS int64
		ttftMS         int64
		isErr          bool
		want           float64
	}{
		{
			name:          "claude/acp native apiDurationMs wins and ignores engine ttftMs",
			output:        800,
			durationMS:    50000,
			apiDurationMS: 8000,
			// Engine TTFT includes CLI startup and can exceed apiDurationMs.
			toolDurationMS: 40000,
			ttftMS:         9200,
			want:           100.0,
		},
		{
			name:           "codex heavy tool turn subtracts union tool duration and ttft",
			output:         3000,
			durationMS:     160000,
			toolDurationMS: 125000,
			ttftMS:         5000,
			want:           100.0,
		},
		{
			name:       "no-tool turn uses duration minus ttft",
			output:     400,
			durationMS: 4500,
			ttftMS:     500,
			want:       100.0,
		},
		{
			name:       "legacy record without toolDurationMs stays compatible",
			output:     400,
			durationMS: 10500,
			ttftMS:     500,
			want:       40.0,
		},
		{
			name:           "defensive guard when toolDurationMs >= durationMS does not go negative",
			output:         500,
			durationMS:     5500,
			toolDurationMS: 10000,
			ttftMS:         500,
			want:           100.0,
		},
		{
			name:           "tool consumes almost full turn leaving <250ms skips noisy sample",
			output:         50,
			durationMS:     10100,
			toolDurationMS: 10000,
			ttftMS:         50,
			want:           0,
		},
		{
			name:          "tiny apiDurationMs below 250ms returns 0 instead of falling back to durationMs",
			output:        100,
			durationMS:    20000,
			apiDurationMS: 100,
			want:          0,
		},
		{
			name:       "error turn returns 0",
			output:     500,
			durationMS: 5000,
			isErr:      true,
			want:       0,
		},
		{
			name:       "below 20 output tokens returns 0",
			output:     19,
			durationMS: 1000,
			want:       0,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := computeTPS(tc.output, tc.durationMS, tc.apiDurationMS, tc.toolDurationMS, tc.ttftMS, tc.isErr)
			if got != tc.want {
				t.Fatalf("computeTPS() = %.1f, want %.1f", got, tc.want)
			}
		})
	}
}

func TestBuildSummaryAndLedgerPreserveDurationMSWithToolAndAPITPS(t *testing.T) {
	t.Parallel()
	st := openTestStore(t)
	ctx := t.Context()
	codexAg, err := st.CreateAgent(ctx, store.Agent{Name: "codex-cat", DisplayName: "Codex", Adapter: "codex", Model: "gpt-6.3-astra", Available: true})
	if err != nil {
		t.Fatal(err)
	}
	claudeAg, err := st.CreateAgent(ctx, store.Agent{Name: "claude-cat", DisplayName: "Claude", Adapter: "claude", Model: "claude-sonnet-4-6", Available: true})
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "speed-ranking"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// Codex turn: 160s wall, 125s tool union, 5s TTFT -> 30s pure gen, 3000 out -> 100.0 tok/s.
	mCodex, err := st.CreateMessage(ctx, store.Message{
		TopicID:    topic.ID,
		SenderType: store.SenderAgent,
		SenderName: codexAg.DisplayName,
		AgentID:    codexAg.ID,
		Content:    "codex done",
		Status:     store.StatusComplete,
		Usage: &store.Usage{
			InputTokens:    5000,
			OutputTokens:   3000,
			Model:          "gpt-6.3-astra",
			Adapter:        "codex",
			DurationMS:     160000,
			ToolDurationMS: 125000,
			TTFTMS:         5000,
			ToolCalls:      13,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	// Claude turn: 60s wall, 10s pure API, 11s engine TTFT -> 10s API gen, 600 out -> 60.0 tok/s.
	_, err = st.CreateMessage(ctx, store.Message{
		TopicID:    topic.ID,
		SenderType: store.SenderAgent,
		SenderName: claudeAg.DisplayName,
		AgentID:    claudeAg.ID,
		Content:    "claude done",
		Status:     store.StatusComplete,
		Usage: &store.Usage{
			InputTokens:   2000,
			OutputTokens:  600,
			Model:         "claude-sonnet-4-6",
			Adapter:       "claude",
			DurationMS:    60000,
			APIDurationMS: 10000,
			TTFTMS:        11000,
			ToolCalls:     4,
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	now := mCodex.CreatedAt.Add(time.Minute)
	sum, err := BuildSummary(ctx, st, "7d", "", "", time.UTC, now)
	if err != nil {
		t.Fatal(err)
	}
	// Total DurationMS preserves full wall-clock turn durations (160s + 60s = 220s).
	if sum.Totals.DurationMS != 220000 {
		t.Fatalf("Totals.DurationMS = %d, want 220000", sum.Totals.DurationMS)
	}
	if len(sum.Speeds) != 2 {
		t.Fatalf("expected 2 speed rows, got %+v", sum.Speeds)
	}
	if sum.Speeds[0].Model != "gpt-6.3-astra" || sum.Speeds[0].MedianTPS != 100.0 {
		t.Fatalf("speed[0] = %+v, want gpt-6.3-astra at 100.0 tok/s", sum.Speeds[0])
	}
	if sum.Speeds[1].Model != "claude-sonnet-4-6" || sum.Speeds[1].MedianTPS != 60.0 {
		t.Fatalf("speed[1] = %+v, want claude-sonnet-4-6 at 60.0 tok/s", sum.Speeds[1])
	}

	led, err := BuildLedger(ctx, st, "7d", "", "", Filter{Loc: time.UTC}, 0, 20, now)
	if err != nil {
		t.Fatal(err)
	}
	byModel := map[string]LedgerRow{}
	for _, row := range led.Rows {
		byModel[row.Model] = row
	}
	if r := byModel["gpt-6.3-astra"]; r.DurationMS != 160000 || r.ToolDurationMS != 125000 || r.TPS != 100.0 {
		t.Fatalf("codex ledger row = %+v", r)
	}
	if r := byModel["claude-sonnet-4-6"]; r.DurationMS != 60000 || r.APIDurationMS != 10000 || r.TPS != 60.0 {
		t.Fatalf("claude ledger row = %+v", r)
	}
}

func TestSanitizeCSVCell(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name string
		in   string
		want string
	}{
		{name: "empty", in: "", want: ""},
		{name: "equals", in: `=1+1,"a,b",c`, want: `'=1+1,"a,b",c`},
		{name: "plus", in: "+1+1", want: "'+1+1"},
		{name: "minus", in: "-2+3", want: "'-2+3"},
		{name: "at", in: "@SUM(1+1)", want: "'@SUM(1+1)"},
		{name: "leading-tab-plain", in: "\tplain", want: "'\tplain"},
		{name: "leading-tab-formula", in: "\t=cmd", want: "'\t=cmd"},
		{name: "leading-cr-plain", in: "\rplain", want: "'\rplain"},
		{name: "leading-cr-formula", in: "\r+1", want: "'\r+1"},
		{name: "leading-space-equals", in: " =1+1", want: "' =1+1"},
		{name: "leading-spaces-plus", in: "   +cmd|' /C calc'!A0", want: "'   +cmd|' /C calc'!A0"},
		{name: "leading-newline-minus", in: "\n-1+2", want: "'\n-1+2"},
		{name: "leading-nbsp-at", in: "\u00a0@SUM(A1:A2)", want: "'\u00a0@SUM(A1:A2)"},
		{name: "normal-text", in: "普通话题标题", want: "普通话题标题"},
		{name: "normal-with-comma-quote-newline", in: "hello, \"world\"\nline2", want: "hello, \"world\"\nline2"},
		{name: "normal-with-inline-symbols", in: "a=b+c-d@e.com", want: "a=b+c-d@e.com"},
		{name: "leading-space-normal", in: "  normal text", want: "  normal text"},
		{name: "already-quoted", in: "'=1+1", want: "'=1+1"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := sanitizeCSVCell(tc.in); got != tc.want {
				t.Fatalf("sanitizeCSVCell(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}

func TestWriteCSVNeutralizesFormulaInjection(t *testing.T) {
	t.Parallel()
	st := openTestStore(t)
	ctx := context.Background()

	proj, err := st.EnsureProject(ctx, "=proj-formula", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ag, err := st.CreateAgent(ctx, store.Agent{
		Name:        "formula-agent",
		DisplayName: "+agent",
		Adapter:     "claude",
		Model:       "@model",
		Available:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	topicFormula, err := st.CreateTopic(ctx, store.Topic{Title: `=1+1,"a,b",c`, PreferredAgentIDs: []string{ag.ID}}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	topicNormal, err := st.CreateTopic(ctx, store.Topic{Title: "正常话题, \"引号\"\n换行", PreferredAgentIDs: []string{ag.ID}}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	m1, err := st.CreateMessage(ctx, store.Message{
		TopicID:    topicFormula.ID,
		SenderType: store.SenderAgent,
		SenderName: ag.DisplayName,
		AgentID:    ag.ID,
		Content:    "done",
		Status:     store.StatusComplete,
		ErrorText:  "  -1+1",
		Usage: &store.Usage{
			InputTokens:      120,
			CacheReadTokens:  10,
			CacheWriteTokens: 5,
			OutputTokens:     32,
			ReasoningTokens:  3,
			Model:            "@model",
			Adapter:          "=claude",
			DurationMS:       8005,
			TTFTMS:           4,
			ToolCalls:        1,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.CreateMessage(ctx, store.Message{
		TopicID:    topicNormal.ID,
		SenderType: store.SenderAgent,
		SenderName: ag.DisplayName,
		AgentID:    ag.ID,
		Content:    "done",
		Status:     store.StatusComplete,
		ErrorText:  "ok: x=1",
		Usage: &store.Usage{
			InputTokens:  500,
			OutputTokens: 100,
			Model:        "claude-sonnet-4-6",
			Adapter:      "claude",
			DurationMS:   2000,
			TTFTMS:       200,
			ToolCalls:    2,
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	var buf bytes.Buffer
	now := m1.CreatedAt.Add(time.Minute)
	if err := WriteCSV(ctx, st, &buf, "7d", "", "", Filter{Loc: time.UTC}, now); err != nil {
		t.Fatal(err)
	}
	raw := buf.Bytes()
	if !bytes.HasPrefix(raw, []byte{0xEF, 0xBB, 0xBF}) {
		t.Fatalf("expected UTF-8 BOM")
	}
	records, err := csv.NewReader(bytes.NewReader(raw[3:])).ReadAll()
	if err != nil {
		t.Fatalf("parse csv: %v\nraw:\n%s", err, string(raw))
	}
	if len(records) != 3 {
		t.Fatalf("records=%d want 3", len(records))
	}

	byInput := map[string][]string{}
	for _, r := range records[1:] {
		byInput[r[7]] = r
	}

	rFormula := byInput["120"]
	if rFormula == nil {
		t.Fatalf("missing formula row: %#v", records)
	}
	if _, err := time.Parse(time.RFC3339, rFormula[0]); err != nil {
		t.Fatalf("time col not RFC3339: %q (%v)", rFormula[0], err)
	}
	if rFormula[1] != `'=1+1,"a,b",c` {
		t.Fatalf("topic=%q", rFormula[1])
	}
	if rFormula[2] != "'=proj-formula" {
		t.Fatalf("project=%q", rFormula[2])
	}
	if rFormula[3] != "'+agent" {
		t.Fatalf("agent=%q", rFormula[3])
	}
	if rFormula[4] != "'=claude" {
		t.Fatalf("adapter=%q", rFormula[4])
	}
	if rFormula[5] != "'@model" {
		t.Fatalf("model=%q", rFormula[5])
	}
	if rFormula[6] != "complete" {
		t.Fatalf("status=%q", rFormula[6])
	}
	if rFormula[7] != "120" || rFormula[8] != "10" || rFormula[9] != "5" || rFormula[10] != "32" || rFormula[11] != "3" || rFormula[12] != "167" {
		t.Fatalf("unexpected token cols: %#v", rFormula[7:13])
	}
	if rFormula[13] != "0.000000" || rFormula[14] != "unpriced" || rFormula[15] != "8005" || rFormula[16] != "4" || rFormula[17] != "4.0" || rFormula[18] != "1" {
		t.Fatalf("unexpected metric cols: %#v", rFormula[13:19])
	}
	if rFormula[19] != "'  -1+1" {
		t.Fatalf("error=%q", rFormula[19])
	}

	rNormal := byInput["500"]
	if rNormal == nil {
		t.Fatalf("missing normal row")
	}
	if rNormal[1] != "正常话题, \"引号\"\n换行" || rNormal[4] != "claude" || rNormal[5] != "claude-sonnet-4-6" || rNormal[19] != "ok: x=1" {
		t.Fatalf("normal row unexpectedly altered: %#v", rNormal)
	}
}

func TestBuildSummaryAndLedgerMergeAliasedHistoricalModels(t *testing.T) {
	t.Parallel()
	st := openTestStore(t)
	ctx := context.Background()

	agProfile, err := st.CreateAgent(ctx, store.Agent{Name: "p1", DisplayName: "ProfileCLI", Adapter: "profile-cli", Model: "a1b2c3d4e5f6", Available: true})
	if err != nil {
		t.Fatal(err)
	}
	agDirect, err := st.CreateAgent(ctx, store.Agent{Name: "d1", DisplayName: "DirectCLI", Adapter: "direct-cli", Model: "vendor-model-alpha", Available: true})
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "模型归并", PreferredAgentIDs: []string{agProfile.ID, agDirect.ID}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := SaveSettings(ctx, st, Settings{
		Currency:     "USD",
		USDToCNY:     7.25,
		CustomPrices: map[string]ModelPrice{"vendor-model-alpha": {Input: 2, Output: 4}},
	}); err != nil {
		t.Fatal(err)
	}

	m1, err := st.CreateMessage(ctx, store.Message{
		TopicID: topic.ID, SenderType: store.SenderAgent, SenderName: agProfile.DisplayName,
		AgentID: agProfile.ID, Content: "legacy hash", Status: store.StatusComplete,
		Usage: &store.Usage{InputTokens: 1000, OutputTokens: 500, Model: "a1b2c3d4e5f6", Adapter: "profile-cli", DurationMS: 2000},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: topic.ID, SenderType: store.SenderAgent, SenderName: agDirect.DisplayName,
		AgentID: agDirect.ID, Content: "direct canonical", Status: store.StatusComplete,
		Usage: &store.Usage{InputTokens: 2000, OutputTokens: 1000, Model: "vendor-model-alpha", Adapter: "direct-cli", DurationMS: 2000},
	}); err != nil {
		t.Fatal(err)
	}

	resolvedCtx := WithModelResolver(ctx, func(adapter, model string) string {
		if adapter == "profile-cli" && model == "a1b2c3d4e5f6" {
			return "vendor-model-alpha"
		}
		return model
	})
	now := m1.CreatedAt.Add(time.Minute)

	sum, err := BuildSummary(resolvedCtx, st, "7d", "", "", time.UTC, now)
	if err != nil {
		t.Fatal(err)
	}
	if len(sum.ByModel) != 1 || sum.ByModel[0].Model != "vendor-model-alpha" || sum.ByModel[0].Totals.Calls != 2 || sum.ByModel[0].Totals.TotalTokens != 4500 || sum.ByModel[0].PriceSource != "custom" {
		t.Fatalf("expected merged priced model row, got %+v", sum.ByModel)
	}
	if len(sum.UnpricedModels) != 0 {
		t.Fatalf("expected zero unpriced models, got %+v", sum.UnpricedModels)
	}

	led, err := BuildLedger(resolvedCtx, st, "7d", "", "", Filter{Model: "vendor-model-alpha", SplitBy: "model", Loc: time.UTC}, 0, 20, now)
	if err != nil {
		t.Fatal(err)
	}
	if led.TotalRows != 2 || len(led.Series) != 1 || led.Series[0].Key != "vendor-model-alpha" || led.Series[0].Tokens != 4500 {
		t.Fatalf("expected merged ledger/series, got total=%d series=%+v", led.TotalRows, led.Series)
	}
	hm, err := BuildHeatmap(resolvedCtx, st, Filter{Model: "vendor-model-alpha", Loc: time.UTC}, now)
	if err != nil {
		t.Fatal(err)
	}
	if hm.MaxTokens != 4500 || hm.MaxCalls != 2 {
		t.Fatalf("expected heatmap filter to include aliased history, got %+v", hm)
	}
}

func TestPricingChannelsAndAliases(t *testing.T) {
	t.Parallel()
	const tuple = `["magpie","opencode-go/deepseek-v4.1-flash"]`
	p := NewPricer(nil)
	for _, tc := range []struct {
		model                string
		in, out, read, write float64
	}{
		{"voxtral-small-2507", 0.10, 0.30, 0.01, 0},
		{tuple, 0.15, 0.60, 0.003, 0},
		{"deepseek-v4.1-flash", 0.12, 0.48, 0.0024, 0},
		{"opencode/deepseek-v4.1-flash", 0.12, 0.48, 0.0024, 0},
		{"gpt-6.3-astra-persistent@1m", 8, 40, 0.4, 10},
		{"gemini-4-helium", 1.5, 7.5, 0.075, 0},
	} {
		if got, ok := p.Lookup(tc.model); !ok || got.Input != tc.in || got.Output != tc.out || got.CacheRead != tc.read || got.CacheWrite != tc.write {
			t.Errorf("%s: %+v", tc.model, got)
		}
	}
	for alias, target := range map[string]string{
		"gemini-pro-orchestrator":          "gemini-4-carbon",
		"gemini-pro-orchestrator-carbon":   "gemini-4-carbon",
		"gemini-pro-orchestrator-argon":    "gemini-4-argon",
		"gemini-pro-orchestrator-g1-pro":   "gemini-4-argon",
		"gemini-pro-orchestrator-neon":     "gemini-4-neon",
		"gemini-flash-worker-agy":          "gemini-4-hydrogen",
		"gemini-4-neon-extra-high-trial":   "gemini-4-neon",
		"gemini-4-helium-tiered-high@300k": "gemini-helium",
		"claude-mythos-5":                  "claude-fable-5",
		"claude-mythos-5.1":                "claude-fable-5-1",
		"claude-mythos-5-2":                "claude-fable-5-2",
		"grok-4.5-build":                   "grok-4.5",
		"grok-4.7-build":                   "grok-4.7",
	} {
		want, ok := p.Lookup(target)
		if got, found := p.Lookup(alias); !ok || !found || got != want {
			t.Errorf("%s: %+v want %+v", alias, got, want)
		}
	}
	for _, id := range []string{"gemini-pro-unknown", "claude-opus-5-9", "gpt-5.5-build", "grok-4.7-build-mini", "gpt-6.3-astra-trial"} {
		if got, ok := p.Lookup(id); ok {
			t.Errorf("%s matched %+v", id, got)
		}
	}
	custom := NewPricer(map[string]ModelPrice{"opencode-go/deepseek-v4.1-flash": {Input: 7}, "deepseek-v4.1-flash": {Input: 8}, "gemini-4-helium": {Input: 7}})
	for _, id := range []string{tuple, "gemini-4-helium"} {
		if got, ok := custom.Lookup(id); !ok || got.Input != 7 || got.Source != "custom" {
			t.Errorf("%s override: %+v", id, got)
		}
	}
}

func TestSummaryPriceSourceOrder(t *testing.T) {
	t.Parallel()
	for _, firstNil := range []bool{true, false} {
		st := openTestStore(t)
		ctx := t.Context()
		ag, err := st.CreateAgent(ctx, store.Agent{Name: "astra", DisplayName: "Astra", Adapter: "codex", Model: "gpt-6.3-astra", Available: true})
		if err != nil {
			t.Fatal(err)
		}
		topic, err := st.CreateTopic(ctx, store.Topic{Title: "prices"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		for _, empty := range []bool{firstNil, !firstNil} {
			msg := store.Message{TopicID: topic.ID, SenderType: store.SenderAgent, SenderName: ag.DisplayName, AgentID: ag.ID, Content: "test", Status: store.StatusError}
			if !empty {
				msg.Status = store.StatusComplete
				msg.Usage = &store.Usage{Model: `["openai","gpt-6.3-astra"]`, InputTokens: 1_000_000}
			}
			if _, err := st.CreateMessage(ctx, msg); err != nil {
				t.Fatal(err)
			}
		}
		sum, err := BuildSummary(ctx, st, "all", "", "", time.UTC, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		if len(sum.ByModel) != 1 || sum.ByModel[0].PriceSource != "catalog" || sum.ByModel[0].Price == nil || sum.ByModel[0].Totals.Calls != 2 || sum.Totals.CostUSD != 8 {
			t.Errorf("nil first %v: %+v", firstNil, sum.ByModel)
		}

		if _, err := SaveSettings(ctx, st, Settings{CustomPrices: map[string]ModelPrice{"openai/gpt-6.3-astra": {Input: 7}}}); err != nil {
			t.Fatal(err)
		}
		sum, err = BuildSummary(ctx, st, "all", "", "", time.UTC, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		if len(sum.ByModel) != 1 || sum.ByModel[0].PriceSource != "custom" || sum.ByModel[0].DisplayName != "GPT-6.3 Astra" || sum.Totals.CostUSD != 7 {
			t.Errorf("custom, nil first %v: %+v", firstNil, sum.ByModel)
		}
	}
}
