package engine

import (
	"context"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestQueueDeliveryDeferredRecallReorderAndDrain(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "engine-queue.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	releaseA := make(chan struct{})
	startedA := make(chan struct{}, 1)
	var mu sync.Mutex
	var prompts []string

	mock := runtime.NewMockRunner()
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		prompts = append(prompts, req.Prompt)
		callNo := len(prompts)
		mu.Unlock()
		if callNo == 1 {
			select {
			case startedA <- struct{}{}:
			default:
			}
			select {
			case <-releaseA:
			case <-ctx.Done():
				emit(runtime.Event{Kind: runtime.EventDone})
				return
			}
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		emit(runtime.Event{Kind: runtime.EventDone})
	}

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "codex", Name: "Codex", DisplayName: "砚砚", Adapter: "mock", Available: true})
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "claude", Name: "Claude", DisplayName: "斑斑", Adapter: "mock", Available: true})
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "队列测试"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	eng := New(st, reg)

	// 1. Start codex running.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@砚砚 第一条任务"}); err != nil {
		t.Fatalf("post 1: %v", err)
	}
	<-startedA

	// 2. While codex is busy, queue two messages for codex and one for idle claude.
	resQ1, err := eng.PostUserMessage(ctx, PostInput{
		TopicID:     tp.ID,
		Content:     "@砚砚 第二条（会被撤回）",
		Attachments: []store.Attachment{{ID: "att1", Name: "shot.png", Path: "/tmp/shot.png", IsImage: true}},
		Delivery:    DeliveryQueue,
	})
	if err != nil || !resQ1.Queued || resQ1.QueuedEntry == nil {
		t.Fatalf("expected q1 queued, got %+v err=%v", resQ1, err)
	}

	resQ2, err := eng.PostUserMessage(ctx, PostInput{
		TopicID:  tp.ID,
		Content:  "@砚砚 第三条（排在后面但会被拖到最前）",
		Delivery: DeliveryQueue,
	})
	if err != nil || !resQ2.Queued || resQ2.QueuedEntry == nil {
		t.Fatalf("expected q2 queued, got %+v err=%v", resQ2, err)
	}

	resQ3, err := eng.PostUserMessage(ctx, PostInput{
		TopicID:  tp.ID,
		Content:  "@砚砚 第四条（会被排在后面）",
		Delivery: DeliveryQueue,
	})
	if err != nil || !resQ3.Queued || resQ3.QueuedEntry == nil {
		t.Fatalf("expected q3 queued, got %+v err=%v", resQ3, err)
	}

	// Verify deferred user messages have NOT polluted messages table yet.
	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	for _, m := range msgs {
		if strings.Contains(m.Content, "第二条") || strings.Contains(m.Content, "第三条") || strings.Contains(m.Content, "第四条") {
			t.Fatalf("deferred queued message unexpectedly materialized early: %q", m.Content)
		}
	}

	// 3. Recall q1 -> returns draft with attachment, leaves zero ghost message.
	delRes, err := eng.DeleteTopicQueueEntry(ctx, tp.ID, resQ1.QueuedEntry.ID, true)
	if err != nil || delRes.Recalled == nil || delRes.Recalled.Content != "@砚砚 第二条（会被撤回）" || len(delRes.Recalled.Attachments) != 1 {
		t.Fatalf("recall q1 failed: %+v err=%v", delRes, err)
	}

	// 4. Reorder remaining [q2, q3] -> [q3, q2].
	snap, err := eng.ReorderTopicQueue(ctx, tp.ID, delRes.Queue.Revision, []string{resQ3.QueuedEntry.ID, resQ2.QueuedEntry.ID})
	if err != nil || len(snap.Items) != 2 || snap.Items[0].ID != resQ3.QueuedEntry.ID {
		t.Fatalf("reorder failed: %+v err=%v", snap, err)
	}

	// 5. Release codex -> q3 must execute before q2!
	close(releaseA)
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(prompts)
		mu.Unlock()
		qNow, _ := eng.GetTopicQueue(ctx, tp.ID)
		if n >= 3 && len(qNow.Items) == 0 && len(eng.ActiveAgents(tp.ID)) == 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(prompts) < 3 {
		t.Fatalf("expected 3 executed turns, got %d", len(prompts))
	}
	if !strings.Contains(prompts[1], "第四条") || !strings.Contains(prompts[2], "第三条") {
		t.Fatalf("expected reordered execution [第四条 -> 第三条], got:\n#2=%s\n#3=%s", prompts[1], prompts[2])
	}
	// Recalled q1 must never appear in messages.
	msgs, _ = st.ListMessages(ctx, tp.ID, 0)
	for _, m := range msgs {
		if strings.Contains(m.Content, "第二条") {
			t.Fatalf("recalled message leaked into messages table: %+v", m)
		}
	}
}

