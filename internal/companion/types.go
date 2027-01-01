package companion

import (
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	AllAgentsToken               = "*"
	DefaultIntervalHours         = 4
	DefaultMaxProactivePerDay    = 2
	DefaultCooldownHours         = 4
	DefaultMaxChars              = 160
	MinMaxChars                  = 60
	MaxMaxChars                  = 1200
	MaxMemoryHistory             = 10
	DefaultGreetingTTLHours      = 12
	MaxGreetingTTLHours          = 7 * 24
	MaxGreetingRunes             = 40
	MaxCaptureCount              = 200
	SnapshotCaptureLimit         = 30
	MaxCaptureURLBytes           = 2048
	MaxCaptureSelectionRunes     = 4000
	MaxCaptureExcerptRunes       = 8000
	CaptureBatchLimit            = 12
	MaxExternalCLISessionsPerRun = 6
	MaxIgnoredExternalSessionIDs = 32
)

// DraftGreeting is an optional, time-bounded welcome line displayed on the
// New Topic draft canvas and updated by cats via `clowder companion greeting`.
type DraftGreeting struct {
	Text      string `json:"text"`
	AgentID   string `json:"agentId,omitempty"`
	AgentName string `json:"agentName,omitempty"`
	UpdatedAt string `json:"updatedAt"`
	ExpiresAt string `json:"expiresAt,omitempty"`
}

// SetGreetingInput sets or refreshes the New Topic draft greeting.
type SetGreetingInput struct {
	Text    string `json:"text"`
	AgentID string `json:"agentId,omitempty"`
	TTL     string `json:"ttl,omitempty"` // Relative offset (e.g. "6h", "12h", "1d") or RFC3339 timestamp.
}

// Config persists the main-cat companion identity, organizer cadence, proactive gate state,
// and incremental scan watermark under <dataDir>/companion/config.json.
type Config struct {
	MainAgentID                  string         `json:"mainAgentId"`
	TopicID                      string         `json:"topicId"`
	AutoOrganize                 bool           `json:"autoOrganize"`
	ScanExternalCLI              *bool          `json:"scanExternalCli,omitempty"`
	IntervalHours                int            `json:"intervalHours"`
	MaxProactivePerDay           int            `json:"maxProactivePerDay"`
	ProactiveCooldownHours       int            `json:"proactiveCooldownHours"`
	LastOrganizedAt              string         `json:"lastOrganizedAt,omitempty"`
	LastScannedCreatedAt         string         `json:"lastScannedCreatedAt,omitempty"`
	LastExternalCLIScannedAt     string         `json:"lastExternalCliScannedAt,omitempty"`
	IgnoredExternalCLISessionIDs []string       `json:"ignoredExternalCliSessionIds,omitempty"`
	LastOrganizeSummary          string         `json:"lastOrganizeSummary,omitempty"`
	LastOrganizeError            string         `json:"lastOrganizeError,omitempty"`
	LastOrganizeErrorDetail      string         `json:"lastOrganizeErrorDetail,omitempty"`
	ProactiveDay                 string         `json:"proactiveDay,omitempty"`
	ProactiveSentToday           int            `json:"proactiveSentToday"`
	LastProactiveAt              string         `json:"lastProactiveAt,omitempty"`
	RecentlyUpdatedIDs           []string       `json:"recentlyUpdatedIds"`
	SeededPresetIDs              []string       `json:"seededPresetIds,omitempty"`
	Greeting                     *DraftGreeting `json:"greeting,omitempty"`
}

// ScanExternalCLIEnabled reports whether background organization should include
// incremental summaries from local non-Clowder CLI sessions (default true).
func (c Config) ScanExternalCLIEnabled() bool {
	if c.ScanExternalCLI == nil {
		return true
	}
	return *c.ScanExternalCLI
}

// MemorySnapshot stores one immutable content revision for a living memory item.
// It intentionally excludes permissions, lock/pin flags, sync flags, and nested history.
type MemorySnapshot struct {
	Version int64    `json:"version"`
	SavedAt string   `json:"savedAt"`
	Reason  string   `json:"reason,omitempty"`
	Source  string   `json:"source,omitempty"`
	Content string   `json:"content"`
	Sources []string `json:"sources,omitempty"`
}

// MemoryHistoryView is returned only by the dedicated history endpoint.
type MemoryHistoryView struct {
	ID      string           `json:"id"`
	Version int64            `json:"version"`
	Pinned  bool             `json:"pinned"`
	History []MemorySnapshot `json:"history"`
}

