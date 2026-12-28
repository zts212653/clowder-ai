package store

import (
	"strings"
	"time"
)

// ScheduleMeta captures provenance for a scheduled trigger message.
type ScheduleMeta struct {
	ScheduleID   string `json:"scheduleId"`
	ScheduleName string `json:"scheduleName"`
	CronExpr     string `json:"cronExpr,omitempty"`
	Manual       bool   `json:"manual,omitempty"`
	CheckOutput  string `json:"checkOutput,omitempty"`
}

type ScheduleTopicMode string

const (
	ScheduleTopicReuse ScheduleTopicMode = "reuse"
	ScheduleTopicNew   ScheduleTopicMode = "new"
)

// Schedule defines a recurring cron-driven prompt attached to Clowder topics.
type Schedule struct {
	ID               string            `json:"id"`
	Name             string            `json:"name"`
	CronExpr         string            `json:"cronExpr"`
	Timezone         string            `json:"timezone"`
	Prompt           string            `json:"prompt"`
	CheckCmd         string            `json:"checkCmd,omitempty"`
	CheckTimeoutSec  int               `json:"checkTimeoutSec,omitempty"`
	AgentIDs         []string          `json:"agentIds"`
	ProjectPaths     []string          `json:"projectPaths"`
	TopicMode        ScheduleTopicMode `json:"topicMode"`
	TopicID          string            `json:"topicId,omitempty"`
	FreshSession     bool              `json:"freshSession"`
	Enabled          bool              `json:"enabled"`
	LastRunAt        *time.Time        `json:"lastRunAt,omitempty"`
	LastStatus       string            `json:"lastStatus,omitempty"` // "" | "running" | "ok" | "error"
	LastError        string            `json:"lastError,omitempty"`
	LastTopicID      string            `json:"lastTopicId,omitempty"`
	LastCheckAt      *time.Time        `json:"lastCheckAt,omitempty"`
	LastCheckStatus  string            `json:"lastCheckStatus,omitempty"` // "" | "matched" | "skipped" | "error"
	LastCheckSummary string            `json:"lastCheckSummary,omitempty"`
	NextRunAt        *time.Time        `json:"nextRunAt,omitempty"`
	Truncated        bool              `json:"truncated,omitempty"`
	CreatedAt        time.Time         `json:"createdAt"`
	UpdatedAt        time.Time         `json:"updatedAt"`
}

// ScheduleRunSummary represents one past trigger of a schedule derived directly from messages/topics.
type ScheduleRunSummary struct {
	MessageID   string      `json:"messageId"`
	TopicID     string      `json:"topicId"`
	TopicTitle  string      `json:"topicTitle"`
	TopicState  TopicStatus `json:"topicStatus"`
	Manual      bool        `json:"manual,omitempty"`
	Status      string      `json:"status"` // running | ok | error
	Summary     string      `json:"summary"`
	TriggeredAt time.Time   `json:"triggeredAt"`
}

type EventMode string

const (
	EventModeWake   EventMode = "wake"
	EventModeRecord EventMode = "record"
	EventModeNotify EventMode = "notify"
)

// EventMeta captures provenance and structured metadata for an external event message.
type EventMeta struct {
	SourceID   string    `json:"sourceId"`
	SourceName string    `json:"sourceName,omitempty"`
	EventType  string    `json:"eventType,omitempty"`
	Title      string    `json:"title,omitempty"`
	URL        string    `json:"url,omitempty"`
	ExternalID string    `json:"externalId,omitempty"`
	TopicKey   string    `json:"topicKey,omitempty"`
	Mode       EventMode `json:"mode,omitempty"`
	Local      bool      `json:"local,omitempty"`
}

