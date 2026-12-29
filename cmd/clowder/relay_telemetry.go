package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

type relayHealthSnapshot struct {
	Status           string `json:"status"`
	Version          string `json:"version"`
	OnlineDevices    int    `json:"onlineDevices"`
	ActiveSessions   int    `json:"activeSessions"`
	ActiveClients    int    `json:"activeClients"`
	TelemetryEnabled bool   `json:"telemetryEnabled"`
	UptimeSec        int64  `json:"uptimeSec"`
}

type relayTelemetryJSONOutput struct {
	Health  *relayHealthSnapshot        `json:"health,omitempty"`
	Summary relay.TelemetrySummary      `json:"summary"`
	Pruned  *relay.TelemetryPruneResult `json:"pruned,omitempty"`
}

func runRelayTelemetryCLI(args []string, out io.Writer) error {
	fs := flag.NewFlagSet("relay telemetry", flag.ContinueOnError)
	fs.SetOutput(out)
	dir := fs.String("dir", "", "directory containing telemetry.db (default: CLOWDER_RELAY_TELEMETRY_DIR, /var/lib/clowder-relay/telemetry if present, or ~/.clowder-relay/telemetry)")
	days := fs.Int("days", 7, "recent UTC days to include in daily trend")
	limit := fs.Int("limit", 20, "max installs to list (0 = all)")
	includeTest := fs.Bool("include-test", false, "include dev/test versions (e.g. v2.9.9-test)")
	pruneTest := fs.Bool("prune-test", false, "delete dev/test version rows from telemetry.db")
	healthURL := fs.String("health-url", "", "optional /relay/health URL to display live online device count")
	jsonOut := fs.Bool("json", false, "output structured JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	tDir := resolveRelayTelemetryDir(*dir)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	var pruned *relay.TelemetryPruneResult
	if *pruneTest {
		rw, err := relay.OpenTelemetryStore(tDir)
		if err != nil {
			return err
		}
		res, err := rw.PruneTestVersions(ctx)
		_ = rw.Close()
		if err != nil {
			return err
		}
		pruned = &res
	}

	ro, err := relay.OpenTelemetryStoreReadOnly(tDir)
	if err != nil {
		return err
	}
	defer ro.Close()

	summary, err := ro.QuerySummary(ctx, relay.TelemetryQueryOptions{Days: *days, IncludeTest: *includeTest})
	if err != nil {
		return err
	}

	var health *relayHealthSnapshot
	if u := strings.TrimSpace(*healthURL); u != "" {
		health = fetchRelayHealth(ctx, u)
	}

	if *jsonOut {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(relayTelemetryJSONOutput{Health: health, Summary: summary, Pruned: pruned})
	}
	renderRelayTelemetryText(out, summary, health, pruned, *limit)
	return nil
}

func resolveRelayTelemetryDir(flagDir string) string {
	if d := strings.TrimSpace(flagDir); d != "" {
		return d
	}
	if envDir := strings.TrimSpace(os.Getenv("CLOWDER_RELAY_TELEMETRY_DIR")); envDir != "" {
		return envDir
	}
	if envRooms := strings.TrimSpace(os.Getenv("CLOWDER_RELAY_ROOMS_DIR")); envRooms != "" {
		return filepath.Join(filepath.Dir(envRooms), "telemetry")
	}
	const systemDir = "/var/lib/clowder-relay/telemetry"
	if info, err := os.Stat(filepath.Join(systemDir, "telemetry.db")); err == nil && !info.IsDir() {
		return systemDir
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		return filepath.Join(home, ".clowder-relay", "telemetry")
	}
	return systemDir
}

func fetchRelayHealth(ctx context.Context, rawURL string) *relayHealthSnapshot {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil
	}
	resp, err := (&http.Client{Timeout: 2 * time.Second}).Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	var snap relayHealthSnapshot
	if err := json.NewDecoder(io.LimitReader(resp.Body, 16*1024)).Decode(&snap); err != nil {
		return nil
	}
	return &snap
}