// Memory represents one structured living memory item maintained by the main cat
// (or manually edited by the user) with explicit per-agent visibility.
type Memory struct {
	ID            string           `json:"id"`
	Title         string           `json:"title"`
	Prompt        string           `json:"prompt"`
	MaxChars      int              `json:"maxChars"`
	VisibleAgents []string         `json:"visibleAgents"` // ["*"] means all agents, or explicit agent IDs
	AutoUpdate    bool             `json:"autoUpdate"`
	SyncCLI       bool             `json:"syncCli"`
	Pinned        bool             `json:"pinned,omitempty"`
	Version       int64            `json:"version"`
	Content       string           `json:"content"`
	Sources       []string         `json:"sources"`
	Source        string           `json:"source,omitempty"`
	History       []MemorySnapshot `json:"history,omitempty"`
	UpdatedAt     string           `json:"updatedAt,omitempty"`
	SortOrder     int              `json:"sortOrder"`
	Truncated     bool             `json:"truncated,omitempty"`
}

// OpenLoop represents an unresolved personal follow-up ("挂念") tracked by the main cat.
type OpenLoop struct {
	ID               string `json:"id"`
	Title            string `json:"title"`
	Desc             string `json:"desc"`
	WhenLabel        string `json:"whenLabel"`
	DueAt            string `json:"dueAt,omitempty"`
	Status           string `json:"status"` // pending | done
	SourceMemoryID   string `json:"sourceMemoryId,omitempty"`
	SourceTopicID    string `json:"sourceTopicId,omitempty"`
	SourceTopicTitle string `json:"sourceTopicTitle,omitempty"`
	CreatedAt        string `json:"createdAt"`
	UpdatedAt        string `json:"updatedAt"`
	Truncated        bool   `json:"truncated,omitempty"`
}

// Capture stores one external reading, selection, or quick note dropped in for
// silent background digestion. Captures are untrusted external materials: reading
// or clipping something never implies user endorsement or execution authorization.
type Capture struct {
	ID         string `json:"id"`
	Kind       string `json:"kind"`   // page | selection | note
	Source     string `json:"source"` // browser-ext | browser-embedded | cli | api
	URL        string `json:"url,omitempty"`
	Title      string `json:"title,omitempty"`
	Selection  string `json:"selection,omitempty"`
	Excerpt    string `json:"excerpt,omitempty"`
	Note       string `json:"note,omitempty"`
	Status     string `json:"status"` // pending | digested
	CreatedAt  string `json:"createdAt"`
	DigestedAt string `json:"digestedAt,omitempty"`
	Truncated  bool   `json:"truncated,omitempty"`
}

// CreateCaptureInput creates one external material capture.
type CreateCaptureInput struct {
	Kind      string `json:"kind,omitempty"`
	Source    string `json:"source,omitempty"`
	URL       string `json:"url,omitempty"`
	Title     string `json:"title,omitempty"`
	Selection string `json:"selection,omitempty"`
	Excerpt   string `json:"excerpt,omitempty"`
	Note      string `json:"note,omitempty"`
}

// ExternalCLISessionSummary is a compact digest of one local non-Clowder CLI session.
type ExternalCLISessionSummary struct {
	Source               string
	SessionID            string
	Ref                  string
	Cwd                  string
	TotalTurns           int
	Timestamp            time.Time
	UserSnippets         []string
	LastAssistantSnippet string
}

// Snapshot is the unified JSON view exposed by GET /api/v1/companion and SSE updates.
// Capture bodies are intentionally excluded from the general snapshot so paired remote
// clients and global SSE broadcasts only see the pending count, never raw web clips.
type Snapshot struct {
	Config          Config     `json:"config"`
	Organizing      bool       `json:"organizing"`
	Memories        []Memory   `json:"memories"`
	Loops           []OpenLoop `json:"loops"`
	PendingCaptures int        `json:"pendingCaptures"`
}

// UpdateConfigInput selectively updates companion config fields.
type UpdateConfigInput struct {
	MainAgentID            *string `json:"mainAgentId,omitempty"`
	AutoOrganize           *bool   `json:"autoOrganize,omitempty"`
	ScanExternalCLI        *bool   `json:"scanExternalCli,omitempty"`
	IntervalHours          *int    `json:"intervalHours,omitempty"`
	MaxProactivePerDay     *int    `json:"maxProactivePerDay,omitempty"`
	ProactiveCooldownHours *int    `json:"proactiveCooldownHours,omitempty"`
}

