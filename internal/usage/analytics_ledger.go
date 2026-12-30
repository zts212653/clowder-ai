package usage

import (
	"context"
	"encoding/csv"
	"fmt"
	"io"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

// BuildLedger computes filtered paginated call rows, split trend series, and speed ranks.
func BuildLedger(ctx context.Context, st *store.Store, periodRaw, fromRaw, toRaw string, f Filter, offset, limit int, now time.Time) (LedgerResponse, error) {
	return buildLedger(ctx, st, periodRaw, fromRaw, toRaw, f, offset, limit, 500, now)
}

func buildLedger(ctx context.Context, st *store.Store, periodRaw, fromRaw, toRaw string, f Filter, offset, limit, maxLimit int, now time.Time) (LedgerResponse, error) {
	if f.Loc == nil {
		f.Loc = time.Local
	}
	if maxLimit <= 0 {
		maxLimit = 500
	}
	if limit <= 0 || limit > maxLimit {
		limit = min(50, maxLimit)
	}
	if offset < 0 {
		offset = 0
	}
	splitBy := strings.TrimSpace(f.SplitBy)
	if splitBy != "agent" && splitBy != "project" {
		splitBy = "model"
	}

	settings := LoadSettings(ctx, st)
	pricer := NewPricer(settings.CustomPrices)
	since, until, hourly, normPeriod := ResolveRange(periodRaw, fromRaw, toRaw, f.Loc, now)
	if f.Day != "" {
		if d, err := time.ParseInLocation("2006-01-02", strings.TrimSpace(f.Day), f.Loc); err == nil {
			since = d.UTC()
			until = d.AddDate(0, 0, 1).UTC()
			hourly = true
		}
	}

	rawRows, err := st.ListUsageRows(ctx, since, until)
	if err != nil {
		return LedgerResponse{}, err
	}
	allEnriched := enrichRows(ctx, rawRows, pricer)
	agentOpts, modelOpts, projectOpts := collectLedgerFacets(allEnriched)

	filtered := make([]enrichedRow, 0, len(allEnriched))
	for _, r := range allEnriched {
		if matchesFilter(r, f) {
			filtered = append(filtered, r)
		}
	}

	buckets, grand, series, speeds := aggregateLedgerRows(filtered, since, until, hourly, splitBy, f.Loc, now, pricer)
	totalRows := len(filtered)
	pageRows := make([]LedgerRow, 0, minInt(limit, maxInt(0, totalRows-offset)))
	for i := totalRows - 1 - offset; i >= 0 && len(pageRows) < limit; i-- {
		pageRows = append(pageRows, toLedgerRow(filtered[i]))
	}

	return LedgerResponse{
		Period:    normPeriod,
		Hourly:    hourly,
		Currency:  settings.Currency,
		USDToCNY:  settings.USDToCNY,
		Totals:    grand.finalize(),
		TotalRows: totalRows,
		Offset:    offset,
		Limit:     limit,
		Rows:      pageRows,
		Buckets:   buckets,
		SplitBy:   splitBy,
		Series:    series,
		Speeds:    speeds,
		Agents:    sortOptions(agentOpts),
		Models:    sortOptions(modelOpts),
		Projects:  sortOptions(projectOpts),
	}, nil
}

func collectLedgerFacets(allEnriched []enrichedRow) (agentOpts, modelOpts, projectOpts map[string]*FilterOption) {
	agentOpts = map[string]*FilterOption{}
	modelOpts = map[string]*FilterOption{}
	projectOpts = map[string]*FilterOption{}
	for _, r := range allEnriched {
		aID := firstNonEmpty(r.raw.AgentID, r.raw.AgentName)
		if opt := agentOpts[aID]; opt != nil {
			opt.Count++
		} else {
			agentOpts[aID] = &FilterOption{ID: aID, Label: firstNonEmpty(r.raw.AgentName, aID), Count: 1}
		}
		mID, mLabel := r.model, r.model
		if mID == "" {
			mID, mLabel = "__unknown__", "未记录模型"
		}
		if opt := modelOpts[mID]; opt != nil {
			opt.Count++
		} else {
			modelOpts[mID] = &FilterOption{ID: mID, Label: mLabel, Count: 1}
		}
		pID, pLabel := r.raw.ProjectID, r.raw.ProjectName
		if pID == "" {
			pID, pLabel = "__none__", "未关联项目"
		}
		if opt := projectOpts[pID]; opt != nil {
			opt.Count++
		} else {
			projectOpts[pID] = &FilterOption{ID: pID, Label: pLabel, Count: 1}
		}
	}
	return agentOpts, modelOpts, projectOpts
}

type ledgerSpeedAcc struct {
	model    string
	priceKey string
	adapter  string
	acc      totalsAcc
	outSum   int
}

func aggregateLedgerRows(
	filtered []enrichedRow,
	since, until time.Time,
	hourly bool,
	splitBy string,
	loc *time.Location,
	now time.Time,
	pricer *Pricer,
) ([]Bucket, totalsAcc, []SplitSeries, []SpeedRow) {
	buckets, bucketIdx := initBuckets(since, until, hourly, filtered, loc, now)
	var grand totalsAcc
	seriesMap := map[string]*SplitSeries{}
	speedMap := map[string]*ledgerSpeedAcc{}

	for _, r := range filtered {
		grand.add(r)
		lt := r.raw.CreatedAt.In(loc)
		bPos, hasB := bucketIdx[bucketKey(lt, hourly)]
		if hasB {
			addRowToBucket(&buckets[bPos], r)
		}

		sKey, sLabel, sColor := splitKeyOf(r, splitBy)
		ser := seriesMap[sKey]
		if ser == nil {
			ser = &SplitSeries{
				Key:    sKey,
				Label:  sLabel,
				Color:  sColor,
				Values: make([]int, len(buckets)),
				Costs:  make([]float64, len(buckets)),
				Counts: make([]int, len(buckets)),
			}
			seriesMap[sKey] = ser
		}
		ser.Tokens += r.total
		ser.Calls++
		ser.CostUSD += r.costUSD
		ser.Total += float64(r.total)
		if hasB {
			ser.Values[bPos] += r.total
			ser.Costs[bPos] += r.costUSD
			ser.Counts[bPos]++
		}

		sm := speedMap[r.model]
		if sm == nil {
			sm = &ledgerSpeedAcc{model: r.model, priceKey: r.priceKey, adapter: r.adapter}
			speedMap[r.model] = sm
		}
		sm.acc.add(r)
		sm.outSum += r.out
	}

	series := make([]SplitSeries, 0, len(seriesMap))
	for _, s := range seriesMap {
		series = append(series, *s)
	}
	sort.Slice(series, func(i, j int) bool {
		if series[i].Tokens != series[j].Tokens {
			return series[i].Tokens > series[j].Tokens
		}
		return series[i].Calls > series[j].Calls
	})

	return buckets, grand, series, finalizeLedgerSpeeds(speedMap, pricer)
}

func finalizeLedgerSpeeds(speedMap map[string]*ledgerSpeedAcc, pricer *Pricer) []SpeedRow {
	speeds := make([]SpeedRow, 0, len(speedMap))
	for _, sm := range speedMap {
		t := sm.acc.finalize()
		if t.SpeedSamples == 0 {
			continue
		}
		avgOut := 0
		if t.Calls > 0 {
			avgOut = sm.outSum / t.Calls
		}
		display := ""
		if sm.priceKey != "" {
			if mp, ok := pricer.Lookup(sm.priceKey); ok {
				display = mp.Display
			}
		}
		if display == "" {
			if mp, ok := pricer.Lookup(sm.model); ok {
				display = mp.Display
			}
		}
		speeds = append(speeds, SpeedRow{
			Model:        sm.model,
			DisplayName:  display,
			Adapter:      sm.adapter,
			Samples:      t.SpeedSamples,
			MedianTPS:    t.MedianTPS,
			MedianTTFTMS: t.MedianTTFTMS,
			AvgOutput:    avgOut,
		})
	}
	sort.Slice(speeds, func(i, j int) bool { return speeds[i].MedianTPS > speeds[j].MedianTPS })
	return speeds
}

// BuildHeatmap computes daily usage over the last 53 weeks (371 days) ending today in f.Loc.
func BuildHeatmap(ctx context.Context, st *store.Store, f Filter, now time.Time) (HeatmapResponse, error) {
	if f.Loc == nil {
		f.Loc = time.Local
	}
	settings := LoadSettings(ctx, st)
	pricer := NewPricer(settings.CustomPrices)

	localNow := now.In(f.Loc)
	endDay := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, f.Loc)
	weekday := int(endDay.Weekday())
	startDay := endDay.AddDate(0, 0, -(52*7 + weekday))

	rawRows, err := st.ListUsageRows(ctx, startDay.UTC(), endDay.AddDate(0, 0, 1).UTC())
	if err != nil {
		return HeatmapResponse{}, err
	}
	rows := enrichRows(ctx, rawRows, pricer)

	dayMap := map[string]*HeatmapDay{}
	var days []HeatmapDay
	for d := startDay; !d.After(endDay); d = d.AddDate(0, 0, 1) {
		days = append(days, HeatmapDay{Date: d.Format("2006-01-02")})
	}
	for i := range days {
		dayMap[days[i].Date] = &days[i]
	}

	fNoDay := f
	fNoDay.Day = ""
	for _, r := range rows {
		if !matchesFilter(r, fNoDay) {
			continue
		}
		key := r.raw.CreatedAt.In(f.Loc).Format("2006-01-02")
		if d := dayMap[key]; d != nil {
			d.Tokens += r.total
			d.Calls++
			d.CostUSD += r.costUSD
		}
	}

	var maxTok, maxCalls int
	var maxCost float64
	for _, d := range days {
		if d.Tokens > maxTok {
			maxTok = d.Tokens
		}
		if d.Calls > maxCalls {
			maxCalls = d.Calls
		}
		if d.CostUSD > maxCost {
			maxCost = d.CostUSD
		}
	}

	return HeatmapResponse{
		StartDate: startDay.Format("2006-01-02"),
		EndDate:   endDay.Format("2006-01-02"),
		Days:      days,
		MaxTokens: maxTok,
		MaxCalls:  maxCalls,
		MaxCost:   maxCost,
	}, nil
}

