package storage

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func isolateStorageEnv(t *testing.T) {
	t.Helper()
	home := t.TempDir()
	for _, key := range []string{"CLOWDER_HOST_HOME", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CACHE_HOME"} {
		t.Setenv(key, home)
	}
}

func TestStorageCacheRestoreSecurityAndRefresh(t *testing.T) {
	isolateStorageEnv(t)
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	db := filepath.Join(dir, "clowder.db")
	logPath := filepath.Join(dir, "server.log.1")
	file(t, logPath)
	file(t, db)
	src := Sources{DataPath: db}

	// 1. First scan writes storage-cache.json without live CleanTargetID.
	m1 := New(func(ctx context.Context, _ ScanOptions, _ bool, emit func(Snapshot)) (Snapshot, error) {
		return src.Scan(ctx, emit)
	}, func(Snapshot) {})
	m1.SetCachePath(func() string { return db })
	m1.StartScan("", false)
	deadline := time.Now().Add(15 * time.Second)
	for m1.Snapshot().Status == "scanning" && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if s := m1.Snapshot(); s.Status != "done" {
		t.Fatalf("expected initial scan to finish done, got status=%s err=%q", s.Status, s.Error)
	}
	m1.Close()

	cachePath := filepath.Join(dir, cacheFile)
	raw, err := os.ReadFile(cachePath)
	if err != nil {
		t.Fatalf("expected cache file: %v", err)
	}
	var dc diskCache
	if err := json.Unmarshal(raw, &dc); err != nil {
		t.Fatal(err)
	}
	if dc.Version != cacheVersion || dc.Snapshot.ScannedAt == nil || !dc.Snapshot.Cached {
		t.Fatalf("unexpected cache envelope: %+v", dc)
	}
	for _, e := range dc.Snapshot.Entries {
		if e.CleanTargetID != "" {
			t.Fatalf("cache persisted live token on %s", e.Path)
		}
	}

	// 2. Tamper cache with a forged CleanTargetID and stale runtime fields.
	for i := range dc.Snapshot.Entries {
		if procutil.SamePath(dc.Snapshot.Entries[i].Path, logPath) {
			dc.Snapshot.Entries[i].CleanTargetID = "forged-token"
		}
	}
	dc.Snapshot.Cleanup = &CleanupProgress{Phase: "removing", Total: 1}
	dc.Snapshot.Scan = &ScanProgress{Files: 99, Bytes: 99}
	tampered, err := json.Marshal(dc)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cachePath, tampered, 0o600); err != nil {
		t.Fatal(err)
	}

	// 3. Restored manager strips forged tokens/runtime fields and denies Reveal/Clean.
	var dataPath atomic.Value
	dataPath.Store("")
	var scanCalls atomic.Int32
	m2 := New(func(ctx context.Context, _ ScanOptions, _ bool, emit func(Snapshot)) (Snapshot, error) {
		scanCalls.Add(1)
		return src.Scan(ctx, emit)
	}, func(Snapshot) {})
	m2.SetCachePath(func() string { return dataPath.Load().(string) })

	// Empty path must not consume the one-time lazy load.
	if s := m2.Snapshot(); s.Status != "idle" {
		t.Fatalf("expected idle before path is set, got %s", s.Status)
	}
	dataPath.Store(":memory:")
	if s := m2.Snapshot(); s.Status != "idle" {
		t.Fatalf("expected idle for :memory:, got %s", s.Status)
	}
	dataPath.Store(db)
	restored := m2.Snapshot()
	if restored.Status != "done" || !restored.Cached || restored.ScannedAt == nil || restored.Cleanup != nil || restored.Scan != nil {
		t.Fatalf("unexpected restored snapshot: %+v", restored)
	}
	for _, e := range restored.Entries {
		if e.CleanTargetID != "" {
			t.Fatalf("restored forged token on %s", e.Path)
		}
	}
	if err := m2.Reveal(db, func(string) error { return nil }); !errors.Is(err, ErrUnsafe) {
		t.Fatalf("cached Reveal must be rejected (R2), got %v", err)
	}
	if _, err := m2.Clean(t.Context(), src, Target{Kind: "rotated_log", TargetID: "forged-token"}); !errors.Is(err, ErrUnsafe) {
		t.Fatalf("forged Clean must be rejected, got %v", err)
	}

	// 4. Auto-scan bypasses cooldown for disk-restored cache and unlocks Reveal.
	base := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	m2.now = func() time.Time { return base }
	waitIdle := func() {
		t.Helper()
		end := time.Now().Add(30 * time.Second)
		for m2.Snapshot().Status == "scanning" && time.Now().Before(end) {
			time.Sleep(time.Millisecond)
		}
		if s := m2.Snapshot().Status; s == "scanning" {
			t.Fatalf("timed out waiting for scan completion")
		}
	}
	m2.StartScanWithOptions(ScanOptions{Auto: true}, false)
	waitIdle()
	fresh := m2.Snapshot()
	if fresh.Status != "done" || fresh.Cached || scanCalls.Load() != 1 {
		t.Fatalf("expected fresh scan, got status=%s cached=%v calls=%d", fresh.Status, fresh.Cached, scanCalls.Load())
	}
	var revealed bool
	if err := m2.Reveal(db, func(p string) error { revealed = procutil.SamePath(p, db); return nil }); err != nil || !revealed {
		t.Fatalf("Reveal should unlock after live scan: err=%v revealed=%v", err, revealed)
	}

	// 5. Auto-scan within 60s cooldown reuses fresh snapshot; manual & priority bypass cooldown.
	m2.now = func() time.Time { return base.Add(30 * time.Second) }
	if s := m2.StartScanWithOptions(ScanOptions{Auto: true}, false); s.Status != "done" || scanCalls.Load() != 1 {
		t.Fatalf("expected 60s cooldown hit, got status=%s calls=%d", s.Status, scanCalls.Load())
	}
	m2.StartScanWithOptions(ScanOptions{PriorityPath: db, Auto: true}, false)
	waitIdle()
	if scanCalls.Load() != 2 {
		t.Fatalf("priority scan should bypass cooldown, calls=%d", scanCalls.Load())
	}
	m2.now = func() time.Time { return base.Add(91 * time.Second) }
	m2.StartScanWithOptions(ScanOptions{Auto: true}, false)
	waitIdle()
	if scanCalls.Load() != 3 {
		t.Fatalf("auto scan after 60s should run, calls=%d", scanCalls.Load())
	}
	// If current status is "error", auto-scan must NOT hit cooldown.
	m2.mu.Lock()
	m2.current.Status = "error"
	m2.mu.Unlock()
	m2.StartScanWithOptions(ScanOptions{Auto: true}, false)
	waitIdle()
	if scanCalls.Load() != 4 {
		t.Fatalf("auto scan should bypass cooldown when current status is error, calls=%d", scanCalls.Load())
	}
	m2.Close()
}

