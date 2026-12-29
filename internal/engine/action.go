package engine

import (
	"errors"
	"fmt"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func resolveHandoffTargets(rawTargets []string, speakerAgentID string, agents []store.Agent, loc i18n.Locale) ([]string, error) {
	resolved := make([]string, 0, len(rawTargets))
	seen := map[string]bool{}
	var invalid []string
	for _, raw := range rawTargets {
		clean := strings.TrimSpace(raw)
		if clean == "" {
			continue
		}
		ag, ok := lookupAgentByRef(clean, agents)
		if !ok {
			invalid = append(invalid, i18n.Pick(loc, fmt.Sprintf("未知成员 %q", clean), fmt.Sprintf("unknown target %q", clean)))
			continue
		}
		if !ag.IsCallable() {
			invalid = append(invalid, i18n.Pick(loc, fmt.Sprintf("成员 @%s 当前不可用/已停用", ag.ID), fmt.Sprintf("target @%s is unavailable/disabled", ag.ID)))
			continue
		}
		if ag.ID == speakerAgentID {
			invalid = append(invalid, i18n.Pick(loc, fmt.Sprintf("不能交接给自己（@%s）", ag.ID), fmt.Sprintf("cannot hand off to self (@%s)", ag.ID)))
			continue
		}
		if !seen[ag.ID] {
			seen[ag.ID] = true
			resolved = append(resolved, ag.ID)
		}
	}
	if len(invalid) > 0 {
		if i18n.IsEnglish(loc) {
			return nil, fmt.Errorf("invalid handoff target(s): %s", strings.Join(invalid, "; "))
		}
		return nil, fmt.Errorf("存在无效的交接目标：%s", strings.Join(invalid, "；"))
	}
	if len(resolved) == 0 {
		return nil, errors.New(i18n.Pick(loc,
			"未找到可用的交接目标成员（不能交接给自己或离线成员）",
			"no callable handoff targets found (cannot hand off to self or offline members)",
		))
	}
	return resolved, nil
}

// splitExhausted partitions targetIDs (order preserved) into healthy IDs and known quota-exhausted agents.
func splitExhausted(targetIDs []string, agents []store.Agent) ([]string, []store.Agent) {
	byID := make(map[string]store.Agent, len(agents))
	for _, a := range agents {
		byID[a.ID] = a
	}
	healthy := make([]string, 0, len(targetIDs))
	var exhausted []store.Agent
	for _, id := range targetIDs {
		if a, ok := byID[id]; ok && a.QuotaExhausted {
			exhausted = append(exhausted, a)
			continue
		}
		healthy = append(healthy, id)
	}
	return healthy, exhausted
}

func quotaExhaustedReason(a store.Agent, loc i18n.Locale) string {
	if reason := strings.TrimSpace(a.QuotaExhaustedReason); reason != "" {
		return reason
	}
	return i18n.Pick(loc, "额度已耗尽", "Quota exhausted")
}

func exhaustedAgentLabels(exhausted []store.Agent, loc i18n.Locale) []string {
	parts := make([]string, 0, len(exhausted))
	for _, a := range exhausted {
		name := strings.TrimSpace(a.DisplayName)
		if name == "" {
			name = strings.TrimSpace(a.Name)
		}
		if name == "" {
			name = a.ID
		}
		parts = append(parts, fmt.Sprintf("%s（%s）：%s", name, a.ID, quotaExhaustedReason(a, loc)))
	}
	return parts
}

// quotaSkipWakeNote explains in a routing note / system notice that automatic wakes skipped exhausted members.
func quotaSkipWakeNote(exhausted []store.Agent, loc i18n.Locale) string {
	parts := make([]string, 0, len(exhausted))
	for _, a := range exhausted {
		parts = append(parts, i18n.Pick(loc,
			fmt.Sprintf("%s 当前%s，已跳过自动唤醒", a.DisplayName, quotaExhaustedReason(a, loc)),
			fmt.Sprintf("%s is currently out of quota (%s); auto-wake skipped", a.DisplayName, quotaExhaustedReason(a, loc)),
		))
	}
	return strings.Join(parts, " · ")
}

// joinNotes joins non-empty routing-note fragments with the shared " · " separator.
func joinNotes(parts ...string) string {
	kept := parts[:0:0]
	for _, p := range parts {
		if p != "" {
			kept = append(kept, p)
		}
	}
	return strings.Join(kept, " · ")
}

func quotaExhaustedDelegationError(exhausted []store.Agent, loc i18n.Locale) error {
	parts := exhaustedAgentLabels(exhausted, loc)
	if i18n.IsEnglish(loc) {
		return fmt.Errorf("cannot delegate to quota-exhausted member(s): %s; choose another available teammate or handle it yourself", strings.Join(parts, "; "))
	}
	return fmt.Errorf("以下成员当前额度已耗尽，无法交接或私聊：%s；请改派其他可用同伴或自行处理", strings.Join(parts, "；"))
}

func lookupAgentByRef(raw string, agents []store.Agent) (store.Agent, bool) {
	needle := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(raw, "@")))
	if needle == "" {
		return store.Agent{}, false
	}
	var disabledMatch store.Agent
	hasDisabled := false
	for _, a := range agents {
		matched := strings.ToLower(a.ID) == needle || strings.ToLower(a.Name) == needle || strings.ToLower(a.DisplayName) == needle
		if !matched {
			for _, alias := range a.Aliases {
				if strings.ToLower(strings.TrimPrefix(strings.TrimSpace(alias), "@")) == needle {
					matched = true
					break
				}
			}
		}
		if !matched {
			continue
		}
		if a.IsCallable() {
			return a, true
		}
		if !hasDisabled {
			disabledMatch = a
			hasDisabled = true
		}
	}
	return disabledMatch, hasDisabled
}

func resolveSingleAgent(raw string, agents []store.Agent) string {
	if a, ok := lookupAgentByRef(raw, agents); ok && a.IsCallable() {
		return a.ID
	}
	return ""
}
