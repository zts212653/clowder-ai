package engine

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type controlledSteerRunner struct {
	started     chan struct{}
	release     chan struct{}
	releaseOnce sync.Once
	initialText string
	steerFn     func(ctx context.Context, text string) error

	mu         sync.Mutex
	steerCalls int
	steerTexts []string
	runCalls   int
	prompts    []string
}

func newControlledSteerRunner(steerFn func(ctx context.Context, text string) error) *controlledSteerRunner {
	return &controlledSteerRunner{
		started: make(chan struct{}, 16),
		release: make(chan struct{}),
		steerFn: steerFn,
	}
}

func (r *controlledSteerRunner) Release() {
	r.releaseOnce.Do(func() { close(r.release) })
}

func (r *controlledSteerRunner) Run(ctx context.Context, req runtime.RunRequest) (runtime.RunHandle, error) {
	r.mu.Lock()
	r.runCalls++
	r.prompts = append(r.prompts, req.Prompt)
	r.mu.Unlock()
	ch := make(chan runtime.Event, 8)
	go func() {
		defer close(ch)
		select {
		case r.started <- struct{}{}:
		default:
		}
		if r.initialText != "" {
			ch <- runtime.Event{Kind: runtime.EventTextDelta, Text: r.initialText}
		}
		select {
		case <-r.release:
		case <-ctx.Done():
			ch <- runtime.Event{Kind: runtime.EventDone}
			return
		}
		ch <- runtime.Event{Kind: runtime.EventTextDelta, Text: "done"}
		ch <- runtime.Event{Kind: runtime.EventDone}
	}()
	return &controlledSteerHandle{owner: r, events: ch}, nil
}

func (r *controlledSteerRunner) SteerCalls() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.steerCalls
}

func (r *controlledSteerRunner) SteerTexts() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.steerTexts...)
}

func (r *controlledSteerRunner) RunCalls() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.runCalls
}

func (r *controlledSteerRunner) Prompts() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.prompts...)
}

type controlledSteerHandle struct {
	owner  *controlledSteerRunner
	events chan runtime.Event
}

func (h *controlledSteerHandle) Events() <-chan runtime.Event { return h.events }

func (h *controlledSteerHandle) Steer(ctx context.Context, text string, _ ...runtime.Attachment) error {
	h.owner.mu.Lock()
	h.owner.steerCalls++
	h.owner.steerTexts = append(h.owner.steerTexts, text)
	h.owner.mu.Unlock()
	if h.owner.steerFn != nil {
		return h.owner.steerFn(ctx, text)
	}
	return nil
}

func staticReplyHandler(text string) func(context.Context, runtime.RunRequest, func(runtime.Event)) {
	return func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: text})
	}
}

func setupControlledReturnEngine(t *testing.T, runner *controlledSteerRunner, staticText string) (*Engine, *store.Store) {
	t.Helper()
	st := openTestStore(t, "")
	seedAgents(t, st,
		store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "ctrl-steer", Aliases: []string{"claude"}, Available: true},
		store.Agent{ID: "codex", Name: "codex", DisplayName: "Codex", Adapter: "mock-static", Aliases: []string{"codex"}, Available: true},
		store.Agent{ID: "gemini", Name: "gemini", DisplayName: "Gemini", Adapter: "mock-static", Aliases: []string{"gemini"}, Available: true},
	)
	staticMock := runtime.NewMockRunner()
	staticMock.Handler = staticReplyHandler(staticText)
	reg := runtime.NewDefaultRegistry()
	reg.Register("ctrl-steer", runner)
	reg.Register("mock-static", staticMock)
	eng := New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:0", "clowder", "")
	eng.SetTransientRetryDelays(nil)
	eng.SetPlannedRestartStagger(0)
	t.Cleanup(func() { eng.Wait() })
	return eng, st
}

