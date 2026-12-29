package storage

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	goruntime "runtime"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

func TestAllBuiltinHarnessesStorageParity(t *testing.T) {
	t.Parallel()
	dirs := builtinDirs()
	for _, spec := range runtime.BuiltinSpecs() {
		if len(dirs[spec.ID]) == 0 {
			t.Error(spec.ID)
		}
		seen := map[string]bool{}
		for _, p := range dirs[spec.ID] {
			key := procutil.PathKey(p)
			if !filepath.IsAbs(p) || seen[key] {
				t.Errorf("%s invalid or repeated path: %q", spec.ID, p)
			}
			seen[key] = true
		}
		delete(dirs, spec.ID)
	}
	if len(dirs) > 0 {
		t.Fatal(dirs)
	}
}

func file(t *testing.T, p string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("abc"), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestRootsTopAndLimit(t *testing.T) {
	t.Parallel()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	child := filepath.Join(root, "nested")
	for i := range 14 {
		file(t, filepath.Join(root, fmt.Sprint(i)))
	}
	file(t, filepath.Join(child, "f"))
	roots := []Entry{{Path: root}, {Path: child}, {Path: child}}
	v := scanRoots(t.Context(), Sources{}, roots, 100, nil)
	if v.Bytes != 45 || len(v.Entries) != 2 || v.Entries[0].Bytes != 42 || len(v.Entries[0].TopChildren) != 11 || v.Entries[0].TopChildren[10].Bytes != 12 {
		t.Fatal(v)
	}
	v = scanRoots(t.Context(), Sources{}, roots, 3, nil)
	if !v.Truncated || v.Files != 3 {
		t.Fatal(v)
	}
}

func TestLink(t *testing.T) {
	t.Parallel()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	file(t, filepath.Join(root, "f"))
	alias := filepath.Join(root, "alias")
	if err := os.Symlink(root, alias); err != nil {
		t.Skip(err)
	}
	v := scanRoots(t.Context(), Sources{}, []Entry{{Path: alias}, {Path: root}}, 10, nil)
	if v.Files != 1 || v.SkippedCount != 1 {
		t.Fatal(v)
	}
}

func TestCleaning(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	db := filepath.Join(dir, "clowder.db")
	idle := false
	s := Sources{DataPath: db, DSHIdle: func(context.Context) bool { return idle }, Orphan: func(context.Context, string, string) bool { return idle }, RemoveWorktree: func(context.Context, Entry, *BranchResult) error {
		if !idle {
			return ErrUnsafe
		}
		return nil
	}}
	t.Setenv("LOCALAPPDATA", dir)
	t.Setenv("XDG_CACHE_HOME", dir)
	t.Setenv("HOME", dir)
	for _, name := range []string{"clowder.db", "clowder.db-wal", "server.log", "server.log.bak", "memory.db", "clowder.db.commons/workspace.db"} {
		p := filepath.Join(dir, name)
		file(t, p)
		fi, _ := os.Lstat(p)
		for _, kind := range []string{"rotated_log", "library_backup", "orphan_topic_dir", "merged_worktree", "dsh_cache"} {
			if s.clean(t.Context(), Entry{Group: "clowder", Path: p, CleanKind: kind, original: fi}) == nil {
				t.Fatal(p)
			}
		}
	}
	for _, e := range []Entry{
		{Group: "clowder", Path: filepath.Join(dir, "server.log.1"), CleanKind: "rotated_log"},
		{Group: "clowder", Path: filepath.Join(dir, "library", "backups"), CleanKind: "library_backup"},
		{Group: "clowder", Path: filepath.Join(db+".works", "wk_1180bc0d-0"), Category: "works", CleanKind: "orphan_topic_dir"},
		{Group: "clowder", Path: cacheDir(), CleanKind: "dsh_cache"},
		{Group: "worktrees", Path: filepath.Join(dir, "tree"), CleanKind: "merged_worktree"},
	} {
		if !procutil.HasPathPrefix(e.Path, dir) {
			t.Fatal("test cache outside temporary directory")
		}
		if e.CleanKind == "rotated_log" {
			file(t, e.Path)
		} else {
			file(t, filepath.Join(e.Path, "f"))
		}
		e.original, _ = os.Lstat(e.Path)
		idle = false
		if e.CleanKind != "rotated_log" && e.CleanKind != "library_backup" && s.clean(t.Context(), e) == nil {
			t.Fatal(e)
		}
		idle = true
		if err := s.clean(t.Context(), e); err != nil {
			t.Fatal(e, err)
		}
	}
}

func TestCancel(t *testing.T) {
	t.Parallel()
	started := make(chan struct{}, 10)
	m := New(func(ctx context.Context, _ ScanOptions, _ bool, _ func(Snapshot)) (Snapshot, error) {
		started <- struct{}{}
		<-ctx.Done()
		return Snapshot{}, ctx.Err()
	}, func(Snapshot) {})
	if m.Snapshot().Status != "idle" {
		t.Fatal()
	}
	var wg sync.WaitGroup
	for range 10 {
		wg.Go(func() { m.StartScan("", false) })
	}
	wg.Wait()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal()
	}
	m.CancelScan()
	m.Close()
	if len(started) > 0 || m.Snapshot().Status != "canceled" {
		t.Fatal()
	}
}

