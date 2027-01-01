package engine

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func emitFreshLoopStep(emit func(runtime.Event), sessID, text string) {
	if sessID != "" {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: sessID})
	}
	emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t-" + sessID, ToolName: "shell", ToolInput: "echo step"})
	emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "t-" + sessID, ToolName: "shell", ToolOutput: "ok", ToolStatus: "ok"})
	if text != "" {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: text})
	}
}

func startFreshLoopTopic(t *testing.T, eng *Engine, st *store.Store, title, prompt string, idOut *string) store.Topic {
	t.Helper()
	ctx := context.Background()
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 15)
	tp := mustTopic(t, st, store.Topic{Title: title, LeadAgentID: "claude"})
	if idOut != nil {
		*idOut = tp.ID
	}
	_, _ = st.SetTopicFreshLoopPrompt(ctx, tp.ID, prompt)
	_, _ = st.SetTopicFreshLoopMode(ctx, tp.ID, true)
	if started, err := eng.StartFreshLoopTopic(ctx, tp.ID); err != nil || !started {
		t.Fatalf("StartFreshLoopTopic: started=%v err=%v", started, err)
	}
	return tp
}

func waitFreshLoopSettled(t *testing.T, eng *Engine, st *store.Store, topicID, desc string) {
	t.Helper()
	waitUntil(t, 15*time.Second, func() bool {
		cur, err := st.GetTopic(context.Background(), topicID)
		return err == nil && !cur.FreshLoopMode && cur.Status == store.TopicIdle
	}, desc)
	eng.Wait()
}

func TestFreshLoopRestartsSessionDropsHistoryAndDeliversHumanOnce(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var prompts, sessions []string
	var topicID string
	var callNum int

	var eng *Engine
	var st *store.Store
	eng, st = setupEngineWithSelf(t, func(eng *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		callNum++
		n := callNum
		prompts = append(prompts, req.Prompt)
		sessions = append(sessions, req.SessionID)
		mu.Unlock()

		emitFreshLoopStep(emit, fmt.Sprintf("fresh-sess-%d", n), fmt.Sprintf("ROUND_%d_PLAN_DO_NOT_INHERIT", n))

		if n == 2 || n >= 4 {
			// Pause loop cleanly at the end of round 2 / round 4 without racing stepDelay.
			_, _ = st.SetTopicFreshLoopMode(context.Background(), topicID, false)
		}
	})
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 10*time.Millisecond, 5*time.Millisecond, 15)

	// Pre-populate prior history before enabling Fresh Loop.
	tp := mustTopic(t, st, store.Topic{Title: "冷启循环测试", LeadAgentID: "claude"})
	topicID = tp.ID
	_, err := st.CreateMessage(context.Background(), store.Message{
		TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser,
		SenderName: "用户", Content: "OLD_HISTORY_BEFORE_FRESH_LOOP", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatalf("seed old message: %v", err)
	}
	if _, err := st.SetTopicFreshLoopPrompt(context.Background(), tp.ID, "BOOTSTRAP_GUIDE_READ_DOCS"); err != nil {
		t.Fatalf("set fresh loop prompt: %v", err)
	}
	if _, err := st.SetTopicFreshLoopMode(context.Background(), tp.ID, true); err != nil {
		t.Fatalf("enable fresh loop: %v", err)
	}
	if started, err := eng.StartFreshLoopTopic(context.Background(), tp.ID); err != nil || !started {
		t.Fatalf("StartFreshLoopTopic: started=%v err=%v", started, err)
	}

	waitFreshLoopSettled(t, eng, st, tp.ID, "phase 1 stopped after 2 rounds")

	// Re-enable Fresh Loop and post a human interjection — it must appear once (round 3) and vanish on round 4.
	if _, err := st.SetTopicFreshLoopMode(context.Background(), tp.ID, true); err != nil {
		t.Fatalf("re-enable fresh loop: %v", err)
	}
	mustPost(t, eng, tp.ID, "HUMAN_STEER_CLOUD_VIEW")

	waitFreshLoopSettled(t, eng, st, tp.ID, "phase 2 stopped after 4 total rounds")

	mu.Lock()
	defer mu.Unlock()
	if len(prompts) < 4 {
		t.Fatalf("expected at least 4 rounds, got %d", len(prompts))
	}
	for i := 0; i < 4; i++ {
		if sessions[i] != "" {
			t.Fatalf("round %d resumed session %q; expected fresh empty session every round", i+1, sessions[i])
		}
		if !strings.Contains(prompts[i], "BOOTSTRAP_GUIDE_READ_DOCS") {
			t.Fatalf("round %d missing bootstrap prompt:\n%s", i+1, prompts[i])
		}
		if strings.Contains(prompts[i], "OLD_HISTORY_BEFORE_FRESH_LOOP") {
			t.Fatalf("round %d leaked pre-existing history:\n%s", i+1, prompts[i])
		}
		if strings.Contains(prompts[i], "ROUND_") {
			t.Fatalf("round %d leaked previous round reply/plan:\n%s", i+1, prompts[i])
		}
		if strings.Contains(prompts[i], "rsi-evolution") || strings.Contains(prompts[i], "RSI 模式") {
			t.Fatalf("round %d leaked RSI boilerplate:\n%s", i+1, prompts[i])
		}
	}
	if strings.Contains(prompts[0], "HUMAN_STEER_CLOUD_VIEW") || strings.Contains(prompts[1], "HUMAN_STEER_CLOUD_VIEW") {
		t.Fatalf("rounds 1-2 unexpectedly contained later human steer")
	}
	if !strings.Contains(prompts[2], "HUMAN_STEER_CLOUD_VIEW") {
		t.Fatalf("round 3 missing one-shot human interjection:\n%s", prompts[2])
	}
	if strings.Contains(prompts[3], "HUMAN_STEER_CLOUD_VIEW") {
		t.Fatalf("round 4 replayed already-delivered human interjection:\n%s", prompts[3])
	}
}

