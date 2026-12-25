package companion

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func histStr(s string) *string       { return &s }
func histBool(b bool) *bool          { return &b }
func histI64(v int64) *int64         { return &v }
func histSlice(s []string) *[]string { return &s }

func TestCorruptedMemoriesFileProtectsOriginal(t *testing.T) {
	t.Parallel()
	dir := filepath.Join(t.TempDir(), "companion")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	memPath := filepath.Join(dir, "memories.json")
	corrupt := []byte("{not valid json")
	if err := os.WriteFile(memPath, corrupt, 0o644); err != nil {
		t.Fatalf("write corrupt file: %v", err)
	}
	mgr := NewManager(dir, nil, nil, nil)
	if _, err := mgr.Snapshot(context.Background()); err == nil {
		t.Fatal("expected error for corrupted memories.json, got nil")
	}
	after, err := os.ReadFile(memPath)
	if err != nil {
		t.Fatalf("read after: %v", err)
	}
	if string(after) != string(corrupt) {
		t.Fatalf("corrupted file was overwritten: got %q", string(after))
	}
}

func TestMemoryHistoryEvictionAndRestartWithoutLongTermMemory(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := filepath.Join(t.TempDir(), "companion")
	mgr := NewManager(dir, nil, nil, nil)
	now := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	mgr.nowFn = func() time.Time {
		now = now.Add(time.Minute)
		return now
	}

	created, err := mgr.CreateMemory(ctx, CreateMemoryInput{
		Title:         "偏好",
		MaxChars:      200,
		VisibleAgents: []string{"*"},
		Content:       "v1",
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if created.Version != 1 {
		t.Fatalf("expected initial version 1, got %d", created.Version)
	}

	// Update content 12 more times (total 13 versions, 12 snapshots pushed -> keep newest 10).
	curVer := created.Version
	for i := 2; i <= 13; i++ {
		updated, err := mgr.UpdateMemory(ctx, created.ID, UpdateMemoryInput{
			Content:         histStr(fmt.Sprintf("v%d", i)),
			ExpectedVersion: histI64(curVer),
		})
		if err != nil {
			t.Fatalf("update v%d: %v", i, err)
		}
		if updated.History != nil {
			t.Fatalf("UpdateMemory leaked history in public response")
		}
		curVer = updated.Version
	}

	// No-op content update creates no snapshot, does not bump version, and leaves UpdatedAt intact.
	beforeNoop, err := mgr.Snapshot(ctx)
	if err != nil {
		t.Fatalf("snapshot before noop: %v", err)
	}
	var prevUpdatedAt string
	for _, m := range beforeNoop.Memories {
		if m.ID == created.ID {
			prevUpdatedAt = m.UpdatedAt
			break
		}
	}
	noop, err := mgr.UpdateMemory(ctx, created.ID, UpdateMemoryInput{
		Content:         histStr("v13"),
		ExpectedVersion: histI64(curVer),
	})
	if err != nil {
		t.Fatalf("noop update: %v", err)
	}
	if noop.Version != curVer || noop.UpdatedAt != prevUpdatedAt {
		t.Fatalf("expected noop version %d updatedAt %q, got %d %q", curVer, prevUpdatedAt, noop.Version, noop.UpdatedAt)
	}

	// Config-only change bumps version without adding a snapshot.
	cfgChanged, err := mgr.UpdateMemory(ctx, created.ID, UpdateMemoryInput{
		Pinned:          histBool(true),
		ExpectedVersion: histI64(curVer),
	})
	if err != nil {
		t.Fatalf("config update: %v", err)
	}
	if cfgChanged.Version != curVer+1 {
		t.Fatalf("expected version %d after config change, got %d", curVer+1, cfgChanged.Version)
	}
	curVer = cfgChanged.Version

	// Simulate host restart with nil store (long-term memory completely absent/off).
	restarted := NewManager(dir, nil, nil, nil)
	hist, err := restarted.GetMemoryHistory(ctx, created.ID)
	if err != nil {
		t.Fatalf("GetMemoryHistory after restart: %v", err)
	}
	if len(hist.History) != MaxMemoryHistory {
		t.Fatalf("expected %d snapshots, got %d", MaxMemoryHistory, len(hist.History))
	}
	// Oldest versions (1 and 2) were evicted; history starts at version 3.
	if hist.History[0].Version != 3 || hist.History[len(hist.History)-1].Version != 12 {
		t.Fatalf("unexpected history window: first=%d last=%d", hist.History[0].Version, hist.History[len(hist.History)-1].Version)
	}
	// Evicted snapshot restore returns ErrMemorySnapshotNotFound.
	if _, err := restarted.RestoreMemory(ctx, created.ID, RestoreMemoryInput{
		SnapshotVersion: histI64(1),
		ExpectedVersion: histI64(curVer),
	}); !errors.Is(err, ErrMemorySnapshotNotFound) {
		t.Fatalf("expected ErrMemorySnapshotNotFound for evicted version, got %v", err)
	}

	// Restore version 3 while preserving Pinned=true and pushing current content ("v13").
	restored, err := restarted.RestoreMemory(ctx, created.ID, RestoreMemoryInput{
		SnapshotVersion: histI64(3),
		ExpectedVersion: histI64(curVer),
	})
	if err != nil {
		t.Fatalf("restore v3: %v", err)
	}
	if restored.Content != "v3" || !restored.Pinned || restored.History != nil {
		t.Fatalf("unexpected restored memory: %+v", restored)
	}
	histAfter, err := restarted.GetMemoryHistory(ctx, created.ID)
	if err != nil {
		t.Fatalf("history after restore: %v", err)
	}
	last := histAfter.History[len(histAfter.History)-1]
	if last.Content != "v13" || last.Reason != "before_restore" {
		t.Fatalf("expected before_restore snapshot of v13, got %+v", last)
	}
}

func TestPersistFailurePreservesMemoryAndVersion(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := filepath.Join(t.TempDir(), "companion")
	mgr := NewManager(dir, nil, nil, nil)

	created, err := mgr.CreateMemory(ctx, CreateMemoryInput{
		Title:         "原则",
		MaxChars:      200,
		VisibleAgents: []string{"*"},
		Content:       "original content",
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}

	// Replace memories.json with a non-empty directory so atomic rename fails cross-platform.
	memPath := filepath.Join(dir, "memories.json")
	if err := os.Remove(memPath); err != nil {
		t.Fatalf("remove memories.json: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(memPath, "blocker"), 0o755); err != nil {
		t.Fatalf("create blocker dir: %v", err)
	}

	_, err = mgr.UpdateMemory(ctx, created.ID, UpdateMemoryInput{
		Content:         histStr("should not stick"),
		ExpectedVersion: histI64(created.Version),
	})
	if err == nil {
		t.Fatal("expected persist failure, got nil")
	}

	snap, err := mgr.Snapshot(ctx)
	if err != nil {
		t.Fatalf("snapshot: %v", err)
	}
	found := false
	for _, m := range snap.Memories {
		if m.ID == created.ID {
			found = true
			if m.Content != "original content" || m.Version != created.Version {
				t.Fatalf("in-memory state mutated on write failure: content=%q version=%d", m.Content, m.Version)
			}
		}
	}
	if !found {
		t.Fatal("created memory disappeared from snapshot")
	}
}

func TestPinnedMemoryBlocksAllAgentMutations(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	mgr := NewManager(filepath.Join(t.TempDir(), "companion"), nil, nil, nil)
	mem, err := mgr.CreateMemory(ctx, CreateMemoryInput{
		Title:         "核心原则",
		MaxChars:      200,
		VisibleAgents: []string{"*"},
		AutoUpdate:    histBool(true),
		Content:       "never delete",
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	mem, err = mgr.UpdateMemory(ctx, mem.ID, UpdateMemoryInput{
		Pinned: histBool(true),
	})
	if err != nil {
		t.Fatalf("pin: %v", err)
	}

	cases := []struct {
		name string
		in   UpdateMemoryInput
	}{
		{"edit content", UpdateMemoryInput{Content: histStr("changed"), ByAgent: true}},
		{"clear content", UpdateMemoryInput{Content: histStr(""), ByAgent: true}},
		{"disable autoUpdate", UpdateMemoryInput{AutoUpdate: histBool(false), ByAgent: true}},
		{"unpin", UpdateMemoryInput{Pinned: histBool(false), ByAgent: true}},
		{"change visibleAgents", UpdateMemoryInput{VisibleAgents: histSlice([]string{"a"}), ByAgent: true}},
	}
	for _, tc := range cases {
		if _, err := mgr.UpdateMemory(ctx, mem.ID, tc.in); !errors.Is(err, ErrMemoryLocked) {
			t.Fatalf("%s: expected ErrMemoryLocked, got %v", tc.name, err)
		}
	}
	if err := mgr.DeleteMemoryByActor(ctx, mem.ID, true); !errors.Is(err, ErrMemoryLocked) {
		t.Fatalf("delete pinned by agent: expected ErrMemoryLocked, got %v", err)
	}

	// Agent restore must be rejected with ErrMemoryLocked for normal, locked, and pinned items.
	for _, tc := range []struct {
		name       string
		autoUpdate bool
		pinned     bool
	}{
		{"normal", true, false},
		{"locked", false, false},
		{"pinned", true, true},
	} {
		item, err := mgr.CreateMemory(ctx, CreateMemoryInput{
			Title:         "restore-guard-" + tc.name,
			MaxChars:      200,
			VisibleAgents: []string{"*"},
			AutoUpdate:    histBool(tc.autoUpdate),
			Content:       "v1",
		})
		if err != nil {
			t.Fatalf("%s create: %v", tc.name, err)
		}
		item, err = mgr.UpdateMemory(ctx, item.ID, UpdateMemoryInput{
			Content: histStr("v2"),
			Pinned:  histBool(tc.pinned),
		})
		if err != nil {
			t.Fatalf("%s update: %v", tc.name, err)
		}
		if _, err := mgr.RestoreMemory(ctx, item.ID, RestoreMemoryInput{
			SnapshotVersion: histI64(1),
			ExpectedVersion: histI64(item.Version),
			ByAgent:         true,
		}); !errors.Is(err, ErrMemoryLocked) {
			t.Fatalf("%s restore by agent: expected ErrMemoryLocked, got %v", tc.name, err)
		}
		after, err := mgr.GetMemoryHistory(ctx, item.ID)
		if err != nil {
			t.Fatalf("%s history: %v", tc.name, err)
		}
		if after.Version != item.Version || len(after.History) != 1 {
			t.Fatalf("%s mutated after rejected agent restore: %+v", tc.name, after)
		}
	}
}

func TestPublicSnapshotAndPromptStripHistory(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	mgr := NewManager(filepath.Join(t.TempDir(), "companion"), nil, nil, nil)
	mem, err := mgr.CreateMemory(ctx, CreateMemoryInput{
		Title:         "品味",
		MaxChars:      200,
		VisibleAgents: []string{"*"},
		Content:       "secret-old-history-marker",
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if _, err := mgr.UpdateMemory(ctx, mem.ID, UpdateMemoryInput{
		Content: histStr("current-content-marker"),
	}); err != nil {
		t.Fatalf("update: %v", err)
	}

	snap, err := mgr.Snapshot(ctx)
	if err != nil {
		t.Fatalf("snapshot: %v", err)
	}
	raw, err := json.Marshal(snap)
	if err != nil {
		t.Fatalf("marshal snapshot: %v", err)
	}
	if strings.Contains(string(raw), "secret-old-history-marker") || strings.Contains(string(raw), `"history"`) {
		t.Fatalf("snapshot leaked history: %s", string(raw))
	}
	prompt := mgr.BuildPromptContext("agent1", "")
	if strings.Contains(prompt, "secret-old-history-marker") {
		t.Fatalf("prompt leaked history: %s", prompt)
	}
	if !strings.Contains(prompt, "current-content-marker") {
		t.Fatalf("prompt missing current content: %s", prompt)
	}
}

func TestLegacyMemoryWithoutVersionLoadsAsZeroAndConflictWorks(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := filepath.Join(t.TempDir(), "companion")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	legacy := `[{"id":"mem_legacy","title":"旧记忆","prompt":"p","maxChars":160,"visibleAgents":["*"],"autoUpdate":true,"content":"old","sources":["s1"],"sortOrder":1}]`
	if err := os.WriteFile(filepath.Join(dir, "memories.json"), []byte(legacy), 0o644); err != nil {
		t.Fatalf("write legacy: %v", err)
	}
	mgr := NewManager(dir, nil, nil, nil)
	snap, err := mgr.Snapshot(ctx)
	if err != nil {
		t.Fatalf("snapshot: %v", err)
	}
	var legacyMem *Memory
	for i := range snap.Memories {
		if snap.Memories[i].ID == "mem_legacy" {
			legacyMem = &snap.Memories[i]
			break
		}
	}
	if legacyMem == nil || legacyMem.Version != 0 {
		t.Fatalf("expected legacy memory with version 0, got %+v", snap.Memories)
	}
	// Stale expectedVersion returns MemoryConflictError with current content and version.
	_, err = mgr.UpdateMemory(ctx, "mem_legacy", UpdateMemoryInput{
		Content:         histStr("new"),
		ExpectedVersion: histI64(5),
	})
	var conflict *MemoryConflictError
	if !errors.As(err, &conflict) {
		t.Fatalf("expected MemoryConflictError, got %v", err)
	}
	if conflict.CurrentVersion != 0 || conflict.CurrentContent != "old" {
		t.Fatalf("unexpected conflict details: %+v", conflict)
	}
}

func BenchmarkCompanionSnapshotFullHistory(b *testing.B) {
	ctx := context.Background()
	mgr := NewManager(filepath.Join(b.TempDir(), "companion"), nil, nil, nil)
	mem, err := mgr.CreateMemory(ctx, CreateMemoryInput{
		Title:         "北极星",
		MaxChars:      200,
		VisibleAgents: []string{"*"},
		Content:       "v1",
	})
	if err != nil {
		b.Fatalf("create: %v", err)
	}
	for i := 2; i <= 12; i++ {
		mem, err = mgr.UpdateMemory(ctx, mem.ID, UpdateMemoryInput{
			Content: histStr(fmt.Sprintf("benchmark content version %d", i)),
		})
		if err != nil {
			b.Fatalf("update: %v", err)
		}
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := mgr.Snapshot(ctx); err != nil {
			b.Fatalf("snapshot: %v", err)
		}
	}
}

func BenchmarkCompanionBuildPromptFullHistory(b *testing.B) {
	ctx := context.Background()
	mgr := NewManager(filepath.Join(b.TempDir(), "companion"), nil, nil, nil)
	mem, err := mgr.CreateMemory(ctx, CreateMemoryInput{
		Title:         "北极星",
		MaxChars:      200,
		VisibleAgents: []string{"*"},
		Content:       "v1",
	})
	if err != nil {
		b.Fatalf("create: %v", err)
	}
	for i := 2; i <= 12; i++ {
		mem, err = mgr.UpdateMemory(ctx, mem.ID, UpdateMemoryInput{
			Content: histStr(fmt.Sprintf("benchmark content version %d", i)),
		})
		if err != nil {
			b.Fatalf("update: %v", err)
		}
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = mgr.BuildPromptContext("agent1", "")
	}
}
