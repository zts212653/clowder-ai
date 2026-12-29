package relay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/sqliteutil"
)

// TelemetryQueryOptions configures read-only aggregation over telemetry.db.
type TelemetryQueryOptions struct {
	Days        int
	IncludeTest bool
	Now         time.Time
	Version     string
	Platform    string
	Mode        string
	CLI         string
	Limit       int
}

type TelemetryCohortCell struct {
	Offset int `json:"offset"`
	Hit    int `json:"hit"`
	Total  int `json:"total"`
}

type TelemetryCohortRow struct {
	Day   string                `json:"day"`
	Size  int                   `json:"size"`
	Cells []TelemetryCohortCell `json:"cells"`
}

type TelemetryBucket struct {
	Key   string `json:"key"`
	Count int    `json:"count"`
}

type TelemetryTokenBucket struct {
	CLI    string `json:"cli"`
	Tokens int64  `json:"tokens"`
}

type TelemetryOverview struct {
	TotalInstalls      int   `json:"totalInstalls"`
	Active1d           int   `json:"active1d"`
	ActiveChatters1d   int   `json:"activeChatters1d"`
	Active7d           int   `json:"active7d"`
	Active30d          int   `json:"active30d"`
	SetupInstalls      int   `json:"setupInstalls"`
	ActivatedInstalls  int   `json:"activatedInstalls"`
	HeavyInstalls      int   `json:"heavyInstalls"`
	MedianTurns24h     int64 `json:"medianTurns24h"`
	D1RetainedNum      int   `json:"d1RetainedNum"`
	D1RetainedDen      int   `json:"d1RetainedDen"`
	TopicsTotal        int64 `json:"topicsTotal"`
	ProjectsTotal      int64 `json:"projectsTotal"`
	AgentsTotal        int64 `json:"agentsTotal"`
	MessagesTotal      int64 `json:"messagesTotal"`
	TokensTotal        int64 `json:"tokensTotal"`
	ActiveTopicsLatest int64 `json:"activeTopicsLatest"`
	AgentTurnsLatest   int64 `json:"agentTurnsLatest"`
	Tokens24hLatest    int64 `json:"tokens24hLatest"`
	CacheReadLatest    int64 `json:"cacheReadLatest"`
}

type TelemetryDailyRollup struct {
	Day                string `json:"day"`
	ActiveInstalls     int    `json:"activeInstalls"`
	NewInstalls        int    `json:"newInstalls"`
	ActivatedInstalls  int    `json:"activatedInstalls"`
	ActiveTopics24h    int64  `json:"activeTopics24h"`
	AgentTurns24h      int64  `json:"agentTurns24h"`
	Tokens24h          int64  `json:"tokens24h"`
	InputTokens24h     int64  `json:"inputTokens24h"`
	OutputTokens24h    int64  `json:"outputTokens24h"`
	CacheReadTokens24h int64  `json:"cacheReadTokens24h"`
}

type TelemetryInstallRow struct {
	InstallID          string           `json:"installId"`
	FirstSeenDay       string           `json:"firstSeenDay"`
	LastSeenDay        string           `json:"lastSeenDay"`
	LastSeenAt         string           `json:"lastSeenAt"`
	PingCount          int64            `json:"pingCount"`
	Version            string           `json:"version"`
	OS                 string           `json:"os"`
	Arch               string           `json:"arch"`
	Mode               string           `json:"mode"`
	Locale             string           `json:"locale"`
	EnabledCLIs        []string         `json:"enabledClis"`
	TopicsTotal        int64            `json:"topicsTotal"`
	ProjectsTotal      int64            `json:"projectsTotal"`
	AgentsTotal        int64            `json:"agentsTotal"`
	MessagesTotal      int64            `json:"messagesTotal"`
	TokensTotal        int64            `json:"tokensTotal"`
	ActiveTopics24h    int64            `json:"activeTopics24h"`
	AgentTurns24h      int64            `json:"agentTurns24h"`
	Tokens24h          int64            `json:"tokens24h"`
	InputTokens24h     int64            `json:"inputTokens24h"`
	OutputTokens24h    int64            `json:"outputTokens24h"`
	CacheReadTokens24h int64            `json:"cacheReadTokens24h"`
	CLITokens24h       map[string]int64 `json:"cliTokens24h,omitempty"`
}

