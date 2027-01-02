package engine

import (
	"context"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestClassifyRateLimitQPMChineseMessage(t *testing.T) {
	t.Parallel()
	for _, msg := range []string{
		"[Session Error] 请求过于频繁，已达到每分钟请求上限【40】",
		"已达到每分钟请求上限（40 QPM）",
	} {
		if cls := ClassifyRuntimeError(nil, msg); cls.Kind != ErrorKindRateLimit || !cls.Retryable {
			t.Fatalf("ClassifyRuntimeError(%q) = %+v, want retryable rate_limit", msg, cls)
		}
	}
}

func TestRateLimitRetryScheduleDistinctFromTransient(t *testing.T) {
	t.Parallel()
	var qpmAttempts, transientAttempts atomic.Int32
	eng, st := setupTestEngineWithAgents(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if strings.Contains(req.Prompt, "QPM_CASE") {
			if qpmAttempts.Add(1) <= 3 {
				emit(runtime.Event{Kind: runtime.EventError, Err: "[Session Error] 请求过于频繁，已达到每分钟请求上限【40】"})
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "限流退避第4次成功"})
			emit(runtime.Event{Kind: runtime.EventDone})
			return
		}
		transientAttempts.Add(1)
		emit(runtime.Event{Kind: runtime.EventError, Err: "HTTP 503 Service Unavailable"})
	}, store.Agent{ID: "worker", Name: "Worker", DisplayName: "Worker", Adapter: "mock", Available: true})

	if got := eng.getTransientRetryDelays(); !slices.Equal(got, []time.Duration{2 * time.Second, 5 * time.Second}) {
		t.Fatalf("default transient retry delays = %v, want [2s 5s]", got)
	}
	if got := eng.getRateLimitRetryDelays(); !slices.Equal(got, []time.Duration{3 * time.Second, 10 * time.Second, 25 * time.Second}) {
		t.Fatalf("default rate-limit retry delays = %v, want [3s 10s 25s]", got)
	}

	eng.SetTransientRetryDelays([]time.Duration{5 * time.Millisecond, 5 * time.Millisecond})
	eng.SetRateLimitRetryDelays([]time.Duration{5 * time.Millisecond, 5 * time.Millisecond, 5 * time.Millisecond})

	tpQPM := mustTopicTitle(t, st, "限流3次退避恢复")
	mustPostWait(t, eng, tpQPM.ID, "@Worker QPM_CASE")
	if got := qpmAttempts.Load(); got != 4 {
		t.Fatalf("expected 4 attempts (3 rate-limit retries) before succeeding, got %d", got)
	}
	msgs := mustMessages(t, st, tpQPM.ID)
	if lastQPM := msgs[len(msgs)-1]; lastQPM.Status != store.StatusComplete || !strings.Contains(lastQPM.Content, "限流退避第4次成功") {
		t.Fatalf("expected QPM turn to recover on 4th attempt, got status=%q content=%q err=%q", lastQPM.Status, lastQPM.Content, lastQPM.ErrorText)
	}

	tp503 := mustTopicTitle(t, st, "普通503仍只重试2次")
	mustPostWait(t, eng, tp503.ID, "@Worker TRANSIENT_CASE")
	if got := transientAttempts.Load(); got != 3 {
		t.Fatalf("expected 3 attempts (2 transient retries) for 503, got %d", got)
	}
}

func waitStaggerStatusSSE(t *testing.T, evCh <-chan SSEEvent, agentID string) {
	t.Helper()
	waitSSE(t, evCh, 10*time.Second, func(ev SSEEvent) bool {
		if ev.Type != "agent_status" {
			return false
		}
		m, ok := ev.Data.(map[string]any)
		if !ok {
			return false
		}
		if agentID != "" && m["agentId"] != agentID {
			return false
		}
		act, _ := m["activity"].(string)
		return strings.Contains(act, "同账号错峰等待") || strings.Contains(act, "Staggering same-account launch")
	}, "stagger agent_status")
}