// sanitizeCSVCell neutralizes spreadsheet formula injection (CSV injection) on text cells.
// Any value starting with =, +, -, @, \t, or \r (or leading whitespace followed by =, +, -, @)
// is prefixed with a single quote so spreadsheet applications treat it as literal text.
func sanitizeCSVCell(s string) string {
	if s == "" {
		return s
	}
	switch s[0] {
	case '=', '+', '-', '@', '\t', '\r':
		return "'" + s
	}
	trimmed := strings.TrimLeftFunc(s, unicode.IsSpace)
	if trimmed != "" {
		switch trimmed[0] {
		case '=', '+', '-', '@':
			return "'" + s
		}
	}
	return s
}

// WriteCSV streams all matching ledger rows (unpaginated, up to 100,000, newest first) as UTF-8 CSV.
func WriteCSV(ctx context.Context, st *store.Store, w io.Writer, periodRaw, fromRaw, toRaw string, f Filter, now time.Time) error {
	if f.Loc == nil {
		f.Loc = time.Local
	}
	res, err := buildLedger(ctx, st, periodRaw, fromRaw, toRaw, f, 0, 100000, 100000, now)
	if err != nil {
		return err
	}
	_, _ = w.Write([]byte{0xEF, 0xBB, 0xBF})
	cw := csv.NewWriter(w)
	header := []string{
		"time", "topic", "project", "agent", "adapter", "model", "status",
		"input_tokens", "cache_read_tokens", "cache_write_tokens", "output_tokens", "reasoning_tokens", "total_tokens",
		"cost_usd", "price_source", "duration_ms", "ttft_ms", "tps", "tool_calls", "error", "billing_kind",
	}
	if err := cw.Write(header); err != nil {
		return err
	}
	for _, r := range res.Rows {
		rec := []string{
			r.CreatedAt.In(f.Loc).Format(time.RFC3339),
			sanitizeCSVCell(r.TopicTitle),
			sanitizeCSVCell(r.ProjectName),
			sanitizeCSVCell(r.AgentName),
			sanitizeCSVCell(r.Adapter),
			sanitizeCSVCell(r.Model),
			sanitizeCSVCell(r.Status),
			strconv.Itoa(r.InputTokens),
			strconv.Itoa(r.CacheReadTokens),
			strconv.Itoa(r.CacheWriteTokens),
			strconv.Itoa(r.OutputTokens),
			strconv.Itoa(r.ReasoningTokens),
			strconv.Itoa(r.TotalTokens),
			fmt.Sprintf("%.6f", r.CostUSD),
			sanitizeCSVCell(r.PriceSource),
			strconv.FormatInt(r.DurationMS, 10),
			strconv.FormatInt(r.TTFTMS, 10),
			fmt.Sprintf("%.1f", r.TPS),
			strconv.Itoa(r.ToolCalls),
			sanitizeCSVCell(r.ErrorText),
			sanitizeCSVCell(r.BillingKind),
		}
		if err := cw.Write(rec); err != nil {
			return err
		}
	}
	cw.Flush()
	return cw.Error()
}

