package storage

import (
	"context"
	"errors"
	"log"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type Manager struct {
	mu            sync.Mutex
	cleanupEvents sync.Mutex // Serialize stop notifications with phase and terminal events.
	scan          func(context.Context, string, bool, func(Snapshot)) (Snapshot, error)
	scanWithOpts  func(context.Context, ScanOptions, bool, func(Snapshot)) (Snapshot, error)
	notify        func(Snapshot)
	cachePath     func() string
	loadedPath    string
	lastScanAt    time.Time
	now           func() time.Time
	last, current Snapshot
	cancel        context.CancelFunc
	stopCancel    context.CancelFunc
	closed        bool
	wg            sync.WaitGroup
}

func New(scan func(context.Context, string, bool, func(Snapshot)) (Snapshot, error), notify func(Snapshot)) *Manager {
	return &Manager{scan: scan, notify: notify, now: time.Now, current: Snapshot{Status: "idle"}}
}

// SetScanWithOptions installs a scope/full-aware scan runner while preserving
// backward compatibility with New().
func (m *Manager) SetScanWithOptions(fn func(context.Context, ScanOptions, bool, func(Snapshot)) (Snapshot, error)) {
	m.mu.Lock()
	m.scanWithOpts = fn
	m.mu.Unlock()
}

// SetCachePath configures a lazy resolver for the database path. Empty paths and
// ":memory:" disable disk persistence without consuming the one-time load.
func (m *Manager) SetCachePath(fn func() string) {
	m.mu.Lock()
	m.cachePath = fn
	m.mu.Unlock()
}

func (m *Manager) currentNow() time.Time {
	if m.now != nil {
		return m.now()
	}
	return time.Now()
}

func (m *Manager) resolveCachePath() string {
	m.mu.Lock()
	fn := m.cachePath
	m.mu.Unlock()
	if fn == nil {
		return ""
	}
	return resolveCacheFile(fn())
}

func (m *Manager) ensureLoaded() string {
	m.mu.Lock()
	fn := m.cachePath
	loaded := m.loadedPath
	m.mu.Unlock()
	if fn == nil {
		return ""
	}
	path := resolveCacheFile(fn())
	if path == "" || path == loaded {
		return path
	}
	cached, ok := loadCache(path)
	m.mu.Lock()
	if m.loadedPath != path {
		m.loadedPath = path
		if ok && m.last.ScannedAt == nil && m.current.Status == "idle" && m.cancel == nil && m.stopCancel == nil {
			m.last = cached
			m.current = cached
		}
	}
	m.mu.Unlock()
	return path
}

func (m *Manager) Snapshot() Snapshot {
	m.ensureLoaded()
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.current
}

func (m *Manager) StartScan(priority string, local bool) Snapshot {
	return m.StartScanWithOptions(ScanOptions{PriorityPath: priority}, local)
}

func (m *Manager) StartScanAuto(priority string, local bool, auto bool) Snapshot {
	return m.StartScanWithOptions(ScanOptions{PriorityPath: priority, Auto: auto}, local)
}

func (m *Manager) StartScanWithOptions(opts ScanOptions, local bool) Snapshot {
	path := m.ensureLoaded()
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cancel != nil || m.closed || m.stopCancel != nil {
		return m.current
	}
	isDefaultFast := opts.Scope == "" && !opts.Full && opts.PriorityPath == ""
	if opts.Auto && isDefaultFast && !m.lastScanAt.IsZero() && !m.last.Cached && m.last.ScannedAt != nil && m.current.Status == "done" && m.currentNow().Sub(m.lastScanAt) < AutoScanCooldown {
		return m.current
	}
	ctx, cancel := context.WithCancel(context.Background())
	m.cancel = cancel
	hasPrev := m.last.ScannedAt != nil || len(m.last.Entries) > 0
	if hasPrev {
		m.current = m.last
		m.current.Status = "scanning"
		m.current.Error = ""
		m.current.Scan = &ScanProgress{Scope: opts.Scope, Full: opts.Full}
	} else {
		m.current = Snapshot{Status: "scanning", Scan: &ScanProgress{Scope: opts.Scope, Full: opts.Full}}
	}
	scanWithOpts := m.scanWithOpts
	scanLegacy := m.scan
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		defer cancel()
		onProgress := func(p Snapshot) {
			m.mu.Lock()
			if m.last.ScannedAt != nil || len(m.last.Entries) > 0 {
				m.current.Status = "scanning"
				m.current.Scan = &ScanProgress{Current: p.Current, Scope: opts.Scope, Full: opts.Full, Files: p.Files, Bytes: p.Bytes}
				emit := m.current
				emit.Entries = nil
				emit.Volumes = nil
				m.mu.Unlock()
				m.notify(emit)
				return
			}
			entries := m.current.Entries
			m.current = p
			if p.Entries == nil {
				m.current.Entries = entries
			}
			m.current.Scan = &ScanProgress{Current: p.Current, Scope: opts.Scope, Full: opts.Full, Files: p.Files, Bytes: p.Bytes}
			m.mu.Unlock()
			m.notify(p)
		}
		var result Snapshot
		var err error
		if scanWithOpts != nil {
			result, err = scanWithOpts(ctx, opts, local, onProgress)
		} else {
			result, err = scanLegacy(ctx, opts.PriorityPath, local, onProgress)
		}
		// Decide commit boundary once before persisting so a cancel during disk write
		// cannot leave the cache with new results while memory rolls back to the old snapshot.
		committed := ctx.Err() == nil && err == nil
		var merged Snapshot
		if committed {
			now := m.currentNow().UTC()
			m.mu.Lock()
			prev := m.last
			m.mu.Unlock()
			merged = mergeSnapshot(prev, result, opts.Scope, now)
			merged.Scan = nil
			// Persist while holding the scan exclusivity (m.cancel != nil) and without m.mu,
			// so a subsequent cleanup cannot race ahead and get overwritten by an older scan.
			if path != "" {
				if saveErr := saveCache(path, merged); saveErr != nil {
					log.Printf("storage save cache failed: %v", saveErr)
				}
			}
		}
		m.mu.Lock()
		switch {
		case committed:
			m.last = merged
			result = merged
			if isDefaultFast {
				m.lastScanAt = *merged.ScannedAt
			}
		case ctx.Err() != nil:
			if m.last.ScannedAt != nil || len(m.last.Entries) > 0 {
				result = m.last
				result.Status = "canceled"
				result.Scan = nil
			} else {
				result = Snapshot{Status: "canceled"}
			}
		default:
			result = m.last
			result.Status = "error"
			result.Error = err.Error()
			result.Scan = nil
		}
		m.current = result
		m.cancel = nil
		m.mu.Unlock()
		m.notify(result)
	}()
	return m.current
}

