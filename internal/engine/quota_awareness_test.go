package engine

import (
	"context"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestTurnPromptInjectsExhaustedPeersBeforeDelegation(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var capturedSys, capturedPrompt string
	var handoffErr, dmErr, spawnErr error
	var topicID string

	eng, st := setupEngineWithSelf(t, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		capturedSys = req.SystemPrompt
		capturedPrompt = req.Prompt
		mu.Unlock()

		_, hErr := eng.QueueHandoff(runCtx, QueueHandoffInput{
			TopicID: topicID, FromAgentID: "banban", Targets: []string{"feng"}, Goal: "帮忙改下代码",
		})
		_, dErr := eng.SendPeerDM(runCtx, PeerDMInput{
			TopicID: topicID, FromAgentID: "banban", ToAgentID: "feng", Content: "在吗",
		})
		_, sErr := eng.SpawnSubtopic(runCtx, SpawnSubtopicRequest{
			SourceTopicID: topicID, Title: "测试子话题", Prompt: "请处理",
			Targets: []string{"feng"}, FromAgent: true, FromAgentID: "banban",
		})
		mu.Lock()
		handoffErr, dmErr, spawnErr = hErr, dErr, sErr
		mu.Unlock()

		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "我看到丰额度耗尽了，我自己来处理。"})
		emit(runtime.Event{Kind: runtime.EventDone})
	},
		store.Agent{ID: "banban", Name: "斑斑", DisplayName: "斑斑", Adapter: "mock", Available: true},
		store.Agent{ID: "feng", Name: "斑斑·丰", DisplayName: "斑斑·丰", Adapter: "mock", Available: true},
	)
	eng.SetAgentReadinessResolver(func(_ context.Context, agents []store.Agent) []store.Agent {
		for i := range agents {
			if agents[i].ID == "feng" {
				agents[i].QuotaExhausted = true
				agents[i].QuotaExhaustedReason = "额度已耗尽（预计 14:30 恢复）"
			}
		}
		return agents
	})

	tp := mustTopic(t, st, store.Topic{Title: "额度感知", LeadAgentID: "banban"})
	topicID = tp.ID
	mustPostWait(t, eng, tp.ID, "@斑斑 帮忙推进一下")

	mu.Lock()
	defer mu.Unlock()
	if !strings.Contains(capturedPrompt, "[同伴额度提醒]") || !strings.Contains(capturedPrompt, "斑斑·丰") || !strings.Contains(capturedPrompt, "14:30") {
		t.Fatalf("expected live exhausted-peer notice in turn prompt, got:\n%s", capturedPrompt)
	}
	if strings.Contains(capturedSys, "14:30") {
		t.Fatalf("dynamic quota reset time should live in turn prompt rather than mutating L0 system prompt cache")
	}
	for name, err := range map[string]error{"QueueHandoff": handoffErr, "SendPeerDM": dmErr, "SpawnSubtopic": spawnErr} {
		if err == nil || !strings.Contains(err.Error(), "额度已耗尽") {
			t.Fatalf("expected %s to reject exhausted target, got %v", name, err)
		}
	}
	if topics, err := st.ListTopics(context.Background()); err != nil || len(topics) != 1 {
		t.Fatalf("expected no leaked subtopic after rejected spawn, got %d topics err=%v", len(topics), err)
	}
}

func TestFallbackRoutingSkipsQuotaExhaustedButAllowsExplicitMention(t *testing.T) {
	t.Parallel()
	agents := []store.Agent{
		{ID: "feng", Name: "feng", DisplayName: "斑斑·丰", Available: true, QuotaExhausted: true, QuotaExhaustedReason: "额度已耗尽"},
		{ID: "banban", Name: "banban", DisplayName: "斑斑", Available: true},
	}
	tp := store.Topic{LeadAgentID: "feng"}

	if fb := resolveExplicitOrFallbackFromMessages("继续推进吧", tp, agents, nil, true); len(fb.TargetAgentIDs) != 1 || fb.TargetAgentIDs[0] != "banban" {
		t.Fatalf("expected fallback to skip exhausted lead feng and pick banban, got %+v", fb)
	}
	if ex := resolveExplicitOrFallbackFromMessages("@斑斑·丰 试一下恢复了没", tp, agents, nil, true); !ex.Explicit || len(ex.TargetAgentIDs) != 1 || ex.TargetAgentIDs[0] != "feng" {
		t.Fatalf("expected explicit human mention of exhausted agent to remain allowed, got %+v", ex)
	}
	allOut := []store.Agent{
		{ID: "feng", Name: "feng", DisplayName: "斑斑·丰", Available: true, QuotaExhausted: true},
		{ID: "banban", Name: "banban", DisplayName: "斑斑", Available: true, QuotaExhausted: true},
	}
	if fbAll := resolveExplicitOrFallbackFromMessages("继续", tp, allOut, nil, true); len(fbAll.TargetAgentIDs) != 1 || fbAll.TargetAgentIDs[0] != "feng" {
		t.Fatalf("expected all-exhausted fallback to still resolve lead, got %+v", fbAll)
	}
}

