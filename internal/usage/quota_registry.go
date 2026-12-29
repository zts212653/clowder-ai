package usage

import (
	"context"
	"strings"
	"sync"
	"time"
)

// QuotaMode describes how a built-in CLI harness participates in the Usage quota dashboard.
type QuotaMode string

const (
	// QuotaModeDirect means this provider exposes a direct quota/balance probe card.
	QuotaModeDirect QuotaMode = "direct"
	// QuotaModeDelegated means this harness is a multi-provider BYOK shell whose quota belongs
	// to its configured upstream provider(s) rather than a standalone harness account endpoint.
	QuotaModeDelegated QuotaMode = "delegated"
)

// QuotaSpec is the single registry entry connecting a runtime.BuiltinSpecs() CLI (or a
// standalone upstream plan like "zai") to QuotaService probing and cache invalidation.
// Every CLI in runtime.BuiltinSpecs() MUST appear in BuiltinQuotaSpecs() (enforced by
// TestAllBuiltinHarnessesUsageParity).
type QuotaSpec struct {
	// SpecID matches runtime.BuiltinSpecs().ID; empty for standalone plans not tied to one CLI.
	SpecID string
	// ProviderID is the QuotaCard.Provider key and cache key (only for QuotaModeDirect).
	ProviderID string
	// Aliases are extra names accepted by InvalidateProvider / onlyProvider (e.g. "antigravity" -> "agy").
	Aliases []string
	// Mode declares whether this entry probes directly or delegates quota to upstream providers.
	Mode QuotaMode
	// DelegatedNote explains why a QuotaModeDelegated harness has no standalone quota endpoint.
	DelegatedNote string
	// InvalidateProviders lists cache keys cleared when this harness switches accounts.
	InvalidateProviders []string
	AccountBacked       bool
	// Probe fetches live quota windows for QuotaModeDirect entries.
	Probe func(qs *QuotaService, ctx context.Context, now time.Time) (QuotaCard, bool)
}

