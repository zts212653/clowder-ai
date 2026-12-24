package engine

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestMultiHandoffSameTurnAccumulatesParallelWithIndividualGoalsAndEfforts(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "multi-handoff.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", ReasoningEffort: "medium", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", ReasoningEffort: "medium", Available: true},
		{ID: "gemini", Name: "Gemini", DisplayName: "Gemini", Adapter: "mock", ReasoningEffort: "medium", Available: true},
		{ID: "alpha", Name: "Alpha", DisplayName: "Alpha", Adapter: "mock", ReasoningEffort: "medium", Available: true},
		{ID: "beta", Name: "Beta", DisplayName: "Beta", Adapter: "mock", ReasoningEffort: "medium", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "同回合多次交接累加", LeadAgentID: "claude"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	type seenTurn struct {
		effort string
		prompt string
	}
	var mu sync.Mutex
	workerTurns := map[string]seenTurn{}
	claudeTurns := 0
	var eng *Engine

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			if req.AgentID == "claude" {
				mu.Lock()
				claudeTurns++
				turnNum := claudeTurns
				mu.Unlock()

				if turnNum == 1 {
					res1, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
						TopicID:     tp.ID,
						FromAgentID: "claude",
						Targets:     []string{"codex"},
						Goal:        "实现后端接口",
						Effort:      "high",
						ThenNotify:  "claude",
					})
					if err != nil {
						t.Errorf("handoff 1 failed: %v", err)
					} else if res1.Action.Action != "handoff" || len(res1.AddedTargets) != 1 || res1.AddedTargets[0] != "codex" {
						t.Errorf("unexpected res1: %+v", res1)
					}

					res2, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
						TopicID:     tp.ID,
						FromAgentID: "claude",
						Targets:     []string{"gemini"},
						Goal:        "补齐前端页面",
						Effort:      "low",
					})
					if err != nil {
						t.Errorf("handoff 2 failed: %v", err)
					} else if res2.Action.Action != "parallel" || len(res2.Action.Targets) != 2 || len(res2.AddedTargets) != 1 || res2.AddedTargets[0] != "gemini" {
						t.Errorf("unexpected res2: %+v", res2)
					}

					res3, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
						TopicID:     tp.ID,
						FromAgentID: "claude",
						Targets:     []string{"alpha"},
						Goal:        "编写回归测试",
						Effort:      "medium",
						ThenNotify:  "claude",
					})
					if err != nil {
						t.Errorf("handoff 3 failed: %v", err)
					} else if len(res3.Action.Targets) != 3 {
						t.Errorf("unexpected res3: %+v", res3)
					}

					res4, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
						TopicID:     tp.ID,
						FromAgentID: "claude",
						Targets:     []string{"beta"},
						Goal:        "更新使用文档",
					})
					if err != nil {
						t.Errorf("handoff 4 failed: %v", err)
					} else if len(res4.Action.Targets) != 4 || res4.Action.ThenNotify != "claude" || len(res4.Action.Dispatches) != 4 {
						t.Errorf("unexpected res4: %+v", res4)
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
		},
	})

	eng = New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:1", "clowder", "")
	defer eng.Wait()

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@Claude 请拆活给四位成员"}); err != nil {
		t.Fatalf("PostUserMessage: %v", err)
	}
	eng.Wait()

	mu.Lock()
	defer mu.Unlock()
	if claudeTurns != 2 {
		t.Fatalf("expected claude to run twice (dispatch + parallel summary), got %d", claudeTurns)
	}
	want := map[string]struct {
		goal   string
		effort string
	}{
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
		if !strings.Contains(got.prompt, exp.goal) {
			t.Errorf("worker %s prompt missing its own goal %q: %s", id, exp.goal, got.prompt)
		}
		if got.effort != exp.effort {
			t.Errorf("worker %s effort = %q, want %q", id, got.effort, exp.effort)
		}
	}

	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	var dispatchMsg *store.Message
	for i := range msgs {
		if msgs[i].AgentID == "claude" && msgs[i].Action != nil {
			dispatchMsg = &msgs[i]
			break
		}
	}
	if dispatchMsg == nil || dispatchMsg.Action == nil {
		t.Fatalf("expected persisted action on claude dispatch message")
	}
	if dispatchMsg.Action.Action != "parallel" || len(dispatchMsg.Action.Targets) != 4 || len(dispatchMsg.Action.Dispatches) != 4 {
		t.Fatalf("unexpected persisted action: %+v", dispatchMsg.Action)
	}
	if g, ef := dispatchMsg.Action.DispatchFor("gemini"); g != "补齐前端页面" || ef != "low" {
		t.Fatalf("DispatchFor(gemini) = (%q, %q), want (补齐前端页面, low)", g, ef)
	}
}

