package usage

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	_ "time/tzdata"

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// QuotaPoint is a single historical sample of a quota window for sparkline curves.
type QuotaPoint struct {
	At          time.Time `json:"at"`
	UsedPercent float64   `json:"usedPercent"`
}

// QuotaWindow represents one rate-limit or credit window on a subscription card.
type QuotaWindow struct {
	Name        string       `json:"name"`
	Group       string       `json:"group,omitempty"`
	UsedPercent float64      `json:"usedPercent"` // 0..100
	SpanSeconds int64        `json:"spanSeconds,omitempty"`
	ResetsAt    *time.Time   `json:"resetsAt,omitempty"`
	Display     string       `json:"display,omitempty"` // optional text-only value
	History     []QuotaPoint `json:"history,omitempty"`
}

// QuotaCard represents one local subscription provider's current quota status.
type QuotaCard struct {
	Lapsed    bool          `json:"lapsed,omitempty"`
	Provider  string        `json:"provider"` // codex | agy | claude | devin | zai | kimi | deepseek | grok | gemini
	Name      string        `json:"name"`
	AccountID string        `json:"accountId,omitempty"`
	Account   string        `json:"account,omitempty"`
	Alias     string        `json:"alias,omitempty"`
	Active    *bool         `json:"active,omitempty"`
	Plan      string        `json:"plan,omitempty"`
	Balance   string        `json:"balance,omitempty"`
	Until     *time.Time    `json:"until,omitempty"`
	Windows   []QuotaWindow `json:"windows"`
	ReadAt    *time.Time    `json:"readAt,omitempty"`
	Error     string        `json:"error,omitempty"`
	Held      bool          `json:"held,omitempty"`
}

type QuotasResponse struct {
	Cards      []QuotaCard `json:"cards"`
	Days       int         `json:"days"`
	FetchedAt  time.Time   `json:"fetchedAt"`
	Refreshing bool        `json:"refreshing,omitempty"`
}

const (
	DefaultQuotaHistoryDays    = 30
	settingsKeyQuotaCache      = "usage_quotas_cache_v1"
	defaultQuotaTTL            = 5 * time.Minute
	defaultQuotaBgInitDelay    = 3 * time.Second
	defaultQuotaBgInterval     = 5 * time.Minute
	defaultQuotaBgProbeTimeout = 60 * time.Second
)

type persistedQuotaEntry struct {
	Card     QuotaCard `json:"card"`
	CachedAt time.Time `json:"cachedAt"`
}

type persistedQuotaCache struct {
	Entries     map[string]persistedQuotaEntry `json:"entries"`
	LastSweepAt time.Time                      `json:"lastSweepAt,omitempty"`
}

type quotaProbeCall struct {
	done    chan struct{}
	card    QuotaCard
	present bool
}

// QuotaService probes local CLI subscription quotas with persistent SQLite caching,
// stale-while-revalidate reads, periodic background refresh, and history persistence.
type QuotaService struct {
	store      *store.Store
	httpClient *http.Client
	ttl        time.Duration

	mu           sync.Mutex
	cached       map[string]QuotaCard
	cachedAt     map[string]time.Time
	lastSweepAt  time.Time
	inFlight     map[string]*quotaProbeCall
	bgRefreshing bool
	onUpdated    func(QuotasResponse)

	bgMu        sync.Mutex
	bgStarted   bool
	bgCancel    context.CancelFunc
	bgInitDelay time.Duration
	bgInterval  time.Duration
	bgWG        sync.WaitGroup

	lifeCtx    context.Context
	lifeCancel context.CancelFunc
	asyncWG    sync.WaitGroup
	// Overridable hooks for deterministic unit tests.
	source                           AccountQuotaSource
	zaiCNBaseURL, zaiGlobalURL       string
	boundOpenCodeGo                  func(context.Context) (QuotaCard, bool)
	openCodeAuthPathFn, piAgentDirFn func() string
	envLookupFn                      func(string) string
}