func directoryLink(t *testing.T, target, alias string) {
	t.Helper()
	if err := os.Symlink(target, alias); err != nil {
		if goruntime.GOOS != "windows" {
			t.Fatal(err)
		}
		if out, err := procutil.Command("cmd", "/c", "mklink", "/J", alias, target).CombinedOutput(); err != nil {
			t.Fatal(string(out), err)
		}
	}
}

func TestAliasedDataRootAndBackupReplacement(t *testing.T) {
	base := t.TempDir()
	t.Setenv("LOCALAPPDATA", base)
	t.Setenv("XDG_CACHE_HOME", base)
	t.Setenv("HOME", base)
	t.Setenv("USERPROFILE", base)
	dir := filepath.Join(base, "data")
	alias := filepath.Join(base, "alias")
	backup := filepath.Join(dir, "library", "backups")
	file(t, filepath.Join(backup, "old"))
	file(t, filepath.Join(dir, "server.log.1"))
	directoryLink(t, dir, alias)

	s := Sources{DataPath: filepath.Join(alias, "clowder.db")}
	ctx := t.Context()
	roots, err := s.dataEntries(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var selected Entry
	var deleted bool
	for _, e := range scanRoots(ctx, s, roots, 500000, nil).Entries {
		switch e.CleanKind {
		case "rotated_log":
			if err := s.clean(ctx, e); err != nil {
				t.Fatal(err)
			}
			deleted = true
		case "library_backup":
			selected = e
		}
	}
	if !deleted || selected.CleanKind == "" {
		t.Fatal("linked ancestor suppressed cleanup")
	}
	outside := t.TempDir()
	file(t, filepath.Join(outside, "keep"))
	directoryLink(t, outside, filepath.Join(backup, "link"))
	if !errors.Is(s.clean(ctx, selected), ErrUnsafe) {
		t.Fatal("accepted linked child")
	}
	if err := os.Rename(backup, backup+"-saved"); err != nil {
		t.Fatal(err)
	}
	directoryLink(t, outside, backup)
	if !errors.Is(s.clean(ctx, selected), ErrUnsafe) {
		t.Fatal("accepted replacement")
	}
	if _, err := os.Stat(filepath.Join(outside, "keep")); err != nil {
		t.Fatal(err)
	}
}

func TestWorktreeLinksAndNonblockingClean(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	file(t, filepath.Join(root, "package"))
	if err := os.Link(filepath.Join(root, "package"), filepath.Join(root, "copy")); err != nil {
		t.Fatal(err)
	}
	directoryLink(t, t.TempDir(), filepath.Join(root, "node_modules"))
	entry := Entry{Group: "worktrees", Path: root, CleanKind: "merged_worktree"}
	v := scanRoots(ctx, Sources{}, []Entry{entry, entry}, 100, nil)
	if len(v.Entries) != 1 || v.Entries[0].CleanKind == "" || v.SkippedCount != 1 {
		t.Fatal(v)
	}
	target := Target{Kind: entry.CleanKind, Path: v.Entries[0].Path}
	m := &Manager{last: v, current: v}
	m.notify = func(Snapshot) { m.Snapshot() }
	s := Sources{DataPath: filepath.Join(root, "clowder.db"), RemoveWorktree: func(context.Context, Entry, *BranchResult) error {
		if m.Snapshot().Bytes == 0 {
			t.Error("snapshot lost during delete")
		}
		if _, err := m.Clean(ctx, Sources{}, target); !errors.Is(err, ErrBusy) {
			t.Error("parallel cleanup accepted")
		}
		return nil
	}}
	if _, err := m.Clean(ctx, s, target); !errors.Is(err, ErrUnsafe) {
		t.Fatal("database ancestor allowed")
	}
	s.DataPath = filepath.Join(t.TempDir(), "clowder.db")
	done := make(chan error, 1)
	go func() { _, err := m.Clean(ctx, s, target); done <- err }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("cleanup blocked snapshot or callback")
	}
}

