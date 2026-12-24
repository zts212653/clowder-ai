package store

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestAgentProfileDefaultsPatchAndLock(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	ag, err := st.CreateAgent(ctx, Agent{
		ID:          "codex",
		Name:        "砚砚",
		DisplayName: "砚砚",
		Adapter:     "codex",
		Available:   true,
	})
	if err != nil {
		t.Fatalf("CreateAgent: %v", err)
	}
	if !ag.Profile.AutoUpdate || ag.Profile.HasContent() {
		t.Fatalf("expected new agent profile empty + AutoUpdate=true, got %+v", ag.Profile)
	}

	// Agent write succeeds when unlocked, enforces rune caps & source dedup.
	longSummary := strings.Repeat("审", 60)
	strengths := "擅长边界条件审计与代码审查"
	cautions := "注意避免过度工程"
	longPersonality := strings.Repeat("喵", 150)
	moments := "每次抓到 bug 就开心\n叫主人铲屎官"
	sources := []string{"PR #14 审查", "PR #14 审查", "持续学习讨论", "1", "2", "3", "4", "5"}
	updated, err := st.UpdateAgentProfile(ctx, "codex", AgentProfilePatch{
		Summary:     &longSummary,
		Strengths:   &strengths,
		Cautions:    &cautions,
		Personality: &longPersonality,
		Moments:     &moments,
		Sources:     &sources,
		ByAgent:     true,
	})
	if err != nil {
		t.Fatalf("UpdateAgentProfile(agent unlocked): %v", err)
	}
	if len([]rune(updated.Profile.Summary)) != AgentProfileSummaryMaxRunes {
		t.Fatalf("expected summary truncated to %d runes, got %d", AgentProfileSummaryMaxRunes, len([]rune(updated.Profile.Summary)))
	}
	if len([]rune(updated.Profile.Personality)) != AgentProfilePersonalityMaxRunes {
		t.Fatalf("expected personality truncated to %d runes, got %d", AgentProfilePersonalityMaxRunes, len([]rune(updated.Profile.Personality)))
	}
	if updated.Profile.Moments != moments {
		t.Fatalf("expected moments preserved, got %q", updated.Profile.Moments)
	}
	if len(updated.Profile.Sources) != AgentProfileMaxSources {
		t.Fatalf("expected sources capped & deduped to %d, got %+v", AgentProfileMaxSources, updated.Profile.Sources)
	}
	if updated.Profile.UpdatedAt == "" {
		t.Fatalf("expected UpdatedAt to be populated")
	}

	// Regular UpdateAgent with zero Profile preserves existing profile.
	updated.Model = "gpt-6.3-astra"
	updated.Profile = AgentProfile{}
	saved, err := st.UpdateAgent(ctx, updated)
	if err != nil {
		t.Fatalf("UpdateAgent: %v", err)
	}
	if saved.Profile.Strengths != strengths || saved.Model != "gpt-6.3-astra" {
		t.Fatalf("expected UpdateAgent to preserve profile, got %+v", saved)
	}

	// Human locks profile -> agent write rejected with ErrAgentProfileLocked.
	locked := false
	saved, err = st.UpdateAgentProfile(ctx, "codex", AgentProfilePatch{AutoUpdate: &locked})
	if err != nil {
		t.Fatalf("lock profile: %v", err)
	}
	if saved.Profile.AutoUpdate {
		t.Fatalf("expected AutoUpdate=false")
	}
	newStrengths := "尝试覆盖"
	if _, err := st.UpdateAgentProfile(ctx, "codex", AgentProfilePatch{
		Strengths: &newStrengths,
		ByAgent:   true,
	}); !errors.Is(err, ErrAgentProfileLocked) {
		t.Fatalf("expected ErrAgentProfileLocked for agent write on locked profile, got %v", err)
	}

	// Human can still edit or clear while locked, and lock stays false.
	cleared, err := st.UpdateAgentProfile(ctx, "codex", AgentProfilePatch{Clear: true})
	if err != nil {
		t.Fatalf("human clear locked profile: %v", err)
	}
	if cleared.Profile.HasContent() || cleared.Profile.AutoUpdate || len(cleared.Profile.Sources) != 0 || cleared.Profile.UpdatedAt != "" || cleared.Profile.Personality != "" || cleared.Profile.Moments != "" {
		t.Fatalf("unexpected cleared profile state: %+v", cleared.Profile)
	}
}

