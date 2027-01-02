package companion

import (
	"context"
	"reflect"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestOrganizeRunsRecordOnlyMeaningfulPassesAndSurviveReload(t *testing.T) {
	t.Parallel()
	mgr, st, _, sr, now := setupCompanionTest(t)
	ctx := context.Background()
	snap, err := mgr.EnsureReady(ctx)
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "项目话题", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	// Nothing to go through yet: only the pass the user started leaves a record.
	for _, manual := range []bool{false, true} {
		if res, err := mgr.OrganizeNow(ctx, manual); err != nil || !res.Skipped {
			t.Fatalf("organize without input manual=%v: res=%+v err=%v", manual, res, err)
		}
	}
	empty := now.UTC().Format(organizeRunTime)

	pass := func(manual bool, edit func(ctx context.Context)) {
		t.Helper()
		*now = now.Add(time.Hour)
		if _, err := st.CreateMessage(ctx, store.Message{
			TopicID: tp.ID, SenderType: store.SenderUser, SenderName: "用户",
			Content: "新的协作消息", Status: store.StatusComplete,
		}); err != nil {
			t.Fatal(err)
		}
		sr.fn = func(ctx context.Context, _ runtime.RunRequest) {
			if edit != nil {
				edit(ctx)
			}
		}
		if res, err := mgr.OrganizeNow(ctx, manual); err != nil || !res.Ran {
			t.Fatalf("organize manual=%v: res=%+v err=%v", manual, res, err)
		}
	}

	pass(false, func(ctx context.Context) {
		txt := "坚持先方案后执行。"
		if _, err := mgr.UpdateMemory(ctx, "northstar", UpdateMemoryInput{Content: &txt, ByAgent: true}); err != nil {
			t.Error(err)
		}
		mgr.RecordAgentProfileUpdated("codex")
		if _, err := mgr.CreateLoop(ctx, CreateLoopInput{Title: "回访"}); err != nil {
			t.Error(err)
		}
	})
	first := now.UTC().Format(organizeRunTime)
	pass(false, nil) // a background pass that changed nothing leaves no record
	pass(true, nil)  // the user asked for this one, so it always does
	want := []OrganizeRun{
		{At: empty},
		{At: first, MemoryIDs: []string{"northstar"}, ProfileIDs: []string{"codex"}, LoopsAdded: 1},
		{At: now.UTC().Format(organizeRunTime)},
	}

	reloaded := NewManager(mgr.Dir(), st, nil, nil)
	for name, m := range map[string]*Manager{"live": mgr, "reloaded": reloaded} {
		runs, err := m.ListOrganizeRuns(ctx)
		if err != nil {
			t.Fatal(err)
		}
		for i := range runs { // empty slices and absent ones read the same
			if len(runs[i].MemoryIDs) == 0 {
				runs[i].MemoryIDs = nil
			}
			if len(runs[i].ProfileIDs) == 0 {
				runs[i].ProfileIDs = nil
			}
		}
		if !reflect.DeepEqual(runs, want) {
			t.Fatalf("%s runs = %+v, want %+v", name, runs, want)
		}
	}
	if msgs, err := st.ListMessages(ctx, snap.Config.TopicID, 0); err != nil || len(msgs) != 0 {
		t.Fatalf("organize records must stay out of the companion chat messages, got %+v err=%v", msgs, err)
	}

	mgr.runs.mu.Lock()
	mgr.runs.loaded = true
	mgr.runs.items = make([]OrganizeRun, maxOrganizeRuns)
	mgr.runs.items[1].At = "second"
	mgr.runs.mu.Unlock()
	mgr.runs.record(OrganizeRun{At: "newest"}, true)
	kept := mgr.runs.list()
	if len(kept) != maxOrganizeRuns || kept[0].At != "second" || kept[len(kept)-1].At != "newest" {
		t.Fatalf("expected only the oldest record to be evicted at %d, kept=%d", maxOrganizeRuns, len(kept))
	}
}