func countSenderMessages(msgs []store.Message, senderType store.SenderType) []store.Message {
	var out []store.Message
	for _, m := range msgs {
		if m.SenderType == senderType {
			out = append(out, m)
		}
	}
	return out
}

func TestSpawnReturnLiveSteerOnActivePublicTurn(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name        string
		initialText string
		subTargets  []string
	}{
		{name: "empty_placeholder", subTargets: []string{"codex"}},
		{name: "active_streaming_two_returns", initialText: "正在持续分析主任务…", subTargets: []string{"codex", "gemini"}},
	}
	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx := context.Background()
			runner := newControlledSteerRunner(nil)
			runner.initialText = tc.initialText
			t.Cleanup(runner.Release)
			eng, st := setupControlledReturnEngine(t, runner, "子任务最终结论：全绿")

			src := mustTopic(t, st, store.Topic{Title: "实时直达源话题-" + tc.name, LeadAgentID: "claude"})
			mustPost(t, eng, src.ID, "@claude 先跑长任务")
			waitSignal(t, runner.started, "timed out waiting for claude public turn")
			if tc.initialText != "" {
				waitUntil(t, 5*time.Second, func() bool {
					msgs := mustMessages(t, st, src.ID)
					eng.HydrateStreamingMessages(src.ID, msgs)
					for _, m := range msgs {
						if m.SenderType == store.SenderAgent && m.AgentID == "claude" && m.Content != "" {
							return true
						}
					}
					return false
				}, "initial streaming content buffered")
			}

			subIDs := make([]string, 0, len(tc.subTargets))
			for i, target := range tc.subTargets {
				sub := mustSpawn(t, eng, SpawnSubtopicRequest{
					SourceTopicID: src.ID, Title: "子任务" + target, Targets: []string{target},
					ThenNotify: "claude", Prompt: "完成子任务", FromAgent: true, FromAgentID: "claude",
				}).Topic
				subIDs = append(subIDs, sub.ID)
				wantCount := i + 1
				waitUntil(t, 10*time.Second, func() bool {
					return runner.SteerCalls() == wantCount && len(countSenderMessages(mustMessages(t, st, src.ID), store.SenderSystem)) == wantCount
				}, "live steer call and persisted receipt")
			}

			payload := runner.SteerTexts()[0]
			if !strings.Contains(payload, "[子话题回传]") || strings.Contains(payload, "人类中途补充") {
				t.Fatalf("expected dedicated subtopic-return template, got %q", payload)
			}
			if !strings.Contains(payload, subIDs[0]) || !strings.Contains(payload, "子任务最终结论：全绿") || !strings.Contains(payload, "[明确交接目标]") {
				t.Fatalf("steer payload missing link/summary/goal: %q", payload)
			}
			if tc.initialText != "" {
				// Degraded direct receipt (unavailable return target) while claude is still streaming also anchors above claude.
				if _, err := eng.deliverSpawnReturn(ctx, src.ID, "missing-agent", "子话题 [降级](clowder://topic/deg) 已完成收口：\n\n摘要", "", "降级回传", false); err != nil {
					t.Fatalf("degraded deliverSpawnReturn: %v", err)
				}
			}
			beforeSys := countSenderMessages(mustMessages(t, st, src.ID), store.SenderSystem)
			runner.Release()
			eng.Wait()

			srcMsgs := mustMessages(t, st, src.ID)
			sysMsgs := countSenderMessages(srcMsgs, store.SenderSystem)
			wantSys := len(subIDs)
			if tc.initialText != "" {
				wantSys++
			}
			if len(sysMsgs) != wantSys {
				t.Fatalf("expected %d system return messages, got %d: %+v", wantSys, len(sysMsgs), srcMsgs)
			}
			var claudeMsgs []store.Message
			for _, m := range srcMsgs {
				if m.SenderType == store.SenderAgent && m.AgentID == "claude" {
					claudeMsgs = append(claudeMsgs, m)
				}
			}
			if len(claudeMsgs) != 1 {
				t.Fatalf("expected unsplit single claude reply segment, got %d: %+v", len(claudeMsgs), srcMsgs)
			}
			for i, receipt := range sysMsgs {
				if i < len(subIDs) {
					if !strings.Contains(receipt.Content, "clowder://topic/"+subIDs[i]) || !strings.Contains(receipt.RoutingNote, "已实时注入给 Claude") {
						t.Fatalf("unexpected live receipt[%d]: %+v", i, receipt)
					}
					if seen, err := st.ListSeenMessageIDs(ctx, src.ID, "claude"); err != nil || !seen[receipt.ID] {
						t.Fatalf("expected receipt[%d] marked seen by claude, seen=%v err=%v", i, seen, err)
					}
				}
				if receipt.EventMeta == nil || receipt.EventMeta.EventType != SubtopicReturnEventType || receipt.EventMeta.ExternalID != claudeMsgs[0].ID {
					t.Fatalf("expected receipt[%d] anchored to reply %s, got %+v", i, claudeMsgs[0].ID, receipt.EventMeta)
				}
				if !receipt.CreatedAt.Equal(beforeSys[i].CreatedAt) {
					t.Fatalf("expected receipt[%d] timestamp preserved", i)
				}
			}
			if tc.initialText == "" && sysMsgs[0].Seq > claudeMsgs[0].Seq {
				t.Fatalf("expected receipt before promoted reply, receipt seq=%d reply seq=%d", sysMsgs[0].Seq, claudeMsgs[0].Seq)
			}
			if seen, err := st.ListSeenMessageIDs(ctx, src.ID, "codex"); err != nil || seen[sysMsgs[0].ID] {
				t.Fatalf("expected receipt not marked seen by codex, seen=%v err=%v", seen, err)
			}
			if qs, err := st.GetTopicQueueState(ctx, src.ID); err != nil || len(qs.Items) != 0 {
				t.Fatalf("expected empty queue after live steer, got %+v err=%v", qs, err)
			}
			if runner.RunCalls() != 1 {
				t.Fatalf("expected live steer to stay in the same turn (1 run), got %d", runner.RunCalls())
			}
		})
	}
}

