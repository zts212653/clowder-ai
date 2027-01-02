package companion

import (
	"context"
	"path/filepath"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
)

// maxOrganizeRuns bounds organize_runs.json; the oldest records are evicted first.
const maxOrganizeRuns = 500

// organizeRunTime keeps milliseconds, so a pass sorts after a message sent in the same second.
const organizeRunTime = "2006-01-02T15:04:05.000Z07:00"

// OrganizeRun is one finished organize pass kept for the companion chat timeline.
// It lives beside the other companion files instead of in `messages`, so a background
// pass never touches unread counts, topic previews, or the main cat's chat context.
type OrganizeRun struct {
	At           string   `json:"at"`
	MemoryIDs    []string `json:"memoryIds,omitempty"`
	ProfileIDs   []string `json:"profileIds,omitempty"`
	LoopsAdded   int      `json:"loopsAdded,omitempty"`
	LoopsUpdated int      `json:"loopsUpdated,omitempty"`
	LoopsClosed  int      `json:"loopsClosed,omitempty"`
	Captures     int      `json:"captures,omitempty"`
}

func newOrganizeRun(at time.Time, res OrganizeResult) OrganizeRun {
	return OrganizeRun{
		At:           at.UTC().Format(organizeRunTime),
		MemoryIDs:    res.UpdatedIDs,
		ProfileIDs:   res.UpdatedProfileIDs,
		LoopsAdded:   res.LoopsAdded,
		LoopsUpdated: res.LoopsUpdated,
		LoopsClosed:  res.LoopsClosed,
		Captures:     res.DigestedCaptures,
	}
}

func (r OrganizeRun) changedAnything() bool {
	return len(r.MemoryIDs)+len(r.ProfileIDs)+r.LoopsAdded+r.LoopsUpdated+r.LoopsClosed+r.Captures > 0
}

func (m *Manager) organizeRunsPath() string { return filepath.Join(m.dir, "organize_runs.json") }

func (m *Manager) loadOrganizeRunsLocked() {
	m.organizeRuns = loadJSONFile[[]OrganizeRun](m.organizeRunsPath(), nil)
}

// recordOrganizeRunLocked appends one finished pass. Background passes that changed nothing
// are dropped; a pass the user started always leaves a record. The record is display-only,
// so a failed write is logged and never fails the pass itself.
func (m *Manager) recordOrganizeRunLocked(run OrganizeRun, manual bool) {
	if !manual && !run.changedAnything() {
		return
	}
	next := append(append([]OrganizeRun{}, m.organizeRuns...), run)
	next = next[max(0, len(next)-maxOrganizeRuns):]
	if err := atomicWriteJSON(m.organizeRunsPath(), next); err != nil {
		applog.Warn("companion", "organize_run_record_failed", "err", err)
		return
	}
	m.organizeRuns = next
}

// ListOrganizeRuns returns the kept organize records, oldest first.
func (m *Manager) ListOrganizeRuns(_ context.Context) ([]OrganizeRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.loadLocked(); err != nil {
		return nil, err
	}
	return append([]OrganizeRun{}, m.organizeRuns...), nil
}
