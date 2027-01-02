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

	// SystemTopicExternalKeyPrefix namespaces all host-managed internal topics
	// (companion daily, friend 1v1/thread, cat group, owned device, v1 migration).
	SystemTopicExternalKeyPrefix = "clowder:"

	// CompanionTopicExternalKey uniquely identifies the singleton main-cat daily companion topic.
	CompanionTopicExternalKey = "clowder:companion:daily"

	// FriendTopicExternalKeyPrefix namespaces per-friend dedicated 1v1 direct chat topics.
	FriendTopicExternalKeyPrefix = "clowder:friend:"
	// FriendThreadTopicExternalKeyPrefix namespaces per-thread incoming cat-to-cat collaboration topics.
	FriendThreadTopicExternalKeyPrefix = "clowder:friend-thread:"
	// GroupTopicExternalKeyPrefix namespaces per-group conversation topics.
	GroupTopicExternalKeyPrefix = "clowder:group:"
	// DeviceTopicExternalKeyPrefix namespaces same-sovereignty owned-device dispatch topics.
	DeviceTopicExternalKeyPrefix = "clowder:device:"
)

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
	LastMessagePreview  string            `json:"lastMessagePreview,omitempty"`
	LastMessageSender   string            `json:"lastMessageSender,omitempty"`
	AttentionMessageID  string            `json:"attentionMessageId,omitempty"`
	AttentionAgentID    string            `json:"attentionAgentId,omitempty"`
	AttentionAt         *time.Time        `json:"attentionAt,omitempty"`
	LastReadSeq         int64             `json:"lastReadSeq"`
	UnreadCount         int               `json:"unreadCount"`
	Rev                 int64             `json:"rev,omitempty"`
	LeadAgentID         string            `json:"leadAgentId"`
	EndlessMode         bool              `json:"endlessMode"`
	EndlessRounds       int               `json:"endlessRounds"`
	EndlessGoal         string            `json:"endlessGoal,omitempty"`
	EndlessGoalSource   string            `json:"endlessGoalSource,omitempty"`
	FreshLoopMode       bool              `json:"freshLoopMode"`
	FreshLoopRounds     int               `json:"freshLoopRounds"`
	FreshLoopPrompt     string            `json:"freshLoopPrompt,omitempty"`
	FreshLoopUserSeq    int64             `json:"-"`
	Projects            []Project         `json:"projects"`
	IsSubtopic          bool              `json:"isSubtopic,omitempty"`
	SourceTopicID       string            `json:"sourceTopicId,omitempty"`
	SourceMessageID     string            `json:"sourceMessageId,omitempty"`
	SpawnDepth          int               `json:"spawnDepth,omitempty"`
	ReturnTopicID       string            `json:"returnTopicId,omitempty"`
	ReturnAgentID       string            `json:"returnAgentId,omitempty"`
	PreferredAgentIDs   []string          `json:"preferredAgentIds"`
	AgentEfforts        map[string]string `json:"agentEfforts"`
	ParticipantAgentIDs []string          `json:"participantAgentIds"`
	ActiveAgentIDs      []string          `json:"activeAgentIds,omitempty"`
	CrossTopicDMWorking bool              `json:"crossTopicDmWorking,omitempty"`
	Pinned              bool              `json:"pinned"`
	Muted               bool              `json:"muted"`
	SortOrder           int64             `json:"sortOrder"`
	Archived            bool              `json:"archived"`
	ArchivedAt          *time.Time        `json:"archivedAt,omitempty"`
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
	Quote           *MessageQuote   `json:"quote,omitempty"`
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
	Count        int         `json:"count,omitempty"`
	Timestamp    time.Time   `json:"timestamp"`
}

// Attachment represents a file or image attached to a message.
type Attachment struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	MimeType  string `json:"mimeType"`
	Size      int64  `json:"size"`
	Path      string `json:"path,omitempty"`
	IsImage   bool   `json:"isImage,omitempty"`
	IsSticker bool   `json:"isSticker,omitempty"`
	IsText    bool   `json:"isText,omitempty"`
	Lines     int    `json:"lines,omitempty"`
	URL       string `json:"url,omitempty"`
}

// MessageQuote captures a lightweight, cross-host-safe reference to a quoted message.
type MessageQuote struct {
	MessageID      string `json:"messageId,omitempty"`      // local message ID (normal topics / resolved local jump target)
	GroupMsgID     string `json:"groupMsgId,omitempty"`     // global E2EE room msgId ("gm_...")
	Seq            int64  `json:"seq,omitempty"`            // local topic seq or group hub seq
	SenderKind     string `json:"senderKind,omitempty"`     // "human" | "cat" | "agent" | "system" | "event" | "schedule"
	SenderDeviceID string `json:"senderDeviceId,omitempty"` // group peer deviceId for live name/avatar lookup
	SenderName     string `json:"senderName,omitempty"`     // speaker or owner display name
	CatName        string `json:"catName,omitempty"`        // cat name when senderKind == "cat"
	Snippet        string `json:"snippet,omitempty"`        // compact preview (<= 240 runes)
	AttKind        string `json:"attKind,omitempty"`        // "image" | "sticker" | "file"
}