func TestSpawnReturnSkipsLiveSteerDuringDMTurn(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	runner := newControlledSteerRunner(nil)
	eng, st := setupControlledReturnEngine(t, runner, "子任务已完成")

	src := mustTopic(t, st, store.Topic{Title: "私聊回合源话题", LeadAgentID: "claude"})
	if _, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID: src.ID, FromAgentID: "codex", ToAgentID: "claude", Content: "私聊协调一下",
	}); err != nil {
		t.Fatalf("SendPeerDM: %v", err)
	}
	waitSignal(t, runner.started, "timed out waiting for claude DM turn")
	_, ch, active := eng.ActiveTurnInfo(src.ID, "claude")
	if !active || ch != store.ChannelDM {
		t.Fatalf("expected active DM turn, got active=%v channel=%q", active, ch)
	}

	sub := mustSpawn(t, eng, SpawnSubtopicRequest{
		SourceTopicID: src.ID, Title: "子任务DM", Targets: []string{"gemini"},
		ThenNotify: "claude", Prompt: "完成子任务DM", FromAgent: true, FromAgentID: "claude",
	}).Topic
	waitUntil(t, 5*time.Second, func() bool {
		qs, err := st.GetTopicQueueState(ctx, src.ID)
		return err == nil && len(qs.Items) == 1
	}, "return queued behind DM turn")
	if runner.SteerCalls() != 0 {
		t.Fatalf("live steer must not inject into a DM turn, calls=%d", runner.SteerCalls())
	}
	if sysMsgs := countSenderMessages(mustMessages(t, st, src.ID), store.SenderSystem); len(sysMsgs) != 0 {
		t.Fatalf("return must not materialize before delivery, got %+v", sysMsgs)
	}

	close(runner.release)
	waitUntil(t, 5*time.Second, func() bool {
		qs, err := st.GetTopicQueueState(ctx, src.ID)
		return err == nil && len(qs.Items) == 0 && len(eng.ActiveAgents(src.ID)) == 0 && runner.RunCalls() >= 2
	}, "queued return drained after DM turn")
	eng.Wait()

	if runner.SteerCalls() != 0 {
		t.Fatalf("expected no steer for DM/queued path, calls=%d", runner.SteerCalls())
	}
	sysMsgs := countSenderMessages(mustMessages(t, st, src.ID), store.SenderSystem)
	if len(sysMsgs) != 1 || !strings.Contains(sysMsgs[0].Content, "clowder://topic/"+sub.ID) {
		t.Fatalf("expected 1 materialized system return after DM turn, got %+v", sysMsgs)
	}
}

