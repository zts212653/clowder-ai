package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/usage"
)

func runUsageCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) > 0 && (args[0] == "-h" || args[0] == "--help" || args[0] == "help") {
		printUsageCLIHelp(out)
		return nil
	}
	sub := "quotas"
	rest := args
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		sub = strings.ToLower(strings.TrimSpace(args[0]))
		rest = args[1:]
	}
	switch sub {
	case "quotas", "quota", "q":
		return runUsageQuotasCLI(rest, defaultDB, out)
	case "summary", "sum", "stats":
		return runUsageSummaryCLI(rest, defaultDB, out)
	default:
		printUsageCLIHelp(out)
		return fmt.Errorf("unknown usage subcommand %q (expected: quotas | summary)", sub)
	}
}

func printUsageCLIHelp(w io.Writer) {
	fmt.Fprint(w, cliT(`clowder usage — 查看各 CLI 订阅额度余量与本地用量统计

用法:
  clowder usage [quotas] [--provider <name>] [--refresh] [--json]
  clowder usage summary [--period today|24h|7d|30d|90d|all] [--tz <IANA>] [--json]

说明:
  默认执行 quotas，直接查看各订阅账号的剩余额度百分比、余额与重置倒计时。
  别名: clowder quota / clowder quotas
`, `clowder usage — View CLI subscription quota remaining and local usage statistics

Usage:
  clowder usage [quotas] [--provider <name>] [--refresh] [--json]
  clowder usage summary [--period today|24h|7d|30d|90d|all] [--tz <IANA>] [--json]

Notes:
  Defaults to quotas, showing remaining quota percentages, balances, and reset countdowns.
  Aliases: clowder quota / clowder quotas
`))
}

func runUsageQuotasCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("usage quotas", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	provider := fs.String("provider", "", "Filter by provider id (e.g. codex, claude, agy, gemini)")
	refresh := fs.Bool("refresh", false, "Force live quota probe")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-provider": true, "--provider": true,
	}, map[string]bool{
		"-refresh": true, "--refresh": true,
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	// Allow positional provider shorthand: `clowder usage quotas codex`
	if strings.TrimSpace(*provider) == "" && fs.NArg() > 0 {
		*provider = strings.TrimSpace(fs.Arg(0))
	}

	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	if base == "" {
		return errors.New(cliT("猫咖服务未运行，请先运行 `clowder start` 启动后再查询用量", "Clowder server is not running; start it with `clowder start` first"))
	}
	q := url.Values{"days": {"0"}}
	if p := strings.TrimSpace(*provider); p != "" {
		q.Set("provider", p)
	}
	if *refresh {
		q.Set("refresh", "1")
	}
	endpoint := base + "/api/v1/usage/quotas"
	if encoded := q.Encode(); encoded != "" {
		endpoint += "?" + encoded
	}

	var resp usage.QuotasResponse
	if err := companionDoJSON(http.MethodGet, endpoint, nil, nil, &resp); err != nil {
		return err
	}
	if *asJSON {
		return encodeIndentedJSON(out, resp)
	}
	formatUsageQuotas(out, resp, time.Now())
	return nil
}

