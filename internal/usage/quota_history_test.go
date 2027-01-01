package usage

import (
	"context"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestQuotaHistorySampling(t *testing.T) {
	t.Parallel()
	now := time.Now()
	var pts []QuotaPoint
	for i := 30 * 288; i >= 0; i-- {
		used := float64(10)
		if i == 900 {
			used = 85
		}
		pts = append(pts, QuotaPoint{At: now.Add(-time.Duration(i) * 5 * time.Minute), UsedPercent: used})
	}
	got := sampleQuotaHistory(pts, now)
	if len(got) != 192 {
		t.Fatalf("got %d points", len(got))
	}
	seen := map[time.Time]bool{}
	for i, p := range got {
		if i > 0 && !p.At.After(got[i-1].At) {
			t.Fatal("unordered samples")
		}
		seen[p.At] = true
	}
	for i := 0; i <= 60; i++ {
		if !seen[now.Add(-time.Duration(i)*5*time.Minute)] {
			t.Fatal("lost short window sample", i)
		}
	}
	if !seen[now.Add(-4500*time.Minute)] || !seen[now.Add(-4495*time.Minute)] {
		t.Fatal("lost reset pair")
	}
	sparse := pts[len(pts)-96:]
	if len(sampleQuotaHistory(sparse, now)) != 96 {
		t.Fatal("lost sparse recent samples")
	}
}
func TestQuotaHistoryAnonymousFallback(t *testing.T) {
	t.Parallel()
	now := time.Now()
	card := QuotaCard{Provider: "codex", Account: "a", Windows: []QuotaWindow{{Name: "5h"}}}
	snaps := []store.QuotaSnapshot{{Provider: "codex", WindowName: "5h", RecordedAt: now}}
	attachHistory([]QuotaCard{card}, snaps, now)
	if len(card.Windows[0].History) != 1 {
		t.Fatal("no anonymous fallback")
	}
	card.Windows[0].History = nil
	attachHistory([]QuotaCard{card, {Provider: "codex", Account: "b"}}, snaps, now)
	if len(card.Windows[0].History) != 0 {
		t.Fatal("shared anonymous history across accounts")
	}
}
func TestQuotaHistoryEmitted(t *testing.T) {
	t.Parallel()
	qs := NewQuotaService(openTestStore(t))
	defer qs.Close()
	now := time.Now().UTC()
	card := QuotaCard{Provider: "zai", Windows: []QuotaWindow{{Name: "5h", UsedPercent: 11}}}
	qs.RecordCardSnapshots(context.Background(), card, now.AddDate(0, 0, -20))
	qs.cached["zai"] = card
	var got QuotasResponse
	qs.SetOnUpdated(func(r QuotasResponse) { got = r })
	qs.emitUpdated(now)
	if got.Days != 30 || len(got.Cards) != 1 || len(got.Cards[0].Windows[0].History) != 1 {
		t.Fatal(got)
	}
}

func TestDenseShortWindowBudget(t *testing.T) {
	t.Parallel()
	now := time.Now()
	var pts []QuotaPoint
	for i := 200; i >= 0; i-- {
		pts = append(pts, QuotaPoint{At: now.Add(-time.Duration(i) * time.Minute), UsedPercent: float64(200-i) / 2})
	}
	got := sampleQuotaHistory(pts, now)
	if len(got) != 96 || got[0] != pts[0] || got[95] != pts[200] {
		t.Fatal("dense samples must retain endpoints within budget")
	}
}

func TestFormatWindowSpan(t *testing.T) {
	t.Parallel()
	cases := []struct {
		secs int64
		want string
	}{
		{0, "窗口"},
		{-60, "窗口"},
		{18000, "5 小时"},
		{604800, "7 天"},
		{2 * 86400, "2 天"},
		{3 * 3600, "3 小时"},
		{900, "15 分钟"},
	}
	for _, tc := range cases {
		if got := FormatWindowSpan(tc.secs); got != tc.want {
			t.Errorf("FormatWindowSpan(%d) = %q, want %q", tc.secs, got, tc.want)
		}
	}
}
