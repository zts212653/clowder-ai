package engine

import (
	"context"
	"encoding/json"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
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
	if sp, err := eng.SpawnSubtopic(t.Context(), SpawnSubtopicRequest{SourceTopicID: tp.ID, Title: "子", Prompt: "调查", Targets: []string{"claude"}, FromAgent: true}); err != nil {
		t.Fatal(err)
	} else if msgs := mustMessages(t, st, sp.Topic.ID); len(msgs) == 0 || msgs[0].AgentID != "system:agent-spawn" {
		t.Fatalf("spawn stamp missing: %+v", msgs)
	}
	if isDirectHumanMessage(store.Message{ID: "a", SenderType: store.SenderUser, AgentID: "system:agent-spawn", Content: "x", Status: store.StatusComplete}) || isDirectHumanMessage(store.Message{ID: "b", SenderType: store.SenderUser, AgentID: "system:generated", Content: "x", Status: store.StatusComplete}) {
		t.Fatal("accepted pseudo-user with non-empty AgentID")
	}
}
func TestRSIV4ThreeRoundPause(t *testing.T) {
	t.Parallel()
	eng, st, calls := newRSIPlainEngine(t)
	tp := mustTopic(t, st, store.Topic{Title: "无工具暂停", LeadAgentID: "claude", EndlessMode: true})
	mustPost(t, eng, tp.ID, "开始")
	waitUntil(t, 15*time.Second, func() bool {
		cur, err := st.GetTopic(context.Background(), tp.ID)
		return err == nil && !cur.EndlessMode && cur.Status == store.TopicNeedsReply && cur.EndlessRounds == 3 && calls.Load() == 3 && strings.Contains(cur.StatusNote, "连续 3 轮无工具")
	}, "3-round pause")
}
func TestRSIV4SubtopicYield(t *testing.T) {
	t.Parallel()
	eng, st, calls := newRSIPlainEngine(t)
	parent := mustTopic(t, st, store.Topic{Title: "父让权", LeadAgentID: "claude", EndlessMode: true})
	mustTopic(t, st, store.Topic{Title: "子", Status: store.TopicWorking, ReturnTopicID: parent.ID, ReturnAgentID: "claude"})
	mustPost(t, eng, parent.ID, "开始")
	waitUntil(t, 15*time.Second, func() bool {
		cur, err := st.GetTopic(t.Context(), parent.ID)
		return err == nil && strings.Contains(cur.StatusNote, "等待 1 个子话题回传") && calls.Load() == 1
	}, "parent yields")
}
func TestRSIV4SingleLeadCancelStopsRevival(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		eng, st, calls := newRSIPlainEngine(t)
		eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 250*time.Millisecond, 250*time.Millisecond, 0)
		tp := mustTopic(t, st, store.Topic{Title: "单停统筹", LeadAgentID: "claude", EndlessMode: true})
		mustPost(t, eng, tp.ID, "开始")
		synctest.Wait()
		if cur := mustGetTopic(t, st, tp.ID); cur.EndlessRounds < 2 || len(eng.ActiveAgents(tp.ID)) != 0 {
			t.Fatalf("expected round 2 timer scheduled, got rounds=%d active=%v", cur.EndlessRounds, eng.ActiveAgents(tp.ID))
		}
		eng.Cancel(tp.ID, "claude")
		time.Sleep(time.Second)
		synctest.Wait()
		if cur := mustGetTopic(t, st, tp.ID); calls.Load() != 1 || cur.EndlessMode || cur.Status == store.TopicWorking {
			t.Fatalf("single lead cancel revived: calls=%d %+v", calls.Load(), cur)
		}
	})
}
func TestRSIV4ApprovalGateAllowsSilentOnly(t *testing.T) {
	t.Parallel()
	eng, st, _, _ := setupSilentEvolutionEngine(t, false)
	rsi := mustTopic(t, st, store.Topic{Title: "RSI审批", LeadAgentID: "claude", EndlessMode: true})
	payload := json.RawMessage(`{"targetType":"profile","targetId":"a","field":"cautions","baseVersion":0,"afterText":"b"}`)
	if _, err := eng.CreateApproval(t.Context(), CreateApprovalInput{TopicID: rsi.ID, Kind: store.ApprovalKindAction, ActionType: ActionEvolutionApply, Payload: payload}); err != nil {
		t.Fatalf("silent evolution in RSI: %v", err)
	}
	eng.SetApprovalCreatePolicy(func(context.Context, store.Topic, *store.Approval) (ApprovalCreateDecision, error) {
		return ApprovalCreateCard, nil
	})
	normal := mustTopic(t, st, store.Topic{Title: "普通话题", LeadAgentID: "claude"})
	pending, _ := eng.CreateApproval(t.Context(), CreateApprovalInput{TopicID: normal.ID, Kind: store.ApprovalKindAction, ActionType: ActionEvolutionApply, Payload: payload})
	if _, err := eng.CreateApproval(t.Context(), CreateApprovalInput{TopicID: rsi.ID, Kind: store.ApprovalKindAction, ActionType: ActionEvolutionApply, Payload: payload}); err == nil {
		t.Fatal("RSI must reject non-silent evolution card")
	}
	if after, _ := st.GetApproval(t.Context(), pending.ID); after.Status != store.ApprovalPending {
		t.Fatalf("RSI rejection must not supersede normal pending card: %+v", after)
	}
}
func TestRSIGoalSteerRefresh(t *testing.T) {
	t.Parallel()
	var engRef *Engine
	var topicID string
	var calls atomic.Int32
	eng, st := setupSteerTestEngine(t, func(ctx context.Context, _ runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		switch calls.Add(1) {
		case 2:
			<-steerCh
			engRef.SetTopicEndlessGoal(ctx, topicID, "claude", "HUMAN_NEW")
		case 3:
			engRef.SetTopicEndlessGoal(ctx, topicID, "claude", "AUTO_BAD")
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	engRef = eng
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 20*time.Millisecond, 20*time.Millisecond, 0)
	tp := mustTopic(t, st, store.Topic{Title: "steer", LeadAgentID: "claude", EndlessMode: true, EndlessGoal: "OLD", EndlessGoalSource: store.EndlessGoalSourceAgent})
	topicID = tp.ID
	mustPost(t, eng, tp.ID, "开始")
	waitUntil(t, 15*time.Second, func() bool { return calls.Load() >= 2 }, "round2 running")
	mustPostInput(t, eng, PostInput{TopicID: tp.ID, Content: "@claude 实时纠偏"})
	waitUntil(t, 15*time.Second, func() bool { return mustGetTopic(t, st, tp.ID).Status == store.TopicNeedsReply }, "autonomous reject")
	if mustGetTopic(t, st, tp.ID).EndlessGoal != "HUMAN_NEW" {
		t.Fatal("human steer must refresh; next autonomous round must not")
	}
	manual := mustTopic(t, st, store.Topic{Title: "manual", LeadAgentID: "claude", EndlessMode: true, EndlessGoal: "LOCKED", EndlessGoalSource: store.EndlessGoalSourceManual})
	if _, ok, _ := eng.SetTopicEndlessGoal(context.Background(), manual.ID, "claude", "LOCKED2"); ok || mustGetTopic(t, st, manual.ID).EndlessGoal != "LOCKED" {
		t.Fatal("manual goal must stay read-only")
	}
}
func TestRSIDefaultTopicSpawnPrompt(t *testing.T) {
	t.Parallel()
	for _, endless := range []bool{true, false} {
		var b strings.Builder
		writeSystemLeadSection(&b, store.Agent{ID: "claude"}, store.Topic{EndlessMode: endless}, &store.Agent{ID: "claude"}, true, systemPromptShellVars{cliCmd: "clowder"}, systemCopyForLocale("zh-CN"))
		out := b.String()
		if got := strings.Contains(out, "clowder topic spawn \"") && strings.Contains(out, "--then"); got != endless {
			t.Fatalf("endless=%v: unexpected topic spawn rule presence (%v): %s", endless, got, out)
		}
	}
}