func formatUsageQuotas(out io.Writer, resp usage.QuotasResponse, now time.Time) {
	if len(resp.Cards) == 0 {
		fmt.Fprintln(out, "暂无可查询的订阅额度卡片（可先在设置→账号中登录对应 CLI，或加 --refresh 重试）。")
		return
	}
	provCount := map[string]int{}
	for _, c := range resp.Cards {
		provCount[strings.ToLower(strings.TrimSpace(c.Provider))]++
	}
	for i, card := range resp.Cards {
		if i > 0 {
			fmt.Fprintln(out)
		}
		header := card.Name
		if header == "" {
			header = card.Provider
		}
		if card.Provider != "" && !strings.EqualFold(header, card.Provider) {
			header += " (" + card.Provider + ")"
		}
		if card.Plan != "" {
			header += " [" + card.Plan + "]"
		}
		if card.Active != nil && *card.Active && provCount[strings.ToLower(strings.TrimSpace(card.Provider))] > 1 {
			header += " [当前]"
		}
		if card.Account != "" {
			header += " · " + card.Account
		}
		if card.Alias != "" && card.Alias != card.Account {
			header += " (" + card.Alias + ")"
		}
		if card.Balance != "" {
			header += " · 余额 " + card.Balance
		}
		fmt.Fprintf(out, "● %s\n", header)

		if len(card.Windows) == 0 {
			if card.Error != "" {
				fmt.Fprintf(out, "  状态：读取失败（%s）\n", card.Error)
			} else if card.Balance == "" {
				fmt.Fprintln(out, "  （暂无窗口数据）")
			}
			continue
		}
		for _, w := range card.Windows {
			label := strings.TrimSpace(w.Name)
			if w.Group != "" && !strings.EqualFold(w.Group, label) {
				if label == "" {
					label = w.Group
				} else {
					label = w.Group + " / " + label
				}
			}
			if label == "" {
				label = "额度"
			}
			var parts []string
			if w.Display != "" && w.UsedPercent == 0 && w.ResetsAt == nil {
				parts = append(parts, w.Display)
			} else {
				used := clampPercent(w.UsedPercent)
				remain := clampPercent(100 - used)
				parts = append(parts, fmt.Sprintf("剩余 %s（已用 %s）", formatPct(remain), formatPct(used)))
				if w.Display != "" {
					parts = append(parts, w.Display)
				}
			}
			if w.ResetsAt != nil && !w.ResetsAt.IsZero() {
				parts = append(parts, formatResetCountdown(*w.ResetsAt, now))
			}
			fmt.Fprintf(out, "  - %s：%s\n", label, strings.Join(parts, " · "))
		}
		if card.Error != "" {
			fmt.Fprintf(out, "  提示：%s\n", card.Error)
		}
	}
	if resp.Refreshing {
		fmt.Fprintln(out, "\n（部分额度正在后台刷新，如需实时最新值可加 --refresh）")
	}
}

func runUsageSummaryCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("usage summary", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	period := fs.String("period", "7d", "Period: today | 24h | 7d | 30d | 90d | all | YYYY-MM-DD..YYYY-MM-DD")
	tz := fs.String("tz", "", "IANA timezone (default local)")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-period": true, "--period": true,
		"-tz": true, "--tz": true,
	}, map[string]bool{
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() > 0 && strings.TrimSpace(*period) == "7d" {
		*period = strings.TrimSpace(fs.Arg(0))
	}

	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	if base == "" {
		return errors.New(cliT("猫咖服务未运行，请先运行 `clowder start` 启动后再查询用量", "Clowder server is not running; start it with `clowder start` first"))
	}
	q := url.Values{}
	if p := strings.TrimSpace(*period); p != "" {
		q.Set("period", p)
	}
	if z := strings.TrimSpace(*tz); z != "" {
		q.Set("tz", z)
	}
	endpoint := base + "/api/v1/usage/summary"
	if encoded := q.Encode(); encoded != "" {
		endpoint += "?" + encoded
	}

	var resp usage.SummaryResponse
	if err := companionDoJSON(http.MethodGet, endpoint, nil, nil, &resp); err != nil {
		return err
	}
	if *asJSON {
		return encodeIndentedJSON(out, resp)
	}
	formatUsageSummary(out, resp)
	return nil
}

