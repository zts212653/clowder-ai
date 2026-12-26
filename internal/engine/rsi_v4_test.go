package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestDirectHumanMessageStampsAndPredicate(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	tp := mustTopicTitle(t, st, "人类输入甄别")
	res, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "迁移向导生成内容", SystemGenerated: true})
	if err != nil {
		t.Fatalf("PostUserMessage: %v", err)
	}
	if res.Message.AgentID != "system:generated" {
		t.Fatalf("SystemGenerated AgentID = %q", res.Message.AgentID)
	}
	eng.Wait()

	parent := mustTopic(t, st, store.Topic{Title: "父话题", LeadAgentID: "claude"})
	sp, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: parent.ID, Title: "Agent 派生", Prompt: "调查问题", Targets: []string{"claude"},
		ThenNotify: "claude", FromAgent: true, FromAgentID: "claude",
	})
	if err != nil {
		t.Fatalf("SpawnSubtopic: %v", err)
	}
	var first store.Message
	for _, m := range mustMessages(t, st, sp.Topic.ID) {
		if m.SenderType == store.SenderUser {
			first = m
			break
		}
	}
	if first.AgentID != "claude" {
		t.Fatalf("agent-spawned AgentID = %q", first.AgentID)
	}
	sp2, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: parent.ID, Title: "Agent 派生无ID", Prompt: "调查问题2", Targets: []string{"claude"}, FromAgent: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	first = store.Message{}
	for _, m := range mustMessages(t, st, sp2.Topic.ID) {
		if m.SenderType == store.SenderUser {
			first = m
			break
		}
	}
	if first.AgentID != "system:agent-spawn" {
		t.Fatalf("fallback AgentID = %q", first.AgentID)
	}
	eng.Wait()

	base := store.Message{SenderType: store.SenderUser, Status: store.StatusComplete, Content: "x"}
	if !isDirectHumanMessage(tp, base) {
		t.Fatal("plain human message must be accepted")
	}
	for name, msg := range map[string]store.Message{
		"spawn":      {SenderType: store.SenderUser, AgentID: "system:agent-spawn", Content: "x", Status: store.StatusComplete},
		"generated":  {SenderType: store.SenderUser, AgentID: "system:generated", Content: "x", Status: store.StatusComplete},
		"event":      {SenderType: store.SenderUser, EventMeta: &store.EventMeta{}, Content: "x", Status: store.StatusComplete},
		"schedule":   {SenderType: store.SenderUser, ScheduleMeta: &store.ScheduleMeta{}, Content: "x", Status: store.StatusComplete},
		"dm":         {SenderType: store.SenderUser, Channel: store.ChannelDM, Content: "x", Status: store.StatusComplete},
		"streaming":  {SenderType: store.SenderUser, Status: store.StatusStreaming, Content: "x"},
		"agent-post": {SenderType: store.SenderAgent, AgentID: "codex", Content: "x", Status: store.StatusComplete},
	} {
		if isDirectHumanMessage(tp, msg) {
			t.Errorf("predicate accepted %s", name)
		}
	}
	for name, tpCase := range map[string]store.Topic{
		"friend":    {ExternalKey: store.FriendTopicExternalKey("dev")},
		"group":     {ExternalKey: store.GroupTopicExternalKey("g1")},
		"companion": {ExternalKey: store.CompanionTopicExternalKey},
	} {
		if isDirectHumanMessage(tpCase, base) {
			t.Errorf("predicate accepted %s topic", name)
		}
	}
	legacy := store.Topic{SourceTopicID: "parent"}
	if isDirectHumanMessage(legacy, store.Message{SenderType: store.SenderUser, SenderName: "猫（派生任务）", Seq: 1, Content: "x", Status: store.StatusComplete}) {
		t.Fatal("legacy derived suffix at seq 1 must be rejected")
	}
	if !isDirectHumanMessage(legacy, store.Message{SenderType: store.SenderUser, SenderName: "丰哥", Seq: 1, Content: "x", Status: store.StatusComplete}) {
		t.Fatal("human seq 1 must be accepted")
	}
	// Prompt hot-anchor shares the predicate and skips derived user messages.
	anchorTP := mustTopicTitle(t, st, "热锚共用甄别")
	normal := anchorTestMessage(t, st, anchorTP.ID, store.Message{SenderType: store.SenderUser, SenderName: "丰哥", Content: "REAL_HUMAN"})
	anchorTestMessage(t, st, anchorTP.ID, store.Message{SenderType: store.SenderUser, SenderName: "丰哥", AgentID: "system:agent-spawn", Content: "SPAWN_SECRET"})
	trigger := anchorTestMessage(t, st, anchorTP.ID, store.Message{SenderType: store.SenderUser, SenderName: "丰哥", Content: "TRIGGER"})
	anchor := eng.buildTopicAnchor(ctx, anchorTP, mustMessages(t, st, anchorTP.ID), trigger, false, i18n.LocaleZhCN)
	if !strings.Contains(anchor, fmt.Sprintf("#%d：REAL_HUMAN", normal.Seq)) || strings.Contains(anchor, "SPAWN_SECRET") {
		t.Fatalf("anchor did not share human predicate:\n%s", anchor)
	}
}