type TelemetrySummary struct {
	GeneratedAt       string                 `json:"generatedAt"`
	DBPath            string                 `json:"dbPath"`
	Days              int                    `json:"days"`
	IncludeTest       bool                   `json:"includeTest"`
	ExcludedTestCount int                    `json:"excludedTestCount"`
	Overview          TelemetryOverview      `json:"overview"`
	ByVersion         []TelemetryBucket      `json:"byVersion"`
	ByPlatform        []TelemetryBucket      `json:"byPlatform"`
	ByMode            []TelemetryBucket      `json:"byMode"`
	ByEnabledCLI      []TelemetryBucket      `json:"byEnabledCli"`
	ByCLITokens24h    []TelemetryTokenBucket `json:"byCliTokens24h"`
	Daily             []TelemetryDailyRollup `json:"daily"`
	CohortOffsets     []int                  `json:"cohortOffsets,omitempty"`
	Cohorts           []TelemetryCohortRow   `json:"cohorts,omitempty"`
	Installs          []TelemetryInstallRow  `json:"installs"`
}

type TelemetryPruneResult struct {
	DBPath          string   `json:"dbPath"`
	DeletedInstalls int64    `json:"deletedInstalls"`
	DeletedDaily    int64    `json:"deletedDaily"`
	PrunedVersions  []string `json:"prunedVersions"`
}

type telemetryDailySnapshot struct {
	day, installID, version, receivedAt          string
	activeTopics, agentTurns                     int64
	tokens24h, input24h, output24h, cacheRead24h int64
	cliTokens                                    map[string]int64
}

// OpenTelemetryStoreReadOnly opens an existing <dir>/telemetry.db in read-only mode
// without creating the directory or database file.
func OpenTelemetryStoreReadOnly(dir string) (*TelemetryStore, error) {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return nil, errors.New("empty telemetry directory")
	}
	dbPath := filepath.Join(dir, "telemetry.db")
	info, err := os.Stat(dbPath)
	if err != nil {
		return nil, fmt.Errorf("telemetry db not found (%s): %w", dbPath, err)
	}
	if info.IsDir() {
		return nil, fmt.Errorf("telemetry db path is a directory: %s", dbPath)
	}
	db, err := sqliteutil.OpenReadOnly("file:"+filepath.ToSlash(dbPath), 5000)
	if err != nil {
		return nil, fmt.Errorf("open telemetry db read-only: %w", err)
	}
	db.SetMaxOpenConns(1)
	if err := db.Ping(); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("ping telemetry db: %w", err)
	}
	return &TelemetryStore{db: db, dbPath: dbPath}, nil
}

