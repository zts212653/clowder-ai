package engine

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestSweepAutoArchive_ExemptionsAndThreshold(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "engine-auto-archive.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	proj, err := st.EnsureProject(ctx, "clowder", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := New(st, reg)

	oldIdle, err := st.CreateTopic(ctx, store.Topic{Title: "Old Idle"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	pinnedOld, err := st.CreateTopic(ctx, store.Topic{Title: "Pinned Old", Pinned: true}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	needsReplyOld, err := st.CreateTopic(ctx, store.Topic{
		Title:          "Needs Reply Old",
		Status:         store.TopicNeedsReply,
		NeedsReplyNote: "@了你：等确认",
	}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	runningOld, err := st.CreateTopic(ctx, store.Topic{
		Title:  "Running Old",
		Status: store.TopicWorking,
	}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	reuseTarget, err := st.CreateTopic(ctx, store.Topic{Title: "Schedule Reuse Target"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	disabledReuseTarget, err := st.CreateTopic(ctx, store.Topic{Title: "Disabled Reuse Target"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	enabledReuseSched, err := st.CreateSchedule(ctx, store.Schedule{
		Name:      "Active Reuse",
		CronExpr:  "0 9 * * *",
		Prompt:    "check",
		TopicMode: store.ScheduleTopicReuse,
		TopicID:   reuseTarget.ID,
		Enabled:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = enabledReuseSched

	if _, err := st.CreateSchedule(ctx, store.Schedule{
		Name:      "Disabled Reuse",
		CronExpr:  "0 9 * * *",
		Prompt:    "check",
		TopicMode: store.ScheduleTopicReuse,
		TopicID:   disabledReuseTarget.ID,
		Enabled:   false,
	}); err != nil {
		t.Fatal(err)
	}

	newModeSched, err := st.CreateSchedule(ctx, store.Schedule{
		Name:      "Daily Fresh",
		CronExpr:  "0 9 * * *",
		Prompt:    "report",
		TopicMode: store.ScheduleTopicNew,
		Enabled:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	oldNewModeTopic, err := st.CreateTopic(ctx, store.Topic{
		Title:      "Daily Fresh · 08-01",
		ScheduleID: newModeSched.ID,
	}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	// Ensure created topics are not archived at current time.
	nowRes, err := eng.SweepAutoArchive(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if nowRes.ArchivedCount != 0 {
		t.Fatalf("expected 0 archived at current time, got %+v", nowRes)
	}

	// Sweep 121 days in the future: oldIdle, disabledReuseTarget, and oldNewModeTopic should archive;
	// pinned, needs_reply, running, and enabled reuse target must stay active.
	future := time.Now().UTC().Add(121 * 24 * time.Hour)
	res, err := eng.SweepAutoArchiveAt(ctx, future)
	if err != nil {
		t.Fatal(err)
	}

	got := map[string]bool{}
	for _, id := range res.ArchivedIDs {
		got[id] = true
	}
	wantArchived := []string{oldIdle.ID, disabledReuseTarget.ID, oldNewModeTopic.ID}
	for _, id := range wantArchived {
		if !got[id] {
			t.Fatalf("expected topic %s to be auto-archived, got %v", id, res.ArchivedIDs)
		}
	}
	if res.ArchivedCount != len(wantArchived) {
		t.Fatalf("expected %d archived, got %d (%v)", len(wantArchived), res.ArchivedCount, res.ArchivedIDs)
	}

	stillActive := []string{pinnedOld.ID, needsReplyOld.ID, runningOld.ID, reuseTarget.ID}
	for _, id := range stillActive {
		tp, err := st.GetTopic(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		if tp.Archived {
			t.Fatalf("expected topic %s (%s) to remain active", tp.Title, tp.ID)
		}
	}

	// Unarchiving bumps updated_at to real time, so sweeping at real time + 121d won't touch a
	// topic unarchived at real time? Wait: unarchiving sets updated_at=now, so sweeping at now+100d stays active.
	if _, err := eng.UnarchiveTopic(ctx, oldIdle.ID); err != nil {
		t.Fatal(err)
	}
	res100d, err := eng.SweepAutoArchiveAt(ctx, time.Now().UTC().Add(100*24*time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if res100d.ArchivedCount != 0 {
		t.Fatalf("expected unarchived topic to stay active within 120d, got %+v", res100d)
	}

	// When disabled, sweep does nothing even past cutoff.
	if _, err := st.SetTopicAutoArchiveConfig(ctx, store.TopicAutoArchiveConfig{Enabled: false, Days: 30}); err != nil {
		t.Fatal(err)
	}
	resDisabled, err := eng.SweepAutoArchiveAt(ctx, future.Add(365*24*time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if resDisabled.ArchivedCount != 0 {
		t.Fatalf("expected 0 archived when disabled, got %+v", resDisabled)
	}
}
