package storage

import (
	"context"
	"crypto/rand"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	goruntime "runtime"
	"sort"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

var rotated = regexp.MustCompile(`^server\.log\.[0-9]+$`)

// Resolve the configured parent, never a cleanup target itself.
func anchored(p string) string {
	if !filepath.IsAbs(p) {
		return p
	}
	dir, err := resolveRoot(filepath.Dir(p))
	if err != nil {
		return p
	}
	return filepath.Join(dir, filepath.Base(p))
}

func cacheDir() string {
	p, err := os.UserCacheDir()
	if err != nil {
		return ""
	}
	return anchored(filepath.Join(p, "clowder", "dsh-bridge"))
}

func (s Sources) dataEntries(ctx context.Context) ([]Entry, error) {
	s.DataPath = anchored(s.DataPath)
	db := filepath.Base(s.DataPath)
	dir := filepath.Dir(s.DataPath)
	items, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	cats := map[string]string{
		"memory.db": "memory", "memory.db-wal": "memory", "memory.db-shm": "memory",
		"feedback.json": "config", "friends.json": "config", "relay.json": "config", "server.json": "config", "storage-cache.json": "config",
		db:                  "database",
		db + "-wal":         "database",
		db + "-shm":         "database",
		db + ".commons":     "commons",
		db + ".attachments": "attachments",
		db + ".works":       "works",
		db + ".visuals":     "visuals",
		"library":           "library",
		"accounts.json":     "accounts",
		"account-profiles":  "accounts",
		"companion":         "companion",
		"plugins":           "plugins",
		"server.log":        "log",
	}
	var out []Entry
	add := func(cat, path, kind string) {
		out = append(out, Entry{Group: "clowder", Category: cat, Path: path, CleanKind: kind})
	}
	for _, item := range items {
		name := item.Name()
		cat, kind := cats[name], ""
		if cat == "" {
			cat = "other"
			if rotated.MatchString(name) {
				cat, kind = "logs", "rotated_log"
			}
		}
		add(cat, filepath.Join(dir, name), kind)
		if cat == "database" || cat == "accounts" || cat == "other" || cat == "logs" {
			out[len(out)-1].Name = name
		}
	}
	add("backups", filepath.Join(dir, "library", "backups"), "library_backup")
	home := runtime.ResolveHostHomeDir()
	add("sessions", filepath.Join(home, ".clowder", "pi-sessions"), "")
	add("browser", filepath.Join(home, "Clowder Browser Extension"), "")
	if goruntime.GOOS == "windows" {
		if root, err := os.UserConfigDir(); err == nil {
			add("desktop_webview", filepath.Join(root, "clowder-desktop.exe", "EBWebView"), "")
			add("quick_browser", filepath.Join(root, "Clowder AI", "QuickBrowser"), "")
		}
	}
	kind := ""
	if s.DSHIdle != nil && s.DSHIdle(ctx) {
		kind = "dsh_cache"
	}
	add("bridge", cacheDir(), kind)
	return out, nil
}

func (s Sources) Scan(ctx context.Context, progress func(Snapshot)) (Snapshot, error) {
	if !ValidScope(s.Scope) {
		return Snapshot{}, errors.New("invalid scan scope")
	}
	if !filepath.IsAbs(s.DataPath) {
		return Snapshot{}, errors.New("missing database path")
	}
	scope := s.Scope
	defaultFast := scope == ""
	wantClowder := defaultFast || scope == ScopeAll || scope == ScopeClowder
	wantWorktrees := defaultFast || scope == ScopeAll || scope == ScopeWorktrees
	wantUntracked := defaultFast || scope == ScopeAll || scope == ScopeUntracked
	wantCLI := scope == ScopeAll || scope == ScopeCLI

	var entries []Entry
	var knownOnly []Entry
	var err error
	if wantClowder {
		entries, err = s.dataEntries(ctx)
		if err != nil {
			return Snapshot{}, err
		}
	} else {
		if data, derr := s.dataEntries(ctx); derr == nil {
			knownOnly = append(knownOnly, data...)
		}
	}

	var worktreeErr error
	var trees []Entry
	var untracked []Entry
	if (wantWorktrees || wantUntracked) && s.Worktrees != nil {
		if progress != nil {
			progress(Snapshot{Status: "scanning", Current: "worktrees", Scan: &ScanProgress{Current: "worktrees", Scope: scope, Full: s.Full}})
		}
		var all []Entry
		all, worktreeErr = s.Worktrees(ctx)
		for _, e := range all {
			if e.Group == "untracked" {
				if wantUntracked {
					untracked = append(untracked, e)
				} else {
					knownOnly = append(knownOnly, e)
				}
			} else {
				if wantWorktrees {
					trees = append(trees, e)
				} else {
					knownOnly = append(knownOnly, e)
				}
			}
		}
	}

	cli := cliEntries()
	var unmeasuredCLI []Entry
	if wantCLI {
		entries = append(entries, cli...)
	} else {
		knownOnly = append(knownOnly, cli...)
		if defaultFast {
			for _, e := range cli {
				if !filepath.IsAbs(e.Path) {
					continue
				}
				e.SizeState = SizeUnmeasured
				unmeasuredCLI = append(unmeasuredCLI, e)
			}
		}
	}

	var keys []PRKey
	if wantWorktrees {
		for _, e := range trees {
			if e.PRKey.Owner != "" {
				keys = append(keys, e.PRKey)
			}
		}
	}
	var done chan Verification
	if len(keys) > 0 && s.Verify != nil {
		done = make(chan Verification, 1)
		go func() { done <- s.Verify(ctx, keys) }()
	}

	toScan := make([]Entry, 0, len(entries)+len(trees)+len(untracked))
	toScan = append(toScan, entries...)
	toScan = append(toScan, trees...)
	toScan = append(toScan, untracked...)

	result := scanRootsWithVerify(ctx, s, toScan, knownOnly, 500000, done, progress)
	result.WorktreeCheckFailed = worktreeErr != nil

	// Post-process untracked entries strictly by structure and live verification.
	// Only inspect complete entries while not canceled; incomplete items stay read-only.
	for i := range result.Entries {
		e := &result.Entries[i]
		if e.Group != "untracked" {
			continue
		}
		if e.CleanKind == CleanKindUntrackedShell && e.CleanTargetID != "" {
			result.CleanBytes -= e.Bytes
			e.CleanKind = ""
			e.CleanTargetID = ""
		}
		if result.WorktreeCheckFailed || e.SizeState != SizeComplete || e.original == nil || e.UnreadableCount > 0 || ctx.Err() != nil {
			if e.Category == "" {
				e.Category = UntrackedNormal
			}
			continue
		}
		e.Category = ClassifyUntrackedCtx(ctx, e.Path, e.original)
		if e.Category == UntrackedEmptyDir && e.SkippedCount == 0 {
			e.CleanKind = CleanKindUntrackedShell
			result.grantCleanup(e)
		} else if e.Category == UntrackedLinkShell {
			e.CleanKind = CleanKindUntrackedShell
			result.grantCleanup(e)
		}
	}

	if len(unmeasuredCLI) > 0 {
		result.Entries = append(result.Entries, unmeasuredCLI...)
	}

	now := time.Now().UTC()
	result.Groups = computeGroupMeta(result.Entries, result.Truncated, result.TruncatedReason, nil, func(g string) bool {
		if g == "cli" {
			return wantCLI
		}
		return (g == "clowder" && wantClowder) || (g == "worktrees" && wantWorktrees) || (g == "untracked" && wantUntracked)
	}, now)
	return result, nil
}

// RootKey resolves aliases for matching only. Never add a caller-supplied path to the inventory.
func RootKey(p string) string {
	if !filepath.IsAbs(p) {
		return ""
	}
	fi, err := os.Stat(p)
	if err != nil || (!fi.IsDir() && !fi.Mode().IsRegular()) {
		return ""
	}
	resolved, err := resolveRoot(p)
	if err != nil {
		return ""
	}
	return procutil.PathKey(resolved)
}

func scanRoots(ctx context.Context, s Sources, entries []Entry, limit int, progress func(Snapshot)) Snapshot {
	return scanRootsWithVerify(ctx, s, entries, nil, limit, nil, progress)
}

func prepareScanRoots(ctx context.Context, w *walker, entries []Entry) []Entry {
	var roots []Entry
	for _, e := range entries {
		if ctx.Err() != nil {
			break
		}
		if !filepath.IsAbs(e.Path) {
			continue
		}
		if e.Group == "untracked" {
			fi, err := os.Lstat(e.Path)
			if err != nil {
				continue
			}
			if link(fi) {
				e.original = fi
				e.Category = UntrackedLinkShell
				e.SizeState = SizeComplete
				w.finish(e)
				continue
			}
			if !fi.IsDir() {
				continue
			}
		}
		if e.Group == "clowder" {
			if fi, err := os.Lstat(e.Path); err == nil && link(fi) {
				e.SkippedCount++
				w.finish(e)
				continue
			}
		}
		p, err := resolveRoot(e.Path)
		if err != nil {
			if !os.IsNotExist(err) {
				e.UnreadableCount++
				w.finish(e)
			}
			continue
		}
		if (e.Category == "backups" || e.Group == "untracked") && !procutil.SamePath(p, e.Path) {
			e.SkippedCount++
			w.finish(e)
			continue
		}
		key := procutil.PathKey(p)
		if w.roots[key] {
			// A shared root can only be accounted for once and must remain read-only.
			for i := range roots {
				if roots[i].Group != e.Group && procutil.SamePath(roots[i].Path, p) {
					roots[i].CleanKind = ""
					roots[i].PRKey = PRKey{}
				}
			}
			continue
		}
		w.roots[key] = true
		e.Path = p
		fi, err := os.Lstat(e.Path)
		if err != nil {
			e.UnreadableCount++
			w.finish(e)
			continue
		}
		e.original = fi
		if e.CleanKind == "rotated_log" && !fi.Mode().IsRegular() || e.CleanKind != "rotated_log" && !fi.IsDir() {
			e.CleanKind = ""
		}
		e.SizeState = SizeUnmeasured
		roots = append(roots, e)
	}
	return roots
}

func scanRootsWithVerify(ctx context.Context, s Sources, entries []Entry, knownOnly []Entry, limit int, done chan Verification, progress func(Snapshot)) Snapshot {
	w := walker{ctx: ctx, sources: s, limit: limit, full: s.Full, progress: progress, roots: map[string]bool{}, volumes: map[string]bool{}}
	// Register cross-group known roots for overlap protection without measuring them.
	for _, e := range knownOnly {
		if !filepath.IsAbs(e.Path) {
			continue
		}
		if p, err := resolveRoot(e.Path); err == nil {
			w.roots[procutil.PathKey(p)] = true
		} else {
			w.roots[procutil.PathKey(e.Path)] = true
		}
	}
	roots := prepareScanRoots(ctx, &w, entries)
	priority := RootKey(s.PriorityPath)
	verifiedMerged := map[PRKey]Proof{}
	rank := func(e Entry) int {
		if priority != "" && procutil.PathKey(e.Path) == priority {
			return 0
		}
		if e.Group == "worktrees" && e.CleanKind == "merged_worktree" {
			return 1
		}
		if e.Group == "clowder" && e.CleanKind != "" {
			return 1
		}
		if e.Group == "worktrees" {
			if proof, ok := verifiedMerged[e.PRKey]; ok && proof.Number > 0 && proof.MergeOID != "" {
				return 2
			}
			return 3
		}
		if e.Group == "cli" {
			return 5
		}
		// Read-only clowder items (including browser caches) and untracked run after worktrees.
		return 4
	}
	sort.SliceStable(roots, func(i, j int) bool { return rank(roots[i]) < rank(roots[j]) })
	if progress != nil {
		progress(Snapshot{Status: "scanning", Entries: append(append([]Entry{}, w.result.Entries...), roots...)})
	}
	walkCtx := ctx
	var cancel context.CancelFunc
	if !s.Full {
		walkCtx, cancel = context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
	}
	w.ctx = walkCtx

	var verification *Verification
	applyProofs := func(v Verification) {
		verification = &v
		w.result.PRHint = v.PRHint
		for k, proof := range v.Proofs {
			if proof.Number > 0 && proof.MergeOID != "" {
				verifiedMerged[k] = proof
			}
		}
	}

	joinedBeforeWorktrees := false
	for idx := 0; idx < len(roots); idx++ {
		e := roots[idx]
		// Before measuring unverified worktrees, briefly wait for in-flight PR verification
		// so confirmed-merged worktrees can move ahead of unmerged ones.
		if done != nil && !w.stop() {
			if !joinedBeforeWorktrees && e.Group == "worktrees" && rank(e) >= 3 {
				joinedBeforeWorktrees = true
				timer := time.NewTimer(2 * time.Second)
				select {
				case v := <-done:
					timer.Stop()
					done = nil
					applyProofs(v)
					rem := roots[idx:]
					sort.SliceStable(rem, func(i, j int) bool { return rank(rem[i]) < rank(rem[j]) })
					e = roots[idx]
				case <-timer.C:
				case <-walkCtx.Done():
					timer.Stop()
				}
			} else if joinedBeforeWorktrees {
				// Consume late proofs non-blockingly at subsequent root boundaries.
				select {
				case v := <-done:
					done = nil
					applyProofs(v)
					rem := roots[idx:]
					sort.SliceStable(rem, func(i, j int) bool { return rank(rem[i]) < rank(rem[j]) })
					e = roots[idx]
				default:
				}
			}
		}
		if w.stop() {
			w.finish(e)
			continue
		}
		w.result.Current = e.Group
		fi := e.original
		w.dev = device(e.Path, fi)
		if !w.volumes[w.dev] {
			w.volumes[w.dev] = true
			if v, err := volume(e.Path); err == nil {
				w.result.Volumes = append(w.result.Volumes, v)
			}
		}
		w.seen = map[uint64]bool{}
		w.measure(e)
	}
	if done != nil {
		if ctx.Err() == nil {
			v := <-done
			applyProofs(v)
		}
	}
	for i := range w.result.Entries {
		e := &w.result.Entries[i]
		if verification != nil {
			e.PR = verification.Facts[e.PRKey]
		}
		if proof, ok := verifiedMerged[e.PRKey]; ok && proof.Number > 0 && proof.MergeOID != "" && e.Lifecycle == "unmerged" {
			e.Lifecycle = "merged"
			e.PRNumber = proof.Number
			e.MergeOID = proof.MergeOID
			if e.SizeState == SizeComplete && e.original != nil && e.original.IsDir() && e.CleanTargetID == "" {
				e.CleanKind = "merged_worktree"
				w.result.grantCleanup(e)
			}
		} else if e.CleanKind == KeepBranchWorktree || e.CleanKind == ForceWorktree {
			e.SingleOnly = e.CleanKind == ForceWorktree || e.PR == nil || e.PR.Different || (e.PR.State != "MERGED" && e.PR.State != "CLOSED")
			w.result.grantCleanup(e)
		}
	}
	w.result.Status = "done"
	return w.result
}

func (w *walker) measure(e Entry) {
	w.walk(&e, e.Path, e.original, 0)
	e.SizeState = SizeComplete
	if w.result.Truncated {
		e.SizeState = SizePartial
	}
	w.finish(e)
}

func (w *walker) finish(e Entry) {
	w.result.Dirs += e.Dirs
	w.result.SkippedCount += e.SkippedCount
	w.result.UnreadableCount += e.UnreadableCount
	if (!worktreeKind(e.CleanKind) && e.UnreadableCount+e.SkippedCount > 0) || e.SizeState != SizeComplete || e.original == nil {
		e.CleanKind = ""
	}
	if e.Bytes == 0 && !worktreeKind(e.CleanKind) && e.CleanKind != CleanKindUntrackedShell {
		e.CleanKind = ""
	}
	if e.CleanKind != "" && e.CleanKind != KeepBranchWorktree && e.CleanKind != ForceWorktree {
		w.result.grantCleanup(&e)
	}
	w.result.Entries = append(w.result.Entries, e)
}

func (s *Snapshot) grantCleanup(e *Entry) {
	e.CleanTargetID = rand.Text()
	s.CleanBytes += e.cleanBytes()
}

// Untracked inventories direct children without resolving a link to its target.
func Untracked(parent string, registered map[string]bool) (out []Entry) {
	dir := anchored(filepath.Join(parent, "worktrees"))
	if _, err := os.Lstat(filepath.Join(parent, ".git")); !os.IsNotExist(err) {
		return nil
	}
	fi, err := os.Lstat(dir)
	if err != nil || link(fi) || !fi.IsDir() || registered[procutil.PathKey(dir)] {
		return nil
	}
	if _, err := os.Lstat(filepath.Join(dir, ".git")); !os.IsNotExist(err) {
		return nil
	}
	items, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	for _, item := range items {
		p := filepath.Join(dir, item.Name())
		if registered[procutil.PathKey(p)] {
			continue
		}
		fi, err := item.Info()
		if err != nil || (!fi.IsDir() && !link(fi)) {
			continue
		}
		if !link(fi) {
			if _, err := os.Lstat(filepath.Join(p, ".git")); !os.IsNotExist(err) {
				continue
			}
		}
		out = append(out, Entry{Path: p, Name: item.Name(), Group: "untracked", Category: "untracked"})
	}
	return out
}

func computeGroupMeta(entries []Entry, truncated bool, truncatedReason string, prev map[string]GroupMeta, scanned func(string) bool, now time.Time) map[string]GroupMeta {
	groups := map[string]GroupMeta{}
	for g, m := range prev {
		groups[g] = m
	}
	counts := map[string][2]int{}
	for _, e := range entries {
		c := counts[e.Group]
		c[1]++
		if e.SizeState == SizeComplete {
			c[0]++
		}
		counts[e.Group] = c
	}
	// Ensure explicitly scanned groups are always reset even when they now contain 0 entries.
	allGroups := map[string]bool{}
	for g := range groups {
		allGroups[g] = true
	}
	for g := range counts {
		allGroups[g] = true
	}
	for _, g := range []string{ScopeClowder, ScopeWorktrees, ScopeUntracked, ScopeCLI} {
		allGroups[g] = true
	}
	for g := range allGroups {
		c := counts[g]
		if scanned != nil && scanned(g) {
			t := now
			meta := GroupMeta{
				ScannedAt:     &t,
				Cached:        false,
				CompleteCount: c[0],
				TotalCount:    c[1],
			}
			if truncated && c[0] < c[1] {
				meta.Truncated = true
				meta.TruncatedReason = truncatedReason
			}
			groups[g] = meta
		} else if _, existed := prev[g]; existed || c[1] > 0 {
			meta := groups[g]
			meta.CompleteCount = c[0]
			meta.TotalCount = c[1]
			if c[1] == 0 {
				meta.Truncated = false
				meta.TruncatedReason = ""
			}
			groups[g] = meta
		}
	}
	return groups
}
