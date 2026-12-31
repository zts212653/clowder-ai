package engine

import (
	"context"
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
	ctx := context.Background()
	releaseA := make(chan struct{})
	startedA := make(chan struct{}, 1)
	var mu sync.Mutex
	var prompts []string

	eng, st := setupTestEngineWithAgents(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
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
	},
		store.Agent{ID: "codex", Name: "Codex", DisplayName: "砚砚", Adapter: "mock", Available: true},
		store.Agent{ID: "claude", Name: "Claude", DisplayName: "斑斑", Adapter: "mock", Available: true},
	)
	tp := mustTopicTitle(t, st, "队列测试")

	// 1. Start codex running.
	mustPost(t, eng, tp.ID, "@砚砚 第一条任务")
	<-startedA

	// 2. While codex is busy, queue three messages for codex.
	resQ1 := mustPostInput(t, eng, PostInput{
		TopicID:     tp.ID,
		Content:     "@砚砚 第二条（会被撤回）",
		Attachments: []store.Attachment{{ID: "att1", Name: "shot.png", Path: "/tmp/shot.png", IsImage: true}},
		Delivery:    DeliveryQueue,
	})
	if !resQ1.Queued || resQ1.QueuedEntry == nil {
		t.Fatalf("expected q1 queued, got %+v", resQ1)
	}
	resQ2 := mustPostInput(t, eng, PostInput{TopicID: tp.ID, Content: "@砚砚 第三条（排在后面但会被拖到最前）", Delivery: DeliveryQueue})
	if !resQ2.Queued || resQ2.QueuedEntry == nil {
		t.Fatalf("expected q2 queued, got %+v", resQ2)
	}
	resQ3 := mustPostInput(t, eng, PostInput{TopicID: tp.ID, Content: "@砚砚 第四条（会被排在后面）", Delivery: DeliveryQueue})
	if !resQ3.Queued || resQ3.QueuedEntry == nil {
		t.Fatalf("expected q3 queued, got %+v", resQ3)
	}

	for _, m := range mustMessages(t, st, tp.ID) {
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
	// drainSlot calls tryDrainTopic synchronously before wg.Done, so eng.Wait deterministically
	// covers the full queued drain chain without wall-clock polling timeouts.
	close(releaseA)
	eng.Wait()

	qNow, err := eng.GetTopicQueue(ctx, tp.ID)
	if err != nil || len(qNow.Items) != 0 || len(eng.ActiveAgents(tp.ID)) != 0 {
		t.Fatalf("expected reordered queue drained, got queue=%+v active=%v err=%v", qNow, eng.ActiveAgents(tp.ID), err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(prompts) < 3 || !strings.Contains(prompts[1], "第四条") || !strings.Contains(prompts[2], "第三条") {
		t.Fatalf("expected reordered execution [第四条 -> 第三条], got: %+v", prompts)
	}
	for _, m := range mustMessages(t, st, tp.ID) {
		if strings.Contains(m.Content, "第二条") {
			t.Fatalf("recalled message leaked into messages table: %+v", m)
		}
	}
}

func TestQueuePerTargetDispatchAndCancelKeepQueue(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	startedSteer := make(chan struct{}, 1)
	steeredCh := make(chan string, 2)
	releaseSteer := make(chan struct{})

	st := openTestStore(t, "")
	seedAgents(t, st, store.Agent{ID: "codex", Name: "Codex", DisplayName: "砚砚", Adapter: "mock", Available: true})
	eng := newSteerMockEngine(st, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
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
		// Keep the mock turn active until the test pauses/cancels it so q2 cannot
		// race ahead of SetTopicQueuePaused on concurrent test load.
		select {
		case <-releaseSteer:
		case <-ctx.Done():
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "steered-ok"})
		emit(runtime.Event{Kind: runtime.EventDone})
	})
	tp := mustTopicTitle(t, st, "dispatch-test")

	mustPost(t, eng, tp.ID, "@砚砚 长任务")
	<-startedSteer

	q1 := mustPostInput(t, eng, PostInput{TopicID: tp.ID, Content: "@砚砚 立刻补充约束", Delivery: DeliveryQueue})
	q2 := mustPostInput(t, eng, PostInput{TopicID: tp.ID, Content: "@砚砚 留着待会儿做", Delivery: DeliveryQueue})
	if !q1.Queued || !q2.Queued {
		t.Fatalf("expected q1/q2 queued: q1=%+v q2=%+v", q1, q2)
	}

	disp, err := eng.DispatchTopicQueueEntry(ctx, tp.ID, q1.QueuedEntry.ID, DispatchQueueInput{
		Targets: []DispatchTargetAction{{AgentID: "codex", Mode: DispatchModeSteer}},
	})
	if err != nil || len(disp.SteeredIDs) != 1 || disp.SteeredIDs[0] != "codex" {
		t.Fatalf("dispatch steer failed: %+v err=%v", disp, err)
	}
	if s := waitSignalTimeout(t, steeredCh, 2*time.Second, "timed out waiting for steered payload"); !strings.Contains(s, "立刻补充约束") {
		t.Fatalf("unexpected steer payload: %q", s)
	}

	if _, err := eng.SetTopicQueuePaused(ctx, tp.ID, true, "手动暂停"); err != nil {
		t.Fatalf("pause: %v", err)
	}
	eng.StopRunning(tp.ID, "")
	qs, err := eng.GetTopicQueue(ctx, tp.ID)
	if err != nil || !qs.Paused || len(qs.Items) != 1 || qs.Items[0].ID != q2.QueuedEntry.ID {
		t.Fatalf("expected q2 preserved and paused, got %+v err=%v", qs, err)
	}
	close(releaseSteer)
}

