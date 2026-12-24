package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/usage"
)

func TestUsageCLIQuotasAndSummary(t *testing.T) {
	t.Parallel()
	resetAt := time.Now().Add(3*time.Hour + 25*time.Minute).UTC()
	var seenPath, seenQuery string

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPath = r.URL.Path
		seenQuery = r.URL.RawQuery
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/usage/quotas":
			_ = json.NewEncoder(w).Encode(usage.QuotasResponse{
				Days:       7,
				FetchedAt:  time.Now().UTC(),
				Refreshing: true,
				Cards: []usage.QuotaCard{
					{
						Provider: "codex",
						Name:     "Codex",
						Plan:     "pro",
						Account:  "dev@example.com",
						Windows: []usage.QuotaWindow{
							{Name: "5小时窗口", UsedPercent: 18, ResetsAt: &resetAt},
							{Name: "周窗口", UsedPercent: 36.5},
						},
					},
					{
						Provider: "agy",
						Name:     "Antigravity",
						Windows: []usage.QuotaWindow{
							{Group: "Gemini Models", Name: "5h", UsedPercent: 15},
						},
					},
					{
						Provider: "deepseek",
						Name:     "DeepSeek",
						Balance:  "¥128.40",
					},
				},
			})
		case "/api/v1/usage/summary":
			_ = json.NewEncoder(w).Encode(usage.SummaryResponse{
				Period:   "today",
				Currency: "CNY",
				USDToCNY: 7.2,
				Totals: usage.Totals{
					Calls:           12,
					Errors:          1,
					InputTokens:     120000,
					OutputTokens:    35000,
					CacheReadTokens: 80000,
					TotalTokens:     235000,
					CacheHitRate:    0.667,
					CostUSD:         1.5,
				},
				ByAgent: []usage.AgentGroup{
					{AgentID: "antigravity", Name: "斑斑", Totals: usage.Totals{Calls: 8, TotalTokens: 180000, CostUSD: 1.0}},
				},
				ByModel: []usage.ModelGroup{
					{Model: "gemini-4-neon", DisplayName: "Gemini 4 Neon", Totals: usage.Totals{Calls: 8, TotalTokens: 180000, CostUSD: 1.0}},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	// Default `clowder usage` -> quotas with --provider and --refresh.
	var out bytes.Buffer
	if err := runUsageCLI([]string{"--api", ts.URL, "--provider", "codex", "--refresh"}, "", &out); err != nil {
		t.Fatalf("usage quotas: %v", err)
	}
	if seenPath != "/api/v1/usage/quotas" || !strings.Contains(seenQuery, "days=0") || !strings.Contains(seenQuery, "provider=codex") || !strings.Contains(seenQuery, "refresh=1") {
		t.Fatalf("unexpected request: %s?%s", seenPath, seenQuery)
	}
	got := out.String()
	for _, want := range []string{
		"● Codex [pro] · dev@example.com",
		"5小时窗口：剩余 82%（已用 18%）",
		"周窗口：剩余 63.5%（已用 36.5%）",
		"● Antigravity (agy)",
		"Gemini Models / 5h：剩余 85%（已用 15%）",
		"● DeepSeek · 余额 ¥128.40",
		"正在后台刷新",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("quotas output missing %q:\n%s", want, got)
		}
	}

	// JSON output mode.
	out.Reset()
	if err := runUsageCLI([]string{"quotas", "--api", ts.URL, "--json"}, "", &out); err != nil {
		t.Fatalf("usage quotas --json: %v", err)
	}
	var decoded usage.QuotasResponse
	if err := json.Unmarshal(out.Bytes(), &decoded); err != nil {
		t.Fatalf("invalid quotas json: %v\n%s", err, out.String())
	}
	if len(decoded.Cards) != 3 {
		t.Fatalf("expected 3 cards, got %d", len(decoded.Cards))
	}

	// Summary subcommand.
	out.Reset()
	if err := runUsageCLI([]string{"summary", "--api", ts.URL, "--period", "today"}, "", &out); err != nil {
		t.Fatalf("usage summary: %v", err)
	}
	if seenPath != "/api/v1/usage/summary" || !strings.Contains(seenQuery, "period=today") {
		t.Fatalf("unexpected summary request: %s?%s", seenPath, seenQuery)
	}
	sumGot := out.String()
	for _, want := range []string{
		"用量统计（today）",
		"12 次调用（失败 1）",
		"235.0K tokens",
		"¥10.80",
		"斑斑（antigravity）",
		"Gemini 4 Neon",
	} {
		if !strings.Contains(sumGot, want) {
			t.Errorf("summary output missing %q:\n%s", want, sumGot)
		}
	}
}
