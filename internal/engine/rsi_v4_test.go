package engine

import (
	"context"
	"encoding/json"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func newRSIPlainEngine(t *testing.T) (*Engine, *store.Store, *atomic.Int32) {
	t.Helper()
	var calls atomic.Int32
	eng, st := setupEngineWithSelf(t, func(_ *Engine, _ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		calls.Add(1)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "阶段完成"})
	})
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 40*time.Millisecond, 40*time.Millisecond, 0)
	return eng, st, &calls
}
func TestRSIV4HumanForgeryAndStamps(t *testing.T) {
	t.Parallel()
	eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	tp := mustTopicTitle(t, st, "人类甄别")
	if res, err := eng.PostUserMessage(t.Context(), PostInput{TopicID: tp.ID, Content: "生成", SystemGenerated: true}); err != nil || res.Message.AgentID != "system:generated" {
		t.Fatalf("SystemGenerated stamp: %+v err=%v", res.Message, err)
	}
	parent := mustTopic(t, st, store.Topic{Title: "父", LeadAgentID: "claude"})
	sp, err := eng.SpawnSubtopic(t.Context(), SpawnSubtopicRequest{SourceTopicID: parent.ID, Title: "子", Prompt: "调查", Targets: []string{"claude"}, FromAgent: true})
	if err != nil {
		t.Fatal(err)
	}
	if msgs := mustMessages(t, st, sp.Topic.ID); len(msgs) == 0 || msgs[0].SenderType != store.SenderUser || msgs[0].AgentID != "system:agent-spawn" {
		t.Fatalf("spawn stamp missing: %+v", msgs)
	}
	if base := (store.Message{ID: "m", SenderType: store.SenderUser, Status: store.StatusComplete, Content: "x"}); !isDirectHumanMessage(base) {
		t.Fatal("plain human rejected")
	}
	for _, m := range []store.Message{
		{ID: "a", SenderType: store.SenderUser, AgentID: "system:agent-spawn", Content: "x", Status: store.StatusComplete},
		{ID: "b", SenderType: store.SenderUser, AgentID: "system:generated", Content: "x", Status: store.StatusComplete},
	} {
		if isDirectHumanMessage(m) {
			t.Fatalf("accepted pseudo-user %+v", m)
		}
	}
}
func TestRSIV4ThreeRoundPause(t *testing.T) {
	t.Parallel()
	eng, st, calls := newRSIPlainEngine(t)
	tp := mustTopic(t, st, store.Topic{Title: "无工具暂停", LeadAgentID: "claude", EndlessMode: true})
	mustPost(t, eng, tp.ID, "开始")
	waitUntil(t, 15*time.Second, func() bool {
		cur, err := st.GetTopic(context.Background(), tp.ID)
		return err == nil && !cur.EndlessMode && cur.Status == store.TopicNeedsReply
	}, "3-round pause")
	if cur := mustGetTopic(t, st, tp.ID); cur.EndlessRounds != 3 || calls.Load() != 3 || !strings.Contains(cur.StatusNote, "连续 3 轮无工具") {
		t.Fatalf("paused calls=%d: %+v", calls.Load(), cur)
	}
}
func TestRSIV4SubtopicYield(t *testing.T) {
	t.Parallel()
	eng, st, calls := newRSIPlainEngine(t)
	parent := mustTopic(t, st, store.Topic{Title: "父让权", LeadAgentID: "claude", EndlessMode: true})
	mustTopic(t, st, store.Topic{Title: "子", Status: store.TopicWorking, ReturnTopicID: parent.ID, ReturnAgentID: "claude"})
	mustPost(t, eng, parent.ID, "开始")
	waitUntil(t, 15*time.Second, func() bool {
		cur, err := st.GetTopic(t.Context(), parent.ID)
		return err == nil && strings.Contains(cur.StatusNote, "等待 1 个子话题回传")
	}, "parent yields")
	if calls.Load() != 1 {
		t.Fatalf("parent should yield, calls=%d", calls.Load())
	}
}
func TestRSIV4SingleLeadCancelStopsRevival(t *testing.T) {
	t.Parallel()
	eng, st, calls := newRSIPlainEngine(t)
	tp := mustTopic(t, st, store.Topic{Title: "单停统筹", LeadAgentID: "claude", EndlessMode: true})
	mustPost(t, eng, tp.ID, "开始")
	waitUntil(t, 15*time.Second, func() bool {
		cur, err := st.GetTopic(context.Background(), tp.ID)
		return err == nil && cur.EndlessRounds >= 2 && len(eng.ActiveAgents(tp.ID)) == 0
	}, "timer scheduled")
	eng.Cancel(tp.ID, "claude")
	time.Sleep(120 * time.Millisecond)
	if cur := mustGetTopic(t, st, tp.ID); calls.Load() != 1 || cur.EndlessMode || cur.Status == store.TopicWorking {
		t.Fatalf("single lead cancel revived: calls=%d %+v", calls.Load(), cur)
	}
}
func TestRSIV4ApprovalGateAllowsSilentOnly(t *testing.T) {
	t.Parallel()
	eng, st, _, handler := setupSilentEvolutionEngine(t, false)
	defer st.Close()
	rsi := mustTopic(t, st, store.Topic{Title: "RSI审批", LeadAgentID: "claude", EndlessMode: true})
	payload := json.RawMessage(`{"targetType":"profile","targetId":"a","field":"cautions","baseVersion":0,"afterText":"b"}`)
	created, err := eng.CreateApproval(t.Context(), CreateApprovalInput{TopicID: rsi.ID, Kind: store.ApprovalKindAction, ActionType: ActionEvolutionApply, Payload: payload})
	if err != nil || !handler.sawLedger || handler.executedCount != 1 || created.Status != store.ApprovalApproved {
		t.Fatalf("silent evolution in RSI: err=%v saw=%v exec=%d status=%s", err, handler.sawLedger, handler.executedCount, created.Status)
	}
	eng.SetApprovalCreatePolicy(func(context.Context, store.Topic, *store.Approval) (ApprovalCreateDecision, error) {
		return ApprovalCreateCard, nil
	})
	normal := mustTopic(t, st, store.Topic{Title: "普通话题", LeadAgentID: "claude"})
	pending, err := eng.CreateApproval(t.Context(), CreateApprovalInput{TopicID: normal.ID, Kind: store.ApprovalKindAction, ActionType: ActionEvolutionApply, Payload: payload})
	if err != nil || pending.Status != store.ApprovalPending {
		t.Fatalf("normal pending card: %+v err=%v", pending, err)
	}
	if _, err := eng.CreateApproval(t.Context(), CreateApprovalInput{TopicID: rsi.ID, Kind: store.ApprovalKindAction, ActionType: ActionEvolutionApply, Payload: payload}); err == nil {
		t.Fatal("RSI must reject non-silent evolution card")
	}
	if after, _ := st.GetApproval(t.Context(), pending.ID); after.Status != store.ApprovalPending {
		t.Fatalf("RSI rejection must not supersede normal pending card: %+v", after)
	}
}
