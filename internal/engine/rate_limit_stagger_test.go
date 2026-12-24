package engine

import (
	"context"
	"path/filepath"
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
	cases := []string{
		"[Session Error] 请求过于频繁，已达到每分钟请求上限【40】",
		"已达到每分钟请求上限（40 QPM）",
	}
	for _, msg := range cases {
		cls := ClassifyRuntimeError(nil, msg)
		if cls.Kind != ErrorKindRateLimit || !cls.Retryable {
			t.Fatalf("ClassifyRuntimeError(%q) = %+v, want retryable rate_limit", msg, cls)
		}
	}
}

func TestRateLimitRetryScheduleDistinctFromTransient(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "rate-limit-schedule.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	var qpmAttempts atomic.Int32
	var transientAttempts atomic.Int32

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			if strings.Contains(req.Prompt, "QPM_CASE") {
				if qpmAttempts.Add(1) <= 3 {
					emit(runtime.Event{
						Kind: runtime.EventError,
						Err:  "[Session Error] 请求过于频繁，已达到每分钟请求上限【40】",
					})
					return
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "限流退避第4次成功"})
				emit(runtime.Event{Kind: runtime.EventDone})
				return
			}
			transientAttempts.Add(1)
			emit(runtime.Event{Kind: runtime.EventError, Err: "HTTP 503 Service Unavailable"})
		},
	})

	eng := New(st, reg)
	if got := eng.getTransientRetryDelays(); !slices.Equal(got, []time.Duration{2 * time.Second, 5 * time.Second}) {
		t.Fatalf("default transient retry delays = %v, want [2s 5s]", got)
	}
	if got := eng.getRateLimitRetryDelays(); !slices.Equal(got, []time.Duration{3 * time.Second, 10 * time.Second, 25 * time.Second}) {
		t.Fatalf("default rate-limit retry delays = %v, want [3s 10s 25s]", got)
	}

	// Override separately: transient stays 2 retries while rate limit gets 3 retries.
	eng.SetTransientRetryDelays([]time.Duration{5 * time.Millisecond, 5 * time.Millisecond})
	eng.SetRateLimitRetryDelays([]time.Duration{5 * time.Millisecond, 5 * time.Millisecond, 5 * time.Millisecond})

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "worker", Name: "Worker", DisplayName: "Worker", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatal(err)
	}

	tpQPM, _ := st.CreateTopic(ctx, store.Topic{Title: "限流3次退避恢复"}, nil)
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tpQPM.ID, Content: "@Worker QPM_CASE"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	if got := qpmAttempts.Load(); got != 4 {
		t.Fatalf("expected 4 attempts (3 rate-limit retries) before succeeding, got %d", got)
	}
	msgs, _ := st.ListMessages(ctx, tpQPM.ID, 0)
	lastQPM := msgs[len(msgs)-1]
	if lastQPM.Status != store.StatusComplete || !strings.Contains(lastQPM.Content, "限流退避第4次成功") {
		t.Fatalf("expected QPM turn to recover on 4th attempt, got status=%q content=%q err=%q", lastQPM.Status, lastQPM.Content, lastQPM.ErrorText)
	}

	tp503, _ := st.CreateTopic(ctx, store.Topic{Title: "普通503仍只重试2次"}, nil)
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp503.ID, Content: "@Worker TRANSIENT_CASE"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	if got := transientAttempts.Load(); got != 3 {
		t.Fatalf("expected 3 attempts (2 transient retries) for 503, got %d", got)
	}
}