// QuerySummary aggregates installs, breakdowns, and daily rollups from telemetry.db.
func (s *TelemetryStore) QuerySummary(ctx context.Context, opts TelemetryQueryOptions) (TelemetrySummary, error) {
	if s == nil {
		return TelemetrySummary{}, errors.New("telemetry store closed")
	}
	days := opts.Days
	if days <= 0 {
		days = 7
	}
	now := opts.Now.UTC()
	if opts.Now.IsZero() {
		now = time.Now().UTC()
	}
	cutoff24h := now.Add(-24 * time.Hour)
	day1Cutoff := now.AddDate(0, 0, -1).Format("2006-01-02")
	day7Cutoff := now.AddDate(0, 0, -6).Format("2006-01-02")
	day30Cutoff := now.AddDate(0, 0, -29).Format("2006-01-02")
	windowCutoff := now.AddDate(0, 0, -(days - 1)).Format("2006-01-02")

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return TelemetrySummary{}, errors.New("telemetry store closed")
	}

	installs, excludedTest, excludedIDs, firstSeenByID, err := s.loadInstallsLocked(ctx, opts.IncludeTest)
	if err != nil {
		return TelemetrySummary{}, err
	}
	latestDailyByID, windowDaily, allDaily, err := s.loadDailyLocked(ctx, windowCutoff, opts.IncludeTest, excludedIDs)
	if err != nil {
		return TelemetrySummary{}, err
	}

	summary := TelemetrySummary{
		GeneratedAt:       now.Format(time.RFC3339),
		DBPath:            s.dbPath,
		Days:              days,
		IncludeTest:       opts.IncludeTest,
		ExcludedTestCount: excludedTest,
		Installs:          make([]TelemetryInstallRow, 0, len(installs)),
	}
	byVersion, byPlatform, byMode, byEnabledCLI := map[string]int{}, map[string]int{}, map[string]int{}, map[string]int{}
	byCLITokens := map[string]int64{}
	matchedIDs := make(map[string]struct{}, len(installs))
	turnsNonZero := make([]int64, 0, len(installs))
	hasFilter := hasTelemetryFilter(opts)

	for _, row := range installs {
		if latest, ok := latestDailyByID[row.InstallID]; ok {
			row.ActiveTopics24h, row.AgentTurns24h = latest.activeTopics, latest.agentTurns
			row.Tokens24h, row.InputTokens24h = latest.tokens24h, latest.input24h
			row.OutputTokens24h, row.CacheReadTokens24h = latest.output24h, latest.cacheRead24h
			row.CLITokens24h = latest.cliTokens
		}
		if hasFilter && !matchesTelemetryFilter(row, opts) {
			continue
		}
		matchedIDs[row.InstallID] = struct{}{}
		summary.Overview.TotalInstalls++
		active1d := false
		if ts, err := time.Parse(time.RFC3339, row.LastSeenAt); err == nil {
			active1d = !ts.Before(cutoff24h)
		} else {
			active1d = row.LastSeenDay >= day1Cutoff
		}
		if active1d {
			summary.Overview.Active1d++
		}
		if row.LastSeenDay >= day7Cutoff {
			summary.Overview.Active7d++
		}
		if row.LastSeenDay >= day30Cutoff {
			summary.Overview.Active30d++
		}
		activated := row.MessagesTotal > 0 || row.TokensTotal > 0
		if activated || row.TopicsTotal >= 2 || row.ProjectsTotal >= 1 {
			summary.Overview.SetupInstalls++
		}
		if activated {
			summary.Overview.ActivatedInstalls++
		}
		if row.MessagesTotal >= 20 || row.TokensTotal >= 10_000_000 {
			summary.Overview.HeavyInstalls++
		}
		summary.Overview.TopicsTotal += row.TopicsTotal
		summary.Overview.ProjectsTotal += row.ProjectsTotal
		summary.Overview.AgentsTotal += row.AgentsTotal
		summary.Overview.MessagesTotal += row.MessagesTotal
		summary.Overview.TokensTotal += row.TokensTotal
		if active1d {
			if row.AgentTurns24h > 0 || row.Tokens24h > 0 {
				summary.Overview.ActiveChatters1d++
			}
			if row.AgentTurns24h > 0 {
				turnsNonZero = append(turnsNonZero, row.AgentTurns24h)
			}
			summary.Overview.ActiveTopicsLatest += row.ActiveTopics24h
			summary.Overview.AgentTurnsLatest += row.AgentTurns24h
			summary.Overview.Tokens24hLatest += row.Tokens24h
			summary.Overview.CacheReadLatest += row.CacheReadTokens24h
			for cli, tok := range row.CLITokens24h {
				byCLITokens[cli] += tok
			}
		}

		byVersion[row.Version]++
		byPlatform[row.OS+"/"+row.Arch]++
		byMode[row.Mode]++
		for _, cli := range row.EnabledCLIs {
			byEnabledCLI[cli]++
		}
		summary.Installs = append(summary.Installs, row)
	}
	if len(turnsNonZero) > 0 {
		sort.Slice(turnsNonZero, func(i, j int) bool { return turnsNonZero[i] < turnsNonZero[j] })
		summary.Overview.MedianTurns24h = turnsNonZero[len(turnsNonZero)/2]
	}

	filteredWindow := windowDaily
	filteredAll := allDaily
	if hasFilter {
		filteredWindow = filterDailyByIDs(windowDaily, matchedIDs)
		filteredAll = filterDailyByIDs(allDaily, matchedIDs)
	}
	summary.ByVersion = sortTelemetryBuckets(byVersion)
	summary.ByPlatform = sortTelemetryBuckets(byPlatform)
	summary.ByMode = sortTelemetryBuckets(byMode)
	summary.ByEnabledCLI = sortTelemetryBuckets(byEnabledCLI)
	summary.ByCLITokens24h = sortTelemetryTokenBuckets(byCLITokens)
	summary.Daily = buildTelemetryDailyRollups(filteredWindow, firstSeenByID)
	offsets, cohorts, d1Num, d1Den := buildTelemetryCohorts(filteredAll, firstSeenByID, now, 7)
	summary.CohortOffsets = offsets
	summary.Cohorts = cohorts
	summary.Overview.D1RetainedNum = d1Num
	summary.Overview.D1RetainedDen = d1Den
	if opts.Limit > 0 && len(summary.Installs) > opts.Limit {
		summary.Installs = summary.Installs[:opts.Limit]
	}
	return summary, nil
}

