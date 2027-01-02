package engine

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestTopicWakeSetFireReplaceAndCancel(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st := openTestStore(t, "")
	seedAgents(t, st, store.Agent{
		ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Aliases: []string{"claude"}, Available: true,
	})
	var prompts []string
	mock := runtime.NewMockRunner()
	mock.Handler = func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		prompts = append(prompts, req.Prompt)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已巡检完毕"})
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := New(st, reg)
	eng.SetTopicWakeConfigForTest(1*time.Millisecond, nil)
	t.Cleanup(func() { eng.CancelAll(); eng.Wait() })

	tp := mustTopic(t, st, store.Topic{Title: "巡检总指挥", LeadAgentID: "claude"})

	// Validation errors fail closed.
	for _, bad := range []SetTopicWakeInput{
		{TopicID: tp.ID, DelaySeconds: 1},                                 // empty prompt
		{TopicID: tp.ID, Prompt: "hi"},                                    // neither delay nor wakeAt
		{TopicID: tp.ID, Prompt: "hi", DelaySeconds: 10, WakeAt: "x"},     // both
		{TopicID: tp.ID, Prompt: "hi", DelaySeconds: 25 * 3600},           // > 24h
		{TopicID: tp.ID, Prompt: "hi", DelaySeconds: 10, AgentID: "nope"}, // unknown agent
	} {
		if _, err := eng.SetTopicWake(ctx, bad); !errors.Is(err, ErrInvalidTopicWake) {
			t.Fatalf("expected ErrInvalidTopicWake for %+v, got %v", bad, err)
		}
	}

	// Arm then replace before first fires -> only replacement prompt fires.
	first, err := eng.SetTopicWake(ctx, SetTopicWakeInput{
		TopicID: tp.ID, AgentID: "claude", Prompt: "旧巡检", DelaySeconds: 10,
	})
	if err != nil {
		t.Fatalf("SetTopicWake first: %v", err)
	}
	if note := mustGetTopic(t, st, tp.ID).StatusNote; !strings.HasPrefix(note, topicWakeNotePrefixZh) {
		t.Fatalf("expected idle wake status note, got %q", note)
	}

	second, err := eng.SetTopicWake(ctx, SetTopicWakeInput{
		TopicID: tp.ID, AgentID: "claude", Prompt: "新巡检指令",
		WakeAt: time.Now().UTC().Add(80 * time.Millisecond).Format(time.RFC3339Nano),
	})
	if err != nil {
		t.Fatalf("SetTopicWake second: %v", err)
	}
	if second.ID == first.ID {
		t.Fatalf("expected replacement wake to receive a new ID")
	}
	// Trigger fire immediately via short wakeAt: RFC3339 truncates to seconds, so allow up to 2s.
	waitUntil(t, 3*time.Second, func() bool {
		msgs := mustMessages(t, st, tp.ID)
		for _, m := range msgs {
			if m.SenderType == store.SenderAgent && m.Status == store.StatusComplete && strings.Contains(m.Content, "已巡检完毕") {
				return true
			}
		}
		return false
	}, "replacement wake fired and agent replied")
	eng.Wait()

	if w, err := eng.GetTopicWake(ctx, tp.ID); err != nil || w != nil {
		t.Fatalf("wake must be cleared after firing, got %+v err=%v", w, err)
	}
	if len(prompts) != 1 || !strings.Contains(prompts[0], "新巡检指令") || strings.Contains(prompts[0], "旧巡检") {
		t.Fatalf("unexpected prompts after replacement: %+v", prompts)
	}

	// Set and cancel via StopRunning -> clears wake and idle status note.
	if _, err := eng.SetTopicWake(ctx, SetTopicWakeInput{
		TopicID: tp.ID, AgentID: "claude", Prompt: "将被取消", DelaySeconds: 600,
	}); err != nil {
		t.Fatalf("SetTopicWake for cancel: %v", err)
	}
	if err := eng.StopRunning(tp.ID, ""); err != nil {
		t.Fatalf("StopRunning: %v", err)
	}
	if w, err := eng.GetTopicWake(ctx, tp.ID); err != nil || w != nil {
		t.Fatalf("StopRunning must clear pending wake, got %+v err=%v", w, err)
	}
	if note := mustGetTopic(t, st, tp.ID).StatusNote; note != "" {
		t.Fatalf("expected wake status note cleared after cancel, got %q", note)
	}
}