func NewQuotaService(st *store.Store) *QuotaService {
	lifeCtx, lifeCancel := context.WithCancel(context.Background())
	qs := &QuotaService{
		store:       st,
		httpClient:  NewQuotaHTTPClient(),
		ttl:         defaultQuotaTTL,
		cached:      map[string]QuotaCard{},
		cachedAt:    map[string]time.Time{},
		inFlight:    map[string]*quotaProbeCall{},
		bgInitDelay: defaultQuotaBgInitDelay,
		bgInterval:  defaultQuotaBgInterval,
		lifeCancel:  lifeCancel,
		lifeCtx:     lifeCtx, zaiCNBaseURL: "https://open.bigmodel.cn", zaiGlobalURL: "https://api.z.ai", openCodeAuthPathFn: defaultOpenCodeAuthPath, piAgentDirFn: defaultPiAgentDir,
		envLookupFn: os.Getenv,
	}
	qs.loadCacheFromStore()
	return qs
}

// SetOnUpdated registers a callback invoked after cached quota cards are refreshed.
func (qs *QuotaService) SetOnUpdated(fn func(QuotasResponse)) {
	qs.mu.Lock()
	qs.onUpdated = fn
	qs.mu.Unlock()
}

// StartBackgroundRefresh launches the periodic background quota warmer and refresher.
// Calling StartBackgroundRefresh more than once is a no-op until StopBackgroundRefresh is called.
func (qs *QuotaService) StartBackgroundRefresh() {
	if qs == nil {
		return
	}
	qs.bgMu.Lock()
	if qs.bgStarted {
		qs.bgMu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(qs.lifeCtx)
	qs.bgStarted = true
	qs.bgCancel = cancel
	initDelay := qs.bgInitDelay
	interval := qs.bgInterval
	if interval <= 0 {
		interval = defaultQuotaBgInterval
	}
	qs.bgMu.Unlock()

	qs.bgWG.Add(1)
	go func() {
		defer qs.bgWG.Done()
		if initDelay > 0 {
			timer := time.NewTimer(initDelay)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
		}
		qs.runBackgroundCycle(ctx, false)

		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				qs.runBackgroundCycle(ctx, false)
			}
		}
	}()
}

// StopBackgroundRefresh halts the periodic background refresh loop (called on drain or shutdown).
func (qs *QuotaService) StopBackgroundRefresh() {
	if qs == nil {
		return
	}
	qs.bgMu.Lock()
	if !qs.bgStarted {
		qs.bgMu.Unlock()
		return
	}
	qs.bgStarted = false
	cancel := qs.bgCancel
	qs.bgCancel = nil
	qs.bgMu.Unlock()

	if cancel != nil {
		cancel()
	}
	qs.bgWG.Wait()
}

// Close stops background polling and cancels any in-flight async revalidation goroutines.
func (qs *QuotaService) Close() {
	if qs == nil {
		return
	}
	qs.StopBackgroundRefresh()
	qs.mu.Lock()
	if qs.lifeCancel != nil {
		qs.lifeCancel()
	}
	qs.mu.Unlock()
	qs.asyncWG.Wait()
}

// TriggerBackgroundRefresh kicks off a non-blocking refresh in the background for either all
// providers (onlyProvider == "") or a specific provider/alias (e.g. after switching accounts).
func (qs *QuotaService) TriggerBackgroundRefresh(onlyProvider string, force bool) {
	if qs == nil {
		return
	}
	onlyProvider = strings.TrimSpace(onlyProvider)
	qs.mu.Lock()
	if qs.lifeCtx.Err() != nil {
		qs.mu.Unlock()
		return
	}
	if qs.bgRefreshing && onlyProvider == "" && !force {
		qs.mu.Unlock()
		return
	}
	if onlyProvider == "" {
		qs.bgRefreshing = true
	}
	qs.asyncWG.Add(1)
	qs.mu.Unlock()
	go func() {
		defer qs.asyncWG.Done()
		defer func() {
			if onlyProvider == "" {
				qs.mu.Lock()
				qs.bgRefreshing = false
				qs.mu.Unlock()
			}
		}()
		ctx, cancel := context.WithTimeout(qs.lifeCtx, defaultQuotaBgProbeTimeout)
		defer cancel()
		qs.refreshSync(ctx, force, onlyProvider, 0, true)
	}()
}

