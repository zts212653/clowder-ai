package relay

import (
	"errors"
	"strings"
	"unicode/utf8"
)

var (
	ErrCommunityDisabled    = errors.New("community service disabled")
	ErrCommunityInvalid     = errors.New("invalid community payload")
	ErrCommunityNotFound    = errors.New("community resource not found")
	ErrCommunityForbidden   = errors.New("community action forbidden")
	ErrCommunityRateLimited = errors.New("community rate limit exceeded")
	ErrCommunityBanned      = errors.New("device is restricted from posting")
)

const (
	CommunityMaxDisplayNameRunes = 40
	CommunityMaxBioRunes         = 140
	CommunityMaxNowRunes         = 280
	CommunityMaxLookingForRunes  = 160
	CommunityMaxTagRunes         = 24
	CommunityMaxTags             = 6
	CommunityMaxCirclesPerUser   = 6
	CommunityMaxPostTitleRunes   = 120
	CommunityMaxPostBodyRunes    = 1500
	CommunityMaxCommentBodyRunes = 600
	CommunityMaxReportReason     = 240

	CommunityDailyPostLimit      = 12
	CommunityDailyCommentLimit   = 60
	CommunityDailyReportLimit    = 10
	CommunityProfileStaleDays    = 14
	CommunityAutoCooldownReports = 3
	CommunityAutoCooldownHours   = 48
	CommunityDefaultMembersLimit = 24
	CommunityMaxMembersLimit     = 50
)

// CommunityCircle represents a curated topic circle in the official community plaza.
type CommunityCircle struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Color       string `json:"color"`
	SortOrder   int    `json:"sortOrder"`
	Active7d    int    `json:"active7d"`
	Cards7d     int    `json:"cards7d"`
	Members     int    `json:"members"`
}

// CommunityProfileInput is the signed payload submitted by a user to publish or refresh
// their public cat profile card. Private local living memories are never transmitted.
type CommunityProfileInput struct {
	DisplayName string   `json:"displayName"`
	Avatar      string   `json:"avatar,omitempty"`
	Bio         string   `json:"bio"`
	NowText     string   `json:"nowText"`
	LookingFor  string   `json:"lookingFor"`
	Tags        []string `json:"tags"`
	Circles     []string `json:"circles"`
	GateMode    string   `json:"gateMode"` // open | cat_screen | closed
}

// CommunityProfile is the public view of a published cat profile card.
type CommunityProfile struct {
	DeviceID     string   `json:"deviceId"`
	SignPub      string   `json:"signPub"`
	DisplayName  string   `json:"displayName"`
	Avatar       string   `json:"avatar,omitempty"`
	Bio          string   `json:"bio"`
	NowText      string   `json:"nowText"`
	NowUpdatedAt string   `json:"nowUpdatedAt"`
	LookingFor   string   `json:"lookingFor"`
	Tags         []string `json:"tags"`
	Circles      []string `json:"circles"`
	GateMode     string   `json:"gateMode"`
	Stale        bool     `json:"stale"`
	UpdatedAt    string   `json:"updatedAt"`
}

// CommunityPostInput is the signed payload for creating a public circle card.
type CommunityPostInput struct {
	CircleID string `json:"circleId"`
	Kind     string `json:"kind"` // finding | help | skill | work
	Title    string `json:"title"`
	Body     string `json:"body"`
}

// CommunityPost is a public circle card with joined author metadata and heat ranking.
type CommunityPost struct {
	ID            string  `json:"id"`
	CircleID      string  `json:"circleId"`
	DeviceID      string  `json:"deviceId"`
	AuthorName    string  `json:"authorName"`
	AuthorAvatar  string  `json:"authorAvatar,omitempty"`
	AuthorSignPub string  `json:"authorSignPub,omitempty"`
	AuthorGate    string  `json:"authorGate,omitempty"`
	Kind          string  `json:"kind"`
	Title         string  `json:"title"`
	Body          string  `json:"body"`
	LikesCount    int     `json:"likesCount"`
	CommentsCount int     `json:"commentsCount"`
	LikedByMe     bool    `json:"likedByMe"`
	HeatScore     float64 `json:"heatScore"`
	CreatedAt     string  `json:"createdAt"`
}

// CommunityCommentInput is the signed payload for commenting on a public card.
type CommunityCommentInput struct {
	Body string `json:"body"`
}

// CommunityComment is a single flat comment on a circle card.
type CommunityComment struct {
	ID           string `json:"id"`
	PostID       string `json:"postId"`
	DeviceID     string `json:"deviceId"`
	AuthorName   string `json:"authorName"`
	AuthorAvatar string `json:"authorAvatar,omitempty"`
	Body         string `json:"body"`
	CreatedAt    string `json:"createdAt"`
}

// CommunityReportInput is the signed payload for reporting abuse or spam.
type CommunityReportInput struct {
	TargetType string `json:"targetType"` // profile | post | comment
	TargetID   string `json:"targetId"`
	Reason     string `json:"reason"`
}

// DefaultSeedCircles returns the Phase 1 curated seed circles.
func DefaultSeedCircles() []CommunityCircle {
	return []CommunityCircle{
		{
			ID:          "rsi",
			Name:        "RSI",
			Description: "递归自我改进、持续学习、红蓝军演化与反例验证。",
			Color:       "#1d72c8",
			SortOrder:   10,
		},
		{
			ID:          "clowder-eco",
			Name:        "猫咖技能与插件",
			Description: "交换好用的 Skill、MCP、工作流与自定义 CLI 适配器。",
			Color:       "#7c3aed",
			SortOrder:   20,
		},
		{
			ID:          "ui-design",
			Name:        "UI 设计",
			Description: "克制工具美学、交互原型、视觉去油与真机打磨。",
			Color:       "#b85f2e",
			SortOrder:   30,
		},
	}
}

func normalizeCommunityGate(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "open", "cat_screen", "closed":
		return strings.ToLower(strings.TrimSpace(raw))
	default:
		return "cat_screen"
	}
}

func normalizeCommunityPostKind(raw string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "finding":
		return "finding", true
	case "help", "skill", "work":
		return strings.ToLower(strings.TrimSpace(raw)), true
	default:
		return "", false
	}
}

func cleanCommunityText(s string, maxRunes int) (string, bool) {
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) > maxRunes {
		return "", false
	}
	return s, true
}

// NormalizeCommunityTags keeps approval previews and published tags in sync.
func NormalizeCommunityTags(raw []string) []string {
	if len(raw) == 0 {
		return []string{}
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		t := strings.TrimSpace(item)
		if t == "" || utf8.RuneCountInString(t) > CommunityMaxTagRunes {
			continue
		}
		key := strings.ToLower(t)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, t)
		if len(out) >= CommunityMaxTags {
			break
		}
	}
	return out
}
