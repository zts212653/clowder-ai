package usage

import (
	"context"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

// ModelResolver maps a recorded (adapter, model) pair to its canonical underlying model ID
// so aliased or profile-ID records aggregate and price under the real model name.
type ModelResolver func(adapter, model string) string

type modelResolverContextKey struct{}

// WithModelResolver attaches a canonical model resolver to ctx for usage analytics builders.
func WithModelResolver(ctx context.Context, fn ModelResolver) context.Context {
	if ctx == nil || fn == nil {
		return ctx
	}
	return context.WithValue(ctx, modelResolverContextKey{}, fn)
}

func modelResolverFromContext(ctx context.Context) ModelResolver {
	if ctx == nil {
		return nil
	}
	fn, _ := ctx.Value(modelResolverContextKey{}).(ModelResolver)
	return fn
}

// BillingResolver maps a recorded (adapter, account label) pair to its billing kind:
// api | subscription | unknown.
type BillingResolver func(adapter, account string) string

type billingResolverContextKey struct{}

// WithBillingResolver attaches a billing-kind resolver to ctx for usage analytics builders.
func WithBillingResolver(ctx context.Context, fn BillingResolver) context.Context {
	if ctx == nil || fn == nil {
		return ctx
	}
	return context.WithValue(ctx, billingResolverContextKey{}, fn)
}

func billingResolverFromContext(ctx context.Context) BillingResolver {
	if ctx == nil {
		return nil
	}
	fn, _ := ctx.Value(billingResolverContextKey{}).(BillingResolver)
	return fn
}

func normalizeBillingKind(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "api":
		return "api"
	case "subscription":
		return "subscription"
	default:
		return "unknown"
	}
}

// ParseLocation resolves an IANA timezone string, falling back to time.Local.
func ParseLocation(tz string) *time.Location {
	tz = strings.TrimSpace(tz)
	if tz == "" {
		return time.Local
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return time.Local
	}
	return loc
}

// ResolveRange returns [since, until) in UTC, whether buckets should be hourly, and normalized period string.
func ResolveRange(periodRaw, fromRaw, toRaw string, loc *time.Location, now time.Time) (since, until time.Time, hourly bool, normalized string) {
	if loc == nil {
		loc = time.Local
	}
	localNow := now.In(loc)
	todayStart := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, loc)

	if fromRaw != "" || toRaw != "" {
		f, fErr := time.ParseInLocation("2006-01-02", strings.TrimSpace(fromRaw), loc)
		t, tErr := time.ParseInLocation("2006-01-02", strings.TrimSpace(toRaw), loc)
		if fErr == nil && tErr == nil {
			if t.Before(f) {
				f, t = t, f
			}
			s := f.UTC()
			u := t.AddDate(0, 0, 1).UTC()
			spanDays := int(t.Sub(f).Hours()/24) + 1
			return s, u, spanDays <= 2, f.Format("2006-01-02") + ".." + t.Format("2006-01-02")
		}
	}

	p := strings.TrimSpace(periodRaw)
	if strings.Contains(p, "..") {
		parts := strings.SplitN(p, "..", 2)
		if len(parts) == 2 {
			return ResolveRange("", parts[0], parts[1], loc, now)
		}
	}

	switch Period(p) {
	case PeriodToday:
		return todayStart.UTC(), todayStart.AddDate(0, 0, 1).UTC(), true, string(PeriodToday)
	case Period24h:
		end := localNow.Truncate(time.Hour).Add(time.Hour)
		start := end.Add(-24 * time.Hour)
		return start.UTC(), end.UTC(), true, string(Period24h)
	case Period7d:
		return todayStart.AddDate(0, 0, -6).UTC(), todayStart.AddDate(0, 0, 1).UTC(), false, string(Period7d)
	case Period90d:
		return todayStart.AddDate(0, 0, -89).UTC(), todayStart.AddDate(0, 0, 1).UTC(), false, string(Period90d)
	case PeriodAll:
		return time.Time{}, time.Time{}, false, string(PeriodAll)
	default:
		return todayStart.AddDate(0, 0, -29).UTC(), todayStart.AddDate(0, 0, 1).UTC(), false, string(Period30d)
	}
}