func TestEndlessNoToolPauseAfterThreeRoundsAndToolReset(t *testing.T) {
	t.Parallel()
	t.Run("three tool-less rounds pause preserving rounds", func(t *testing.T) {
		var calls atomic.Int32
		eng, st := setupEngineWithSelf(t, func(_ *Engine, _ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			calls.Add(1)
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "纯文本汇报"})
		})
		eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 0)
		defer eng.CancelAll()
		tp := mustTopic(t, st, store.Topic{Title: "连续无工具暂停", LeadAgentID: "claude", EndlessMode: true})
		mustPost(t, eng, tp.ID, "开始")
		waitUntil(t, 5*time.Second, func() bool {
			cur, err := st.GetTopic(context.Background(), tp.ID)
			return err == nil && !cur.EndlessMode && cur.Status == store.TopicNeedsReply
		}, "three tool-less rounds pause")
		eng.Wait()
		cur := mustGetTopic(t, st, tp.ID)
		if cur.EndlessRounds <= 0 || !strings.Contains(cur.StatusNote, "连续 3 轮无工具/实验推进") {
			t.Fatalf("unexpected paused topic: %+v", cur)
		}
		if calls.Load() != 3 {
			t.Fatalf("expected exactly 3 rounds before pause, got %d", calls.Load())
		}
	})

	t.Run("tool calls reset the streak", func(t *testing.T) {
		var calls atomic.Int32
		eng, st := setupEngineWithSelf(t, func(_ *Engine, _ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			n := calls.Add(1)
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-tool"})
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: fmt.Sprintf("t-%d", n), ToolName: "shell", ToolInput: "echo ok"})
			emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: fmt.Sprintf("t-%d", n), ToolName: "shell", ToolOutput: "ok", ToolStatus: "ok"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "有工具推进"})
		})
		eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 0)
		tp := mustTopic(t, st, store.Topic{Title: "工具推进不暂停", LeadAgentID: "claude", EndlessMode: true})
		mustPost(t, eng, tp.ID, "开始")
		waitUntil(t, 5*time.Second, func() bool { return calls.Load() >= 5 }, "5 tool-bearing rounds")
		if cur := mustGetTopic(t, st, tp.ID); !cur.EndlessMode || cur.Status == store.TopicNeedsReply {
			t.Fatalf("tool-bearing rounds must not pause: %+v", cur)
		}
		eng.Cancel(tp.ID, "")
		eng.Wait()
	})
}

func TestEndlessSubtopicYieldForWorkingOrQueuedOnly(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	t.Run("working returning child yields parent", func(t *testing.T) {
		var calls atomic.Int32
		eng, st := setupEngineWithSelf(t, func(_ *Engine, _ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			calls.Add(1)
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "阶段完成"})
		})
		eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 0)
		parent := mustTopic(t, st, store.Topic{Title: "父RSI让权", LeadAgentID: "claude", EndlessMode: true})
		if _, err := st.CreateTopic(ctx, store.Topic{
			Title: "在跑子话题", Status: store.TopicWorking, SourceTopicID: parent.ID, ReturnTopicID: parent.ID, ReturnAgentID: "claude", LeadAgentID: "claude",
		}, nil); err != nil {
			t.Fatal(err)
		}
		mustPost(t, eng, parent.ID, "开始")
		waitUntil(t, 3*time.Second, func() bool {
			cur, err := st.GetTopic(ctx, parent.ID)
			return err == nil && strings.Contains(cur.StatusNote, "等待 1 个子话题回传")
		}, "parent yields to working child")
		time.Sleep(80 * time.Millisecond)
		if calls.Load() != 1 {
			t.Fatalf("parent must not schedule while working child returns, calls=%d", calls.Load())
		}
		eng.Cancel(parent.ID, "")
		eng.Wait()
	})

	t.Run("idle legacy return hook does not block parent", func(t *testing.T) {
		var calls atomic.Int32
		eng, st := setupEngineWithSelf(t, func(_ *Engine, _ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			calls.Add(1)
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "阶段完成"})
		})
		eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 0)
		parent := mustTopic(t, st, store.Topic{Title: "父RSI空挂不卡", LeadAgentID: "claude", EndlessMode: true})
		if _, err := st.CreateTopic(ctx, store.Topic{
			Title: "遗留空闲子话题", Status: store.TopicIdle, SourceTopicID: parent.ID, ReturnTopicID: parent.ID, ReturnAgentID: "claude",
		}, nil); err != nil {
			t.Fatal(err)
		}
		mustPost(t, eng, parent.ID, "开始")
		waitUntil(t, 3*time.Second, func() bool { return calls.Load() >= 2 }, "idle child must not block parent")
		eng.Cancel(parent.ID, "")
		eng.Wait()
	})
}

