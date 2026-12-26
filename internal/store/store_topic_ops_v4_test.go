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
	stale := Topic{ID: tp.ID, Title: "RSI", LeadAgentID: "lead", EndlessMode: false, EndlessRounds: 0, EndlessGoal: "篡改", EndlessGoalSource: "manual"}
	if _, err := st.UpdateTopic(ctx, stale); err != nil {
		t.Fatal(err)
	}
	got, err := st.GetTopic(ctx, tp.ID)
	if err != nil || !got.EndlessMode || got.EndlessRounds != 2 || got.EndlessGoal != "" || got.EndlessGoalSource != "" {
		t.Fatalf("UpdateTopic must strip endless fields: %+v err=%v", got, err)
	}
	mk(Topic{Title: "子", Status: TopicWorking, ReturnTopicID: tp.ID, ReturnAgentID: "lead"})
	mk(Topic{Title: "归档", ReturnTopicID: tp.ID, ReturnAgentID: "lead", Archived: true})
	if n, err := st.CountPendingReturnSubtopics(ctx, tp.ID); err != nil || n != 1 {
		t.Fatalf("pending count=%d err=%v want 1", n, err)
	}
	for _, m := range []Message{
		{TopicID: tp.ID, SenderType: SenderUser, Channel: ChannelPublic, Content: "u1", Status: StatusComplete},
		{TopicID: tp.ID, SenderType: SenderUser, Channel: ChannelPublic, Content: "u2", Status: StatusComplete},
	} {
		if _, err := st.CreateMessage(ctx, m); err != nil {
			t.Fatal(err)
		}
	}
	if _, ok, err := st.PauseEndlessTopicIfActive(ctx, tp.ID, "lead", 1, "过期暂停"); err != nil || ok {
		t.Fatalf("human after seq must invalidate pause: ok=%v err=%v", ok, err)
	}
	if _, ok, err := st.SetTopicEndlessGoalIfEmpty(ctx, tp.ID, "新", EndlessGoalSourceAgent, "other", false); err != nil || ok {
		t.Fatalf("stale lead CAS: ok=%v err=%v", ok, err)
	}
}