func matchesFilter(r enrichedRow, f Filter) bool {
	if f.AgentID != "" && r.raw.AgentID != f.AgentID {
		return false
	}
	if f.Model != "" {
		if f.Model == "__unknown__" {
			if r.model != "" {
				return false
			}
		} else if !strings.EqualFold(r.model, f.Model) {
			return false
		}
	}
	if f.ProjectID != "" {
		if f.ProjectID == "__none__" {
			if r.raw.ProjectID != "" {
				return false
			}
		} else if r.raw.ProjectID != f.ProjectID {
			return false
		}
	}
	if f.TopicID != "" && r.raw.TopicID != f.TopicID {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(f.Status)) {
	case "ok", "complete":
		if r.isErr {
			return false
		}
	case "error", "err":
		if !r.isErr {
			return false
		}
	}
	if f.Day != "" {
		if r.raw.CreatedAt.In(f.Loc).Format("2006-01-02") != strings.TrimSpace(f.Day) {
			return false
		}
	}
	if q := strings.ToLower(strings.TrimSpace(f.Query)); q != "" {
		hay := strings.ToLower(strings.Join([]string{
			r.raw.TopicTitle, r.raw.AgentName, r.model, r.adapter, r.raw.ProjectName, r.raw.ErrorText,
		}, " "))
		if !strings.Contains(hay, q) {
			return false
		}
	}
	return true
}

