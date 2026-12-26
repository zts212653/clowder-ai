package companion

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
)

func updateMemoryByAgent(mgr *Manager, ctx context.Context, id string, in UpdateMemoryInput) (Memory, error) {
	in.ByAgent = true
	return mgr.UpdateMemory(ctx, id, in)
}

func TestAgentMemoryGuardAndManualSnapshotProtection(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	mgr := NewManager(filepath.Join(t.TempDir(), "companion"), nil, nil, nil)
	created, err := mgr.CreateMemory(ctx, CreateMemoryInput{
		Title: "经验", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"*"},
		Content: "初始正文",
	})
	if err != nil {
		t.Fatalf("CreateMemory: %v", err)
	}
	withSources, err := mgr.UpdateMemory(ctx, created.ID, UpdateMemoryInput{
		Sources: &[]string{"话题A", "话题B"},
	})
	if err != nil {
		t.Fatalf("seed sources: %v", err)
	}
	for _, tc := range []struct {
		name string
		in   UpdateMemoryInput
	}{
		{"title", UpdateMemoryInput{Title: strPtr("改名")}},
		{"prompt", UpdateMemoryInput{Prompt: strPtr("新提示")}},
		{"maxchars", UpdateMemoryInput{MaxChars: intPtr(300)}},
		{"sync", UpdateMemoryInput{SyncCLI: boolPtr(true)}},
	} {
		if _, err := updateMemoryByAgent(mgr, ctx, created.ID, tc.in); !errors.Is(err, ErrMemoryLocked) {
			t.Fatalf("%s: expected ErrMemoryLocked, got %v", tc.name, err)
		}
	}
	cleared, err := updateMemoryByAgent(mgr, ctx, created.ID, UpdateMemoryInput{Content: strPtr("")})
	if err != nil || cleared.Content != "" {
		t.Fatalf("agent clear unlocked memory content: content=%q err=%v", cleared.Content, err)
	}
	appended, err := updateMemoryByAgent(mgr, ctx, created.ID, UpdateMemoryInput{Sources: &[]string{"话题B", "话题C", "话题C"}})
	if err != nil {
		t.Fatalf("append sources: %v", err)
	}
	if len(appended.Sources) != 3 || appended.Sources[0] != "话题A" || appended.Sources[1] != "话题B" || appended.Sources[2] != "话题C" {
		t.Fatalf("agent sources append must retain old entries and dedupe: %+v", appended.Sources)
	}
	subset, err := updateMemoryByAgent(mgr, ctx, created.ID, UpdateMemoryInput{Sources: &[]string{"话题A"}})
	if err != nil || len(subset.Sources) != 3 {
		t.Fatalf("agent cannot erase existing sources: %+v err=%v", subset.Sources, err)
	}

	manual, err := mgr.UpdateMemory(ctx, created.ID, UpdateMemoryInput{Content: strPtr("人工版本")})
	if err != nil {
		t.Fatalf("manual edit: %v", err)
	}
	curVersion := manual.Version
	for i := 0; i < 12; i++ {
		updated, err := updateMemoryByAgent(mgr, ctx, created.ID, UpdateMemoryInput{
			Content: strPtr("自动版本" + string(rune('a'+i))), ExpectedVersion: &curVersion,
		})
		if err != nil {
			t.Fatalf("auto update %d: %v", i, err)
		}
		curVersion = updated.Version
	}
	hist, err := mgr.GetMemoryHistory(ctx, created.ID)
	if err != nil {
		t.Fatalf("GetMemoryHistory: %v", err)
	}
	if len(hist.History) != MaxMemoryHistory {
		t.Fatalf("expected capped history %d, got %d", MaxMemoryHistory, len(hist.History))
	}
	foundManual := false
	for _, snap := range hist.History {
		if snap.Source == "" && snap.Content == "人工版本" {
			foundManual = true
		}
	}
	if !foundManual {
		t.Fatalf("latest manual snapshot must survive rolling eviction: %+v", hist.History)
	}
	if withSources.ID != created.ID || updatedSources(hist) == nil {
		t.Fatalf("unexpected history setup: %+v", hist)
	}
}