func TestCancelSingleAgentWhileSiblingRunning(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	codexStarted, claudeStarted := make(chan struct{}, 1), make(chan struct{}, 1)
	codexCanceled, claudeCanceled := make(chan struct{}, 1), make(chan struct{}, 1)

	eng, st := setupTestEngineWithAgents(t, func(rctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		startCh, cancelCh := claudeStarted, claudeCanceled
		if req.AgentID == "codex" {
			startCh, cancelCh = codexStarted, codexCanceled
		}
		select {
		case startCh <- struct{}{}:
		default:
		}
		<-rctx.Done()
		select {
		case cancelCh <- struct{}{}:
		default:
		}
	},
		store.Agent{ID: "codex", Name: "Codex", DisplayName: "砚砚", Adapter: "mock", Available: true},
		store.Agent{ID: "claude", Name: "Claude", DisplayName: "小黑", Adapter: "mock", Available: true},
	)
	defer eng.CancelAll()
	tp := mustTopicTitle(t, st, "per-agent-cancel")

	mustPost(t, eng, tp.ID, "@砚砚 @小黑 一起干活")
	waitSignal(t, codexStarted, "timed out waiting for codex to start")
	waitSignal(t, claudeStarted, "timed out waiting for claude to start")

	if qItem := mustPostInput(t, eng, PostInput{TopicID: tp.ID, Content: "@小黑 排队任务", Delivery: DeliveryQueue}); !qItem.Queued {
		t.Fatalf("queue follow-up: %+v", qItem)
	}

	// Stop ONLY codex while claude is still running.
	eng.StopRunning(tp.ID, "codex")
	waitSignal(t, codexCanceled, "timed out waiting for codex to cancel")
	waitUntil(t, 3*time.Second, func() bool {
		active := eng.ActiveAgents(tp.ID)
		return len(active) == 1 && active[0] == "claude"
	}, "only claude remains active")

	gotTp := mustGetTopic(t, st, tp.ID)
	if gotTp.Status != store.TopicWorking || !strings.Contains(gotTp.StatusNote, "小黑") {
		t.Fatalf("expected working topic mentioning 小黑, got status=%q note=%q", gotTp.Status, gotTp.StatusNote)
	}
	if qs, err := eng.GetTopicQueue(ctx, tp.ID); err != nil || qs.Paused || len(qs.Items) != 1 {
		t.Fatalf("expected queue unpaused with 1 item while claude still runs, got %+v err=%v", qs, err)
	}

	// Stale cancel on already-stopped codex must be a no-op.
	eng.StopRunning(tp.ID, "codex")
	if curTp := mustGetTopic(t, st, tp.ID); curTp.Status != store.TopicWorking {
		t.Fatalf("stale cancel clobbered working topic: %+v", curTp)
	}

	// Stop the last remaining agent (claude) -> topic goes idle and queue pauses.
	eng.StopRunning(tp.ID, "claude")
	waitSignal(t, claudeCanceled, "timed out waiting for claude to cancel")
	// Slot release precedes the worker's final status update.
	waitUntil(t, 3*time.Second, func() bool {
		return len(eng.ActiveAgents(tp.ID)) == 0 && mustGetTopic(t, st, tp.ID).Status == store.TopicIdle
	}, "last agent stopped and topic settled")
	if qs, err := eng.GetTopicQueue(ctx, tp.ID); err != nil || !qs.Paused || len(qs.Items) != 1 {
		t.Fatalf("expected queue paused with 1 preserved item after stopping last agent, got %+v err=%v", qs, err)
	}

	// Stale single-agent cancel must not clobber needs_reply status.
	if _, err := st.UpdateTopicStatus(ctx, tp.ID, store.TopicNeedsReply, "等你拍板", "等你拍板"); err != nil {
		t.Fatalf("set needs_reply: %v", err)
	}
	eng.StopRunning(tp.ID, "codex")
	if curTp := mustGetTopic(t, st, tp.ID); curTp.Status != store.TopicNeedsReply || curTp.NeedsReplyNote != "等你拍板" {
		t.Fatalf("stale single-agent cancel clobbered needs_reply: %+v", curTp)
	}
}