func TestFreshLoopPausesAfterThreeToollessRounds(t *testing.T) {
	t.Parallel()
	var calls int
	eng, st := setupEngineWithSelf(t, func(eng *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		calls++
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "无工具纯文字汇报"})
	})
	tp := startFreshLoopTopic(t, eng, st, "冷启空轮熔断", "只做一步", nil)

	waitUntil(t, 15*time.Second, func() bool {
		cur, err := st.GetTopic(context.Background(), tp.ID)
		return err == nil && !cur.FreshLoopMode && cur.Status == store.TopicNeedsReply
	}, "paused after 3 consecutive tool-less rounds")
	eng.Wait()

	if calls != 3 {
		t.Fatalf("expected 3 tool-less rounds before auto-pause, got %d", calls)
	}
}

func TestFreshLoopSteerEmptyTailRecoversWithMessageAndFreshSession(t *testing.T) {
	t.Parallel()
	firstDelta := make(chan struct{}, 1)
	var mu sync.Mutex
	var prompts, sessions []string
	var callNum int
	var topicID string
	var eng *Engine
	var st *store.Store

	eng, st = setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		mu.Lock()
		callNum++
		n := callNum
		prompts = append(prompts, req.Prompt)
		sessions = append(sessions, req.SessionID)
		mu.Unlock()

		emitFreshLoopStep(emit, fmt.Sprintf("fl-empty-%d", n), fmt.Sprintf("round-%d-out", n))
		if n == 1 {
			select {
			case firstDelta <- struct{}{}:
			default:
			}
			// Receive steer A then exit cleanly without post-steer output (empty split tail).
			select {
			case <-steerCh:
			case <-ctx.Done():
			}
			return
		}
		if n >= 3 {
			_, _ = st.SetTopicFreshLoopMode(context.Background(), topicID, false)
		}
	})
	tp := startFreshLoopTopic(t, eng, st, "空尾补跑", "BOOTSTRAP_EMPTY_TAIL", &topicID)
	<-firstDelta

	if _, err := eng.PostUserMessage(context.Background(), PostInput{
		TopicID: tp.ID, Content: "STEER_A_EMPTY_TAIL", Delivery: DeliverySteer,
	}); err != nil {
		t.Fatalf("PostUserMessage steer A: %v", err)
	}

	waitFreshLoopSettled(t, eng, st, tp.ID, "empty-tail recovery + follow-up round settled")

	mu.Lock()
	defer mu.Unlock()
	if len(prompts) < 3 {
		t.Fatalf("expected >= 3 turns, got %d", len(prompts))
	}
	if sessions[1] != "" || sessions[2] != "" {
		t.Fatalf("expected fresh empty sessions on recovery and next round, got %q", sessions)
	}
	if !strings.Contains(prompts[1], "STEER_A_EMPTY_TAIL") {
		t.Fatalf("recovery round 2 lost unanswered steer A:\n%s", prompts[1])
	}
	if strings.Contains(prompts[2], "STEER_A_EMPTY_TAIL") {
		t.Fatalf("round 3 replayed already-recovered steer A:\n%s", prompts[2])
	}
}