func TestCleanWorktreesPartialSnapshot(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	var entries []Entry
	for _, root := range []string{t.TempDir(), t.TempDir()} {
		file(t, filepath.Join(root, "file"))
		entries = append(entries, Entry{Path: root, Group: "worktrees", ProjectID: "p", CleanKind: "merged_worktree"})
	}
	v := scanRoots(ctx, Sources{}, entries, 100, nil)
	var targets []Target
	for _, e := range v.Entries {
		targets = append(targets, Target{Kind: e.CleanKind, Path: e.Path, ProjectID: e.ProjectID})
	}
	var published Snapshot
	m := &Manager{last: v, current: v, notify: func(s Snapshot) { published = s }}
	s := Sources{DataPath: filepath.Join(t.TempDir(), "db"), RemoveWorktree: func(_ context.Context, e Entry, _ *BranchResult) error {
		if _, err := m.CleanWorktrees(ctx, Sources{}, targets, false); !errors.Is(err, ErrBusy) {
			t.Fatal("parallel cleanup accepted")
		}
		if e.Path == targets[0].Path {
			return &WorktreeError{WorktreeResult: WorktreeResult{Reason: "locked"}, Err: ErrUnsafe}
		}
		return nil
	}}
	result, err := m.CleanWorktrees(ctx, s, targets, false)
	if err != nil || len(result.Results) != 2 || result.Results[0].Reason != "locked" || !result.Results[1].Removed || len(result.FreeDelta) != 1 {
		t.Fatal(result, err)
	}
	if len(published.Entries) != 1 || published.Entries[0].CleanKind != "" || published.Entries[0].Lifecycle != "locked" || published.CleanBytes != 0 || published.Entries[0].Path != v.Entries[0].Path || m.Snapshot().Bytes != v.Entries[0].Bytes || v.Entries[1].CleanKind == "" {
		t.Fatal(published)
	}
}

func TestAntigravityRoots(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("GEMINI_CLI_HOME", "")
	dir := filepath.Join(home, ".gemini", "antigravity-cli")
	file(t, filepath.Join(dir, "history"))
	var entries []Entry
	for _, e := range cliEntries() {
		if e.Category == "antigravity" || e.Category == "gemini" {
			entries = append(entries, e)
		}
	}
	v := scanRoots(t.Context(), Sources{}, entries, 100, nil)
	if snap, err := (Sources{DataPath: filepath.Join(t.TempDir(), "db")}).Scan(t.Context(), nil); err != nil || snap.Groups[ScopeCLI].CompleteCount < 2 {
		t.Fatal("default scan did not measure CLI", err)
	}
	if v.SkippedCount != 0 || v.Files != 1 {
		t.Fatal(v)
	}
}

