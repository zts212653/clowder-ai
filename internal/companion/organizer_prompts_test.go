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
		sys, user := buildOrganizerPrompts(time.Now(), locale, Config{}, nil, nil, agents, nil, nil, store.CommonsLessonsSnapshot{})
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