func TestFreshLoopUnansweredSteerThenInterruptPreservesBoth(t *testing.T) {
	t.Parallel()
	firstDelta := make(chan struct{}, 1)
	steerArrived := make(chan struct{}, 1)
	var mu sync.Mutex
	var prompts, sessions []string
	var callNum int
	var topicID string
	var eng *Engine
	var st *store.Store

	eng, st = setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		mu.Lock()
		callNum++
		n := callNum
		prompts = append(prompts, req.Prompt)
		sessions = append(sessions, req.SessionID)
		mu.Unlock()

		emitFreshLoopStep(emit, fmt.Sprintf("fl-int-%d", n), fmt.Sprintf("round-%d-out", n))
		if n == 1 {
			select {
			case firstDelta <- struct{}{}:
			default:
			}
			select {
			case <-steerCh:
				select {
				case steerArrived <- struct{}{}:
				default:
				}
				// Hold without answering steer A until interrupted by B.
				<-ctx.Done()
			case <-ctx.Done():
			}
			return
		}
		if n >= 3 {
			_, _ = st.SetTopicFreshLoopMode(context.Background(), topicID, false)
		}
	})
	tp := startFreshLoopTopic(t, eng, st, "未答再打断", "BOOTSTRAP_STEER_INT", &topicID)
	<-firstDelta

	if _, err := eng.PostUserMessage(context.Background(), PostInput{
		TopicID: tp.ID, Content: "STEER_A_UNANSWERED", Delivery: DeliverySteer,
	}); err != nil {
		t.Fatalf("PostUserMessage steer A: %v", err)
	}
	<-steerArrived

	if _, err := eng.PostUserMessage(context.Background(), PostInput{
		TopicID: tp.ID, Content: "INTERRUPT_B", Delivery: DeliveryInterrupt,
	}); err != nil {
		t.Fatalf("PostUserMessage interrupt B: %v", err)
	}

	waitFreshLoopSettled(t, eng, st, tp.ID, "interrupt replacement + next round settled")

	mu.Lock()
	defer mu.Unlock()
	if len(prompts) < 3 {
		t.Fatalf("expected >= 3 turns, got %d", len(prompts))
	}
	if sessions[1] != "" {
		t.Fatalf("expected fresh empty session on replacement round, got %q", sessions[1])
	}
	if !strings.Contains(prompts[1], "STEER_A_UNANSWERED") || !strings.Contains(prompts[1], "INTERRUPT_B") {
		t.Fatalf("replacement round 2 must preserve both unanswered A and interrupt B:\n%s", prompts[1])
	}
	if strings.Contains(prompts[2], "STEER_A_UNANSWERED") || strings.Contains(prompts[2], "INTERRUPT_B") {
		t.Fatalf("round 3 replayed already-delivered messages:\n%s", prompts[2])
	}
}

