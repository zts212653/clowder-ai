package storage

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	goruntime "runtime"
	"slices"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

var rotated = regexp.MustCompile(`^server\.log\.[0-9]+$`)

func cacheDir() string {
	p, err := os.UserCacheDir()
	if err != nil {
		return ""
	}
	return procutil.ResolveParent(filepath.Join(p, "clowder", "dsh-bridge"))
}

func (s Sources) dataEntries(ctx context.Context) ([]Entry, error) {
	s.DataPath = procutil.ResolveParent(s.DataPath)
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
	if s.ScratchRoots != nil {
		localScratch := s.DataPath + ".scratch"
		localScratchName := db + ".scratch"
		for _, root := range s.ScratchRoots(ctx) {
			if procutil.SamePath(root, localScratch) ||
				(procutil.SamePath(filepath.Base(root), localScratchName) && procutil.SamePath(procutil.ResolveParent(root), localScratch)) {
				continue
			}
			add("other", root, "")
			out[len(out)-1].Name = root
		}
	}
	add("backups", filepath.Join(dir, "library", "backups"), "library_backup")
	home := procutil.HostHomeDir()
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
	all := s.Scope == "" || s.Scope == ScopeAll
	want := func(g string) bool { return all || s.Scope == g || s.Scope == ScopeWorktrees && g == ScopeUntracked }
	var result Snapshot
	data, err := s.dataEntries(ctx)
	if err != nil && want(ScopeClowder) {
		return result, err
	}
	cli := cliEntries()
	var trees, build []Entry
	var treeErr error
	ready := make(chan struct{})
	if (want(ScopeWorktrees) || want(ScopeUntracked)) && s.Worktrees != nil {
		go func() { defer close(ready); trees, treeErr = s.Worktrees(ctx) }()
	} else {
		close(ready)
	}
	scan := func(group string, entries, known []Entry, done chan Verification) {
		if !want(group) || ctx.Err() != nil {
			return
		}
		walkCtx := ctx
		if !s.Full {
			var cancel context.CancelFunc
			walkCtx, cancel = context.WithTimeout(ctx, 120*time.Second)
			defer cancel()
		}
		v := scanRootsWithVerify(walkCtx, s, entries, known, 2_000_000, done, progress)
		if ctx.Err() != nil {
			return
		}
		v.Current = group
		if group == ScopeWorktrees || group == ScopeUntracked {
			v.WorktreeCheckFailed = treeErr != nil
		}
		if group == ScopeUntracked && !v.WorktreeCheckFailed {
			for i := range v.Entries {
				e := &v.Entries[i]
				if e.SizeState != SizeComplete || e.original == nil || e.UnreadableCount > 0 {
					continue
				}
				e.Category = ClassifyUntrackedCtx(ctx, e.Path, e.original)
				if e.Category == UntrackedEmptyDir && e.SkippedCount == 0 || e.Category == UntrackedLinkShell {
					e.CleanKind = CleanKindUntrackedShell
				} else if e.original.IsDir() && e.SkippedCount == e.links {
					e.CleanKind = Directory
				}
			}
		}
		result = mergeSnapshot(result, v, group, time.Now().UTC())
		if progress != nil && all {
			progress(v)
		}
	}
	scan(ScopeClowder, data, cli, nil)
	if ctx.Err() == nil && s.BuildRoots != nil && (want(ScopeBuild) || want(ScopeUntracked) || want(ScopeWorktrees)) {
		build = s.BuildRoots(ctx)
	}
	known := slices.Concat(data, cli)
	scan(ScopeBuild, build, known, nil)
	<-ready
	var keys []PRKey
	var registered, other []Entry
	for _, e := range trees {
		if e.Group == ScopeUntracked {
			other = append(other, e)
			continue
		}
		registered = append(registered, e)
		if e.PRKey.Owner != "" {
			keys = append(keys, e.PRKey)
		}
	}
	var done chan Verification
	if want(ScopeWorktrees) && len(keys) > 0 && s.Verify != nil {
		done = make(chan Verification, 1)
		go func() { done <- s.Verify(ctx, keys) }()
	}
	known = append(known, build...)
	scan(ScopeWorktrees, registered, known, done)
	scan(ScopeUntracked, other, append(known, registered...), nil)
	scan(ScopeCLI, cli, slices.Concat(data, build, trees), nil)
	return result, ctx.Err()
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
	resolved, err := procutil.EvalPath(p)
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
				// Force Windows to load the link identity while the scan still owns it.
				if !os.SameFile(fi, fi) {
					continue
				}
				e.original = fi
				e.Category = UntrackedLinkShell
				e.SizeState = SizeComplete
				w.finish(e)
				continue
			}
			if !fi.IsDir() && !fi.Mode().IsRegular() {
				continue
			}
		}
		if e.Group == "clowder" || e.Group == ScopeBuild {
			if fi, err := os.Lstat(e.Path); err == nil && link(fi) {
				e.SkippedCount++
				w.finish(e)
				continue
			}
		}
		p, err := inspectRoot(e.Path, &e.original)
		if err != nil {
			if !os.IsNotExist(err) {
				e.UnreadableCount++
				w.finish(e)
			}
			continue
		}
		if (e.Category == "backups" || e.Group == "untracked" || e.Group == ScopeBuild) && !procutil.SamePath(p, e.Path) {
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
		fi := e.original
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
		if p, err := procutil.EvalPath(e.Path); err == nil {
			w.roots[procutil.PathKey(p)] = true
		} else {
			w.roots[procutil.PathKey(e.Path)] = true
		}
	}
	roots := prepareScanRoots(ctx, &w, entries)
	priority := RootKey(s.PriorityPath)
	if priority != "" {
		for i, e := range roots {
			if procutil.PathKey(e.Path) == priority {
				roots[0], roots[i] = roots[i], roots[0]
				break
			}
		}
	}
	for _, e := range roots {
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
	var verification Verification
	if done != nil {
		select {
		case verification = <-done:
			w.result.PRHint = verification.PRHint
		case <-ctx.Done():
		}
	}
	for i := range w.result.Entries {
		e := &w.result.Entries[i]
		e.PR = verification.Facts[e.PRKey]
		if proof, ok := verification.Proofs[e.PRKey]; ok && proof.Number > 0 && proof.MergeOID != "" && e.Lifecycle == "unmerged" {
			e.Lifecycle = "merged"
			e.PRNumber = proof.Number
			e.MergeOID = proof.MergeOID
			if e.SizeState == SizeComplete && e.original != nil && e.original.IsDir() {
				e.CleanKind = "merged_worktree"
				w.result.grantCleanup(e)
			}
		} else if e.CleanKind == KeepBranchWorktree || e.CleanKind == ForceWorktree {
			w.result.grantCleanup(e)
		}
	}
	w.result.Status = "done"
	return w.result
}

