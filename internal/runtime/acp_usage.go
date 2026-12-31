package runtime

import (
	"encoding/json"
	"strings"
)

type acpPromptUsage struct {
	InputTokens         int     `json:"inputTokens"`
	OutputTokens        int     `json:"outputTokens"`
	CachedReadTokens    int     `json:"cachedReadTokens"`
	CacheReadTokens     int     `json:"cacheReadTokens"`
	CachedInputTokens   int     `json:"cachedInputTokens"`
	CachedWriteTokens   int     `json:"cachedWriteTokens"`
	CacheWriteTokens    int     `json:"cacheWriteTokens"`
	CacheCreationTokens int     `json:"cacheCreationTokens"`
	ReasoningTokens     int     `json:"reasoningTokens"`
	ThoughtTokens       int     `json:"thoughtTokens"`
	CostUSD             float64 `json:"costUsd"`
	Cost                float64 `json:"cost"`
	CostUSDTicks        int64   `json:"costUsdTicks"`
	APIDurationMS       int64   `json:"apiDurationMs"`
	DurationMS          int64   `json:"durationMs"`
}

type acpUsageUpdate struct {
	Model string         `json:"model"`
	Meta  map[string]any `json:"_meta"`
	acpPromptUsage
}

func emitACPPromptResultUsage(result json.RawMessage, fallbackModel string, emit func(Event)) {
	u, model := extractACPPromptUsage(result, fallbackModel)
	if u == nil {
		return
	}
	cacheRead := firstPositiveInt(u.CacheReadTokens, u.CachedReadTokens, u.CachedInputTokens)
	cacheWrite := firstPositiveInt(u.CacheWriteTokens, u.CachedWriteTokens, u.CacheCreationTokens)
	reasoning := firstPositiveInt(u.ReasoningTokens, u.ThoughtTokens)
	cost := u.CostUSD
	if cost == 0 {
		cost = u.Cost
	}
	if cost == 0 && u.CostUSDTicks > 0 {
		cost = float64(u.CostUSDTicks) / 1e10
	}
	if u.InputTokens == 0 && u.OutputTokens == 0 && cacheRead == 0 && cacheWrite == 0 && reasoning == 0 && cost == 0 {
		return
	}
	emit(Event{
		Kind:             EventUsage,
		Model:            model,
		InputTokens:      u.InputTokens,
		OutputTokens:     u.OutputTokens,
		CacheReadTokens:  cacheRead,
		CacheWriteTokens: cacheWrite,
		ReasoningTokens:  reasoning,
		CostUSD:          cost,
		DurationMS:       u.DurationMS,
		APIDurationMS:    u.APIDurationMS,
	})
}

func extractACPPromptUsage(result json.RawMessage, fallbackModel string) (*acpPromptUsage, string) {
	var resp struct {
		Model string          `json:"model"`
		Usage *acpPromptUsage `json:"usage"`
		Meta  *struct {
			ModelID string          `json:"modelId"`
			Model   string          `json:"model"`
			Usage   *acpPromptUsage `json:"usage"`
			Quota   *struct {
				ModelUsage []struct {
					Model string `json:"model"`
				} `json:"model_usage"`
			} `json:"quota"`
			acpPromptUsage
		} `json:"_meta"`
	}
	if err := json.Unmarshal(result, &resp); err != nil {
		return nil, ""
	}
	u := resp.Usage
	if u == nil && resp.Meta != nil {
		if resp.Meta.Usage != nil {
			u = resp.Meta.Usage
		} else {
			flat := resp.Meta.acpPromptUsage
			if flat.InputTokens > 0 || flat.OutputTokens > 0 ||
				firstPositiveInt(flat.CacheReadTokens, flat.CachedReadTokens, flat.CachedInputTokens) > 0 ||
				firstPositiveInt(flat.CacheWriteTokens, flat.CachedWriteTokens, flat.CacheCreationTokens) > 0 ||
				firstPositiveInt(flat.ReasoningTokens, flat.ThoughtTokens) > 0 ||
				flat.CostUSD > 0 || flat.Cost > 0 || flat.CostUSDTicks > 0 {
				u = &flat
			}
		}
	}
	if u == nil {
		return nil, ""
	}
	model := strings.TrimSpace(resp.Model)
	if model == "" && resp.Meta != nil {
		model = strings.TrimSpace(resp.Meta.ModelID)
		if model == "" {
			model = strings.TrimSpace(resp.Meta.Model)
		}
		if model == "" && resp.Meta.Quota != nil {
			for i := len(resp.Meta.Quota.ModelUsage) - 1; i >= 0; i-- {
				if m := strings.TrimSpace(resp.Meta.Quota.ModelUsage[i].Model); m != "" {
					model = m
					break
				}
			}
		}
	}
	if model == "" {
		model = fallbackModel
	}
	return u, model
}

func firstPositiveInt(vals ...int) int {
	for _, v := range vals {
		if v > 0 {
			return v
		}
	}
	return 0
}