func TestQuotaExhaustedObserverAndHandoffThenSkip(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var observedAgentID string
	var fengExhausted bool
	var fengWoken int
	var topicID string

	eng, st := setupEngineWithSelf(t, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "feng" {
			mu.Lock()
			fengWoken++
			cnt := fengWoken
			mu.Unlock()
			if cnt == 1 {
				_, _ = eng.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID: topicID, FromAgentID: "feng", Targets: []string{"banban"}, ThenNotify: "feng", Goal: "完成任务后回交",
				})
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "交给斑斑处理。"})
				emit(runtime.Event{Kind: runtime.EventDone})
				return
			}
			emit(runtime.Event{Kind: runtime.EventError, Err: "quota exceeded for current plan"})
			return
		}
		mu.Lock()
		fengExhausted = true
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "斑斑已完成。"})
		emit(runtime.Event{Kind: runtime.EventDone})
	},
		store.Agent{ID: "feng", Name: "feng", DisplayName: "斑斑·丰", Adapter: "mock", Available: true},
		store.Agent{ID: "banban", Name: "banban", DisplayName: "斑斑", Adapter: "mock", Available: true},
	)
	eng.SetAgentReadinessResolver(func(_ context.Context, agents []store.Agent) []store.Agent {
		mu.Lock()
		ex := fengExhausted
		mu.Unlock()
		for i := range agents {
			if agents[i].ID == "feng" && ex {
				agents[i].QuotaExhausted = true
				agents[i].QuotaExhaustedReason = "额度已耗尽"
			}
		}
		return agents
	})
	eng.SetQuotaExhaustedObserver(func(ag store.Agent, _ string) {
		mu.Lock()
		observedAgentID = ag.ID
		mu.Unlock()
	})

	tp := mustTopic(t, st, store.Topic{Title: "回传跳过与上报", LeadAgentID: "feng"})
	topicID = tp.ID

	mustPostWait(t, eng, tp.ID, "@feng 开始")
	mu.Lock()
	wokenAfterHandoff := fengWoken
	mu.Unlock()
	if wokenAfterHandoff != 1 {
		t.Fatalf("expected --then return to skip exhausted feng, but feng was woken %d times", wokenAfterHandoff)
	}
	foundSkipNotice := false
	for _, m := range mustMessages(t, st, tp.ID) {
		if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "已跳过自动回传") {
			foundSkipNotice = true
			break
		}
	}
	if !foundSkipNotice {
		t.Fatalf("expected system notice explaining skipped --then return for exhausted feng")
	}

	mustPostWait(t, eng, tp.ID, "@feng 再试一次")
	waitUntil(t, 2*time.Second, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return observedAgentID == "feng"
	}, "QuotaExhaustedObserver called for feng")
}

func TestAutoScheduleAndEventWakesSkipQuotaExhaustedTargets(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	runs := map[string]int{}
	eng, st := setupEngineWithSelf(t, func(_ *Engine, _ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		runs[req.AgentID]++
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		emit(runtime.Event{Kind: runtime.EventDone})
	},
		store.Agent{ID: "feng", Name: "feng", DisplayName: "斑斑·丰", Adapter: "mock", Available: true},
		store.Agent{ID: "banban", Name: "banban", DisplayName: "斑斑", Adapter: "mock", Available: true},
	)
	eng.SetAgentReadinessResolver(func(_ context.Context, agents []store.Agent) []store.Agent {
		for i := range agents {
			if agents[i].ID == "feng" {
				agents[i].QuotaExhausted, agents[i].QuotaExhaustedReason = true, "额度已耗尽（预计 14:30 恢复）"
			}
		}
		return agents
	})
	ctx := context.Background()
	snapshot := func() (int, int) {
		eng.Wait()
		mu.Lock()
		defer mu.Unlock()
		return runs["feng"], runs["banban"]
	}
	tp := mustTopic(t, st, store.Topic{Title: "定时额度感知"})
	sched := func(manual bool, mode store.ScheduleTopicMode, ids ...string) (store.Topic, store.Message, error) {
		return eng.TriggerSchedule(ctx, store.Schedule{ID: "s1", Name: "巡检", Prompt: "定时巡检", AgentIDs: ids, TopicMode: mode, TopicID: tp.ID}, manual, time.Now(), "")
	}

	// Partial exhaustion: wake only the healthy member and explain the skip on the trigger message.
	if _, msg, err := sched(false, store.ScheduleTopicReuse, "feng", "banban"); err != nil || !strings.Contains(msg.RoutingNote, "斑斑·丰 当前额度已耗尽（预计 14:30 恢复），已跳过自动唤醒") {
		t.Fatalf("partial exhaustion: err=%v note=%q", err, msg.RoutingNote)
	}
	if f, b := snapshot(); f != 0 || b != 1 {
		t.Fatalf("partial exhaustion must wake only banban, got feng=%d banban=%d", f, b)
	}

	// All exhausted on an automatic run: fail before creating a topic, message or process.
	before, _ := st.ListTopics(ctx)
	gotTP, _, err := sched(false, store.ScheduleTopicNew, "feng")
	after, _ := st.ListTopics(ctx)
	if err == nil || !strings.Contains(err.Error(), "额度均已耗尽") || !strings.Contains(err.Error(), "14:30") || gotTP.ID != "" || len(after) != len(before) {
		t.Fatalf("all-exhausted auto run: err=%v topic=%q topics %d->%d", err, gotTP.ID, len(before), len(after))
	}

	// Manual "run now" keeps explicit-@ semantics so humans can probe early recovery.
	if _, _, err := sched(true, store.ScheduleTopicReuse, "feng"); err != nil {
		t.Fatalf("manual run must reach exhausted member: %v", err)
	}
	if f, _ := snapshot(); f != 1 {
		t.Fatalf("manual run must wake feng once, got %d", f)
	}

	// External events are automatic wakes too: partial skip with note, all-exhausted records only.
	res, err := eng.IngestEvent(ctx, EventInput{SourceID: "ci", SourceName: "CI", Title: "构建失败", DefaultTargets: []string{"feng", "banban"}, Mode: store.EventModeWake})
	if err != nil || len(res.Targets) != 1 || res.Targets[0] != "banban" {
		t.Fatalf("event partial exhaustion: err=%v res=%+v", err, res)
	}
	res, err = eng.IngestEvent(ctx, EventInput{SourceID: "ci", SourceName: "CI", Title: "又失败", DefaultTargets: []string{"feng"}, Mode: store.EventModeWake})
	if err != nil || res.Action != "recorded" || !strings.Contains(res.Reason, "已跳过自动唤醒") {
		t.Fatalf("event all exhausted must record only: err=%v res=%+v", err, res)
	}
	if f, b := snapshot(); f != 1 || b != 2 {
		t.Fatalf("events must never wake exhausted feng, got feng=%d banban=%d", f, b)
	}
}