func renderRelayTelemetryText(out io.Writer, s relay.TelemetrySummary, health *relayHealthSnapshot, pruned *relay.TelemetryPruneResult, limit int) {
	if pruned != nil {
		if pruned.DeletedInstalls == 0 && pruned.DeletedDaily == 0 {
			fmt.Fprintln(out, cliT("未发现可清理的测试版本记录。", "No test-version telemetry rows to prune."))
		} else {
			fmt.Fprintf(out, cliT("已清理测试记录：installs=%d，daily=%d（版本：%s）\n\n", "Pruned test rows: installs=%d, daily=%d (versions: %s)\n\n"),
				pruned.DeletedInstalls, pruned.DeletedDaily, strings.Join(pruned.PrunedVersions, ", "))
		}
	}
	if health != nil {
		fmt.Fprintf(out, cliT("中继实时状态：在线设备 %d 台 · 会话 %d · 运行 %s · %s\n", "Relay live: onlineDevices=%d · sessions=%d · uptime=%s · %s\n"),
			health.OnlineDevices, health.ActiveSessions, formatRelayUptime(health.UptimeSec), health.Version)
	}

	o := s.Overview
	cachePct := 0.0
	if o.Tokens24hLatest > 0 {
		cachePct = float64(o.CacheReadLatest) * 100 / float64(o.Tokens24hLatest)
	}
	fmt.Fprintf(out, cliT("遥测库：%s\n设备概览：累计 %d 台（24h 活跃 %d / 开口 %d / 7d %d / 30d %d）", "Telemetry DB: %s\nInstalls: %d total (24h active %d / chatting %d / 7d %d / 30d %d)"),
		s.DBPath, o.TotalInstalls, o.Active1d, o.ActiveChatters1d, o.Active7d, o.Active30d)
	if s.ExcludedTestCount > 0 {
		fmt.Fprintf(out, cliT(" · 已隐藏 %d 台测试版（加 --include-test 查看）", " · %d test installs hidden (--include-test to show)"), s.ExcludedTestCount)
	}
	fmt.Fprintf(out, cliT("\n累计总量：%d 话题 · %d 项目 · %d 只猫 · %d 条消息 · %s tokens\n", "\nLifetime: %d topics · %d projects · %d agents · %d messages · %s tokens\n"),
		o.TopicsTotal, o.ProjectsTotal, o.AgentsTotal, o.MessagesTotal, formatCompactTokens(o.TokensTotal))
	fmt.Fprintf(out, cliT("最近 24h：%d 活跃话题 · %d 轮对话 · %s tokens（缓存读取 %.1f%%）\n", "Latest 24h: %d active topics · %d turns · %s tokens (cache read %.1f%%)\n"),
		o.ActiveTopicsLatest, o.AgentTurnsLatest, formatCompactTokens(o.Tokens24hLatest), cachePct)

	if len(s.ByPlatform) > 0 || len(s.ByVersion) > 0 {
		fmt.Fprintf(out, cliT("分布：平台 %s | 形态 %s | 版本 %s\n", "Breakdown: platform %s | mode %s | version %s\n"),
			formatTelemetryBuckets(s.ByPlatform, 6), formatTelemetryBuckets(s.ByMode, 4), formatTelemetryBuckets(s.ByVersion, 6))
	}
	if len(s.ByCLITokens24h) > 0 {
		fmt.Fprintf(out, cliT("近 24h CLI 消耗：%s\n", "24h CLI tokens: %s\n"), formatTelemetryTokenBuckets(s.ByCLITokens24h, 8))
	}

	if len(s.Daily) > 0 {
		fmt.Fprintf(out, cliT("\n近 %d 天趋势（UTC 日）：\n", "\nDaily trend (last %d UTC days):\n"), s.Days)
		tw := tabwriter.NewWriter(out, 0, 2, 2, ' ', 0)
		fmt.Fprintln(tw, cliT("日期\t活跃\t新增\t活跃话题\t轮次\t24h_Tokens\t缓存占比", "DAY\tACTIVE\tNEW\tTOPICS\tTURNS\tTOKENS_24H\tCACHE"))
		for _, d := range s.Daily {
			pct := "-"
			if d.Tokens24h > 0 {
				pct = fmt.Sprintf("%.1f%%", float64(d.CacheReadTokens24h)*100/float64(d.Tokens24h))
			}
			fmt.Fprintf(tw, "%s\t%d\t%d\t%d\t%d\t%s\t%s\n",
				d.Day, d.ActiveInstalls, d.NewInstalls, d.ActiveTopics24h, d.AgentTurns24h, formatCompactTokens(d.Tokens24h), pct)
		}
		_ = tw.Flush()
	}

	if len(s.Installs) == 0 {
		return
	}
	rows := s.Installs
	truncated := 0
	if limit > 0 && len(rows) > limit {
		truncated = len(rows) - limit
		rows = rows[:limit]
	}
	fmt.Fprintf(out, cliT("\n设备明细（显示 %d/%d）：\n", "\nInstalls (%d/%d):\n"), len(rows), len(s.Installs))
	tw := tabwriter.NewWriter(out, 0, 2, 2, ' ', 0)
	fmt.Fprintln(tw, cliT("ID\t版本\t平台/形态\t最近上报\t话题/猫/消息\t累计Tokens\t24h轮/Tokens\t24h主力CLI", "ID\tVERSION\tPLATFORM\tLAST_SEEN\tT/A/M\tTOTAL_TOK\t24H_T/TOK\tTOP_CLIS"))
	for _, r := range rows {
		shortID := r.InstallID
		if len(shortID) > 8 {
			shortID = shortID[:8]
		}
		fmt.Fprintf(tw, "%s\t%s\t%s/%s·%s\t%s\t%d/%d/%d\t%s\t%d / %s\t%s\n",
			shortID, r.Version, r.OS, r.Arch, r.Mode, formatTelemetryTime(r.LastSeenAt),
			r.TopicsTotal, r.AgentsTotal, r.MessagesTotal, formatCompactTokens(r.TokensTotal),
			r.AgentTurns24h, formatCompactTokens(r.Tokens24h), formatTopCLITokens(r.CLITokens24h, r.EnabledCLIs, 3))
	}
	_ = tw.Flush()
	if truncated > 0 {
		fmt.Fprintf(out, cliT("… 还有 %d 台设备未展示，加 --limit 0 查看全部\n", "... %d more installs omitted (pass --limit 0 to show all)\n"), truncated)
	}
}

