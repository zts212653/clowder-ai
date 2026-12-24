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

type contextSnapshot struct {
	hash  string
	parts []contextPart
}
type contextPart struct{ key, zh, en, body string }

func BuildDynamicContextSnapshot(self store.Agent, tp store.Topic, agents []store.Agent, memory, library string) contextSnapshot {
	var team []string
	for _, a := range agents {
		if a.ID == self.ID || !a.IsCallable() {
			continue
		}
		team = append(team, fmt.Sprintf("%s | %s (@%s) | %s | %s | %s | %s", a.ID, a.DisplayName, a.Name, formatAgentRuntimeSpec(a, nil), a.Profile.Summary, a.Profile.Strengths, a.Profile.Cautions))
	}
	sort.Strings(team)
	p := self.Profile
	s := contextSnapshot{parts: []contextPart{
		{"self", "我的画像", "My profile", strings.Join([]string{self.DisplayName, self.Name, p.Personality, p.Moments, p.Summary, p.Strengths, p.Cautions}, "\n")},
		{"lead", "话题统筹 ID", "Topic lead ID", tp.LeadAgentID},
		{"team", "同伴成员", "Team", strings.Join(team, "\n")},
		{"mem", "活记忆", "Memory", memory},
		{"lib", "资源库指令", "Library instructions", library},
	}}
	var sections []string
	for _, part := range s.parts {
		digest := sha256.Sum256([]byte(strings.Join(strings.Fields(part.body), " ")))
		sections = append(sections, fmt.Sprintf("%s=%x", part.key, digest[:12]))
	}
	s.hash = "v1:" + strings.Join(sections, ";")
	return s
}
func (s contextSnapshot) forTurn(previous string, loc i18n.Locale, mode runtime.SystemPromptMode) string {
	if mode == runtime.SystemPromptNativeMutable || previous == "" || previous == s.hash {
		return ""
	}
	old := map[string]string{}
	for _, entry := range strings.Split(strings.TrimPrefix(previous, "v1:"), ";") {
		key, value, ok := strings.Cut(entry, "=")
		if ok {
			old[key] = value
		}
	}
	var out strings.Builder
	for idx, hash := range strings.Split(strings.TrimPrefix(s.hash, "v1:"), ";") {
		key, value, _ := strings.Cut(hash, "=")
		if old[key] == value {
			continue
		}
		part := s.parts[idx]
		if part.key == "lead" && part.body == "" {
			part.body = "无（已取消统筹）"
			if i18n.IsEnglish(loc) {
				part.body = "None"
			}
		}
		label := part.zh
		if i18n.IsEnglish(loc) {
			label = part.en
		}
		fmt.Fprintf(&out, "## %s\n%s\n", label, part.body)
	}
	if out.Len() == 0 {
		return ""
	}
	return "<context_update>\n" + out.String() + "</context_update>\n\n"
}