func TestQueueDispatchNowAutoSteerOrInterrupt(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st := openTestStore(t, "")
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
	seedAgents(t, st,
		store.Agent{ID: "codex", Name: "Codex", DisplayName: "砚砚", Adapter: "mock-steer", Available: true},
		store.Agent{ID: "antigravity", Name: "Antigravity", DisplayName: "斑斑", Adapter: "mock-nosteer", Available: true},
	)
	tp := mustTopicTitle(t, st, "dispatch-now")
	eng := New(st, reg)
	defer eng.CancelAll()

	firstPost := mustPost(t, eng, tp.ID, "@砚砚 @斑斑 先跑一个长任务")
	<-steerStarted
	<-noSteerStarted

	qItem := mustPostInput(t, eng, PostInput{
		TopicID:  tp.ID,
		Content:  "@砚砚 @斑斑 立刻插入的新指令",
		Delivery: DeliveryQueue,
		Quote: &store.MessageQuote{
			MessageID:  firstPost.Message.ID,
			Seq:        firstPost.Message.Seq,
			SenderKind: "human",
			SenderName: "用户",
			Snippet:    "先跑一个长任务",
		},
	})
	if !qItem.Queued {
		t.Fatalf("queue message: %+v", qItem)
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
	if len(disp.SteeredIDs) != 1 || disp.SteeredIDs[0] != "codex" ||
		len(disp.InterruptedIDs) != 1 || disp.InterruptedIDs[0] != "antigravity" || len(disp.Queue.Items) != 0 {
		t.Fatalf("unexpected dispatch now result: %+v", disp)
	}
	if s := waitSignal(t, steeredCh, "timed out waiting for codex steer"); !strings.Contains(s, "立刻插入的新指令") || !strings.Contains(s, "先跑一个长任务") {
		t.Fatalf("unexpected steer payload (must preserve quoted message): %q", s)
	}
	if p := waitSignal(t, noSteerReplaced, "timed out waiting for antigravity replacement turn"); !strings.Contains(p, "立刻插入的新指令") || !strings.Contains(p, "先跑一个长任务") {
		t.Fatalf("unexpected replacement prompt (must preserve quoted message): %q", p)
	}
}

func TestQueuedUserNoteDoesNotLeakIntoInterruptReply(t *testing.T) {
	t.Parallel()
	f := newQuietDMFixture(t)
	tp := mustTopicTitle(t, f.st, "队列备注不落入回复")
	f.startDM(t, tp.ID, "")
	u := mustPostInput(t, f.eng, PostInput{TopicID: tp.ID, Content: "@codex 排队后打断"})
	disp, err := f.eng.DispatchTopicQueueEntry(context.Background(), tp.ID, u.QueuedEntry.ID, DispatchQueueInput{Targets: []DispatchTargetAction{{AgentID: "codex", Mode: DispatchModeInterrupt}}})
	if err != nil || disp.Message == nil || !strings.Contains(disp.Message.RoutingNote, "已打断") {
		t.Fatalf("interrupt dispatch: disp=%+v err=%v", disp, err)
	}
	f.eng.Wait()
	msgs := mustMessages(t, f.st, tp.ID)
	if reply := msgs[len(msgs)-1]; reply.SenderType != store.SenderAgent || reply.TriggerMessageID != disp.Message.ID || reply.RoutingNote != "" {
		t.Fatalf("unexpected interrupt reply: %+v", reply)
	}
}

func TestTryDrainTopicDoesNotLoseQueueEntryOnStop(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupTestEngine(t, nil)
	tp := mustTopicTitle(t, st, "停机队列保活")

	if _, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID: tp.ID, SourceType: store.QueueSourceUser, Content: "停机前排队不应丢失",
		PendingTargets: []string{"claude"}, Mode: "execute",
	}); err != nil {
		t.Fatalf("EnqueueTopicEntry: %v", err)
	}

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

	if qs, err := st.GetTopicQueueState(ctx, tp.ID); err != nil || len(qs.Items) != 1 {
		t.Fatalf("expected queued item preserved after CancelAll during drain lock wait, got %+v err=%v", qs, err)
	}
	if gotTopic := mustGetTopic(t, st, tp.ID); gotTopic.Status == store.TopicWorking {
		t.Fatalf("expected topic not marked working after rejected shutdown drain, got %+v", gotTopic)
	}
}

