package engine

import (
	"context"
	"strings"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupMultiHandoffEngine(
	t *testing.T,
	agents []store.Agent,
	handler func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)),
) (*Engine, *store.Store) {
	t.Helper()
	eng, st := setupEngineWithSelf(t, handler, agents...)
	eng.SetCLIEnv("http://127.0.0.1:1", "clowder", "")
	t.Cleanup(func() { eng.Wait() })
	return eng, st
}

func TestMultiHandoffSameTurnAccumulatesParallelWithIndividualGoalsAndEfforts(t *testing.T) {
	t.Parallel()
	type seenTurn struct {
		effort string
		prompt string
	}
	var mu sync.Mutex
	workerTurns := map[string]seenTurn{}
	claudeTurns := 0
	var topicID string

	eng, st := setupMultiHandoffEngine(t, []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", ReasoningEffort: "medium", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", ReasoningEffort: "medium", Available: true},
		{ID: "gemini", Name: "Gemini", DisplayName: "Gemini", Adapter: "mock", ReasoningEffort: "medium", Available: true},
		{ID: "alpha", Name: "Alpha", DisplayName: "Alpha", Adapter: "mock", ReasoningEffort: "medium", Available: true},
		{ID: "beta", Name: "Beta", DisplayName: "Beta", Adapter: "mock", ReasoningEffort: "medium", Available: true},
	}, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "claude" {
			mu.Lock()
			claudeTurns++
			turnNum := claudeTurns
			mu.Unlock()
			if turnNum == 1 {
				steps := []struct {
					in             QueueHandoffInput
					wantAction     string
					wantTargets    int
					wantAdded      string
					wantThen       string
					wantDispatches int
				}{
					{QueueHandoffInput{TopicID: topicID, FromAgentID: "claude", Targets: []string{"codex"}, Goal: "实现后端接口", Effort: "high", ThenNotify: "claude"}, "handoff", 1, "codex", "claude", 0},
					{QueueHandoffInput{TopicID: topicID, FromAgentID: "claude", Targets: []string{"gemini"}, Goal: "补齐前端页面", Effort: "low"}, "parallel", 2, "gemini", "claude", 2},
					{QueueHandoffInput{TopicID: topicID, FromAgentID: "claude", Targets: []string{"alpha"}, Goal: "编写回归测试", Effort: "medium", ThenNotify: "claude"}, "parallel", 3, "alpha", "claude", 3},
					{QueueHandoffInput{TopicID: topicID, FromAgentID: "claude", Targets: []string{"beta"}, Goal: "更新使用文档"}, "parallel", 4, "beta", "claude", 4},
				}
				for i, step := range steps {
					res, err := eng.QueueHandoff(runCtx, step.in)
					if err != nil {
						t.Errorf("handoff %d failed: %v", i+1, err)
					} else if res.Action.Action != step.wantAction || len(res.Action.Targets) != step.wantTargets ||
						len(res.AddedTargets) != 1 || res.AddedTargets[0] != step.wantAdded ||
						res.Action.ThenNotify != step.wantThen || len(res.Action.Dispatches) != step.wantDispatches {
						t.Errorf("unexpected res %d: %+v", i+1, res)
					}
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已拆分四条任务并行推进。"})
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "四路产出已全部汇总完毕。"})
			return
		}
		mu.Lock()
		workerTurns[req.AgentID] = seenTurn{effort: req.ReasoningEffort, prompt: req.Prompt}
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: req.AgentID + " 已完成分工。"})
	})

	tp := mustTopic(t, st, store.Topic{Title: "同回合多次交接累加", LeadAgentID: "claude"})
	topicID = tp.ID
	mustPostWait(t, eng, tp.ID, "@Claude 请拆活给四位成员")

	mu.Lock()
	defer mu.Unlock()
	if claudeTurns != 2 {
		t.Fatalf("expected claude to run twice (dispatch + parallel summary), got %d", claudeTurns)
	}
	want := map[string]struct{ goal, effort string }{
		"codex":  {goal: "实现后端接口", effort: "high"},
		"gemini": {goal: "补齐前端页面", effort: "low"},
		"alpha":  {goal: "编写回归测试", effort: "medium"},
		"beta":   {goal: "更新使用文档", effort: "medium"},
	}
	if len(workerTurns) != len(want) {
		t.Fatalf("expected all 4 workers to run, got %v", workerTurns)
	}
	for id, exp := range want {
		got, ok := workerTurns[id]
		if !ok {
			t.Fatalf("worker %s was never woken up", id)
		}
		if !strings.Contains(got.prompt, exp.goal) || got.effort != exp.effort {
			t.Errorf("worker %s got effort=%q prompt=%s, want effort=%q goal=%q", id, got.effort, got.prompt, exp.effort, exp.goal)
		}
	}

	var dispatchMsg *store.Message
	for i, m := range mustMessages(t, st, tp.ID) {
		if m.AgentID == "claude" && m.Action != nil {
			msgCopy := m
			dispatchMsg = &msgCopy
			_ = i
			break
		}
	}
	if dispatchMsg == nil || dispatchMsg.Action.Action != "parallel" || len(dispatchMsg.Action.Targets) != 4 || len(dispatchMsg.Action.Dispatches) != 4 {
		t.Fatalf("unexpected persisted dispatch action: %+v", dispatchMsg)
	}
	if g, ef := dispatchMsg.Action.DispatchFor("gemini"); g != "补齐前端页面" || ef != "low" {
		t.Fatalf("DispatchFor(gemini) = (%q, %q), want (补齐前端页面, low)", g, ef)
	}
}