func TestSpawnReturnSkipsLiveSteerWhenQueuePaused(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	runner := newControlledSteerRunner(nil)
	eng, st := setupControlledReturnEngine(t, runner, "子任务已完成")

	src := mustTopic(t, st, store.Topic{Title: "暂停源话题", LeadAgentID: "claude"})
	mustPost(t, eng, src.ID, "@claude 先跑长任务")
	waitSignal(t, runner.started, "timed out waiting for claude public turn")
	if _, err := eng.SetTopicQueuePaused(ctx, src.ID, true, "手动暂停"); err != nil {
		t.Fatalf("pause queue: %v", err)
	}
	sub := mustSpawn(t, eng, SpawnSubtopicRequest{
		SourceTopicID: src.ID, Title: "子任务暂停", Targets: []string{"codex"},
		ThenNotify: "claude", Prompt: "完成暂停子任务", FromAgent: true, FromAgentID: "claude",
	}).Topic
	waitUntil(t, 5*time.Second, func() bool {
		qs, err := st.GetTopicQueueState(ctx, src.ID)
		return err == nil && qs.Paused && len(qs.Items) == 1
	}, "paused return queued")
	if runner.SteerCalls() != 0 {
		t.Fatalf("paused queue must not be bypassed by live steer, calls=%d", runner.SteerCalls())
	}
	if sysMsgs := countSenderMessages(mustMessages(t, st, src.ID), store.SenderSystem); len(sysMsgs) != 0 {
		t.Fatalf("paused return must not pre-persist a system message, got %+v", sysMsgs)
	}

	close(runner.release)
	waitUntil(t, 5*time.Second, func() bool { return len(eng.ActiveAgents(src.ID)) == 0 }, "claude turn stopped")
	qs, err := st.GetTopicQueueState(ctx, src.ID)
	if err != nil || !qs.Paused || len(qs.Items) != 1 {
		t.Fatalf("paused queue must stay intact after turn ended, got %+v err=%v", qs, err)
	}
	if runner.RunCalls() != 1 {
		t.Fatalf("paused queue must not wake claude again, runs=%d", runner.RunCalls())
	}

	if _, err := eng.SetTopicQueuePaused(ctx, src.ID, false, ""); err != nil {
		t.Fatalf("resume queue: %v", err)
	}
	waitUntil(t, 5*time.Second, func() bool {
		qs, err := st.GetTopicQueueState(ctx, src.ID)
		return err == nil && len(qs.Items) == 0 && runner.RunCalls() >= 2 && len(eng.ActiveAgents(src.ID)) == 0
	}, "paused return drained after resume")
	eng.Wait()
	sysMsgs := countSenderMessages(mustMessages(t, st, src.ID), store.SenderSystem)
	if len(sysMsgs) != 1 || !strings.Contains(sysMsgs[0].Content, "clowder://topic/"+sub.ID) {
		t.Fatalf("expected 1 system return after resume, got %+v", sysMsgs)
	}
}