func TestParallelSameAccountLaunchStaggerAndIsolation(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	starts := map[string]time.Time{}
	var isoPhase, a2IsoStarted atomic.Bool
	a1Started, b1Done := make(chan struct{}, 1), make(chan struct{}, 1)

	eng, st := setupTestEngineWithAgents(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if isoPhase.Load() {
			switch req.AgentID {
			case "a1":
				a1Started <- struct{}{}
				<-ctx.Done()
				return
			case "a2":
				a2IsoStarted.Store(true)
			case "b1":
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done b1"})
				emit(runtime.Event{Kind: runtime.EventDone})
				b1Done <- struct{}{}
				return
			}
		} else {
			mu.Lock()
			starts[req.AgentID] = time.Now()
			mu.Unlock()
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done " + req.AgentID})
		emit(runtime.Event{Kind: runtime.EventDone})
	},
		store.Agent{ID: "a1", Name: "a1", DisplayName: "A1", Adapter: "mock", AccountID: "acct-shared", Available: true},
		store.Agent{ID: "a2", Name: "a2", DisplayName: "A2", Adapter: "mock", AccountID: "acct-shared", Available: true},
		store.Agent{ID: "a3", Name: "a3", DisplayName: "A3", Adapter: "mock", AccountID: "acct-shared", Available: true},
		store.Agent{ID: "a4", Name: "a4", DisplayName: "A4", Adapter: "mock", AccountID: "acct-shared", Available: true},
		store.Agent{ID: "b1", Name: "b1", DisplayName: "B1", Adapter: "mock", AccountID: "acct-other", Available: true},
	)
	eng.SetAccountLaunchStagger(120 * time.Millisecond)

	tp := mustTopicTitle(t, st, "同账号并行错峰")
	trig, err := st.CreateMessage(context.Background(), store.Message{
		TopicID: tp.ID, SenderType: store.SenderUser, Content: "并行派发", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := eng.dispatch(dispatchRequest{topicID: tp.ID, targets: []string{"a1", "a2", "a3", "a4"}, mode: ModeIdeate, trigger: trig, handoffGoal: "并行干活", thenNotify: "human"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	mu.Lock()
	if len(starts) != 4 {
		mu.Unlock()
		t.Fatalf("expected all 4 same-account agents to start, got %d", len(starts))
	}
	sharedTimes := []time.Time{starts["a1"], starts["a2"], starts["a3"], starts["a4"]}
	mu.Unlock()
	slices.SortFunc(sharedTimes, func(a, b time.Time) int { return a.Compare(b) })
	if span := sharedTimes[len(sharedTimes)-1].Sub(sharedTimes[0]); span < 280*time.Millisecond {
		t.Fatalf("expected 4 same-account launches to stagger across >=280ms (3x120ms), got span=%v", span)
	}

	// Distinct-account isolation: hold a1 on a 5s same-account stagger window so a2 is
	// deterministically blocked in stagger while distinct-account b1 finishes immediately.
	isoPhase.Store(true)
	eng.SetAccountLaunchStagger(5 * time.Second)
	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()
	if err := eng.dispatch(dispatchRequest{topicID: tp.ID, targets: []string{"a1"}, mode: ModeIdeate, trigger: trig, handoffGoal: "占槽", thenNotify: "human"}); err != nil {
		t.Fatal(err)
	}
	waitSignal(t, a1Started, "timed out waiting for a1 to occupy acct-shared slot")
	if err := eng.dispatch(dispatchRequest{topicID: tp.ID, targets: []string{"a2", "b1"}, mode: ModeIdeate, trigger: trig, handoffGoal: "隔离验证", thenNotify: "human"}); err != nil {
		t.Fatal(err)
	}
	waitStaggerStatusSSE(t, evCh, "a2")
	waitSignal(t, b1Done, "timed out waiting for distinct-account b1 to complete without waiting on acct-shared stagger")
	if a2IsoStarted.Load() {
		t.Fatalf("expected same-account a2 to remain staggered while distinct-account b1 completed")
	}
	eng.Cancel(tp.ID, "")
	eng.Wait()

	if d := eng.reserveAccountLaunchSlot(slotKey{topicID: tp.ID, agentID: "a1"}, "mock", "acct-solo"); d != 0 {
		t.Fatalf("first launch on fresh account should have zero delay, got %v", d)
	}
	if d := eng.reserveAccountLaunchSlot(slotKey{topicID: tp.ID, agentID: "a1"}, "mock", "acct-solo"); d != 0 {
		t.Fatalf("same slot consecutive turn should not stagger behind itself, got %v", d)
	}
	if d := eng.reserveAccountLaunchSlot(slotKey{topicID: tp.ID, agentID: "a2"}, "mock", "acct-solo"); d <= 0 {
		t.Fatalf("different slot on same account should stagger, got %v", d)
	}
	if d := eng.reserveAccountLaunchSlot(slotKey{topicID: tp.ID, agentID: "b1"}, "mock", "acct-other"); d != 0 {
		t.Fatalf("distinct account should not stagger behind acct-solo, got %v", d)
	}
}

func TestCancelDuringAccountLaunchStaggerStopsImmediately(t *testing.T) {
	t.Parallel()
	firstStarted := make(chan struct{})
	var firstOnce sync.Once
	var totalRuns atomic.Int32
	eng, st := setupTestEngineWithAgents(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		totalRuns.Add(1)
		firstOnce.Do(func() { close(firstStarted) })
		<-ctx.Done()
	},
		store.Agent{ID: "a1", Name: "a1", DisplayName: "a1", Adapter: "mock", AccountID: "acct-1", Available: true},
		store.Agent{ID: "a2", Name: "a2", DisplayName: "a2", Adapter: "mock", AccountID: "acct-1", Available: true},
	)
	eng.SetAccountLaunchStagger(5 * time.Second)

	tp := mustTopicTitle(t, st, "错峰等待取消")
	trig, _ := st.CreateMessage(context.Background(), store.Message{
		TopicID: tp.ID, SenderType: store.SenderUser, Content: "开始", Status: store.StatusComplete,
	})
	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()

	if err := eng.dispatch(dispatchRequest{topicID: tp.ID, targets: []string{"a1", "a2"}, mode: ModeIdeate, trigger: trig, handoffGoal: "并行", thenNotify: "human"}); err != nil {
		t.Fatal(err)
	}
	waitSignal(t, firstStarted, "timed out waiting for first staggered agent to start")
	waitStaggerStatusSSE(t, evCh, "")

	cancelStart := time.Now()
	eng.Cancel(tp.ID, "")
	eng.Wait()

	if elapsed := time.Since(cancelStart); elapsed > 2*time.Second {
		t.Fatalf("expected immediate cancellation during launch stagger, took %v", elapsed)
	}
	if got := totalRuns.Load(); got != 1 {
		t.Fatalf("expected only the first agent to run while the staggered peer cancelled cleanly, got %d runs", got)
	}
}

func TestRateLimitBackoffEmitsLiveCountdownProgress(t *testing.T) {
	t.Parallel()
	var attempts atomic.Int32
	eng, st := setupTestEngineWithAgents(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if attempts.Add(1) == 1 {
			emit(runtime.Event{Kind: runtime.EventError, Err: "[Session Error] 请求过于频繁，已达到每分钟请求上限【40】"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "倒计时结束后重试成功"})
		emit(runtime.Event{Kind: runtime.EventDone})
	}, store.Agent{ID: "worker", Name: "Worker", DisplayName: "Worker", Adapter: "mock", Available: true})
	eng.SetRateLimitRetryDelays([]time.Duration{240 * time.Millisecond})
	eng.SetRetryCountdownTickForTest(30 * time.Millisecond)

	tp := mustTopicTitle(t, st, "限流倒计时可视化")
	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()

	var countdownOutputs []string
	var collectMu sync.Mutex
	stopCollect, collectDone := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(collectDone)
		for {
			select {
			case ev := <-evCh:
				if ev.Type == "tool_progress" {
					if data, ok := ev.Data.(map[string]any); ok {
						if out, ok := data["output"].(string); ok {
							collectMu.Lock()
							countdownOutputs = append(countdownOutputs, out)
							collectMu.Unlock()
						}
					}
				}
			case <-stopCollect:
				return
			}
		}
	}()

	mustPostWait(t, eng, tp.ID, "@Worker 测试倒计时")
	close(stopCollect)
	<-collectDone

	collectMu.Lock()
	outs := append([]string(nil), countdownOutputs...)
	collectMu.Unlock()
	if len(outs) < 2 {
		t.Fatalf("expected >=2 live countdown tool_progress events during backoff, got %d: %v", len(outs), outs)
	}
	for _, o := range outs {
		if !strings.Contains(o, "等待退避中，剩余") {
			t.Fatalf("unexpected countdown output %q", o)
		}
	}
	msgs := mustMessages(t, st, tp.ID)
	if last := msgs[len(msgs)-1]; last.Status != store.StatusComplete || !strings.Contains(last.Content, "倒计时结束后重试成功") {
		t.Fatalf("expected recovery after countdown, got status=%q content=%q err=%q", last.Status, last.Content, last.ErrorText)
	}
}

func TestSingleRouteNonQuotaFailureDoesNotSwitchAccount(t *testing.T) {
	t.Parallel()
	for _, failure := range []string{"403 Your account must be verified", "unclassified failure"} {
		t.Run(failure, func(t *testing.T) {
			eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
				emit(runtime.Event{Kind: runtime.EventError, Err: failure})
			})
			eng.SetOnQuotaExhaustedHook(func(context.Context, TurnBindingRequest) (TurnAccountBinding, bool) {
				t.Error("unexpected host account switch")
				return TurnAccountBinding{}, false
			})
			tp := mustTopicTitle(t, st, "single")
			mustPostWait(t, eng, tp.ID, "@claude hi")
			msgs := mustMessages(t, st, tp.ID)
			if last := msgs[len(msgs)-1]; last.Status != store.StatusError || !strings.Contains(last.ErrorText, failure) {
				t.Fatalf("lost failure: %s", last.ErrorText)
			}
		})
	}
}
