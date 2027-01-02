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

type fakeStallClock struct {
	mu     sync.Mutex
	now    time.Time
	reads  int
	readCh chan struct{}
}

func newFakeStallClock(start time.Time) *fakeStallClock {
	return &fakeStallClock{now: start, readCh: make(chan struct{}, 64)}
}

func (c *fakeStallClock) Now() time.Time {
	c.mu.Lock()
	now := c.now
	c.reads++
	c.mu.Unlock()
	select {
	case c.readCh <- struct{}{}:
	default:
	}
	return now
}

func (c *fakeStallClock) AdvanceAndWait(t *testing.T, d time.Duration) {
	t.Helper()
	// Drain any stale notifications before advancing so we wait for a read AFTER the advance.
	for {
		select {
		case <-c.readCh:
		default:
			goto drained
		}
	}
drained:
	c.mu.Lock()
	c.now = c.now.Add(d)
	c.mu.Unlock()
	select {
	case <-c.readCh:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for watchdog clock read after advancing %v", d)
	}
}

func TestTurnStallModelTimeoutAutoRetriesOnce(t *testing.T) {
	t.Parallel()

	t.Run("mid-turn silence auto-resumes once and succeeds", func(t *testing.T) {
		t.Parallel()
		var calls atomic.Int32
		var firstCanceled atomic.Bool
		var mu sync.Mutex
		var reqs []runtime.RunRequest

		eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			mu.Lock()
			reqs = append(reqs, req)
			mu.Unlock()
			if calls.Add(1) == 1 {
				emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-write-ok"})
				emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "w1", ToolName: "Write", ToolInput: `{"path":"doc.md"}`})
				emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "w1", ToolName: "Write", ToolOutput: "ok", ToolStatus: "ok"})
				<-ctx.Done()
				firstCanceled.Store(true)
				emit(runtime.Event{Kind: runtime.EventError, Err: "已取消执行"})
				return
			}
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: req.SessionID})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已接着完成总结"})
		})
		eng.SetTurnStallConfigForTest(60*time.Millisecond, 300*time.Millisecond, 100*time.Millisecond, time.Second, 10*time.Millisecond, nil)

		tp := mustTopicTitle(t, st, "等模型超时续跑成功")
		mustPostWait(t, eng, tp.ID, "@claude 写完文档后总结")

		if calls.Load() != 2 || !firstCanceled.Load() {
			t.Fatalf("calls=%d firstCanceled=%v, want 2 and true", calls.Load(), firstCanceled.Load())
		}
		if reqs[1].Trigger != nil {
			t.Fatalf("mid-turn stall resume should clear Trigger, got %+v", reqs[1].Trigger)
		}
		if reqs[1].SessionID != "sess-write-ok" || !strings.Contains(reqs[1].Prompt, "系统自动恢复") {
			t.Fatalf("unexpected retry request: sess=%q prompt=%q", reqs[1].SessionID, reqs[1].Prompt)
		}
		if got := mustGetTopic(t, st, tp.ID); got.Status != store.TopicIdle {
			t.Fatalf("topic status = %q, want idle", got.Status)
		}
		msgs := mustMessages(t, st, tp.ID)
		last := msgs[len(msgs)-1]
		if last.Status != store.StatusComplete || !strings.Contains(last.Content, "已接着完成总结") {
			t.Fatalf("final msg status=%q content=%q", last.Status, last.Content)
		}
	})

	t.Run("exhausted retry fails clearly and preserves session", func(t *testing.T) {
		t.Parallel()
		var calls atomic.Int32

		eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			if calls.Add(1) == 1 {
				emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-stuck"})
				emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: "思考一半卡住了"})
			}
			<-ctx.Done()
			emit(runtime.Event{Kind: runtime.EventError, Err: "已取消执行"})
		})
		eng.SetTurnStallConfigForTest(50*time.Millisecond, 300*time.Millisecond, 100*time.Millisecond, time.Second, 10*time.Millisecond, nil)

		tp := mustTopicTitle(t, st, "等模型超时续跑耗尽")
		mustPostWait(t, eng, tp.ID, "@claude 帮我查一下")

		if calls.Load() != 2 {
			t.Fatalf("expected exactly 1 auto-retry (2 attempts), got %d", calls.Load())
		}
		if got := mustGetTopic(t, st, tp.ID); got.Status != store.TopicError {
			t.Fatalf("topic status = %q, want error", got.Status)
		}
		msgs := mustMessages(t, st, tp.ID)
		last := msgs[len(msgs)-1]
		if last.Status != store.StatusError || !strings.Contains(last.ErrorText, "模型响应超时") || !strings.Contains(last.ErrorText, "已自动重试 1 次仍失败") {
			t.Fatalf("unexpected final error msg: status=%q err=%q", last.Status, last.ErrorText)
		}
		sess, err := st.GetAgentSession(context.Background(), tp.ID, "claude")
		if err != nil || sess.CLISessionID != "sess-stuck" {
			t.Fatalf("expected preserved session sess-stuck, got %q err=%v", sess.CLISessionID, err)
		}
	})

	t.Run("zero-progress silence retries with original prompt and drops temp session", func(t *testing.T) {
		t.Parallel()
		var calls atomic.Int32
		var mu sync.Mutex
		var reqs []runtime.RunRequest

		eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			mu.Lock()
			reqs = append(reqs, req)
			mu.Unlock()
			if calls.Add(1) == 1 {
				emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "temp-dead-sess"})
				<-ctx.Done()
				return
			}
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "fresh-good-sess"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "重试成功"})
		})
		eng.SetTurnStallConfigForTest(50*time.Millisecond, 300*time.Millisecond, 100*time.Millisecond, time.Second, 10*time.Millisecond, nil)

		tp := mustTopicTitle(t, st, "零进展超时重试")
		mustPostWait(t, eng, tp.ID, "@claude 首字节前卡死")

		if calls.Load() != 2 {
			t.Fatalf("calls=%d, want 2", calls.Load())
		}
		if reqs[1].Trigger == nil || !reqs[1].Trigger.ExplicitMention || reqs[1].SessionID != "" || !strings.Contains(reqs[1].Prompt, "首字节前卡死") {
			t.Fatalf("expected clean retry with original prompt and trigger, got trigger=%+v sess=%q prompt=%q", reqs[1].Trigger, reqs[1].SessionID, reqs[1].Prompt)
		}
	})
}

