package store

import (
	"context"
	"testing"
)

func TestRSIV4NarrowWritesCASAndPause(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(t.TempDir() + "/v4.db")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	mk := func(tp Topic) Topic {
		out, err := st.CreateTopic(ctx, tp, nil)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	tp := mk(Topic{Title: "RSI", LeadAgentID: "lead", EndlessMode: true, EndlessRounds: 2})
	stale := tp
	stale.EndlessMode, stale.EndlessRounds, stale.EndlessGoal, stale.EndlessGoalSource = false, 0, "篡改", "manual"
	if _, err := st.UpdateTopic(ctx, stale); err != nil {
		t.Fatal(err)
	}
	got, err := st.GetTopic(ctx, tp.ID)
	if err != nil || !got.EndlessMode || got.EndlessRounds != 2 || got.EndlessGoal != "" || got.EndlessGoalSource != "" {
		t.Fatalf("UpdateTopic must strip endless fields: %+v err=%v", got, err)
	}
	noLead := mk(Topic{Title: "无lead", EndlessRounds: 1})
	if _, err := st.SetTopicEndlessMode(ctx, noLead.ID, true); err == nil {
		t.Fatal("enable without lead must fail")
	}
	parent := mk(Topic{Title: "父", LeadAgentID: "lead", EndlessMode: true, EndlessRounds: 1})
	if _, ok, err := st.IncrementTopicEndlessRound(ctx, parent.ID, "other"); err != nil || ok {
		t.Fatalf("lead mismatch CAS: ok=%v err=%v", ok, err)
	}
	if bumped, ok, err := st.IncrementTopicEndlessRound(ctx, parent.ID, "lead"); err != nil || !ok || bumped.EndlessRounds != 2 {
		t.Fatalf("lead CAS increment: %+v ok=%v err=%v", bumped, ok, err)
	}
	mk(Topic{Title: "子", Status: TopicWorking, ReturnTopicID: parent.ID, ReturnAgentID: "lead"})
	mk(Topic{Title: "归档", ReturnTopicID: parent.ID, ReturnAgentID: "lead", Archived: true})
	mk(Topic{Title: "空闲", Status: TopicIdle, ReturnTopicID: parent.ID, ReturnAgentID: "lead"})
	if n, err := st.CountPendingReturnSubtopics(ctx, parent.ID); err != nil || n != 1 {
		t.Fatalf("pending count=%d err=%v want 1", n, err)
	}
	if got, ok, err := st.PauseEndlessTopicIfActive(ctx, parent.ID, "lead", "暂停纠偏"); err != nil || !ok || got.EndlessMode || got.Status != TopicNeedsReply || got.NeedsReplyNote != "暂停纠偏" || got.EndlessRounds != 2 {
		t.Fatalf("pause must disable and keep rounds: %+v ok=%v err=%v", got, ok, err)
	}
}