func TestQueuePerTargetDispatchAndCancelKeepQueue(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "engine-queue-dispatch.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	startedSteer := make(chan struct{}, 1)
	steeredCh := make(chan string, 2)
	releaseSteer := make(chan struct{})

	steerMock := runtime.NewMockRunner()
	steerMock.SteerHandler = func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		select {
		case startedSteer <- struct{}{}:
		default:
		}
		select {
		case s := <-steerCh:
			steeredCh <- s
		case <-releaseSteer:
		case <-ctx.Done():
			emit(runtime.Event{Kind: runtime.EventDone})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "steered-ok"})
		emit(runtime.Event{Kind: runtime.EventDone})
	}

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", steerMock)
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "codex", Name: "Codex", DisplayName: "砚砚", Adapter: "mock", Available: true})
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "dispatch-test"}, nil)
	eng := New(st, reg)

	// Start codex turn.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@砚砚 长任务"}); err != nil {
		t.Fatalf("post 1: %v", err)
	}
	<-startedSteer

	// Queue two messages.
	q1, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@砚砚 立刻补充约束", Delivery: DeliveryQueue})
	if err != nil || !q1.Queued {
		t.Fatalf("queue 1: %+v err=%v", q1, err)
	}
	q2, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@砚砚 留着待会儿做", Delivery: DeliveryQueue})
	if err != nil || !q2.Queued {
		t.Fatalf("queue 2: %+v err=%v", q2, err)
	}

	// Dispatch q1 with steer mode -> codex receives steer, q1 removed, q2 stays queued.
	disp, err := eng.DispatchTopicQueueEntry(ctx, tp.ID, q1.QueuedEntry.ID, DispatchQueueInput{
		Targets: []DispatchTargetAction{{AgentID: "codex", Mode: DispatchModeSteer}},
	})
	if err != nil || len(disp.SteeredIDs) != 1 || disp.SteeredIDs[0] != "codex" {
		t.Fatalf("dispatch steer failed: %+v err=%v", disp, err)
	}
	select {
	case s := <-steeredCh:
		if !strings.Contains(s, "立刻补充约束") {
			t.Fatalf("unexpected steer payload: %q", s)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for steered payload")
	}

	// Wait for codex to finish, or start a paused state and test CancelRunningKeepQueue.
	_, err = eng.SetTopicQueuePaused(ctx, tp.ID, true, "手动暂停")
	if err != nil {
		t.Fatalf("pause: %v", err)
	}
	// CancelRunningKeepQueue keeps q2 intact and paused.
	eng.CancelRunningKeepQueue(tp.ID, "")
	qs, err := eng.GetTopicQueue(ctx, tp.ID)
	if err != nil || !qs.Paused || len(qs.Items) != 1 || qs.Items[0].ID != q2.QueuedEntry.ID {
		t.Fatalf("expected q2 preserved and paused, got %+v err=%v", qs, err)
	}
	close(releaseSteer)
}