// IngressSource configures one authenticated external event source (/api/v1/ingest/{id}).
type IngressSource struct {
	ID               string     `json:"id"`
	Name             string     `json:"name"`
	TokenPrefix      string     `json:"tokenPrefix,omitempty"`
	HasToken         bool       `json:"hasToken"`
	HasHMACSecret    bool       `json:"hasHmacSecret"`
	DefaultProjectID string     `json:"defaultProjectId,omitempty"`
	DefaultTopicID   string     `json:"defaultTopicId,omitempty"`
	DefaultTargets   []string   `json:"defaultTargets,omitempty"`
	DefaultMode      EventMode  `json:"defaultMode"`
	MaxWakesPerHour  int        `json:"maxWakesPerHour"`
	Enabled          bool       `json:"enabled"`
	LastEventAt      *time.Time `json:"lastEventAt,omitempty"`
	Truncated        bool       `json:"truncated,omitempty"`
	CreatedAt        time.Time  `json:"createdAt"`
	UpdatedAt        time.Time  `json:"updatedAt"`
	// ReplyCommand is an optional argv (no shell) that receives each completed public agent
	// reply in this source's topics as a JSON document on stdin. Empty disables reply forwarding.
	ReplyCommand []string `json:"replyCommand,omitempty"`
}

// IngressSourceSecret holds server-only credentials alongside the public IngressSource view.
type IngressSourceSecret struct {
	IngressSource
	TokenHash  string `json:"-"`
	HMACSecret string `json:"-"`
}

// EventReceipt records idempotency deduplication and wake rate-limit history for ingested events.
type EventReceipt struct {
	SourceID       string    `json:"sourceId"`
	IdempotencyKey string    `json:"idempotencyKey"`
	TopicID        string    `json:"topicId"`
	MessageID      string    `json:"messageId"`
	Action         string    `json:"action"`
	Woke           bool      `json:"woke"`
	CreatedAt      time.Time `json:"createdAt"`
}

const (
	AgentProfileSummaryMaxRunes     = 40
	AgentProfileStrengthsMaxRunes   = 160
	AgentProfileCautionsMaxRunes    = 160
	AgentProfilePersonalityMaxRunes = 120
	AgentProfileMomentsMaxRunes     = 240
	AgentProfileMaxSources          = 6
	AgentProfileHistoryLimit        = 10
)

// ProfileFieldKeys are the five free-text fields that may be pinned against
// automatic agent rewrites or cleared by compaction.
var ProfileFieldKeys = []string{"summary", "strengths", "cautions", "personality", "moments"}

// AgentProfile stores a member's evolving collaboration & personality profile ("猫猫画像").
// All text fields start empty so agents never fabricate traits before real evidence.
type AgentProfile struct {
	Summary      string            `json:"summary"`
	Strengths    string            `json:"strengths"`
	Cautions     string            `json:"cautions"`
	Personality  string            `json:"personality,omitempty"`
	Moments      string            `json:"moments,omitempty"`
	AutoUpdate   bool              `json:"autoUpdate"`
	AutoSourced  bool              `json:"-"`
	Sources      []string          `json:"sources"`
	UpdatedAt    string            `json:"updatedAt,omitempty"`
	Version      int64             `json:"version"`
	PinnedFields []string          `json:"pinnedFields,omitempty"`
	History      []ProfileSnapshot `json:"-"`
}

// AgentProfilePatch selectively updates a member's collaboration & personality profile.
type AgentProfilePatch struct {
	Summary         *string   `json:"summary,omitempty"`
	Strengths       *string   `json:"strengths,omitempty"`
	Cautions        *string   `json:"cautions,omitempty"`
	Personality     *string   `json:"personality,omitempty"`
	Moments         *string   `json:"moments,omitempty"`
	AutoUpdate      *bool     `json:"autoUpdate,omitempty"`
	Sources         *[]string `json:"sources,omitempty"`
	PinnedFields    *[]string `json:"pinnedFields,omitempty"`
	ExpectedVersion *int64    `json:"expectedVersion,omitempty"`
	Clear           bool      `json:"clear,omitempty"`
	ByAgent         bool      `json:"byAgent,omitempty"`
}