func TestCleanIsolatedGoCache(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	root := t.TempDir()
	if got := procutil.ResolveParent(root + string(filepath.Separator)); !procutil.SamePath(got, procutil.ResolveParent(root)) {
		t.Fatalf("trailing separator changed root %q to %q", root, got)
	}
	cache := filepath.Join(root, "cache")
	src := filepath.Join(root, "hello.go")
	if err := os.WriteFile(src, []byte("package hello"), 0600); err != nil {
		t.Fatal(err)
	}
	cmd := procutil.CommandContext(ctx, "go", "build", src)
	cmd.Env = procutil.SetEnv(os.Environ(), "GOCACHE", cache)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatal(string(out), err)
	}
	s := Sources{DataPath: filepath.Join(t.TempDir(), "db"), Scope: ScopeBuild, BuildRoots: func(ctx context.Context) []Entry {
		for _, e := range BuildCaches(ctx, []string{root}) {
			if procutil.SamePath(e.Path, procutil.ResolveParent(cache)) {
				return []Entry{e}
			}
		}
		return nil
	}}
	v, err := s.Scan(ctx, nil)
	if err != nil || len(v.Entries) != 1 || v.Entries[0].CleanKind != "shared_go_cache" {
		t.Fatal(v, err)
	}
	e := v.Entries[0]
	foreign := filepath.Join(cache, "00", "notes.txt")
	file(t, foreign)
	if !errors.Is(s.clean(ctx, e), ErrUnsafe) {
		t.Fatal("foreign file accepted")
	}
	if err := os.Remove(foreign); err != nil {
		t.Fatal(err)
	}
	if err := s.clean(ctx, e); err != nil {
		t.Fatal(err)
	}
	if matches, err := filepath.Glob(filepath.Join(cache, "??", "*-a")); err != nil || len(matches) > 0 {
		t.Fatal(matches, err)
	}
}

