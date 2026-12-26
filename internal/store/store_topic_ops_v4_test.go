package store

import (
	"context"
	"strings"
	"testing"
)

func TestUpdateTopicStripsEndlessFieldsAndNarrowOpsPreserveRounds(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(t.TempDir() + "/v4-topic.db")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	tp, err := st.CreateTopic(ctx, Topic{
		Title: "RSI话题", LeadAgentID: "lead", EndlessMode: true, EndlessRounds: 3,
		EndlessGoal: "旧目标", EndlessGoalSource: EndlessGoalSourceManual,
	}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	// A stale full-topic snapshot must not revive/rollback endless runtime fields.
	stale := tp
	stale.EndlessMode = false
	stale.EndlessRounds = 0
	stale.EndlessGoal = "篡改目标"
	stale.EndlessGoalSource = ""
	if _, err := st.UpdateTopic(ctx, stale); err != nil {
		t.Fatalf("stale UpdateTopic: %v", err)
	}
	got, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !got.EndlessMode || got.EndlessRounds != 3 || got.EndlessGoal != "旧目标" || got.EndlessGoalSource != EndlessGoalSourceManual {
		t.Fatalf("UpdateTopic overwrote endless fields: %+v", got)
	}

	// Disable/enable via the narrow port preserves rounds.
	got, err = st.SetTopicEndlessMode(ctx, tp.ID, false)
	if err != nil || got.EndlessMode || got.EndlessRounds != 3 {
		t.Fatalf("disable should preserve rounds: %+v err=%v", got, err)
	}
	got, err = st.SetTopicEndlessMode(ctx, tp.ID, true)
	if err != nil || !got.EndlessMode || got.EndlessRounds != 3 {
		t.Fatalf("re-enable should preserve rounds: %+v err=%v", got, err)
	}

	// Manual goal update/clear keeps the manual lock source in sync.
	got, err = st.SetTopicEndlessGoalManual(ctx, tp.ID, "新目标")
	if err != nil || got.EndlessGoal != "新目标" || got.EndlessGoalSource != EndlessGoalSourceManual {
		t.Fatalf("manual goal update: %+v err=%v", got, err)
	}
	got, err = st.SetTopicEndlessGoalManual(ctx, tp.ID, "")
	if err != nil || got.EndlessGoal != "" || got.EndlessGoalSource != "" {
		t.Fatalf("manual goal clear: %+v err=%v", got, err)
	}

	// Enabling without a lead must fail.
	noLead := got
	noLead.LeadAgentID = ""
	if _, err := st.UpdateTopic(ctx, noLead); err != nil {
		t.Fatal(err)
	}
	if _, err := st.SetTopicEndlessMode(ctx, tp.ID, true); err == nil {
		t.Fatal("enabling endless mode without lead must fail")
	}
}

func TestEndlessLeadCASAndPendingReturnSubtopicCount(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(t.TempDir() + "/v4-sub.db")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	parent, err := st.CreateTopic(ctx, Topic{Title: "父话题", LeadAgentID: "lead", EndlessMode: true, EndlessRounds: 1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok, err := st.IncrementTopicEndlessRound(ctx, parent.ID, "other-lead"); err != nil || ok {
		t.Fatalf("lead mismatch must lose CAS: ok=%v err=%v", ok, err)
	}
	bumped, ok, err := st.IncrementTopicEndlessRound(ctx, parent.ID, "lead")
	if err != nil || !ok || bumped.EndlessRounds != 2 {
		t.Fatalf("lead CAS increment failed: %+v ok=%v err=%v", bumped, ok, err)
	}

	child, err := st.CreateTopic(ctx, Topic{Title: "子话题", Status: TopicWorking, SourceTopicID: parent.ID, ReturnTopicID: parent.ID, ReturnAgentID: "lead", LeadAgentID: "lead"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	archivedChild, err := st.CreateTopic(ctx, Topic{Title: "已归档子话题", ReturnTopicID: parent.ID, Archived: true}, nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = archivedChild
	if n, err := st.CountPendingReturnSubtopics(ctx, parent.ID); err != nil || n != 1 {
		t.Fatalf("pending returning subtopics = %d err=%v, want 1", n, err)
	}
	if _, _, err := st.ArchiveTopicTx(ctx, child.ID, parent.UpdatedAt, ""); err != nil {
		t.Fatalf("archive child: %v", err)
	}
	if n, err := st.CountPendingReturnSubtopics(ctx, parent.ID); err != nil || n != 0 {
		t.Fatalf("pending returning subtopics after archive = %d err=%v, want 0", n, err)
	}
	if strings.TrimSpace(bumped.ID) == "" || bumped.ID != parent.ID {
		t.Fatal("unexpected topic id")
	}
}