func TestTurnStallToolTimeoutDoesNotRetryAndDiscardsHandoff(t *testing.T) {
	t.Parallel()

	clk := newFakeStallClock(time.Date(2026, 12, 24, 21, 0, 0, 0, time.UTC))
	var claudeCalls, codexCalls atomic.Int32
	var toolSurvivedModelTimeout atomic.Bool
	var topicID string
	handoffQueued := make(chan struct{})
	emitRealProgress := make(chan struct{})
	emitEmptyProgress := make(chan struct{})

	eng, st := setupEngineWithSelf(t, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "codex" {
			codexCalls.Add(1)
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "unexpected"})
			return
		}
		claudeCalls.Add(1)
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-tool"})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t-read", ToolName: "Read", ToolInput: `{"file":"shot.png"}`})
		if _, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
			TopicID: topicID, FromAgentID: "claude", Targets: []string{"codex"}, Goal: "后续复核",
		}); err != nil {
			t.Errorf("queue handoff: %v", err)
		}
		close(handoffQueued)

		// Wait past modelTimeout (200ms) on the deterministic clock, emit one real progress update,
		// then emit an empty progress update that must NOT extend toolTimeout (600ms).
		select {
		case <-emitRealProgress:
			toolSurvivedModelTimeout.Store(true)
			emit(runtime.Event{Kind: runtime.EventToolProgress, ToolUseID: "t-read", ToolName: "Read", ToolOutput: "decoding", ToolOutputReplace: true})
		case <-runCtx.Done():
			return
		}
		select {
		case <-emitEmptyProgress:
			emit(runtime.Event{Kind: runtime.EventToolProgress, ToolUseID: "t-read", ToolName: "Read", ToolOutput: "", ToolOutputReplace: true})
		case <-runCtx.Done():
			return
		}
		<-runCtx.Done()
		emit(runtime.Event{Kind: runtime.EventError, Err: "已取消执行"})
	},
		store.Agent{ID: "claude", Name: "Claude", DisplayName: "克劳德", Adapter: "mock", Available: true},
		store.Agent{ID: "codex", Name: "Codex", DisplayName: "砚砚", Adapter: "mock", Available: true},
	)
	eng.SetTurnStallConfigForTest(200*time.Millisecond, 600*time.Millisecond, 200*time.Millisecond, time.Second, 10*time.Millisecond, clk.Now)

	tp := mustTopicTitle(t, st, "工具超时不重试且丢弃交接")
	topicID = tp.ID
	sseCh, unsub := eng.broker.Subscribe(tp.ID)
	defer unsub()
	mustPost(t, eng, tp.ID, "@claude 读一下截图")
	waitSignal(t, handoffQueued, "timed out waiting for tool handoff queued")
	waitForSSECondition(t, sseCh, func(ev SSEEvent) bool { return ev.Type == "tool_event" })
	clk.AdvanceAndWait(t, 0)

	clk.AdvanceAndWait(t, 300*time.Millisecond)
	close(emitRealProgress)
	waitForSSECondition(t, sseCh, func(ev SSEEvent) bool { return ev.Type == "tool_progress" })
	clk.AdvanceAndWait(t, 0)

	clk.AdvanceAndWait(t, 400*time.Millisecond)
	close(emitEmptyProgress)
	waitForSSECondition(t, sseCh, func(ev SSEEvent) bool { return ev.Type == "agent_status" })
	clk.AdvanceAndWait(t, 0)

	clk.AdvanceAndWait(t, 300*time.Millisecond)
	eng.Wait()

	if !toolSurvivedModelTimeout.Load() {
		t.Fatalf("tool wait was prematurely killed at modelTimeout")
	}
	if claudeCalls.Load() != 1 || codexCalls.Load() != 0 {
		t.Fatalf("claudeCalls=%d codexCalls=%d, want 1 and 0", claudeCalls.Load(), codexCalls.Load())
	}
	if got := mustGetTopic(t, st, tp.ID); got.Status != store.TopicError {
		t.Fatalf("topic status = %q, want error", got.Status)
	}
	msgs := mustMessages(t, st, tp.ID)
	var sawErrMsg, sawDiscardNotice bool
	for _, m := range msgs {
		if m.SenderType == store.SenderAgent && m.Status == store.StatusError &&
			strings.Contains(m.ErrorText, "工具执行超时") && strings.Contains(m.ErrorText, "Read") {
			sawErrMsg = true
		}
		if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "@砚砚") && strings.Contains(m.Content, "未发出") {
			sawDiscardNotice = true
		}
	}
	if !sawErrMsg || !sawDiscardNotice {
		t.Fatalf("sawErrMsg=%v sawDiscardNotice=%v", sawErrMsg, sawDiscardNotice)
	}
}