func toLedgerRow(r enrichedRow) LedgerRow {
	return LedgerRow{
		MessageID:        r.raw.MessageID,
		TopicID:          r.raw.TopicID,
		TopicTitle:       firstNonEmpty(r.raw.TopicTitle, "未命名话题"),
		Channel:          string(r.raw.Channel),
		AgentID:          r.raw.AgentID,
		AgentName:        firstNonEmpty(r.raw.AgentName, r.raw.AgentID),
		AgentAvatar:      r.raw.AgentAvatar,
		AgentColor:       r.raw.AgentColor,
		Adapter:          r.adapter,
		Model:            r.model,
		ProjectID:        r.raw.ProjectID,
		ProjectName:      r.raw.ProjectName,
		Status:           string(r.raw.Status),
		ErrorText:        r.raw.ErrorText,
		InputTokens:      r.in,
		OutputTokens:     r.out,
		CacheReadTokens:  r.cacheRead,
		CacheWriteTokens: r.cacheWrite,
		ReasoningTokens:  r.reasoning,
		TotalTokens:      r.total,
		CostUSD:          r.costUSD,
		PriceSource:      r.priceSource,
		BillingKind:      r.billingKind,
		MixedEstimate:    r.mixedEstimate,
		DurationMS:       r.durationMS,
		APIDurationMS:    r.apiDurationMS,
		ToolDurationMS:   r.toolDurationMS,
		TTFTMS:           r.ttftMS,
		TPS:              r.tps,
		ToolCalls:        r.toolCalls,
		CreatedAt:        r.raw.CreatedAt,
	}
}

func splitKeyOf(r enrichedRow, splitBy string) (key, label, color string) {
	switch splitBy {
	case "agent":
		k := firstNonEmpty(r.raw.AgentID, r.raw.AgentName, "unknown")
		return k, firstNonEmpty(r.raw.AgentName, k), r.raw.AgentColor
	case "project":
		if r.raw.ProjectID == "" {
			return "__none__", "未关联项目", ""
		}
		return r.raw.ProjectID, r.raw.ProjectName, ""
	default:
		if r.model == "" {
			return "__unknown__", "未记录模型", ""
		}
		return r.model, r.model, ""
	}
}

func initBuckets(since, until time.Time, hourly bool, rows []enrichedRow, loc *time.Location, now time.Time) ([]Bucket, map[string]int) {
	localNow := now.In(loc)
	start := since.In(loc)
	end := until.In(loc)

	if since.IsZero() {
		if len(rows) > 0 {
			first := rows[0].raw.CreatedAt.In(loc)
			start = time.Date(first.Year(), first.Month(), first.Day(), 0, 0, 0, 0, loc)
		} else {
			start = time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, loc).AddDate(0, 0, -29)
		}
		end = time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, loc).AddDate(0, 0, 1)
	}

	buckets := make([]Bucket, 0, 32)
	idx := map[string]int{}
	if hourly {
		for t := start; t.Before(end); t = t.Add(time.Hour) {
			k := bucketKey(t, true)
			if _, exists := idx[k]; exists {
				continue
			}
			idx[k] = len(buckets)
			buckets = append(buckets, Bucket{Key: k, Label: t.Format("15:00")})
		}
		return buckets, idx
	}

	startDay := time.Date(start.Year(), start.Month(), start.Day(), 0, 0, 0, 0, loc)
	for d := startDay; d.Before(end); d = d.AddDate(0, 0, 1) {
		k := bucketKey(d, false)
		if _, exists := idx[k]; exists {
			continue
		}
		idx[k] = len(buckets)
		buckets = append(buckets, Bucket{Key: k, Label: d.Format("01/02")})
	}
	return buckets, idx
}

func bucketKey(t time.Time, hourly bool) string {
	if hourly {
		return t.Format("2006-01-02T15")
	}
	return t.Format("2006-01-02")
}

func sortOptions(m map[string]*FilterOption) []FilterOption {
	out := make([]FilterOption, 0, len(m))
	for _, v := range m {
		out = append(out, *v)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Count != out[j].Count {
			return out[i].Count > out[j].Count
		}
		return out[i].Label < out[j].Label
	})
	return out
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}
