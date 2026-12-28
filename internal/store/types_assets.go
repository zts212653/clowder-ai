package store

import "time"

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

// --- Structured Approvals & Inbox ---

type ApprovalKind string

const (
	ApprovalKindDecision ApprovalKind = "decision"
	ApprovalKindAction   ApprovalKind = "action"
)

type ApprovalStatus string

const (
	ApprovalDeferred ApprovalStatus = "deferred"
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
	// ExecErrorCode is a machine-readable failure class (e.g. "version_conflict") written next
	// to ExecError when an approved action fails. It lets the server decide whether the card is
	// reopenable without parsing the human-readable ExecError. Internal: never serialized; clients
	// read the derived Reopenable flag instead.
	ExecErrorCode string `json:"-"`
	// Reopenable is derived by the server (see Approval.IsReopenable) and tells clients whether
	// they may offer "review latest & re-confirm" for this approved-but-failed card. Always
	// serialized (including false) so clients never have to infer it from execStatus/execError.
	Reopenable bool               `json:"reopenable"`
	WakePolicy ApprovalWakePolicy `json:"wakePolicy"`
	Truncated  bool               `json:"truncated,omitempty"`
	CreatedAt  time.Time          `json:"createdAt"`
	UpdatedAt  time.Time          `json:"updatedAt"`
}

// ApprovalFilter constrains ListApprovals queries.
type ApprovalFilter struct {
	TopicID string
	Status  string // "", "pending", "handled", or an exact ApprovalStatus
	Kind    ApprovalKind
	Limit   int
}