func (w *walker) measure(e Entry) {
	w.walk(&e, e.Path, e.original, 0)
	if e.CleanKind == "go_cache" && time.Since(time.UnixMilli(e.ModTime)) < 24*time.Hour {
		e.CleanKind = "shared_go_cache"
	}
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
	s.CleanBytes += e.Bytes
}

// Untracked inventories direct children without resolving a link to its target.
func Untracked(parent string, registered map[string]bool) (out []Entry) {
	dir := procutil.ResolveParent(filepath.Join(parent, "worktrees"))
	if _, err := os.Lstat(filepath.Join(filepath.Dir(dir), ".git")); !os.IsNotExist(err) {
		return nil
	}
	fi, err := os.Lstat(dir)
	if err != nil || link(fi) || !fi.IsDir() || registered[procutil.PathKey(dir)] {
		return nil
	}
	if _, err := os.Lstat(filepath.Join(dir, ".git")); !os.IsNotExist(err) {
		return nil
	}
	return Derived(dir, "", registered, nil)
}

// Derived inventories direct non-repository children, optionally matching a sibling prefix.
func Derived(dir, prefix string, registered, worktrees map[string]bool) (out []Entry) {
	dir = procutil.ResolveParent(dir)
	inContainer := worktrees == nil && strings.HasSuffix(strings.ToLower(filepath.Base(dir)), "-worktrees")
	items, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	for _, item := range items {
		if ProtectedName(item.Name()) || (!strings.HasPrefix(item.Name(), prefix) && !strings.EqualFold(item.Name(), prefix+"worktrees")) || strings.EqualFold(item.Name(), "worktrees") {
			continue
		}
		p := filepath.Join(dir, item.Name())
		key := procutil.PathKey(p)
		if registered[key] {
			continue
		}
		fi, err := item.Info()
		if err != nil || (!fi.IsDir() && !link(fi) && !(inContainer && fi.Mode().IsRegular())) {
			continue
		}
		if fi.IsDir() && !link(fi) {
			if _, err := os.Lstat(filepath.Join(p, ".git")); !os.IsNotExist(err) {
				continue
			}
		}
		if i := strings.LastIndexByte(key, '-'); i >= 0 && strings.EqualFold(key[i:], "-worktrees") && worktrees[key[:i]+"-worktrees"] {
			if fi.IsDir() && !link(fi) && (prefix == "" || strings.EqualFold(item.Name(), prefix+"worktrees")) {
				out = append(out, Derived(p, "", registered, nil)...)
			}
			continue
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
	for _, g := range []string{ScopeClowder, ScopeWorktrees, ScopeUntracked, ScopeCLI, ScopeBuild} {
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

// ProtectedName excludes Git metadata and private application data from directory removal.
func ProtectedName(name string) bool {
	switch strings.ToLower(name) {
	case ".git", ".clowder-scratch", "clowder.db", "memory.db", "account-profiles":
		return true
	}
	return false
}

// Go stores executable outputs in a hash-d directory, ordinary outputs as files.
func cacheItem(depth int, name string, fi os.FileInfo) bool {
	switch depth {
	case 0:
		return fi.IsDir() && bucket.MatchString(name) || fi.Mode().IsRegular() && (name == "README" || name == "trim.txt" || name == "testexpire.txt")
	case 1:
		return artifact.MatchString(name) && (fi.Mode().IsRegular() || fi.IsDir() && strings.HasSuffix(name, "-d"))
	case 2:
		return fi.Mode().IsRegular() && (goruntime.GOOS != "windows" && fi.Mode()&0111 != 0 || strings.HasSuffix(strings.ToLower(name), ".exe"))
	}
	return false
}

var bucket = regexp.MustCompile("^[0-9a-f]{2}$")
var artifact = regexp.MustCompile("^[0-9a-f]{64}-[ad]$")

// BuildCaches inspects only direct children of Temp and two levels of project containers.
func BuildCaches(ctx context.Context, containers []string) (out []Entry) {
	raw, err := procutil.CommandContext(ctx, "go", "env", "GOCACHE").Output()
	if err != nil {
		return nil
	}
	shared := procutil.ResolveParent(strings.TrimSpace(string(raw)))
	add := func(p string) bool {
		if !filepath.IsAbs(p) || procutil.IsUNCOrDevicePath(p) || !goCache(p) {
			return false
		}
		kind := "go_cache"
		if procutil.SamePath(p, shared) {
			kind = "shared_go_cache"
		}
		out = append(out, Entry{Group: ScopeBuild, Name: filepath.Base(p), Category: "go", Path: p, CleanKind: kind})
		return true
	}
	add(shared)
	var visit func(string, int)
	visit = func(dir string, depth int) {
		entries, _ := os.ReadDir(dir)
		for _, d := range entries {
			if ctx.Err() != nil {
				return
			}
			if !d.IsDir() {
				continue
			}
			p := filepath.Join(dir, d.Name())
			if fi, err := d.Info(); err != nil || link(fi) {
				continue
			}
			if !add(p) && depth > 1 {
				if _, err := os.Lstat(filepath.Join(p, ".git")); os.IsNotExist(err) {
					visit(p, depth-1)
				}
			}
		}
	}
	visit(procutil.ResolveParent(os.TempDir()), 1)
	for _, p := range containers {
		visit(procutil.ResolveParent(p), 2)
	}
	return out
}

func goCache(p string) bool {
	if fi, err := os.Lstat(p); err != nil || link(fi) || !fi.IsDir() {
		return false
	}
	readme := filepath.Join(p, "README")
	if fi, err := os.Lstat(readme); err != nil || link(fi) || !fi.Mode().IsRegular() || fi.Size() > 1024 {
		return false
	}
	b, err := os.ReadFile(readme)
	if err != nil || !strings.HasPrefix(string(b), "This directory holds cached build artifacts from the Go build system.\n") || !strings.Contains(string(b), "go clean -cache") {
		return false
	}
	for i := range 256 {
		fi, err := os.Lstat(filepath.Join(p, fmt.Sprintf("%02x", i)))
		if err != nil || link(fi) || !fi.IsDir() {
			return false
		}
	}
	return true
}
