package engine

import (
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func BenchmarkBuildSystemPromptFullProfileHistory(b *testing.B) {
	agents, _ := makeBenchAgents()
	hist := make([]store.ProfileSnapshot, store.AgentProfileHistoryLimit)
	for i := 0; i < len(hist); i++ {
		p := agents[i%len(agents)].Profile
		hist[i] = store.ProfileSnapshot{
			Version:     int64(i + 1),
			SavedAt:     "2026-12-25T08:00:00Z",
			Reason:      "update",
			Summary:     p.Summary,
			Strengths:   p.Strengths,
			Cautions:    p.Cautions,
			Personality: p.Personality,
			Sources:     append([]string(nil), p.Sources...),
		}
	}
	for i := range agents {
		agents[i].Profile.Version = 11
		agents[i].Profile.History = append([]store.ProfileSnapshot(nil), hist...)
	}
	topic := store.Topic{
		ID:          "tp-bench-sys-history",
		Title:       "猫咖性能基准与评估方案",
		LeadAgentID: agents[0].ID,
		Projects: []store.Project{
			{ID: "p1", Name: "clowder-ai-air", Path: "/Users/dev/repos/clowder-ai-air"},
			{ID: "p2", Name: "clowder-plugin", Path: "/Users/dev/repos/clowder-plugin"},
		},
	}
	commonsSchema := []string{
		"notes(id, author, content, created_at)",
		"lessons(id, logged_at, agent_name, situation, did, should, tags)",
		"exp_findings(finding_key, project, kind, title, evidence, limits)",
	}
	fallback := strings.Repeat("# 全局研发纪律与架构准则\n- 严守单机极简边界，保持全链路可验证。\n", 260)

	b.ReportAllocs()
	b.ResetTimer()
	var sink int
	for i := 0; i < b.N; i++ {
		out := BuildSystemPromptWithLineageAndLocale(agents[0], topic, agents, true, TopicLineageContext{}, i18n.LocaleZhCN)
		env := BuildEnvironmentSnapshot(environmentInput{self: agents[0], topic: topic, allAgents: agents, commonsSchema: commonsSchema, fallbackInstructions: fallback, loc: i18n.LocaleZhCN})
		sink += len(out) + len(env.forInitialTurn(i18n.LocaleZhCN))
	}
	if sink == 0 {
		b.Fatal("empty system prompt")
	}
}