func TestFreshLoopQueueDispatchSteerDoesNotReplayNextRound(t *testing.T) {
	t.Parallel()
	firstDelta := make(chan struct{}, 1)
	var mu sync.Mutex
	var prompts []string
	var callNum int
	var topicID string
	var eng *Engine
	var st *store.Store

	eng, st = setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		mu.Lock()
		callNum++
		n := callNum
		prompts = append(prompts, req.Prompt)
		mu.Unlock()

		emitFreshLoopStep(emit, fmt.Sprintf("fl-qsteer-%d", n), fmt.Sprintf("round-%d-out", n))
		if n == 1 {
			select {
			case firstDelta <- struct{}{}:
			default:
			}
			select {
			case <-steerCh:
				// Answer the queued steer inside round 1 before completing.
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "answered queued steer A"})
			case <-ctx.Done():
			}
			return
		}
		if n >= 2 {
			_, _ = st.SetTopicFreshLoopMode(context.Background(), topicID, false)
		}
	})
	tp := startFreshLoopTopic(t, eng, st, "队列转插话", "BOOTSTRAP_QSTEER", &topicID)
	<-firstDelta

	posted, err := eng.PostUserMessage(context.Background(), PostInput{
		TopicID: tp.ID, Content: "QUEUED_STEER_A", Delivery: DeliveryQueue,
	})
	if err != nil || posted.QueuedEntry == nil {
		t.Fatalf("PostUserMessage queue A: err=%v entry=%v", err, posted.QueuedEntry)
	}
	if _, err := eng.DispatchTopicQueueEntry(context.Background(), tp.ID, posted.QueuedEntry.ID, DispatchQueueInput{
		Targets: []DispatchTargetAction{{AgentID: "claude", Mode: DispatchModeSteer}},
	}); err != nil {
		t.Fatalf("DispatchTopicQueueEntry(DispatchModeSteer): %v", err)
	}

	waitFreshLoopSettled(t, eng, st, tp.ID, "queue steer + next round settled")

	mu.Lock()
	defer mu.Unlock()
	if len(prompts) < 2 {
		t.Fatalf("expected >= 2 turns, got %d", len(prompts))
	}
	if strings.Contains(prompts[1], "QUEUED_STEER_A") {
		t.Fatalf("round 2 replayed already-answered queued steer A:\n%s", prompts[1])
	}
}

func TestFreshLoopDefaultAutoInterjectionDefersToNextFreshRound(t *testing.T) {
	t.Parallel()
	firstDelta := make(chan struct{}, 1)
	releaseRound1 := make(chan struct{})
	var mu sync.Mutex
	var prompts []string
	var steeredInRound1 bool
	var callNum int
	var topicID string
	var eng *Engine
	var st *store.Store

	eng, st = setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		mu.Lock()
		callNum++
		n := callNum
		prompts = append(prompts, req.Prompt)
		mu.Unlock()

		emitFreshLoopStep(emit, fmt.Sprintf("fl-auto-%d", n), fmt.Sprintf("round-%d-out", n))
		if n == 1 {
			select {
			case firstDelta <- struct{}{}:
			default:
			}
			select {
			case <-steerCh:
				mu.Lock()
				steeredInRound1 = true
				mu.Unlock()
			case <-releaseRound1:
			case <-ctx.Done():
			}
			return
		}
		if n >= 3 {
			_, _ = st.SetTopicFreshLoopMode(context.Background(), topicID, false)
		}
	})
	tp := startFreshLoopTopic(t, eng, st, "默认下轮带一次", "BOOTSTRAP_AUTO", &topicID)
	<-firstDelta

	if _, err := eng.PostUserMessage(context.Background(), PostInput{
		TopicID: tp.ID, Content: "AUTO_NEXT_ROUND_MSG", Delivery: DeliveryAuto,
	}); err != nil {
		t.Fatalf("PostUserMessage auto: %v", err)
	}
	close(releaseRound1)

	waitFreshLoopSettled(t, eng, st, tp.ID, "auto next-round delivery + follow-up settled")

	mu.Lock()
	defer mu.Unlock()
	if steeredInRound1 {
		t.Fatalf("default DeliveryAuto must defer to next fresh round instead of mid-turn steering round 1")
	}
	if len(prompts) < 3 {
		t.Fatalf("expected >= 3 turns, got %d", len(prompts))
	}
	if !strings.Contains(prompts[1], "AUTO_NEXT_ROUND_MSG") {
		t.Fatalf("round 2 missing deferred auto human message:\n%s", prompts[1])
	}
	if strings.Contains(prompts[2], "AUTO_NEXT_ROUND_MSG") {
		t.Fatalf("round 3 replayed auto human message:\n%s", prompts[2])
	}
}

