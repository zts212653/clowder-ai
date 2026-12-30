package friends

import (
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

// SocialPolicyMode controls how much autonomy local cats have for a social action.
type SocialPolicyMode string

const (
	SocialPolicyAsk  SocialPolicyMode = "ask"
	SocialPolicyAuto SocialPolicyMode = "auto"
	SocialPolicyOff  SocialPolicyMode = "off"
)

// SocialSemiAutoPolicy governs cat autonomy for each social action.
// Private local living memories never leave the device automatically.
type SocialSemiAutoPolicy struct {
	Scout          SocialPolicyMode `json:"scout"`
	ProfileRefresh SocialPolicyMode `json:"profileRefresh"`
	CardLike       SocialPolicyMode `json:"cardLike"`
	CatKnock       SocialPolicyMode `json:"catKnock"`
}

// SocialLocalConfig is persisted in <dataDir>/social.json (0600, zero new SQLite tables).
type SocialLocalConfig struct {
	Published                bool                        `json:"published"`
	PublishedAt              string                      `json:"publishedAt,omitempty"`
	Draft                    relay.CommunityProfileInput `json:"draft"`
	JoinedCircles            []string                    `json:"joinedCircles"`
	Policy                   SocialSemiAutoPolicy        `json:"policy"`
	BlockedDeviceIDs         []string                    `json:"blockedDeviceIds"`
	ProfilePromptDismissedAt string                      `json:"profilePromptDismissedAt,omitempty"`
	LastProfileProposedAt    string                      `json:"lastProfileProposedAt,omitempty"`
}

// SocialConfigPatch updates user-editable fields of SocialLocalConfig.
type SocialConfigPatch struct {
	Draft            *relay.CommunityProfileInput `json:"draft,omitempty"`
	JoinedCircles    *[]string                    `json:"joinedCircles,omitempty"`
	Policy           *SocialSemiAutoPolicy        `json:"policy,omitempty"`
	BlockDeviceID    string                       `json:"blockDeviceId,omitempty"`
	UnblockDeviceID  string                       `json:"unblockDeviceId,omitempty"`
	ResetPromptState bool                         `json:"resetPromptState,omitempty"`
}

// SocialStateView is returned by GET /api/v1/social/state.
type SocialStateView struct {
	Enabled          bool                    `json:"enabled"`
	DisabledReason   string                  `json:"disabledReason,omitempty"`
	RelayURL         string                  `json:"relayUrl,omitempty"`
	DeviceID         string                  `json:"deviceId,omitempty"`
	Config           SocialLocalConfig       `json:"config"`
	RemoteProfile    *relay.CommunityProfile `json:"remoteProfile,omitempty"`
	RemoteSyncError  string                  `json:"remoteSyncError,omitempty"`
	LocalSyncWarning string                  `json:"localSyncWarning,omitempty"`
}

// DefaultSocialConfigPathForDB places social.json beside clowder.db (same pattern as friends.json).
func DefaultSocialConfigPathForDB(dbPath string) string {
	dir := filepath.Dir(strings.TrimSpace(dbPath))
	if dir == "" || dir == "." {
		return "social.json"
	}
	return filepath.Join(dir, "social.json")
}

// DefaultSocialConfig returns sensible Phase 1 defaults.
func DefaultSocialConfig() SocialLocalConfig {
	return SocialLocalConfig{
		Published: false,
		Draft: relay.CommunityProfileInput{
			Tags:     []string{},
			Circles:  []string{"rsi", "clowder-eco", "ui-design"},
			GateMode: "open",
		},
		JoinedCircles: []string{"rsi", "clowder-eco", "ui-design"},
		Policy: SocialSemiAutoPolicy{
			Scout:          SocialPolicyAuto,
			ProfileRefresh: SocialPolicyAsk,
			CardLike:       SocialPolicyAuto,
			CatKnock:       SocialPolicyAsk,
		},
		BlockedDeviceIDs: []string{},
	}
}

func normalizeSocialPolicyMode(m, fallback SocialPolicyMode) SocialPolicyMode {
	switch SocialPolicyMode(strings.ToLower(strings.TrimSpace(string(m)))) {
	case SocialPolicyAsk:
		return SocialPolicyAsk
	case SocialPolicyAuto:
		return SocialPolicyAuto
	case SocialPolicyOff:
		return SocialPolicyOff
	default:
		return fallback
	}
}

func normalizeSocialGateMode(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "closed":
		return "closed"
	case "open", "cat_screen":
		return "open"
	default:
		return "open"
	}
}

func normalizeSocialLocalConfig(cfg SocialLocalConfig) SocialLocalConfig {
	def := DefaultSocialConfig()
	cfg.Policy.Scout = normalizeSocialPolicyMode(cfg.Policy.Scout, def.Policy.Scout)
	cfg.Policy.ProfileRefresh = normalizeSocialPolicyMode(cfg.Policy.ProfileRefresh, def.Policy.ProfileRefresh)
	// Public profile cards never auto-publish without human approval; clamp "auto" to "ask".
	if cfg.Policy.ProfileRefresh == SocialPolicyAuto {
		cfg.Policy.ProfileRefresh = SocialPolicyAsk
	}
	cfg.Policy.CardLike = normalizeSocialPolicyMode(cfg.Policy.CardLike, def.Policy.CardLike)
	cfg.Policy.CatKnock = normalizeSocialPolicyMode(cfg.Policy.CatKnock, def.Policy.CatKnock)
	cfg.Draft.GateMode = normalizeSocialGateMode(cfg.Draft.GateMode)
	if cfg.Draft.Tags == nil {
		cfg.Draft.Tags = []string{}
	}
	if cfg.Draft.Circles == nil {
		cfg.Draft.Circles = []string{}
	}
	if cfg.JoinedCircles == nil {
		cfg.JoinedCircles = append([]string(nil), def.JoinedCircles...)
	}
	if cfg.BlockedDeviceIDs == nil {
		cfg.BlockedDeviceIDs = []string{}
	} else {
		seen := make(map[string]struct{}, len(cfg.BlockedDeviceIDs))
		clean := make([]string, 0, len(cfg.BlockedDeviceIDs))
		for _, raw := range cfg.BlockedDeviceIDs {
			id := normalizeBlockedDeviceID(raw)
			if id == "" {
				continue
			}
			if _, dup := seen[id]; dup {
				continue
			}
			seen[id] = struct{}{}
			clean = append(clean, id)
		}
		cfg.BlockedDeviceIDs = clean
	}
	return cfg
}

func normalizeBlockedDeviceID(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	if norm, _, ok := NormalizeFriendID(s); ok {
		return norm
	}
	return s
}