func TestAgentProfilePreservesSummaryOnAgentAutoUpdate(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	if _, err := st.CreateAgent(ctx, Agent{
		ID:          "pm",
		Name:        "统筹猫",
		DisplayName: "统筹猫",
		Adapter:     "antigravity",
		Available:   true,
	}); err != nil {
		t.Fatalf("CreateAgent: %v", err)
	}

	// 1. Human sets role summary while AutoUpdate stays enabled.
	humanRole := "PM 统筹与跨岗位验收"
	saved, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{
		Summary: &humanRole,
	})
	if err != nil {
		t.Fatalf("human set summary: %v", err)
	}
	if saved.Profile.Summary != humanRole || !saved.Profile.AutoUpdate {
		t.Fatalf("unexpected profile after human summary: %+v", saved.Profile)
	}
	origUpdatedAt := saved.Profile.UpdatedAt

	// 2. Agent auto-update passing only summary is a no-op and preserves humanRole.
	noisyRole := "搬家入口与设置交互排查"
	afterSummaryOnly, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{
		Summary: &noisyRole,
		ByAgent: true,
	})
	if err != nil {
		t.Fatalf("agent summary-only patch: %v", err)
	}
	if afterSummaryOnly.Profile.Summary != humanRole {
		t.Fatalf("expected human summary %q preserved, got %q", humanRole, afterSummaryOnly.Profile.Summary)
	}
	if afterSummaryOnly.Profile.UpdatedAt != origUpdatedAt {
		t.Fatalf("expected no-op agent summary patch not to churn UpdatedAt: %q vs %q", afterSummaryOnly.Profile.UpdatedAt, origUpdatedAt)
	}

	// 3. Agent auto-update with summary + dynamic fields keeps summary and updates dynamic fields.
	strengths := "拆解任务清晰，会按专长派单"
	cautions := "偶发直接下场改码忘了交接"
	afterMixed, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{
		Summary:   &noisyRole,
		Strengths: &strengths,
		Cautions:  &cautions,
		ByAgent:   true,
	})
	if err != nil {
		t.Fatalf("agent mixed patch: %v", err)
	}
	if afterMixed.Profile.Summary != humanRole {
		t.Fatalf("expected summary preserved on mixed agent patch, got %q", afterMixed.Profile.Summary)
	}
	if afterMixed.Profile.Strengths != strengths || afterMixed.Profile.Cautions != cautions {
		t.Fatalf("expected dynamic fields updated, got %+v", afterMixed.Profile)
	}

	// 4. Agent clear cannot wipe existing summary either.
	afterAgentClear, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{
		Clear:   true,
		ByAgent: true,
	})
	if err != nil {
		t.Fatalf("agent clear: %v", err)
	}
	if afterAgentClear.Profile.Summary != humanRole || afterAgentClear.Profile.Strengths != "" || afterAgentClear.Profile.Cautions != "" {
		t.Fatalf("expected agent clear to preserve summary and clear dynamic fields, got %+v", afterAgentClear.Profile)
	}

	// 5. Human clearing summary re-enables agent extraction when empty.
	empty := ""
	if _, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Summary: &empty}); err != nil {
		t.Fatalf("human clear summary: %v", err)
	}
	autoRole := "跨仓协调与全链路验收统筹"
	afterAutoFill, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{
		Summary: &autoRole,
		ByAgent: true,
	})
	if err != nil {
		t.Fatalf("agent fill empty summary: %v", err)
	}
	if afterAutoFill.Profile.Summary != autoRole {
		t.Fatalf("expected agent to fill empty summary %q, got %q", autoRole, afterAutoFill.Profile.Summary)
	}
}