func TestFreshLoopCancelledQueuedAutoIsNotExecuted(t *testing.T) {
	t.Parallel()
	firstDelta := make(chan struct{}, 1)
	releaseRound1 := make(chan struct{})
	var mu sync.Mutex
	var prompts []string
	var callNum int
	var topicID string
	var eng *Engine
	var st *store.Store

	eng, st = setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		mu.Lock()
		callNum++
		n := callNum
		prompts = append(prompts, req.Prompt)
		mu.Unlock()

		emitFreshLoopStep(emit, fmt.Sprintf("fl-cancelq-%d", n), fmt.Sprintf("round-%d-out", n))
		if n == 1 {
			select {
			case firstDelta <- struct{}{}:
			default:
			}
			select {
			case <-releaseRound1:
			case <-ctx.Done():
			}
			return
		}
		if n >= 2 {
			_, _ = st.SetTopicFreshLoopMode(context.Background(), topicID, false)
		}
	})
	tp := startFreshLoopTopic(t, eng, st, "取消排队不执行", "BOOTSTRAP_CANCELQ", &topicID)
	<-firstDelta

	posted, err := eng.PostUserMessage(context.Background(), PostInput{
		TopicID: tp.ID, Content: "CANCELLED_AUTO_A", Delivery: DeliveryAuto,
	})
	if err != nil || !posted.Queued || posted.QueuedEntry == nil {
		t.Fatalf("expected busy Fresh Loop Auto to defer into queue, got err=%v queued=%v entry=%v", err, posted.Queued, posted.QueuedEntry)
	}
	if _, err := eng.DeleteTopicQueueEntry(context.Background(), tp.ID, posted.QueuedEntry.ID, false); err != nil {
		t.Fatalf("DeleteTopicQueueEntry(recall=false): %v", err)
	}
	close(releaseRound1)

	waitFreshLoopSettled(t, eng, st, tp.ID, "round 2 settled without cancelled entry")

	mu.Lock()
	defer mu.Unlock()
	if len(prompts) < 2 {
		t.Fatalf("expected >= 2 turns, got %d", len(prompts))
	}
	if strings.Contains(prompts[1], "CANCELLED_AUTO_A") {
		t.Fatalf("round 2 executed cancelled queued Auto message:\n%s", prompts[1])
	}
}

func TestFreshLoopDispatchNowBPreservesEarlierQueuedA(t *testing.T) {
	t.Parallel()
	firstDelta := make(chan struct{}, 1)
	var mu sync.Mutex
	var prompts []string
	var callNum int
	var topicID string
	var eng *Engine
	var st *store.Store

	eng, st = setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		mu.Lock()
		callNum++
		n := callNum
		prompts = append(prompts, req.Prompt)
		mu.Unlock()

		emitFreshLoopStep(emit, fmt.Sprintf("fl-ab-%d", n), fmt.Sprintf("round-%d-out", n))
		if n == 1 {
			select {
			case firstDelta <- struct{}{}:
			default:
			}
			select {
			case text := <-steerCh:
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ACK:" + text})
			case <-ctx.Done():
			}
			return
		}
		if n >= 3 {
			_, _ = st.SetTopicFreshLoopMode(context.Background(), topicID, false)
		}
	})
	tp := startFreshLoopTopic(t, eng, st, "插队B不跳过A", "BOOTSTRAP_AB", &topicID)
	<-firstDelta

	resA, err := eng.PostUserMessage(context.Background(), PostInput{
		TopicID: tp.ID, Content: "QUEUED_AUTO_A", Delivery: DeliveryAuto,
	})
	if err != nil || !resA.Queued || resA.QueuedEntry == nil {
		t.Fatalf("post A: err=%v queued=%v", err, resA.Queued)
	}
	resB, err := eng.PostUserMessage(context.Background(), PostInput{
		TopicID: tp.ID, Content: "QUEUED_AUTO_B", Delivery: DeliveryAuto,
	})
	if err != nil || !resB.Queued || resB.QueuedEntry == nil {
		t.Fatalf("post B: err=%v queued=%v", err, resB.Queued)
	}
	if _, err := eng.DispatchTopicQueueEntry(context.Background(), tp.ID, resB.QueuedEntry.ID, DispatchQueueInput{
		Targets: []DispatchTargetAction{{AgentID: "claude", Mode: DispatchModeNow}},
	}); err != nil {
		t.Fatalf("DispatchTopicQueueEntry(B, Now): %v", err)
	}

	waitFreshLoopSettled(t, eng, st, tp.ID, "A drained in round 2 and round 3 settled")

	mu.Lock()
	defer mu.Unlock()
	if len(prompts) < 3 {
		t.Fatalf("expected >= 3 turns, got %d", len(prompts))
	}
	if !strings.Contains(prompts[1], "QUEUED_AUTO_A") {
		t.Fatalf("round 2 skipped earlier queued A after B dispatched now:\n%s", prompts[1])
	}
	if strings.Contains(prompts[1], "QUEUED_AUTO_B") {
		t.Fatalf("round 2 replayed already-answered B:\n%s", prompts[1])
	}
	if strings.Contains(prompts[2], "QUEUED_AUTO_A") || strings.Contains(prompts[2], "QUEUED_AUTO_B") {
		t.Fatalf("round 3 replayed A or B:\n%s", prompts[2])
	}
}