func TestTurnStallWakeDetection(t *testing.T) {
	t.Parallel()

	t.Run("real event after wake clears grace window and completes", func(t *testing.T) {
		t.Parallel()
		clk := newFakeStallClock(time.Date(2026, 12, 24, 21, 0, 0, 0, time.UTC))
		resume := make(chan struct{})

		eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-wake-ok"})
			select {
			case <-resume:
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "唤醒后继续完成了"})
			case <-ctx.Done():
			}
		})
		eng.SetTurnStallConfigForTest(10*time.Minute, 30*time.Minute, 2*time.Minute, time.Minute, 10*time.Millisecond, clk.Now)

		tp := mustTopicTitle(t, st, "休眠唤醒后恢复")
		sseCh, unsub := eng.broker.Subscribe(tp.ID)
		defer unsub()
		mustPost(t, eng, tp.ID, "@claude 开始任务")
		waitForSSECondition(t, sseCh, func(ev SSEEvent) bool {
			data, _ := ev.Data.(map[string]any)
			return ev.Type == "agent_status" && data["lastEventAt"] != nil
		})
		clk.AdvanceAndWait(t, time.Second)

		// Simulate 11h sleep jump; watchdog must enter 2m grace instead of killing immediately.
		clk.AdvanceAndWait(t, 11*time.Hour)
		// Advance 1m (< 2m grace) and emit a real event: must clear wake deadline and succeed.
		clk.AdvanceAndWait(t, time.Minute)
		close(resume)
		eng.Wait()

		if got := mustGetTopic(t, st, tp.ID); got.Status != store.TopicIdle {
			t.Fatalf("topic status = %q, want idle", got.Status)
		}
		msgs := mustMessages(t, st, tp.ID)
		last := msgs[len(msgs)-1]
		if last.Status != store.StatusComplete || !strings.Contains(last.Content, "唤醒后继续完成了") {
			t.Fatalf("final msg status=%q content=%q", last.Status, last.Content)
		}
	})

	t.Run("silent after wake on model wait auto-resumes once", func(t *testing.T) {
		t.Parallel()
		clk := newFakeStallClock(time.Date(2026, 12, 24, 21, 0, 0, 0, time.UTC))
		var calls atomic.Int32

		eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			if calls.Add(1) == 1 {
				emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-wake-model"})
				emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: "休眠前进度"})
				<-ctx.Done()
				return
			}
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: req.SessionID})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "唤醒后自动续跑成功"})
		})
		eng.SetTurnStallConfigForTest(10*time.Minute, 30*time.Minute, 2*time.Minute, time.Minute, 10*time.Millisecond, clk.Now)

		tp := mustTopicTitle(t, st, "休眠唤醒等模型自动续跑")
		sseCh, unsub := eng.broker.Subscribe(tp.ID)
		defer unsub()
		mustPost(t, eng, tp.ID, "@claude 睡前任务")
		waitForSSECondition(t, sseCh, func(ev SSEEvent) bool {
			return ev.Type == "delta"
		})
		clk.AdvanceAndWait(t, time.Second)

		clk.AdvanceAndWait(t, 11*time.Hour)
		for range 3 {
			clk.AdvanceAndWait(t, 45*time.Second)
		}
		eng.Wait()

		if calls.Load() != 2 {
			t.Fatalf("calls=%d, want 2", calls.Load())
		}
		if got := mustGetTopic(t, st, tp.ID); got.Status != store.TopicIdle {
			t.Fatalf("topic status = %q, want idle", got.Status)
		}
	})

	t.Run("silent after wake during tool wait stops without retry", func(t *testing.T) {
		t.Parallel()
		clk := newFakeStallClock(time.Date(2026, 12, 24, 21, 0, 0, 0, time.UTC))
		var calls atomic.Int32

		eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			calls.Add(1)
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-wake-tool"})
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "b1", ToolName: "bash", ToolInput: `{"cmd":"make test"}`})
			<-ctx.Done()
		})
		eng.SetTurnStallConfigForTest(10*time.Minute, 30*time.Minute, 2*time.Minute, time.Minute, 10*time.Millisecond, clk.Now)

		tp := mustTopicTitle(t, st, "休眠唤醒工具无响应直接出错")
		sseCh, unsub := eng.broker.Subscribe(tp.ID)
		defer unsub()
		mustPost(t, eng, tp.ID, "@claude 跑个长命令")
		waitForSSECondition(t, sseCh, func(ev SSEEvent) bool {
			return ev.Type == "tool_event"
		})
		clk.AdvanceAndWait(t, time.Second)

		clk.AdvanceAndWait(t, 11*time.Hour)
		for range 3 {
			clk.AdvanceAndWait(t, 45*time.Second)
		}
		eng.Wait()

		if calls.Load() != 1 {
			t.Fatalf("expected no auto-retry for stalled tool after wake, got %d calls", calls.Load())
		}
		if got := mustGetTopic(t, st, tp.ID); got.Status != store.TopicError {
			t.Fatalf("topic status = %q, want error", got.Status)
		}
		msgs := mustMessages(t, st, tp.ID)
		last := msgs[len(msgs)-1]
		if last.Status != store.StatusError || !strings.Contains(last.ErrorText, "休眠唤醒后工具无响应") || !strings.Contains(last.ErrorText, "bash") {
			t.Fatalf("unexpected error msg: status=%q err=%q", last.Status, last.ErrorText)
		}
	})
}

