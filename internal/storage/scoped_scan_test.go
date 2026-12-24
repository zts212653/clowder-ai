package storage

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestDefaultFastScanSkipsCLIAndKeepsUnmeasuredInventory(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	dataPath := filepath.Join(dataDir, "clowder.db")
	if err := os.WriteFile(dataPath, []byte("db"), 0o600); err != nil {
		t.Fatal(err)
	}
	src := Sources{DataPath: dataPath}
	snap, err := src.Scan(context.Background(), nil)
	if err != nil {
		t.Fatalf("Scan failed: %v", err)
	}
	var cliCount int
	for _, e := range snap.Entries {
		if e.Group == "cli" {
			cliCount++
			if e.SizeState != SizeUnmeasured {
				t.Fatalf("expected default fast scan CLI entry %s to be unmeasured, got %s", e.Path, e.SizeState)
			}
			if e.Bytes != 0 {
				t.Fatalf("expected unmeasured CLI entry %s bytes=0, got %d", e.Path, e.Bytes)
			}
		}
	}
	if cliCount == 0 {
		t.Fatal("expected CLI inventory entries to remain present for parity")
	}
	if snap.Truncated {
		t.Fatalf("unmeasured CLI entries must not trigger Truncated=true (reason=%s)", snap.TruncatedReason)
	}
}

func TestScopedScanIncrementalMergeAndCrossGroupRevocation(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 22, 15, 0, 0, 0, time.UTC)
	dir := t.TempDir()
	wtPath := filepath.Join(dir, "wt-a")
	clowderPath := filepath.Join(dir, "server.log.1")
	if err := os.MkdirAll(wtPath, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(clowderPath, []byte("logdata"), 0o600); err != nil {
		t.Fatal(err)
	}
	wtInfo, _ := os.Lstat(wtPath)
	clInfo, _ := os.Lstat(clowderPath)

	prev := Snapshot{
		Status:    "done",
		Cached:    true,
		ScannedAt: &now,
		Groups: map[string]GroupMeta{
			"clowder":   {ScannedAt: &now, Cached: true, CompleteCount: 1, TotalCount: 1},
			"worktrees": {ScannedAt: &now, Cached: true, CompleteCount: 1, TotalCount: 1},
		},
		Entries: []Entry{
			{Group: "clowder", Category: "logs", Path: clowderPath, CleanKind: "rotated_log", CleanTargetID: "", Cached: true, SizeState: SizeComplete, Counts: Counts{Bytes: 7, Files: 1}, original: clInfo},
			{Group: "worktrees", Category: "", Path: wtPath, CleanKind: "merged_worktree", CleanTargetID: "old-wt", Cached: true, SizeState: SizeComplete, Counts: Counts{Bytes: 100, Files: 2}, original: wtInfo},
		},
	}

	// Simulate scoped scan of untracked discovering wtPath moved into untracked.
	later := now.Add(time.Minute)
	next := Snapshot{
		Status: "done",
		Entries: []Entry{
			{Group: "untracked", Category: UntrackedEmptyDir, Path: wtPath, CleanKind: CleanKindUntrackedShell, CleanTargetID: "new-shell", Cached: false, SizeState: SizeComplete, original: wtInfo},
		},
	}
	merged := mergeSnapshot(prev, next, ScopeUntracked, later)
	var sawWT, sawUntracked, sawClowder bool
	for _, e := range merged.Entries {
		switch e.Group {
		case "worktrees":
			sawWT = true
		case "untracked":
			sawUntracked = true
			if e.Cached || e.CleanTargetID != "new-shell" {
				t.Fatalf("expected fresh untracked credential, got cached=%v id=%s", e.Cached, e.CleanTargetID)
			}
		case "clowder":
			sawClowder = true
			if !e.Cached {
				t.Fatal("expected untouched clowder group to remain cached")
			}
		}
	}
	if sawWT {
		t.Fatal("expected cross-group conflict path to be revoked from worktrees")
	}
	if !sawUntracked || !sawClowder {
		t.Fatalf("expected untracked and clowder to be present: untracked=%v clowder=%v", sawUntracked, sawClowder)
	}
	if !merged.Groups["clowder"].Cached || merged.Groups["untracked"].Cached {
		t.Fatalf("expected mixed group cache flags, got %+v", merged.Groups)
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

	// Empty directory
	empty := filepath.Join(root, "empty")
	if err := os.Mkdir(empty, 0o755); err != nil {
		t.Fatal(err)
	}
	efi, _ := os.Lstat(empty)
	if got := ClassifyUntracked(empty, efi); got != UntrackedEmptyDir {
		t.Fatalf("empty dir: got %s, want %s", got, UntrackedEmptyDir)
	}

	// Real web/node_modules dependency residue -> read-only
	deps := filepath.Join(root, "deps")
	if err := os.MkdirAll(filepath.Join(deps, "web", "node_modules"), 0o755); err != nil {
		t.Fatal(err)
	}
	dfi, _ := os.Lstat(deps)
	if got := ClassifyUntracked(deps, dfi); got != UntrackedDepsResidue {
		t.Fatalf("deps residue: got %s, want %s", got, UntrackedDepsResidue)
	}

	// Normal directory with extra file -> read-only
	normal := filepath.Join(root, "normal")
	if err := os.MkdirAll(filepath.Join(normal, "web", "node_modules"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(normal, "notes.txt"), []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	nfi, _ := os.Lstat(normal)
	if got := ClassifyUntracked(normal, nfi); got != UntrackedNormal {
		t.Fatalf("normal dir: got %s, want %s", got, UntrackedNormal)
	}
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