func TestMemoryAutoRollbackKeepsManualSnapshotThroughEviction(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	mgr := NewManager(filepath.Join(t.TempDir(), "companion"), nil, nil, nil)
	created, err := mgr.CreateMemory(ctx, CreateMemoryInput{
		Title: "回退保护", MaxChars: 200, VisibleAgents: []string{"*"}, Content: "人工A",
	})
	if err != nil {
		t.Fatalf("CreateMemory: %v", err)
	}
	byAgent := func(content string, expected int64) Memory {
		t.Helper()
		updated, err := mgr.UpdateMemory(ctx, created.ID, UpdateMemoryInput{
			Content: &content, ExpectedVersion: &expected, ByAgent: true,
		})
		if err != nil {
			t.Fatalf("agent update %q: %v", content, err)
		}
		return updated
	}
	_ = created
	b := byAgent("自动B", created.Version)
	c := byAgent("自动C", b.Version)
	// Roll back to B by restoring snapshot version of B (auto source, not manual).
	bSnap := b.Version
	restored, err := mgr.RestoreMemory(ctx, created.ID, RestoreMemoryInput{SnapshotVersion: &bSnap, ExpectedVersion: &c.Version})
	if err != nil || restored.Content != "自动B" || restored.Source != "auto" {
		t.Fatalf("rollback to B failed: %+v err=%v", restored, err)
	}
	cur := restored.Version
	for i := 0; i < 11; i++ {
		cur = byAgent("后自动"+string(rune('a'+i)), cur).Version
	}
	hist, err := mgr.GetMemoryHistory(ctx, created.ID)
	if err != nil {
		t.Fatalf("GetMemoryHistory: %v", err)
	}
	if len(hist.History) > MaxMemoryHistory {
		t.Fatalf("history exceeded cap: %d", len(hist.History))
	}
	foundA := false
	for _, snap := range hist.History {
		if snap.Source == "" && snap.Content == "人工A" {
			foundA = true
		}
	}
	if !foundA {
		t.Fatalf("manual A snapshot must survive rollback+11 auto updates: %+v", hist.History)
	}
}

func updatedSources(hist MemoryHistoryView) []string {
	if len(hist.History) == 0 {
		return nil
	}
	return hist.History[len(hist.History)-1].Sources
}

func TestMemorySourceJSONAndDeleteMemoryChecked(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	mgr := NewManager(filepath.Join(t.TempDir(), "companion"), nil, nil, nil)
	created, err := mgr.CreateMemory(ctx, CreateMemoryInput{
		Title: "删除保护", MaxChars: 200, VisibleAgents: []string{"*"}, Content: "初始内容",
	})
	if err != nil {
		t.Fatalf("CreateMemory: %v", err)
	}
	manualRaw, _ := json.Marshal(created)
	if strings.Contains(string(manualRaw), `"source"`) {
		t.Fatalf("manual memory JSON must omit source: %s", manualRaw)
	}
	updated, err := mgr.UpdateMemory(ctx, created.ID, UpdateMemoryInput{Content: strPtr("自动内容"), ByAgent: true})
	if err != nil || updated.Source != "auto" {
		t.Fatalf("auto update source: %+v err=%v", updated, err)
	}
	autoRaw, _ := json.Marshal(updated)
	if !strings.Contains(string(autoRaw), `"source":"auto"`) {
		t.Fatalf("auto memory JSON must persist source auto: %s", autoRaw)
	}
	// DeleteMemoryChecked rejects a stale version and keeps the item and history intact.
	stale := updated.Version + 99
	if err := mgr.DeleteMemoryChecked(ctx, created.ID, &stale, false); !errors.Is(err, ErrMemoryVersionConflict) || !errors.Is(err, ErrMemoryConflict) {
		t.Fatalf("stale delete expected ErrMemoryVersionConflict, got %v", err)
	}
	snap, err := mgr.Snapshot(ctx)
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	found := false
	for _, m := range snap.Memories {
		if m.ID == created.ID {
			found = true
		}
	}
	if !found {
		t.Fatalf("stale delete removed memory")
	}
	if hist, err := mgr.GetMemoryHistory(ctx, created.ID); err != nil || len(hist.History) == 0 {
		t.Fatalf("stale delete dropped history: %+v err=%v", hist, err)
	}
	if err := mgr.DeleteMemoryChecked(ctx, created.ID, &updated.Version, false); err != nil {
		t.Fatalf("matching delete failed: %v", err)
	}
	snap, _ = mgr.Snapshot(ctx)
	for _, m := range snap.Memories {
		if m.ID == created.ID {
			t.Fatalf("matching delete left memory behind")
		}
	}
}

func intPtr(n int) *int    { return &n }
func boolPtr(b bool) *bool { return &b }