func TestCancelSingleAgentWhileSiblingRunning(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "engine-per-agent-cancel.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()

	codexStarted := make(chan struct{}, 1)
	claudeStarted := make(chan struct{}, 1)
	codexCanceled := make(chan struct{}, 1)
	claudeCanceled := make(chan struct{}, 1)

	mock := &runtime.MockRunner{
		Handler: func(rctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			if req.AgentID == "codex" {
				select {
				case codexStarted <- struct{}{}:
				default:
				}
				<-rctx.Done()
				select {
				case codexCanceled <- struct{}{}:
				default:
				}
				return
			}
			select {
			case claudeStarted <- struct{}{}:
			default:
			}
			<-rctx.Done()
			select {
			case claudeCanceled <- struct{}{}:
			default:
			}
		},
	}

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "codex", Name: "Codex", DisplayName: "砚砚", Adapter: "mock", Available: true})
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "claude", Name: "Claude", DisplayName: "小黑", Adapter: "mock", Available: true})
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "per-agent-cancel"}, nil)
	eng := New(st, reg)
	defer eng.CancelAll()

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@砚砚 @小黑 一起干活"}); err != nil {
		t.Fatalf("post parallel: %v", err)
	}
	select {
	case <-codexStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for codex to start")
	}
	select {
	case <-claudeStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for claude to start")
	}

	qItem, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@小黑 排队任务", Delivery: DeliveryQueue})
	if err != nil || !qItem.Queued {
		t.Fatalf("queue follow-up: %+v err=%v", qItem, err)
	}

	// Stop ONLY codex while claude is still running.
	eng.CancelRunningKeepQueue(tp.ID, "codex")
	select {
	case <-codexCanceled:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for codex to cancel")
	}
	waitUntil(t, 3*time.Second, func() bool {
		active := eng.ActiveAgents(tp.ID)
		return len(active) == 1 && active[0] == "claude"
	}, "only claude remains active")

	// Topic must remain working (reflecting claude) and queue must NOT be paused yet.
	gotTp, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("get topic: %v", err)
	}
	if gotTp.Status != store.TopicWorking {
		t.Fatalf("expected topic to stay working while claude runs, got %q (note=%q)", gotTp.Status, gotTp.StatusNote)
	}
	if !strings.Contains(gotTp.StatusNote, "小黑") {
		t.Fatalf("expected status note to mention remaining agent 小黑, got %q", gotTp.StatusNote)
	}
	qs, err := eng.GetTopicQueue(ctx, tp.ID)
	if err != nil {
		t.Fatalf("get queue: %v", err)
	}
	if qs.Paused || len(qs.Items) != 1 {
		t.Fatalf("expected queue unpaused with 1 item while claude still runs, got %+v", qs)
	}

	// Stale cancel on already-stopped codex must be a no-op.
	eng.CancelRunningKeepQueue(tp.ID, "codex")
	if curTp, _ := st.GetTopic(ctx, tp.ID); curTp.Status != store.TopicWorking {
		t.Fatalf("stale cancel clobbered working topic: %+v", curTp)
	}

	// Now stop the last remaining agent (claude) -> topic goes idle and queue pauses.
	eng.CancelRunningKeepQueue(tp.ID, "claude")
	select {
	case <-claudeCanceled:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for claude to cancel")
	}
	waitUntil(t, 3*time.Second, func() bool {
		return len(eng.ActiveAgents(tp.ID)) == 0
	}, "all active agents stopped")

	gotTp, err = st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("get topic after stopping all: %v", err)
	}
	if gotTp.Status != store.TopicIdle {
		t.Fatalf("expected topic idle after stopping last agent, got %q", gotTp.Status)
	}
	qs, err = eng.GetTopicQueue(ctx, tp.ID)
	if err != nil {
		t.Fatalf("get queue after stopping all: %v", err)
	}
	if !qs.Paused || len(qs.Items) != 1 {
		t.Fatalf("expected queue paused with 1 preserved item after stopping last agent, got %+v", qs)
	}

	// Stale single-agent cancel must not clobber needs_reply status.
	if _, err := st.UpdateTopicStatus(ctx, tp.ID, store.TopicNeedsReply, "等你拍板", "等你拍板"); err != nil {
		t.Fatalf("set needs_reply: %v", err)
	}
	eng.CancelRunningKeepQueue(tp.ID, "codex")
	if curTp, _ := st.GetTopic(ctx, tp.ID); curTp.Status != store.TopicNeedsReply || curTp.NeedsReplyNote != "等你拍板" {
		t.Fatalf("stale single-agent cancel clobbered needs_reply: %+v", curTp)
	}
}

