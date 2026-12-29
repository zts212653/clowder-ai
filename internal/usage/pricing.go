package usage

import (
	"bytes"
	"compress/gzip"
	"context"
	_ "embed"
	"encoding/json"
	"maps"
	"math"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

//go:embed bundled/api.json.gz
var bundledCatalogGz []byte

const (
	settingsKeyUsagePrefs = "usage_settings_v1"
	DefaultUSDToCNY       = 7.25
)

// ModelPrice holds USD prices per 1M tokens.
type ModelPrice struct {
	Input      float64 `json:"input"`
	Output     float64 `json:"output"`
	CacheRead  float64 `json:"cacheRead,omitempty"`
	CacheWrite float64 `json:"cacheWrite,omitempty"`
	Reasoning  float64 `json:"reasoning,omitempty"`
	Display    string  `json:"display,omitempty"`
	Source     string  `json:"source,omitempty"` // "custom" | "catalog" | "reported" | "unpriced"
}

// Settings holds user preferences for currency display and custom model pricing.
type Settings struct {
	Currency     string                `json:"currency"` // "USD" | "CNY"
	USDToCNY     float64               `json:"usdToCny"`
	CustomPrices map[string]ModelPrice `json:"customPrices"`
}

func DefaultSettings() Settings {
	return Settings{
		Currency:     "USD",
		USDToCNY:     DefaultUSDToCNY,
		CustomPrices: map[string]ModelPrice{},
	}
}

func LoadSettings(ctx context.Context, st *store.Store) Settings {
	cfg := DefaultSettings()
	if st == nil {
		return cfg
	}
	raw, err := st.GetSetting(ctx, settingsKeyUsagePrefs)
	if err != nil || strings.TrimSpace(raw) == "" {
		return cfg
	}
	var loaded Settings
	if err := json.Unmarshal([]byte(raw), &loaded); err != nil {
		return cfg
	}
	if loaded.Currency == "CNY" || loaded.Currency == "USD" {
		cfg.Currency = loaded.Currency
	}
	if loaded.USDToCNY > 0 && !math.IsNaN(loaded.USDToCNY) && !math.IsInf(loaded.USDToCNY, 0) {
		cfg.USDToCNY = loaded.USDToCNY
	}
	if loaded.CustomPrices != nil {
		for k, v := range loaded.CustomPrices {
			nk := normalizeModelKey(k)
			if nk == "" {
				continue
			}
			v.Source = "custom"
			cfg.CustomPrices[nk] = v
		}
	}
	return cfg
}

func SaveSettings(ctx context.Context, st *store.Store, in Settings) (Settings, error) {
	clean := DefaultSettings()
	if strings.EqualFold(strings.TrimSpace(in.Currency), "CNY") {
		clean.Currency = "CNY"
	} else {
		clean.Currency = "USD"
	}
	if in.USDToCNY > 0 && !math.IsNaN(in.USDToCNY) && !math.IsInf(in.USDToCNY, 0) {
		clean.USDToCNY = math.Round(in.USDToCNY*10000) / 10000
	}
	for k, v := range in.CustomPrices {
		nk := normalizeModelKey(k)
		if nk == "" {
			continue
		}
		// All-zero deletes the override cleanly.
		if v.Input <= 0 && v.Output <= 0 && v.CacheRead <= 0 && v.CacheWrite <= 0 {
			continue
		}
		clean.CustomPrices[nk] = ModelPrice{
			Input:      nonNeg(v.Input),
			Output:     nonNeg(v.Output),
			CacheRead:  nonNeg(v.CacheRead),
			CacheWrite: nonNeg(v.CacheWrite),
			Reasoning:  nonNeg(v.Reasoning),
			Display:    strings.TrimSpace(v.Display),
			Source:     "custom",
		}
	}
	b, err := json.Marshal(clean)
	if err != nil {
		return clean, err
	}
	if err := st.SetSetting(ctx, settingsKeyUsagePrefs, string(b)); err != nil {
		return clean, err
	}
	return clean, nil
}

func nonNeg(v float64) float64 {
	if v < 0 || math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return v
}

type catalogIndex struct {
	exact map[string]ModelPrice
	keys  []string // sorted descending by length for prefix/substring fallback
}

var (
	catalogOnce sync.Once
	catalogData *catalogIndex
)

// Only the provider's own family outranks aggregators for bare IDs.
var providerFamily = map[string]string{
	"anthropic": "claude", "openai": "gpt|o1|o3|o4|codex", "google": "gemini|gemma",
	"deepseek": "deepseek", "xai": "grok", "mistral": "mistral|codestral|devstral|ministral|pixtral|magistral|voxtral",
	"zhipuai": "glm", "zai": "glm", "moonshotai": "kimi|moonshot", "moonshotai-cn": "kimi|moonshot",
	"minimax": "minimax", "minimax-cn": "minimax", "alibaba": "qwen|qwq", "alibaba-cn": "qwen|qwq", "volcengine": "doubao",
}

func providerPriority(provider, model string) int {
	for family := range strings.SplitSeq(providerFamily[provider], "|") {
		if family != "" && strings.HasPrefix(model, family) {
			return 100
		}
	}
	switch provider {
	case "openrouter":
		return 40
	case "opencode":
		return 30
	case "opencode-go":
		return 20
	}
	return 10
}

type rawCatalogCost struct {
	Input      float64 `json:"input"`
	Output     float64 `json:"output"`
	CacheRead  float64 `json:"cache_read"`
	CacheWrite float64 `json:"cache_write"`
	Reasoning  float64 `json:"reasoning"`
}

type rawCatalogModel struct {
	Name string          `json:"name"`
	Cost *rawCatalogCost `json:"cost"`
}

type rawCatalogProvider struct {
	Models map[string]rawCatalogModel `json:"models"`
}

var (
	digitRE        = regexp.MustCompile("[0-9]")
	geminiSuffixRE = regexp.MustCompile("-(trial|tiered)$")
	dateSuffixRE   = regexp.MustCompile(`-(?:20\d{6}|\d{4}-\d{2}-\d{2}|latest|preview|exp)$`)
	dashVerRE      = regexp.MustCompile(`-(\d+)-(\d+)(?:$|\b)`)
	dotVerRE       = regexp.MustCompile(`-(\d+)\.(\d+)(?:$|\b)`)
	effortSuffixRE = regexp.MustCompile(`(?:-(?:low|medium|extra-high|high|xhigh|max|minimal|fast|persistent)|@[0-9]+[km])+$`)
)

func loadCatalog() *catalogIndex {
	catalogOnce.Do(func() {
		idx := &catalogIndex{exact: map[string]ModelPrice{}}
		if len(bundledCatalogGz) == 0 {
			catalogData = idx
			return
		}
		gr, err := gzip.NewReader(bytes.NewReader(bundledCatalogGz))
		if err != nil {
			catalogData = idx
			return
		}
		defer gr.Close()

		var raw map[string]rawCatalogProvider
		if err := json.NewDecoder(gr).Decode(&raw); err != nil {
			catalogData = idx
			return
		}
		populateCatalogIndex(idx, raw)
		catalogData = idx
	})
	return catalogData
}

func populateCatalogIndex(idx *catalogIndex, raw map[string]rawCatalogProvider) {
	bestPrio := map[string]int{}
	insert := func(key string, prio int, mp ModelPrice) {
		if key == "" {
			return
		}
		if cur, exists := bestPrio[key]; exists && cur >= prio {
			return
		}
		bestPrio[key] = prio
		idx.exact[key] = mp
	}

	for _, provID := range slices.Sorted(maps.Keys(raw)) {
		models := raw[provID].Models
		for _, modelID := range slices.Sorted(maps.Keys(models)) {
			m := models[modelID]
			if m.Cost == nil {
				continue
			}
			if m.Cost.Input <= 0 && m.Cost.Output <= 0 && m.Cost.CacheRead <= 0 && m.Cost.CacheWrite <= 0 {
				continue
			}
			mp := ModelPrice{
				Input:      m.Cost.Input,
				Output:     m.Cost.Output,
				CacheRead:  m.Cost.CacheRead,
				CacheWrite: m.Cost.CacheWrite,
				Reasoning:  m.Cost.Reasoning,
				Display:    m.Name,
				Source:     "catalog",
			}
			fullKey := normalizeModelKey(provID + "/" + modelID)
			bareKey := normalizeModelKey(modelID)
			prio := providerPriority(provID, bareKey)
			insert(fullKey, prio+1000, mp)
			insert(bareKey, prio, mp)
			if stripped := stripDateSuffix(bareKey); stripped != bareKey {
				insert(stripped, prio-1, mp)
			}
			// Also index dotted/dashed Anthropic variants (e.g. claude-sonnet-4-5 <-> claude-sonnet-4.5)
			if alt := swapVersionSep(bareKey); alt != bareKey {
				insert(alt, prio-2, mp)
			}
		}
	}

	idx.keys = make([]string, 0, len(idx.exact))
	for k := range idx.exact {
		if !strings.Contains(k, "/") && len(k) >= 6 && digitRE.MatchString(k) {
			idx.keys = append(idx.keys, k)
		}
	}
	sort.Slice(idx.keys, func(i, j int) bool {
		if len(idx.keys[i]) != len(idx.keys[j]) {
			return len(idx.keys[i]) > len(idx.keys[j])
		}
		return idx.keys[i] < idx.keys[j]
	})
}

func normalizeModelKey(s string) string {
	s = strings.TrimSpace(s)
	if provider, model, ok := modelTupleParts(s); ok {
		s = provider + "/" + model
	}
	s = strings.ToLower(s)
	s = strings.TrimPrefix(s, "models/")
	return s
}

// modelTupleParts parses a valid JSON two-string model tuple such as
// ["deepseek-official","deepseek-v4-flash"] into its provider and model ID.
func modelTupleParts(s string) (provider, model string, ok bool) {
	s = strings.TrimSpace(s)
	if len(s) < 2 || s[0] != '[' {
		return "", "", false
	}
	var pair []string
	if err := json.Unmarshal([]byte(s), &pair); err != nil || len(pair) != 2 {
		return "", "", false
	}
	provider = strings.TrimSpace(pair[0])
	model = strings.TrimSpace(pair[1])
	if provider == "" || model == "" {
		return "", "", false
	}
	return provider, model, true
}

func cleanModelID(raw string) string {
	s := strings.TrimSpace(raw)
	if _, model, ok := modelTupleParts(s); ok {
		return model
	}
	return s
}

func stripDateSuffix(s string) string {
	for {
		next := dateSuffixRE.ReplaceAllString(s, "")
		if next == s {
			return s
		}
		s = next
	}
}

func swapVersionSep(s string) string {
	if dotVerRE.MatchString(s) {
		return dotVerRE.ReplaceAllString(s, "-$1-$2")
	}
	if dashVerRE.MatchString(s) {
		return dashVerRE.ReplaceAllString(s, "-$1.$2")
	}
	return s
}

type priceLookupEntry struct {
	mp ModelPrice
	ok bool
}

// Pricer resolves effective model prices (custom overrides > bundled catalog) and computes USD costs.
type Pricer struct {
	custom map[string]ModelPrice
	cat    *catalogIndex
	mu     sync.RWMutex
	cache  map[string]priceLookupEntry
}

func NewPricer(custom map[string]ModelPrice) *Pricer {
	cm := make(map[string]ModelPrice, len(custom))
	for k, v := range custom {
		nk := normalizeModelKey(k)
		if nk != "" {
			v.Source = "custom"
			cm[nk] = v
		}
	}
	return &Pricer{
		custom: cm,
		cat:    loadCatalog(),
		cache:  make(map[string]priceLookupEntry, 16),
	}
}

func hasDelimitedPrefix(s, prefix string) bool {
	if len(s) <= len(prefix) || !strings.HasPrefix(s, prefix) {
		return false
	}
	rest := s[len(prefix)+1:]
	if len(rest) == 0 || (rest[0] >= '0' && rest[0] <= '9') {
		return false
	}
	switch s[len(prefix)] {
	case '-', ':', '.':
		return true
	default:
		return false
	}
}

func (p *Pricer) Lookup(model string) (ModelPrice, bool) {
	p.mu.RLock()
	if hit, found := p.cache[model]; found {
		p.mu.RUnlock()
		return hit.mp, hit.ok
	}
	p.mu.RUnlock()

	mp, ok := p.lookupUncached(model)
	p.mu.Lock()
	if p.cache == nil {
		p.cache = make(map[string]priceLookupEntry, 16)
	}
	p.cache[model] = priceLookupEntry{mp: mp, ok: ok}
	p.mu.Unlock()
	return mp, ok
}

func (p *Pricer) lookupUncached(model string) (ModelPrice, bool) {
	raw := normalizeModelKey(model)
	if raw == "" {
		return ModelPrice{}, false
	}

	candidates := modelCandidates(raw)
	for _, c := range candidates {
		if mp, ok := p.custom[c]; ok {
			return mp, true
		}
	}
	for _, c := range candidates {
		if mp, ok := p.cat.exact[c]; ok {
			return mp, true
		}
	}
	// Longest prefix match against bare catalog keys (e.g. "claude-opus-4-6-20260101" -> "claude-opus-4-6")
	bare := raw[strings.LastIndex(raw, "/")+1:]
	if strings.Contains(bare, "-build") || geminiSuffixRE.MatchString(effortSuffixRE.ReplaceAllString(bare, "")) {
		return ModelPrice{}, false
	}
	for _, k := range p.cat.keys {
		if hasDelimitedPrefix(bare, k) {
			return p.cat.exact[k], true
		}
	}
	return ModelPrice{}, false
}

var priceAliases = map[string]string{
	"gemini-pro-orchestrator": "gemini-4-carbon", "gemini-pro-orchestrator-carbon": "gemini-4-carbon",
	"gemini-pro-orchestrator-argon": "gemini-4-argon", "gemini-pro-orchestrator-g1-pro": "gemini-4-argon",
	"gemini-pro-orchestrator-neon": "gemini-4-neon", "gemini-flash-worker-agy": "gemini-4-hydrogen",
	"gemini-4-helium": "gemini-helium", "claude-mythos-5": "claude-fable-5",
	"claude-mythos-5.1": "claude-fable-5-1", "claude-mythos-5.2": "claude-fable-5-2",
	"claude-mythos-5-1": "claude-fable-5-1", "claude-mythos-5-2": "claude-fable-5-2",
	"grok-4.5-build": "grok-4.5", "grok-4.7-build": "grok-4.7",
}

func modelCandidates(raw string) []string {
	seen := map[string]bool{}
	var out []string
	add := func(s string) {
		if s != "" && !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	for {
		add(raw)
		base := effortSuffixRE.ReplaceAllString(raw, "")
		if strings.HasPrefix(base[strings.LastIndex(base, "/")+1:], "gemini-") {
			base = effortSuffixRE.ReplaceAllString(geminiSuffixRE.ReplaceAllString(base, ""), "")
		}
		add(base)
		noDate := stripDateSuffix(base)
		add(noDate)
		add(swapVersionSep(base))
		add(swapVersionSep(noDate))
		_, rest, ok := strings.Cut(raw, "/")
		if !ok {
			raw = noDate
			break
		}
		raw = rest
	}
	// Common short aliases used in CLI configs (e.g. "opus", "sonnet", "haiku", "codex")
	switch raw {
	case "opus":
		add("claude-opus-4-6")
		add("claude-opus-4-5")
		add("claude-opus-5")
	case "sonnet":
		add("claude-sonnet-4-6")
		add("claude-sonnet-4-5")
	case "haiku":
		add("claude-haiku-4-5")
		add("claude-3-5-haiku")
	}
	add(priceAliases[raw])
	return out
}

// Cost calculates the effective USD cost for one usage record and returns (usd, priced, source).
func (p *Pricer) Cost(model string, u *store.Usage) (float64, bool, string) {
	if u == nil {
		return 0, false, "unpriced"
	}
	mp, ok := p.Lookup(model)
	// 1. Custom price always overrides everything so users can adjust list prices retroactively.
	if ok && mp.Source == "custom" {
		return calcPrice(mp, u), true, "custom"
	}
	// 2. If catalog knows the model and tokens are present, list price matches transparent estimate;
	//    otherwise prefer CLI-reported total_cost_usd when > 0.
	if ok && (u.InputTokens > 0 || u.OutputTokens > 0 || u.CacheReadTokens > 0 || u.CacheWriteTokens > 0) {
		return calcPrice(mp, u), true, "catalog"
	}
	if u.CostUSD > 0 {
		return u.CostUSD, true, "reported"
	}
	if ok {
		return calcPrice(mp, u), true, "catalog"
	}
	return 0, false, "unpriced"
}

func calcPrice(mp ModelPrice, u *store.Usage) float64 {
	const perM = 1_000_000.0
	cost := float64(u.InputTokens) * mp.Input / perM
	cost += float64(u.OutputTokens) * mp.Output / perM
	if u.CacheReadTokens > 0 {
		cr := mp.CacheRead
		if cr == 0 && mp.Input > 0 {
			cr = mp.Input * 0.1
		}
		cost += float64(u.CacheReadTokens) * cr / perM
	}
	if u.CacheWriteTokens > 0 {
		cw := mp.CacheWrite
		if cw == 0 && mp.Input > 0 {
			cw = mp.Input * 1.25
		}
		cost += float64(u.CacheWriteTokens) * cw / perM
	}
	return cost
}