func TestTopicWakeHandoverResumeAndMissedGrace(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	stOld, stNew := openTestStore(t, dbPath), openTestStore(t, dbPath)
	seedAgents(t, stOld, store.Agent{
		ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Aliases: []string{"claude"}, Available: true,
	})

	fired := make(chan string, 2)
	makeEng := func(st *store.Store) *Engine {
		m := runtime.NewMockRunner()
		m.Handler = func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			fired <- req.Prompt
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		}
		reg := runtime.NewDefaultRegistry()
		reg.Register("mock", m)
		e := New(st, reg)
		e.SetTopicWakeConfigForTest(1*time.Millisecond, nil)
		return e
	}
	engOld, engNew := makeEng(stOld), makeEng(stNew)
	t.Cleanup(func() {
		engOld.CancelAll()
		engNew.CancelAll()
		engOld.Wait()
		engNew.Wait()
	})

	tpLive := mustTopic(t, stOld, store.Topic{Title: "交接续接话题", LeadAgentID: "claude"})
	tpMissed := mustTopic(t, stOld, store.Topic{Title: "休眠错过话题", LeadAgentID: "claude"})

	// Arm a wake that will be due shortly, then enter drain mode on engOld before it fires.
	if _, err := engOld.SetTopicWake(ctx, SetTopicWakeInput{
		TopicID: tpLive.ID, AgentID: "claude", Prompt: "热重启后按时唤醒", DelaySeconds: 1,
	}); err != nil {
		t.Fatalf("SetTopicWake tpLive: %v", err)
	}
	// Arm a second wake using a backdated clock so it appears missed by >2m on engNew.
	pastNow := time.Now().UTC().Add(-10 * time.Minute)
	engOld.SetTopicWakeConfigForTest(1*time.Millisecond, func() time.Time { return pastNow })
	if _, err := engOld.SetTopicWake(ctx, SetTopicWakeInput{
		TopicID: tpMissed.ID, AgentID: "claude", Prompt: "已过期的唤醒", DelaySeconds: 10,
	}); err != nil {
		t.Fatalf("SetTopicWake tpMissed: %v", err)
	}
	engOld.EnterDrainMode(nil)

	// Successor resumes wakes: tpLive arms and fires, tpMissed (>2m late) is pruned without firing.
	if resumed := engNew.ResumeTopicWakes(ctx); resumed != 1 {
		t.Fatalf("expected 1 resumed wake, got %d", resumed)
	}
	got := waitSignal(t, fired, "resumed wake did not fire on successor")
	if !strings.Contains(got, "热重启后按时唤醒") {
		t.Fatalf("unexpected woken prompt: %q", got)
	}
	if w, err := engNew.GetTopicWake(ctx, tpMissed.ID); err != nil || w != nil {
		t.Fatalf("missed wake must be pruned, got %+v err=%v", w, err)
	}
	if note := mustGetTopic(t, stNew, tpMissed.ID).StatusNote; note != "" {
		t.Fatalf("missed wake idle note must be cleared, got %q", note)
	}
}

func TestTopicWakeLiveSteersActivePublicTurn(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	runner := newControlledSteerRunner(nil)
	t.Cleanup(runner.Release)
	eng, st := setupControlledReturnEngine(t, runner, "ok")
	eng.SetTopicWakeConfigForTest(1*time.Millisecond, nil)

	tp := mustTopic(t, st, store.Topic{Title: "活跃中唤醒", LeadAgentID: "claude"})
	mustPost(t, eng, tp.ID, "@claude 正在干活")
	waitSignal(t, runner.started, "active turn did not start")

	if _, err := eng.SetTopicWake(ctx, SetTopicWakeInput{
		TopicID: tp.ID, AgentID: "claude", Prompt: "到点顺手核查一下", DelaySeconds: 1,
	}); err != nil {
		t.Fatalf("SetTopicWake: %v", err)
	}
	waitUntil(t, 3*time.Second, func() bool { return runner.SteerCalls() == 1 }, "wake live-steered active turn")
	if texts := runner.SteerTexts(); len(texts) != 1 || !strings.Contains(texts[0], "到点顺手核查一下") {
		t.Fatalf("unexpected steer texts: %+v", texts)
	}
	if qs, err := st.GetTopicQueueState(ctx, tp.ID); err != nil || len(qs.Items) != 0 {
		t.Fatalf("live-steered wake must not enqueue, got %+v err=%v", qs, err)
	}
	runner.Release()
	eng.Wait()
	if runner.RunCalls() != 1 {
		t.Fatalf("live-steered wake must not start a duplicate turn, runs=%d", runner.RunCalls())
	}
}