func (qs *QuotaService) runBackgroundCycle(parent context.Context, force bool) {
	now := time.Now().UTC()
	qs.mu.Lock()
	if qs.source == nil && !force && !qs.needsRefreshLocked("", now) {
		qs.mu.Unlock()
		return
	}
	if qs.bgRefreshing {
		qs.mu.Unlock()
		return
	}
	qs.bgRefreshing = true
	qs.mu.Unlock()

	defer func() {
		qs.mu.Lock()
		qs.bgRefreshing = false
		qs.mu.Unlock()
	}()

	ctx, cancel := context.WithTimeout(parent, defaultQuotaBgProbeTimeout)
	defer cancel()
	qs.refreshSync(ctx, force, "", 0, true)
}

func (qs *QuotaService) loadCacheFromStore() {
	if qs.store == nil {
		return
	}
	raw, err := qs.store.GetSetting(context.Background(), settingsKeyQuotaCache)
	if err != nil || strings.TrimSpace(raw) == "" {
		return
	}
	var persisted persistedQuotaCache
	if err := json.Unmarshal([]byte(raw), &persisted); err != nil {
		return
	}
	allowed := map[string]bool{}
	for _, sp := range directQuotaSpecs() {
		allowed[sp.ProviderID] = true
	}
	qs.mu.Lock()
	defer qs.mu.Unlock()
	for prov, entry := range persisted.Entries {
		if !allowed[prov] || entry.Card.Provider == "" {
			continue
		}
		// Never restore pure error-only cards across restarts.
		if entry.Card.Error != "" && len(entry.Card.Windows) == 0 && entry.Card.Balance == "" {
			continue
		}
		qs.cached[prov] = entry.Card
		if !entry.CachedAt.IsZero() {
			qs.cachedAt[prov] = entry.CachedAt.UTC()
		} else if entry.Card.ReadAt != nil {
			qs.cachedAt[prov] = entry.Card.ReadAt.UTC()
		}
	}
	if !persisted.LastSweepAt.IsZero() {
		qs.lastSweepAt = persisted.LastSweepAt.UTC()
	}
}

func (qs *QuotaService) snapshotPersistLocked() persistedQuotaCache {
	entries := make(map[string]persistedQuotaEntry, len(qs.cached))
	for prov, card := range qs.cached {
		// Skip pure error cards with no usable quota data.
		if card.Error != "" && len(card.Windows) == 0 && card.Balance == "" {
			continue
		}
		clean := card
		if clean.Error != "" && (len(clean.Windows) > 0 || clean.Balance != "") {
			// Keep usable quota readings in disk cache without persisting transient error banners.
			clean.Error = ""
		}
		if len(clean.Windows) > 0 {
			ws := make([]QuotaWindow, len(clean.Windows))
			for i, w := range clean.Windows {
				w.History = nil
				ws[i] = w
			}
			clean.Windows = ws
		}
		entries[prov] = persistedQuotaEntry{
			Card:     clean,
			CachedAt: qs.cachedAt[prov],
		}
	}
	return persistedQuotaCache{
		Entries:     entries,
		LastSweepAt: qs.lastSweepAt,
	}
}

func (qs *QuotaService) persistCache(snap persistedQuotaCache) {
	if qs.store == nil {
		return
	}
	raw, err := json.Marshal(snap)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_ = qs.store.SetSetting(ctx, settingsKeyQuotaCache, string(raw))
}

func (qs *QuotaService) emitUpdated(now time.Time) {
	qs.mu.Lock()
	fn := qs.onUpdated
	if fn == nil {
		qs.mu.Unlock()
		return
	}
	resp := qs.buildCachedResponseLocked(now, DefaultQuotaHistoryDays)
	resp.Refreshing = false
	qs.mu.Unlock()
	qs.addAccounts(&resp)
	qs.attachHistoryIfNeeded(qs.lifeCtx, resp.Cards, resp.Days, now)
	fn(resp)
}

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