func TestInventorySurvivesBudget(t *testing.T) {
	t.Parallel()
	log := filepath.Join(t.TempDir(), "server.log.1")
	file(t, log)
	cli, tree := t.TempDir(), t.TempDir()
	for _, p := range []string{cli, tree} {
		file(t, filepath.Join(p, "a"))
		file(t, filepath.Join(p, "b"))
	}
	entries := []Entry{{Group: "worktrees", Path: tree, CleanKind: "merged_worktree"}, {Group: "cli", Path: cli}, {Group: "clowder", Path: log, CleanKind: "rotated_log"}}
	v := scanRoots(t.Context(), Sources{PriorityPath: t.TempDir()}, entries, 2, nil)
	byGroup := map[string]Entry{}
	for _, e := range v.Entries {
		byGroup[e.Group] = e
	}
	if !v.Truncated || len(v.Entries) != 3 {
		t.Fatalf("expected truncated inventory with 3 entries, got %+v", v)
	}
	if byGroup["worktrees"].Files != 2 || byGroup["worktrees"].SizeState != SizePartial || byGroup["worktrees"].CleanKind != "" {
		t.Fatalf("expected merged_worktree to run first under budget=2 and stop partial and read-only, got %+v", byGroup["worktrees"])
	}
	if byGroup["clowder"].SizeState != SizeUnmeasured || byGroup["clowder"].CleanKind != "" {
		t.Fatalf("expected clowder to remain unmeasured and read-only, got %+v", byGroup["clowder"])
	}
	if byGroup["cli"].SizeState != SizeUnmeasured || byGroup["cli"].CleanKind != "" {
		t.Fatalf("expected cli to remain unmeasured and read-only, got %+v", byGroup["cli"])
	}
	alias := filepath.Join(t.TempDir(), "alias")
	directoryLink(t, tree, alias)
	m := Manager{current: v}
	if err := m.Reveal(alias, func(path string) error {
		if path != byGroup["worktrees"].Path {
			t.Fatalf("revealed %q instead of snapshot path %q", path, byGroup["worktrees"].Path)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	v = scanRoots(t.Context(), Sources{PriorityPath: alias}, entries, 1, nil)
	if v.Entries[0].Group != "worktrees" || v.Entries[0].Files != 1 {
		t.Fatal(v)
	}
}

func TestProgressKeepsInventory(t *testing.T) {
	t.Parallel()
	ready := make(chan struct{})
	m := New(func(ctx context.Context, _ ScanOptions, _ bool, emit func(Snapshot)) (Snapshot, error) {
		emit(Snapshot{Status: "scanning", Entries: []Entry{{Path: "repo"}}})
		emit(Snapshot{Status: "scanning", Counts: Counts{Files: 1}})
		close(ready)
		<-ctx.Done()
		return Snapshot{}, ctx.Err()
	}, func(Snapshot) {})
	m.StartScan("", false)
	defer m.Close()
	<-ready
	if v := m.Snapshot(); v.Files != 1 || len(v.Entries) != 1 {
		t.Fatal(v)
	}
}

func TestOrphanSizeAndCleanupEligibility(t *testing.T) {
	t.Parallel()
	for _, cat := range []string{"works", "attachments", "visuals"} {
		t.Run(cat, func(t *testing.T) {
			root := filepath.Join(t.TempDir(), "clowder.db."+cat)
			id := "a7634eaa-1234-1234-1234-123456789abc"
			if cat == "works" {
				id = "wk_1180bc0d-0"
			}
			for _, name := range []string{"a", "b"} {
				file(t, filepath.Join(root, id, name))
			}
			src := Sources{Orphan: func(context.Context, string, string) bool { return true }}
			for _, limit := range []int{10, 1} {
				v := scanRoots(t.Context(), src, []Entry{{Group: "clowder", Category: cat, Path: root}}, limit, nil)
				if len(v.Entries) != 2 {
					t.Fatal(v)
				}
				child := v.Entries[0]
				if !child.Orphan || v.Entries[1].Orphan {
					t.Fatal(v.Entries)
				}
				if limit == 1 {
					if child.SizeState != SizePartial || child.CleanKind != "" {
						t.Fatal(child)
					}
				} else if child.SizeState != SizeComplete || child.CleanKind != "orphan_topic_dir" {
					t.Fatal(child)
				}
			}
		})
	}
}

func TestWorktreePRScanAndRecheck(t *testing.T) {
	ctx := t.Context()
	isolateStorageEnv(t)
	tree := t.TempDir()
	file(t, filepath.Join(tree, "content"))
	key := PRKey{Repo: "repo", Owner: "meow-club/clowder-ai-air", Base: "main", Head: "ab6c32a30b1537a1b982d8bfe12970737d8935b4"}
	src := Sources{DataPath: filepath.Join(t.TempDir(), "db"), Worktrees: func(context.Context) ([]Entry, error) {
		return []Entry{{Path: tree, Group: "worktrees", ProjectID: "p", PRKey: key, Lifecycle: "unmerged"}}, nil
	}}
	scan := func() Snapshot {
		v, err := src.Scan(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	find := func(v Snapshot) Entry {
		for _, e := range v.Entries {
			if e.Group == "worktrees" {
				return e
			}
		}
		t.Fatal(v)
		return Entry{}
	}
	if e := find(scan()); e.CleanKind != "" || e.Lifecycle != "unmerged" {
		t.Fatal(e)
	}
	src.Verify = func(context.Context, []PRKey) Verification {
		return Verification{Proofs: map[PRKey]Proof{key: {129, "06abeaf23d40e826f86a007d78f5e54a2b51a4bc"}}}
	}
	v := scan()
	e := find(v)
	if e.PRNumber != 129 || e.CleanKind == "" || e.Lifecycle != "merged" {
		t.Fatal(e)
	}
	target := Target{Kind: e.CleanKind, Path: e.Path, ProjectID: "p"}
	src.RemoveWorktree = func(_ context.Context, _ Entry, b *BranchResult) error {
		b.BranchStatus = "kept"
		b.BranchReason = "in_use"
		return nil
	}
	clean := func() WorktreeResult {
		m := Manager{last: v, current: v, notify: func(Snapshot) {}}
		result, err := m.CleanWorktrees(ctx, src, []Target{target}, false)
		if err != nil {
			t.Fatal(err)
		}
		return result.Results[0]
	}
	if r := clean(); !r.Removed || r.BranchStatus != "kept" || r.BranchReason != "in_use" {
		t.Fatal(r)
	}
	src.Verify = func(context.Context, []PRKey) Verification { return Verification{} }
	if r := clean(); r.Removed {
		t.Fatal(r)
	}
}

func TestStorageReadOnlyVisibility(t *testing.T) {
	dir := t.TempDir()
	for _, n := range []string{"memory.db", "memory.db-wal", "memory.db-shm", "feedback.json", "friends.json", "relay.json", "server.json"} {
		file(t, filepath.Join(dir, n))
	}
	cache := t.TempDir()
	t.Setenv("XDG_CACHE_HOME", cache)
	file(t, filepath.Join(cache, "opencode", "sample"))
	sources := Sources{DataPath: filepath.Join(dir, "clowder.db")}
	items, err := sources.dataEntries(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	var roots []Entry
	for _, e := range append(items, cliEntries()...) {
		if e.Category == "memory" || e.Category == "config" || filepath.Dir(e.Path) == cache {
			roots = append(roots, e)
		}
	}
	v := scanRoots(t.Context(), sources, roots, 100, nil)
	counts := map[string]int{}
	for _, e := range v.Entries {
		counts[e.Category]++
		if e.CleanKind != "" || e.original == nil {
			t.Fatal(e)
		}
	}
	if counts["memory"] != 3 || counts["config"] != 4 || counts["opencode"] != 1 {
		t.Fatal(counts)
	}
	if err := os.Rename(filepath.Join(cache, "opencode"), filepath.Join(cache, "gone")); err != nil {
		t.Fatal(err)
	}
	if len(scanRoots(t.Context(), sources, roots, 100, nil).Entries) != 7 {
		t.Fatal("missing cache listed")
	}
}

func TestStorageUntrackedLinkAndBudget(t *testing.T) {
	t.Parallel()
	parent := t.TempDir()
	dir := filepath.Join(parent, "worktrees")
	file(t, filepath.Join(dir, "left", "file"))
	target := t.TempDir()
	file(t, filepath.Join(target, "secret"))
	directoryLink(t, target, filepath.Join(dir, "shell"))
	file(t, filepath.Join(dir, "independent", ".git", "HEAD"))
	file(t, filepath.Join(dir, "external", ".git"))
	roots := Untracked(parent, nil)
	v := scanRoots(t.Context(), Sources{}, roots, 100, nil)
	if len(v.Entries) != 2 || v.Files != 1 || v.CleanBytes != 0 {
		t.Fatal(v)
	}
	m := Manager{current: v}
	for _, e := range v.Entries {
		if e.CleanKind != "" {
			t.Fatal(e)
		}
		if e.Name == "shell" {
			if e.Bytes != 0 || e.SizeState != SizeComplete {
				t.Fatal(e)
			}
			if err := m.Reveal(e.Path, func(p string) error {
				if RootKey(dir) != procutil.PathKey(p) {
					t.Fatal(p)
				}
				return nil
			}); err != nil {
				t.Fatal(err)
			}
		}
	}
	roots = append(roots, Entry{Group: "worktrees", Path: target})
	v = scanRoots(t.Context(), Sources{}, roots, 1, nil)
	for _, e := range v.Entries {
		if e.Name == "left" && (e.SizeState == SizeComplete || e.CleanKind != "") {
			t.Fatal(v)
		}
	}

	// A link shell inside a linked container must never fall through Reveal to its target repo.
	linkedParent := filepath.Join(t.TempDir(), "linked-container")
	directoryLink(t, dir, linkedParent)
	linkedShell := filepath.Join(linkedParent, "shell")
	v = scanRoots(t.Context(), Sources{}, []Entry{
		{Group: "worktrees", Path: target},
		{Group: "untracked", Path: linkedShell},
	}, 100, nil)
	m = Manager{current: v}
	if err := m.Reveal(linkedShell, func(p string) error { t.Fatalf("revealed link target %q", p); return nil }); !errors.Is(err, ErrUnsafe) {
		t.Fatalf("expected ErrUnsafe for link shell under linked container, got %v", err)
	}
}

func TestWorktreeDirtySnapshotAndDisconnect(t *testing.T) {
	t.Parallel()
	for _, reason := range []string{"partial_removed", "remove_timeout", "remove_failed", "junction_blocked"} {
		t.Run(reason, func(t *testing.T) {
			root := t.TempDir()
			file(t, filepath.Join(root, "file"))
			v := scanRoots(t.Context(), Sources{}, []Entry{{Group: "worktrees", Path: root, CleanKind: "merged_worktree", ProjectID: "p"}}, 100, nil)
			m := &Manager{last: v, current: v, notify: func(Snapshot) {}}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			entered, release := make(chan context.Context, 1), make(chan struct{})
			var active context.Context
			s := Sources{DataPath: filepath.Join(t.TempDir(), "db"), RemoveWorktree: func(run context.Context, _ Entry, _ *BranchResult) error {
				entered <- run
				<-release
				return &WorktreeError{WorktreeResult: WorktreeResult{Reason: reason}, Err: ErrUnsafe}
			}}
			done := make(chan BatchResult, 1)
			go func() {
				r, err := m.CleanWorktrees(ctx, s, []Target{{Kind: "merged_worktree", Path: v.Entries[0].Path, ProjectID: "p"}}, false)
				if err != nil {
					t.Error(err)
				}
				done <- r
			}()
			select {
			case active = <-entered:
			case <-done:
				t.Fatal("removal did not start")
			}
			cancel()
			if active.Err() != nil {
				t.Error("request interrupted removal")
			}
			closed := make(chan struct{})
			go func() { m.Close(); close(closed) }()
			select {
			case <-active.Done():
			case <-time.After(5 * time.Second):
				t.Error("shutdown did not cancel removal")
			}
			select {
			case <-closed:
				t.Error("closed during removal")
			default:
			}
			close(release)
			r := <-done
			<-closed
			got := m.Snapshot()
			if !r.Results[0].PathExists || got.CleanBytes != 0 {
				t.Fatal(r, got)
			}
			if reason == "junction_blocked" {
				if got.Bytes != v.Bytes {
					t.Fatal(got)
				}
			} else if got.Counts != (Counts{}) || got.Entries[0].SizeState != SizeUnmeasured || got.Entries[0].Bytes != 0 {
				t.Fatal(got)
			}
		})
	}
}

func TestCleanupStopBetweenTargets(t *testing.T) {
	t.Parallel()
	var roots []Entry
	for range 2 {
		dir := t.TempDir()
		file(t, filepath.Join(dir, "file"))
		roots = append(roots, Entry{Path: dir, Group: "worktrees", ProjectID: "p", CleanKind: "merged_worktree"})
	}
	v := scanRoots(t.Context(), Sources{}, roots, 100, nil)
	var targets []Target
	for _, e := range v.Entries {
		targets = append(targets, Target{Kind: e.CleanKind, ProjectID: e.ProjectID, Path: e.Path})
	}
	m := &Manager{last: v, current: v}
	var events []Snapshot
	m.notify = func(s Snapshot) { events = append(events, s) }
	src := Sources{DataPath: filepath.Join(t.TempDir(), "db"), RemoveWorktree: func(ctx context.Context, e Entry, _ *BranchResult) error {
		p := m.Snapshot()
		if len(p.Entries) != 2 || p.Cleanup == nil || p.Cleanup.CurrentPath != e.Path || p.Cleanup.Phase != "removing" {
			t.Fatal(p)
		}
		m.StopCleaning()
		if !m.Snapshot().Cleanup.Stopping || ctx.Err() != nil {
			t.Fatal("current removal interrupted")
		}
		return nil
	}}
	r, err := m.CleanWorktrees(t.Context(), src, targets, false)
	if err != nil || len(r.Results) != 1 || !r.Results[0].Removed {
		t.Fatal(r, err)
	}
	last := events[len(events)-1]
	if last.Cleanup != nil || len(last.Entries) != 1 || last.Entries[0].Path != targets[1].Path || m.Snapshot().Cleanup != nil {
		t.Fatal(last)
	}
	for _, event := range events[:len(events)-1] {
		if event.Entries != nil || event.Cleanup == nil {
			t.Fatal(event)
		}
	}
}

func TestTieredStorageCapabilities(t *testing.T) {
	isolateStorageEnv(t)
	var roots []Entry
	facts := map[PRKey]*PRFact{}
	for _, pr := range []*PRFact{{State: "MERGED"}, {State: "CLOSED"}, {State: "OPEN"}, {State: "MERGED", Different: true}, nil, nil} {
		path := t.TempDir()
		file(t, filepath.Join(path, "content"))
		key := PRKey{Repo: path, Owner: "owner/repo"}
		facts[key] = pr
		kind := KeepBranchWorktree
		if len(roots) == 5 {
			kind = ForceWorktree
		}
		roots = append(roots, Entry{Group: "worktrees", CleanKind: kind, Path: path, ProjectID: "p", PRKey: key})
	}
	src := Sources{DataPath: filepath.Join(t.TempDir(), "db"), Scope: ScopeWorktrees, Worktrees: func(context.Context) ([]Entry, error) { return roots, nil }, Verify: func(context.Context, []PRKey) Verification { return Verification{Facts: facts} }}
	snap, err := src.Scan(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	var targets []Target
	var total int64
	for _, e := range snap.Entries {
		if e.CleanKind == "" {
			t.Fatal(e)
		}
		total += e.Bytes
		targets = append(targets, Target{Kind: e.CleanKind, Path: e.Path, ProjectID: e.ProjectID})
	}
	if total == 0 || snap.CleanBytes != total {
		t.Fatal(snap)
	}
	m := &Manager{last: snap, current: snap}
	if _, err := m.CleanWorktrees(t.Context(), src, targets[5:], false); !errors.Is(err, ErrInvalidTargets) {
		t.Fatal(err)
	}
	if _, err := m.Clean(t.Context(), src, targets[5]); !errors.Is(err, ErrUnsafe) {
		t.Fatal(err)
	}
	forged := targets[5]
	forged.Kind = "merged_worktree"
	if _, err := m.CleanWorktrees(t.Context(), src, []Target{forged}, true); !errors.Is(err, ErrUnsafe) {
		t.Fatal(err)
	}
	src.RemoveWorktree = func(context.Context, Entry, *BranchResult) error { return nil }
	for _, batch := range [][]Target{targets[2:], targets[:2]} {
		r, err := m.CleanWorktrees(t.Context(), src, batch, true)
		if err != nil || !r.Results[0].Removed {
			t.Fatal(r, err)
		}
	}
	if m.Snapshot().CleanBytes != 0 {
		t.Fatal(m.Snapshot())
	}
}

func TestRevealRejectsNonLocalPaths(t *testing.T) {
	t.Parallel()
	for _, p := range []string{"relative/path", `\\server\share\test`, `\\?\C:\test`} {
		if err := new(Manager).Reveal(p, func(string) error { t.Fatal("opened", p); return nil }); !errors.Is(err, ErrUnsafe) {
			t.Fatal(p, err)
		}
	}
}