func TestQueueDispatchNowAutoSteerOrInterrupt(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "engine-dispatch-now.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()

	steerStarted := make(chan struct{}, 1)
	steeredCh := make(chan string, 2)
	noSteerStarted := make(chan struct{}, 2)
	noSteerReplaced := make(chan string, 2)

	steerMock := runtime.NewMockRunner()
	steerMock.SteerHandler = func(rctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		select {
		case steerStarted <- struct{}{}:
		default:
		}
		select {
		case s := <-steerCh:
			steeredCh <- s
		case <-rctx.Done():
			emit(runtime.Event{Kind: runtime.EventDone})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "steered"})
		emit(runtime.Event{Kind: runtime.EventDone})
	}

	noSteerMock := runtime.NewMockRunner()
	noSteerMock.Handler = func(rctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if strings.Contains(req.Prompt, "立刻插入的新指令") {
			noSteerReplaced <- req.Prompt
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "replaced"})
			emit(runtime.Event{Kind: runtime.EventDone})
			return
		}
		select {
		case noSteerStarted <- struct{}{}:
		default:
		}
		<-rctx.Done()
	}

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock-steer", steerMock)
	reg.Register("mock-nosteer", noSteerMock)

	_, _ = st.CreateAgent(ctx, store.Agent{ID: "codex", Name: "Codex", DisplayName: "砚砚", Adapter: "mock-steer", Available: true})
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "antigravity", Name: "Antigravity", DisplayName: "斑斑", Adapter: "mock-nosteer", Available: true})
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "dispatch-now"}, nil)
	eng := New(st, reg)
	defer eng.CancelAll()

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@砚砚 @斑斑 先跑一个长任务"}); err != nil {
		t.Fatalf("post initial: %v", err)
	}
	<-steerStarted
	<-noSteerStarted

	qItem, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@砚砚 @斑斑 立刻插入的新指令", Delivery: DeliveryQueue})
	if err != nil || !qItem.Queued {
		t.Fatalf("queue message: %+v err=%v", qItem, err)
	}

	disp, err := eng.DispatchTopicQueueEntry(ctx, tp.ID, qItem.QueuedEntry.ID, DispatchQueueInput{
		Targets: []DispatchTargetAction{
			{AgentID: "codex", Mode: DispatchModeNow},
			{AgentID: "antigravity", Mode: DispatchModeNow},
		},
	})
	if err != nil {
		t.Fatalf("dispatch now: %v", err)
	}
	if len(disp.SteeredIDs) != 1 || disp.SteeredIDs[0] != "codex" {
		t.Fatalf("expected codex steered, got %+v", disp)
	}
	if len(disp.InterruptedIDs) != 1 || disp.InterruptedIDs[0] != "antigravity" {
		t.Fatalf("expected antigravity interrupted, got %+v", disp)
	}
	if len(disp.Queue.Items) != 0 {
		t.Fatalf("expected queue emptied after dispatch now, got %+v", disp.Queue.Items)
	}
	select {
	case s := <-steeredCh:
		if !strings.Contains(s, "立刻插入的新指令") {
			t.Fatalf("unexpected steer payload: %q", s)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for codex steer")
	}
	select {
	case p := <-noSteerReplaced:
		if !strings.Contains(p, "立刻插入的新指令") {
			t.Fatalf("unexpected replacement prompt: %q", p)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for antigravity replacement turn")
	}
}

func TestTryDrainTopicDoesNotLoseQueueEntryOnStop(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupTestEngine(t, nil)

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "停机队列保活"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	if _, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID:        tp.ID,
		SourceType:     store.QueueSourceUser,
		Content:        "停机前排队不应丢失",
		PendingTargets: []string{"claude"},
		Mode:           "execute",
	}); err != nil {
		t.Fatalf("EnqueueTopicEntry: %v", err)
	}

	// Hold the topic drain lock so the background ResumePersistedQueues goroutine
	// passes the initial stopping check and blocks waiting for the lock.
	mu := eng.topicDrainLock(tp.ID)
	mu.Lock()
	eng.ResumePersistedQueues(ctx)

	deadline := time.Now().Add(3 * time.Second)
	buf := make([]byte, 1<<20)
	for {
		stack := string(buf[:goruntime.Stack(buf, true)])
		if strings.Contains(stack, ".(*Engine).tryDrainTopic(") && strings.Contains(stack, "Mutex.Lock") {
			break
		}
		if time.Now().After(deadline) {
			mu.Unlock()
			eng.Wait()
			t.Fatal("timed out waiting for tryDrainTopic to block on topic drain lock")
		}
		goruntime.Gosched()
	}

	eng.CancelAll()
	mu.Unlock()
	eng.Wait()

	qs, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopicQueueState: %v", err)
	}
	if len(qs.Items) != 1 {
		t.Fatalf("expected queued item preserved after CancelAll during drain lock wait, got %+v", qs)
	}
	gotTopic, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopic: %v", err)
	}
	if gotTopic.Status == store.TopicWorking {
		t.Fatalf("expected topic not marked working after rejected shutdown drain, got %+v", gotTopic)
	}
}

