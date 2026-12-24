package storage

import (
	"context"
	"os"
	"time"
)

const (
	ScopeAll       = "all"
	ScopeWorktrees = "worktrees"
	ScopeUntracked = "untracked"
	ScopeClowder   = "clowder"
	ScopeCLI       = "cli"
)

const (
	TruncatedFileLimit = "file_limit"
	TruncatedTimeout   = "timeout"
)

const (
	UntrackedEmptyDir    = "empty_dir"
	UntrackedLinkShell   = "link_shell"
	UntrackedDepsResidue = "deps_residue"
	UntrackedNormal      = "untracked"
)

const CleanKindUntrackedShell = "untracked_shell"

func ValidScope(scope string) bool {
	switch scope {
	case "", ScopeAll, ScopeWorktrees, ScopeUntracked, ScopeClowder, ScopeCLI:
		return true
	default:
		return false
	}
}

type ScanOptions struct {
	PriorityPath string `json:"priorityPath,omitempty"`
	Scope        string `json:"scope,omitempty"`
	Full         bool   `json:"full,omitempty"`
	Auto         bool   `json:"auto,omitempty"`
}

type ScanProgress struct {
	Current string `json:"current,omitempty"`
	Scope   string `json:"scope,omitempty"`
	Full    bool   `json:"full,omitempty"`
	Files   int    `json:"files"`
	Bytes   int64  `json:"bytes"`
}

type GroupMeta struct {
	ScannedAt       *time.Time `json:"scannedAt,omitempty"`
	Cached          bool       `json:"cached,omitempty"`
	Truncated       bool       `json:"truncated,omitempty"`
	TruncatedReason string     `json:"truncatedReason,omitempty"`
	CompleteCount   int        `json:"completeCount"`
	TotalCount      int        `json:"totalCount"`
}

type CleanupProgress struct {
	Phase           string `json:"phase"`
	Total           int    `json:"total"`
	Completed       int    `json:"completed"`
	Removed         int    `json:"removed"`
	Skipped         int    `json:"skipped"`
	Stopping        bool   `json:"stopping,omitempty"`
	CurrentTargetID string `json:"currentTargetId,omitempty"`
	CurrentPath     string `json:"currentPath,omitempty"`
}
type Snapshot struct {
	CleanupResults []WorktreeResult `json:"cleanupResults,omitempty"`
	Cleanup        *CleanupProgress `json:"cleanup,omitempty"`
	PRHint
	WorktreeCheckFailed bool                 `json:"worktreeCheckFailed,omitempty"`
	Status              string               `json:"status"`
	Current             string               `json:"current"`
	Error               string               `json:"error"`
	Truncated           bool                 `json:"truncated"`
	TruncatedReason     string               `json:"truncatedReason,omitempty"`
	Volumes             []Volume             `json:"volumes"`
	Entries             []Entry              `json:"entries"`
	Groups              map[string]GroupMeta `json:"groups,omitempty"`
	CleanBytes          int64                `json:"cleanBytes"`
	ScannedAt           *time.Time           `json:"scannedAt,omitempty"`
	Cached              bool                 `json:"cached,omitempty"`
	Scan                *ScanProgress        `json:"scan,omitempty"`
	Counts
}

type Counts struct {
	Bytes           int64 `json:"bytes"`
	Files           int   `json:"files"`
	Dirs            int   `json:"dirs"`
	SkippedCount    int   `json:"skippedCount"`
	UnreadableCount int   `json:"unreadableCount"`
}

type Volume struct {
	Name  string `json:"name"`
	Total uint64 `json:"total"`
	Free  uint64 `json:"free"`
}

type Child struct {
	Name  string `json:"name"`
	Bytes int64  `json:"bytes"`
}

const (
	SizeComplete   = "complete"
	SizePartial    = "partial"
	SizeUnmeasured = "unmeasured"
)

type Entry struct {
	Head          string          `json:"-"`
	Detached      bool            `json:"detached,omitempty"`
	SingleOnly    bool            `json:"singleOnly,omitempty"`
	Status        *WorktreeStatus `json:"worktreeStatus,omitempty"`
	PR            *PRFact         `json:"pr,omitempty"`
	PathExists    *bool           `json:"pathExists,omitempty"`
	PRKey         PRKey           `json:"-"`
	PRNumber      int             `json:"prNumber,omitempty"`
	MergeOID      string          `json:"-"`
	Orphan        bool            `json:"orphan,omitempty"`
	Cached        bool            `json:"cached,omitempty"`
	RepoName      string          `json:"repoName,omitempty"`
	RepoPath      string          `json:"repoPath,omitempty"`
	SizeState     string          `json:"sizeState"`
	Group         string          `json:"group"`
	Category      string          `json:"category"`
	Name          string          `json:"name"`
	Path          string          `json:"path"`
	TopChildren   []Child         `json:"topChildren"`
	CleanKind     string          `json:"cleanKind"`
	CleanTargetID string          `json:"cleanTargetId"`
	ProjectID     string          `json:"projectId"`
	Lifecycle     string          `json:"lifecycle"`
	TopicID       string          `json:"topicId"`
	AgentIDs      []string        `json:"agentIds"`
	Counts
	original os.FileInfo
}

type Target struct {
	Kind      string `json:"kind"`
	TargetID  string `json:"targetId"`
	ProjectID string `json:"projectId"`
}

type WorktreeStatus struct {
	Digest  [32]byte `json:"-"`
	Changes []Change `json:"changes,omitempty"`
	Count   int      `json:"count"`
	Ignored []string `json:"ignored,omitempty"`
	NoDiff  bool     `json:"noDiff,omitempty"`
}
type Change struct {
	Path string `json:"path"`
	Kind string `json:"kind"`
}
type PRFact struct {
	Number    int    `json:"number"`
	State     string `json:"state"`
	Different bool   `json:"different,omitempty"`
}
type PRKey struct {
	Repo, Owner, Base, Head, Branch string
	Dirty                           bool
}
type Proof struct {
	Number   int
	MergeOID string
}
type PRHint struct {
	PRVerifyHint      string `json:"prVerifyHint,omitempty"`
	PRUnverifiedCount int    `json:"prUnverifiedCount,omitempty"`
}
type Verification struct {
	PRHint
	Facts  map[PRKey]*PRFact
	Proofs map[PRKey]Proof
}
type BranchResult struct {
	BranchStatus string `json:"branchStatus,omitempty"`
	BranchReason string `json:"branchReason,omitempty"`
}
type Sources struct {
	Verify               func(context.Context, []PRKey) Verification
	PriorityPath         string
	Scope                string
	Full                 bool
	DataPath             string
	Worktrees            func(context.Context) ([]Entry, error)
	RemoveWorktree       func(context.Context, Entry, *BranchResult) error
	RemoveUntrackedShell func(context.Context, Entry) error
	Orphan               func(context.Context, string, string) bool
	DSHIdle              func(context.Context) bool
}

const (
	KeepBranchWorktree = "keep_branch_worktree"
	ForceWorktree      = "force_worktree"
)

func worktreeKind(kind string) bool {
	return kind == "merged_worktree" || kind == KeepBranchWorktree || kind == ForceWorktree
}
func (e Entry) cleanBytes() int64 {
	if e.SingleOnly {
		return 0
	}
	return e.Bytes
}
