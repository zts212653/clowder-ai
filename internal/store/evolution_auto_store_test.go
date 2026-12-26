package store

import (
	"context"
	"testing"
	"time"
)

func TestAutoEvolutionApprovalAllowsSameDayAndTracksLatest(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()
	now := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	st.setNowFn(func() time.Time { return now })
	tp, err := st.CreateTopic(ctx, Topic{Title: "自动进化"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	base := Approval{
		TopicID: tp.ID, Kind: ApprovalKindAction, ActionType: "evolution.apply", Title: "自动进化",
		PayloadJSON: `{"targetType":"profile","targetId":"a","field":"cautions","baseVersion":0,"afterText":"x"}`,
		Status:      ApprovalApproved, DecidedBy: "system:evolution-auto", WakePolicy: ApprovalWakeNever,
	}
	first, err := st.CreateApproval(ctx, base)
	if err != nil {
		t.Fatalf("first auto approval: %v", err)
	}
	if got := first.CreatedAt.UTC().Format("2006-01-02"); got != "2026-12-25" {
		t.Fatalf("first auto approval should honor injected clock day, got %s", got)
	}
	second := base
	second.Title = "同日第二次"
	secondRec, err := st.CreateApproval(ctx, second)
	if err != nil {
		t.Fatalf("same UTC day same field must auto-apply again: %v", err)
	}
	if _, err := st.UpdateApprovalExecution(ctx, first.ID, ApprovalExecSucceeded, `{"afterVersion":1}`, "done", ""); err != nil {
		t.Fatalf("mark first succeeded: %v", err)
	}
	if _, err := st.UpdateApprovalExecution(ctx, secondRec.ID, ApprovalExecSucceeded, `{"afterVersion":2}`, "done", ""); err != nil {
		t.Fatalf("mark second succeeded: %v", err)
	}
	latest, found, err := st.LatestAutoEvolutionApproval(ctx, "system:evolution-auto", "profile", "a", "cautions")
	if err != nil || !found || latest.ID != secondRec.ID {
		t.Fatalf("latest auto record mismatch: found=%v latest=%+v err=%v", found, latest, err)
	}
}