func TestTopicWakeExplicitAgentUnavailableDoesNotReassign(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st := openTestStore(t, "")
	seedAgents(t, st,
		store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		store.Agent{ID: "codex", Name: "codex", DisplayName: "Codex", Adapter: "mock", Available: true},
	)
	var ranAgents []string
	mock := runtime.NewMockRunner()
	mock.Handler = func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		ranAgents = append(ranAgents, req.AgentID)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "should not run"})
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := New(st, reg)
	eng.SetTopicWakeConfigForTest(1*time.Millisecond, nil)
	t.Cleanup(func() { eng.CancelAll(); eng.Wait() })

	tp := mustTopic(t, st, store.Topic{Title: "指定成员删除", LeadAgentID: "claude"})
	if _, err := eng.SetTopicWake(ctx, SetTopicWakeInput{
		TopicID: tp.ID, AgentID: "claude", Prompt: "仅限 claude 执行",
		WakeAt: time.Now().UTC().Add(120 * time.Millisecond).Format(time.RFC3339Nano),
	}); err != nil {
		t.Fatalf("SetTopicWake: %v", err)
	}
	if err := st.DeleteAgent(ctx, "claude"); err != nil {
		t.Fatalf("DeleteAgent: %v", err)
	}

	waitUntil(t, 3*time.Second, func() bool {
		got := mustGetTopic(t, st, tp.ID)
		return got.Status == store.TopicNeedsReply && len(countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)) == 1
	}, "unclaimed wake receipt posted and topic marked needs_reply")
	eng.Wait()

	if len(ranAgents) != 0 {
		t.Fatalf("explicit unavailable agent must never fall back to another agent, ran=%v", ranAgents)
	}
	if note := mustGetTopic(t, st, tp.ID).StatusNote; strings.HasPrefix(note, topicWakeNotePrefixZh) {
		t.Fatalf("stale wake status note must be replaced, got %q", note)
	}
}

func TestTopicWakeMissedWhileRunningIsSkipped(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st := openTestStore(t, "")
	seedAgents(t, st, store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true})
	ran := 0
	mock := runtime.NewMockRunner()
	mock.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		ran++
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "late"})
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := New(st, reg)
	base := time.Now().UTC()
	cur := base
	eng.SetTopicWakeConfigForTest(1*time.Millisecond, func() time.Time { return cur })
	t.Cleanup(func() { eng.CancelAll(); eng.Wait() })

	tp := mustTopic(t, st, store.Topic{Title: "运行中休眠错过", LeadAgentID: "claude"})
	w, err := eng.SetTopicWake(ctx, SetTopicWakeInput{
		TopicID: tp.ID, AgentID: "claude", Prompt: "一小时前到期", DelaySeconds: 60,
	})
	if err != nil {
		t.Fatalf("SetTopicWake: %v", err)
	}
	eng.stopTopicWakeTimer(tp.ID)
	cur = base.Add(1 * time.Hour)
	eng.fireTopicWake(tp.ID, w.ID, 0)
	eng.Wait()

	if ran != 0 {
		t.Fatalf("missed wake (>2m late) must not run, ran=%d", ran)
	}
	if note := mustGetTopic(t, st, tp.ID).StatusNote; note != "" {
		t.Fatalf("missed wake must clear idle wake status note, got %q", note)
	}
}