var (
	pluginQuotasMu sync.RWMutex
	pluginQuotas   []QuotaSpec

	builtinQuotaSpecs = []QuotaSpec{
		{
			SpecID:              "codex",
			ProviderID:          "codex",
			Mode:                QuotaModeDirect,
			InvalidateProviders: []string{"codex"},
			AccountBacked:       true,
		},
		{
			SpecID:              "antigravity",
			ProviderID:          "agy",
			Aliases:             []string{"antigravity"},
			Mode:                QuotaModeDirect,
			InvalidateProviders: []string{"agy"},
			AccountBacked:       true,
		},
		{
			SpecID:              "claude",
			ProviderID:          "claude",
			Mode:                QuotaModeDirect,
			InvalidateProviders: []string{"claude"},
			AccountBacked:       true,
		},
		{
			ProviderID:          "google-ai-ultra",
			Aliases:             []string{"google_ai_ultra", "googleaiultra"},
			Mode:                QuotaModeDirect,
			InvalidateProviders: []string{"google-ai-ultra"},
			AccountBacked:       true,
		},
		{
			// Standalone Zhipu / Z.ai GLM Coding Plan (discovered from env or Pi auth.json).
			ProviderID:          "zai",
			Mode:                QuotaModeDirect,
			InvalidateProviders: []string{"zai"},
			Probe:               (*QuotaService).probeZai,
		},
		{
			SpecID:              "kimi",
			ProviderID:          "kimi",
			Mode:                QuotaModeDirect,
			InvalidateProviders: []string{"kimi"},
			AccountBacked:       true,
		},
		{
			ProviderID:          "opencode-go",
			Aliases:             []string{"opencode_go", "opencodego"},
			Mode:                QuotaModeDirect,
			InvalidateProviders: []string{"opencode-go"},
			Probe:               (*QuotaService).probeOpenCodeGo,
		},
		{
			SpecID:              "deepseek",
			ProviderID:          "deepseek",
			Aliases:             []string{"dsh"},
			Mode:                QuotaModeDirect,
			InvalidateProviders: []string{"deepseek", "opencode-go"},
			AccountBacked:       true,
		},
		{
			SpecID:              "devin",
			ProviderID:          "devin",
			Mode:                QuotaModeDirect,
			InvalidateProviders: []string{"devin"},
			AccountBacked:       true,
		},
		{
			SpecID:              "grok",
			ProviderID:          "grok",
			Mode:                QuotaModeDirect,
			InvalidateProviders: []string{"grok"},
			AccountBacked:       true,
		},
		{
			SpecID:              "gemini",
			ProviderID:          "gemini",
			Mode:                QuotaModeDirect,
			InvalidateProviders: []string{"gemini"},
			AccountBacked:       true,
		},
		{
			SpecID:              "pi",
			Mode:                QuotaModeDelegated,
			DelegatedNote:       "Pi 的 Google AI Ultra 和智谱 GLM 订阅分别展示额度",
			InvalidateProviders: []string{"zai", "google-ai-ultra", "opencode-go"},
		},
		{
			SpecID:              "opencode",
			Mode:                QuotaModeDelegated,
			DelegatedNote:       "OpenCode 是多供应商 BYOK CLI，无独立官方配额接口；具体模型额度归属其配置的上游供应商（OpenCode Go/Claude/Codex/DeepSeek/Kimi 等）",
			InvalidateProviders: []string{"claude", "codex", "deepseek", "kimi", "zai", "opencode-go"},
		},
		{
			SpecID:        "copilot",
			Mode:          QuotaModeDelegated,
			DelegatedNote: "GitHub Copilot CLI 暂未开放公开实时配额接口，请在 GitHub 账单页或 CLI 内查看剩余高级请求额度",
		},
		{
			SpecID:        "cursor",
			Mode:          QuotaModeDelegated,
			DelegatedNote: "Cursor Agent CLI 暂未开放公开配额接口，请在 Cursor 控制台查看用量与剩余额度",
		},
		{
			SpecID:        "qwen",
			Mode:          QuotaModeDelegated,
			DelegatedNote: "Qwen Code 支持百炼 / Qwen OAuth / OpenAI 兼容多上游，无统一实时配额接口；额度请以对应平台控制台为准",
		},
		{
			SpecID:        "codebuddy",
			Mode:          QuotaModeDelegated,
			DelegatedNote: "CodeBuddy Code 暂未开放公开配额接口，请在 CodeBuddy 控制台或 CLI 内查看额度",
		},
		{
			SpecID:        "trae",
			Mode:          QuotaModeDelegated,
			DelegatedNote: "TRAE CLI 暂未开放公开实时配额接口，请在 TRAE 控制台或 CLI 内查看额度",
		},
		{
			SpecID:              "codearts",
			ProviderID:          "codearts",
			Mode:                QuotaModeDirect,
			InvalidateProviders: []string{"codearts"},
			AccountBacked:       true,
		},
	}
)

// BuiltinQuotaSpecs returns the exhaustive ordered list of quota specs aligned with
// runtime.BuiltinSpecs() plus standalone upstream plans (zai).
func BuiltinQuotaSpecs() []QuotaSpec {
	out := make([]QuotaSpec, len(builtinQuotaSpecs))
	for i, sp := range builtinQuotaSpecs {
		if len(sp.Aliases) > 0 {
			sp.Aliases = append([]string(nil), sp.Aliases...)
		}
		if len(sp.InvalidateProviders) > 0 {
			sp.InvalidateProviders = append([]string(nil), sp.InvalidateProviders...)
		}
		out[i] = sp
	}
	return out
}

// RegisterPluginQuotaSpecs replaces externally registered plugin quota specs.
// Built-in quota specs cannot be shadowed.
func RegisterPluginQuotaSpecs(specs []QuotaSpec) {
	builtins := map[string]bool{}
	for _, b := range BuiltinQuotaSpecs() {
		if b.SpecID != "" {
			builtins[strings.ToLower(strings.TrimSpace(b.SpecID))] = true
		}
	}
	seen := map[string]bool{}
	cleaned := make([]QuotaSpec, 0, len(specs))
	for _, sp := range specs {
		id := strings.ToLower(strings.TrimSpace(sp.SpecID))
		if id == "" || builtins[id] || seen[id] {
			continue
		}
		seen[id] = true
		sp.SpecID = id
		cleaned = append(cleaned, sp)
	}
	pluginQuotasMu.Lock()
	pluginQuotas = cleaned
	pluginQuotasMu.Unlock()
}