func TestParallelSameAccountLaunchStaggerAndIsolation(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "stagger.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	var mu sync.Mutex
	starts := map[string]time.Time{}

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			mu.Lock()
			starts[req.AgentID] = time.Now()
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done " + req.AgentID})
			emit(runtime.Event{Kind: runtime.EventDone})
		},
	})

	eng := New(st, reg)
	eng.SetAccountLaunchStagger(120 * time.Millisecond)

	ctx := context.Background()
	for _, ag := range []store.Agent{
		{ID: "a1", Name: "a1", DisplayName: "A1", Adapter: "mock", AccountID: "acct-shared", Available: true},
		{ID: "a2", Name: "a2", DisplayName: "A2", Adapter: "mock", AccountID: "acct-shared", Available: true},
		{ID: "a3", Name: "a3", DisplayName: "A3", Adapter: "mock", AccountID: "acct-shared", Available: true},
		{ID: "a4", Name: "a4", DisplayName: "A4", Adapter: "mock", AccountID: "acct-shared", Available: true},
		{ID: "b1", Name: "b1", DisplayName: "B1", Adapter: "mock", AccountID: "acct-other", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, ag); err != nil {
			t.Fatal(err)
		}
	}

	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "同账号并行错峰"}, nil)
	trig, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, SenderType: store.SenderUser, Content: "并行派发", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}

	if err := eng.dispatchTargets(tp.ID, []string{"a1", "a2", "a3", "a4", "b1"}, ModeIdeate, trig, false, "并行干活", "", 0, "human"); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	mu.Lock()
	defer mu.Unlock()
	if len(starts) != 5 {
		t.Fatalf("expected all 5 agents to start, got %d", len(starts))
	}

	sharedTimes := []time.Time{starts["a1"], starts["a2"], starts["a3"], starts["a4"]}
	slices.SortFunc(sharedTimes, func(a, b time.Time) int { return a.Compare(b) })
	span := sharedTimes[len(sharedTimes)-1].Sub(sharedTimes[0])
	if span < 280*time.Millisecond {
		t.Fatalf("expected 4 same-account launches to stagger across >=280ms (3x120ms), got span=%v", span)
	}

	// b1 uses a separate account and should start well ahead of the staggered tail of acct-shared.
	if !starts["b1"].Before(sharedTimes[len(sharedTimes)-1]) {
		t.Fatalf("expected distinct account b1 (%v) to start before acct-shared tail (%v)", starts["b1"], sharedTimes[len(sharedTimes)-1])
	}
	if d := eng.reserveAccountLaunchSlot(slotKey{topicID: tp.ID, agentID: "a1"}, "mock", "acct-solo"); d != 0 {
		t.Fatalf("first launch on fresh account should have zero delay, got %v", d)
	}
	if d := eng.reserveAccountLaunchSlot(slotKey{topicID: tp.ID, agentID: "a1"}, "mock", "acct-solo"); d != 0 {
		t.Fatalf("same slot consecutive turn should not stagger behind itself, got %v", d)
	}
	if d := eng.reserveAccountLaunchSlot(slotKey{topicID: tp.ID, agentID: "a2"}, "mock", "acct-solo"); d <= 0 {
		t.Fatalf("different slot on same account should stagger, got %v", d)
	}
}

func TestCancelDuringAccountLaunchStaggerStopsImmediately(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "stagger-cancel.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	firstStarted := make(chan struct{})
	var firstOnce sync.Once
	var totalRuns atomic.Int32

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			totalRuns.Add(1)
			firstOnce.Do(func() { close(firstStarted) })
			<-ctx.Done()
		},
	})

	eng := New(st, reg)
	eng.SetAccountLaunchStagger(5 * time.Second)

	ctx := context.Background()
	for _, id := range []string{"a1", "a2"} {
		if _, err := st.CreateAgent(ctx, store.Agent{
			ID: id, Name: id, DisplayName: id, Adapter: "mock", AccountID: "acct-1", Available: true,
		}); err != nil {
			t.Fatal(err)
		}
	}
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "错峰等待取消"}, nil)
	trig, _ := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, SenderType: store.SenderUser, Content: "开始", Status: store.StatusComplete,
	})

	start := time.Now()
	if err := eng.dispatchTargets(tp.ID, []string{"a1", "a2"}, ModeIdeate, trig, false, "并行", "", 0, "human"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-firstStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for first staggered agent to start")
	}
	// Give the staggered peer a brief moment to enter stagger wait, then cancel.
	time.Sleep(40 * time.Millisecond)
	eng.Cancel(tp.ID, "")
	eng.Wait()

	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("expected immediate cancellation during launch stagger, took %v", elapsed)
	}
	if got := totalRuns.Load(); got != 1 {
		t.Fatalf("expected only the first agent to run while the staggered peer cancelled cleanly, got %d runs", got)
	}
}

func TestRateLimitBackoffEmitsLiveCountdownProgress(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "countdown.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	var attempts atomic.Int32
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			if attempts.Add(1) == 1 {
				emit(runtime.Event{
					Kind: runtime.EventError,
					Err:  "[Session Error] 请求过于频繁，已达到每分钟请求上限【40】",
				})
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "倒计时结束后重试成功"})
			emit(runtime.Event{Kind: runtime.EventDone})
		},
	})

	eng := New(st, reg)
	eng.SetRateLimitRetryDelays([]time.Duration{140 * time.Millisecond})
	eng.SetRetryCountdownTickForTest(30 * time.Millisecond)

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "worker", Name: "Worker", DisplayName: "Worker", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatal(err)
	}
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "限流倒计时可视化"}, nil)

	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()

	var countdownOutputs []string
	var collectMu sync.Mutex
	stopCollect := make(chan struct{})
	collectDone := make(chan struct{})
	go func() {
		defer close(collectDone)
		for {
			select {
			case ev := <-evCh:
				if ev.Type != "tool_progress" {
					continue
				}
				if data, ok := ev.Data.(map[string]any); ok {
					if out, ok := data["output"].(string); ok {
						collectMu.Lock()
						countdownOutputs = append(countdownOutputs, out)
						collectMu.Unlock()
					}
				}
			case <-stopCollect:
				return
			}
		}
	}()

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@Worker 测试倒计时"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()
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

	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	last := msgs[len(msgs)-1]
	if last.Status != store.StatusComplete || !strings.Contains(last.Content, "倒计时结束后重试成功") {
		t.Fatalf("expected recovery after countdown, got status=%q content=%q err=%q", last.Status, last.Content, last.ErrorText)
	}
}