func waitForSSECondition(t *testing.T, ch <-chan SSEEvent, match func(SSEEvent) bool) {
	t.Helper()
	timer := time.NewTimer(10 * time.Second)
	defer timer.Stop()
	for {
		select {
		case ev := <-ch:
			if match(ev) {
				return
			}
		case <-timer.C:
			t.Fatal("timed out waiting for expected SSE event")
		}
	}
}

func TestTurnStallCoordinatorNotice(t *testing.T) {
	t.Parallel()
	for _, tc := range []string{"same", "child", "ordinary"} {
		t.Run(tc, func(t *testing.T) {
			t.Parallel()
			var workers, notices atomic.Int32
			var parent store.Topic
			var db *store.Store
			eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				if req.AgentID == "claude" {
					if workers.Add(1) == 1 {
						<-ctx.Done()
						return
					}
					if _, err := db.SetTopicEndlessMode(ctx, parent.ID, false); err != nil {
						t.Error(err)
					}
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "worker-finished"})
					return
				}
				if req.Trigger != nil && req.Trigger.Channel == string(store.ChannelDM) {
					notices.Add(1)
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "coordinator-reply"})
			})
			eng.SetTurnStallConfigForTest(100*time.Millisecond, time.Second, time.Second, time.Second, 10*time.Millisecond, nil)
			db = st
			parent = mustTopic(t, st, store.Topic{Title: "parent", LeadAgentID: "codex", EndlessMode: tc != "ordinary"})
			worker := parent
			peer := ""
			if tc == "child" {
				worker = mustTopic(t, st, store.Topic{Title: "sub", IsSubtopic: true, SourceTopicID: parent.ID, ReturnTopicID: parent.ID, ReturnAgentID: "codex"})
				peer = worker.ID
			}
			mustPostWait(t, eng, worker.ID, "@claude run")
			var sent, replies int
			var finished bool
			for _, m := range mustMessages(t, st, parent.ID) {
				if m.Channel != store.ChannelDM {
					finished = finished || strings.Contains(m.Content, "worker-finished")
				} else if m.SenderType == store.SenderSystem && m.RecipientAgentID == "codex" && m.PeerTopicID == peer && (peer == "" || m.PeerDirection == store.PeerDirIn) {
					if m.SenderName == "" || !strings.Contains(formatMessageSpeakerForLocale(m, "codex", nil, "zh-CN"), "系统") {
						t.Error("missing system sender")
					}
					sent++
				} else if m.AgentID == "codex" && m.RecipientAgentID == "" && m.Content == "coordinator-reply" {
					replies++
				}
			}
			want := 1
			if tc == "ordinary" {
				want = 0
			}
			if !finished || workers.Load() != 2 || sent != want || replies != want || notices.Load() != int32(want) {
				t.Fatalf("finished=%v workers=%d sent=%d replies=%d notices=%d", finished, workers.Load(), sent, replies, notices.Load())
			}
		})
	}
}