// PruneTestVersions deletes dev/test/mock rows from both telemetry tables by exact row identity.
func (s *TelemetryStore) PruneTestVersions(ctx context.Context) (TelemetryPruneResult, error) {
	if s == nil {
		return TelemetryPruneResult{}, errors.New("telemetry store closed")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return TelemetryPruneResult{}, errors.New("telemetry store closed")
	}

	installIDs, orphanDaily, versions, err := s.collectTestRowsLocked(ctx)
	if err != nil {
		return TelemetryPruneResult{}, err
	}
	res := TelemetryPruneResult{DBPath: s.dbPath, PrunedVersions: versions}
	if len(installIDs) == 0 && len(orphanDaily) == 0 {
		return res, nil
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return TelemetryPruneResult{}, err
	}
	defer func() { _ = tx.Rollback() }()

	if len(installIDs) > 0 {
		placeholders := strings.TrimSuffix(strings.Repeat("?,", len(installIDs)), ",")
		args := make([]any, len(installIDs))
		for i, id := range installIDs {
			args[i] = id
		}
		r1, err := tx.ExecContext(ctx, `DELETE FROM telemetry_installs WHERE install_id IN (`+placeholders+`)`, args...)
		if err != nil {
			return TelemetryPruneResult{}, err
		}
		res.DeletedInstalls, _ = r1.RowsAffected()

		r2, err := tx.ExecContext(ctx, `DELETE FROM telemetry_daily WHERE install_id IN (`+placeholders+`)`, args...)
		if err != nil {
			return TelemetryPruneResult{}, err
		}
		res.DeletedDaily, _ = r2.RowsAffected()
	}

	for _, pair := range orphanDaily {
		r, err := tx.ExecContext(ctx, `DELETE FROM telemetry_daily WHERE day = ? AND install_id = ?`, pair[0], pair[1])
		if err != nil {
			return TelemetryPruneResult{}, err
		}
		if n, _ := r.RowsAffected(); n > 0 {
			res.DeletedDaily += n
		}
	}

	if err := tx.Commit(); err != nil {
		return TelemetryPruneResult{}, err
	}
	return res, nil
}

func parseEnabledCLIsJSON(raw string) []string {
	var clis []string
	_ = json.Unmarshal([]byte(raw), &clis)
	if clis == nil {
		return []string{}
	}
	return clis
}