// CreateMemoryInput creates a new custom living memory item.
type CreateMemoryInput struct {
	Title         string   `json:"title"`
	Prompt        string   `json:"prompt"`
	MaxChars      int      `json:"maxChars"`
	VisibleAgents []string `json:"visibleAgents"`
	AutoUpdate    *bool    `json:"autoUpdate,omitempty"`
	SyncCLI       *bool    `json:"syncCli,omitempty"`
	Content       string   `json:"content,omitempty"`
	Sources       []string `json:"sources,omitempty"`
}

// UpdateMemoryInput selectively updates a living memory item.
type UpdateMemoryInput struct {
	Title           *string   `json:"title,omitempty"`
	Prompt          *string   `json:"prompt,omitempty"`
	MaxChars        *int      `json:"maxChars,omitempty"`
	VisibleAgents   *[]string `json:"visibleAgents,omitempty"`
	AutoUpdate      *bool     `json:"autoUpdate,omitempty"`
	SyncCLI         *bool     `json:"syncCli,omitempty"`
	Pinned          *bool     `json:"pinned,omitempty"`
	ExpectedVersion *int64    `json:"expectedVersion,omitempty"`
	Content         *string   `json:"content,omitempty"`
	Sources         *[]string `json:"sources,omitempty"`
	ByAgent         bool      `json:"-"`
}

// RestoreMemoryInput restores a living memory's content and sources from a saved snapshot.
// Both SnapshotVersion and ExpectedVersion are required; force override is disallowed.
type RestoreMemoryInput struct {
	SnapshotVersion *int64 `json:"snapshotVersion"`
	ExpectedVersion *int64 `json:"expectedVersion"`
	ByAgent         bool   `json:"byAgent,omitempty"`
}

// CreateLoopInput creates a new open loop ("挂念").
type CreateLoopInput struct {
	Title            string `json:"title"`
	Desc             string `json:"desc,omitempty"`
	WhenLabel        string `json:"whenLabel,omitempty"`
	DueAt            string `json:"dueAt,omitempty"`
	SourceMemoryID   string `json:"sourceMemoryId,omitempty"`
	SourceTopicID    string `json:"sourceTopicId,omitempty"`
	SourceTopicTitle string `json:"sourceTopicTitle,omitempty"`
}

// UpdateLoopInput selectively updates an open loop.
type UpdateLoopInput struct {
	Title            *string `json:"title,omitempty"`
	Desc             *string `json:"desc,omitempty"`
	WhenLabel        *string `json:"whenLabel,omitempty"`
	DueAt            *string `json:"dueAt,omitempty"`
	Status           *string `json:"status,omitempty"`
	SourceTopicID    *string `json:"sourceTopicId,omitempty"`
	SourceTopicTitle *string `json:"sourceTopicTitle,omitempty"`
}

// SayResult summarizes the outcome of a proactive say request.
type SayResult struct {
	Sent       bool   `json:"sent"`
	Gated      bool   `json:"gated,omitempty"`
	GateReason string `json:"gateReason,omitempty"`
	TopicID    string `json:"topicId,omitempty"`
	MessageID  string `json:"messageId,omitempty"`
}

// OrganizeResult summarizes one organize pass.
type OrganizeResult struct {
	Ran                bool     `json:"ran"`
	Skipped            bool     `json:"skipped,omitempty"`
	SkipReason         string   `json:"skipReason,omitempty"`
	ScannedTopics      int      `json:"scannedTopics"`
	ScannedMsgs        int      `json:"scannedMessages"`
	DigestedCaptures   int      `json:"digestedCaptures,omitempty"`
	ScannedExternalCLI int      `json:"scannedExternalCli,omitempty"`
	UpdatedIDs         []string `json:"updatedIds"`
	UpdatedProfileIDs  []string `json:"updatedProfileIds,omitempty"`
	LoopsAdded         int      `json:"loopsAdded,omitempty"`
	LoopsUpdated       int      `json:"loopsUpdated,omitempty"`
	LoopsClosed        int      `json:"loopsClosed,omitempty"`
	HasMore            bool     `json:"hasMore,omitempty"`
	ProactiveSent      bool     `json:"proactiveSent"`
	Summary            string   `json:"summary"`
	Error              string   `json:"error,omitempty"`
}

// DefaultDirForDB returns the companion directory sibling to the Clowder SQLite DB file.
func DefaultDirForDB(dbPath string) string {
	if strings.TrimSpace(dbPath) == "" {
		home, _ := os.UserHomeDir()
		return filepath.Join(home, ".clowder-l", "companion")
	}
	return filepath.Join(filepath.Dir(filepath.Clean(dbPath)), "companion")
}