func TestMultiHandoffSameTargetUpdatesAndRejectsConflictingThen(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "multi-handoff-update.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", ReasoningEffort: "medium", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", ReasoningEffort: "medium", Available: true},
		{ID: "gemini", Name: "Gemini", DisplayName: "Gemini", Adapter: "mock", ReasoningEffort: "medium", Available: true},
		{ID: "alpha", Name: "Alpha", DisplayName: "Alpha", Adapter: "mock", ReasoningEffort: "medium", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "更新同目标与汇总人冲突"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	seen := map[string]struct {
		prompt string
		effort string
	}{}
	claudeCount := 0
	var eng *Engine

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			if req.AgentID == "claude" {
				mu.Lock()
				claudeCount++
				n := claudeCount
				mu.Unlock()
				if n == 1 {
					// 1st call: codex draft
					if _, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
						TopicID:     tp.ID,
						FromAgentID: "claude",
						Targets:     []string{"codex"},
						Goal:        "初版任务",
						Effort:      "low",
						ThenNotify:  "claude",
					}); err != nil {
						t.Errorf("call 1 failed: %v", err)
					}
					// 2nd call: update same target codex without repeating --then -> keeps then=claude.
					res2, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
						TopicID:     tp.ID,
						FromAgentID: "claude",
						Targets:     []string{"codex"},
						Goal:        "修订后终版任务",
						Effort:      "high",
					})
					if err != nil {
						t.Errorf("call 2 update failed: %v", err)
					} else if len(res2.UpdatedTargets) != 1 || res2.UpdatedTargets[0] != "codex" || len(res2.AddedTargets) != 0 || res2.Action.ThenNotify != "claude" || res2.Action.Action != "handoff" {
						t.Errorf("unexpected call 2 result: %+v", res2)
					}
					// 3rd call: add gemini with conflicting --then alpha -> must error and leave pending unchanged.
					if _, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
						TopicID:     tp.ID,
						FromAgentID: "claude",
						Targets:     []string{"gemini"},
						Goal:        "冲突汇总人",
						ThenNotify:  "alpha",
					}); err == nil || !strings.Contains(err.Error(), "冲突") {
						t.Errorf("expected conflicting --then error, got %v", err)
					}
					// 4th call: add gemini with matching --then claude -> succeeds.
					res4, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
						TopicID:     tp.ID,
						FromAgentID: "claude",
						Targets:     []string{"gemini"},
						Goal:        "复核文档",
						ThenNotify:  "claude",
					})
					if err != nil {
						t.Errorf("call 4 failed: %v", err)
					} else if len(res4.Action.Targets) != 2 || res4.Action.Action != "parallel" {
						t.Errorf("unexpected call 4 result: %+v", res4)
					}
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "处理完成。"})
				return
			}
			mu.Lock()
			seen[req.AgentID] = struct {
				prompt string
				effort string
			}{prompt: req.Prompt, effort: req.ReasoningEffort}
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已完成。"})
		},
	})

	eng = New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:1", "clowder", "")
	defer eng.Wait()

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@Claude 开始"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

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
	st, err := store.Open(filepath.Join(t.TempDir(), "handoff-strict-targets.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
		{ID: "offline", Name: "Offline", DisplayName: "Offline", Adapter: "mock", Available: false},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "严格目标校验"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	var eng *Engine
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			if req.AgentID == "claude" {
				// 1. Unknown/typo mixed with valid target -> must fail explicitly.
				if _, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID:     tp.ID,
					FromAgentID: "claude",
					Targets:     []string{"codex", "typo_cat"},
					Goal:        "测试拼错",
				}); err == nil || !strings.Contains(err.Error(), "typo_cat") {
					t.Errorf("expected error mentioning typo_cat, got %v", err)
				}
				// 2. Offline/disabled mixed with valid target -> must fail explicitly.
				if _, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID:     tp.ID,
					FromAgentID: "claude",
					Targets:     []string{"codex", "offline"},
					Goal:        "测试离线成员",
				}); err == nil || !strings.Contains(err.Error(), "offline") {
					t.Errorf("expected error mentioning offline, got %v", err)
				}
				// 3. Self mixed with valid target -> must fail explicitly.
				if _, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID:     tp.ID,
					FromAgentID: "claude",
					Targets:     []string{"codex", "claude"},
					Goal:        "测试指自己",
				}); err == nil || !strings.Contains(err.Error(), "claude") {
					t.Errorf("expected error mentioning self claude, got %v", err)
				}
				// 4. Duplicate valid target -> deduplicates cleanly.
				res, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID:     tp.ID,
					FromAgentID: "claude",
					Targets:     []string{"codex", "codex"},
					Goal:        "重复目标去重",
				})
				if err != nil {
					t.Errorf("expected duplicate valid target to succeed, got %v", err)
				} else if len(res.Action.Targets) != 1 || res.Action.Targets[0] != "codex" || res.Action.Action != "handoff" {
					t.Errorf("unexpected deduped result: %+v", res)
				}
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		},
	})

	eng = New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:1", "clowder", "")
	defer eng.Wait()

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@Claude 校验目标"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()
}