func TestEndlessWaitSleepsAndValidates(t *testing.T) {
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
	if err := eng.SetEndlessWait(ctx, tp.ID, 10*time.Second, "x", "codex"); err == nil {
		t.Fatal("non-lead agent must not schedule RSI sleep")
	}
	if err := eng.SetEndlessWait(ctx, tp.ID, 5*time.Second, "x", "claude"); err == nil {
		t.Fatal("wait below 10s must be rejected")
	}
	archived, err := st.CreateTopic(ctx, store.Topic{Title: "归档", LeadAgentID: "claude", EndlessMode: true, Archived: true}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := eng.SetEndlessWait(ctx, archived.ID, 10*time.Second, "", "claude"); err == nil {
		t.Fatal("archived topic must reject wait")
	}
	mustPost(t, eng, tp.ID, "开始 SLEEP_ONCE")
	waitUntil(t, 3*time.Second, func() bool {
		cur, err := st.GetTopic(ctx, tp.ID)
		return err == nil && strings.Contains(cur.StatusNote, "休眠等待中（至") && !strings.Contains(cur.StatusNote, "·")
	}, "sleep status note without dangling separator")
	time.Sleep(120 * time.Millisecond)
	if calls.Load() != 1 {
		t.Fatalf("sleep must not schedule rounds immediately, calls=%d", calls.Load())
	}
	mustPost(t, eng, tp.ID, "别等了，改走正交路线")
	waitUntil(t, 3*time.Second, func() bool { return calls.Load() >= 3 }, "human post interrupts sleep")
	eng.Cancel(tp.ID, "")
	eng.Wait()
}

func TestEndlessApprovalNarrowGate(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st := openTestStore(t, filepath.Join(t.TempDir(), "v4-approval.db"))
	tp := mustTopic(t, st, store.Topic{Title: "RSI审批窄口", LeadAgentID: "claude", EndlessMode: true, EndlessRounds: 2})
	eng := New(st, runtime.NewDefaultRegistry())
	if _, err := eng.CreateApproval(ctx, CreateApprovalInput{TopicID: tp.ID, Kind: store.ApprovalKindDecision, Title: "要拍板吗"}); err == nil || !strings.Contains(err.Error(), "RSI/无穷模式") {
		t.Fatalf("decision card must be rejected in RSI mode, err=%v", err)
	}
	if _, err := eng.CreateApproval(ctx, CreateApprovalInput{TopicID: tp.ID, Kind: store.ApprovalKindAction, ActionType: "unknown.action", Title: "未知动作"}); err == nil {
		t.Fatal("unregistered action must be rejected in RSI mode")
	}
	eng.RegisterApprovalHandler(stubApprovalActionHandler{actionType: "test.action"})
	if _, err := eng.CreateApproval(ctx, CreateApprovalInput{TopicID: tp.ID, Kind: store.ApprovalKindAction, ActionType: "test.action", Title: "高危动作"}); err != nil {
		t.Fatalf("registered high-risk action must pass original ADR 017a gate: %v", err)
	}
	if got := mustGetTopic(t, st, tp.ID); got.EndlessMode || got.EndlessRounds != 2 {
		t.Fatalf("high-risk approval must stop RSI while preserving rounds: endless=%v rounds=%d", got.EndlessMode, got.EndlessRounds)
	}

	e2, st2, _, handler := setupSilentEvolutionEngine(t, false)
	defer st2.Close()
	endlessTP, err := st2.CreateTopic(ctx, store.Topic{Title: "自动进化RSI", LeadAgentID: "claude", EndlessMode: true}, nil)
	if err != nil {
		t.Fatal(err)
	}
	created, err := e2.CreateApproval(ctx, CreateApprovalInput{
		TopicID: endlessTP.ID, Kind: store.ApprovalKindAction, ActionType: ActionEvolutionApply,
		Payload: json.RawMessage(`{"targetType":"profile","targetId":"a","field":"cautions","baseVersion":0,"afterText":"b"}`),
	})
	if err != nil {
		t.Fatalf("silent evolution.apply must pass existing guardrails in RSI mode: %v", err)
	}
	if !handler.sawLedger || handler.executedCount != 1 || created.Status != store.ApprovalApproved {
		t.Fatalf("silent evolution did not execute with ledger: saw=%v exec=%d status=%s", handler.sawLedger, handler.executedCount, created.Status)
	}
	if after, _ := st2.GetTopic(ctx, endlessTP.ID); !after.EndlessMode {
		t.Fatal("silent evolution.apply must not disable RSI mode")
	}
}