func enrichRows(ctx context.Context, rows []store.UsageCallRow, pricer *Pricer) []enrichedRow {
	resolveModel := modelResolverFromContext(ctx)
	resolveBilling := billingResolverFromContext(ctx)
	out := make([]enrichedRow, 0, len(rows))
	for _, r := range rows {
		var er enrichedRow
		er.raw = r
		er.isErr = r.Status == store.StatusError || r.Status == store.StatusInterrupted
		rawModel := strings.TrimSpace(r.AgentModel)
		er.adapter = strings.TrimSpace(r.AgentAdapter)
		var account string
		if r.Usage != nil {
			if strings.TrimSpace(r.Usage.Model) != "" {
				rawModel = strings.TrimSpace(r.Usage.Model)
			}
			if strings.TrimSpace(r.Usage.Adapter) != "" {
				er.adapter = strings.TrimSpace(r.Usage.Adapter)
			}
			er.in = maxInt(0, r.Usage.InputTokens)
			er.out = maxInt(0, r.Usage.OutputTokens)
			er.cacheRead = maxInt(0, r.Usage.CacheReadTokens)
			er.cacheWrite = maxInt(0, r.Usage.CacheWriteTokens)
			er.reasoning = maxInt(0, r.Usage.ReasoningTokens)
			er.durationMS = maxInt64(0, r.Usage.DurationMS)
			er.apiDurationMS = maxInt64(0, r.Usage.APIDurationMS)
			er.toolDurationMS = maxInt64(0, r.Usage.ToolDurationMS)
			er.ttftMS = maxInt64(0, r.Usage.TTFTMS)
			er.toolCalls = maxInt(0, r.Usage.ToolCalls)
			account = strings.TrimSpace(r.Usage.Account)
		}
		if resolveModel != nil && rawModel != "" {
			if resolved := strings.TrimSpace(resolveModel(er.adapter, rawModel)); resolved != "" {
				rawModel = resolved
			}
		}
		er.model = cleanModelID(rawModel)
		er.priceKey = normalizeModelKey(rawModel)
		er.total = er.in + er.out + er.cacheRead + er.cacheWrite
		er.costUSD, er.priced, er.priceSource = pricer.Cost(er.priceKey, r.Usage)
		er.billingKind = "unknown"
		if resolveBilling != nil && account != "" {
			er.billingKind = normalizeBillingKind(resolveBilling(er.adapter, account))
		}
		er.mixedEstimate = strings.EqualFold(er.adapter, "antigravity") && strings.Contains(strings.ToLower(er.model), "orchestrator")
		er.tps = computeTPS(er.out, er.durationMS, er.apiDurationMS, er.toolDurationMS, er.ttftMS, er.isErr)
		out = append(out, er)
	}
	return out
}

func computeTPS(output int, durationMS, apiDurationMS, toolDurationMS, ttftMS int64, isErr bool) float64 {
	if isErr || output < 20 {
		return 0
	}
	var genMS int64
	switch {
	case apiDurationMS > 0:
		// Adapter-reported pure API/model duration excludes local tool waits and
		// CLI process startup; do not subtract engine-side ttftMS from it.
		genMS = apiDurationMS
	case durationMS > 0:
		baseMS := durationMS
		if toolDurationMS > 0 && toolDurationMS < durationMS {
			baseMS = durationMS - toolDurationMS
		}
		genMS = baseMS
		if ttftMS > 0 && baseMS-ttftMS >= 250 {
			genMS = baseMS - ttftMS
		}
	default:
		return 0
	}
	if genMS < 250 {
		return 0
	}
	tps := float64(output) / (float64(genMS) / 1000.0)
	if tps > 5000 || math.IsNaN(tps) || math.IsInf(tps, 0) {
		return 0
	}
	return math.Round(tps*10) / 10
}

type totalsAcc struct {
	t     Totals
	tps   []float64
	ttfts []int64
}

func (a *totalsAcc) add(r enrichedRow) {
	a.t.InputTokens += r.in
	a.t.OutputTokens += r.out
	a.t.CacheReadTokens += r.cacheRead
	a.t.CacheWriteTokens += r.cacheWrite
	a.t.ReasoningTokens += r.reasoning
	a.t.TotalTokens += r.total
	a.t.Calls++
	if r.isErr {
		a.t.Errors++
	}
	a.t.ToolCalls += r.toolCalls
	a.t.CostUSD += r.costUSD
	a.t.DurationMS += r.durationMS
	if r.tps > 0 {
		a.tps = append(a.tps, r.tps)
	}
	if !r.isErr && r.ttftMS > 0 {
		a.ttfts = append(a.ttfts, r.ttftMS)
	}
}