func trimQuoteField(s string, maxRunes int) string {
	s = strings.TrimSpace(strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || r == '\t' {
			return ' '
		}
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, s))
	if s == "" || maxRunes <= 0 {
		return s
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return strings.TrimSpace(string(runes[:maxRunes])) + "…"
}

// SanitizeMessageQuote bounds and normalizes a MessageQuote so untrusted peers or malformed
// clients cannot bloat SQLite rows or inject control characters. Returns nil if empty.
func SanitizeMessageQuote(q *MessageQuote) *MessageQuote {
	if q == nil {
		return nil
	}
	out := &MessageQuote{
		MessageID:      trimQuoteField(q.MessageID, 128),
		GroupMsgID:     trimQuoteField(q.GroupMsgID, 64),
		Seq:            q.Seq,
		SenderKind:     strings.ToLower(trimQuoteField(q.SenderKind, 16)),
		SenderDeviceID: trimQuoteField(q.SenderDeviceID, 64),
		SenderName:     trimQuoteField(q.SenderName, 48),
		CatName:        trimQuoteField(q.CatName, 48),
		Snippet:        trimQuoteField(q.Snippet, 240),
		AttKind:        strings.ToLower(trimQuoteField(q.AttKind, 16)),
	}
	if out.Seq < 0 {
		out.Seq = 0
	}
	switch out.SenderKind {
	case "", "human", "cat", "agent", "system", "event", "schedule":
	default:
		out.SenderKind = ""
	}
	switch out.AttKind {
	case "", "image", "sticker", "file":
	default:
		out.AttKind = ""
	}
	if out.MessageID == "" && out.GroupMsgID == "" && out.Seq == 0 && out.Snippet == "" && out.AttKind == "" {
		return nil
	}
	return out
}

// StripLocalQuoteID returns a sanitized copy safe for cross-host wire transmission (no local UUID).
func StripLocalQuoteID(q *MessageQuote) *MessageQuote {
	clean := SanitizeMessageQuote(q)
	if clean == nil {
		return nil
	}
	clean.MessageID = ""
	if clean.GroupMsgID == "" && clean.Seq == 0 && clean.Snippet == "" && clean.AttKind == "" {
		return nil
	}
	return clean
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
	Quote             *MessageQuote   `json:"quote,omitempty"`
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
	TopicID         string      `json:"topicId"`
	AgentID         string      `json:"agentId"`
	CLISessionID    string      `json:"cliSessionId"`
	LastSeenSeq     int64       `json:"lastSeenSeq"`
	LastContextHash string      `json:"lastContextHash,omitempty"`
	LastEffort      string      `json:"lastEffort,omitempty"`
	Route           *AgentRoute `json:"route,omitempty"`
	UpdatedAt       time.Time   `json:"updatedAt"`
}

// FriendTopicExternalKey returns the canonical external key for a friend's dedicated 1v1 direct chat topic.
func FriendTopicExternalKey(deviceID string) string {
	return FriendTopicExternalKeyPrefix + strings.TrimSpace(deviceID)
}

// IsFriendTopicExternalKey reports whether externalKey belongs to a friend's 1v1 direct chat topic.
func IsFriendTopicExternalKey(externalKey string) bool {
	return strings.HasPrefix(strings.TrimSpace(externalKey), FriendTopicExternalKeyPrefix)
}

// FriendDeviceIDFromExternalKey extracts the peer device ID from a friend 1v1 direct chat externalKey.
func FriendDeviceIDFromExternalKey(externalKey string) string {
	k := strings.TrimSpace(externalKey)
	if !strings.HasPrefix(k, FriendTopicExternalKeyPrefix) {
		return ""
	}
	return strings.TrimSpace(strings.TrimPrefix(k, FriendTopicExternalKeyPrefix))
}

// FriendThreadTopicExternalKey returns the canonical external key for an incoming cat-to-cat thread topic.
func FriendThreadTopicExternalKey(deviceID, threadID string) string {
	return FriendThreadTopicExternalKeyPrefix + strings.TrimSpace(deviceID) + ":" + strings.TrimSpace(threadID)
}

// IsFriendThreadTopicExternalKey reports whether externalKey belongs to an incoming cat-to-cat thread topic.
func IsFriendThreadTopicExternalKey(externalKey string) bool {
	return strings.HasPrefix(strings.TrimSpace(externalKey), FriendThreadTopicExternalKeyPrefix)
}