func TestLaunchQueueTargetsPreservesSerialOrderAndSingleMessageOnStop(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	tp := mustTopicTitle(t, st, "串行排队保序防重")
	entry, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID: tp.ID, SourceType: store.QueueSourceUser, Content: "先 claude 再 codex",
		PendingTargets: []string{"claude", "codex"}, Mode: string(ModeExecute),
	})
	if err != nil {
		t.Fatalf("EnqueueTopicEntry: %v", err)
	}

	eng.CancelAll()
	triggerMsg, err := eng.materializeQueueMessage(ctx, entry)
	if err != nil {
		t.Fatalf("materializeQueueMessage: %v", err)
	}
	if _, _, _, err := st.ClaimQueueEntryTargets(ctx, tp.ID, entry.ID, nil, triggerMsg.ID); err != nil {
		t.Fatalf("bind source message: %v", err)
	}

	orderMu := sync.Mutex{}
	var startedOrder []string
	var maxConcurrent, curConcurrent int
	claudeStarted, releaseClaude := make(chan struct{}), make(chan struct{})
	eng2 := newMockEngine(st, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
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
	})

	eng2.mu.Lock()
	eng2.slots[slotKey{topicID: tp.ID, agentID: "claude"}] = &agentSlot{busy: true, queue: make([]queuedTask, MaxQueueDepth)}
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
	if strings.Join(qsAfterReject.Items[0].PendingTargets, ",") != "claude,codex" || qsAfterReject.Items[0].SourceMessageID != triggerMsg.ID {
		t.Fatalf("unexpected queue item after reject: %+v", qsAfterReject.Items[0])
	}

	eng2.ResumePersistedQueues(ctx)
	<-claudeStarted
	if active := eng2.ActiveAgents(tp.ID); strings.Join(active, ",") != "claude" {
		close(releaseClaude)
		eng2.Wait()
		t.Fatalf("expected only claude active while serial execute is in progress, got %v", active)
	}
	close(releaseClaude)
	eng2.Wait()

	userCount := 0
	for _, m := range mustMessages(t, st, tp.ID) {
		if m.SenderType == store.SenderUser {
			userCount++
		}
	}
	if userCount != 1 {
		t.Fatalf("expected exactly 1 materialized user message after resume, got %d", userCount)
	}
	if strings.Join(startedOrder, ",") != "claude,codex" || maxConcurrent != 1 {
		t.Fatalf("expected strict serial execution [claude,codex] with maxConcurrent=1, got order=%v maxConcurrent=%d", startedOrder, maxConcurrent)
	}
	if finalTP := mustGetTopic(t, st, tp.ID); finalTP.Status != store.TopicIdle {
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
	tp := mustTopicTitle(t, st, "取消清空不重拉")
	if _, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID: tp.ID, SourceType: store.QueueSourceUser, Content: "应被取消的排队消息",
		PendingTargets: []string{"claude"}, Mode: string(ModeExecute),
	}); err != nil {
		t.Fatalf("EnqueueTopicEntry: %v", err)
	}

	created, stopDone, drainDone := make(chan struct{}), make(chan struct{}), make(chan struct{})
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
	if qs, err := st.GetTopicQueueState(ctx, tp.ID); err != nil || len(qs.Items) != 0 {
		t.Fatalf("expected queue empty after Cancel, got %+v err=%v", qs, err)
	}
	if gotTP := mustGetTopic(t, st, tp.ID); gotTP.Status == store.TopicWorking {
		t.Fatalf("expected topic not working after Cancel, got %+v", gotTP)
	}
}