func TestStorageCacheCorruptIgnoredAndCleanupNoResurrection(t *testing.T) {
	isolateStorageEnv(t)
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	db := filepath.Join(dir, "clowder.db")
	cachePath := filepath.Join(dir, cacheFile)
	if err := os.WriteFile(cachePath, []byte("{broken json"), 0o600); err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(dir, "server.log.1")
	file(t, logPath)
	file(t, db)
	src := Sources{DataPath: db}

	// Corrupt cache silently degrades to idle.
	m := New(func(ctx context.Context, _ ScanOptions, _ bool, emit func(Snapshot)) (Snapshot, error) {
		return src.Scan(ctx, emit)
	}, func(Snapshot) {})
	m.SetCachePath(func() string { return db })
	if s := m.Snapshot(); s.Status != "idle" {
		t.Fatalf("corrupt cache should degrade to idle, got %+v", s)
	}

	// Scan -> immediate cleanup -> Close -> reopen must NOT resurrect deleted entry.
	m.StartScan("", false)
	deadline := time.Now().Add(15 * time.Second)
	for m.Snapshot().Status == "scanning" && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if s := m.Snapshot(); s.Status != "done" {
		t.Fatalf("expected scan to finish done, got status=%s err=%q", s.Status, s.Error)
	}
	origScannedAt := m.Snapshot().ScannedAt
	var target Target
	for _, e := range m.Snapshot().Entries {
		if procutil.SamePath(e.Path, logPath) {
			target = Target{Kind: e.CleanKind, TargetID: e.CleanTargetID}
		}
	}
	if target.TargetID == "" {
		t.Fatal("missing clean target for rotated log")
	}
	if _, err := m.Clean(t.Context(), src, target); err != nil {
		t.Fatal(err)
	}
	m.Close()

	mReload := New(func(context.Context, ScanOptions, bool, func(Snapshot)) (Snapshot, error) {
		t.Fatal("unexpected scan")
		return Snapshot{}, nil
	}, func(Snapshot) {})
	mReload.SetCachePath(func() string { return db })
	defer mReload.Close()
	got := mReload.Snapshot()
	if got.ScannedAt == nil || !got.ScannedAt.Equal(*origScannedAt) {
		t.Fatalf("cleanup should preserve original ScannedAt: want=%v got=%v", origScannedAt, got.ScannedAt)
	}
	for _, e := range got.Entries {
		if procutil.SamePath(e.Path, logPath) {
			t.Fatalf("deleted entry resurrected from cache: %+v", e)
		}
	}
}

