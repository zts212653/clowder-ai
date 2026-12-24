package engine

import (
	"fmt"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func resolveUniqueTargets(rawTargets []string, speakerAgentID string, agents []store.Agent) []string {
	resolved := make([]string, 0, len(rawTargets))
	seen := map[string]bool{}
	for _, raw := range rawTargets {
		if id := resolveSingleAgent(raw, agents); id != "" && id != speakerAgentID && !seen[id] {
			seen[id] = true
			resolved = append(resolved, id)
		}
	}
	return resolved
}

func findExhaustedAgents(targetIDs []string, agents []store.Agent) []store.Agent {
	byID := make(map[string]store.Agent, len(agents))
	for _, a := range agents {
		byID[a.ID] = a
	}
	var out []store.Agent
	for _, id := range targetIDs {
		if a, ok := byID[id]; ok && a.QuotaExhausted {
			out = append(out, a)
		}
	}
	return out
}

func quotaExhaustedDelegationError(exhausted []store.Agent, loc i18n.Locale) error {
	parts := make([]string, 0, len(exhausted))
	for _, a := range exhausted {
		name := strings.TrimSpace(a.DisplayName)
		if name == "" {
			name = strings.TrimSpace(a.Name)
		}
		if name == "" {
			name = a.ID
		}
		reason := strings.TrimSpace(a.QuotaExhaustedReason)
		if reason == "" {
			reason = i18n.Pick(loc, "额度已耗尽", "Quota exhausted")
		}
		parts = append(parts, fmt.Sprintf("%s（%s）：%s", name, a.ID, reason))
	}
	if i18n.IsEnglish(loc) {
		return fmt.Errorf("cannot delegate to quota-exhausted member(s): %s; choose another available teammate or handle it yourself", strings.Join(parts, "; "))
	}
	return fmt.Errorf("以下成员当前额度已耗尽，无法交接或私聊：%s；请改派其他可用同伴或自行处理", strings.Join(parts, "；"))
}

func resolveSingleAgent(raw string, agents []store.Agent) string {
	needle := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(raw, "@")))
	if needle == "" {
		return ""
	}
	for _, a := range agents {
		if !a.IsCallable() {
			continue
		}
		if strings.ToLower(a.ID) == needle || strings.ToLower(a.Name) == needle || strings.ToLower(a.DisplayName) == needle {
			return a.ID
		}
		for _, alias := range a.Aliases {
			if strings.ToLower(strings.TrimPrefix(strings.TrimSpace(alias), "@")) == needle {
				return a.ID
			}
		}
	}
	return ""
}
