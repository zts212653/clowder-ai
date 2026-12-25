package engine

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type silentEvolutionProbeHandler struct {
	st            *store.Store
	sawLedger     bool
	closeOnExec   bool
	executedCount int
}

func (h *silentEvolutionProbeHandler) ActionType() string  { return ActionEvolutionApply }
func (h *silentEvolutionProbeHandler) ActionLabel() string { return "自动进化" }
func (h *silentEvolutionProbeHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeNever
}
func (h *silentEvolutionProbeHandler) Validate(_ context.Context, _ store.Topic, _ json.RawMessage) (ApprovalValidation, error) {
	return ApprovalValidation{
		Title: "自动进化", Summary: "自动进化",
		NormalizedPayload: json.RawMessage(`{"targetType":"profile","targetId":"a","field":"cautions","baseVersion":0,"afterText":"b"}`),
	}, nil
}
func (h *silentEvolutionProbeHandler) Execute(ctx context.Context, approval store.Approval) (any, string, error) {
	h.executedCount++
	rec, err := h.st.GetApproval(ctx, approval.ID)
	if err != nil {
		return nil, "", err
	}
	h.sawLedger = rec.Status == store.ApprovalApproved && rec.ExecStatus == store.ApprovalExecNone && rec.DecidedBy == EvolutionAutoDecider
	if h.closeOnExec {
		_ = h.st.Close()
	}
	return map[string]any{"afterVersion": 1}, "已自动应用", nil
}

func setupSilentEvolutionEngine(t *testing.T, closeOnExec bool) (*Engine, *store.Store, store.Topic, *silentEvolutionProbeHandler) {
	t.Helper()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "自动进化测试"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	eng := New(st, runtime.NewDefaultRegistry())
	h := &silentEvolutionProbeHandler{st: st, closeOnExec: closeOnExec}
	eng.RegisterApprovalHandler(h)
	eng.SetApprovalCreatePolicy(func(_ context.Context, _ store.Topic, rec *store.Approval) (ApprovalCreateDecision, error) {
		if rec.ActionType == ActionEvolutionApply {
			return ApprovalCreateSilent, nil
		}
		return ApprovalCreateCard, nil
	})
	return eng, st, tp, h
}

func TestSilentEvolutionCreatesLedgerBeforeExecuteAndSkipsCard(t *testing.T) {
	t.Parallel()
	eng, st, tp, handler := setupSilentEvolutionEngine(t, false)
	defer st.Close()
	created, err := eng.CreateApproval(context.Background(), CreateApprovalInput{
		TopicID: tp.ID, Kind: store.ApprovalKindAction, ActionType: ActionEvolutionApply,
		Payload: json.RawMessage(`{"targetType":"profile","targetId":"a","field":"cautions","baseVersion":0,"afterText":"b"}`),
	})
	if err != nil {
		t.Fatalf("CreateApproval: %v", err)
	}
	if !handler.sawLedger || handler.executedCount != 1 {
		t.Fatalf("execution must see pre-created ledger: saw=%v execs=%d", handler.sawLedger, handler.executedCount)
	}
	if created.Status != store.ApprovalApproved || created.ExecStatus != store.ApprovalExecSucceeded || created.DecidedBy != EvolutionAutoDecider {
		t.Fatalf("unexpected silent approval state: %+v", created)
	}
	if msgs, err := st.ListMessages(context.Background(), tp.ID, 0); err != nil || len(msgs) != 0 {
		t.Fatalf("silent execution must not create card/receipt messages: %+v err=%v", msgs, err)
	}
	pending, _ := st.ListApprovals(context.Background(), store.ApprovalFilter{Status: "pending"})
	if len(pending) != 0 {
		t.Fatalf("silent execution must not create pending cards: %+v", pending)
	}
}

func TestSilentEvolutionWritebackFailureReturnsError(t *testing.T) {
	t.Parallel()
	eng, _, tp, _ := setupSilentEvolutionEngine(t, true)
	_, err := eng.CreateApproval(context.Background(), CreateApprovalInput{
		TopicID: tp.ID, Kind: store.ApprovalKindAction, ActionType: ActionEvolutionApply,
		Payload: json.RawMessage(`{"targetType":"profile","targetId":"a","field":"cautions","baseVersion":0,"afterText":"b"}`),
	})
	if err == nil {
		t.Fatal("writeback failure must not report success")
	}
	if errors.Is(err, store.ErrApprovalAutoDailyLimit) {
		t.Fatalf("unexpected daily limit error: %v", err)
	}
}
