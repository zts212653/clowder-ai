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
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 0)
	return eng, st, &calls
}

func TestRSIV4HumanForgeryAndStamps(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	tp := mustTopicTitle(t, st, "人类甄别")
	res, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "生成", SystemGenerated: true})
	if err != nil || res.Message.AgentID != "system:generated" {
		t.Fatalf("SystemGenerated stamp: %+v err=%v", res.Message, err)
	}
	parent := mustTopic(t, st, store.Topic{Title: "父", LeadAgentID: "claude"})
	sp, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{SourceTopicID: parent.ID, Title: "子", Prompt: "调查", Targets: []string{"claude"}, FromAgent: true})
	if err != nil {
		t.Fatal(err)
	}
	if msgs := mustMessages(t, st, sp.Topic.ID); len(msgs) == 0 || msgs[0].SenderType != store.SenderUser || msgs[0].AgentID != "system:agent-spawn" {
		t.Fatalf("spawn stamp missing: %+v", msgs)
	}
	base := store.Message{ID: "m", SenderType: store.SenderUser, Status: store.StatusComplete, Content: "x"}
	if !isDirectHumanMessage(tp, base) {
		t.Fatal("plain human rejected")
	}
	bad := []store.Message{
		{ID: "a", SenderType: store.SenderUser, AgentID: "system:agent-spawn", Content: "x", Status: store.StatusComplete},
		{ID: "b", SenderType: store.SenderUser, AgentID: "system:generated", Content: "x", Status: store.StatusComplete},
		{ID: "d", SenderType: store.SenderUser, Channel: store.ChannelDM, Content: "x", Status: store.StatusComplete},
	}
	for _, m := range bad {
		if isDirectHumanMessage(tp, m) {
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
	ctx := context.Background()
	eng, st, calls := newRSIPlainEngine(t)
	parent := mustTopic(t, st, store.Topic{Title: "父让权", LeadAgentID: "claude", EndlessMode: true})
	mustTopic(t, st, store.Topic{Title: "子", Status: store.TopicWorking, ReturnTopicID: parent.ID, ReturnAgentID: "claude"})
	mustPost(t, eng, parent.ID, "开始")
	waitUntil(t, 15*time.Second, func() bool {
		cur, err := st.GetTopic(ctx, parent.ID)
		return err == nil && strings.Contains(cur.StatusNote, "等待 1 个子话题回传")
	}, "parent yields")
	if calls.Load() != 1 {
		t.Fatalf("parent should yield, calls=%d", calls.Load())
	}
	eng.Wait()
}

func TestRSIV4DoubleEpochIntercept(t *testing.T) {
	t.Parallel()
	st := openTestStore(t, ":memory:")
	tp := mustTopic(t, st, store.Topic{Title: "epoch", LeadAgentID: "claude", EndlessMode: true})
	eng := New(st, runtime.NewDefaultRegistry())
	eng.mu.Lock()
	eng.endless.cancelEpoch[tp.ID] = 2
	eng.endless.timers[tp.ID] = endlessTimerEntry{id: 7, cancel: func() {}}
	eng.slotCoord.topicStopEpoch[tp.ID] = 1
	eng.mu.Unlock()
	base := queuedTask{topicID: tp.ID, agentID: "claude", endlessRound: 1, endlessEpoch: 2, endlessTimerID: 7, requireStopEpoch: true, stopEpoch: 1}
	for _, mutate := range []func(*queuedTask){func(t *queuedTask) { t.endlessEpoch = 1 }, func(t *queuedTask) { t.endlessTimerID = 99 }, func(t *queuedTask) { t.stopEpoch = 0 }} {
		task := base
		mutate(&task)
		if err := eng.enqueue(task); err != context.Canceled {
			t.Fatalf("mismatch must return Canceled, got %v", err)
		}
	}
}

func TestRSIV4ApprovalGateAllowsSilentOnly(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st, _, handler := setupSilentEvolutionEngine(t, false)
	defer st.Close()
	tp := mustTopic(t, st, store.Topic{Title: "RSI审批", LeadAgentID: "claude", EndlessMode: true})
	if _, err := eng.CreateApproval(ctx, CreateApprovalInput{TopicID: tp.ID, Kind: store.ApprovalKindDecision, Title: "弹窗"}); err == nil {
		t.Fatal("decision card must be rejected in RSI mode")
	}
	created, err := eng.CreateApproval(ctx, CreateApprovalInput{TopicID: tp.ID, Kind: store.ApprovalKindAction, ActionType: ActionEvolutionApply, Payload: json.RawMessage(`{"targetType":"profile","targetId":"a","field":"cautions","baseVersion":0,"afterText":"b"}`)})
	if err != nil || !handler.sawLedger || handler.executedCount != 1 || created.Status != store.ApprovalApproved {
		t.Fatalf("silent evolution in RSI: err=%v saw=%v exec=%d status=%s", err, handler.sawLedger, handler.executedCount, created.Status)
	}
}