// InvalidateProvider clears cached quota state for one provider or runtime adapter ID
// (e.g. "antigravity" -> "agy", "pi" -> "zai") after switching accounts.
func (qs *QuotaService) InvalidateProvider(provider string) {
	targets := ResolveInvalidateTargets(provider)
	if len(targets) == 0 {
		return
	}
	qs.mu.Lock()
	changed := false
	for _, prov := range targets {
		if _, ok := qs.cached[prov]; ok {
			changed = true
		}
		delete(qs.cached, prov)
		delete(qs.cachedAt, prov)

	}
	if changed {
		qs.lastSweepAt = time.Time{}
	}
	snap := qs.snapshotPersistLocked()
	qs.mu.Unlock()
	if changed {
		qs.persistCache(snap)
	}
}

// GetQuotas returns all detected local subscription quota cards with history curves attached.
// When forceRefresh is false and cached data is available, GetQuotas returns cached cards
// immediately (stale-while-revalidate) and refreshes expired providers asynchronously.
func (qs *QuotaService) GetQuotas(ctx context.Context, forceRefresh bool, onlyProvider string, historyDays int) QuotasResponse {
	historyDays = clampHistoryDays(historyDays)
	onlyProvider = strings.TrimSpace(onlyProvider)
	now := time.Now().UTC()

	if !forceRefresh && qs.accountSource() != nil {
		resp := qs.Snapshot(ctx, historyDays)
		qs.mu.Lock()
		stale := qs.needsRefreshLocked(onlyProvider, now)
		qs.mu.Unlock()
		if stale {
			resp.Refreshing = true
		}
		qs.refreshOnDemand(onlyProvider, stale)
		return resp
	}
	if !forceRefresh {
		qs.mu.Lock()
		hasCached := len(qs.cached) > 0
		stale := qs.needsRefreshLocked(onlyProvider, now)
		recentlySweptEmpty := !hasCached && onlyProvider == "" && !qs.lastSweepAt.IsZero() && now.Sub(qs.lastSweepAt) < qs.ttl
		if hasCached || recentlySweptEmpty {
			resp := qs.buildCachedResponseLocked(now, historyDays)
			if stale {
				resp.Refreshing = true
			}
			qs.mu.Unlock()
			if stale {
				qs.TriggerBackgroundRefresh(onlyProvider, false)
			}
			qs.attachHistoryIfNeeded(ctx, resp.Cards, historyDays, now)
			return resp
		}
		qs.mu.Unlock()
	}

	return qs.refreshSync(ctx, forceRefresh, onlyProvider, historyDays, false)
}

func clampHistoryDays(historyDays int) int {
	if historyDays < 0 {
		return 0
	}
	if historyDays > 60 {
		return 60
	}
	return historyDays
}

func (qs *QuotaService) needsRefreshLocked(onlyProvider string, now time.Time) bool {
	if onlyProvider != "" {
		sp, ok := findDirectQuotaSpec(onlyProvider)
		if !ok || sp.Probe == nil {
			return false
		}
		at, cached := qs.cachedAt[sp.ProviderID]
		return !cached || at.IsZero() || now.Sub(at) >= qs.ttl
	}
	if qs.lastSweepAt.IsZero() || now.Sub(qs.lastSweepAt) >= qs.ttl {
		return true
	}
	for prov := range qs.cached {
		at := qs.cachedAt[prov]
		if at.IsZero() || now.Sub(at) >= qs.ttl {
			return true
		}
	}
	return false
}

func (qs *QuotaService) buildCachedResponseLocked(now time.Time, historyDays int) QuotasResponse {
	specs := directQuotaSpecs()
	cards := make([]QuotaCard, 0, len(qs.cached))
	for _, sp := range specs {
		card, ok := qs.cached[sp.ProviderID]
		if !ok {
			continue
		}
		cards = append(cards, adjustElapsedWindows(card, now))
	}
	return QuotasResponse{
		Cards:      cards,
		Days:       historyDays,
		FetchedAt:  now,
		Refreshing: qs.bgRefreshing,
	}
}

// AttachCardHistory attaches persisted sparkline history curves from quota_snapshots
// onto cards (used by multi-account enrichment for secondary cards as well).
func (qs *QuotaService) AttachCardHistory(ctx context.Context, cards []QuotaCard, historyDays int, now time.Time) {
	qs.attachHistoryIfNeeded(ctx, cards, clampHistoryDays(historyDays), now)
}

