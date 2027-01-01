package usage

import (
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"time"

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func MergeClaudeRateLimit(existing []QuotaWindow, info clowderruntime.ClaudeRateLimitInfo, now time.Time) []QuotaWindow {
	var win *QuotaWindow
	if kind := strings.ToLower(strings.TrimSpace(info.RateLimitType)); kind != "" {
		name, span := claudePassiveWindowSpec(kind)
		if name != "" {
			pct := info.Utilization
			if pct >= 0 && pct <= 1.0 {
				pct *= 100
			}
			w := QuotaWindow{
				Name:        name,
				UsedPercent: math.Min(100, math.Max(0, math.Round(pct*10)/10)),
				SpanSeconds: span,
			}
			if info.ResetsAt > 0 {
				t := time.Unix(info.ResetsAt, 0).UTC()
				w.ResetsAt = &t
			}
			win = &w
		}
	}
	if win != nil {
		existing = mergeQuotaWindow(existing, *win)
	}
	if info.IsUsingOverage != nil {
		existing = applyClaudeOverageWindow(existing, *info.IsUsingOverage)
	}
	return existing
}

func claudePassiveWindowSpec(kind string) (name string, spanSecs int64) {
	switch kind {
	case "five_hour":
		return "5 小时", 5 * 3600
	case "seven_day":
		return "7 天", 7 * 86400
	case "seven_day_opus":
		return "7 天 · Opus", 7 * 86400
	case "seven_day_sonnet":
		return "7 天 · Sonnet", 7 * 86400
	case "seven_day_overage_included":
		return "7 天 · Fable", 7 * 86400
	default:
		return "", 0
	}
}

func mergeQuotaWindow(existing []QuotaWindow, incoming QuotaWindow) []QuotaWindow {
	out := make([]QuotaWindow, 0, len(existing)+1)
	replaced := false
	for _, w := range existing {
		if w.Name == incoming.Name && w.Group == incoming.Group {
			out = append(out, incoming)
			replaced = true
		} else {
			out = append(out, w)
		}
	}
	if !replaced {
		out = append(out, incoming)
	}
	sort.SliceStable(out, func(i, j int) bool {
		return claudeWindowOrder(out[i].Name) < claudeWindowOrder(out[j].Name)
	})
	return out
}

func applyClaudeOverageWindow(ws []QuotaWindow, active bool) []QuotaWindow {
	out := make([]QuotaWindow, 0, len(ws)+1)
	for _, w := range ws {
		if w.Name == "超额用量" {
			continue
		}
		out = append(out, w)
	}
	if active {
		out = append(out, QuotaWindow{Name: "超额用量", Display: "使用中"})
	}
	return out
}

func claudeWindowOrder(name string) int {
	switch name {
	case "5 小时":
		return 0
	case "7 天":
		return 1
	case "7 天 · Opus":
		return 2
	case "7 天 · Sonnet":
		return 3
	case "7 天 · Fable":
		return 4
	case "超额额度":
		return 5
	case "超额用量":
		return 6
	default:
		return 10
	}
}

func attachHistory(cards []QuotaCard, snaps []store.QuotaSnapshot, now time.Time) {
	type hKey struct {
		provider string
		account  string
		window   string
	}
	grouped := map[hKey][]QuotaPoint{}
	named := map[hKey]bool{}
	counts := map[string]int{}
	for _, c := range cards {
		counts[c.Provider]++
	}
	for _, s := range snaps {
		k := hKey{provider: s.Provider, account: s.Account, window: s.WindowName}
		if s.Account != "" {
			named[hKey{provider: s.Provider, window: s.WindowName}] = true
		}
		grouped[k] = append(grouped[k], QuotaPoint{At: s.RecordedAt, UsedPercent: s.UsedPercent})
	}
	for ci := range cards {
		c := &cards[ci]
		for wi := range c.Windows {
			w := &c.Windows[wi]
			winKey := w.Name
			if w.Group != "" {
				winKey = w.Group + " · " + w.Name
			}
			pts := grouped[hKey{provider: c.Provider, account: c.Account, window: winKey}]
			if len(pts) == 0 && len(w.History) == 0 && counts[c.Provider] == 1 {
				anonymous := hKey{provider: c.Provider, window: winKey}
				if !named[anonymous] {
					pts = grouped[anonymous]
				}
			}
			if len(pts) > 0 {
				w.History = sampleQuotaHistory(pts, now)
			}
		}
	}
}

func sampleQuotaHistory(pts []QuotaPoint, now time.Time) []QuotaPoint {
	const budget = 96
	cut := func(age time.Duration) int {
		start := now.Add(-age)
		return sort.Search(len(pts), func(i int) bool { return !pts[i].At.Before(start) })
	}
	day := cut(24 * time.Hour)
	recent := pts[day:]
	if len(recent) > budget {
		// Reserve full five-minute resolution for the shortest active window.
		short := max(cut(5*time.Hour), len(pts)-budget+2)
		recent = append(sampleQuotaSegment(pts[day:short], budget-(len(pts)-short)), pts[short:]...)
	}
	return append(sampleQuotaSegment(pts[:day:day], budget), recent...)
}

// Keep endpoints and reset pairs first. If resets alone exceed the budget,
// prefer the newest complete pairs. Fill remaining slots uniformly.
func sampleQuotaSegment(pts []QuotaPoint, budget int) []QuotaPoint {
	if len(pts) <= budget {
		return pts[:len(pts):len(pts)]
	}
	keep := make([]bool, len(pts))
	keep[0], keep[len(pts)-1] = true, true
	left := budget - 2
	for i := len(pts) - 1; i > 0 && left >= 2; i-- {
		if pts[i-1].UsedPercent-pts[i].UsedPercent >= 10 {
			for _, idx := range []int{i - 1, i} {
				if !keep[idx] {
					keep[idx] = true
					left--
				}
			}
		}
	}
	available := len(pts) - budget + left
	out := make([]QuotaPoint, 0, budget)
	acc := available / 2
	for i, p := range pts {
		if !keep[i] {
			acc += left
			if acc < available {
				continue
			}
			acc -= available
		}
		out = append(out, p)
	}
	return out
}

func adjustElapsedWindows(card QuotaCard, now time.Time) QuotaCard {
	out := card
	if len(card.Windows) == 0 {
		return out
	}
	out.Windows = make([]QuotaWindow, len(card.Windows))
	for i, w := range card.Windows {
		if w.ResetsAt != nil && !w.ResetsAt.After(now) {
			w.UsedPercent = 0
			w.ResetsAt = nil
		}
		out.Windows[i] = w
	}
	return out
}

// FormatWindowSpan formats a quota window duration in canonical Chinese labels
// (translated to English via localize.go when needed).
func FormatWindowSpan(secs int64) string {
	switch {
	case secs <= 0:
		return "窗口"
	case secs%86400 == 0:
		return fmt.Sprintf("%d 天", secs/86400)
	case secs%3600 == 0:
		return fmt.Sprintf("%d 小时", secs/3600)
	default:
		return fmt.Sprintf("%d 分钟", secs/60)
	}
}

func anyFloat(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case string:
		n, err := strconv.ParseFloat(strings.TrimSpace(x), 64)
		if err == nil {
			return n
		}
	}
	return -1
}