// TestStorageCacheAndCleanupRawTempDirPath verifies scan, cache persistence/restore,
// Reveal, and rotated_log cleanup work when DataPath uses an unexpanded path
// (such as a Windows 8.3 short-name %TEMP% directory).
func TestStorageCacheAndCleanupRawTempDirPath(t *testing.T) {
	isolateStorageEnv(t)
	dir := t.TempDir()
	db := filepath.Join(dir, "clowder.db")
	logPath := filepath.Join(dir, "server.log.1")
	file(t, logPath)
	file(t, db)
	src := Sources{DataPath: db}

	m := New(func(ctx context.Context, _ ScanOptions, _ bool, emit func(Snapshot)) (Snapshot, error) {
		return src.Scan(ctx, emit)
	}, func(Snapshot) {})
	m.SetCachePath(func() string { return db })
	m.StartScan("", false)
	deadline := time.Now().Add(15 * time.Second)
	for m.Snapshot().Status == "scanning" && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	snap := m.Snapshot()
	if snap.Status != "done" {
		t.Fatalf("expected scan done, got status=%s err=%q", snap.Status, snap.Error)
	}
	if _, err := os.Stat(filepath.Join(dir, cacheFile)); err != nil {
		t.Fatalf("expected cache file in raw temp dir: %v", err)
	}
	var target Target
	wantLogKey := RootKey(logPath)
	for _, e := range snap.Entries {
		if procutil.PathKey(e.Path) == wantLogKey {
			target = Target{Kind: e.CleanKind, TargetID: e.CleanTargetID}
		}
	}
	if target.TargetID == "" {
		t.Fatalf("missing clean target for rotated log %q in %+v", logPath, snap.Entries)
	}
	var revealed bool
	wantDBKey := RootKey(db)
	if err := m.Reveal(db, func(p string) error { revealed = procutil.PathKey(p) == wantDBKey; return nil }); err != nil || !revealed {
		t.Fatalf("Reveal(%q) failed: err=%v revealed=%v", db, err, revealed)
	}
	if _, err := m.Clean(t.Context(), src, target); err != nil {
		t.Fatalf("Clean rotated log failed: %v", err)
	}
	m.Close()

	if _, err := os.Stat(logPath); !os.IsNotExist(err) {
		t.Fatalf("expected rotated log deleted, stat err=%v", err)
	}
	mReload := New(func(context.Context, ScanOptions, bool, func(Snapshot)) (Snapshot, error) {
		t.Fatal("unexpected scan")
		return Snapshot{}, nil
	}, func(Snapshot) {})
	mReload.SetCachePath(func() string { return db })
	defer mReload.Close()
	if got := mReload.Snapshot(); got.Status != "done" || !got.Cached {
		t.Fatalf("expected restored cache snapshot, got %+v", got)
	}
}

func TestStorageCacheRefreshKeepsPreviousAndLightweightProgress(t *testing.T) {
	dir := t.TempDir()
	db := filepath.Join(dir, "clowder.db")
	file(t, db)
	ready := make(chan struct{})
	release := make(chan struct{})
	events := make(chan Snapshot, 8)
	var first atomic.Bool
	first.Store(true)
	m := New(func(ctx context.Context, _ ScanOptions, _ bool, emit func(Snapshot)) (Snapshot, error) {
		if first.Swap(false) {
			return Snapshot{Status: "done", Counts: Counts{Bytes: 100, Files: 2}, Entries: []Entry{{Path: "old"}}}, nil
		}
		emit(Snapshot{Status: "scanning", Current: "cli", Counts: Counts{Bytes: 200, Files: 5}})
		close(ready)
		<-release
		return Snapshot{}, ctx.Err()
	}, func(s Snapshot) { events <- s })
	m.SetCachePath(func() string { return db })
	defer m.Close()

	m.StartScan("", false)
	deadline := time.Now().Add(5 * time.Second)
	for {
		select {
		case ev := <-events:
			if ev.Status == "done" {
				goto firstDone
			}
		case <-time.After(time.Until(deadline)):
			t.Fatal("timed out waiting for initial done event")
		}
	}
firstDone:
	m.StartScan("", false)
	<-ready
	cur := m.Snapshot()
	if cur.Status != "scanning" || len(cur.Entries) != 1 || cur.Bytes != 100 || cur.Scan == nil || cur.Scan.Files != 5 {
		t.Fatalf("background refresh should preserve snapshot and expose Scan progress: %+v", cur)
	}
	var progressEv Snapshot
	select {
	case progressEv = <-events:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for progress event")
	}
	if progressEv.Entries != nil || progressEv.Scan == nil || progressEv.Scan.Files != 5 {
		t.Fatalf("background progress SSE must stay lightweight without Entries: %+v", progressEv)
	}
	m.CancelScan()
	close(release)
	for m.Snapshot().Status == "scanning" && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if got := m.Snapshot(); got.Status != "canceled" || len(got.Entries) != 1 || got.Scan != nil {
		t.Fatalf("canceled refresh should keep previous snapshot: %+v", got)
	}
}
