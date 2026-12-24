package companion

import (
	"context"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

// SetSocialPromptHook injects optional proactive Cat Social profile drafting instructions
// into background organizer passes without coupling companion directly to internal/friends.
func (m *Manager) SetSocialPromptHook(fn func(ctx context.Context, loc i18n.Locale) string) {
	m.mu.Lock()
	m.socialPromptFn = fn
	m.mu.Unlock()
}

// MainAgentID returns the currently configured main companion agent ID, if available.
func (m *Manager) MainAgentID(ctx context.Context) string {
	if m == nil {
		return ""
	}
	if a, err := m.CheckMainAgentReady(ctx); err == nil {
		return a.ID
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.cfg.MainAgentID
}
