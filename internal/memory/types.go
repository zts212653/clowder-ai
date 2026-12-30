// Package memory implements Clowder-L's built-in long-term memory service
// with an independent memory.db beside the host database.
package memory

import (
	"context"
	"errors"
	"time"
)

const (
	ScopeGlobal, ScopeProject, ScopeAgent               = "global", "project", "agent"
	KindProfile, KindPreference, KindRule               = "profile", "preference", "rule"
	KindReference, KindFact, KindProcedure, KindEpisode = "reference", "fact", "procedure", "episode"
	HeaderTopicID, HeaderAgentID                        = "X-Clowder-Topic-Id", "X-Clowder-Agent-Id"
	ProjectIssueTopicNotFound                           = "topic_not_found"
	ProjectIssueTopicNoProject                          = "topic_no_project"

	// DefaultExtractTimeout bounds a single-turn memory extraction call.
	DefaultExtractTimeout = 60 * time.Second
	// DefaultDreamTimeout bounds a batch consolidation (dream) run, including isolated runner startup.
	DefaultDreamTimeout = 4 * time.Minute
)

var Kinds = []string{KindProfile, KindPreference, KindRule, KindReference, KindFact, KindProcedure, KindEpisode}
var (
	ErrDenied          = errors.New("access denied")
	ErrInvalid         = errors.New("invalid input")
	ErrNotFound        = errors.New("not found")
	ErrAgentRequired   = errors.New("memory agent not selected")
	ErrContextRequired = errors.New("missing memory scope context")
	ErrDreamTimeout    = errors.New("memory consolidation timed out")
	ErrVersionConflict = errors.New("memory version conflict")
	ErrDreamBusy       = errors.New("memory consolidation already in progress")
	ErrDreamConflict   = errors.New("memory changed during consolidation")
)

// ContextError describes missing scope context (such as agent or bound project)
// with a safe, actionable message distinct from unauthorized cross-scope ErrDenied.
type ContextError struct {
	Message string
}

func (e *ContextError) Error() string        { return e.Message }
func (e *ContextError) Is(target error) bool { return target == ErrContextRequired }

// ContextErrorMessage returns a safe user-facing message for ErrContextRequired errors.
func ContextErrorMessage(err error) string {
	var ce *ContextError
	if errors.As(err, &ce) && ce.Message != "" {
		return ce.Message
	}
	return ErrContextRequired.Error()
}

type Config struct {
	Enabled              bool   `json:"enabled"`
	DreamEnabled         bool   `json:"dreamEnabled"`
	DreamIntervalMinutes int    `json:"dreamIntervalMinutes"`
	AgentID              string `json:"agentId"`
}

func DefaultConfig() Config { return Config{DreamIntervalMinutes: 60} }

type Completer func(ctx context.Context, agentID, systemPrompt, userPrompt string) (string, error)
type Actor struct {
	Agent        string `json:"agent"`
	Project      string `json:"project"`
	ProjectIssue string `json:"-"`
}
type Event struct {
	Kind      string `json:"kind,omitempty"`
	TopicID   string `json:"topicId,omitempty"`
	AgentID   string `json:"agentId,omitempty"`
	Project   string `json:"project,omitempty"`
	Channel   string `json:"channel,omitempty"`
	MessageID string `json:"messageId,omitempty"`
	UserText  string `json:"userText,omitempty"`
}
type Input struct {
	Text  string `json:"text"`
	Kind  string `json:"kind"`
	Scope string `json:"scope"`
	Key   string `json:"key,omitempty"`
}
type Query struct {
	Query   string `json:"query"`
	Kind    string `json:"kind"`
	Scope   string `json:"scope"`
	Project string `json:"project"`
	Limit   int    `json:"limit"`
}
type Memory struct {
	ID        string `json:"id"`
	Scope     string `json:"scope"`
	Owner     string `json:"owner,omitempty"`
	Kind      string `json:"kind"`
	Text      string `json:"text"`
	ProjectID string `json:"projectId"`
	AgentID   string `json:"agentId"`
	Key       string `json:"key,omitempty"`
	Updated   int64  `json:"updated"`
	Version   int64  `json:"version"`
	Archived  string `json:"archived,omitempty"`
}
type ItemView struct {
	Version   int64  `json:"version"`
	ID        string `json:"id"`
	Scope     string `json:"scope"`
	Kind      string `json:"kind"`
	Text      string `json:"text"`
	ProjectID string `json:"projectId"`
	AgentID   string `json:"agentId"`
	UpdatedAt string `json:"updatedAt"`
}
type DreamRunView struct {
	ID              string `json:"id"`
	CreatedAt       string `json:"createdAt"`
	Summary         string `json:"summary"`
	RolledBack      bool   `json:"rolledBack"`
	Reason          string `json:"reason,omitempty"`
	Scope           string `json:"scope,omitempty"`
	Owner           string `json:"owner,omitempty"`
	ChangeCount     int    `json:"changeCount"`
	RestorableCount int    `json:"restorableCount"`
	Preview         string `json:"preview,omitempty"`
	PreviewHidden   bool   `json:"previewHidden,omitempty"`
}
type DreamRefView struct {
	ID   string `json:"id"`
	Kind string `json:"kind"`
	Text string `json:"text"`
}
type DreamAfterView struct {
	Archived string `json:"archived"`
	Kind     string `json:"kind,omitempty"`
	Text     string `json:"text,omitempty"`
}
type DreamChangeView struct {
	Action             string         `json:"action"`
	Before             *DreamRefView  `json:"before,omitempty"`
	After              DreamAfterView `json:"after"`
	Related            *DreamRefView  `json:"related,omitempty"`
	Restorable         bool           `json:"restorable"`
	Unavailable        string         `json:"unavailable,omitempty"`
	RelatedUnavailable string         `json:"relatedUnavailable,omitempty"`
}
type DreamDetailView struct {
	ID          string            `json:"id"`
	CreatedAt   string            `json:"createdAt"`
	Reason      string            `json:"reason,omitempty"`
	Scope       string            `json:"scope,omitempty"`
	Owner       string            `json:"owner,omitempty"`
	Summary     string            `json:"summary"`
	ChangeCount int               `json:"changeCount"`
	RolledBack  bool              `json:"rolledBack"`
	Changes     []DreamChangeView `json:"changes"`
}
type DreamRollbackResult struct {
	Restored   int  `json:"restored"`
	Skipped    int  `json:"skipped"`
	RolledBack bool `json:"rolledBack"`
}
type Fact struct {
	Text string `json:"text"`
	Kind string `json:"kind"`
	Key  string `json:"key"`
}
type FactUpdate struct {
	ID   string `json:"id"`
	Text string `json:"text"`
	Kind string `json:"kind,omitempty"`
	Key  string `json:"key,omitempty"`
}
type Analysis struct {
	Facts   []Fact       `json:"facts"`
	Updates []FactUpdate `json:"updates,omitempty"`
}

func nowRFC3339(ms int64) string { return time.UnixMilli(ms).UTC().Format(time.RFC3339) }