// mergeSnapshot commits a scoped or full scan into the previous snapshot while
// preserving other groups' live credentials and revoking cross-group path conflicts.
func mergeSnapshot(prev, next Snapshot, scope string, now time.Time) Snapshot {
	for i := range next.Entries {
		next.Entries[i].Cached = false
	}
	if scope == ScopeAll {
		next.Status = "done"
		next.Error = ""
		next.ScannedAt = &now
		next.Cached = false
		next.Groups = computeGroupMeta(next.Entries, next.Truncated, next.TruncatedReason, nil, func(string) bool { return true }, now)
		if len(next.Entries) > 0 && next.Bytes == 0 && next.Files == 0 && next.CleanBytes == 0 {
			recomputeTotals(&next)
		}
		return next
	}
	if scope == "" {
		// Default fast scan replaces clowder, worktrees, untracked.
		// Preserve previously measured CLI entries if the new fast scan left CLI unmeasured.
		next.Status = "done"
		next.Error = ""
		next.ScannedAt = &now
		next.Cached = false
		prevCLIMeasured := false
		var prevCLI []Entry
		for _, e := range prev.Entries {
			if e.Group == "cli" {
				prevCLI = append(prevCLI, e)
				if e.SizeState != SizeUnmeasured {
					prevCLIMeasured = true
				}
			}
		}
		nextCLIAllUnmeasured := true
		for _, e := range next.Entries {
			if e.Group == "cli" && e.SizeState != SizeUnmeasured {
				nextCLIAllUnmeasured = false
				break
			}
		}
		if prevCLIMeasured && nextCLIAllUnmeasured {
			kept := make([]Entry, 0, len(next.Entries)+len(prevCLI))
			for _, e := range next.Entries {
				if e.Group != "cli" {
					kept = append(kept, e)
				}
			}
			kept = append(kept, prevCLI...)
			next.Entries = kept
			next.Groups = computeGroupMeta(next.Entries, next.Truncated, next.TruncatedReason, prev.Groups, func(g string) bool {
				return g != "cli"
			}, now)
			recomputeTotals(&next)
			return next
		}
		groups := computeGroupMeta(next.Entries, next.Truncated, next.TruncatedReason, prev.Groups, func(g string) bool {
			return g != "cli" || !nextCLIAllUnmeasured
		}, now)
		next.Groups = groups
		return next
	}

	// Single-group incremental merge.
	out := prev
	out.Status = "done"
	out.Error = ""
	out.ScannedAt = &now
	newKeys := make(map[string]bool, len(next.Entries))
	var replacement []Entry
	for _, e := range next.Entries {
		if e.Group == scope {
			newKeys[procutil.PathKey(e.Path)] = true
			replacement = append(replacement, e)
		}
	}
	mergedEntries := make([]Entry, 0, len(prev.Entries)+len(replacement))
	for _, e := range prev.Entries {
		if e.Group == scope {
			continue
		}
		// Revoke any cross-group conflict (e.g. a path that moved between worktrees and untracked).
		if newKeys[procutil.PathKey(e.Path)] {
			continue
		}
		mergedEntries = append(mergedEntries, e)
	}
	mergedEntries = append(mergedEntries, replacement...)
	out.Entries = mergedEntries

	if scope == ScopeWorktrees {
		out.PRHint = next.PRHint
		out.WorktreeCheckFailed = next.WorktreeCheckFailed
	} else if scope == ScopeUntracked && next.WorktreeCheckFailed {
		out.WorktreeCheckFailed = true
	}

	// Merge volumes by name.
	vols := slices.Clone(prev.Volumes)
	for _, nv := range next.Volumes {
		found := false
		for i, ov := range vols {
			if ov.Name == nv.Name {
				vols[i] = nv
				found = true
				break
			}
		}
		if !found {
			vols = append(vols, nv)
		}
	}
	out.Volumes = vols

	// Update only the target group's metadata; keep other groups' metadata intact.
	out.Groups = computeGroupMeta(out.Entries, next.Truncated, next.TruncatedReason, prev.Groups, func(g string) bool {
		return g == scope
	}, now)
	// Ensure target group has a meta entry even when empty.
	if _, ok := out.Groups[scope]; !ok {
		t := now
		out.Groups[scope] = GroupMeta{ScannedAt: &t, Cached: false}
	}

	recomputeTotals(&out)
	return out
}