func TestLaunchQueueTargetsPreservesSerialOrderAndSingleMessageOnStop(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "串行排队保序防重"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	entry, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID:        tp.ID,
		SourceType:     store.QueueSourceUser,
		Content:        "先 claude 再 codex",
		PendingTargets: []string{"claude", "codex"},
		Mode:           string(ModeExecute),
	})
	if err != nil {
		t.Fatalf("EnqueueTopicEntry: %v", err)
	}

	// Simulate shutdown landing after materializeQueueMessage created the user message
	// (so enqueue rejects "claude"): the original row must keep ["claude","codex"] in
	// order, bind source_message_id so restart does not duplicate the user message,
	// and never leave the topic stuck in working.
	eng.CancelAll()
	triggerMsg, err := eng.materializeQueueMessage(ctx, entry)
	if err != nil {
		t.Fatalf("materializeQueueMessage: %v", err)
	}
	if _, _, _, err := st.ClaimQueueEntryTargets(ctx, tp.ID, entry.ID, nil, triggerMsg.ID); err != nil {
		t.Fatalf("bind source message: %v", err)
	}

	// Also exercise the full launchQueueTargets path when enqueue rejects every target
	// (e.g. slot queue full before shutdown): topic must settle back to idle and row stays intact.
	reg := runtime.NewDefaultRegistry()
	orderMu := sync.Mutex{}
	var startedOrder []string
	var maxConcurrent int
	var curConcurrent int
	claudeStarted := make(chan struct{})
	releaseClaude := make(chan struct{})
	mock := runtime.NewMockRunner()
	mock.Handler = func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		orderMu.Lock()
		startedOrder = append(startedOrder, req.AgentID)
		curConcurrent++
		if curConcurrent > maxConcurrent {
			maxConcurrent = curConcurrent
		}
		orderMu.Unlock()
		if req.AgentID == "claude" {
			close(claudeStarted)
			<-releaseClaude
		}
		orderMu.Lock()
		curConcurrent--
		orderMu.Unlock()
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done-" + req.AgentID})
	}
	reg.Register("mock", mock)
	eng2 := New(st, reg)

	// Fill claude's slot queue to force enqueue failure inside launchQueueTargets.
	eng2.mu.Lock()
	eng2.slots[slotKey{topicID: tp.ID, agentID: "claude"}] = &agentSlot{
		busy:  true,
		queue: make([]queuedTask, MaxQueueDepth),
	}
	eng2.mu.Unlock()

	qsBefore, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || len(qsBefore.Items) != 1 {
		t.Fatalf("expected 1 queued item before rejected launch, got %+v err=%v", qsBefore, err)
	}
	_, _ = eng2.launchQueueTargets(ctx, tp.ID, 0, qsBefore.Items[0], []string{"claude"}, map[string]bool{})

	eng2.mu.Lock()
	delete(eng2.slots, slotKey{topicID: tp.ID, agentID: "claude"})
	eng2.mu.Unlock()
	eng2.settleWorkingTopicIfIdle(tp.ID)

	qsAfterReject, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || len(qsAfterReject.Items) != 1 {
		t.Fatalf("expected single intact queue item after rejected enqueue, got %+v err=%v", qsAfterReject, err)
	}
	if strings.Join(qsAfterReject.Items[0].PendingTargets, ",") != "claude,codex" {
		t.Fatalf("expected serial targets preserved [claude,codex], got %v", qsAfterReject.Items[0].PendingTargets)
	}
	if qsAfterReject.Items[0].SourceMessageID != triggerMsg.ID {
		t.Fatalf("expected bound sourceMessageID %q, got %q", triggerMsg.ID, qsAfterReject.Items[0].SourceMessageID)
	}

	// Now resume on a clean engine: must reuse the single user message and run claude then codex serially.
	eng2.ResumePersistedQueues(ctx)
	<-claudeStarted
	if active := eng2.ActiveAgents(tp.ID); strings.Join(active, ",") != "claude" {
		close(releaseClaude)
		eng2.Wait()
		t.Fatalf("expected only claude active while serial execute is in progress, got %v", active)
	}
	close(releaseClaude)
	eng2.Wait()

	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	userCount := 0
	for _, m := range msgs {
		if m.SenderType == store.SenderUser {
			userCount++
		}
	}
	if userCount != 1 {
		t.Fatalf("expected exactly 1 materialized user message after resume, got %d (%+v)", userCount, msgs)
	}
	if strings.Join(startedOrder, ",") != "claude,codex" || maxConcurrent != 1 {
		t.Fatalf("expected strict serial execution [claude,codex] with maxConcurrent=1, got order=%v maxConcurrent=%d", startedOrder, maxConcurrent)
	}
	finalTP, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopic final: %v", err)
	}
	if finalTP.Status != store.TopicIdle {
		t.Fatalf("expected topic idle after fast completion, got %q", finalTP.Status)
	}
}