func formatCompactTokens(n int64) string {
	if n < 0 {
		n = 0
	}
	switch {
	case n >= 1_000_000_000:
		return fmt.Sprintf("%.2fB", float64(n)/1_000_000_000)
	case n >= 1_000_000:
		return fmt.Sprintf("%.1fM", float64(n)/1_000_000)
	case n >= 1_000:
		return fmt.Sprintf("%.1fK", float64(n)/1_000)
	default:
		return fmt.Sprintf("%d", n)
	}
}

func formatRelayUptime(sec int64) string {
	if sec < 0 {
		sec = 0
	}
	d := time.Duration(sec) * time.Second
	if d >= 24*time.Hour {
		return fmt.Sprintf("%dd%dh", int(d/(24*time.Hour)), int((d%(24*time.Hour))/time.Hour))
	}
	if d >= time.Hour {
		return fmt.Sprintf("%.1fh", d.Hours())
	}
	if d >= time.Minute {
		return fmt.Sprintf("%dm", int(d.Minutes()))
	}
	return fmt.Sprintf("%ds", sec)
}

func formatTelemetryTime(raw string) string {
	if t, err := time.Parse(time.RFC3339, strings.TrimSpace(raw)); err == nil {
		return t.In(time.Local).Format("01-02 15:04")
	}
	return raw
}

func formatTelemetryBuckets(buckets []relay.TelemetryBucket, max int) string {
	if len(buckets) == 0 {
		return "-"
	}
	if max > 0 && len(buckets) > max {
		buckets = buckets[:max]
	}
	parts := make([]string, len(buckets))
	for i, b := range buckets {
		parts[i] = fmt.Sprintf("%s(%d)", b.Key, b.Count)
	}
	return strings.Join(parts, ", ")
}

func formatTelemetryTokenBuckets(buckets []relay.TelemetryTokenBucket, max int) string {
	if len(buckets) == 0 {
		return "-"
	}
	if max > 0 && len(buckets) > max {
		buckets = buckets[:max]
	}
	parts := make([]string, len(buckets))
	for i, b := range buckets {
		parts[i] = fmt.Sprintf("%s %s", b.CLI, formatCompactTokens(b.Tokens))
	}
	return strings.Join(parts, " · ")
}

func formatTopCLITokens(cliTokens map[string]int64, enabled []string, max int) string {
	if len(cliTokens) == 0 {
		if len(enabled) == 0 {
			return "-"
		}
		if max > 0 && len(enabled) > max {
			return strings.Join(enabled[:max], ",") + fmt.Sprintf("+%d", len(enabled)-max)
		}
		return strings.Join(enabled, ",")
	}
	type pair struct {
		k string
		v int64
	}
	list := make([]pair, 0, len(cliTokens))
	for k, v := range cliTokens {
		if v > 0 {
			list = append(list, pair{k, v})
		}
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].v != list[j].v {
			return list[i].v > list[j].v
		}
		return list[i].k < list[j].k
	})
	if max > 0 && len(list) > max {
		list = list[:max]
	}
	parts := make([]string, len(list))
	for i, p := range list {
		parts[i] = fmt.Sprintf("%s:%s", p.k, formatCompactTokens(p.v))
	}
	return strings.Join(parts, " ")
}