func formatUsageSummary(out io.Writer, resp usage.SummaryResponse) {
	t := resp.Totals
	fmt.Fprintf(out, "用量统计（%s）\n", resp.Period)
	costStr := formatUsageCost(t.CostUSD, resp.Currency, resp.USDToCNY)
	fmt.Fprintf(out, "总计：%d 次调用（失败 %d）· %s tokens（输入 %s / 输出 %s / 缓存读 %s · 命中率 %s）· 估算 %s\n",
		t.Calls, t.Errors,
		formatTokenCount(t.TotalTokens),
		formatTokenCount(t.InputTokens),
		formatTokenCount(t.OutputTokens),
		formatTokenCount(t.CacheReadTokens),
		formatPct(t.CacheHitRate*100),
		costStr,
	)
	if len(resp.ByAgent) > 0 {
		fmt.Fprintln(out, "\n按成员：")
		for _, ag := range resp.ByAgent {
			name := ag.Name
			if name == "" {
				name = ag.AgentID
			}
			fmt.Fprintf(out, "  - %s（%s）：%d 次 · %s tokens · %s\n",
				name, ag.AgentID, ag.Totals.Calls,
				formatTokenCount(ag.Totals.TotalTokens),
				formatUsageCost(ag.Totals.CostUSD, resp.Currency, resp.USDToCNY),
			)
		}
	}
	if len(resp.ByModel) > 0 {
		fmt.Fprintln(out, "\n按模型（Top 5）：")
		limit := len(resp.ByModel)
		if limit > 5 {
			limit = 5
		}
		for _, m := range resp.ByModel[:limit] {
			name := m.DisplayName
			if name == "" {
				name = m.Model
			}
			fmt.Fprintf(out, "  - %s：%d 次 · %s tokens · %s\n",
				name, m.Totals.Calls,
				formatTokenCount(m.Totals.TotalTokens),
				formatUsageCost(m.Totals.CostUSD, resp.Currency, resp.USDToCNY),
			)
		}
	}
}

func clampPercent(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	if v < 0 {
		return 0
	}
	if v > 100 {
		return 100
	}
	return v
}

func formatPct(v float64) string {
	rounded := math.Round(v*10) / 10
	if math.Abs(rounded-math.Round(rounded)) < 0.05 {
		return fmt.Sprintf("%.0f%%", math.Round(rounded))
	}
	return fmt.Sprintf("%.1f%%", rounded)
}

func formatResetCountdown(resetAt, now time.Time) string {
	localReset := resetAt.In(time.Local)
	diff := resetAt.Sub(now)
	clock := localReset.Format("15:04")
	if localReset.Format("2006-01-02") != now.In(time.Local).Format("2006-01-02") {
		clock = localReset.Format("01-02 15:04")
	}
	if diff <= 0 {
		return fmt.Sprintf("即将重置 (%s)", clock)
	}
	totalMins := int(math.Ceil(diff.Minutes()))
	if totalMins < 60 {
		return fmt.Sprintf("%d分钟后重置 (%s)", totalMins, clock)
	}
	hours := totalMins / 60
	mins := totalMins % 60
	if hours >= 24 {
		days := hours / 24
		remHours := hours % 24
		if remHours == 0 {
			return fmt.Sprintf("%d天后重置 (%s)", days, clock)
		}
		return fmt.Sprintf("%d天%d小时后重置 (%s)", days, remHours, clock)
	}
	if mins == 0 {
		return fmt.Sprintf("%d小时后重置 (%s)", hours, clock)
	}
	return fmt.Sprintf("%d小时%d分后重置 (%s)", hours, mins, clock)
}

func formatTokenCount(n int) string {
	switch {
	case n >= 1_000_000:
		return fmt.Sprintf("%.2fM", float64(n)/1_000_000)
	case n >= 1_000:
		return fmt.Sprintf("%.1fK", float64(n)/1_000)
	default:
		return fmt.Sprintf("%d", n)
	}
}

func formatUsageCost(usd float64, currency string, rate float64) string {
	if strings.EqualFold(currency, "CNY") && rate > 0 {
		return fmt.Sprintf("¥%.2f", usd*rate)
	}
	return fmt.Sprintf("$%.2f", usd)
}