// RecordCardSnapshots persists quota_snapshots rows for one card (used for both
// primary QuotaService probes and secondary vault-account probes).
func (qs *QuotaService) RecordCardSnapshots(ctx context.Context, card QuotaCard, now time.Time) {
	if card.Error != "" || qs == nil || qs.store == nil || len(card.Windows) == 0 {
		return
	}
	for _, w := range card.Windows {
		if w.Display != "" && w.UsedPercent == 0 && w.ResetsAt == nil {
			continue
		}
		winKey := w.Name
		if w.Group != "" {
			winKey = w.Group + " · " + w.Name
		}
		_ = qs.store.InsertQuotaSnapshot(ctx, store.QuotaSnapshot{
			Provider:    card.Provider,
			Account:     card.Account,
			WindowName:  winKey,
			UsedPercent: w.UsedPercent,
			ResetsAt:    w.ResetsAt,
			RecordedAt:  now,
		}, 5*time.Minute)
	}
}

func (qs *QuotaService) attachHistoryIfNeeded(ctx context.Context, cards []QuotaCard, historyDays int, now time.Time) {
	if historyDays > 0 && qs.store != nil && len(cards) > 0 {
		since := now.AddDate(0, 0, -historyDays)
		if snaps, err := qs.store.ListQuotaSnapshots(ctx, since); err == nil && len(snaps) > 0 {
			attachHistory(cards, snaps, now)
		}
	}
}

func (qs *QuotaService) refreshSync(ctx context.Context, forceRefresh bool, onlyProvider string, historyDays int, activeOnly bool) QuotasResponse {
	now := time.Now().UTC()
	onlyKey := strings.ToLower(strings.TrimSpace(onlyProvider))

	specs := directQuotaSpecs()
	var wg sync.WaitGroup
	src := qs.accountSource()
	var accounts []QuotaCard
	if src != nil {
		accounts = src.AccountQuotaCards()
		wg.Add(1)
		go func() {
			defer wg.Done()
			sweep := ctx
			if onlyKey == "" {
				sweep = context.WithValue(ctx, quotaSweepKey{}, true)
			}
			src.RefreshAccountQuotas(sweep, onlyProvider, "", forceRefresh, qs.ttl, activeOnly)
		}()
	}
	results := make([]*QuotaCard, len(specs))
	changedFlags := make([]bool, len(specs))

	for i, sp := range specs {
		i, sp := i, sp
		if accountOwns(accounts, sp.ProviderID) {
			continue
		}
		if onlyKey != "" && !matchesQuotaKey(sp, onlyKey) {
			// Single-provider refresh: serve other providers straight from cache without blocking.
			qs.mu.Lock()
			if card, ok := qs.cached[sp.ProviderID]; ok {
				adj := adjustElapsedWindows(card, now)
				results[i] = &adj
			}
			qs.mu.Unlock()
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			card, present, changed := qs.fetchOne(ctx, sp, forceRefresh, now)
			if present {
				results[i] = &card
			}
			changedFlags[i] = changed
		}()
	}
	wg.Wait()

	anyChanged := false
	for _, ch := range changedFlags {
		if ch {
			anyChanged = true
			break
		}
	}

	cards := make([]QuotaCard, 0, len(specs))
	for _, c := range results {
		if c != nil {
			cards = append(cards, *c)
		}
	}

	shouldPersist := false
	var persistSnap persistedQuotaCache
	if ctx.Err() == nil {
		qs.mu.Lock()
		if onlyKey == "" {
			qs.lastSweepAt = now
			shouldPersist = true
		} else if anyChanged {
			shouldPersist = true
		}
		if shouldPersist {
			persistSnap = qs.snapshotPersistLocked()
		}
		qs.mu.Unlock()
	}
	if shouldPersist {
		qs.persistCache(persistSnap)
	}
	if (anyChanged || onlyKey == "") && ctx.Err() == nil {
		qs.emitUpdated(now)
	}

	if src != nil {
		cards = append(src.AccountQuotaCards(), cards...)
	}
	qs.attachHistoryIfNeeded(ctx, cards, historyDays, now)

	return QuotasResponse{
		Cards:     cards,
		Days:      historyDays,
		FetchedAt: now,
	}
}