func recomputeTotals(s *Snapshot) {
	var c Counts
	var cleanBytes int64
	allCached := len(s.Entries) > 0
	var truncated bool
	var truncatedReason string
	for _, e := range s.Entries {
		c.Bytes += e.Bytes
		c.Files += e.Files
		c.Dirs += e.Dirs
		c.SkippedCount += e.SkippedCount
		c.UnreadableCount += e.UnreadableCount
		if e.CleanTargetID != "" && !e.Cached {
			cleanBytes += e.cleanBytes()
		}
		if !e.Cached && e.SizeState != SizeUnmeasured {
			allCached = false
		}
	}
	for _, m := range s.Groups {
		if m.Truncated {
			truncated = true
			if truncatedReason == "" {
				truncatedReason = m.TruncatedReason
			}
		}
	}
	// When no group metadata exists yet, fall back to snapshot's own truncated flag.
	if len(s.Groups) > 0 {
		s.Truncated = truncated
		s.TruncatedReason = truncatedReason
	}
	s.Counts = c
	s.CleanBytes = cleanBytes
	if len(s.Entries) > 0 {
		s.Cached = allCached
	}
}

func (m *Manager) CancelScan() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cancel != nil {
		m.cancel()
	}
}

func (m *Manager) Close() {
	m.mu.Lock()
	m.closed = true
	if m.stopCancel != nil {
		m.stopCancel()
	}
	m.mu.Unlock()
	m.CancelScan()
	m.wg.Wait()
}