func TestMultiHandoffSameTargetUpdatesAndRejectsConflictingThen(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	seen := map[string]struct{ prompt, effort string }{}
	claudeCount := 0
	var topicID string

	eng, st := setupMultiHandoffEngine(t, []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", ReasoningEffort: "medium", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", ReasoningEffort: "medium", Available: true},
		{ID: "gemini", Name: "Gemini", DisplayName: "Gemini", Adapter: "mock", ReasoningEffort: "medium", Available: true},
		{ID: "alpha", Name: "Alpha", DisplayName: "Alpha", Adapter: "mock", ReasoningEffort: "medium", Available: true},
	}, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "claude" {
			mu.Lock()
			claudeCount++
			n := claudeCount
			mu.Unlock()
			if n == 1 {
				if _, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID: topicID, FromAgentID: "claude", Targets: []string{"codex"}, Goal: "初版任务", Effort: "low", ThenNotify: "claude",
				}); err != nil {
					t.Errorf("call 1 failed: %v", err)
				}
				if res2, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID: topicID, FromAgentID: "claude", Targets: []string{"codex"}, Goal: "修订后终版任务", Effort: "high",
				}); err != nil || len(res2.UpdatedTargets) != 1 || res2.UpdatedTargets[0] != "codex" || len(res2.AddedTargets) != 0 || res2.Action.ThenNotify != "claude" || res2.Action.Action != "handoff" {
					t.Errorf("unexpected call 2 result: %+v err=%v", res2, err)
				}
				if _, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID: topicID, FromAgentID: "claude", Targets: []string{"gemini"}, Goal: "冲突汇总人", ThenNotify: "alpha",
				}); err == nil || !strings.Contains(err.Error(), "冲突") {
					t.Errorf("expected conflicting --then error, got %v", err)
				}
				if res4, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID: topicID, FromAgentID: "claude", Targets: []string{"gemini"}, Goal: "复核文档", ThenNotify: "claude",
				}); err != nil || len(res4.Action.Targets) != 2 || res4.Action.Action != "parallel" {
					t.Errorf("unexpected call 4 result: %+v err=%v", res4, err)
				}
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "处理完成。"})
			return
		}
		mu.Lock()
		seen[req.AgentID] = struct{ prompt, effort string }{prompt: req.Prompt, effort: req.ReasoningEffort}
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已完成。"})
	})

	tp := mustTopicTitle(t, st, "更新同目标与汇总人冲突")
	topicID = tp.ID
	mustPostWait(t, eng, tp.ID, "@Claude 开始")

	mu.Lock()
	defer mu.Unlock()
	if claudeCount != 2 {
		t.Fatalf("expected claude to return after parallel completion, count=%d", claudeCount)
	}
	if !strings.Contains(seen["codex"].prompt, "修订后终版任务") || seen["codex"].effort != "high" {
		t.Fatalf("expected codex to receive updated goal and high effort, got %+v", seen["codex"])
	}
	if !strings.Contains(seen["gemini"].prompt, "复核文档") {
		t.Fatalf("expected gemini to receive its goal, got %+v", seen["gemini"])
	}
}

func TestQueueHandoffRejectsUnknownOfflineAndSelfTargets(t *testing.T) {
	t.Parallel()
	var topicID string
	eng, st := setupMultiHandoffEngine(t, []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
		{ID: "offline", Name: "Offline", DisplayName: "Offline", Adapter: "mock", Available: false},
	}, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "claude" {
			for _, bad := range []struct {
				targets []string
				goal    string
				wantErr string
			}{
				{[]string{"codex", "typo_cat"}, "测试拼错", "typo_cat"},
				{[]string{"codex", "offline"}, "测试离线成员", "offline"},
				{[]string{"codex", "claude"}, "测试指自己", "claude"},
			} {
				if _, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID: topicID, FromAgentID: "claude", Targets: bad.targets, Goal: bad.goal,
				}); err == nil || !strings.Contains(err.Error(), bad.wantErr) {
					t.Errorf("expected error mentioning %s, got %v", bad.wantErr, err)
				}
			}
			if res, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
				TopicID: topicID, FromAgentID: "claude", Targets: []string{"codex", "codex"}, Goal: "重复目标去重",
			}); err != nil || len(res.Action.Targets) != 1 || res.Action.Targets[0] != "codex" || res.Action.Action != "handoff" {
				t.Errorf("unexpected deduped result: %+v err=%v", res, err)
			}
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})

	tp := mustTopicTitle(t, st, "严格目标校验")
	topicID = tp.ID
	mustPostWait(t, eng, tp.ID, "@Claude 校验目标")
}