func (qs *QuotaService) fetchOne(ctx context.Context, sp QuotaSpec, force bool, now time.Time) (QuotaCard, bool, bool) {
	prov := sp.ProviderID
	if !force {
		if card, ok := qs.cachedFreshQuotaCard(prov, now); ok {
			return adjustElapsedWindows(card, now), true, false
		}
	}
	if sp.Probe == nil {
		return QuotaCard{}, false, false
	}

	call, existing := qs.acquireQuotaProbeSlot(prov)
	if existing != nil {
		return qs.waitInFlightQuotaProbe(ctx, prov, existing, now)
	}

	var (
		card    QuotaCard
		present bool
	)
	defer func() {
		call.card = card
		call.present = present
		qs.mu.Lock()
		delete(qs.inFlight, prov)
		qs.mu.Unlock()
		close(call.done)
	}()

	card, present = sp.Probe(qs, ctx, now)
	if ctx.Err() != nil {
		if prev, had := qs.cachedQuotaCard(prov); had {
			card = prev
			present = true
			return adjustElapsedWindows(prev, now), true, false
		}
		present = false
		return QuotaCard{}, false, false
	}
	if !present {
		return QuotaCard{}, false, qs.evictCachedQuotaCard(prov)
	}

	card = qs.storeQuotaCard(prov, card, now)
	qs.RecordCardSnapshots(ctx, card, now)
	return adjustElapsedWindows(card, now), true, true
}

func (qs *QuotaService) cachedFreshQuotaCard(prov string, now time.Time) (QuotaCard, bool) {
	qs.mu.Lock()
	card, ok := qs.cached[prov]
	at := qs.cachedAt[prov]
	qs.mu.Unlock()
	if ok && !at.IsZero() && now.Sub(at) < qs.ttl {
		return card, true
	}
	return QuotaCard{}, false
}

func (qs *QuotaService) cachedQuotaCard(prov string) (QuotaCard, bool) {
	qs.mu.Lock()
	card, ok := qs.cached[prov]
	qs.mu.Unlock()
	return card, ok
}

func (qs *QuotaService) acquireQuotaProbeSlot(prov string) (owned *quotaProbeCall, existing *quotaProbeCall) {
	qs.mu.Lock()
	defer qs.mu.Unlock()
	if call, ok := qs.inFlight[prov]; ok {
		return nil, call
	}
	call := &quotaProbeCall{done: make(chan struct{})}
	qs.inFlight[prov] = call
	return call, nil
}

func (qs *QuotaService) waitInFlightQuotaProbe(ctx context.Context, prov string, call *quotaProbeCall, now time.Time) (QuotaCard, bool, bool) {
	select {
	case <-call.done:
		if !call.present {
			return QuotaCard{}, false, false
		}
		return adjustElapsedWindows(call.card, now), true, false
	case <-ctx.Done():
		if card, had := qs.cachedQuotaCard(prov); had {
			return adjustElapsedWindows(card, now), true, false
		}
		return QuotaCard{}, false, false
	}
}

func (qs *QuotaService) evictCachedQuotaCard(prov string) bool {
	qs.mu.Lock()
	defer qs.mu.Unlock()
	if _, had := qs.cached[prov]; !had {
		return false
	}
	delete(qs.cached, prov)
	delete(qs.cachedAt, prov)
	return true
}

func (qs *QuotaService) storeQuotaCard(prov string, card QuotaCard, now time.Time) QuotaCard {
	// Keep previous good windows on transient error so UI never blanks out.
	qs.mu.Lock()
	defer qs.mu.Unlock()
	prev, hadPrev := qs.cached[prov]
	if card.Error != "" && hadPrev && len(prev.Windows) > 0 && len(card.Windows) == 0 {
		prev.Error = card.Error
		card = prev
	}
	qs.cached[prov] = card
	qs.cachedAt[prov] = now
	return card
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

func formatWindowSpan(secs int64) string {
	switch {
	case secs <= 0:
		return "Window"
	case secs == 18000:
		return "5 小时"
	case secs == 604800:
		return "7 天"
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