func (m *Manager) Reveal(p string, fn func(string) error) error {
	if procutil.IsUNCOrDevicePath(p) || !filepath.IsAbs(p) {
		return ErrUnsafe
	}
	snap := m.Snapshot()
	entries := snap.Entries
	// Reveal the containing folder only. Even resolving a dangling shell is unsafe.
	for _, e := range entries {
		if e.Group == "untracked" && e.original != nil && link(e.original) && procutil.SamePath(p, e.Path) {
			if e.Cached {
				return ErrUnsafe
			}
			dir := filepath.Dir(e.Path)
			if RootKey(dir) != procutil.PathKey(dir) {
				return ErrUnsafe
			}
			fi, err := os.Lstat(e.Path)
			if err != nil || !link(fi) || !os.SameFile(e.original, fi) {
				return ErrUnsafe
			}
			return fn(dir)
		}
	}
	key := RootKey(p)
	if key == "" {
		return ErrUnsafe
	}
	for _, e := range entries {
		if key == procutil.PathKey(e.Path) {
			if e.Cached || !unchanged(e) {
				return ErrUnsafe
			}
			return fn(e.Path)
		}
	}
	return ErrUnsafe
}

type WorktreeResult struct {
	PathExists bool `json:"pathExists"`
	BranchResult
	TargetID         string   `json:"targetId"`
	Removed          bool     `json:"removed"`
	Reason           string   `json:"reason,omitempty"`
	File             string   `json:"file,omitempty"`
	PID              int      `json:"pid,omitempty"`
	Process          string   `json:"process,omitempty"`
	ProbeUnavailable bool     `json:"probeUnavailable,omitempty"`
	TopicID          string   `json:"topicId,omitempty"`
	AgentIDs         []string `json:"agentIds,omitempty"`
}

type WorktreeError struct {
	WorktreeResult
	Err error
}

func (e *WorktreeError) Error() string { return e.Err.Error() }
func (e *WorktreeError) Unwrap() error { return e.Err }

type BatchResult struct {
	FreedBytes int64            `json:"freedBytes"`
	Results    []WorktreeResult `json:"results"`
}

var ErrBusy = errors.New("cleaning_busy")
var ErrScanning = errors.New("scanning_busy")

// BeginRemoval serializes both cleanup entry points and joins shutdown.
func (m *Manager) BeginRemoval() (context.Context, func(), error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return nil, nil, ErrUnsafe
	}
	if m.cancel != nil {
		return nil, nil, ErrScanning
	}
	if m.stopCancel != nil {
		return nil, nil, ErrBusy
	}
	runCtx, cancel := context.WithCancel(context.Background())
	m.stopCancel = cancel
	m.wg.Add(1)
	return runCtx, func() {
		cancel()
		m.mu.Lock()
		m.stopCancel = nil
		m.mu.Unlock()
		m.wg.Done()
	}, nil
}

var ErrInvalidTargets = errors.New("invalid worktree targets or missing confirmation")

func (m *Manager) Clean(ctx context.Context, s Sources, t Target) (int64, error) {
	if t.Kind == ForceWorktree || t.Kind == KeepBranchWorktree {
		return 0, ErrUnsafe
	}
	result, err := m.cleanTargets(ctx, s, []Target{t}, false)
	return result.FreedBytes, err
}

