package companion

import (
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestOrganizerPromptsFoldLockedAgentProfiles(t *testing.T) {
	t.Parallel()
	agents := []store.Agent{
		{ID: "locked", DisplayName: "locked", Available: true, Profile: store.AgentProfile{Summary: "public-role", Strengths: "private-s", Cautions: "private-c", Personality: "private-p", Moments: "private-m"}},
		{ID: "open", DisplayName: "open", Available: true, Profile: store.AgentProfile{AutoUpdate: true, Strengths: "visible-s", Cautions: "visible-c", Personality: "visible-p", Moments: "visible-m"}},
	}
	for _, locale := range []i18n.Locale{i18n.LocaleZhCN, i18n.LocaleEn} {
		sys, user := buildOrganizerPrompts(time.Now(), locale, Config{}, nil, nil, agents, nil, nil, nil, nil, store.CommonsLessonsSnapshot{})
		if strings.Contains(sys+user, "private-") {
			t.Errorf("%s: locked profile leaked", locale)
		}
		for _, want := range []string{"public-role", "visible-s", "visible-c", "visible-p", "visible-m"} {
			if !strings.Contains(user, want) {
				t.Errorf("%s: missing %s", locale, want)
			}
		}
	}
}

func TestOrganizerPromptsBudgetLazyLessonsDDLAndEffortCap(t *testing.T) {
	t.Parallel()
	// System prompt stays lean and never embeds the CREATE TABLE lessons DDL.
	for _, tc := range []struct {
		loc      i18n.Locale
		maxRunes int
	}{
		{i18n.LocaleZhCN, 3600},
		{i18n.LocaleEn, 6200},
	} {
		sysNoTbl, usrNoTbl := buildOrganizerPrompts(time.Now(), tc.loc, Config{}, nil, nil, nil, nil, nil, nil, nil, store.CommonsLessonsSnapshot{TableExists: false})
		if n := len([]rune(sysNoTbl)); n > tc.maxRunes {
			t.Errorf("%s organizer system prompt grew to %d runes (limit %d)", tc.loc, n, tc.maxRunes)
		}
		if !strings.Contains(sysNoTbl, "session read clowder:") || !strings.Contains(sysNoTbl, "companion list") {
			t.Errorf("%s organizer system prompt should document session read ref format and forbid redundant companion list calls", tc.loc)
		}
		if strings.Contains(sysNoTbl, "CREATE TABLE IF NOT EXISTS lessons") {
			t.Errorf("%s organizer system prompt must not embed lessons DDL", tc.loc)
		}
		if !strings.Contains(usrNoTbl, "CREATE TABLE IF NOT EXISTS lessons") {
			t.Errorf("%s user prompt should include lazy lessons DDL when table is missing", tc.loc)
		}
		_, usrWithTbl := buildOrganizerPrompts(time.Now(), tc.loc, Config{}, nil, nil, nil, nil, nil, nil, nil, store.CommonsLessonsSnapshot{TableExists: true, TotalCount: 3})
		if strings.Contains(usrWithTbl, "CREATE TABLE IF NOT EXISTS lessons") {
			t.Errorf("%s user prompt should omit lessons DDL once table exists", tc.loc)
		}
	}
	for raw, want := range map[string]string{
		"":        "medium",
		"xhigh":   "medium",
		"high":    "medium",
		"max":     "medium",
		"medium":  "medium",
		"low":     "low",
		"minimal": "minimal",
		"none":    "none",
		"off":     "off",
	} {
		if got := organizerReasoningEffort(raw); got != want {
			t.Errorf("organizerReasoningEffort(%q) = %q, want %q", raw, got, want)
		}
	}
}