func TestTurnActiveSubtopicCoordinatorCheckpoint(t *testing.T) {
	t.Parallel()
	for _, tc := range []string{"child", "ordinary-parent", "same", "paused-parent", "busy-parent", "queued-parent"} {
		t.Run(tc, func(t *testing.T) {
			t.Parallel()
			clk := newFakeStallClock(time.Now())
			release, noticed := make(chan struct{}), make(chan struct{}, 2)
			started := make(chan string, 4)
			var parent store.Topic
			var db *store.Store
			eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				isDM := req.Trigger != nil && req.Trigger.Channel == string(store.ChannelDM)
				if req.AgentID == "claude" || (req.AgentID == "codex" && (tc == "busy-parent" || tc == "queued-parent") && !isDM) {
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "working"})
					started <- req.AgentID
					select {
					case <-ctx.Done():
						t.Error("worker interrupted")
						return
					case <-release:
					}
					if _, err := db.SetTopicEndlessMode(ctx, parent.ID, false); err != nil {
						t.Error(err)
					}
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "worker-finished"})
				} else {
					if req.Trigger != nil && req.Trigger.Channel == string(store.ChannelDM) {
						noticed <- struct{}{}
					}
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ack"})
				}
			})
			db = st
			eng.SetTurnStallConfigForTest(0, 0, 0, 0, 10*time.Millisecond, clk.Now)
			eng.runtimeCfg.stallCfg.activeSubtopicCheckInterval = 30 * time.Minute
			parent = mustTopic(t, st, store.Topic{Title: "parent", LeadAgentID: "codex", EndlessMode: tc != "ordinary-parent"})
			if tc == "paused-parent" {
				if _, err := st.SetTopicQueuePaused(context.Background(), parent.ID, true, "manual"); err != nil {
					t.Fatal(err)
				}
			}
			if tc == "busy-parent" || tc == "queued-parent" {
				mustPost(t, eng, parent.ID, "@codex run")
				waitSignal(t, started, "parent worker")
			}
			worker := parent
			if tc != "same" {
				worker = mustTopic(t, st, store.Topic{Title: "sub", IsSubtopic: true, SourceTopicID: parent.ID, ReturnTopicID: parent.ID, ReturnAgentID: "codex"})
			}
			mustPost(t, eng, worker.ID, "@claude run")
			if tc == "busy-parent" {
				waitSignal(t, started, "parent claude worker")
			} else if tc == "queued-parent" {
				waitSignal(t, started, "worker claude")
				sysEntry(t, st, parent.ID, "待合批回传", "目标", "codex", 0)
			} else {
				waitSignal(t, clk.readCh, "worker clock")
			}
			clk.AdvanceAndWait(t, 30*time.Minute+7*time.Second)
			clk.AdvanceAndWait(t, 0) // Let the ticker observe the same instant after the worker event.
			if tc == "child" {
				waitSignal(t, noticed, "checkpoint while worker is still running")
			}
			if tc == "busy-parent" || tc == "queued-parent" {
				waitUntil(t, time.Second, func() bool {
					for _, m := range mustMessages(t, st, parent.ID) {
						if m.Channel == store.ChannelDM && m.SenderType == store.SenderSystem {
							return true
						}
					}
					return false
				}, "checkpoint DM")
				if len(noticed) != 0 {
					t.Fatalf("unexpected wakeups: %d", len(noticed))
				}
			}
			close(release)
			eng.Wait()
			finished, count := false, 0
			for _, m := range mustMessages(t, st, parent.ID) {
				if m.Channel != store.ChannelDM {
					finished = finished || strings.Contains(m.Content, "worker-finished")
				} else if m.SenderType == store.SenderSystem {
					count++
					if m.PeerTopicID != worker.ID || m.RecipientAgentID != "codex" || !strings.Contains(m.Content, "peer peek "+worker.ID) ||
						!strings.Contains(m.Content, "已满 30 分钟") || strings.Contains(m.Content, "秒") {
						t.Errorf("bad checkpoint: %+v", m)
					}
				}
			}
			if (tc != "paused-parent" && !finished) || count > 1 || (count == 1) != (tc == "child" || tc == "busy-parent" || tc == "queued-parent") || ((tc == "busy-parent" || tc == "queued-parent") && len(noticed) != 0) {
				t.Fatalf("finished=%v notices=%d", finished, count)
			}
		})
	}
}