func TestTryDrainTopicHonorsCancelDuringMaterialize(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	calls := make(chan string, 4)
	eng, st := setupTestEngine(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		calls <- req.AgentID
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
	})

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "取消清空不重拉"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	if _, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID:        tp.ID,
		SourceType:     store.QueueSourceUser,
		Content:        "应被取消的排队消息",
		PendingTargets: []string{"claude"},
		Mode:           string(ModeExecute),
	}); err != nil {
		t.Fatalf("EnqueueTopicEntry: %v", err)
	}

	created := make(chan struct{})
	stopDone := make(chan struct{})
	drainDone := make(chan struct{})
	var once sync.Once
	eng.Broker().SetTap(func(id string, ev SSEEvent) {
		if id == tp.ID && ev.Type == "message_created" {
			once.Do(func() {
				close(created)
				<-stopDone
			})
		}
	})

	go func() {
		defer close(drainDone)
		eng.tryDrainTopic(tp.ID)
	}()

	<-created
	eng.Cancel(tp.ID, "")
	close(stopDone)
	<-drainDone
	eng.Wait()

	if len(calls) > 0 {
		t.Fatalf("expected no agent to start after Cancel returned, got %q", <-calls)
	}
	qs, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopicQueueState: %v", err)
	}
	if len(qs.Items) != 0 {
		t.Fatalf("expected queue empty after Cancel, got %+v", qs)
	}
	gotTP, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopic: %v", err)
	}
	if gotTP.Status == store.TopicWorking {
		t.Fatalf("expected topic not working after Cancel, got %+v", gotTP)
	}
}