func (a *totalsAcc) finalize() Totals {
	res := a.t
	promptTotal := res.InputTokens + res.CacheReadTokens + res.CacheWriteTokens
	if promptTotal > 0 {
		res.CacheHitRate = math.Round(float64(res.CacheReadTokens)/float64(promptTotal)*1000) / 1000
	}
	if len(a.tps) > 0 {
		res.SpeedSamples = len(a.tps)
		res.MedianTPS = math.Round(medianFloat(a.tps)*10) / 10
	}
	if len(a.ttfts) > 0 {
		res.MedianTTFTMS = medianInt64(a.ttfts)
	}
	return res
}

func medianFloat(vals []float64) float64 {
	if len(vals) == 0 {
		return 0
	}
	s := append([]float64(nil), vals...)
	sort.Float64s(s)
	m := len(s) / 2
	if len(s)%2 == 1 {
		return s[m]
	}
	return (s[m-1] + s[m]) / 2
}

func medianInt64(vals []int64) int64 {
	if len(vals) == 0 {
		return 0
	}
	s := append([]int64(nil), vals...)
	sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
	m := len(s) / 2
	if len(s)%2 == 1 {
		return s[m]
	}
	return (s[m-1] + s[m]) / 2
}

type summaryAgentAcc struct {
	meta AgentGroup
	acc  totalsAcc
}

type summaryModelAcc struct {
	meta   ModelGroup
	acc    totalsAcc
	outSum int
}

type summaryProjectAcc struct {
	meta ProjectGroup
	acc  totalsAcc
}

type summaryTopicAcc struct {
	meta TopicGroup
	acc  totalsAcc
}

type summaryAccumulator struct {
	grand          totalsAcc
	agentMap       map[string]*summaryAgentAcc
	modelMap       map[string]*summaryModelAcc
	projectMap     map[string]*summaryProjectAcc
	topicMap       map[string]*summaryTopicAcc
	hourBuckets    []HourBucket
	unpricedSet    map[string]bool
	buckets        []Bucket
	bucketIdx      map[string]int
	priceSourceMap map[string]*CostBreakdown
	billingMap     map[string]*CostBreakdown
}

// BuildSummary computes the full Overview & Sessions analytics payload for a period.
func BuildSummary(ctx context.Context, st *store.Store, periodRaw, fromRaw, toRaw string, loc *time.Location, now time.Time) (SummaryResponse, error) {
	if loc == nil {
		loc = time.Local
	}
	settings := LoadSettings(ctx, st)
	pricer := NewPricer(settings.CustomPrices)
	since, until, hourly, normPeriod := ResolveRange(periodRaw, fromRaw, toRaw, loc, now)

	rawRows, err := st.ListUsageRows(ctx, since, until)
	if err != nil {
		return SummaryResponse{}, err
	}
	rows := enrichRows(ctx, rawRows, pricer)

	acc := newSummaryAccumulator(since, until, hourly, rows, loc, now)
	for _, r := range rows {
		acc.addRow(r, pricer, loc, hourly)
	}
	return acc.toResponse(normPeriod, hourly, settings), nil
}

func newSummaryAccumulator(since, until time.Time, hourly bool, rows []enrichedRow, loc *time.Location, now time.Time) *summaryAccumulator {
	hourBuckets := make([]HourBucket, 24)
	for i := 0; i < 24; i++ {
		hourBuckets[i].Hour = i
	}
	buckets, bucketIdx := initBuckets(since, until, hourly, rows, loc, now)
	return &summaryAccumulator{
		agentMap:       map[string]*summaryAgentAcc{},
		modelMap:       map[string]*summaryModelAcc{},
		projectMap:     map[string]*summaryProjectAcc{},
		topicMap:       map[string]*summaryTopicAcc{},
		hourBuckets:    hourBuckets,
		unpricedSet:    map[string]bool{},
		buckets:        buckets,
		bucketIdx:      bucketIdx,
		priceSourceMap: map[string]*CostBreakdown{},
		billingMap:     map[string]*CostBreakdown{},
	}
}

func (s *summaryAccumulator) addRow(r enrichedRow, pricer *Pricer, loc *time.Location, hourly bool) {
	s.grand.add(r)
	addCostBreakdown(s.priceSourceMap, firstNonEmpty(r.priceSource, "unpriced"), r)
	addCostBreakdown(s.billingMap, normalizeBillingKind(r.billingKind), r)
	lt := r.raw.CreatedAt.In(loc)
	if idx, ok := s.bucketIdx[bucketKey(lt, hourly)]; ok {
		addRowToBucket(&s.buckets[idx], r)
	}
	if h := lt.Hour(); h >= 0 && h < 24 {
		s.hourBuckets[h].Calls++
		s.hourBuckets[h].Tokens += r.total
		s.hourBuckets[h].CostUSD += r.costUSD
	}
	s.addAgentRow(r)
	s.addModelRow(r, pricer)
	s.addProjectRow(r)
	s.addTopicRow(r)
}