func TestSpawnReturnSkipsLiveSteerBehindEarlierPendingItem(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	runner := newControlledSteerRunner(nil)
	eng, st := setupControlledReturnEngine(t, runner, "子任务已完成")

	src := mustTopic(t, st, store.Topic{Title: "先来后到源话题", LeadAgentID: "claude"})
	mustPost(t, eng, src.ID, "@claude 先跑长任务")
	waitSignal(t, runner.started, "timed out waiting for claude public turn")
	if _, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID: src.ID, SourceType: store.QueueSourceUser, Content: "更早的待办任务",
		PendingTargets: []string{"claude"}, Mode: string(ModeExecute),
		CreatedAt: time.Now().UTC().Add(-time.Minute),
	}); err != nil {
		t.Fatalf("enqueue earlier item: %v", err)
	}

	sub := mustSpawn(t, eng, SpawnSubtopicRequest{
		SourceTopicID: src.ID, Title: "子任务保序", Targets: []string{"codex"},
		ThenNotify: "claude", Prompt: "完成保序子任务", FromAgent: true, FromAgentID: "claude",
	}).Topic
	waitUntil(t, 5*time.Second, func() bool {
		qs, err := st.GetTopicQueueState(ctx, src.ID)
		return err == nil && len(qs.Items) == 2
	}, "return queued after earlier pending item")
	if runner.SteerCalls() != 0 {
		t.Fatalf("earlier pending item must block live steer (FIFO), calls=%d", runner.SteerCalls())
	}
	qs, _ := st.GetTopicQueueState(ctx, src.ID)
	if len(qs.Items) != 2 || !strings.Contains(qs.Items[0].Content, "更早的待办任务") {
		t.Fatalf("expected earlier pending item first, got %+v", qs.Items)
	}

	close(runner.release)
	waitUntil(t, 20*time.Second, func() bool {
		qs, err := st.GetTopicQueueState(ctx, src.ID)
		return err == nil && len(qs.Items) == 0 && runner.RunCalls() >= 3 && len(eng.ActiveAgents(src.ID)) == 0
	}, "FIFO queue drained")
	eng.Wait()
	prompts := runner.Prompts()
	if len(prompts) != 3 || !strings.Contains(prompts[1], "更早的待办任务") || !strings.Contains(prompts[2], "clowder://topic/"+sub.ID) {
		t.Fatalf("expected FIFO prompts [long, earlier, return], got %d prompts", len(prompts))
	}
	sysMsgs := countSenderMessages(mustMessages(t, st, src.ID), store.SenderSystem)
	if len(sysMsgs) != 1 || !strings.Contains(sysMsgs[0].Content, "clowder://topic/"+sub.ID) {
		t.Fatalf("expected 1 system return after FIFO drain, got %+v", sysMsgs)
	}
}