// AllQuotaSpecs returns built-in quota specs followed by externally registered plugin specs.
func AllQuotaSpecs() []QuotaSpec {
	builtins := BuiltinQuotaSpecs()
	pluginQuotasMu.RLock()
	extra := make([]QuotaSpec, len(pluginQuotas))
	copy(extra, pluginQuotas)
	pluginQuotasMu.RUnlock()
	if len(extra) == 0 {
		return builtins
	}
	out := make([]QuotaSpec, 0, len(builtins)+len(extra))
	out = append(out, builtins...)
	out = append(out, extra...)
	return out
}

func directQuotaSpecs() []QuotaSpec {
	all := AllQuotaSpecs()
	out := make([]QuotaSpec, 0, len(all))
	for _, sp := range all {
		if sp.Mode == QuotaModeDirect && sp.ProviderID != "" && sp.Probe != nil {
			out = append(out, sp)
		}
	}
	return out
}

func findDirectQuotaSpec(providerOrAlias string) (QuotaSpec, bool) {
	key := strings.ToLower(strings.TrimSpace(providerOrAlias))
	if key == "" {
		return QuotaSpec{}, false
	}
	for _, sp := range AllQuotaSpecs() {
		if sp.Mode != QuotaModeDirect {
			continue
		}
		if matchesQuotaKey(sp, key) {
			return sp, true
		}
	}
	return QuotaSpec{}, false
}

// AdapterQuotaProvider maps a runtime adapter ID (built-in or plugin) to its
// QuotaCard.Provider key using AllQuotaSpecs() as the single source of truth.
func AdapterQuotaProvider(adapter string) string {
	key := strings.ToLower(strings.TrimSpace(adapter))
	if key == "" {
		return ""
	}
	if key == "pi" {
		return "google-ai-ultra"
	}
	for _, sp := range AllQuotaSpecs() {
		if sp.SpecID != "" && strings.EqualFold(sp.SpecID, key) && sp.ProviderID != "" {
			return sp.ProviderID
		}
	}
	return key
}

// CanonicalQuotaProvider normalizes a provider filter or adapter alias
// (e.g. "antigravity" -> "agy", "dsh" -> "deepseek", "pi"/"google_ai_ultra" -> "google-ai-ultra")
// using AllQuotaSpecs().
func CanonicalQuotaProvider(raw string) string {
	key := strings.ToLower(strings.TrimSpace(raw))
	if key == "" || key == "all" {
		return ""
	}
	if key == "pi" {
		return "google-ai-ultra"
	}
	if sp, ok := findDirectQuotaSpec(key); ok && sp.ProviderID != "" {
		return sp.ProviderID
	}
	return key
}

// SupportsDirectQuota reports whether adapter exposes an authoritative direct quota probe
// capable of verifying exhaustion and clearing runtime cooldowns automatically.
func SupportsDirectQuota(adapter string) bool {
	key := strings.ToLower(strings.TrimSpace(adapter))
	if key == "" {
		return false
	}
	for _, sp := range AllQuotaSpecs() {
		if sp.Mode != QuotaModeDirect {
			continue
		}
		if matchesQuotaKey(sp, key) {
			return true
		}
	}
	return false
}

func matchesQuotaKey(sp QuotaSpec, key string) bool {
	if strings.EqualFold(sp.ProviderID, key) || (sp.SpecID != "" && strings.EqualFold(sp.SpecID, key)) {
		return true
	}
	for _, a := range sp.Aliases {
		if strings.EqualFold(a, key) {
			return true
		}
	}
	return false
}

// ResolveInvalidateTargets maps a runtime adapter ID or quota provider ID (e.g. "antigravity",
// "pi", "codex") to all QuotaService cache keys that must be invalidated on account switch.
func ResolveInvalidateTargets(id string) []string {
	key := strings.ToLower(strings.TrimSpace(id))
	if key == "" {
		return nil
	}
	seen := map[string]bool{}
	var out []string
	add := func(p string) {
		p = strings.ToLower(strings.TrimSpace(p))
		if p != "" && !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	matched := false
	for _, sp := range AllQuotaSpecs() {
		if matchesQuotaKey(sp, key) {
			matched = true
			if sp.ProviderID != "" {
				add(sp.ProviderID)
			}
			for _, inv := range sp.InvalidateProviders {
				add(inv)
			}
		}
	}
	if !matched {
		add(key)
	}
	return out
}