func (s *summaryAccumulator) addAgentRow(r enrichedRow) {
	aKey := firstNonEmpty(r.raw.AgentID, r.raw.AgentName)
	ag := s.agentMap[aKey]
	if ag == nil {
		ag = &summaryAgentAcc{
			meta: AgentGroup{
				AgentID: aKey,
				Name:    firstNonEmpty(r.raw.AgentName, aKey, "Unknown"),
				Avatar:  r.raw.AgentAvatar,
				Color:   r.raw.AgentColor,
				Adapter: r.adapter,
			},
		}
		s.agentMap[aKey] = ag
	}
	ag.acc.add(r)
	tCopy := r.raw.CreatedAt
	if ag.meta.LastActiveAt == nil || tCopy.After(*ag.meta.LastActiveAt) {
		ag.meta.LastActiveAt = &tCopy
	}
}

var priceRank = map[string]int{"unpriced": 1, "reported": 2, "catalog": 3, "custom": 4}

func (s *summaryAccumulator) addModelRow(r enrichedRow, pricer *Pricer) {
	mKey := r.model
	mg := s.modelMap[mKey]
	if mg == nil {
		mg = &summaryModelAcc{meta: ModelGroup{Model: mKey, Adapter: r.adapter}}
		if mKey == "" {
			mg.meta.DisplayName = "未记录模型"
		}
		s.modelMap[mKey] = mg
	}
	source := r.priceSource
	if mKey != "" && (mg.meta.DisplayName == "" || r.raw.Usage == nil || priceRank[source] > priceRank[mg.meta.PriceSource]) {
		if mp, ok := pricer.Lookup(r.priceKey); ok {
			upgrade := priceRank[mp.Source] > priceRank[mg.meta.PriceSource]
			if mp.Display != "" && (upgrade || mg.meta.DisplayName == "") {
				mg.meta.DisplayName = mp.Display
			}
			if upgrade {
				mg.meta.Price = &mp
				source = mp.Source
			}
		}
	}
	if priceRank[source] > priceRank[mg.meta.PriceSource] {
		mg.meta.PriceSource = source
	}
	mg.acc.add(r)
	if r.mixedEstimate {
		mg.meta.MixedEstimate = true
	}
	mg.outSum += r.out
	if mKey != "" && !r.priced && r.total > 0 {
		s.unpricedSet[mKey] = true
	}
}

func (s *summaryAccumulator) addProjectRow(r enrichedRow) {
	pID := r.raw.ProjectID
	pName := r.raw.ProjectName
	if pID == "" {
		pID = "__none__"
		pName = "未关联项目"
	}
	pg := s.projectMap[pID]
	if pg == nil {
		pg = &summaryProjectAcc{meta: ProjectGroup{ProjectID: pID, Name: pName}}
		s.projectMap[pID] = pg
	}
	pg.acc.add(r)
}

func (s *summaryAccumulator) addTopicRow(r enrichedRow) {
	tID := r.raw.TopicID
	tg := s.topicMap[tID]
	if tg == nil {
		tg = &summaryTopicAcc{
			meta: TopicGroup{
				TopicID:     tID,
				Title:       firstNonEmpty(r.raw.TopicTitle, "未命名话题"),
				ProjectID:   r.raw.ProjectID,
				ProjectName: r.raw.ProjectName,
			},
		}
		s.topicMap[tID] = tg
	}
	tg.acc.add(r)
	tCopy := r.raw.CreatedAt
	if tg.meta.LastActiveAt == nil || tCopy.After(*tg.meta.LastActiveAt) {
		tg.meta.LastActiveAt = &tCopy
	}
}

