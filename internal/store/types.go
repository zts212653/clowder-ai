package store

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

type SenderType string

const (
	SenderUser     SenderType = "user"
	SenderAgent    SenderType = "agent"
	SenderSystem   SenderType = "system"
	SenderEvent    SenderType = "event"
	SenderSchedule SenderType = "schedule"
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

type MessageStatus string

const (
	StatusStreaming   MessageStatus = "streaming"
	StatusComplete    MessageStatus = "complete"
	StatusError       MessageStatus = "error"
	StatusInterrupted MessageStatus = "interrupted"
)

type MessageChannel string

const (
	ChannelPublic MessageChannel = "public"
	ChannelDM     MessageChannel = "dm"
)

type PeerDirection string

const (
	PeerDirIn  PeerDirection = "in"
	PeerDirOut PeerDirection = "out"
)

// TopicStatus exposes exactly the 4 human-readable statuses from ADR 002.
type TopicStatus string

const (
	TopicIdle       TopicStatus = "idle"        // 空闲（默认安静无胶囊）
	TopicWorking    TopicStatus = "working"     // 干活中
	TopicNeedsReply TopicStatus = "needs_reply" // 等你回复（主动 @我 / 保险丝触发）
	TopicError      TopicStatus = "error"       // 出错了
)

// IsValid reports whether s is one of the 4 legal TopicStatus enum values.
func (s TopicStatus) IsValid() bool {
	switch s {
	case TopicIdle, TopicWorking, TopicNeedsReply, TopicError:
		return true
	default:
		return false
	}
}

// ValidateTopicStatus validates that s is a legal TopicStatus enum value.
func ValidateTopicStatus(s TopicStatus) error {
	if !s.IsValid() {
		return fmt.Errorf("%w %q: must be one of idle, working, needs_reply, error", ErrInvalidTopicStatus, string(s))
	}
	return nil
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

type Project struct {
	AutoGroupEnabled bool      `json:"autoGroupEnabled,omitempty"`
	TopicGroups      []string  `json:"topicGroups"`
	ID               string    `json:"id"`
	Name             string    `json:"name"`
	Path             string    `json:"path"`
	Truncated        bool      `json:"truncated,omitempty"`
	CreatedAt        time.Time `json:"createdAt"`
}

const (
	TitleSourceAuto   = "auto"
	TitleSourceAgent  = "agent"
	TitleSourceManual = "manual"

	EndlessGoalSourceAgent  = "agent"
	EndlessGoalSourceManual = "manual"

	// CompanionTopicExternalKey uniquely identifies the singleton main-cat daily companion topic.
	CompanionTopicExternalKey = "clowder:companion:daily"

	// FriendTopicExternalKeyPrefix namespaces per-friend dedicated conversation topics.
	FriendTopicExternalKeyPrefix = "clowder:friend:"
	// GroupTopicExternalKeyPrefix namespaces per-group conversation topics.
	GroupTopicExternalKeyPrefix = "clowder:group:"
)

// CatGroupWakePolicy governs who may directly @-wake local cats in a cat group.
type CatGroupWakePolicy string

const (
	GroupWakeAll     CatGroupWakePolicy = "all"
	GroupWakeFriends CatGroupWakePolicy = "friends"
	GroupWakeConfirm CatGroupWakePolicy = "confirm"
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

type TopicRelationRole string

const (
	TopicRelParent  TopicRelationRole = "parent"
	TopicRelSibling TopicRelationRole = "sibling"
	TopicRelChild   TopicRelationRole = "child"
)

// TopicRelation describes another active topic related via native parent/child lineage.
type TopicRelation struct {
	Topic Topic             `json:"topic"`
	Role  TopicRelationRole `json:"role"`
}

type Topic struct {
	GroupName           string            `json:"groupName"`
	ID                  string            `json:"id"`
	Title               string            `json:"title"`
	TitleSource         string            `json:"titleSource,omitempty"`
	ExternalKey         string            `json:"externalKey,omitempty"`
	ScheduleID          string            `json:"scheduleId,omitempty"`
	Status              TopicStatus       `json:"status"`
	StatusNote          string            `json:"statusNote"`
	NeedsReplyNote      string            `json:"needsReplyNote,omitempty"`
	AttentionMessageID  string            `json:"attentionMessageId,omitempty"`
	AttentionAgentID    string            `json:"attentionAgentId,omitempty"`
	AttentionAt         *time.Time        `json:"attentionAt,omitempty"`
	LastReadSeq         int64             `json:"lastReadSeq"`
	UnreadCount         int               `json:"unreadCount"`
	LeadAgentID         string            `json:"leadAgentId"`
	EndlessMode         bool              `json:"endlessMode"`
	EndlessRounds       int               `json:"endlessRounds"`
	EndlessGoal         string            `json:"endlessGoal,omitempty"`
	EndlessGoalSource   string            `json:"endlessGoalSource,omitempty"`
	Projects            []Project         `json:"projects"`
	SourceTopicID       string            `json:"sourceTopicId,omitempty"`
	SourceMessageID     string            `json:"sourceMessageId,omitempty"`
	SpawnDepth          int               `json:"spawnDepth,omitempty"`
	ReturnTopicID       string            `json:"returnTopicId,omitempty"`
	ReturnAgentID       string            `json:"returnAgentId,omitempty"`
	PreferredAgentIDs   []string          `json:"preferredAgentIds"`
	AgentEfforts        map[string]string `json:"agentEfforts"`
	ParticipantAgentIDs []string          `json:"participantAgentIds"`
	ActiveAgentIDs      []string          `json:"activeAgentIds,omitempty"`
	Pinned              bool              `json:"pinned"`
	SortOrder           int64             `json:"sortOrder"`
	Archived            bool              `json:"archived"`
	ArchivedAt          *time.Time        `json:"archivedAt,omitempty"`
	DMCountUsed         int               `json:"dmCountUsed"`
	Truncated           bool              `json:"truncated,omitempty"`
	CreatedAt           time.Time         `json:"createdAt"`
	UpdatedAt           time.Time         `json:"updatedAt"`
	LastActivityAt      time.Time         `json:"lastActivityAt"`
}

type QueueSourceType string

const (
	QueueSourceUser     QueueSourceType = "user"
	QueueSourceEvent    QueueSourceType = "event"
	QueueSourceSchedule QueueSourceType = "schedule"
	QueueSourceHandoff  QueueSourceType = "handoff"
	QueueSourceSystem   QueueSourceType = "system"
)

// QueueEntry represents one pending (not-yet-dispatched) delivery intent in SQLite.
// Once all PendingTargets have been dispatched to active slots, the row is deleted.
type QueueEntry struct {
	ID              string          `json:"id"`
	TopicID         string          `json:"topicId"`
	SourceType      QueueSourceType `json:"sourceType"`
	SourceMessageID string          `json:"sourceMessageId,omitempty"`
	SenderName      string          `json:"senderName,omitempty"`
	Content         string          `json:"content"`
	Attachments     []Attachment    `json:"attachments,omitempty"`
	PendingTargets  []string        `json:"pendingTargets"`
	Mode            string          `json:"mode,omitempty"`
	Critique        bool            `json:"critique,omitempty"`
	HandoffGoal     string          `json:"handoffGoal,omitempty"`
	RoutingNote     string          `json:"routingNote,omitempty"`
	HopDepth        int             `json:"hopDepth,omitempty"`
	ThenNotify      string          `json:"thenNotify,omitempty"`
	Priority        int             `json:"priority"` // 0 = normal, 1 = urgent
	ManualPosition  *int            `json:"manualPosition,omitempty"`
	CreatedAt       time.Time       `json:"createdAt"`
}

// TopicQueueState is the authoritative snapshot of a topic's pending queue.
type TopicQueueState struct {
	TopicID     string       `json:"topicId"`
	Revision    int64        `json:"revision"`
	Paused      bool         `json:"paused"`
	PauseReason string       `json:"pauseReason,omitempty"`
	Items       []QueueEntry `json:"items"`
}

type ToolImage struct {
	URL      string `json:"url"`
	Name     string `json:"name,omitempty"`
	Path     string `json:"path,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
	Size     int64  `json:"size,omitempty"`
}

type ToolEvent struct {
	ID           string      `json:"id"`
	Type         string      `json:"type"` // thinking | tool_use | tool_result | steer
	ToolName     string      `json:"toolName"`
	Input        string      `json:"input,omitempty"`
	Output       string      `json:"output,omitempty"`
	Status       string      `json:"status,omitempty"` // ok | error | pending
	ExitCode     *int        `json:"exitCode,omitempty"`
	DurationMS   int64       `json:"durationMs,omitempty"`
	TextOffset   int         `json:"textOffset,omitempty"`
	RefMessageID string      `json:"refMessageId,omitempty"`
	Images       []ToolImage `json:"images,omitempty"`
	Timestamp    time.Time   `json:"timestamp"`
}

type Usage struct {
	InputTokens      int     `json:"inputTokens,omitempty"`
	OutputTokens     int     `json:"outputTokens,omitempty"`
	CacheReadTokens  int     `json:"cacheReadTokens,omitempty"`
	CacheWriteTokens int     `json:"cacheWriteTokens,omitempty"`
	ReasoningTokens  int     `json:"reasoningTokens,omitempty"`
	CostUSD          float64 `json:"costUsd,omitempty"`
	Model            string  `json:"model,omitempty"`
	RequestedModel   string  `json:"requestedModel,omitempty"`
	ReasoningEffort  string  `json:"reasoningEffort,omitempty"`
	RequestedEffort  string  `json:"requestedEffort,omitempty"`
	EffortSource     string  `json:"effortSource,omitempty"`
	Adapter          string  `json:"adapter,omitempty"`
	Account          string  `json:"account,omitempty"`
	DurationMS       int64   `json:"durationMs,omitempty"`
	APIDurationMS    int64   `json:"apiDurationMs,omitempty"`
	ToolDurationMS   int64   `json:"toolDurationMs,omitempty"`
	TTFTMS           int64   `json:"ttftMs,omitempty"`
	ToolCalls        int     `json:"toolCalls,omitempty"`
}

// UsageCallRow is one persisted agent turn joined with topic/agent/project metadata
// for usage aggregation, ledger filtering, and heatmap computation.
type UsageCallRow struct {
	MessageID    string         `json:"messageId"`
	TopicID      string         `json:"topicId"`
	TopicTitle   string         `json:"topicTitle"`
	Channel      MessageChannel `json:"channel"`
	AgentID      string         `json:"agentId"`
	AgentName    string         `json:"agentName"`
	AgentAvatar  string         `json:"agentAvatar"`
	AgentColor   string         `json:"agentColor"`
	AgentAdapter string         `json:"agentAdapter"`
	AgentModel   string         `json:"agentModel"`
	ProjectID    string         `json:"projectId"`
	ProjectName  string         `json:"projectName"`
	Status       MessageStatus  `json:"status"`
	ErrorText    string         `json:"errorText"`
	Usage        *Usage         `json:"usage"`
	CreatedAt    time.Time      `json:"createdAt"`
}

// QuotaSnapshot records one point-in-time reading of a local subscription quota window.
type QuotaSnapshot struct {
	ID          int64      `json:"id,omitempty"`
	Provider    string     `json:"provider"`
	Account     string     `json:"account"`
	WindowName  string     `json:"windowName"`
	UsedPercent float64    `json:"usedPercent"`
	ResetsAt    *time.Time `json:"resetsAt,omitempty"`
	RecordedAt  time.Time  `json:"recordedAt"`
}

// WorkKind categorizes published deliverable works in the global library.
type WorkKind string

const (
	WorkKindHTML  WorkKind = "html"
	WorkKindImage WorkKind = "image"
	WorkKindDoc   WorkKind = "doc"
	WorkKindMedia WorkKind = "media"
)

// WorkCardRef is a compact work publication pointer embedded on a topic message.
type WorkCardRef struct {
	AgentName string   `json:"agentName,omitempty"`
	WorkID    string   `json:"workId"`
	Slug      string   `json:"slug"`
	Title     string   `json:"title"`
	Kind      WorkKind `json:"kind"`
	Version   int      `json:"version"`
	FileName  string   `json:"fileName"`
	Note      string   `json:"note,omitempty"`
	ItemCount int      `json:"itemCount,omitempty"`
}

// WorkImageItem describes one ordered member of an image gallery version.
type WorkImageItem struct {
	Name string `json:"name"`
	Mime string `json:"mime"`
	Size int64  `json:"size"`
}

// WorkVersion represents an immutable snapshot version of a published work.
type WorkVersion struct {
	ID             string          `json:"id"`
	WorkID         string          `json:"workId"`
	Version        int             `json:"version"`
	FileName       string          `json:"fileName"`
	MimeType       string          `json:"mimeType"`
	SizeBytes      int64           `json:"sizeBytes"`
	Note           string          `json:"note,omitempty"`
	Excerpt        string          `json:"excerpt,omitempty"`
	SourcePath     string          `json:"sourcePath,omitempty"`
	StorageRelPath string          `json:"-"`
	MessageID      string          `json:"messageId,omitempty"`
	AgentID        string          `json:"agentId,omitempty"`
	AgentName      string          `json:"agentName,omitempty"`
	RawURL         string          `json:"rawUrl,omitempty"`
	ItemCount      int             `json:"itemCount,omitempty"`
	Items          []WorkImageItem `json:"items,omitempty"`
	CreatedAt      time.Time       `json:"createdAt"`
}

// Work represents an explicitly published deliverable in the global works library.
type Work struct {
	ID            string        `json:"id"`
	Slug          string        `json:"slug"`
	Title         string        `json:"title"`
	Kind          WorkKind      `json:"kind"`
	TopicID       string        `json:"topicId,omitempty"`
	TopicTitle    string        `json:"topicTitle,omitempty"`
	ProjectName   string        `json:"projectName,omitempty"`
	AgentID       string        `json:"agentId,omitempty"`
	AgentName     string        `json:"agentName,omitempty"`
	LatestVersion int           `json:"latestVersion"`
	Latest        *WorkVersion  `json:"latest,omitempty"`
	Versions      []WorkVersion `json:"versions,omitempty"`
	Truncated     bool          `json:"truncated,omitempty"`
	CreatedAt     time.Time     `json:"createdAt"`
	UpdatedAt     time.Time     `json:"updatedAt"`
}

// Attachment represents a file or image attached to a message.
type Attachment struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	MimeType string `json:"mimeType"`
	Size     int64  `json:"size"`
	Path     string `json:"path,omitempty"`
	IsImage  bool   `json:"isImage,omitempty"`
	IsText   bool   `json:"isText,omitempty"`
	Lines    int    `json:"lines,omitempty"`
	URL      string `json:"url,omitempty"`
}

type Message struct {
	ID                string          `json:"id"`
	TopicID           string          `json:"topicId"`
	Seq               int64           `json:"seq"`
	Channel           MessageChannel  `json:"channel,omitempty"`
	SenderType        SenderType      `json:"senderType"`
	SenderName        string          `json:"senderName,omitempty"`
	AgentID           string          `json:"agentId,omitempty"`
	RecipientAgentID  string          `json:"recipientAgentId,omitempty"`
	PeerTopicID       string          `json:"peerTopicId,omitempty"`
	PeerTopicTitle    string          `json:"peerTopicTitle,omitempty"`
	PeerDirection     PeerDirection   `json:"peerDirection,omitempty"`
	Content           string          `json:"content"`
	Attachments       []Attachment    `json:"attachments,omitempty"`
	Thinking          string          `json:"thinking,omitempty"`
	ToolEvents        []ToolEvent     `json:"toolEvents,omitempty"`
	ToolEventsSlimmed bool            `json:"toolEventsSlimmed,omitempty"` // read-only HTTP hint when step payloads are omitted for lazy expansion
	RawToolEvents     json.RawMessage `json:"-"`                           // optional raw JSON passthrough for read-only HTTP responses
	Action            *ActionIntent   `json:"action,omitempty"`
	ApprovalID        string          `json:"approvalId,omitempty"`
	WorkRefs          []WorkCardRef   `json:"workRefs,omitempty"`
	EventMeta         *EventMeta      `json:"eventMeta,omitempty"`
	ScheduleMeta      *ScheduleMeta   `json:"scheduleMeta,omitempty"`
	RoutingNote       string          `json:"routingNote,omitempty"`
	PingReason        string          `json:"pingReason,omitempty"`
	Status            MessageStatus   `json:"status"`
	StreamRev         int64           `json:"streamRev,omitempty"`
	PreserveSeq       bool            `json:"-"`
	TriggerMessageID  string          `json:"triggerMessageId,omitempty"`
	HopDepth          int             `json:"hopDepth,omitempty"`
	Usage             *Usage          `json:"usage,omitempty"`
	ErrorText         string          `json:"errorText,omitempty"`
	CreatedAt         time.Time       `json:"createdAt"`
	UpdatedAt         time.Time       `json:"updatedAt,omitempty"`
}

type AgentSession struct {
	TopicID         string    `json:"topicId"`
	AgentID         string    `json:"agentId"`
	CLISessionID    string    `json:"cliSessionId"`
	LastSeenSeq     int64     `json:"lastSeenSeq"`
	LastContextHash string    `json:"lastContextHash,omitempty"`
	LastEffort      string    `json:"lastEffort,omitempty"`
	UpdatedAt       time.Time `json:"updatedAt"`
}

// --- Structured Approvals & Inbox ---

type ApprovalKind string

const (
	ApprovalKindDecision ApprovalKind = "decision"
	ApprovalKindAction   ApprovalKind = "action"
)

type ApprovalStatus string

const (
	ApprovalPending  ApprovalStatus = "pending"
	ApprovalApproved ApprovalStatus = "approved"
	ApprovalSteered  ApprovalStatus = "steered"
	ApprovalSkipped  ApprovalStatus = "skipped"
	ApprovalRejected ApprovalStatus = "rejected"
	ApprovalCanceled ApprovalStatus = "canceled"
)

type ApprovalExecStatus string

const (
	ApprovalExecNone      ApprovalExecStatus = "none"
	ApprovalExecSucceeded ApprovalExecStatus = "succeeded"
	ApprovalExecFailed    ApprovalExecStatus = "failed"
)

type ApprovalWakePolicy string

const (
	ApprovalWakeAlways   ApprovalWakePolicy = "always"
	ApprovalWakeOnReject ApprovalWakePolicy = "on_reject"
	ApprovalWakeNever    ApprovalWakePolicy = "never"
)

// ApprovalPreviewRow is one structured key-value row rendered inside an approval card.
type ApprovalPreviewRow struct {
	Tone  string `json:"tone,omitempty"`
	Label string `json:"label"`
	Value string `json:"value"`
	Mono  bool   `json:"mono,omitempty"`
}

// ApprovalOption is one selectable choice on a decision approval card.
type ApprovalOption struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
	Recommended bool   `json:"recommended,omitempty"`
}

// Approval is the single source of truth for both structured human decisions (`decision`)
// and server-gated side-effect proposals (`action`).
type Approval struct {
	ID              string               `json:"id"`
	TopicID         string               `json:"topicId"`
	TopicTitle      string               `json:"topicTitle,omitempty"`
	SourceMessageID string               `json:"sourceMessageId,omitempty"`
	CardMessageID   string               `json:"cardMessageId,omitempty"`
	AgentID         string               `json:"agentId,omitempty"`
	AgentName       string               `json:"agentName,omitempty"`
	Kind            ApprovalKind         `json:"kind"`
	ActionType      string               `json:"actionType"`
	ActionLabel     string               `json:"actionLabel,omitempty"`
	Title           string               `json:"title"`
	Summary         string               `json:"summary,omitempty"`
	PayloadJSON     string               `json:"payloadJson,omitempty"`
	Preview         []ApprovalPreviewRow `json:"preview,omitempty"`
	Options         []ApprovalOption     `json:"options,omitempty"`
	AllowNote       bool                 `json:"allowNote"`
	Status          ApprovalStatus       `json:"status"`
	ChosenOption    string               `json:"chosenOption,omitempty"`
	DecisionReason  string               `json:"decisionReason,omitempty"`
	DecidedBy       string               `json:"decidedBy,omitempty"`
	DecidedAt       *time.Time           `json:"decidedAt,omitempty"`
	ExecStatus      ApprovalExecStatus   `json:"execStatus"`
	ExecResultJSON  string               `json:"execResultJson,omitempty"`
	ExecSummary     string               `json:"execSummary,omitempty"`
	ExecError       string               `json:"execError,omitempty"`
	WakePolicy      ApprovalWakePolicy   `json:"wakePolicy"`
	Truncated       bool                 `json:"truncated,omitempty"`
	CreatedAt       time.Time            `json:"createdAt"`
	UpdatedAt       time.Time            `json:"updatedAt"`
}

// ApprovalFilter constrains ListApprovals queries.
type ApprovalFilter struct {
	TopicID string
	Status  string // "", "pending", "handled", or an exact ApprovalStatus
	Kind    ApprovalKind
	Limit   int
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

// FriendTopicExternalKey returns the canonical external key for a friend's dedicated topic.
func FriendTopicExternalKey(deviceID string) string {
	return FriendTopicExternalKeyPrefix + strings.TrimSpace(deviceID)
}

// IsFriendTopicExternalKey reports whether externalKey belongs to a cat-friend dedicated topic.
func IsFriendTopicExternalKey(externalKey string) bool {
	return strings.HasPrefix(strings.TrimSpace(externalKey), FriendTopicExternalKeyPrefix)
}

// GroupTopicExternalKey returns the canonical external key for a cat group's conversation topic.
func GroupTopicExternalKey(groupID string) string {
	return GroupTopicExternalKeyPrefix + strings.TrimSpace(groupID)
}

// IsGroupTopicExternalKey reports whether externalKey belongs to a cat-group topic.
func IsGroupTopicExternalKey(externalKey string) bool {
	return strings.HasPrefix(strings.TrimSpace(externalKey), GroupTopicExternalKeyPrefix)
}

// GroupIDFromExternalKey extracts the group ID from a group topic's externalKey.
func GroupIDFromExternalKey(externalKey string) string {
	k := strings.TrimSpace(externalKey)
	if !strings.HasPrefix(k, GroupTopicExternalKeyPrefix) {
		return ""
	}
	return strings.TrimSpace(strings.TrimPrefix(k, GroupTopicExternalKeyPrefix))
}

// CanRecall reports whether the entry has not yet been materialized into the public
// message timeline and can therefore be cleanly recalled back into the composer.
func (e QueueEntry) CanRecall() bool {
	return e.SourceType == QueueSourceUser && e.SourceMessageID == ""
}

func marshalJSON(v any, fallback string) string {
	if v == nil {
		return fallback
	}
	b, err := json.Marshal(v)
	if err != nil {
		return fallback
	}
	return string(b)
}

func unmarshalJSON[T any](raw string, dst *T) {
	if raw == "" {
		return
	}
	_ = json.Unmarshal([]byte(raw), dst)
}