func TestTopicWakeAbortsWhenStoppedOrArchivedDuringDelivery(t *testing.T) {
	t.Parallel()
	for _, action := range []string{"stop", "archive"} {
		action := action
		t.Run(action, func(t *testing.T) {
			t.Parallel()
			ctx := context.Background()
			st := openTestStore(t, "")
			seedAgents(t, st, store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true})
			ran := 0
			mock := runtime.NewMockRunner()
			mock.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
				ran++
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "must not run"})
			}
			reg := runtime.NewDefaultRegistry()
			reg.Register("mock", mock)
			eng := New(st, reg)
			eng.SetTopicWakeConfigForTest(1*time.Millisecond, nil)
			t.Cleanup(func() { eng.CancelAll(); eng.Wait() })

			tp := mustTopic(t, st, store.Topic{Title: "投递竞态-" + action, LeadAgentID: "claude"})
			inResolve := make(chan struct{}, 1)
			releaseResolve := make(chan struct{})
			var hookActive atomic.Bool
			eng.SetAgentReadinessResolver(func(_ context.Context, agents []store.Agent) []store.Agent {
				if hookActive.CompareAndSwap(true, false) {
					inResolve <- struct{}{}
					<-releaseResolve
				}
				return agents
			})

			if _, err := eng.SetTopicWake(ctx, SetTopicWakeInput{
				TopicID: tp.ID, AgentID: "claude", Prompt: "竞态唤醒",
				WakeAt: time.Now().UTC().Add(80 * time.Millisecond).Format(time.RFC3339Nano),
			}); err != nil {
				t.Fatalf("SetTopicWake: %v", err)
			}
			hookActive.Store(true)
			waitSignal(t, inResolve, "fireTopicWake did not reach agent resolution")

			if action == "stop" {
				if err := eng.StopRunning(tp.ID, ""); err != nil {
					t.Fatalf("StopRunning: %v", err)
				}
			} else {
				if _, err := eng.SetTopicArchive(ctx, TopicArchiveInput{TopicID: tp.ID, Archived: true}); err != nil {
					t.Fatalf("SetTopicArchive: %v", err)
				}
			}
			close(releaseResolve)
			eng.Wait()

			if ran != 0 {
				t.Fatalf("%s during delivery must abort wake execution, ran=%d", action, ran)
			}
			if msgs := mustMessages(t, st, tp.ID); len(msgs) != 0 {
				t.Fatalf("%s during delivery must not create messages, got %d", action, len(msgs))
			}
		})
	}
}

func TestTopicWakeHandoverDuringDeliveryPreservesWakeInQueue(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	stOld, stNew := openTestStore(t, dbPath), openTestStore(t, dbPath)
	seedAgents(t, stOld, store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true})

	var oldRuns, newRuns atomic.Int32
	makeEng := func(st *store.Store, counter *atomic.Int32) *Engine {
		m := runtime.NewMockRunner()
		m.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			counter.Add(1)
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "接管后执行成功"})
		}
		reg := runtime.NewDefaultRegistry()
		reg.Register("mock", m)
		e := New(st, reg)
		e.SetTopicWakeConfigForTest(1*time.Millisecond, nil)
		return e
	}
	engOld, engNew := makeEng(stOld, &oldRuns), makeEng(stNew, &newRuns)
	t.Cleanup(func() {
		engOld.CancelAll()
		engNew.CancelAll()
		engOld.Wait()
		engNew.Wait()
	})

	tp := mustTopic(t, stOld, store.Topic{Title: "交接投递不丢闹钟", LeadAgentID: "claude"})
	inResolve := make(chan struct{}, 1)
	releaseResolve := make(chan struct{})
	var hookActive atomic.Bool
	engOld.SetAgentReadinessResolver(func(_ context.Context, agents []store.Agent) []store.Agent {
		if hookActive.CompareAndSwap(true, false) {
			inResolve <- struct{}{}
			<-releaseResolve
		}
		return agents
	})

	if _, err := engOld.SetTopicWake(ctx, SetTopicWakeInput{
		TopicID: tp.ID, AgentID: "claude", Prompt: "热重启交接期间到点",
		WakeAt: time.Now().UTC().Add(80 * time.Millisecond).Format(time.RFC3339Nano),
	}); err != nil {
		t.Fatalf("SetTopicWake: %v", err)
	}
	hookActive.Store(true)
	waitSignal(t, inResolve, "fireTopicWake did not reach agent resolution")

	// Enter hot-handover drain mode mid-delivery on engOld, then let delivery finish persisting to queue.
	engOld.EnterDrainMode(nil)
	close(releaseResolve)
	engOld.Wait()

	if oldRuns.Load() != 0 {
		t.Fatalf("draining predecessor must not start a new turn, oldRuns=%d", oldRuns.Load())
	}
	if qs, err := stNew.GetTopicQueueState(ctx, tp.ID); err != nil || len(qs.Items) != 1 {
		t.Fatalf("handover mid-delivery must persist due wake to queue_entries, got %+v err=%v", qs, err)
	}

	// Successor resumes persisted queues and executes the due wake cleanly.
	engNew.ResumePersistedQueues(ctx)
	engNew.ResumeTopicWakes(ctx)
	waitUntil(t, 3*time.Second, func() bool {
		return newRuns.Load() == 1 && len(mustMessages(t, stNew, tp.ID)) == 2
	}, "successor executed persisted wake from queue")
	engNew.Wait()
}