func (m *Manager) CleanWorktrees(ctx context.Context, s Sources, targets []Target, confirmed bool) (BatchResult, error) {
	seen := map[string]bool{}
	if len(targets) == 0 {
		return BatchResult{}, ErrInvalidTargets
	}
	for _, t := range targets {
		if !worktreeKind(t.Kind) || t.Kind == ForceWorktree && (!confirmed || len(targets) != 1) || t.ProjectID == "" || t.TargetID == "" || seen[t.TargetID] {
			return BatchResult{}, ErrInvalidTargets
		}
		seen[t.TargetID] = true
	}
	return m.cleanTargets(ctx, s, targets, true)
}

func (m *Manager) cleanTargets(ctx context.Context, s Sources, targets []Target, batch bool) (BatchResult, error) {
	var result BatchResult
	runCtx, end, err := m.BeginRemoval()
	if err != nil {
		return result, err
	}
	defer end()
	m.mu.Lock()
	v := m.last
	m.mu.Unlock()
	v.Entries = slices.Clone(v.Entries)
	entries := map[Target]*Entry{}
	for i := range v.Entries {
		e := &v.Entries[i]
		if e.CleanTargetID != "" && !e.Cached {
			entries[Target{Kind: e.CleanKind, TargetID: e.CleanTargetID, ProjectID: e.ProjectID}] = e
		}
	}
	if batch && !slices.ContainsFunc(targets, func(t Target) bool { return entries[t] != nil }) {
		return result, ErrUnsafe
	}
	if len(targets) > 1 {
		for _, t := range targets {
			if e := entries[t]; e != nil && e.SingleOnly {
				return result, ErrInvalidTargets
			}
		}
	}
	progress := CleanupProgress{Total: len(targets)}
	selectTarget := func(t Target) {
		progress.Phase = "checking"
		progress.CurrentTargetID = t.TargetID
		progress.CurrentPath = ""
		if e := entries[t]; e != nil {
			progress.CurrentPath = e.Path
		}
	}
	selectTarget(targets[0])
	m.reportCleanup(progress)
	runCtx = context.WithValue(runCtx, cleanupKey{}, func(phase string) {
		progress.Phase = phase
		m.reportCleanup(progress)
	})
	var keys []PRKey
	for _, t := range targets {
		if e := entries[t]; e != nil && e.PRNumber > 0 {
			e.MergeOID = "" // Cleanup requires a fresh proof even when the scanner had one.
			keys = append(keys, e.PRKey)
		}
	}
	if len(keys) > 0 && s.Verify != nil {
		start := time.Now()
		verifyCtx, cancel := context.WithCancel(ctx)
		stop := context.AfterFunc(runCtx, cancel)
		verified := s.Verify(verifyCtx, keys)
		stop()
		cancel()
		log.Printf("storage verify targets=%d elapsed=%s", len(keys), time.Since(start))
		for _, t := range targets {
			if e := entries[t]; e != nil && e.PRNumber > 0 {
				e.MergeOID = verified.Proofs[e.PRKey].MergeOID
			}
		}
	}
	removed := map[string]bool{}
	v.Volumes = slices.Clone(v.Volumes)
	var singleErr error
	changed := false
	for _, t := range targets {
		if runCtx.Err() != nil {
			singleErr = runCtx.Err()
			break
		}
		if ctx.Err() != nil {
			singleErr = ctx.Err()
			break
		}
		selectTarget(t)
		progress.Completed = len(result.Results)
		progress.Removed = len(removed)
		progress.Skipped = progress.Completed - progress.Removed
		if !m.reportCleanup(progress) {
			break
		}
		e, ok := entries[t]
		var branch BranchResult
		err := ErrUnsafe
		if ok {
			err = s.cleanWithResult(runCtx, *e, &branch)
		}
		if err != nil {
			if !batch {
				singleErr = err
				var we *WorktreeError
				if !errors.As(err, &we) {
					break
				}
			}
			r := WorktreeResult{Reason: "check_failed"}
			var failure *WorktreeError
			if errors.As(err, &failure) {
				r = failure.WorktreeResult
			}
			if ok {
				changed = true
				v.CleanBytes -= e.cleanBytes()
				e.CleanTargetID, e.CleanKind = "", ""
				e.PRNumber = 0
				r.PathExists = unchanged(*e)
				e.PathExists = &r.PathExists
				switch r.Reason {
				case "partial_removed", "remove_timeout", "remove_failed", "in_use":
					v.subtract(e.Counts)
					e.Counts = Counts{}
					e.TopChildren = nil
					e.SizeState = SizeUnmeasured
				}
				e.Lifecycle, e.TopicID, e.AgentIDs = r.Reason, r.TopicID, r.AgentIDs
			}
			r.TargetID = t.TargetID
			result.Results = append(result.Results, r)
			continue
		}
		changed = true
		removed[t.TargetID] = true
		result.Results = append(result.Results, WorktreeResult{TargetID: t.TargetID, Removed: true, BranchResult: branch})
		result.FreedBytes += e.Bytes
		v.subtract(e.Counts)
		v.CleanBytes -= e.cleanBytes()
		if vol, err := volume(filepath.Dir(e.Path)); err == nil {
			for i, old := range v.Volumes {
				if old.Name == vol.Name {
					v.Volumes[i] = vol
				}
			}
		}
	}
	if changed {
		v.Entries = slices.DeleteFunc(v.Entries, func(e Entry) bool { return removed[e.CleanTargetID] })
		if v.Groups != nil {
			v.Groups = computeGroupMeta(v.Entries, false, "", v.Groups, nil, m.currentNow().UTC())
			recomputeTotals(&v)
		}
		if path := m.resolveCachePath(); path != "" && v.ScannedAt != nil {
			if saveErr := saveCache(path, v); saveErr != nil {
				log.Printf("storage save cache after cleanup failed: %v", saveErr)
			}
		}
	}
	m.cleanupEvents.Lock()
	defer m.cleanupEvents.Unlock()
	m.mu.Lock()
	if changed {
		m.last = v
		m.current = v
	}
	m.current.Cleanup = nil
	final := m.current
	m.mu.Unlock()
	if m.notify != nil {
		// Include receipts in the terminal event for views reopened mid-cleanup.
		final.CleanupResults = result.Results
		m.notify(final)
	}
	return result, singleErr
}