func TestCLIRetryAbortsOnHardQuotaOrLongDelayAndFailsOver(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name           string
		retryEv        runtime.Event
		wantAborted    bool
		wantFailover   bool
		wantModelCalls []string
	}{
		{
			name: "hard daily quota retry aborts immediately and fails over",
			retryEv: runtime.Event{
				Kind:         runtime.EventRetry,
				RetryPhase:   "start",
				RetryAttempt: 2,
				Err:          `[Session Error] {"error":{"message":"429 Token消耗过快，已达到每日Token上限(TPD)"}}`,
			},
			wantAborted:    true,
			wantFailover:   true,
			wantModelCalls: []string{"model-a", "model-b"},
		},
		{
			name: "long rate-limit sleep delay aborts immediately and fails over",
			retryEv: runtime.Event{
				Kind:         runtime.EventRetry,
				RetryPhase:   "start",
				RetryAttempt: 11,
				RetryDelayMS: 54655008,
				Err:          `HTTP 429 Too Many Requests`,
			},
			wantAborted:    true,
			wantFailover:   true,
			wantModelCalls: []string{"model-a", "model-b"},
		},
		{
			name: "short transient retry is not aborted and recovers on same route",
			retryEv: runtime.Event{
				Kind:         runtime.EventRetry,
				RetryPhase:   "start",
				RetryAttempt: 1,
				RetryDelayMS: 1000,
				Err:          `HTTP 502 Bad Gateway`,
			},
			wantAborted:    false,
			wantFailover:   false,
			wantModelCalls: []string{"model-a"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var mu sync.Mutex
			var models []string
			var firstCanceled atomic.Bool
			var failoverCalls atomic.Int32

			eng, st := setupEngineWithSelf(t, func(_ *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				mu.Lock()
				models = append(models, req.Model)
				mu.Unlock()
				emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.Model, Model: req.Model})
				if req.Model == "model-a" {
					emit(tc.retryEv)
					if tc.wantAborted {
						<-ctx.Done()
						firstCanceled.Store(true)
						emit(runtime.Event{Kind: runtime.EventError, Err: "已取消执行"})
						return
					}
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "recovered on model-a"})
					return
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok from " + req.Model})
			}, store.Agent{
				ID: "claude", Name: "Claude", DisplayName: "克劳德", Adapter: "mock", Available: true,
				Routes: []store.AgentRoute{
					{Adapter: "mock", Model: "model-a"},
					{Adapter: "mock", Model: "model-b"},
				},
			})
			eng.SetOnQuotaExhaustedHook(func(_ context.Context, req TurnBindingRequest) (TurnAccountBinding, bool) {
				failoverCalls.Add(1)
				next := req.Agent.EffectiveRoutes()[1]
				return TurnAccountBinding{Route: &next, RouteIndex: 1, ResetSession: true}, true
			})

			tp := mustTopicTitle(t, st, tc.name)
			mustPostWait(t, eng, tp.ID, "@claude 开始")

			mu.Lock()
			gotModels := append([]string(nil), models...)
			mu.Unlock()
			if strings.Join(gotModels, ",") != strings.Join(tc.wantModelCalls, ",") {
				t.Fatalf("models = %v, want %v", gotModels, tc.wantModelCalls)
			}
			if firstCanceled.Load() != tc.wantAborted {
				t.Fatalf("firstCanceled = %v, want %v", firstCanceled.Load(), tc.wantAborted)
			}
			if (failoverCalls.Load() > 0) != tc.wantFailover {
				t.Fatalf("failoverCalls = %d, wantFailover = %v", failoverCalls.Load(), tc.wantFailover)
			}
			if got := mustGetTopic(t, st, tp.ID); got.Status != store.TopicIdle {
				t.Fatalf("topic status = %q, want idle", got.Status)
			}
		})
	}
}

type stallTerminalErrRunner struct {
	fn func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event))
}

type stallTerminalHandle struct{ ch <-chan runtime.Event }

func (h stallTerminalHandle) Events() <-chan runtime.Event { return h.ch }
func (h stallTerminalHandle) Steer(context.Context, string, ...runtime.Attachment) error {
	return runtime.ErrSteerUnsupported
}

func (r stallTerminalErrRunner) Run(ctx context.Context, req runtime.RunRequest) (runtime.RunHandle, error) {
	ch := make(chan runtime.Event, 16)
	go func() {
		defer close(ch)
		r.fn(ctx, req, func(ev runtime.Event) { ch <- ev })
		ch <- runtime.Event{Kind: runtime.EventDone}
	}()
	return stallTerminalHandle{ch: ch}, nil
}

func TestTurnStallWithUnderlyingQuotaErrorFailsOverInsteadOfSameRouteRetry(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name       string
		routes     []store.AgentRoute
		wantModels string
		wantStatus store.TopicStatus
	}{
		{
			name: "multi-route fails over without same-route stall_retry",
			routes: []store.AgentRoute{
				{Adapter: "mock", Model: "model-a"},
				{Adapter: "mock", Model: "model-b"},
			},
			wantModels: "model-a,model-b",
			wantStatus: store.TopicIdle,
		},
		{
			name:       "single-route fails immediately with quota error",
			routes:     []store.AgentRoute{{Adapter: "mock", Model: "model-a"}},
			wantModels: "model-a",
			wantStatus: store.TopicError,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var mu sync.Mutex
			var models []string
			st := openTestStore(t, "")
			reg := runtime.NewDefaultRegistry()
			reg.Register("mock", stallTerminalErrRunner{fn: func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				mu.Lock()
				models = append(models, req.Model)
				mu.Unlock()
				emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.Model, Model: req.Model})
				if req.Model == "model-a" {
					<-ctx.Done()
					emit(runtime.Event{Kind: runtime.EventError, Err: `[Session Error] {"error":{"message":"429 每日Token上限(TPD)"}}`})
					return
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok from " + req.Model})
			}})
			if _, err := st.CreateAgent(context.Background(), store.Agent{
				ID: "claude", Name: "Claude", DisplayName: "克劳德", Adapter: "mock", Available: true, Routes: tc.routes,
			}); err != nil {
				t.Fatal(err)
			}
			eng := New(st, reg)
			cleanupEngine(t, eng)
			eng.SetTurnStallConfigForTest(40*time.Millisecond, 300*time.Millisecond, 100*time.Millisecond, time.Second, 10*time.Millisecond, nil)
			if len(tc.routes) > 1 {
				eng.SetOnQuotaExhaustedHook(func(_ context.Context, req TurnBindingRequest) (TurnAccountBinding, bool) {
					next := req.Agent.EffectiveRoutes()[1]
					return TurnAccountBinding{Route: &next, RouteIndex: 1, ResetSession: true}, true
				})
			}

			tp := mustTopicTitle(t, st, tc.name)
			mustPostWait(t, eng, tp.ID, "@claude 开始")

			mu.Lock()
			got := strings.Join(models, ",")
			mu.Unlock()
			if got != tc.wantModels {
				t.Fatalf("models = %q, want %q", got, tc.wantModels)
			}
			if status := mustGetTopic(t, st, tp.ID).Status; status != tc.wantStatus {
				t.Fatalf("topic status = %q, want %q", status, tc.wantStatus)
			}
			if tc.wantStatus == store.TopicError {
				msgs := mustMessages(t, st, tp.ID)
				if last := msgs[len(msgs)-1]; last.Status != store.StatusError || !strings.Contains(last.ErrorText, "配额或额度已用尽") {
					t.Fatalf("unexpected final msg: status=%q err=%q", last.Status, last.ErrorText)
				}
			}
		})
	}
}