func (p *acpEventParser) handleUsageUpdate(u *acpUsageUpdate, emit func(Event)) {
	// Skip subagent-scoped duplicate usage frames when parent context is reported separately.
	if u.Meta != nil {
		if _, isSub := u.Meta["cognition.ai/subagent_context"]; isSub {
			return
		}
	}
	inTok := u.InputTokens
	outTok := u.OutputTokens
	cacheRead := firstPositiveInt(u.CacheReadTokens, u.CachedReadTokens, u.CachedInputTokens)
	cacheWrite := firstPositiveInt(u.CacheWriteTokens, u.CachedWriteTokens)
	reasoning := firstPositiveInt(u.ReasoningTokens, u.ThoughtTokens)
	durMS := u.DurationMS
	apiDurMS := u.APIDurationMS

	// Antigravity ACP nests per-turn token counters under `_meta.antigravity.turnUsage`,
	// while top-level `used`/`size` report context window occupancy (not consumed inputTokens).
	if turnMeta := acpNestedMetaMap(u.Meta, "antigravity", "turnUsage"); turnMeta != nil {
		inTok = firstPositiveInt(inTok, acpMetaInt(turnMeta, "inputTokens"))
		outTok = firstPositiveInt(outTok, acpMetaInt(turnMeta, "outputTokens"))
		cacheRead = firstPositiveInt(cacheRead, acpMetaInt(turnMeta, "cacheReadTokens", "cachedReadTokens", "cachedInputTokens"))
		cacheWrite = firstPositiveInt(cacheWrite, acpMetaInt(turnMeta, "cacheWriteTokens", "cachedWriteTokens"))
		reasoning = firstPositiveInt(reasoning, acpMetaInt(turnMeta, "reasoningTokens", "thoughtTokens"))
		durMS = firstPositiveInt64(durMS, acpMetaInt64(turnMeta, "durationMs"))
		apiDurMS = firstPositiveInt64(apiDurMS, acpMetaInt64(turnMeta, "apiDurationMs"))
	}
	if u.Meta != nil {
		inTok = firstPositiveInt(inTok, acpMetaInt(u.Meta, "cognition.ai/inputTokens", "inputTokens"))
		outTok = firstPositiveInt(outTok, acpMetaInt(u.Meta, "cognition.ai/outputTokens", "outputTokens"))
		cacheRead = firstPositiveInt(cacheRead, acpMetaInt(u.Meta, "cognition.ai/cacheReadTokens", "cognition.ai/cachedReadTokens", "cacheReadTokens", "cachedReadTokens", "cachedInputTokens"))
		cacheWrite = firstPositiveInt(cacheWrite, acpMetaInt(u.Meta, "cognition.ai/cacheWriteTokens", "cognition.ai/cachedWriteTokens", "cacheWriteTokens", "cachedWriteTokens"))
		reasoning = firstPositiveInt(reasoning, acpMetaInt(u.Meta, "cognition.ai/reasoningTokens", "reasoningTokens", "thoughtTokens"))
		durMS = firstPositiveInt64(durMS, acpMetaInt64(u.Meta, "cognition.ai/durationMs", "durationMs"))
		apiDurMS = firstPositiveInt64(apiDurMS, acpMetaInt64(u.Meta, "cognition.ai/apiDurationMs", "apiDurationMs"))
	}
	cost := u.CostUSD
	if cost == 0 {
		cost = u.Cost
	}
	if inTok == 0 && outTok == 0 && cacheRead == 0 && cacheWrite == 0 && reasoning == 0 && cost == 0 {
		return
	}
	model := strings.TrimSpace(u.Model)
	if model == "" {
		model = p.defaultModel
	}
	emit(Event{
		Kind:             EventUsage,
		Model:            model,
		InputTokens:      inTok,
		OutputTokens:     outTok,
		CacheReadTokens:  cacheRead,
		CacheWriteTokens: cacheWrite,
		ReasoningTokens:  reasoning,
		CostUSD:          cost,
		DurationMS:       durMS,
		APIDurationMS:    apiDurMS,
	})
}

func acpNestedMetaMap(meta map[string]any, path ...string) map[string]any {
	cur := meta
	for _, key := range path {
		if cur == nil {
			return nil
		}
		next, ok := cur[key].(map[string]any)
		if !ok {
			return nil
		}
		cur = next
	}
	return cur
}

func acpMetaInt(meta map[string]any, keys ...string) int {
	for _, k := range keys {
		if v, ok := meta[k]; ok {
			if f, ok := v.(float64); ok && f > 0 {
				return int(f)
			}
		}
	}
	return 0
}

func acpMetaInt64(meta map[string]any, keys ...string) int64 {
	for _, k := range keys {
		if v, ok := meta[k]; ok {
			if f, ok := v.(float64); ok && f > 0 {
				return int64(f)
			}
		}
	}
	return 0
}

func firstPositiveInt64(vals ...int64) int64 {
	for _, v := range vals {
		if v > 0 {
			return v
		}
	}
	return 0
}