func TestSpawnReturnSteerFailureFallsBackWithoutPreMaterializing(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name    string
		steerFn func(ctx context.Context, text string) error
	}{
		{"unsupported", func(context.Context, string) error { return runtime.ErrSteerUnsupported }},
		{"error", func(context.Context, string) error { return errors.New("steer transport boom") }},
		{"timeout", func(context.Context, string) error { return context.DeadlineExceeded }},
		{"closed", func(context.Context, string) error { return runtime.ErrSteerClosed }},
	}
	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx := context.Background()
			runner := newControlledSteerRunner(tc.steerFn)
			eng, st := setupControlledReturnEngine(t, runner, "子任务已完成")

			src := mustTopic(t, st, store.Topic{Title: "失败回退源话题-" + tc.name, LeadAgentID: "claude"})
			mustPost(t, eng, src.ID, "@claude 长任务不打断")
			waitSignal(t, runner.started, "timed out waiting for claude public turn")

			sub := mustSpawn(t, eng, SpawnSubtopicRequest{
				SourceTopicID: src.ID, Title: "失败子任务-" + tc.name, Targets: []string{"codex"},
				ThenNotify: "claude", Prompt: "完成回退子任务", FromAgent: true, FromAgentID: "claude",
			}).Topic
			waitUntil(t, 5*time.Second, func() bool {
				qs, err := st.GetTopicQueueState(ctx, src.ID)
				return err == nil && len(qs.Items) == 1
			}, "failed steer fallback enqueued")

			if runner.SteerCalls() != 1 {
				t.Fatalf("expected exactly one steer attempt, got %d", runner.SteerCalls())
			}
			if sysMsgs := countSenderMessages(mustMessages(t, st, src.ID), store.SenderSystem); len(sysMsgs) != 0 {
				t.Fatalf("failed steer must not pre-persist public receipt, got %+v", sysMsgs)
			}
			qs, _ := st.GetTopicQueueState(ctx, src.ID)
			if len(qs.Items) != 1 || qs.Items[0].SourceMessageID != "" || qs.Items[0].SourceType != store.QueueSourceSystem || !strings.Contains(qs.Items[0].Content, sub.ID) {
				t.Fatalf("unexpected fallback queue item: %+v", qs.Items)
			}
			if !eng.isAgentActive(src.ID, "claude") {
				t.Fatalf("failed steer must not interrupt the active turn")
			}

			close(runner.release)
			waitUntil(t, 5*time.Second, func() bool {
				qs, err := st.GetTopicQueueState(ctx, src.ID)
				return err == nil && len(qs.Items) == 0 && runner.RunCalls() >= 2 && len(eng.ActiveAgents(src.ID)) == 0
			}, "fallback return drained as new turn")
			eng.Wait()
			if runner.RunCalls() != 2 {
				t.Fatalf("expected active turn + one fallback turn, got %d", runner.RunCalls())
			}
			sysMsgs := countSenderMessages(mustMessages(t, st, src.ID), store.SenderSystem)
			if len(sysMsgs) != 1 || strings.Contains(sysMsgs[0].RoutingNote, "已实时注入") {
				t.Fatalf("expected one queued system receipt without live note, got %+v", sysMsgs)
			}
		})
	}
}

func TestSpawnReturnDoesNotLiveSteerWhileDrainingOrShuttingDown(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"draining", "shuttingDown"} {
		mode := mode
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			ctx := context.Background()
			runner := newControlledSteerRunner(nil)
			eng, st := setupControlledReturnEngine(t, runner, "子任务已完成")
			src := mustTopic(t, st, store.Topic{Title: "停止态源话题-" + mode, LeadAgentID: "claude"})
			mustPost(t, eng, src.ID, "@claude 长任务")
			waitSignal(t, runner.started, "timed out waiting for claude public turn")

			if mode == "draining" {
				eng.EnterDrainMode(nil)
				defer eng.ExitDrainMode()
			} else {
				eng.mu.Lock()
				eng.handover.shuttingDown = true
				eng.mu.Unlock()
				defer func() {
					eng.mu.Lock()
					eng.handover.shuttingDown = false
					eng.mu.Unlock()
				}()
			}
			eng.deliverSpawnReturn(ctx, src.ID, "claude",
				"子话题 [回退线](clowder://topic/sub-fallback) 已完成收口：\n\n成果", "查看回传", "子话题「回退线」收口回传", false)

			if runner.SteerCalls() != 0 {
				t.Fatalf("%s must not live-steer, calls=%d", mode, runner.SteerCalls())
			}
			qs, err := st.GetTopicQueueState(ctx, src.ID)
			if err != nil || len(qs.Items) != 1 || qs.Items[0].SourceType != store.QueueSourceSystem {
				t.Fatalf("%s must persist the return to queue, got %+v err=%v", mode, qs, err)
			}
			if sysMsgs := countSenderMessages(mustMessages(t, st, src.ID), store.SenderSystem); len(sysMsgs) != 0 {
				t.Fatalf("%s must not pre-materialize the receipt, got %+v", mode, sysMsgs)
			}

			close(runner.release)
			if mode == "draining" {
				eng.ExitDrainMode()
				eng.scheduleDrainTopic(src.ID)
			} else {
				eng.mu.Lock()
				eng.handover.shuttingDown = false
				eng.mu.Unlock()
				eng.tryDrainTopic(src.ID)
			}
			waitUntil(t, 5*time.Second, func() bool {
				qs, err := st.GetTopicQueueState(ctx, src.ID)
				return err == nil && len(qs.Items) == 0 && len(eng.ActiveAgents(src.ID)) == 0
			}, mode+" queued return drained after leaving stop state")
			eng.Wait()
		})
	}
}

