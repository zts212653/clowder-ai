package engine

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func newPlainEndlessEngine(t *testing.T) (*Engine, *store.Store, *atomic.Int32) {
	t.Helper()
	var calls atomic.Int32
	eng, st := setupEngineWithSelf(t, func(_ *Engine, _ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		calls.Add(1)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "阶段完成"})
	})
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 0)
	return eng, st, &calls
}

func TestDirectHumanMessageStampsAndPredicate(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	tp := mustTopicTitle(t, st, "人类输入甄别")
	res, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "迁移向导", SystemGenerated: true})
	if err != nil || res.Message.AgentID != "system:generated" {
		t.Fatalf("SystemGenerated stamp: %+v err=%v", res.Message, err)
	}
	parent := mustTopic(t, st, store.Topic{Title: "父话题", LeadAgentID: "claude"})
	for _, tc := range []struct{ from, want string }{{"claude", "claude"}, {"", "system:agent-spawn"}} {
		sp, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{SourceTopicID: parent.ID, Title: "Agent 派生", Prompt: "调查", Targets: []string{"claude"}, FromAgent: true, FromAgentID: tc.from})
		if err != nil {
			t.Fatal(err)
		}
		var got string
		for _, m := range mustMessages(t, st, sp.Topic.ID) {
			if m.SenderType == store.SenderUser {
				got = m.AgentID
				break
			}
		}
		if got != tc.want {
			t.Fatalf("spawned AgentID = %q, want %q", got, tc.want)
		}
	}
	eng.Wait()
	base := store.Message{SenderType: store.SenderUser, Status: store.StatusComplete, Content: "x"}
	if !isDirectHumanMessage(tp, base) {
		t.Fatal("plain human message must be accepted")
	}
	bad := []store.Message{
		{SenderType: store.SenderUser, AgentID: "system:agent-spawn", Content: "x", Status: store.StatusComplete},
		{SenderType: store.SenderUser, AgentID: "system:generated", Content: "x", Status: store.StatusComplete},
		{SenderType: store.SenderUser, EventMeta: &store.EventMeta{}, Content: "x", Status: store.StatusComplete},
		{SenderType: store.SenderUser, ScheduleMeta: &store.ScheduleMeta{}, Content: "x", Status: store.StatusComplete},
		{SenderType: store.SenderUser, Channel: store.ChannelDM, Content: "x", Status: store.StatusComplete},
		{SenderType: store.SenderAgent, AgentID: "codex", Content: "x", Status: store.StatusComplete},
	}
	for _, m := range bad {
		if isDirectHumanMessage(tp, m) {
			t.Fatalf("predicate accepted pseudo-user: %+v", m)
		}
	}
}

func TestEndlessNoToolPauseAndToolReset(t *testing.T) {
	t.Parallel()
	t.Run("three tool-less rounds pause preserving rounds", func(t *testing.T) {
		eng, st, calls := newPlainEndlessEngine(t)
		defer eng.CancelAll()
		tp := mustTopic(t, st, store.Topic{Title: "无工具暂停", LeadAgentID: "claude", EndlessMode: true})
		mustPost(t, eng, tp.ID, "开始")
		waitUntil(t, 15*time.Second, func() bool {
			cur, err := st.GetTopic(context.Background(), tp.ID)
			return err == nil && !cur.EndlessMode && cur.Status == store.TopicNeedsReply
		}, "three tool-less rounds pause")
		eng.Wait()
		cur := mustGetTopic(t, st, tp.ID)
		if cur.EndlessRounds != 3 || !strings.Contains(cur.StatusNote, "连续 3 轮无工具/实验推进") || calls.Load() != 3 {
			t.Fatalf("unexpected paused topic calls=%d: %+v", calls.Load(), cur)
		}
	})
	t.Run("tool calls reset streak", func(t *testing.T) {
		var calls atomic.Int32
		eng, st := setupEngineWithSelf(t, func(_ *Engine, _ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			calls.Add(1)
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t", ToolName: "shell", ToolInput: "echo ok"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "有工具推进"})
		})
		eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 0)
		tp := mustTopic(t, st, store.Topic{Title: "工具推进", LeadAgentID: "claude", EndlessMode: true})
		mustPost(t, eng, tp.ID, "开始")
		waitUntil(t, 15*time.Second, func() bool { return calls.Load() >= 5 }, "5 tool-bearing rounds")
		if cur := mustGetTopic(t, st, tp.ID); !cur.EndlessMode || cur.Status == store.TopicNeedsReply {
			t.Fatalf("tool rounds must not pause: %+v", cur)
		}
		eng.Cancel(tp.ID, "")
		eng.Wait()
	})
}

func TestEndlessSubtopicYieldForWorkingOrQueuedOnly(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	t.Run("working returning child yields parent", func(t *testing.T) {
		eng, st, calls := newPlainEndlessEngine(t)
		parent := mustTopic(t, st, store.Topic{Title: "父RSI让权", LeadAgentID: "claude", EndlessMode: true})
		mustTopic(t, st, store.Topic{Title: "在跑子话题", Status: store.TopicWorking, ReturnTopicID: parent.ID, ReturnAgentID: "claude"})
		mustPost(t, eng, parent.ID, "开始")
		waitUntil(t, 15*time.Second, func() bool {
			cur, err := st.GetTopic(ctx, parent.ID)
			return err == nil && strings.Contains(cur.StatusNote, "等待 1 个子话题回传")
		}, "parent yields to working child")
		time.Sleep(80 * time.Millisecond)
		if calls.Load() != 1 {
			t.Fatalf("parent scheduled while working child returns: calls=%d", calls.Load())
		}
		eng.Cancel(parent.ID, "")
		eng.Wait()
	})
}