func (s *TelemetryStore) loadInstallsLocked(ctx context.Context, includeTest bool) ([]TelemetryInstallRow, int, map[string]struct{}, map[string]string, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT install_id, first_seen_day, last_seen_day, last_seen_at, ping_count,
			version, os, arch, mode, locale, enabled_clis_json,
			topics_total, projects_total, agents_total, messages_total, tokens_total
		FROM telemetry_installs ORDER BY last_seen_at DESC, install_id ASC`)
	if err != nil {
		return nil, 0, nil, nil, err
	}
	defer rows.Close()

	var out []TelemetryInstallRow
	excluded := 0
	excludedIDs := map[string]struct{}{}
	firstSeen := map[string]string{}
	for rows.Next() {
		var r TelemetryInstallRow
		var clisJSON string
		if err := rows.Scan(
			&r.InstallID, &r.FirstSeenDay, &r.LastSeenDay, &r.LastSeenAt, &r.PingCount,
			&r.Version, &r.OS, &r.Arch, &r.Mode, &r.Locale, &clisJSON,
			&r.TopicsTotal, &r.ProjectsTotal, &r.AgentsTotal, &r.MessagesTotal, &r.TokensTotal,
		); err != nil {
			return nil, 0, nil, nil, err
		}
		r.EnabledCLIs = parseEnabledCLIsJSON(clisJSON)
		if !includeTest && IsTestTelemetryRecord(r.Version, r.EnabledCLIs) {
			excluded++
			excludedIDs[r.InstallID] = struct{}{}
			continue
		}
		firstSeen[r.InstallID] = r.FirstSeenDay
		out = append(out, r)
	}
	return out, excluded, excludedIDs, firstSeen, rows.Err()
}

func (s *TelemetryStore) loadDailyLocked(ctx context.Context, windowCutoff string, includeTest bool, excludedIDs map[string]struct{}) (map[string]telemetryDailySnapshot, []telemetryDailySnapshot, []telemetryDailySnapshot, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT day, install_id, version, enabled_clis_json, received_at, active_topics_24h, agent_turns_24h,
			tokens_24h, input_tokens_24h, output_tokens_24h, cache_read_tokens_24h, cli_tokens_24h_json
		FROM telemetry_daily ORDER BY day DESC, received_at DESC`)
	if err != nil {
		return nil, nil, nil, err
	}
	defer rows.Close()

	latestByID := map[string]telemetryDailySnapshot{}
	var windowRows []telemetryDailySnapshot
	var allRows []telemetryDailySnapshot
	for rows.Next() {
		var snap telemetryDailySnapshot
		var enabledCLIsJSON, cliTokensJSON string
		if err := rows.Scan(
			&snap.day, &snap.installID, &snap.version, &enabledCLIsJSON, &snap.receivedAt, &snap.activeTopics, &snap.agentTurns,
			&snap.tokens24h, &snap.input24h, &snap.output24h, &snap.cacheRead24h, &cliTokensJSON,
		); err != nil {
			return nil, nil, nil, err
		}
		if !includeTest {
			if _, drop := excludedIDs[snap.installID]; drop || IsTestTelemetryRecord(snap.version, parseEnabledCLIsJSON(enabledCLIsJSON)) {
				continue
			}
		}
		_ = json.Unmarshal([]byte(cliTokensJSON), &snap.cliTokens)
		if len(snap.cliTokens) == 0 {
			snap.cliTokens = nil
		}
		if _, exists := latestByID[snap.installID]; !exists {
			latestByID[snap.installID] = snap
		}
		allRows = append(allRows, snap)
		if snap.day >= windowCutoff {
			windowRows = append(windowRows, snap)
		}
	}
	return latestByID, windowRows, allRows, rows.Err()
}