func TestSpawnReturnEndlessParentSkipsSteerForRegularButNotError(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	runner := newControlledSteerRunner(nil)
	eng, st := setupControlledReturnEngine(t, runner, "子任务已完成")
	t.Cleanup(runner.Release)
	const delay = 50 * time.Millisecond
	eng.SetEndlessTuningForTest(nil, delay, delay, 0)
	src := mustTopic(t, st, store.Topic{Title: "RSI源话题", LeadAgentID: "claude", EndlessMode: true})
	mustPost(t, eng, src.ID, "@claude 先跑长任务")
	waitSignal(t, runner.started, "timed out waiting for claude public turn")
	sub := mustTopic(t, st, store.Topic{Title: "异常子任务", SourceTopicID: src.ID, ReturnTopicID: src.ID, ReturnAgentID: "claude"})
	eng.maybeNotifySpawnReturnOnError(ctx, sub.ID, "codex", store.Message{SenderName: "Codex", ErrorText: "boom"}, "boom")
	if runner.SteerCalls() != 1 || !strings.Contains(runner.SteerTexts()[0], sub.ID) {
		t.Fatalf("error return must live-steer, calls=%d", runner.SteerCalls())
	}
	for _, n := range []string{"甲", "乙"} {
		if _, err := eng.deliverSpawnReturn(ctx, src.ID, "claude", "回传"+n, "目标"+n, "收口"+n, false); err != nil {
			t.Fatalf("deliverSpawnReturn: %v", err)
		}
	}
	qs, err := st.GetTopicQueueState(ctx, src.ID)
	if err != nil || runner.SteerCalls() != 1 || len(qs.Items) != 2 {
		t.Fatalf("regular RSI returns must queue without steer: items=%d steer=%d err=%v", len(qs.Items), runner.SteerCalls(), err)
	}
	before := mustGetTopic(t, st, src.ID).EndlessRounds
	runner.release <- struct{}{}
	waitSignal(t, runner.started, "batched return did not start")
	mustTopic(t, st, store.Topic{Title: "待回传", SourceTopicID: src.ID, ReturnTopicID: src.ID, ReturnAgentID: "claude", Status: store.TopicWorking})
	runner.Release()
	drainQueue(t, eng, st, src.ID)
	time.Sleep(2 * delay)
	if got := mustGetTopic(t, st, src.ID).EndlessRounds; got != before+1 {
		t.Fatalf("rounds %d -> %d, want one increment, runs=%d", before, got, runner.RunCalls())
	}
	if ps := runner.Prompts(); len(ps) != 2 || !strings.Contains(ps[1], "回传甲") || !strings.Contains(ps[1], "回传乙") {
		t.Fatalf("expected one batched return turn, got %d prompts", len(ps))
	}
}

