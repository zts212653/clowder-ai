package storage

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestDefaultScanPublishesBeforeGit(t *testing.T) {
	t.Parallel()
	db := filepath.Join(t.TempDir(), "db")
	file(t, db)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	src := Sources{DataPath: db, Worktrees: func(ctx context.Context) ([]Entry, error) { <-ctx.Done(); return nil, ctx.Err() }}
	_, err := src.Scan(ctx, func(p Snapshot) {
		if p.Status == "done" && p.Current == ScopeClowder && p.Bytes >= 3 {
			cancel()
		}
	})
	if err != context.Canceled {
		t.Fatal(err)
	}
}

func TestScopedScanIncrementalMergeAndCrossGroupRevocation(t *testing.T) {
	t.Parallel()
	path := t.TempDir()
	prev := Snapshot{Groups: map[string]GroupMeta{ScopeClowder: {Cached: true}}, Entries: []Entry{
		{Group: ScopeClowder, Path: filepath.Join(t.TempDir(), "server.log.1"), Cached: true},
		{Group: ScopeWorktrees, Path: path, CleanKind: "merged_worktree", Cached: true},
	}}
	next := Snapshot{Entries: []Entry{{Group: ScopeUntracked, Path: path, Category: UntrackedEmptyDir, CleanKind: CleanKindUntrackedShell, SizeState: SizeComplete}}}
	got := mergeSnapshot(prev, next, ScopeUntracked, time.Now())
	if len(got.Entries) != 2 || !got.Groups[ScopeClowder].Cached || got.Groups[ScopeUntracked].Cached {
		t.Fatal(got)
	}
	for _, e := range got.Entries {
		if e.Group == ScopeClowder && e.Cached || e.Group == ScopeUntracked && !e.Cached && e.CleanKind == CleanKindUntrackedShell {
			continue
		}
		t.Fatal("cross-group conflict or stale cache status", e)
	}
}