func TestFreshLoopApprovalReceiptSkipGuardAndHandoffReturn(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("decision receipt delivered once and skip resumes loop", func(t *testing.T) {
		t.Parallel()
		var mu sync.Mutex
		var prompts, sessions []string
		var topicID string
		var card1, card2 store.Approval
		var callNum int
		var eng *Engine
		var st *store.Store

		eng, st = setupEngineWithSelf(t, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			mu.Lock()
			callNum++
			n := callNum
			prompts = append(prompts, req.Prompt)
			sessions = append(sessions, req.SessionID)
			mu.Unlock()

			emitFreshLoopStep(emit, fmt.Sprintf("fl-apr-%d", n), "")
			switch n {
			case 1:
				var err error
				card1, err = eng.CreateApproval(runCtx, CreateApprovalInput{
					TopicID: topicID, FromAgentID: "claude", Kind: store.ApprovalKindDecision, Title: "选方案",
					Options: []store.ApprovalOption{{ID: "opt-a", Label: "方案A"}, {ID: "opt-b", Label: "方案B"}},
				})
				if err != nil {
					t.Errorf("create card1: %v", err)
				}
			case 3:
				var err error
				card2, err = eng.CreateApproval(runCtx, CreateApprovalInput{
					TopicID: topicID, FromAgentID: "claude", Kind: store.ApprovalKindDecision, Title: "可跳过问题",
				})
				if err != nil {
					t.Errorf("create card2: %v", err)
				}
			case 4:
				_, _ = st.SetTopicFreshLoopMode(context.Background(), topicID, false)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: fmt.Sprintf("ROUND_%d_OUTPUT", n)})
		})
		tp := startFreshLoopTopic(t, eng, st, "冷启拍板闭环", "BOOTSTRAP_APPROVAL", &topicID)
		waitUntil(t, 10*time.Second, func() bool {
			cur, err := st.GetTopic(ctx, tp.ID)
			return err == nil && cur.Status == store.TopicNeedsReply && card1.ID != ""
		}, "paused on decision card 1")

		// Even if topic status was forced idle before restart, pending approval must block StartFreshLoopTopic.
		_, _ = st.UpdateTopicStatus(ctx, tp.ID, store.TopicIdle, "", "")
		if started, err := eng.StartFreshLoopTopic(ctx, tp.ID); err != nil || started {
			t.Fatalf("pending approval must block StartFreshLoopTopic, got started=%v err=%v", started, err)
		}

		// Resolving card1 wakes lead with choice + note once; round 3 must not replay it.
		if _, err := eng.ResolveApproval(ctx, ResolveApprovalInput{
			ApprovalID: card1.ID, Decision: "choose", Option: "opt-b", Reason: "优先低成本",
		}); err != nil {
			t.Fatalf("ResolveApproval choose: %v", err)
		}
		waitUntil(t, 10*time.Second, func() bool {
			cur, err := st.GetTopic(ctx, tp.ID)
			return err == nil && cur.Status == store.TopicNeedsReply && card2.ID != ""
		}, "paused on decision card 2")

		// Skipping card2 must resume Fresh Loop cleanly to round 4 instead of stranding in idle.
		if _, err := eng.ResolveApproval(ctx, ResolveApprovalInput{ApprovalID: card2.ID, Decision: "skip"}); err != nil {
			t.Fatalf("ResolveApproval skip: %v", err)
		}
		waitFreshLoopSettled(t, eng, st, tp.ID, "round 4 resumed after skip and settled")

		mu.Lock()
		defer mu.Unlock()
		if len(prompts) != 4 {
			t.Fatalf("expected 4 rounds, got %d", len(prompts))
		}
		for i, s := range sessions {
			if s != "" {
				t.Fatalf("round %d resumed session %q", i+1, s)
			}
		}
		if !strings.Contains(prompts[1], "方案B") || !strings.Contains(prompts[1], "优先低成本") {
			t.Fatalf("round 2 lost decision receipt:\n%s", prompts[1])
		}
		if strings.Contains(prompts[1], "ROUND_1_OUTPUT") {
			t.Fatalf("round 2 leaked round 1 output:\n%s", prompts[1])
		}
		if strings.Contains(prompts[2], "方案B") || strings.Contains(prompts[2], "优先低成本") {
			t.Fatalf("round 3 replayed decision receipt:\n%s", prompts[2])
		}
	})

	t.Run("peer handoff return and subtopic return wait and deliver once", func(t *testing.T) {
		t.Parallel()
		var mu sync.Mutex
		var leadPrompts []string
		var topicID, subID string
		var leadCalls int
		var eng *Engine
		var st *store.Store

		eng, st = setupEngineWithSelf(t, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			emitFreshLoopStep(emit, "s-"+req.AgentID, "")
			if req.AgentID == "codex" {
				if strings.Contains(req.Prompt, "SUBTOPIC_WORK") {
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "SUBTOPIC_RESULT_99"})
					return
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "CODEX_REVIEW_FINDING_42"})
				return
			}
			mu.Lock()
			leadCalls++
			n := leadCalls
			leadPrompts = append(leadPrompts, req.Prompt)
			mu.Unlock()
			switch n {
			case 1:
				if _, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID: topicID, FromAgentID: "claude", Targets: []string{"codex"}, Goal: "审校一下", ThenNotify: "claude",
				}); err != nil {
					t.Errorf("QueueHandoff: %v", err)
				}
			case 2:
				// Create a pending return subtopic while round 2 finishes; parent must wait instead of spinning.
				sub, err := st.CreateTopic(ctx, store.Topic{
					Title: "子话题", Status: store.TopicWorking, IsSubtopic: true,
					SourceTopicID: topicID, ReturnTopicID: topicID, ReturnAgentID: "claude",
				}, nil)
				if err != nil {
					t.Errorf("create subtopic: %v", err)
				}
				mu.Lock()
				subID = sub.ID
				mu.Unlock()
			case 4:
				_, _ = st.SetTopicFreshLoopMode(context.Background(), topicID, false)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: fmt.Sprintf("LEAD_ROUND_%d", n)})
		})
		tp := startFreshLoopTopic(t, eng, st, "冷启协同闭环", "BOOTSTRAP_COLLAB", &topicID)

		waitUntil(t, 10*time.Second, func() bool {
			cur, err := st.GetTopic(ctx, tp.ID)
			return err == nil && strings.Contains(cur.StatusNote, "等待 1 个子话题回传")
		}, "parent waiting for pending subtopic return")
		time.Sleep(40 * time.Millisecond)
		mu.Lock()
		callsWhileWaiting := leadCalls
		curSubID := subID
		mu.Unlock()
		if callsWhileWaiting != 2 {
			t.Fatalf("parent spun while waiting for subtopic: leadCalls=%d", callsWhileWaiting)
		}

		// Finish subtopic so it returns cleanly to the waiting Fresh Loop lead.
		mustPost(t, eng, curSubID, "@codex SUBTOPIC_WORK")
		waitFreshLoopSettled(t, eng, st, tp.ID, "subtopic returned and round 4 settled")

		mu.Lock()
		defer mu.Unlock()
		if len(leadPrompts) != 4 {
			t.Fatalf("expected 4 lead rounds, got %d", len(leadPrompts))
		}
		if !strings.Contains(leadPrompts[1], "CODEX_REVIEW_FINDING_42") {
			t.Fatalf("round 2 lost peer handoff return:\n%s", leadPrompts[1])
		}
		if strings.Contains(leadPrompts[2], "CODEX_REVIEW_FINDING_42") || !strings.Contains(leadPrompts[2], "SUBTOPIC_RESULT_99") {
			t.Fatalf("round 3 must contain subtopic return without replaying peer handoff:\n%s", leadPrompts[2])
		}
		if strings.Contains(leadPrompts[3], "SUBTOPIC_RESULT_99") {
			t.Fatalf("round 4 replayed subtopic return:\n%s", leadPrompts[3])
		}
	})

	t.Run("manual stop of sole spawned subtopic resumes waiting parent without fake return", func(t *testing.T) {
		t.Parallel()
		subStarted := make(chan struct{}, 1)
		var mu sync.Mutex
		var topicID, subID string
		var leadCalls int
		var eng *Engine
		var st *store.Store

		eng, st = setupEngineWithSelf(t, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			if req.AgentID == "codex" {
				emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-sub"})
				select {
				case subStarted <- struct{}{}:
				default:
				}
				<-runCtx.Done()
				return
			}
			mu.Lock()
			leadCalls++
			n := leadCalls
			mu.Unlock()
			emitFreshLoopStep(emit, fmt.Sprintf("fl-stopsub-%d", n), fmt.Sprintf("ROUND_%d", n))
			if n == 1 {
				res, err := eng.SpawnSubtopic(runCtx, SpawnSubtopicRequest{
					SourceTopicID: topicID, FromAgentID: "claude", Title: "手停子线",
					Targets: []string{"codex"}, ThenNotify: "claude", Prompt: "长任务",
				})
				if err != nil {
					t.Errorf("SpawnSubtopic: %v", err)
					return
				}
				mu.Lock()
				subID = res.Topic.ID
				mu.Unlock()
			} else {
				_, _ = st.SetTopicFreshLoopMode(context.Background(), topicID, false)
			}
		})
		tp := startFreshLoopTopic(t, eng, st, "子线手停不死等", "BOOTSTRAP_STOPSUB", &topicID)

		<-subStarted
		waitUntil(t, 10*time.Second, func() bool {
			cur, err := st.GetTopic(ctx, tp.ID)
			return err == nil && strings.Contains(cur.StatusNote, "等待 1 个子话题回传")
		}, "parent waiting on spawned subtopic")

		mu.Lock()
		curSubID := subID
		mu.Unlock()
		if err := eng.StopRunning(curSubID, ""); err != nil {
			t.Fatalf("StopRunning(sub): %v", err)
		}
		waitFreshLoopSettled(t, eng, st, tp.ID, "parent resumed round 2 after manual subtopic stop")

		mu.Lock()
		gotCalls := leadCalls
		mu.Unlock()
		if gotCalls != 2 {
			t.Fatalf("expected parent to run 2 rounds, got %d", gotCalls)
		}
		for _, m := range mustMessages(t, st, tp.ID) {
			if m.SenderType == store.SenderSystem {
				t.Fatalf("manual subtopic stop must not emit return message to parent, got %+v", m)
			}
		}
	})
}

func TestFreshLoopTransientErrorUsesEndlessBackoff(t *testing.T) {
	t.Parallel()
	var attempts int
	var topicID string
	var eng *Engine
	var st *store.Store

	eng, st = setupEngineWithSelf(t, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		attempts++
		if attempts <= 3 {
			emit(runtime.Event{Kind: runtime.EventError, Err: "connection reset by peer"})
			return
		}
		emitFreshLoopStep(emit, "", "recovered")
		_, _ = st.SetTopicFreshLoopMode(context.Background(), topicID, false)
	})
	// Normal topics cap transient retries at len(retryDelays)=2; Fresh Loop must use endless backoff past 3 failures.
	eng.SetTransientRetryDelays([]time.Duration{2 * time.Millisecond, 2 * time.Millisecond})
	tp := startFreshLoopTopic(t, eng, st, "冷启瞬态退避", "BOOTSTRAP_RETRY", &topicID)
	waitFreshLoopSettled(t, eng, st, tp.ID, "recovered after 3 transient failures")
	if attempts != 4 {
		t.Fatalf("expected 4 attempts (3 transient failures + 1 success), got %d", attempts)
	}
}