func TestStopRunningSnapshot(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	started := make(chan struct{}, 5)
	first := make(chan struct{}, 1)
	first <- struct{}{}
	eng, st := setupTestEngine(t, func(run context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		select {
		case <-first:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "首轮完成"})
			return
		default:
		}
		started <- struct{}{}
		<-run.Done()
	})
	a := mustTopicTitle(t, st, "多人")
	b := mustTopicTitle(t, st, "私聊")
	c := mustTopic(t, st, store.Topic{Title: "等待续跑", LeadAgentID: "claude", EndlessMode: true})
	d := mustTopic(t, st, store.Topic{Title: "运行中续跑", LeadAgentID: "gemini", EndlessMode: true})
	eng.SetEndlessTuningForTest(nil, time.Hour, time.Hour, 0)
	mustPost(t, eng, c.ID, "开始续跑")
	waitUntil(t, 3*time.Second, func() bool {
		r := eng.RunningTopics()[c.ID]
		return r != nil && r.Waiting && len(r.Members) == 0
	}, "waiting for next round")
	mustPost(t, eng, a.ID, "@claude @codex 开始")
	mustPost(t, eng, d.ID, "@gemini 开始")
	if _, err := eng.SendPeerDM(ctx, PeerDMInput{TopicID: b.ID, FromAgentID: "codex", ToAgentID: "claude", Content: "私聊"}); err != nil {
		t.Fatal(err)
	}
	for range 4 {
		waitSignal(t, started, "missing run")
	}
	runs := eng.RunningTopics()
	if len(runs) != 4 || len(runs[a.ID].Members) != 2 || runs[b.ID].Members["claude"] != "dm" || !runs[c.ID].Waiting {
		t.Fatalf("runs: %+v", runs)
	}
	stop := func(id, member string) {
		t.Helper()
		if err := eng.StopRunning(id, member); err != nil {
			t.Fatal(err)
		}
	}
	stopDM := func(dm store.Topic, member string) {
		t.Helper()
		if _, err := eng.SendPeerDM(ctx, PeerDMInput{TopicID: dm.ID, FromAgentID: "codex", ToAgentID: "claude", Content: "私聊"}); err != nil {
			t.Fatal(err)
		}
		waitSignal(t, started, "missing lead DM")
		stop(dm.ID, member)
		waitUntil(t, 3*time.Second, func() bool { return len(eng.ActiveAgents(dm.ID)) == 0 }, "lead DM stopped")
		if !mustGetTopic(t, st, dm.ID).EndlessMode {
			t.Errorf("stopping DM (member %q) disabled public endless mode", member)
		}
	}
	stopDM(c, "claude")
	if r := eng.RunningTopics()[c.ID]; r == nil || !r.Waiting {
		t.Fatal("stopping lead DM canceled the pending public round")
	}
	for _, member := range []string{"claude", ""} {
		stopDM(mustTopic(t, st, store.Topic{Title: "统筹私聊", LeadAgentID: "claude", EndlessMode: true}), member)
	}
	stop(a.ID, "claude")
	waitUntil(t, 3*time.Second, func() bool { return len(eng.ActiveAgents(a.ID)) == 1 }, "individual stop")
	if ids := eng.ActiveAgents(a.ID); len(ids) != 1 || ids[0] != "codex" {
		t.Fatalf("remaining: %v", ids)
	}
	queued := mustPostInput(t, eng, PostInput{TopicID: a.ID, Content: "@codex 保留", Delivery: DeliveryQueue})
	deferred := mustPost(t, eng, b.ID, "@claude 保留")
	if _, err := st.UpdateTopicStatus(ctx, b.ID, store.TopicNeedsReply, "保留", "保留"); err != nil {
		t.Fatal(err)
	}
	stop("", "")
	waitUntil(t, 3*time.Second, func() bool { return len(eng.RunningTopics()) == 0 }, "global stop")
	stop(b.ID, "")
	if tp := mustGetTopic(t, st, b.ID); tp.Status != store.TopicNeedsReply || tp.NeedsReplyNote != "保留" {
		t.Fatalf("changed public topic: %+v", tp)
	}
	if mustGetTopic(t, st, c.ID).EndlessMode || mustGetTopic(t, st, d.ID).EndlessMode {
		t.Fatal("still endless")
	}
	for id, post := range map[string]PostResult{a.ID: queued, b.ID: deferred} {
		if q, err := eng.GetTopicQueue(ctx, id); err != nil || !q.Paused || len(q.Items) != 1 || q.Items[0].ID != post.QueuedEntry.ID {
			t.Fatalf("queue: %+v %v", q, err)
		}
	}
	eng.Cancel(b.ID, "")
	if tp := mustGetTopic(t, st, b.ID); tp.Status != store.TopicIdle || tp.NeedsReplyNote != "" || tp.StatusNote == "" {
		t.Fatalf("explicit stop did not clear attention: %+v", tp)
	}
	if q, err := eng.GetTopicQueue(ctx, b.ID); err != nil || q.Paused || len(q.Items) != 0 {
		t.Fatalf("explicit stop did not clear queue: %+v %v", q, err)
	}
	mustPost(t, eng, d.ID, "@gemini 再开工")
	waitSignal(t, started, "new work blocked")
	stop(d.ID, "gemini")
}
