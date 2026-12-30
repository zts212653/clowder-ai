package usage

import (
	"math"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestSummaryAndLedgerExposeCostBreakdownsAndMixedEstimate(t *testing.T) {
	t.Parallel()
	st := openTestStore(t)
	ctx := WithBillingResolver(t.Context(), func(_, account string) string {
		switch strings.ToLower(strings.TrimSpace(account)) {
		case "codex pro", "agy":
			return "subscription"
		case "ds key":
			return "api"
		}
		return "unknown"
	})
	if _, err := SaveSettings(ctx, st, Settings{CustomPrices: map[string]ModelPrice{"my-model": {Input: 1, Output: 2}}}); err != nil {
		t.Fatal(err)
	}
	ag, err := st.CreateAgent(ctx, store.Agent{Name: "agy-cat", DisplayName: "AGY", Adapter: "antigravity", Model: "gemini-pro-orchestrator", Available: true})
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "cost transparency", PreferredAgentIDs: []string{ag.ID}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	rows := []store.Usage{
		{Model: "claude-sonnet-4-6", Adapter: "codex", Account: "Codex Pro", InputTokens: 1_000_000, OutputTokens: 100},
		{Model: "my-model", Adapter: "codex", Account: "DS Key", InputTokens: 1_000_000},
		{Model: "zz-mystery-model", Adapter: "codex", InputTokens: 100},
		{Model: "gemini-pro-orchestrator", Account: "Agy", InputTokens: 1000},
	}
	for i := range rows {
		if _, err := st.CreateMessage(ctx, store.Message{TopicID: topic.ID, SenderType: store.SenderAgent, SenderName: ag.DisplayName, AgentID: ag.ID, Content: "ok", Status: store.StatusComplete, Usage: &rows[i]}); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Now().Add(time.Minute)
	sum, err := BuildSummary(ctx, st, "all", "", "", time.UTC, now)
	if err != nil {
		t.Fatal(err)
	}
	if len(sum.PriceSources) != 3 || sum.PriceSources[0].Key != "catalog" || sum.PriceSources[0].Calls != 2 ||
		sum.PriceSources[1].Key != "custom" || sum.PriceSources[1].Calls != 1 || sum.PriceSources[1].CostUSD <= 0 ||
		sum.PriceSources[2].Key != "unpriced" || sum.PriceSources[2].Calls != 1 || sum.PriceSources[2].Tokens != 100 ||
		math.Abs(sum.PriceSources[0].CostUSD+sum.PriceSources[1].CostUSD-sum.Totals.CostUSD) > 1e-9 {
		t.Fatalf("unexpected priceSources: %+v totals=%+v", sum.PriceSources, sum.Totals)
	}
	if len(sum.Billing) != 3 || sum.Billing[0].Key != "api" || sum.Billing[0].Calls != 1 ||
		sum.Billing[1].Key != "subscription" || sum.Billing[1].Calls != 2 ||
		sum.Billing[2].Key != "unknown" || sum.Billing[2].Calls != 1 {
		t.Fatalf("unexpected billing breakdown: %+v", sum.Billing)
	}
	for _, m := range sum.ByModel {
		if m.MixedEstimate != (m.Model == "gemini-pro-orchestrator") {
			t.Fatalf("mixedEstimate mismatch for %s: %+v", m.Model, m)
		}
	}

	led, err := BuildLedger(ctx, st, "all", "", "", Filter{Loc: time.UTC}, 0, 10, now)
	if err != nil {
		t.Fatal(err)
	}
	var orch, plain *LedgerRow
	for i := range led.Rows {
		switch led.Rows[i].Model {
		case "gemini-pro-orchestrator":
			orch = &led.Rows[i]
		case "claude-sonnet-4-6":
			plain = &led.Rows[i]
		}
	}
	if orch == nil || plain == nil || !orch.MixedEstimate || orch.BillingKind != "subscription" ||
		orch.Adapter != "antigravity" || plain.MixedEstimate || plain.BillingKind != "subscription" {
		t.Fatalf("unexpected ledger rows orch=%+v plain=%+v", orch, plain)
	}
}