func TestWalkerTruncatedReasonFileLimitAndTimeoutAndCancel(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	for i := 0; i < 5; i++ {
		if err := os.WriteFile(filepath.Join(dir, string(rune('a'+i))), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	fi, _ := os.Lstat(dir)

	// 1. file_limit
	w := walker{ctx: context.Background(), limit: 2, roots: map[string]bool{}, volumes: map[string]bool{}, seen: map[uint64]bool{}, dev: device(dir, fi)}
	e := Entry{Path: dir, Group: "clowder", original: fi}
	w.measure(e)
	if !w.result.Truncated || w.result.TruncatedReason != TruncatedFileLimit {
		t.Fatalf("expected file_limit truncation, got truncated=%v reason=%q", w.result.Truncated, w.result.TruncatedReason)
	}

	// 2. timeout
	tctx, tcancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer tcancel()
	w2 := walker{ctx: tctx, limit: 100, roots: map[string]bool{}, volumes: map[string]bool{}, seen: map[uint64]bool{}, dev: device(dir, fi)}
	w2.measure(e)
	if !w2.result.Truncated || w2.result.TruncatedReason != TruncatedTimeout {
		t.Fatalf("expected timeout truncation, got truncated=%v reason=%q", w2.result.Truncated, w2.result.TruncatedReason)
	}

	// 3. user cancel must NOT mark truncated
	cctx, ccancel := context.WithCancel(context.Background())
	ccancel()
	w3 := walker{ctx: cctx, limit: 100, roots: map[string]bool{}, volumes: map[string]bool{}, seen: map[uint64]bool{}, dev: device(dir, fi)}
	w3.measure(e)
	if w3.result.Truncated || w3.result.TruncatedReason != "" {
		t.Fatalf("canceled scan must not be marked truncated, got truncated=%v reason=%q", w3.result.Truncated, w3.result.TruncatedReason)
	}
}

func TestClassifyUntrackedStructures(t *testing.T) {
	t.Parallel()
	root := t.TempDir()

	check := func(want string) {
		fi, err := os.Lstat(root)
		if err != nil || ClassifyUntracked(root, fi) != want {
			t.Fatal(want, err)
		}
	}
	check(UntrackedEmptyDir)
	if err := os.MkdirAll(filepath.Join(root, "web", "node_modules"), 0755); err != nil {
		t.Fatal(err)
	}
	check(UntrackedDepsResidue)
	file(t, filepath.Join(root, "notes.txt"))
	check(UntrackedNormal)
}

func TestScopedScanZeroEntriesResetsTruncatedAndCachedMeta(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 22, 16, 0, 0, 0, time.UTC)
	prev := Snapshot{
		Status:          "done",
		Cached:          true,
		Truncated:       true,
		TruncatedReason: TruncatedFileLimit,
		ScannedAt:       &now,
		Groups: map[string]GroupMeta{
			ScopeWorktrees: {ScannedAt: &now, Cached: true, Truncated: true, TruncatedReason: TruncatedFileLimit, CompleteCount: 1, TotalCount: 2},
			ScopeClowder:   {ScannedAt: &now, Cached: true, CompleteCount: 1, TotalCount: 1},
		},
		Entries: []Entry{
			{Group: ScopeWorktrees, Path: "/repo/wt-1", Cached: true, SizeState: SizeComplete},
			{Group: ScopeWorktrees, Path: "/repo/wt-2", Cached: true, SizeState: SizePartial},
			{Group: ScopeClowder, Path: "/data/clowder.db", Cached: true, SizeState: SizeComplete},
		},
	}
	later := now.Add(time.Minute)
	merged := mergeSnapshot(prev, Snapshot{Status: "done"}, ScopeWorktrees, later)
	wm := merged.Groups[ScopeWorktrees]
	if wm.Cached || wm.Truncated || wm.TruncatedReason != "" || wm.TotalCount != 0 || wm.CompleteCount != 0 {
		t.Fatalf("expected emptied worktrees group metadata to reset cleanly, got %+v", wm)
	}
	if merged.Truncated || merged.TruncatedReason != "" {
		t.Fatalf("expected snapshot truncated flag to clear after worktrees reset, got truncated=%v reason=%q", merged.Truncated, merged.TruncatedReason)
	}
	if !merged.Groups[ScopeClowder].Cached || merged.Groups[ScopeClowder].TotalCount != 1 {
		t.Fatalf("expected untouched clowder group to remain cached, got %+v", merged.Groups[ScopeClowder])
	}
}

func TestClassifyUntrackedCtxRespectsCancel(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	empty := filepath.Join(root, "empty")
	if err := os.Mkdir(empty, 0o755); err != nil {
		t.Fatal(err)
	}
	fi, _ := os.Lstat(empty)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if got := ClassifyUntrackedCtx(ctx, empty, fi); got != UntrackedNormal {
		t.Fatalf("canceled classify must return %s, got %s", UntrackedNormal, got)
	}
}

func TestClassifyUntrackedReadErrorStaysReadOnly(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	empty := filepath.Join(root, "vanished")
	if err := os.Mkdir(empty, 0o755); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Lstat(empty)
	if err != nil {
		t.Fatal(err)
	}
	// Replace the directory with a regular file after Lstat so ReadDir fails with a non-EOF error.
	if err := os.Remove(empty); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(empty, []byte("not-a-dir"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, ok := readAtMost(empty, 2); ok {
		t.Fatal("expected readAtMost to return ok=false when ReadDir fails")
	}
	if got := ClassifyUntrackedCtx(context.Background(), empty, fi); got != UntrackedNormal {
		t.Fatalf("read error must fall back to %s, got %s", UntrackedNormal, got)
	}
}

func TestScratchAndWorktreeContainerScan(t *testing.T) {
	t.Parallel()
	parent := t.TempDir()
	dir := filepath.Join(parent, "repo-worktrees")
	for _, name := range []string{"old/node_modules/stale", "active/.git", "check.log"} {
		file(t, filepath.Join(dir, name))
	}
	scratch := filepath.Join(t.TempDir(), "instance")
	file(t, filepath.Join(scratch, "topic", "log"))
	data := filepath.Join(t.TempDir(), "db")
	file(t, data+".scratch/log")
	dataAlias := filepath.Join(t.TempDir(), "data-alias")
	directoryLink(t, filepath.Dir(data), dataAlias)
	aliasedScratch := filepath.Join(dataAlias, "db.scratch")
	src := Sources{DataPath: data, ScratchRoots: func(context.Context) []string { return []string{scratch, aliasedScratch} }, Worktrees: func(context.Context) ([]Entry, error) {
		return Derived(parent, "repo-", nil, map[string]bool{RootKey(dir): true}), nil
	}}
	rawEntries, err := src.dataEntries(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	resolvedLocalScratch := procutil.ResolveParent(data + ".scratch")
	rawScratchCount := 0
	for _, e := range rawEntries {
		if procutil.SamePath(procutil.ResolveParent(e.Path), resolvedLocalScratch) {
			rawScratchCount++
			if e.Name != "db.scratch" {
				t.Fatalf("dataEntries registered instance scratch with raw name %q", e.Name)
			}
		}
	}
	if rawScratchCount != 1 {
		t.Fatalf("expected 1 local scratch entry from dataEntries, got %d", rawScratchCount)
	}
	snap, err := src.Scan(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]bool{}
	for _, p := range []string{scratch, data + ".scratch", filepath.Join(dir, "old"), filepath.Join(dir, "check.log")} {
		want[procutil.PathKey(procutil.ResolveParent(p))] = true
	}
	resolvedDir := procutil.ResolveParent(dir)
	resolvedActive := procutil.ResolveParent(filepath.Join(dir, "active"))
	localScratchCount := 0
	for _, e := range snap.Entries {
		if procutil.SamePath(e.Path, resolvedDir) || procutil.SamePath(e.Path, resolvedActive) {
			t.Fatal(e)
		}
		if procutil.SamePath(e.Path, resolvedLocalScratch) {
			localScratchCount++
			if e.Name != "db.scratch" {
				t.Fatalf("instance scratch registered with raw name %q", e.Name)
			}
		}
		if e.Bytes > 0 {
			delete(want, procutil.PathKey(e.Path))
		}
	}
	if localScratchCount != 1 || len(want) > 0 {
		t.Fatalf("localScratchCount=%d want=%v", localScratchCount, want)
	}
}

func TestOrphanShortAndLegacyTopicCleanup(t *testing.T) {
	t.Parallel()
	const legacyUUID = "0303603c-1be7-4a00-b9e7-386dcac07408"
	const shortID = "0303603c12"
	for _, cat := range []string{"attachments", "visuals"} {
		t.Run(cat, func(t *testing.T) {
			data := filepath.Join(t.TempDir(), "clowder.db")
			root := data + "." + cat
			for _, name := range []string{legacyUUID, shortID, "notes", "my-project", "AABBCCDD99"} {
				p := filepath.Join(root, name, "blob.bin")
				if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(p, []byte("abc"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			src := Sources{
				DataPath: data,
				Orphan:   func(context.Context, string, string) bool { return true },
			}
			v := scanRoots(t.Context(), src, []Entry{{Group: "clowder", Category: cat, Path: root}}, 20, nil)
			cleanable := map[string]Entry{}
			for _, e := range v.Entries {
				if e.Orphan && e.CleanKind == "orphan_topic_dir" {
					cleanable[filepath.Base(e.Path)] = e
				}
			}
			for _, wantID := range []string{legacyUUID, shortID} {
				e, ok := cleanable[wantID]
				if !ok || e.Bytes != 3 {
					t.Fatalf("%s: expected 3-byte cleanable orphan %s, got %+v (all=%+v)", cat, wantID, e, cleanable)
				}
				if err := src.clean(t.Context(), e); err != nil {
					t.Fatalf("%s: clean %s failed: %v", cat, wantID, err)
				}
				if _, err := os.Stat(e.Path); !os.IsNotExist(err) {
					t.Fatalf("%s: orphan %s survived clean", cat, wantID)
				}
			}
			for _, keep := range []string{"notes", "my-project", "AABBCCDD99"} {
				if _, bad := cleanable[keep]; bad {
					t.Fatalf("%s: non-topic dir %q wrongly marked cleanable", cat, keep)
				}
				if _, err := os.Stat(filepath.Join(root, keep, "blob.bin")); err != nil {
					t.Fatalf("%s: protected dir %q missing: %v", cat, keep, err)
				}
			}
		})
	}
}
