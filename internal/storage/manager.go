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
	scan          func(context.Context, ScanOptions, bool, func(Snapshot)) (Snapshot, error)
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

func New(scan func(context.Context, ScanOptions, bool, func(Snapshot)) (Snapshot, error), notify func(Snapshot)) *Manager {
	return &Manager{scan: scan, notify: notify, now: time.Now, current: Snapshot{Status: "idle"}}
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
	scanFn := m.scan
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		defer cancel()
		onProgress := func(p Snapshot) {
			m.mu.Lock()
			if p.Status == "done" {
				if ctx.Err() != nil {
					m.mu.Unlock()
					return
				}
				m.last = mergeSnapshot(m.last, p, p.Current, m.currentNow().UTC())
				m.current = m.last
				m.current.Status = "scanning"
				m.current.Scan = &ScanProgress{Current: p.Current, Files: p.Files, Bytes: p.Bytes}
				emit := m.current
				m.mu.Unlock()
				m.notify(emit)
				return
			}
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
		result, err := scanFn(ctx, opts, local, onProgress)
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
// preserving other groups' live entries and revoking cross-group path conflicts.
func mergeSnapshot(prev, next Snapshot, scope string, now time.Time) Snapshot {
	for i := range next.Entries {
		next.Entries[i].Cached = false
	}
	if scope == ScopeAll || scope == "" {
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
	// A worktree refresh also replaces the unregistered folders measured with it.
	_, hasDerived := next.Groups[ScopeUntracked]
	replace := func(g string) bool { return g == scope || scope == ScopeWorktrees && hasDerived && g == ScopeUntracked }
	out := prev
	out.Status = "done"
	out.Error = ""
	out.ScannedAt = &now
	newKeys := make(map[string]bool, len(next.Entries))
	var replacement []Entry
	for _, e := range next.Entries {
		if replace(e.Group) {
			newKeys[procutil.PathKey(e.Path)] = true
			replacement = append(replacement, e)
		}
	}
	mergedEntries := make([]Entry, 0, len(prev.Entries)+len(replacement))
	for _, e := range prev.Entries {
		if replace(e.Group) {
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

	// Preserve metadata for groups outside this refresh.
	out.Groups = computeGroupMeta(out.Entries, next.Truncated, next.TruncatedReason, prev.Groups, replace, now)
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
		if e.CleanKind != "" && !e.Cached && e.original != nil {
			cleanBytes += e.Bytes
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
	anchoredPath := procutil.ResolveParent(p)
	for _, e := range entries {
		if e.Group == "untracked" && e.original != nil && link(e.original) && procutil.SamePath(anchoredPath, procutil.ResolveParent(e.Path)) {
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
	Path             string   `json:"path"`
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
	FreeDelta  map[string]int64 `json:"freeDelta,omitempty"`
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

var ErrInvalidTargets = errors.New("invalid storage targets or missing confirmation")

func (m *Manager) Clean(ctx context.Context, s Sources, t Target) (int64, error) {
	if t.Kind == Directory || t.Kind == ForceWorktree || t.Kind == KeepBranchWorktree {
		return 0, ErrUnsafe
	}
	result, err := m.cleanTargets(ctx, s, []Target{t}, false, false)
	return result.FreedBytes, err
}

func (m *Manager) CleanWorktrees(ctx context.Context, s Sources, targets []Target, confirmed bool) (BatchResult, error) {
	seen := map[string]bool{}
	if len(targets) == 0 {
		return BatchResult{}, ErrInvalidTargets
	}
	for _, t := range targets {
		if (t.Kind == Directory || t.Kind == ForceWorktree) && !confirmed || worktreeKind(t.Kind) && t.ProjectID == "" || t.Path == "" || seen[t.Path] {
			return BatchResult{}, ErrInvalidTargets
		}
		seen[t.Path] = true
	}
	return m.cleanTargets(ctx, s, targets, true, confirmed)
}

func (m *Manager) cleanTargets(ctx context.Context, s Sources, targets []Target, batch, confirmed bool) (BatchResult, error) {
	var result BatchResult
	runCtx, end, err := m.BeginRemoval()
	if err != nil {
		return result, err
	}
	refresh := false
	defer func() {
		end()
		if refresh {
			m.StartScanWithOptions(ScanOptions{Scope: ScopeUntracked}, true)
		}
	}()
	m.mu.Lock()
	v := m.last
	invalid := s.SnapshotScannedAt != nil && !m.current.MatchesScan(*s.SnapshotScannedAt)
	m.mu.Unlock()
	if invalid {
		return result, ErrUnsafe
	}
	v.Entries = slices.Clone(v.Entries)
	entries := map[Target]*Entry{}
	for i := range v.Entries {
		e := &v.Entries[i]
		if e.CleanKind != "" && !e.Cached && e.original != nil && e.SizeState == SizeComplete {
			entries[Target{Kind: e.CleanKind, Path: e.Path, ProjectID: e.ProjectID}] = e
		}
	}
	items := make([]Entry, len(targets))
	for i, t := range targets {
		e := entries[t]
		if e == nil {
			return result, ErrUnsafe
		}
		if !confirmed && (e.Detached || e.Status != nil && len(e.Status.Ignored) > 0) {
			return result, ErrInvalidTargets
		}
		items[i] = *e
	}
	// Rediscover candidate roots once per batch. Each cache is still validated
	// against its current files and directory identity just before go clean.
	if discover := s.BuildRoots; discover != nil {
		roots := sync.OnceValue(func() []Entry { return discover(runCtx) })
		s.BuildRoots = func(context.Context) []Entry { return roots() }
	}
	type sample struct {
		dir  string
		free uint64
	}
	before := map[string]sample{}
	for _, e := range items {
		dir := filepath.Dir(e.Path)
		if vol, err := volume(dir); err == nil {
			before[vol.Name] = sample{dir, vol.Free}
		}
	}
	result, singleErr := s.RemoveBatch(ctx, runCtx, items, s.cleanWithResult, m.reportCleanup)
	result.FreeDelta = map[string]int64{}
	v.Volumes = slices.Clone(v.Volumes)
	for name, old := range before {
		if vol, err := volume(old.dir); err == nil && vol.Name == name {
			delta := int64(vol.Free) - int64(old.free)
			result.FreeDelta[name] = delta
			for j, item := range v.Volumes {
				if item.Name == name {
					v.Volumes[j] = vol
				}
			}
		}
	}
	removed := map[string]bool{}
	var failure *WorktreeError
	if !batch && singleErr != nil && !errors.As(singleErr, &failure) {
		result.Results = nil
	}
	changed := len(result.Results) > 0
	for i, r := range result.Results {
		e := entries[targets[i]]
		if !r.Removed {
			e.CleanKind = ""
			e.PRNumber = 0
			e.PathExists = &r.PathExists
			switch r.Reason {
			case "partial_removed", "remove_timeout", "remove_failed", "in_use":
				e.Counts = Counts{}
				e.TopChildren = nil
				e.SizeState = SizeUnmeasured
			}
			e.Lifecycle, e.TopicID, e.AgentIDs = r.Reason, r.TopicID, r.AgentIDs
			continue
		}
		refresh = refresh || e.Group == ScopeBuild
		removed[e.Path] = true
	}
	if changed {
		v.Entries = slices.DeleteFunc(v.Entries, func(e Entry) bool { return removed[e.Path] })
		if v.Groups != nil {
			v.Groups = computeGroupMeta(v.Entries, false, "", v.Groups, nil, m.currentNow().UTC())
		}
		recomputeTotals(&v)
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
		m.notify(final)
	}
	if batch && len(result.Results) == len(items) {
		singleErr = nil
	}
	return result, singleErr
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
		if old.Stopping && old.CurrentPath != p.CurrentPath {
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

// RemoveBatch verifies all requested PRs once, then checks each live target immediately before removal.
// Topic requests supply registered worktrees, storage requests supply completed scan entries.
func (s Sources) RemoveBatch(ctx, runCtx context.Context, items []Entry, remove func(context.Context, Entry, *BranchResult) error, report func(CleanupProgress) bool) (BatchResult, error) {
	var result BatchResult
	var keys []PRKey
	for _, e := range items {
		if e.PRNumber > 0 || e.RequireProof {
			keys = append(keys, e.PRKey)
		}
	}
	p := CleanupProgress{Phase: "checking", Total: len(items)}
	if report != nil && len(items) > 0 {
		p.CurrentPath = items[0].Path
		report(p)
		runCtx = context.WithValue(runCtx, cleanupKey{}, func(phase string) { p.Phase = phase; report(p) })
	}
	var verified Verification
	if len(keys) > 0 && s.Verify != nil {
		verifyCtx, cancel := context.WithCancel(ctx)
		stop := context.AfterFunc(runCtx, cancel)
		verified = s.Verify(verifyCtx, keys)
		stop()
		cancel()
	}
	var err error
	for i, e := range items {
		if ctx.Err() != nil || runCtx.Err() != nil {
			return result, errors.Join(ctx.Err(), runCtx.Err())
		}
		p.Phase, p.CurrentPath, p.Completed = "checking", e.Path, i
		if report != nil && !report(p) {
			return result, nil
		}
		r := WorktreeResult{}
		err = nil
		if e.PRNumber > 0 || e.RequireProof {
			proof := verified.Proofs[e.PRKey]
			e.PRNumber, e.MergeOID = proof.Number, proof.MergeOID
			if proof.Number <= 0 || proof.MergeOID == "" {
				err = ErrUnsafe
			}
		}
		if err == nil {
			err = remove(runCtx, e, &r.BranchResult)
		}
		if err != nil {
			r.Reason = "check_failed"
			var failure *WorktreeError
			if errors.As(err, &failure) {
				r = failure.WorktreeResult
			}
			r.PathExists = unchanged(e)
			p.Skipped++
		} else {
			r.Removed = true
			result.FreedBytes += e.Bytes
			p.Removed++
		}
		r.Path = e.Path
		result.Results = append(result.Results, r)
	}
	return result, err
}
