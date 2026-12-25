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

	// Agent write succeeds when unlocked at exact rune caps (including Chinese + Emoji) & source dedup.
	exactSummary := strings.Repeat("审", AgentProfileSummaryMaxRunes)
	strengths := strings.Repeat("审", AgentProfileStrengthsMaxRunes-2) + "🐳✨"
	cautions := strings.Repeat("慎", AgentProfileCautionsMaxRunes)
	exactPersonality := strings.Repeat("喵", AgentProfilePersonalityMaxRunes-1) + "🐋"
	moments := strings.Repeat("舰", AgentProfileMomentsMaxRunes-3) + "🐳🐋✨"
	sources := []string{"PR #14 审查", "PR #14 审查", "持续学习讨论", "1", "2", "3", "4", "5"}
	updated, err := st.UpdateAgentProfile(ctx, "codex", AgentProfilePatch{
		Summary:     &exactSummary,
		Strengths:   &strengths,
		Cautions:    &cautions,
		Personality: &exactPersonality,
		Moments:     &moments,
		Sources:     &sources,
		ByAgent:     true,
	})
	if err != nil {
		t.Fatalf("UpdateAgentProfile(agent unlocked): %v", err)
	}
	if updated.Profile.Summary != exactSummary || updated.Profile.Strengths != strengths || updated.Profile.Cautions != cautions {
		t.Fatalf("expected exact-limit fields preserved, got %+v", updated.Profile)
	}
	if updated.Profile.Personality != exactPersonality {
		t.Fatalf("expected exact-limit personality preserved, got %q", updated.Profile.Personality)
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

func TestAgentProfileRejectsOversizedWritesAtomically(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	if _, err := st.CreateAgent(ctx, Agent{
		ID:          "codex",
		Name:        "砚砚",
		DisplayName: "砚砚",
		Adapter:     "codex",
		Available:   true,
	}); err != nil {
		t.Fatalf("CreateAgent: %v", err)
	}

	rawRow := func() (profileJSON, updatedAt string) {
		t.Helper()
		if err := st.db.QueryRowContext(ctx, `SELECT profile_json, updated_at FROM agents WHERE id = ?`, "codex").Scan(&profileJSON, &updatedAt); err != nil {
			t.Fatalf("read raw agent row: %v", err)
		}
		return
	}

	summary := "审校把关手"
	strengths := "擅长边界条件审计"
	cautions := "注意避免过度工程"
	personality := "严谨带点小毒舌"
	moments := "每次抓到 bug 就开心"
	if _, err := st.UpdateAgentProfile(ctx, "codex", AgentProfilePatch{
		Summary:     &summary,
		Strengths:   &strengths,
		Cautions:    &cautions,
		Personality: &personality,
		Moments:     &moments,
	}); err != nil {
		t.Fatalf("seed valid profile: %v", err)
	}
	beforeProfile, beforeUpdatedAt := rawRow()

	overLimit := []struct {
		field   string
		patch   AgentProfilePatch
		wantGot int
	}{
		{
			field:   "summary",
			patch:   AgentProfilePatch{Summary: strPtr(strings.Repeat("审", AgentProfileSummaryMaxRunes+1)), Strengths: strPtr("合法改动")},
			wantGot: AgentProfileSummaryMaxRunes + 1,
		},
		{
			field:   "strengths",
			patch:   AgentProfilePatch{Strengths: strPtr(strings.Repeat("猫", AgentProfileStrengthsMaxRunes) + "🐳"), Cautions: strPtr("合法改动")},
			wantGot: AgentProfileStrengthsMaxRunes + 1,
		},
		{
			field:   "cautions",
			patch:   AgentProfilePatch{Cautions: strPtr(strings.Repeat("慎", AgentProfileCautionsMaxRunes+1)), Personality: strPtr("合法改动")},
			wantGot: AgentProfileCautionsMaxRunes + 1,
		},
		{
			field:   "personality",
			patch:   AgentProfilePatch{Personality: strPtr(strings.Repeat("喵", AgentProfilePersonalityMaxRunes) + "🐋"), Moments: strPtr("合法改动")},
			wantGot: AgentProfilePersonalityMaxRunes + 1,
		},
		{
			field:   "moments",
			patch:   AgentProfilePatch{Moments: strPtr(strings.Repeat("舰", AgentProfileMomentsMaxRunes+1)), Summary: strPtr("合法改动")},
			wantGot: AgentProfileMomentsMaxRunes + 1,
		},
	}
	for _, tc := range overLimit {
		t.Run(tc.field, func(t *testing.T) {
			_, err := st.UpdateAgentProfile(ctx, "codex", tc.patch)
			if !errors.Is(err, ErrFieldTooLong) {
				t.Fatalf("expected ErrFieldTooLong for %s, got %v", tc.field, err)
			}
			var fieldErr *FieldLengthError
			if !errors.As(err, &fieldErr) {
				t.Fatalf("expected *FieldLengthError for %s, got %T", tc.field, err)
			}
			if fieldErr.Field != tc.field || fieldErr.Got != tc.wantGot {
				t.Fatalf("unexpected field error: %+v", fieldErr)
			}
			afterProfile, afterUpdatedAt := rawRow()
			if afterProfile != beforeProfile || afterUpdatedAt != beforeUpdatedAt {
				t.Fatalf("rejected write mutated stored row\nbefore=%s/%s\nafter =%s/%s", beforeProfile, beforeUpdatedAt, afterProfile, afterUpdatedAt)
			}
		})
	}

	// Whitespace normalization happens before validation: extra whitespace is not counted.
	padded := "  " + strings.Repeat("审", AgentProfileSummaryMaxRunes) + "\r\n"
	if _, err := st.UpdateAgentProfile(ctx, "codex", AgentProfilePatch{Summary: &padded}); err != nil {
		t.Fatalf("expected normalized exact-limit summary to pass: %v", err)
	}

	// Explicit full-agent create/update paths also reject oversized profiles atomically.
	_, err = st.CreateAgent(ctx, Agent{
		ID:          "oversized-create",
		Name:        "超长猫",
		DisplayName: "超长猫",
		Adapter:     "mock",
		Profile:     AgentProfile{Strengths: strings.Repeat("审", AgentProfileStrengthsMaxRunes+1)},
	})
	if !errors.Is(err, ErrFieldTooLong) {
		t.Fatalf("expected CreateAgent to reject oversized profile, got %v", err)
	}
	existing, err := st.GetAgent(ctx, "codex")
	if err != nil {
		t.Fatalf("GetAgent: %v", err)
	}
	existing.Profile = AgentProfile{Cautions: strings.Repeat("慎", AgentProfileCautionsMaxRunes+1)}
	if _, err := st.UpdateAgent(ctx, existing); !errors.Is(err, ErrFieldTooLong) {
		t.Fatalf("expected UpdateAgent explicit profile to reject oversized field, got %v", err)
	}
}

func TestAgentProfileLockPriorityAndIgnoredSummary(t *testing.T) {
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

	humanRole := "统筹与跨岗位验收"
	if _, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Summary: &humanRole}); err != nil {
		t.Fatalf("human summary: %v", err)
	}
	locked := false
	if _, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{AutoUpdate: &locked}); err != nil {
		t.Fatalf("lock: %v", err)
	}

	// Lock (423) wins over oversized field validation for agent writes.
	overSummary := strings.Repeat("审", AgentProfileSummaryMaxRunes+5)
	validStrengths := "边界检查"
	if _, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{
		Summary:   &overSummary,
		Strengths: &validStrengths,
		ByAgent:   true,
	}); !errors.Is(err, ErrAgentProfileLocked) {
		t.Fatalf("expected ErrAgentProfileLocked before length validation, got %v", err)
	}

	// Unlock: ignored protected summary must not reject valid dynamic fields.
	unlocked := true
	if _, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{AutoUpdate: &unlocked}); err != nil {
		t.Fatalf("unlock: %v", err)
	}
	updated, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{
		Summary:   &overSummary,
		Strengths: &validStrengths,
		ByAgent:   true,
	})
	if err != nil {
		t.Fatalf("ignored protected summary should not reject valid strengths: %v", err)
	}
	if updated.Profile.Summary != humanRole || updated.Profile.Strengths != validStrengths {
		t.Fatalf("unexpected profile after ignored oversized summary: %+v", updated.Profile)
	}

	// Ignored oversized summary alone is a no-op success.
	if _, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Summary: &overSummary, ByAgent: true}); err != nil {
		t.Fatalf("ignored oversized summary alone should be no-op success: %v", err)
	}
}

