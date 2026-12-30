package engine

import (
	"context"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

// AutoArchiveSweepResult reports topics archived during one auto-archive pass.
type AutoArchiveSweepResult struct {
	ArchivedCount int      `json:"archivedCount"`
	ArchivedIDs   []string `json:"archivedIds"`
}

func (e *Engine) protectedScheduleSets(ctx context.Context, reuseOnly bool) (map[string]bool, map[string]bool, error) {
	schedules, err := e.store.ListSchedules(ctx)
	if err != nil {
		return nil, nil, err
	}
	protectedTopicIDs := make(map[string]bool)
	protectedScheduleIDs := make(map[string]bool)
	for _, sched := range schedules {
		if !sched.Enabled || reuseOnly && sched.TopicMode != store.ScheduleTopicReuse {
			continue
		}
		protectedScheduleIDs[sched.ID] = true
		if id := strings.TrimSpace(sched.TopicID); id != "" {
			protectedTopicIDs[id] = true
		}
		if id := strings.TrimSpace(sched.LastTopicID); id != "" {
			protectedTopicIDs[id] = true
		}
	}
	return protectedTopicIDs, protectedScheduleIDs, nil
}

func isAutoArchiveEligible(
	t store.Topic,
	cutoff time.Time,
	activeAgentCount int,
	protectedTopicIDs map[string]bool,
	protectedScheduleIDs map[string]bool,
) bool {
	if t.Archived || t.Pinned || validateArchivableTopic(t) != nil {
		return false
	}
	if t.Status == store.TopicWorking || t.Status == store.TopicNeedsReply {
		return false
	}
	if activeAgentCount > 0 {
		return false
	}
	if protectedTopicIDs[t.ID] {
		return false
	}
	if sid := strings.TrimSpace(t.ScheduleID); sid != "" && protectedScheduleIDs[sid] {
		return false
	}
	if t.UpdatedAt.IsZero() {
		return false
	}
	return t.UpdatedAt.UTC().Before(cutoff)
}

// ListAutoArchiveCandidates returns active topics eligible for auto-archiving
// given an inactivity threshold in days relative to now.
func (e *Engine) ListAutoArchiveCandidates(ctx context.Context, days int, now time.Time) ([]store.Topic, error) {
	if e == nil || e.store == nil || days <= 0 {
		return []store.Topic{}, nil
	}
	topics, err := e.store.ListTopics(ctx)
	if err != nil {
		return nil, err
	}
	protectedTopicIDs, protectedScheduleIDs, err := e.protectedScheduleSets(ctx, true)
	if err != nil {
		return nil, err
	}
	cutoff := now.UTC().Add(-time.Duration(days) * 24 * time.Hour)
	out := make([]store.Topic, 0)
	for _, t := range topics {
		if isAutoArchiveEligible(t, cutoff, len(e.ActiveAgents(t.ID)), protectedTopicIDs, protectedScheduleIDs) {
			out = append(out, t)
		}
	}
	return out, nil
}

// SweepAutoArchive archives all inactive topics matching the current persisted auto-archive policy.
func (e *Engine) SweepAutoArchive(ctx context.Context) (AutoArchiveSweepResult, error) {
	return e.SweepAutoArchiveAt(ctx, time.Now().UTC())
}

// SweepAutoArchiveAt archives inactive topics relative to the provided clock (used directly in tests).
func (e *Engine) SweepAutoArchiveAt(ctx context.Context, now time.Time) (AutoArchiveSweepResult, error) {
	res := AutoArchiveSweepResult{ArchivedIDs: []string{}}
	if e == nil || e.store == nil {
		return res, nil
	}
	e.autoArchiveMu.Lock()
	defer e.autoArchiveMu.Unlock()

	cfg, err := e.store.GetTopicAutoArchiveConfig(ctx)
	if err != nil {
		return res, err
	}
	if !cfg.Enabled || cfg.Days <= 0 {
		return res, nil
	}
	candidates, err := e.ListAutoArchiveCandidates(ctx, cfg.Days, now)
	if err != nil {
		return res, err
	}
	for _, cand := range candidates {
		if len(e.ActiveAgents(cand.ID)) > 0 {
			continue
		}
		if _, err := e.ArchiveTopic(ctx, cand.ID); err != nil {
			return res, err
		}
		res.ArchivedIDs = append(res.ArchivedIDs, cand.ID)
	}
	res.ArchivedCount = len(res.ArchivedIDs)
	return res, nil
}
