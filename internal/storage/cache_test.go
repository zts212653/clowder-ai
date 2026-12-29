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
	for _, key := range []string{"HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CACHE_HOME"} {
		t.Setenv(key, home)
	}
}

func TestStorageCacheRestoreSecurityAndRefresh(t *testing.T) {
	isolateStorageEnv(t)
	dir := t.TempDir()
	db, logPath := filepath.Join(dir, "clowder.db"), filepath.Join(dir, "server.log.1")
	file(t, db)
	file(t, logPath)
	src := Sources{DataPath: db}
	var scanCalls atomic.Int32
	open := func() *Manager {
		m := New(func(ctx context.Context, _ ScanOptions, _ bool, emit func(Snapshot)) (Snapshot, error) {
			scanCalls.Add(1)
			return src.Scan(ctx, emit)
		}, func(Snapshot) {})
		m.SetCachePath(func() string { return db })
		t.Cleanup(m.Close)
		return m
	}
	cachePath := filepath.Join(dir, cacheFile)
	if err := os.WriteFile(cachePath, []byte("{broken json"), 0600); err != nil {
		t.Fatal(err)
	}
	m1 := open()
	if m1.Snapshot().Status != "idle" {
		t.Fatal("corrupt cache accepted")
	}
	m1.StartScan("", false)
	waitStorageScan(t, m1)
	m1.Close()
	raw, err := os.ReadFile(cachePath)
	if err != nil {
		t.Fatal(err)
	}
	var dc diskCache
	if err := json.Unmarshal(raw, &dc); err != nil {
		t.Fatal(err)
	}
	if dc.Version != cacheVersion || dc.Snapshot.ScannedAt == nil || !dc.Snapshot.Cached {
		t.Fatalf("unexpected cache envelope: %+v", dc)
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

	m2 := open()
	dataPath := ""
	m2.SetCachePath(func() string { return dataPath })
	for _, p := range []string{"", ":memory:"} {
		dataPath = p
		if m2.Snapshot().Status != "idle" {
			t.Fatal("loaded cache before path was set")
		}
	}
	dataPath = db
	restored := m2.Snapshot()
	if restored.Status != "done" || !restored.Cached || restored.ScannedAt == nil || restored.Cleanup != nil || restored.Scan != nil {
		t.Fatalf("unexpected restored snapshot: %+v", restored)
	}
	if err := m2.Reveal(db, func(string) error { return nil }); !errors.Is(err, ErrUnsafe) {
		t.Fatalf("cached Reveal must be rejected (R2), got %v", err)
	}
	if _, err := m2.Clean(t.Context(), src, Target{Kind: "rotated_log", Path: procutil.ResolveParent(logPath)}); !errors.Is(err, ErrUnsafe) {
		t.Fatalf("forged Clean must be rejected, got %v", err)
	}

	base := time.Now()
	m2.now = func() time.Time { return base }
	scanCalls.Store(0)
	m2.StartScanWithOptions(ScanOptions{Auto: true}, false)
	waitStorageScan(t, m2)
	fresh := m2.Snapshot()
	if fresh.Status != "done" || fresh.Cached || scanCalls.Load() != 1 {
		t.Fatalf("expected fresh scan, got status=%s cached=%v calls=%d", fresh.Status, fresh.Cached, scanCalls.Load())
	}
	var revealed bool
	if err := m2.Reveal(db, func(p string) error { revealed = procutil.PathKey(p) == RootKey(db); return nil }); err != nil || !revealed {
		t.Fatalf("Reveal should unlock after live scan: err=%v revealed=%v", err, revealed)
	}

	for _, tc := range []struct {
		elapsed  time.Duration
		priority string
		calls    int32
	}{
		{30 * time.Second, "", 1}, {30 * time.Second, db, 2}, {91 * time.Second, "", 3},
	} {
		m2.now = func() time.Time { return base.Add(tc.elapsed) }
		m2.StartScanWithOptions(ScanOptions{Auto: true, PriorityPath: tc.priority}, false)
		waitStorageScan(t, m2)
		if scanCalls.Load() != tc.calls {
			t.Fatalf("auto scan %+v calls=%d", tc, scanCalls.Load())
		}
	}
	m2.mu.Lock()
	m2.current.Status = "error"
	m2.mu.Unlock()
	m2.StartScanWithOptions(ScanOptions{Auto: true}, false)
	waitStorageScan(t, m2)
	if scanCalls.Load() != 4 {
		t.Fatal("error must bypass cooldown")
	}

	// Exercise unexpanded temp paths (including Windows short names) through cleanup and reopen.
	before := m2.Snapshot()
	if _, err := m2.Clean(t.Context(), src, Target{Kind: "rotated_log", Path: procutil.ResolveParent(logPath)}); err != nil {
		t.Fatal(err)
	}
	m2.Close()
	if _, err := os.Stat(logPath); !os.IsNotExist(err) {
		t.Fatal("rotated log survived", err)
	}
	got := open().Snapshot()
	if !got.Cached || got.ScannedAt == nil || !got.ScannedAt.Equal(*before.ScannedAt) {
		t.Fatal(got)
	}
	for _, e := range got.Entries {
		if procutil.PathKey(e.Path) == RootKey(logPath) {
			t.Fatal("deleted entry resurrected", e)
		}
	}
}

func waitStorageScan(t *testing.T, m *Manager) {
	t.Helper()
	for deadline := time.Now().Add(15 * time.Second); m.Snapshot().Status == "scanning"; {
		if time.Now().After(deadline) {
			t.Fatal("scan timed out")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestStorageCacheRefreshKeepsPreviousAndLightweightProgress(t *testing.T) {
	t.Parallel()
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
	waitStorageScan(t, m)
	if ev := <-events; ev.Status != "done" {
		t.Fatal(ev)
	}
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
	waitStorageScan(t, m)
	if got := m.Snapshot(); got.Status != "canceled" || len(got.Entries) != 1 || got.Scan != nil {
		t.Fatalf("canceled refresh should keep previous snapshot: %+v", got)
	}
}