func TestMidTurnQuotaSwitch(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name            string
		event           runtime.EventKind
		multi, noBackup bool
	}{
		{"tool", runtime.EventToolUse, false, false},
		{"reply", runtime.EventTextDelta, false, false},
		{"thinking", runtime.EventThinkingDelta, false, false},
		{"multi", runtime.EventToolUse, true, false},
		{"no backup", runtime.EventToolUse, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			agent := store.Agent{ID: "claude", Name: "Claude", Adapter: "mock", Available: true}
			if tc.multi {
				agent.Routes = []store.AgentRoute{{Adapter: "mock", Model: "a"}, {Adapter: "mock", Model: "b"}}
			}
			var runs, reports, hooks atomic.Int32
			eng, st := setupEngineWithSelf(t, func(_ *Engine, _ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
				if runs.Add(1) > 1 {
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
					return
				}
				emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "old-session"})
				emit(runtime.Event{Kind: tc.event, Text: "progress", ToolName: "shell", ToolUseID: "t1"})
				emit(runtime.Event{Kind: runtime.EventError, Err: "429 每日Token上限(TPD)"})
			}, agent)
			eng.SetBeforeRunHook(func(context.Context, TurnBindingRequest) (TurnAccountBinding, error) {
				return TurnAccountBinding{AccountID: "old"}, nil
			})
			eng.SetQuotaExhaustedObserver(func(store.Agent, string) { reports.Add(1) })
			replay := tc.event == runtime.EventThinkingDelta
			eng.SetOnQuotaExhaustedHook(func(_ context.Context, r TurnBindingRequest) (TurnAccountBinding, bool) {
				hooks.Add(1)
				if r.FailedAccountID != "old" || r.MidTurn == replay {
					t.Errorf("wrong account or replay mode: %+v", r)
				}
				return TurnAccountBinding{AccountID: "new", AccountLabel: "BackupAcct", SwitchedWithoutReplay: r.MidTurn}, !tc.noBackup
			})
			tp := mustTopicTitle(t, st, tc.name)
			mustPostWait(t, eng, tp.ID, "@claude 开始")
			msgs := mustMessages(t, st, tp.ID)
			last := msgs[len(msgs)-1]
			if (hooks.Load() == 0) != tc.multi || (reports.Load() == 1) != (tc.multi || tc.noBackup) {
				t.Fatalf("hooks=%d reports=%d", hooks.Load(), reports.Load())
			}
			if replay {
				if runs.Load() != 2 || last.Status != store.StatusComplete {
					t.Fatalf("thinking retry: runs=%d status=%s", runs.Load(), last.Status)
				}
			} else if runs.Load() != 1 || last.Status != store.StatusError {
				t.Fatalf("unsafe replay: runs=%d status=%s", runs.Load(), last.Status)
			} else if !tc.multi && !tc.noBackup {
				sess, _ := st.GetAgentSession(context.Background(), tp.ID, agent.ID)
				if sess.CLISessionID != "" || !strings.Contains(last.ErrorText, "BackupAcct") || !strings.Contains(mustGetTopic(t, st, tp.ID).StatusNote, "BackupAcct") {
					t.Fatalf("session=%q error=%q", sess.CLISessionID, last.ErrorText)
				}
			}
		})
	}
}