func (s *summaryAccumulator) toResponse(normPeriod string, hourly bool, settings Settings) SummaryResponse {
	byAgent := make([]AgentGroup, 0, len(s.agentMap))
	for _, g := range s.agentMap {
		g.meta.Totals = g.acc.finalize()
		byAgent = append(byAgent, g.meta)
	}
	sort.Slice(byAgent, func(i, j int) bool {
		if byAgent[i].Totals.TotalTokens != byAgent[j].Totals.TotalTokens {
			return byAgent[i].Totals.TotalTokens > byAgent[j].Totals.TotalTokens
		}
		return byAgent[i].Totals.Calls > byAgent[j].Totals.Calls
	})

	byModel, speeds := finalizeModelGroupsAndSpeeds(s.modelMap)

	byProject := make([]ProjectGroup, 0, len(s.projectMap))
	for _, g := range s.projectMap {
		g.meta.Totals = g.acc.finalize()
		byProject = append(byProject, g.meta)
	}
	sort.Slice(byProject, func(i, j int) bool {
		if byProject[i].Totals.TotalTokens != byProject[j].Totals.TotalTokens {
			return byProject[i].Totals.TotalTokens > byProject[j].Totals.TotalTokens
		}
		return byProject[i].Totals.Calls > byProject[j].Totals.Calls
	})

	byTopic := make([]TopicGroup, 0, len(s.topicMap))
	for _, g := range s.topicMap {
		g.meta.Totals = g.acc.finalize()
		byTopic = append(byTopic, g.meta)
	}
	sort.Slice(byTopic, func(i, j int) bool {
		if byTopic[i].Totals.TotalTokens != byTopic[j].Totals.TotalTokens {
			return byTopic[i].Totals.TotalTokens > byTopic[j].Totals.TotalTokens
		}
		if byTopic[i].LastActiveAt != nil && byTopic[j].LastActiveAt != nil {
			return byTopic[i].LastActiveAt.After(*byTopic[j].LastActiveAt)
		}
		return byTopic[i].Totals.Calls > byTopic[j].Totals.Calls
	})

	unpriced := make([]string, 0, len(s.unpricedSet))
	for m := range s.unpricedSet {
		unpriced = append(unpriced, m)
	}
	sort.Strings(unpriced)

	return SummaryResponse{
		Period:         normPeriod,
		Hourly:         hourly,
		Currency:       settings.Currency,
		USDToCNY:       settings.USDToCNY,
		Totals:         s.grand.finalize(),
		ActiveTopics:   len(s.topicMap),
		Buckets:        s.buckets,
		ByAgent:        byAgent,
		ByModel:        byModel,
		ByProject:      byProject,
		ByTopic:        byTopic,
		ByHour:         s.hourBuckets,
		Speeds:         speeds,
		UnpricedModels: unpriced,
		PriceSources:   sortedCostBreakdowns(s.priceSourceMap),
		Billing:        sortedCostBreakdowns(s.billingMap),
	}
}

func addCostBreakdown(m map[string]*CostBreakdown, key string, r enrichedRow) {
	b := m[key]
	if b == nil {
		b = &CostBreakdown{Key: key}
		m[key] = b
	}
	b.Calls++
	b.Tokens += int64(r.total)
	b.CostUSD += r.costUSD
}

func sortedCostBreakdowns(m map[string]*CostBreakdown) []CostBreakdown {
	out := make([]CostBreakdown, 0, len(m))
	for _, v := range m {
		out = append(out, *v)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out
}

func finalizeModelGroupsAndSpeeds(modelMap map[string]*summaryModelAcc) ([]ModelGroup, []SpeedRow) {
	byModel := make([]ModelGroup, 0, len(modelMap))
	speeds := make([]SpeedRow, 0, len(modelMap))
	for _, g := range modelMap {
		g.meta.Totals = g.acc.finalize()
		byModel = append(byModel, g.meta)
		if g.meta.Totals.SpeedSamples > 0 {
			avgOut := 0
			if g.meta.Totals.Calls > 0 {
				avgOut = g.outSum / g.meta.Totals.Calls
			}
			speeds = append(speeds, SpeedRow{
				Model:        g.meta.Model,
				DisplayName:  g.meta.DisplayName,
				Adapter:      g.meta.Adapter,
				Samples:      g.meta.Totals.SpeedSamples,
				MedianTPS:    g.meta.Totals.MedianTPS,
				MedianTTFTMS: g.meta.Totals.MedianTTFTMS,
				AvgOutput:    avgOut,
			})
		}
	}
	sort.Slice(byModel, func(i, j int) bool {
		if byModel[i].Totals.TotalTokens != byModel[j].Totals.TotalTokens {
			return byModel[i].Totals.TotalTokens > byModel[j].Totals.TotalTokens
		}
		return byModel[i].Totals.Calls > byModel[j].Totals.Calls
	})
	sort.Slice(speeds, func(i, j int) bool { return speeds[i].MedianTPS > speeds[j].MedianTPS })
	return byModel, speeds
}

func addRowToBucket(b *Bucket, r enrichedRow) {
	b.InputTokens += r.in
	b.OutputTokens += r.out
	b.CacheReadTokens += r.cacheRead
	b.CacheWriteTokens += r.cacheWrite
	b.ReasoningTokens += r.reasoning
	b.TotalTokens += r.total
	b.Calls++
	if r.isErr {
		b.Errors++
	}
	b.CostUSD += r.costUSD
}