func TestSettleWorkingTopicIfIdleAfterFailedQueueLaunch(t *testing.T) {
	t.Parallel()
	eng, st, _ := logEngine(t)
	tp := mustTopic(t, st, store.Topic{Title: "回传未启动", LeadAgentID: "claude", EndlessMode: true, Status: store.TopicWorking})
	defer eng.CancelEndlessTimer(tp.ID)
	// A failed launch leaves the target on the queue with no active slot.
	sysEntry(t, st, tp.ID, "回传", "目标", "claude", 0)
	eng.settleWorkingTopicIfIdle(tp.ID)
	if got := mustGetTopic(t, st, tp.ID); got.Status != store.TopicIdle || got.EndlessRounds != tp.EndlessRounds {
		t.Fatalf("failed launch: status=%s rounds=%d", got.Status, got.EndlessRounds)
	}
}

func TestSpawnReturnHookPromptGuidanceOnlyForThenSubtopics(t *testing.T) {
	t.Parallel()
	self := store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true}
	withHook := store.Topic{ID: "sub-hook", Title: "带回传子话题", SourceTopicID: "src-topic", ReturnTopicID: "src-topic", ReturnAgentID: "claude"}
	standaloneHook := store.Topic{ID: "sub-standalone", Title: "独立回传子话题", ReturnTopicID: "src-topic", ReturnAgentID: "claude"}
	plain := store.Topic{ID: "sub-plain", Title: "普通子话题", SourceTopicID: "src-topic"}
	incomplete := store.Topic{ID: "sub-incomplete", Title: "缺回传成员", SourceTopicID: "src-topic", ReturnTopicID: "src-topic"}

	zh := BuildSystemPromptWithLineageAndLocale(self, withHook, []store.Agent{self}, true, TopicLineageContext{}, i18n.LocaleZhCN)
	if !strings.Contains(zh, "最终回传口径") || !strings.Contains(zh, "--then") || !strings.Contains(zh, "peer send") || !strings.Contains(zh, "勿重复发送最终回执") {
		t.Fatalf("zh prompt missing then-return guidance:\n%s", zh)
	}
	if !strings.Contains(zh, "# 话题父子关联") || strings.Contains(zh, "# 子话题回传规则") {
		t.Fatalf("lineage topic should keep lineage heading without standalone return heading:\n%s", zh)
	}
	en := BuildSystemPromptWithLineageAndLocale(self, withHook, []store.Agent{self}, true, TopicLineageContext{}, i18n.LocaleEn)
	if !strings.Contains(en, "Final return protocol") || !strings.Contains(en, "--then") || !strings.Contains(en, "never to duplicate the final receipt") {
		t.Fatalf("en prompt missing then-return guidance:\n%s", en)
	}
	if got := BuildSystemPromptWithLineageAndLocale(self, plain, []store.Agent{self}, true, TopicLineageContext{}, i18n.LocaleZhCN); strings.Contains(got, "最终回传口径") {
		t.Fatalf("plain subtopic must not receive then-return guidance:\n%s", got)
	}
	if got := BuildSystemPromptWithLineageAndLocale(self, incomplete, []store.Agent{self}, true, TopicLineageContext{}, i18n.LocaleZhCN); strings.Contains(got, "最终回传口径") {
		t.Fatalf("incomplete return hook must not receive guidance:\n%s", got)
	}
	standaloneZh := BuildSystemPromptWithLineageAndLocale(self, standaloneHook, []store.Agent{self}, true, TopicLineageContext{}, i18n.LocaleZhCN)
	if !strings.Contains(standaloneZh, "# 子话题回传规则") || !strings.Contains(standaloneZh, "最终回传口径") || strings.Contains(standaloneZh, "# 话题父子关联") {
		t.Fatalf("standalone --then topic must use its own heading without lineage heading:\n%s", standaloneZh)
	}
	got := BuildSystemPromptWithLineageAndLocale(self, standaloneHook, []store.Agent{self}, true, TopicLineageContext{}, i18n.LocaleEn)
	if !strings.Contains(got, "Final return protocol") || !strings.Contains(got, "# Subtopic Return Protocol") || strings.Contains(got, "# Topic Lineage") {
		t.Fatalf("standalone --then topic with empty source must still receive guidance:\n%s", got)
	}
}