func TestParallelHandoffDefaultsToSenderAndSupportsExplicitHuman(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "parallel-default-then.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
		{ID: "gemini", Name: "Gemini", DisplayName: "Gemini", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}

	tpDefault, err := st.CreateTopic(ctx, store.Topic{Title: "显式并行无then默认交回发起者"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	tpAccumOverride, err := st.CreateTopic(ctx, store.Topic{Title: "累加并行后续显式human覆盖"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	tpHuman, err := st.CreateTopic(ctx, store.Topic{Title: "显式并行then human"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	tpSingleParallel, err := st.CreateTopic(ctx, store.Topic{Title: "单目标parallel无then默认交回"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	claudeTurns := map[string]int{}
	var eng *Engine

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			topicID := req.Env["CLOWDER_TOPIC_ID"]
			if req.AgentID == "claude" {
				mu.Lock()
				claudeTurns[topicID]++
				n := claudeTurns[topicID]
				mu.Unlock()
				if n == 1 {
					switch topicID {
					case tpDefault.ID:
						res, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
							TopicID:     topicID,
							FromAgentID: "claude",
							Targets:     []string{"codex", "gemini"},
							Goal:        "各自调研",
							Parallel:    true,
						})
						if err != nil {
							t.Errorf("tpDefault QueueHandoff: %v", err)
						} else if res.Action.ThenNotify != "claude" {
							t.Errorf("tpDefault ThenNotify = %q, want claude", res.Action.ThenNotify)
						}
					case tpAccumOverride.ID:
						res1, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
							TopicID:     topicID,
							FromAgentID: "claude",
							Targets:     []string{"codex"},
							Goal:        "调研A",
						})
						if err != nil {
							t.Errorf("tpAccumOverride call1: %v", err)
						} else if res1.Action.ThenNotify != "" {
							t.Errorf("single handoff without --then should leave ThenNotify empty, got %q", res1.Action.ThenNotify)
						}
						res2, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
							TopicID:     topicID,
							FromAgentID: "claude",
							Targets:     []string{"gemini"},
							Goal:        "调研B",
							ThenNotify:  "human",
						})
						if err != nil {
							t.Errorf("tpAccumOverride call2: %v", err)
						} else if res2.Action.Action != "parallel" || res2.Action.ThenNotify != "human" {
							t.Errorf("explicit --then human should override implicit default, got %+v", res2.Action)
						}
					case tpHuman.ID:
						res, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
							TopicID:     topicID,
							FromAgentID: "claude",
							Targets:     []string{"codex", "gemini"},
							Goal:        "直接给人类看",
							Parallel:    true,
							ThenNotify:  "human",
						})
						if err != nil {
							t.Errorf("tpHuman QueueHandoff: %v", err)
						} else if res.Action.ThenNotify != "human" {
							t.Errorf("tpHuman ThenNotify = %q, want human", res.Action.ThenNotify)
						}
					case tpSingleParallel.ID:
						res, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
							TopicID:     topicID,
							FromAgentID: "claude",
							Targets:     []string{"codex"},
							Goal:        "单目标parallel",
							Parallel:    true,
						})
						if err != nil {
							t.Errorf("tpSingleParallel QueueHandoff: %v", err)
						} else if res.Action.ThenNotify != "claude" {
							t.Errorf("tpSingleParallel ThenNotify = %q, want claude", res.Action.ThenNotify)
						}
					}
				}
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: req.AgentID + " ok"})
		},
	})

	eng = New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:1", "clowder", "")
	defer eng.Wait()

	for _, id := range []string{tpDefault.ID, tpAccumOverride.ID, tpHuman.ID, tpSingleParallel.ID} {
		if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: id, Content: "@Claude 开始"}); err != nil {
			t.Fatalf("PostUserMessage(%s): %v", id, err)
		}
	}
	eng.Wait()

	mu.Lock()
	defer mu.Unlock()
	if claudeTurns[tpDefault.ID] != 2 {
		t.Fatalf("tpDefault expected claude to run twice (dispatch + default return), got %d", claudeTurns[tpDefault.ID])
	}
	if claudeTurns[tpAccumOverride.ID] != 1 {
		t.Fatalf("tpAccumOverride expected explicit --then human not to wake claude, got %d", claudeTurns[tpAccumOverride.ID])
	}
	if claudeTurns[tpHuman.ID] != 1 {
		t.Fatalf("tpHuman expected explicit --then human not to wake claude, got %d", claudeTurns[tpHuman.ID])
	}
	if claudeTurns[tpSingleParallel.ID] != 2 {
		t.Fatalf("tpSingleParallel expected claude to run twice, got %d", claudeTurns[tpSingleParallel.ID])
	}

	defaultMsgs, _ := st.ListMessages(ctx, tpDefault.ID, 0)
	if summary := findSystemSummary(defaultMsgs); !strings.Contains(summary, "交由 @claude 汇总收口") {
		t.Fatalf("tpDefault system summary = %q, want 交由 @claude 汇总收口", summary)
	}
	humanMsgs, _ := st.ListMessages(ctx, tpHuman.ID, 0)
	if summary := findSystemSummary(humanMsgs); !strings.Contains(summary, "各方已回复完毕，待人类查看") {
		t.Fatalf("tpHuman system summary = %q, want 各方已回复完毕，待人类查看", summary)
	}
	if got := handoffThenMode("human", true); got != "human" {
		t.Fatalf("handoffThenMode(human, true) = %q, want human", got)
	}
	if got := handoffThenMode("claude", false); got != "default_sender" {
		t.Fatalf("handoffThenMode(claude, false) = %q, want default_sender", got)
	}
	if got := handoffThenMode("claude", true); got != "explicit" {
		t.Fatalf("handoffThenMode(claude, true) = %q, want explicit", got)
	}
	if got := handoffThenMode("", false); got != "none" {
		t.Fatalf("handoffThenMode('', false) = %q, want none", got)
	}
}