func (v *Snapshot) subtract(c Counts) {
	v.Bytes -= c.Bytes
	v.Files -= c.Files
	v.Dirs -= c.Dirs
	v.SkippedCount -= c.SkippedCount
	v.UnreadableCount -= c.UnreadableCount
}

type cleanupKey struct{}

// cleanupPhase reports transitions only for storage-initiated removals.
func cleanupPhase(ctx context.Context, phase string) {
	if report, ok := ctx.Value(cleanupKey{}).(func(string)); ok {
		report(phase)
	}
}

func (m *Manager) reportCleanup(p CleanupProgress) bool {
	m.cleanupEvents.Lock()
	defer m.cleanupEvents.Unlock()
	m.mu.Lock()
	if old := m.current.Cleanup; old != nil {
		if old.Stopping && old.CurrentTargetID != p.CurrentTargetID {
			m.mu.Unlock()
			return false
		}
		p.Stopping = old.Stopping
		if *old == p {
			m.mu.Unlock()
			return true
		}
	}
	m.current.Cleanup = &p
	m.mu.Unlock()
	if m.notify != nil {
		m.notify(Snapshot{Cleanup: &p})
	}
	return true
}

func (m *Manager) StopCleaning() {
	m.cleanupEvents.Lock()
	defer m.cleanupEvents.Unlock()
	m.mu.Lock()
	if m.current.Cleanup == nil || m.current.Cleanup.Stopping {
		m.mu.Unlock()
		return
	}
	p := *m.current.Cleanup
	p.Stopping = true
	m.current.Cleanup = &p
	m.mu.Unlock()
	if m.notify != nil {
		m.notify(Snapshot{Cleanup: &p})
	}
}
