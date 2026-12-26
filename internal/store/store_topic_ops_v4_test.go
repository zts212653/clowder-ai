package store

import (
	"context"
	"testing"
)

func openV4Store(t *testing.T) *Store {
	t.Helper()
	st, err := Open(t.TempDir() + "/v4.db")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func createV4Topic(t *testing.T, st *Store, tp Topic) Topic {
	t.Helper()
	out, err := st.CreateTopic(context.Background(), tp, nil)
	if err != nil {
		t.Fatal(err)
	}
	return out
}
func TestUpdateTopicStripsEndlessFieldsAndNarrowOpsPreserveRounds(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st := openV4Store(t)
	tp := createV4Topic(t, st, Topic{
		Title: "RSI话题", LeadAgentID: "lead", EndlessMode: true, EndlessRounds: 3,
		EndlessGoal: "旧目标", EndlessGoalSource: EndlessGoalSourceManual,
	})
	stale := tp
	stale.EndlessMode, stale.EndlessRounds, stale.EndlessGoal, stale.EndlessGoalSource = false, 0, "篡改", ""
	if _, err := st.UpdateTopic(ctx, stale); err != nil {
		t.Fatal(err)
	}
	got, err := st.GetTopic(ctx, tp.ID)
	if !got.EndlessMode || got.EndlessRounds != 3 || got.EndlessGoal != "旧目标" || got.EndlessGoalSource != EndlessGoalSourceManual {
		t.Fatalf("UpdateTopic overwrote endless fields: %+v", got)
	}
	if got, err = st.SetTopicEndlessMode(ctx, tp.ID, false); err != nil || got.EndlessMode || got.EndlessRounds != 3 {
		t.Fatalf("disable mode: %+v err=%v", got, err)
	}
	if got, err = st.SetTopicEndlessMode(ctx, tp.ID, true); err != nil || !got.EndlessMode || got.EndlessRounds != 3 {
		t.Fatalf("enable mode: %+v err=%v", got, err)
	}
	if got, err = st.SetTopicEndlessGoalManual(ctx, tp.ID, "新目标"); err != nil || got.EndlessGoal != "新目标" || got.EndlessGoalSource != EndlessGoalSourceManual {
		t.Fatalf("goal set: %+v err=%v", got, err)
	}
	noLead := got
	noLead.LeadAgentID = ""
	if _, err := st.UpdateTopic(ctx, noLead); err != nil {
		t.Fatal(err)
	}
	if _, err := st.SetTopicEndlessMode(ctx, tp.ID, true); err == nil {
		t.Fatal("enabling without lead must fail")
	}
}
func TestEndlessLeadCASAndPendingReturnSubtopicCount(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st := openV4Store(t)
	parent := createV4Topic(t, st, Topic{Title: "父话题", LeadAgentID: "lead", EndlessMode: true, EndlessRounds: 1})
	if _, ok, err := st.IncrementTopicEndlessRound(ctx, parent.ID, "other"); err != nil || ok {
		t.Fatalf("lead mismatch must lose CAS: ok=%v err=%v", ok, err)
	}
	if bumped, ok, err := st.IncrementTopicEndlessRound(ctx, parent.ID, "lead"); err != nil || !ok || bumped.EndlessRounds != 2 {
		t.Fatalf("lead CAS increment: %+v ok=%v err=%v", bumped, ok, err)
	}
	child := createV4Topic(t, st, Topic{Title: "子话题", Status: TopicWorking, ReturnTopicID: parent.ID, ReturnAgentID: "lead"})
	createV4Topic(t, st, Topic{Title: "归档子话题", ReturnTopicID: parent.ID, Archived: true})
	if n, err := st.CountPendingReturnSubtopics(ctx, parent.ID); err != nil || n != 1 {
		t.Fatalf("pending count=%d err=%v want 1", n, err)
	}
	if _, _, err := st.ArchiveTopicTx(ctx, child.ID, parent.UpdatedAt, ""); err != nil {
		t.Fatal(err)
	}
	if n, err := st.CountPendingReturnSubtopics(ctx, parent.ID); err != nil || n != 0 {
		t.Fatalf("pending count after archive=%d err=%v want 0", n, err)
	}
}