func TestEndlessParentYieldsThenChildCancelResumes(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st, calls := newPlainEndlessEngine(t)
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 0, 5*time.Millisecond)
	parent := mustTopic(t, st, store.Topic{Title: "父先让权", LeadAgentID: "claude", EndlessMode: true})
	child := mustTopic(t, st, store.Topic{Title: "阻塞子话题", Status: store.TopicWorking, ReturnTopicID: parent.ID, ReturnAgentID: "claude"})
	mustPost(t, eng, parent.ID, "开始")
	waitUntil(t, 15*time.Second, func() bool {
		cur, err := st.GetTopic(ctx, parent.ID)
		return err == nil && strings.Contains(cur.StatusNote, "等待 1 个子话题回传")
	}, "parent yields to child")
	time.Sleep(40 * time.Millisecond)
	if calls.Load() != 1 {
		t.Fatalf("parent started while child still working: calls=%d", calls.Load())
	}
	eng.Cancel(child.ID, "")
	waitUntil(t, 15*time.Second, func() bool { return calls.Load() >= 2 }, "parent resumes after manual child cancel")
	eng.Cancel(parent.ID, "")
	eng.Wait()
}

func TestEndlessWaitSleepsAndInterrupts(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var calls atomic.Int32
	var sleepOnce atomic.Bool
	var topicID string
	eng, st := setupEngineWithSelf(t, func(eng *Engine, _ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		calls.Add(1)
		if strings.Contains(req.Prompt, "SLEEP_ONCE") && sleepOnce.CompareAndSwap(false, true) {
			if err := eng.SetEndlessWait(context.Background(), topicID, 10*time.Second, "", "claude"); err != nil {
				t.Errorf("SetEndlessWait: %v", err)
			}
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "阶段完成"})
	})
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 0)
	tp := mustTopic(t, st, store.Topic{Title: "休眠等待", LeadAgentID: "claude", EndlessMode: true})
	topicID = tp.ID
	archived := mustTopic(t, st, store.Topic{Title: "归档", LeadAgentID: "claude", EndlessMode: true, Archived: true})
	if eng.SetEndlessWait(ctx, tp.ID, 10*time.Second, "", "codex") == nil || eng.SetEndlessWait(ctx, tp.ID, 10*time.Second, "", "") == nil || eng.SetEndlessWait(ctx, tp.ID, 5*time.Second, "", "claude") == nil || eng.SetEndlessWait(ctx, archived.ID, 10*time.Second, "", "claude") == nil {
		t.Fatal("wait validation must reject non-lead / empty agent / <10s / archived")
	}
	mustPost(t, eng, tp.ID, "开始 SLEEP_ONCE")
	waitUntil(t, 15*time.Second, func() bool {
		cur, err := st.GetTopic(ctx, tp.ID)
		return err == nil && strings.Contains(cur.StatusNote, "休眠等待中（至") && !strings.Contains(cur.StatusNote, "·")
	}, "sleep status note")
	if calls.Load() != 1 {
		t.Fatalf("sleep scheduled immediately, calls=%d", calls.Load())
	}
	mustPost(t, eng, tp.ID, "别等了，改走正交路线")
	waitUntil(t, 15*time.Second, func() bool { return calls.Load() >= 3 }, "human post interrupts sleep")
	eng.Cancel(tp.ID, "")
	eng.Wait()
}

func TestEndlessApprovalNarrowGate(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st := openTestStore(t, filepath.Join(t.TempDir(), "v4-approval.db"))
	tp := mustTopic(t, st, store.Topic{Title: "RSI审批窄口", LeadAgentID: "claude", EndlessMode: true, EndlessRounds: 2})
	eng := New(st, runtime.NewDefaultRegistry())
	if _, err := eng.CreateApproval(ctx, CreateApprovalInput{TopicID: tp.ID, Kind: store.ApprovalKindDecision, Title: "要拍板吗"}); err == nil {
		t.Fatal("decision card must be rejected in RSI mode")
	}
	if _, err := eng.CreateApproval(ctx, CreateApprovalInput{TopicID: tp.ID, Kind: store.ApprovalKindAction, ActionType: "unknown.action", Title: "未知动作"}); err == nil {
		t.Fatal("unregistered action must be rejected in RSI mode")
	}
	eng.RegisterApprovalHandler(stubApprovalActionHandler{actionType: "test.action"})
	if _, err := eng.CreateApproval(ctx, CreateApprovalInput{TopicID: tp.ID, Kind: store.ApprovalKindAction, ActionType: "test.action", Title: "高危动作"}); err != nil {
		t.Fatalf("registered high-risk action rejected: %v", err)
	}
	if got := mustGetTopic(t, st, tp.ID); got.EndlessMode || got.EndlessRounds != 2 {
		t.Fatalf("approval must stop RSI and preserve rounds: %+v", got)
	}
	e2, st2, _, _ := setupSilentEvolutionEngine(t, false)
	defer st2.Close()
	etp := mustTopic(t, st2, store.Topic{Title: "自动进化RSI", LeadAgentID: "claude", EndlessMode: true})
	if _, err := e2.CreateApproval(ctx, CreateApprovalInput{
		TopicID: etp.ID, Kind: store.ApprovalKindAction, ActionType: ActionEvolutionApply,
		Payload: json.RawMessage(`{"targetType":"profile","targetId":"a","field":"cautions","baseVersion":0,"afterText":"b"}`),
	}); err != nil {
		t.Fatalf("silent evolution failed in RSI mode: %v", err)
	}
	if after, _ := st2.GetTopic(ctx, etp.ID); !after.EndlessMode {
		t.Fatal("silent evolution must not disable RSI mode")
	}
}
