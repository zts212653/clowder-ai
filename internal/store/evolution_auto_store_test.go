package store

import (
	"context"
	"testing"
	"time"
)

func TestCreateAutoEvolutionApprovalDailyLimitAndLatest(t *testing.T) {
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
	first, ok, err := st.CreateAutoEvolutionApproval(ctx, base, "system:evolution-auto", "profile", "a", "cautions")
	if err != nil || !ok {
		t.Fatalf("first auto approval: ok=%v err=%v", ok, err)
	}
	if got := first.CreatedAt.UTC().Format("2006-01-02"); got != "2026-12-25" {
		t.Fatalf("first auto approval should honor injected clock day, got %s", got)
	}
	second := base
	second.Title = "同日第二次"
	if _, ok, err := st.CreateAutoEvolutionApproval(ctx, second, "system:evolution-auto", "profile", "a", "cautions"); err != nil || ok {
		t.Fatalf("same UTC day same field must be rejected: ok=%v err=%v", ok, err)
	}
	first, err = st.UpdateApprovalExecution(ctx, first.ID, ApprovalExecSucceeded, `{"afterVersion":1}`, "done", "")
	if err != nil {
		t.Fatalf("mark first succeeded: %v", err)
	}
	latest, found, err := st.LatestAutoEvolutionApproval(ctx, "system:evolution-auto", "profile", "a", "cautions")
	if err != nil || !found || latest.ID != first.ID {
		t.Fatalf("latest auto record mismatch: found=%v latest=%+v err=%v", found, latest, err)
	}
	now = now.Add(24 * time.Hour)
	nextDay, ok, err := st.CreateAutoEvolutionApproval(ctx, base, "system:evolution-auto", "profile", "a", "cautions")
	if err != nil || !ok {
		t.Fatalf("next UTC day should allow auto write: ok=%v err=%v", ok, err)
	}
	if _, err := st.UpdateApprovalExecution(ctx, nextDay.ID, ApprovalExecSucceeded, `{"afterVersion":2}`, "done", ""); err != nil {
		t.Fatalf("mark next day succeeded: %v", err)
	}
	latest, found, err = st.LatestAutoEvolutionApproval(ctx, "system:evolution-auto", "profile", "a", "cautions")
	if err != nil || !found || latest.ID != nextDay.ID {
		t.Fatalf("latest should move to next day record: found=%v latest=%+v err=%v", found, latest, err)
	}
}
