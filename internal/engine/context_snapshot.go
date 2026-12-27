package engine

import (
	"crypto/sha256"
	"fmt"
	"sort"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const contextSnapshotVersionPrefix = "v2:"

type contextSnapshot struct {
	hash  string
	parts []contextPart
}

type contextPart struct{ key, group, zh, en, body string }

func BuildDynamicContextSnapshot(self store.Agent, tp store.Topic, agents []store.Agent, memory, library string) contextSnapshot {
	leadAgent, teammates := resolveLeadAndTeammates(self, tp, agents)
	showDetails := shouldShowTeammateDetails(self, tp, leadAgent)
	sort.Slice(teammates, func(i, j int) bool { return teammates[i].ID < teammates[j].ID })

	p := self.Profile
	parts := []contextPart{
		{"self", "self", "我的画像", "My profile", strings.Join([]string{self.DisplayName, self.Name, p.Personality, p.Moments, p.Summary, p.Strengths, p.Cautions}, "\n")},
		{"lead", "lead", "话题统筹 ID", "Topic lead ID", tp.LeadAgentID},
	}
	for _, a := range teammates {
		spec := formatAgentRuntimeSpec(a, tp.AgentEfforts)
		body := fmt.Sprintf("%s | %s (@%s) | %s | %s", a.ID, a.DisplayName, a.Name, spec, a.Profile.Summary)
		if showDetails {
			body = fmt.Sprintf("%s | %s | %s", body, a.Profile.Strengths, a.Profile.Cautions)
		}
		parts = append(parts, contextPart{"team:" + a.ID, "team", "同伴成员", "Team", body})
	}
	parts = appendMemorySnapshotParts(parts, memory)
	parts = append(parts, contextPart{"lib", "lib", "资源库指令", "Library instructions", library})

	sections := make([]string, len(parts))
	for i, part := range parts {
		sections[i] = part.key + "=" + snapshotHashHex(part.body)
	}
	return contextSnapshot{hash: contextSnapshotVersionPrefix + strings.Join(sections, ";"), parts: parts}
}

func snapshotHashHex(s string) string {
	digest := sha256.Sum256([]byte(collapseWhitespace(s)))
	return fmt.Sprintf("%x", digest[:8])
}

// appendMemorySnapshotParts splits rendered living-memory / companion markdown into
// item-level blocks so updating a single memory or follow-up only re-injects that item.
func appendMemorySnapshotParts(parts []contextPart, memory string) []contextPart {
	trimmed := strings.TrimSpace(memory)
	if trimmed == "" {
		return parts
	}
	var rawBlocks, cur []string
	flush := func() {
		if text := strings.TrimSpace(strings.Join(cur, "\n")); text != "" {
			rawBlocks = append(rawBlocks, text)
		}
		cur = nil
	}
	for _, line := range strings.Split(strings.ReplaceAll(trimmed, "\r\n", "\n"), "\n") {
		if strings.TrimSpace(line) == "" {
			flush()
			continue
		}
		if strings.HasPrefix(line, "# ") || strings.HasPrefix(line, "## ") || strings.HasPrefix(line, "- ") {
			flush()
		}
		cur = append(cur, line)
	}
	flush()

	used := map[string]int{}
	for _, blk := range rawBlocks {
		k := memoryBlockKey(blk)
		used[k]++
		if used[k] > 1 {
			k = fmt.Sprintf("%s_%d", k, used[k])
		}
		parts = append(parts, contextPart{"mem:" + k, "mem", "活记忆", "Memory", blk})
	}
	return parts
}

func memoryBlockKey(blk string) string {
	first, _, _ := strings.Cut(blk, "\n")
	first = strings.TrimSpace(first)
	if after, ok := strings.CutPrefix(first, "- **"); ok {
		if title, _, found := strings.Cut(after, "**"); found && strings.TrimSpace(title) != "" {
			return snapshotHashHex("item:" + title)[:10]
		}
	}
	if after, ok := strings.CutPrefix(first, "- "); ok {
		for _, sep := range []string{"：", ":"} {
			if label, _, found := strings.Cut(after, sep); found && strings.TrimSpace(label) != "" {
				return snapshotHashHex("bullet:" + label)[:10]
			}
		}
	}
	return snapshotHashHex("blk:" + first)[:10]
}

func (s contextSnapshot) forTurn(previous string, loc i18n.Locale, mode runtime.SystemPromptMode) string {
	if mode == runtime.SystemPromptNativeMutable || previous == "" || previous == s.hash || !strings.HasPrefix(previous, contextSnapshotVersionPrefix) {
		return ""
	}
	old := map[string]string{}
	var oldOrder []string
	for _, entry := range strings.Split(strings.TrimPrefix(previous, contextSnapshotVersionPrefix), ";") {
		if key, value, ok := strings.Cut(entry, "="); ok {
			old[key] = value
			oldOrder = append(oldOrder, key)
		}
	}
	curKeys := make(map[string]bool, len(s.parts))
	type groupBuf struct {
		label string
		lines []string
	}
	groups := map[string]*groupBuf{}
	var groupOrder []string
	addLine := func(group, zh, en, line string) {
		g := groups[group]
		if g == nil {
			g = &groupBuf{label: i18n.Pick(loc, zh, en)}
			groups[group] = g
			groupOrder = append(groupOrder, group)
		}
		g.lines = append(g.lines, line)
	}
	for idx, entry := range strings.Split(strings.TrimPrefix(s.hash, contextSnapshotVersionPrefix), ";") {
		key, value, _ := strings.Cut(entry, "=")
		curKeys[key] = true
		if old[key] == value {
			continue
		}
		part := s.parts[idx]
		body := part.body
		if part.key == "lead" && body == "" {
			body = i18n.Pick(loc, "无（已取消统筹）", "None")
		}
		addLine(part.group, part.zh, part.en, body)
	}
	for _, oldKey := range oldOrder {
		if id, ok := strings.CutPrefix(oldKey, "team:"); ok && !curKeys[oldKey] {
			addLine("team", "同伴成员", "Team", i18n.Pick(loc, id+"（已不可用/已移除）", id+" (removed/unavailable)"))
		}
	}
	if len(groupOrder) == 0 {
		return ""
	}
	var out strings.Builder
	for _, gk := range groupOrder {
		fmt.Fprintf(&out, "## %s\n%s\n", groups[gk].label, strings.Join(groups[gk].lines, "\n"))
	}
	return "<context_update>\n" + out.String() + "</context_update>\n\n"
}