func TestParallelHandoffDefaultsToSenderAndSupportsExplicitHuman(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	claudeTurns := map[string]int{}
	var tpDefaultID, tpAccumID, tpHumanID, tpSingleID string

	eng, st := setupMultiHandoffEngine(t, []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
		{ID: "gemini", Name: "Gemini", DisplayName: "Gemini", Adapter: "mock", Available: true},
	}, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		topicID := req.Env["CLOWDER_TOPIC_ID"]
		if req.AgentID == "claude" {
			mu.Lock()
			claudeTurns[topicID]++
			n := claudeTurns[topicID]
			mu.Unlock()
			if n == 1 {
				switch topicID {
				case tpDefaultID:
					if res, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
						TopicID: topicID, FromAgentID: "claude", Targets: []string{"codex", "gemini"}, Goal: "各自调研", Parallel: true,
					}); err != nil || res.Action.ThenNotify != "claude" {
						t.Errorf("tpDefault: res=%+v err=%v", res, err)
					}
				case tpAccumID:
					if res1, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
						TopicID: topicID, FromAgentID: "claude", Targets: []string{"codex"}, Goal: "调研A",
					}); err != nil || res1.Action.ThenNotify != "" {
						t.Errorf("tpAccum call1: res=%+v err=%v", res1, err)
					}
					if res2, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
						TopicID: topicID, FromAgentID: "claude", Targets: []string{"gemini"}, Goal: "调研B", ThenNotify: "human",
					}); err != nil || res2.Action.Action != "parallel" || res2.Action.ThenNotify != "human" {
						t.Errorf("tpAccum call2: res=%+v err=%v", res2, err)
					}
				case tpHumanID:
					if res, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
						TopicID: topicID, FromAgentID: "claude", Targets: []string{"codex", "gemini"}, Goal: "直接给人类看", Parallel: true, ThenNotify: "human",
					}); err != nil || res.Action.ThenNotify != "human" {
						t.Errorf("tpHuman: res=%+v err=%v", res, err)
					}
				case tpSingleID:
					if res, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
						TopicID: topicID, FromAgentID: "claude", Targets: []string{"codex"}, Goal: "单目标parallel", Parallel: true,
					}); err != nil || res.Action.ThenNotify != "claude" {
						t.Errorf("tpSingle: res=%+v err=%v", res, err)
					}
				}
			}
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: req.AgentID + " ok"})
	})

	tpDefault := mustTopicTitle(t, st, "显式并行无then默认交回发起者")
	tpAccum := mustTopicTitle(t, st, "累加并行后续显式human覆盖")
	tpHuman := mustTopicTitle(t, st, "显式并行then human")
	tpSingle := mustTopicTitle(t, st, "单目标parallel无then默认交回")
	tpDefaultID, tpAccumID, tpHumanID, tpSingleID = tpDefault.ID, tpAccum.ID, tpHuman.ID, tpSingle.ID

	for _, id := range []string{tpDefault.ID, tpAccum.ID, tpHuman.ID, tpSingle.ID} {
		mustPost(t, eng, id, "@Claude 开始")
	}
	eng.Wait()

	mu.Lock()
	defer mu.Unlock()
	for id, want := range map[string]int{tpDefault.ID: 2, tpAccum.ID: 1, tpHuman.ID: 1, tpSingle.ID: 2} {
		if claudeTurns[id] != want {
			t.Fatalf("topic %s claude turns = %d, want %d", id, claudeTurns[id], want)
		}
	}
	if summary := findSystemSummary(mustMessages(t, st, tpDefault.ID)); !strings.Contains(summary, "交由 @claude 汇总收口") {
		t.Fatalf("tpDefault system summary = %q, want 交由 @claude 汇总收口", summary)
	}
	if summary := findSystemSummary(mustMessages(t, st, tpHuman.ID)); !strings.Contains(summary, "各方已回复完毕，待人类查看") {
		t.Fatalf("tpHuman system summary = %q, want 各方已回复完毕，待人类查看", summary)
	}
	for _, tc := range []struct {
		then     string
		explicit bool
		want     string
	}{
		{"human", true, "human"},
		{"claude", false, "default_sender"},
		{"claude", true, "explicit"},
		{"", false, "none"},
	} {
		if got := handoffThenMode(tc.then, tc.explicit); got != tc.want {
			t.Fatalf("handoffThenMode(%q, %v) = %q, want %q", tc.then, tc.explicit, got, tc.want)
		}
	}
}