type Agent struct {
	ID                       string       `json:"id"`
	Name                     string       `json:"name"`
	DisplayName              string       `json:"displayName"`
	CustomName               bool         `json:"customName"`
	Avatar                   string       `json:"avatar"`
	Color                    string       `json:"color"`
	Adapter                  string       `json:"adapter"` // claude | codex | antigravity | pi | kimi | opencode | deepseek | grok | devin | gemini | mock
	AccountID                string       `json:"accountId"`
	Model                    string       `json:"model"`
	ReasoningEffort          string       `json:"reasoningEffort"`
	CodexServiceTier         string       `json:"codexServiceTier,omitempty"`
	Aliases                  []string     `json:"aliases"`
	Profile                  AgentProfile `json:"profile"`
	Available                bool         `json:"available"`
	RuntimeUnavailable       bool         `json:"runtimeUnavailable,omitempty"`
	RuntimeUnavailableReason string       `json:"runtimeUnavailableReason,omitempty"`
	QuotaExhausted           bool         `json:"quotaExhausted,omitempty"`
	QuotaResetAt             *time.Time   `json:"quotaResetAt,omitempty"`
	QuotaExhaustedReason     string       `json:"quotaExhaustedReason,omitempty"`
	SortOrder                int          `json:"sortOrder"`
	Truncated                bool         `json:"truncated,omitempty"`
	CreatedAt                time.Time    `json:"createdAt"`
	UpdatedAt                time.Time    `json:"updatedAt"`
}

// CatGroupWakePolicy governs who may directly @-wake local cats in a cat group.
type CatGroupWakePolicy string

const (
	GroupWakeAll     CatGroupWakePolicy = "all"
	GroupWakeFriends CatGroupWakePolicy = "friends"
	GroupWakeConfirm CatGroupWakePolicy = "confirm"

	// CatGroupModeMulti marks an explicitly created (or demoted) multi-person cat group in CatGroup.DirectPeerID
	// so it can never be mistaken for a legacy unnamed 1:1 direct friend room regardless of its name.
	CatGroupModeMulti = "-"
)

// CatGroupCat describes one cat exposed by a member inside a cat group.
type CatGroupCat struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Color   string `json:"color,omitempty"`
	Avatar  string `json:"avatar,omitempty"`
	Adapter string `json:"adapter,omitempty"`
	Model   string `json:"model,omitempty"`
}

// CatGroup represents local metadata and sync state for one ownerless E2EE cat group.
type CatGroup struct {
	ID            string             `json:"id"`
	TopicID       string             `json:"topicId"`
	HubURL        string             `json:"hubUrl"`
	Name          string             `json:"name"`
	RoomKeyB64    string             `json:"-"` // never exposed in public JSON
	Epoch         int                `json:"epoch"`
	LastSyncedSeq int64              `json:"lastSyncedSeq"`
	MyCatIDs      []string           `json:"myCatIds"`
	WakePolicy    CatGroupWakePolicy `json:"wakePolicy"`
	DirectPeerID  string             `json:"directPeerId,omitempty"`
	CreatedAt     time.Time          `json:"createdAt"`
	UpdatedAt     time.Time          `json:"updatedAt"`
}

// CatGroupMember represents one member device inside a cat group.
type CatGroupMember struct {
	GroupID       string        `json:"groupId"`
	DeviceID      string        `json:"deviceId"`
	SignPub       string        `json:"signPub,omitempty"`
	DisplayName   string        `json:"displayName"`
	Avatar        string        `json:"avatar,omitempty"`
	ReplaceAvatar bool          `json:"-"`
	Cats          []CatGroupCat `json:"cats"`
	ReplaceCats   bool          `json:"-"`
	Online        bool          `json:"online"`
	JoinedAt      time.Time     `json:"joinedAt"`
}

// HasContent reports whether any descriptive text field in the profile is populated.
func (p AgentProfile) HasContent() bool {
	return strings.TrimSpace(p.Summary) != "" ||
		strings.TrimSpace(p.Strengths) != "" ||
		strings.TrimSpace(p.Cautions) != "" ||
		strings.TrimSpace(p.Personality) != "" ||
		strings.TrimSpace(p.Moments) != ""
}

// IsCallable reports whether this member is both enabled by the user and ready at runtime
// (CLI installed and credentials/subscription not known to be missing or invalid).
func (a Agent) IsCallable() bool {
	return a.Available && !a.RuntimeUnavailable
}