func TestAgentProfileLegacyOversizedReadCompatible(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	if _, err := st.CreateAgent(ctx, Agent{
		ID:          "legacy",
		Name:        "旧数据猫",
		DisplayName: "旧数据猫",
		Adapter:     "codex",
		Available:   true,
	}); err != nil {
		t.Fatalf("CreateAgent: %v", err)
	}
	legacyJSON := `{"summary":"` + strings.Repeat("审", AgentProfileSummaryMaxRunes+20) + `","strengths":"` +
		strings.Repeat("猫", AgentProfileStrengthsMaxRunes+20) + `","cautions":"旧告警","autoUpdate":true,"sources":[]}`
	if _, err := st.db.ExecContext(ctx, `UPDATE agents SET profile_json = ? WHERE id = ?`, legacyJSON, "legacy"); err != nil {
		t.Fatalf("seed legacy oversized profile: %v", err)
	}

	read, err := st.GetAgent(ctx, "legacy")
	if err != nil {
		t.Fatalf("GetAgent legacy oversized profile: %v", err)
	}
	if got := len([]rune(read.Profile.Summary)); got != AgentProfileSummaryMaxRunes {
		t.Fatalf("expected legacy summary normalized to %d runes on read, got %d", AgentProfileSummaryMaxRunes, got)
	}
	if got := len([]rune(read.Profile.Strengths)); got != AgentProfileStrengthsMaxRunes {
		t.Fatalf("expected legacy strengths normalized to %d runes on read, got %d", AgentProfileStrengthsMaxRunes, got)
	}
	if list, err := st.ListAgents(ctx); err != nil || len(list) != 1 {
		t.Fatalf("ListAgents legacy oversized profile: len=%d err=%v", len(list), err)
	}

	// Routine config update with zero profile and clear still work on legacy rows.
	read.Model = "gpt-6.3-astra"
	read.Profile = AgentProfile{}
	if _, err := st.UpdateAgent(ctx, read); err != nil {
		t.Fatalf("UpdateAgent legacy row: %v", err)
	}
	if _, err := st.UpdateAgentProfile(ctx, "legacy", AgentProfilePatch{Clear: true}); err != nil {
		t.Fatalf("clear legacy row: %v", err)
	}
}

func strPtr(s string) *string { return &s }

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

	// 4. Agent clear is rejected on unlocked profiles.
	afterAgentClear, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{
		Clear:   true,
		ByAgent: true,
	})
	if !errors.Is(err, ErrAgentProfileLocked) {
		t.Fatalf("agent clear: expected ErrAgentProfileLocked, got %v", err)
	}
	if afterAgentClear.Profile.Summary != humanRole || afterAgentClear.Profile.Strengths != strengths || afterAgentClear.Profile.Cautions != cautions {
		t.Fatalf("agent clear must not mutate profile, got %+v", afterAgentClear.Profile)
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