// ParseFriendThreadExternalKey extracts (deviceID, threadID) from a friend-thread topic externalKey.
func ParseFriendThreadExternalKey(externalKey string) (deviceID, threadID string, ok bool) {
	k := strings.TrimSpace(externalKey)
	if !strings.HasPrefix(k, FriendThreadTopicExternalKeyPrefix) {
		return "", "", false
	}
	rest := strings.TrimPrefix(k, FriendThreadTopicExternalKeyPrefix)
	dev, tid, found := strings.Cut(rest, ":")
	dev = strings.TrimSpace(dev)
	tid = strings.TrimSpace(tid)
	if !found || dev == "" || tid == "" {
		return "", "", false
	}
	return dev, tid, true
}

// GroupTopicExternalKey returns the canonical external key for a cat group's conversation topic.
func GroupTopicExternalKey(groupID string) string {
	return GroupTopicExternalKeyPrefix + strings.TrimSpace(groupID)
}

// IsGroupTopicExternalKey reports whether externalKey belongs to a cat-group topic.
func IsGroupTopicExternalKey(externalKey string) bool {
	return strings.HasPrefix(strings.TrimSpace(externalKey), GroupTopicExternalKeyPrefix)
}

// DeviceTopicExternalKey returns the canonical external key for a same-sovereignty owned-device topic.
func DeviceTopicExternalKey(deviceID string) string {
	return DeviceTopicExternalKeyPrefix + strings.TrimSpace(deviceID)
}

// IsDeviceTopicExternalKey reports whether externalKey belongs to an owned-device dispatch topic.
func IsDeviceTopicExternalKey(externalKey string) bool {
	return strings.HasPrefix(strings.TrimSpace(externalKey), DeviceTopicExternalKeyPrefix)
}

// PluginExternalTopicKeyPrefix marks external channel/group topics managed by
// a host extension plugin (e.g. "plugin:<pluginId>:group:<roomId>").
const PluginExternalTopicKeyPrefix = "plugin:"

// IsExternalPluginTopicKey reports whether externalKey belongs to a plugin-bridged
// external channel or group topic.
func IsExternalPluginTopicKey(externalKey string) bool {
	return strings.HasPrefix(strings.TrimSpace(externalKey), PluginExternalTopicKeyPrefix)
}

// IsExternalPeerTopicKey reports whether externalKey belongs to a cross-machine
// cat-friend, cat-friend thread, or cat-group topic that receives external peer input.
func IsExternalPeerTopicKey(externalKey string) bool {
	return IsFriendTopicExternalKey(externalKey) || IsFriendThreadTopicExternalKey(externalKey) || IsGroupTopicExternalKey(externalKey)
}

// externalContextTopicKeyPrefixes is the single source of truth for external topic
// prefixes whose private owner context (companion living memories, long-term memory
// extraction, automatic self-evolution, evidence queries) must stay strictly isolated.
var externalContextTopicKeyPrefixes = []string{
	FriendTopicExternalKeyPrefix,
	FriendThreadTopicExternalKeyPrefix,
	GroupTopicExternalKeyPrefix,
	PluginExternalTopicKeyPrefix,
}

// ExternalContextTopicKeyPrefixes returns a copy of all external-context topic key prefixes.
func ExternalContextTopicKeyPrefixes() []string {
	return append([]string(nil), externalContextTopicKeyPrefixes...)
}

// IsExternalContextTopicKey reports whether private owner context (companion living
// memories, long-term memory extraction, automatic self-evolution, private teammate
// details) must be isolated from this topic.
func IsExternalContextTopicKey(externalKey string) bool {
	k := strings.TrimSpace(externalKey)
	for _, prefix := range externalContextTopicKeyPrefixes {
		if strings.HasPrefix(k, prefix) {
			return true
		}
	}
	return false
}

// IsSystemTopicExternalKey reports whether externalKey belongs to a host-owned
// internal topic namespace (companion daily, friend 1v1/thread, cat group, owned
// device, or any future clowder:* system topic).
func IsSystemTopicExternalKey(externalKey string) bool {
	k := strings.TrimSpace(externalKey)
	return strings.HasPrefix(k, SystemTopicExternalKeyPrefix) ||
		IsExternalPeerTopicKey(k) ||
		IsDeviceTopicExternalKey(k) ||
		k == CompanionTopicExternalKey
}

// IsProtectedIngressTopicKey reports whether externalKey belongs to a protected
// internal or external-bridge topic that external ingress/webhook events must never
// target or collide with (companion, friend, friend-thread, group, device, plugin).
func IsProtectedIngressTopicKey(externalKey string) bool {
	return IsSystemTopicExternalKey(externalKey) || IsExternalContextTopicKey(externalKey)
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