func TestStallWatchdogRespectsScheduledWaitAfterModelMoved(t *testing.T) {
	t.Parallel()

	t.Run("one_shot_timer_survives_model_and_tool_timeouts_until_due_plus_grace", func(t *testing.T) {
		t.Parallel()
		base := time.Date(2027, 1, 2, 10, 0, 0, 0, time.UTC)
		now := base
		cfg := turnStallConfig{
			modelTimeout:  10 * time.Minute,
			toolTimeout:   30 * time.Minute,
			wakeGrace:     2 * time.Minute,
			wakeJump:      60 * time.Second,
			checkInterval: 15 * time.Second,
			now:           func() time.Time { return now },
		}
		wd := newTurnStallWatchdog(cfg)
		st := &attemptStreamState{
			toolSpans: map[string]*activeToolSpan{
				"call-sched": {startedAt: base, modelMoved: true}, // model already emitted summary text
			},
			toolUses: map[string]toolUseRecord{
				"call-sched": {name: "Run schedule", input: `{"DurationSeconds":2100,"Prompt":"check job"}`},
			},
		}
		tr := &turnRunner{task: queuedTask{topicID: "t1"}, agent: store.Agent{ID: "antigravity", Adapter: "antigravity"}}

		// Advance in 15s ticks through 10m (model timeout), 30m (tool timeout), and 44m (< 35m+10m grace).
		for step := 1; step <= 44*4; step++ {
			now = base.Add(time.Duration(step) * 15 * time.Second)
			if got := tr.checkStallTick(wd, st, 0); got != nil {
				t.Fatalf("unexpected stall at %v: %+v", now.Sub(base), got)
			}
		}
		// At 45m (35m DurationSeconds + 10m grace), an unclosed broken timer must still be caught as tool stall.
		now = base.Add(45 * time.Minute)
		got := tr.checkStallTick(wd, st, 0)
		if got == nil || !got.toolPending || got.toolName != "Run schedule" {
			t.Fatalf("expected tool stall at 45m, got %+v", got)
		}
	})

	t.Run("sleep_mid_timer_preserves_wake_grace_after_due", func(t *testing.T) {
		t.Parallel()
		base := time.Date(2027, 1, 2, 10, 0, 0, 0, time.UTC)
		now := base
		wd := newTurnStallWatchdog(turnStallConfig{
			modelTimeout: 10 * time.Minute, toolTimeout: 30 * time.Minute,
			wakeGrace: 2 * time.Minute, wakeJump: 60 * time.Second, checkInterval: 15 * time.Second,
			now: func() time.Time { return now },
		})
		st := &attemptStreamState{
			toolSpans: map[string]*activeToolSpan{"s1": {startedAt: base, modelMoved: true}},
			toolUses:  map[string]toolUseRecord{"s1": {name: "Run schedule", input: `{"DurationSeconds":2100}`}},
		}
		tr := &turnRunner{task: queuedTask{topicID: "t1"}, agent: store.Agent{ID: "antigravity", Adapter: "antigravity"}}

		// Tick cleanly to 10:10, then simulate a 5m laptop sleep jump to 10:15.
		for step := 1; step <= 40; step++ {
			now = base.Add(time.Duration(step) * 15 * time.Second)
			if got := tr.checkStallTick(wd, st, 0); got != nil {
				t.Fatalf("unexpected stall before sleep at %v: %+v", now.Sub(base), got)
			}
		}
		now = base.Add(15 * time.Minute)
		if got := tr.checkStallTick(wd, st, 0); got != nil {
			t.Fatalf("sleep wake detection tick must not stall: %+v", got)
		}
		// Advance to 35m00s (due) and 36m45s (inside wakeGrace after due) -> must NOT stall yet.
		for step := 61; step <= 36*4+3; step++ {
			now = base.Add(time.Duration(step) * 15 * time.Second)
			if got := tr.checkStallTick(wd, st, 0); got != nil {
				t.Fatalf("must preserve wakeGrace after scheduled due time, stalled at %v: %+v", now.Sub(base), got)
			}
		}
		// At 37m00s (35m due + 2m wakeGrace), catch unclosed broken timer.
		now = base.Add(37 * time.Minute)
		if got := tr.checkStallTick(wd, st, 0); got == nil || !got.toolPending || !got.afterWake {
			t.Fatalf("expected afterWake tool stall at 37m, got %+v", got)
		}
	})

	t.Run("recent_real_activity_prevents_stall_past_due_plus_grace", func(t *testing.T) {
		t.Parallel()
		base := time.Date(2027, 1, 2, 10, 0, 0, 0, time.UTC)
		now := base
		wd := newTurnStallWatchdog(turnStallConfig{
			modelTimeout: 10 * time.Minute, toolTimeout: 30 * time.Minute,
			checkInterval: 15 * time.Second, now: func() time.Time { return now },
		})
		st := &attemptStreamState{
			toolSpans: map[string]*activeToolSpan{"s1": {startedAt: base, modelMoved: true}},
			toolUses:  map[string]toolUseRecord{"s1": {name: "Run schedule", input: `{"DurationSeconds":60}`}},
		}
		tr := &turnRunner{task: queuedTask{topicID: "t1"}, agent: store.Agent{ID: "antigravity", Adapter: "antigravity"}}

		// Real model activity arrives at 10m45s (just before 1m due + 10m grace).
		now = base.Add(10*time.Minute + 45*time.Second)
		wd.onEvent(true)
		now = base.Add(11 * time.Minute) // only 15s since real activity
		if got := tr.checkStallTick(wd, st, 0); got != nil {
			t.Fatalf("must not stall 15s after real activity, got %+v", got)
		}
		// Stalls only once a full grace window elapses after the last real activity.
		now = base.Add(20*time.Minute + 45*time.Second)
		if got := tr.checkStallTick(wd, st, 0); got == nil || !got.toolPending {
			t.Fatalf("expected stall 10m after last real activity, got %+v", got)
		}
	})

	t.Run("cron_schedule_never_stalls", func(t *testing.T) {
		t.Parallel()
		base := time.Date(2027, 1, 2, 10, 0, 0, 0, time.UTC)
		now := base
		wd := newTurnStallWatchdog(turnStallConfig{
			modelTimeout: 10 * time.Minute, toolTimeout: 30 * time.Minute,
			checkInterval: 15 * time.Second, now: func() time.Time { return now },
		})
		st := &attemptStreamState{
			toolSpans: map[string]*activeToolSpan{"c1": {startedAt: base, modelMoved: true}},
			toolUses:  map[string]toolUseRecord{"c1": {name: "Run schedule", input: `{"CronExpression":"*/15 * * * *","Prompt":"patrol"}`}},
		}
		tr := &turnRunner{task: queuedTask{topicID: "t1"}, agent: store.Agent{ID: "antigravity", Adapter: "antigravity"}}
		now = base.Add(2 * time.Hour)
		if got := tr.checkStallTick(wd, st, 0); got != nil {
			t.Fatalf("cron schedule must not trigger stall, got %+v", got)
		}
	})

	t.Run("e2e_engine_completes_after_scheduled_wait_exceeds_model_timeout", func(t *testing.T) {
		t.Parallel()
		st := openTestStore(t, "")
		reg := runtime.NewDefaultRegistry()
		reg.Register("mock", &runtime.MockRunner{Handler: func(ctx context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-sched"})
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "s1", ToolName: "Run schedule", ToolInput: `{"DurationSeconds":0.25,"Prompt":"wake"}`})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已挂定时等待…"})
			select {
			case <-time.After(220 * time.Millisecond):
			case <-ctx.Done():
				return
			}
			emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "s1", ToolName: "Run schedule", ToolStatus: "ok"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "\n定时唤醒完成"})
		}})
		if _, err := st.CreateAgent(context.Background(), store.Agent{
			ID: "antigravity", Name: "antigravity", DisplayName: "斑斑", Adapter: "mock", Available: true,
		}); err != nil {
			t.Fatal(err)
		}
		eng := New(st, reg)
		cleanupEngine(t, eng)
		eng.SetTurnStallConfigForTest(60*time.Millisecond, 120*time.Millisecond, 100*time.Millisecond, time.Second, 15*time.Millisecond, nil)

		tp := mustTopicTitle(t, st, "schedule-wait-e2e")
		mustPostWait(t, eng, tp.ID, "@antigravity 定时巡检")

		if got := mustGetTopic(t, st, tp.ID).Status; got != store.TopicIdle {
			t.Fatalf("expected topic idle after scheduled wait completed, got %s", got)
		}
		msgs := mustMessages(t, st, tp.ID)
		last := msgs[len(msgs)-1]
		if last.Status != store.StatusComplete || !strings.Contains(last.Content, "定时唤醒完成") {
			t.Fatalf("unexpected final message: status=%s content=%q err=%q", last.Status, last.Content, last.ErrorText)
		}
	})
}