func (s *TelemetryStore) collectTestRowsLocked(ctx context.Context) ([]string, [][2]string, []string, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT '', install_id, version, enabled_clis_json FROM telemetry_installs
		UNION ALL
		SELECT day, install_id, version, enabled_clis_json FROM telemetry_daily`)
	if err != nil {
		return nil, nil, nil, err
	}
	defer rows.Close()

	idSet, verSet := map[string]struct{}{}, map[string]struct{}{}
	var orphanDaily [][2]string
	for rows.Next() {
		var day, id, ver, clisJSON string
		if err := rows.Scan(&day, &id, &ver, &clisJSON); err != nil {
			return nil, nil, nil, err
		}
		if !IsTestTelemetryRecord(ver, parseEnabledCLIsJSON(clisJSON)) {
			continue
		}
		verSet[ver] = struct{}{}
		if day == "" {
			idSet[id] = struct{}{}
		} else if _, covered := idSet[id]; !covered {
			orphanDaily = append(orphanDaily, [2]string{day, id})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, nil, nil, err
	}

	return sortedStringKeys(idSet), orphanDaily, sortedStringKeys(verSet), nil
}

func sortedStringKeys(m map[string]struct{}) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func buildTelemetryDailyRollups(windowRows []telemetryDailySnapshot, firstSeenByID map[string]string) []TelemetryDailyRollup {
	byDay := map[string]*TelemetryDailyRollup{}
	for _, snap := range windowRows {
		r, ok := byDay[snap.day]
		if !ok {
			r = &TelemetryDailyRollup{Day: snap.day}
			byDay[snap.day] = r
		}
		r.ActiveInstalls++
		if firstSeenByID[snap.installID] == snap.day {
			r.NewInstalls++
		}
		if snap.agentTurns > 0 || snap.tokens24h > 0 {
			r.ActivatedInstalls++
		}
		r.ActiveTopics24h += snap.activeTopics
		r.AgentTurns24h += snap.agentTurns
		r.Tokens24h += snap.tokens24h
		r.InputTokens24h += snap.input24h
		r.OutputTokens24h += snap.output24h
		r.CacheReadTokens24h += snap.cacheRead24h
	}
	out := make([]TelemetryDailyRollup, 0, len(byDay))
	for _, r := range byDay {
		out = append(out, *r)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Day > out[j].Day })
	return out
}

func sortTelemetryBuckets(m map[string]int) []TelemetryBucket {
	out := make([]TelemetryBucket, 0, len(m))
	for k, v := range m {
		if k != "" && v > 0 {
			out = append(out, TelemetryBucket{Key: k, Count: v})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Count != out[j].Count {
			return out[i].Count > out[j].Count
		}
		return out[i].Key < out[j].Key
	})
	return out
}

func sortTelemetryTokenBuckets(m map[string]int64) []TelemetryTokenBucket {
	out := make([]TelemetryTokenBucket, 0, len(m))
	for k, v := range m {
		if k != "" && v > 0 {
			out = append(out, TelemetryTokenBucket{CLI: k, Tokens: v})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Tokens != out[j].Tokens {
			return out[i].Tokens > out[j].Tokens
		}
		return out[i].CLI < out[j].CLI
	})
	return out
}

func hasTelemetryFilter(opts TelemetryQueryOptions) bool {
	return strings.TrimSpace(opts.Version) != "" ||
		strings.TrimSpace(opts.Platform) != "" ||
		strings.TrimSpace(opts.Mode) != "" ||
		strings.TrimSpace(opts.CLI) != ""
}

func matchesTelemetryFilter(row TelemetryInstallRow, opts TelemetryQueryOptions) bool {
	if v := strings.TrimSpace(opts.Version); v != "" && row.Version != v {
		return false
	}
	if p := strings.TrimSpace(opts.Platform); p != "" && row.OS+"/"+row.Arch != p {
		return false
	}
	if m := strings.TrimSpace(opts.Mode); m != "" && row.Mode != m {
		return false
	}
	if c := strings.ToLower(strings.TrimSpace(opts.CLI)); c != "" {
		found := false
		for _, cli := range row.EnabledCLIs {
			if cli == c {
				found = true
				break
			}
		}
		if !found && row.CLITokens24h[c] <= 0 {
			return false
		}
	}
	return true
}

func filterDailyByIDs(rows []telemetryDailySnapshot, allowed map[string]struct{}) []telemetryDailySnapshot {
	out := make([]telemetryDailySnapshot, 0, len(rows))
	for _, r := range rows {
		if _, ok := allowed[r.installID]; ok {
			out = append(out, r)
		}
	}
	return out
}

func buildTelemetryCohorts(allRows []telemetryDailySnapshot, firstSeenByID map[string]string, now time.Time, maxRows int) ([]int, []TelemetryCohortRow, int, int) {
	if len(allRows) == 0 {
		return nil, nil, 0, 0
	}
	cohortBase := map[string]map[string]struct{}{}
	dayActive := map[string]map[string]struct{}{}
	firstSeenAt := map[string]time.Time{}
	latestDay := ""
	minDay := ""
	for _, snap := range allRows {
		if snap.day > latestDay {
			latestDay = snap.day
		}
		if minDay == "" || snap.day < minDay {
			minDay = snap.day
		}
		if ts, err := time.Parse(time.RFC3339, snap.receivedAt); err == nil {
			if prev, ok := firstSeenAt[snap.installID]; !ok || ts.Before(prev) {
				firstSeenAt[snap.installID] = ts
			}
		}
		fday := firstSeenByID[snap.installID]
		if fday == "" {
			fday = snap.day
		}
		if _, ok := cohortBase[fday]; !ok {
			cohortBase[fday] = map[string]struct{}{}
		}
		cohortBase[fday][snap.installID] = struct{}{}
		if _, ok := dayActive[snap.day]; !ok {
			dayActive[snap.day] = map[string]struct{}{}
		}
		dayActive[snap.day][snap.installID] = struct{}{}
	}
	latestTime, err1 := time.Parse("2006-01-02", latestDay)
	minTime, err2 := time.Parse("2006-01-02", minDay)
	if err1 != nil || err2 != nil {
		return nil, nil, 0, 0
	}
	spanDays := int(latestTime.Sub(minTime)/(24*time.Hour)) + 1
	offsets := []int{0, 1, 2, 3, 5, 7}
	if spanDays <= 4 {
		offsets = []int{0, 1, 2}
	}

	fdays := make([]string, 0, len(cohortBase))
	for d := range cohortBase {
		fdays = append(fdays, d)
	}
	sort.Strings(fdays)

	rows := make([]TelemetryCohortRow, 0, len(fdays))
	d1Num, d1Den := 0, 0
	for _, fday := range fdays {
		ft, err := time.Parse("2006-01-02", fday)
		if err != nil {
			continue
		}
		base := cohortBase[fday]
		row := TelemetryCohortRow{Day: fday, Size: len(base), Cells: make([]TelemetryCohortCell, 0, len(offsets))}
		for _, off := range offsets {
			target := ft.AddDate(0, 0, off)
			if target.After(latestTime) {
				continue
			}
			targetSet := dayActive[target.Format("2006-01-02")]
			hit, eligible := 0, 0
			for id := range base {
				_, hitOK := targetSet[id]
				if off > 0 && !hitOK && !now.IsZero() {
					if t0, ok := firstSeenAt[id]; ok && t0.Add(time.Duration(off)*24*time.Hour).After(now) {
						continue
					}
				}
				eligible++
				if hitOK {
					hit++
				}
			}
			if eligible == 0 {
				continue
			}
			row.Cells = append(row.Cells, TelemetryCohortCell{Offset: off, Hit: hit, Total: eligible})
			if off == 1 {
				d1Num += hit
				d1Den += eligible
			}
		}
		rows = append(rows, row)
	}
	if maxRows > 0 && len(rows) > maxRows {
		rows = rows[len(rows)-maxRows:]
	}
	return offsets, rows, d1Num, d1Den
}
