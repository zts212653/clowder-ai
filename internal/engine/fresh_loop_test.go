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

func TestFreshLoopRestartsSessionDropsHistoryAndDeliversHumanOnce(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var prompts, sessions []string
	var topicID string
	var callNum int

	eng, st := setupEngineWithSelf(t, func(eng *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		callNum++
		n := callNum
		prompts = append(prompts, req.Prompt)
		sessions = append(sessions, req.SessionID)
		mu.Unlock()

		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: fmt.Sprintf("fresh-sess-%d", n)})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: fmt.Sprintf("t-%d", n), ToolName: "shell", ToolInput: "echo step"})
		emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: fmt.Sprintf("t-%d", n), ToolName: "shell", ToolOutput: "ok", ToolStatus: "ok"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: fmt.Sprintf("ROUND_%d_PLAN_DO_NOT_INHERIT", n)})

		if n == 2 {
			// Pause loop right after round 2 completes so we can cleanly post a human interjection.
			go func() {
				time.Sleep(15 * time.Millisecond)
				eng.Cancel(topicID, "")
			}()
		} else if n >= 4 {
			go func() {
				time.Sleep(15 * time.Millisecond)
				eng.Cancel(topicID, "")
			}()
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

	waitUntil(t, 15*time.Second, func() bool {
		cur, gErr := st.GetTopic(context.Background(), tp.ID)
		return gErr == nil && !cur.FreshLoopMode && cur.Status == store.TopicIdle
	}, "phase 1 stopped after 2 rounds")
	eng.Wait()

	// Re-enable Fresh Loop and post a human interjection — it must appear once (round 3) and vanish on round 4.
	if _, err := st.SetTopicFreshLoopMode(context.Background(), tp.ID, true); err != nil {
		t.Fatalf("re-enable fresh loop: %v", err)
	}
	mustPost(t, eng, tp.ID, "HUMAN_STEER_CLOUD_VIEW")

	waitUntil(t, 15*time.Second, func() bool {
		cur, gErr := st.GetTopic(context.Background(), tp.ID)
		return gErr == nil && !cur.FreshLoopMode && cur.Status == store.TopicIdle
	}, "phase 2 stopped after 4 total rounds")
	eng.Wait()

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
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 15)

	tp := mustTopic(t, st, store.Topic{Title: "冷启空轮熔断", LeadAgentID: "claude"})
	_, _ = st.SetTopicFreshLoopPrompt(context.Background(), tp.ID, "只做一步")
	_, _ = st.SetTopicFreshLoopMode(context.Background(), tp.ID, true)
	if started, err := eng.StartFreshLoopTopic(context.Background(), tp.ID); err != nil || !started {
		t.Fatalf("StartFreshLoopTopic: started=%v err=%v", started, err)
	}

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
	var engRef *Engine
	var topicID string

	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		mu.Lock()
		callNum++
		n := callNum
		prompts = append(prompts, req.Prompt)
		sessions = append(sessions, req.SessionID)
		mu.Unlock()

		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: fmt.Sprintf("fl-empty-%d", n)})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: fmt.Sprintf("t-%d", n), ToolName: "shell", ToolInput: "echo step"})
		emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: fmt.Sprintf("t-%d", n), ToolName: "shell", ToolOutput: "ok", ToolStatus: "ok"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: fmt.Sprintf("round-%d-out", n)})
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
			go func() {
				time.Sleep(15 * time.Millisecond)
				engRef.Cancel(topicID, "")
			}()
		}
	})
	engRef = eng
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 15)

	tp := mustTopic(t, st, store.Topic{Title: "空尾补跑", LeadAgentID: "claude"})
	topicID = tp.ID
	_, _ = st.SetTopicFreshLoopPrompt(context.Background(), tp.ID, "BOOTSTRAP_EMPTY_TAIL")
	_, _ = st.SetTopicFreshLoopMode(context.Background(), tp.ID, true)
	if started, err := eng.StartFreshLoopTopic(context.Background(), tp.ID); err != nil || !started {
		t.Fatalf("StartFreshLoopTopic: started=%v err=%v", started, err)
	}
	<-firstDelta

	if _, err := eng.PostUserMessage(context.Background(), PostInput{
		TopicID: tp.ID, Content: "STEER_A_EMPTY_TAIL", Delivery: DeliverySteer,
	}); err != nil {
		t.Fatalf("PostUserMessage steer A: %v", err)
	}

	waitUntil(t, 15*time.Second, func() bool {
		cur, err := st.GetTopic(context.Background(), tp.ID)
		return err == nil && !cur.FreshLoopMode && cur.Status == store.TopicIdle
	}, "empty-tail recovery + follow-up round settled")
	eng.Wait()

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
	var engRef *Engine
	var topicID string

	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		mu.Lock()
		callNum++
		n := callNum
		prompts = append(prompts, req.Prompt)
		sessions = append(sessions, req.SessionID)
		mu.Unlock()

		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: fmt.Sprintf("fl-int-%d", n)})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: fmt.Sprintf("t-%d", n), ToolName: "shell", ToolInput: "echo step"})
		emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: fmt.Sprintf("t-%d", n), ToolName: "shell", ToolOutput: "ok", ToolStatus: "ok"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: fmt.Sprintf("round-%d-out", n)})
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
			go func() {
				time.Sleep(15 * time.Millisecond)
				engRef.Cancel(topicID, "")
			}()
		}
	})
	engRef = eng
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 15)

	tp := mustTopic(t, st, store.Topic{Title: "未答再打断", LeadAgentID: "claude"})
	topicID = tp.ID
	_, _ = st.SetTopicFreshLoopPrompt(context.Background(), tp.ID, "BOOTSTRAP_STEER_INT")
	_, _ = st.SetTopicFreshLoopMode(context.Background(), tp.ID, true)
	if started, err := eng.StartFreshLoopTopic(context.Background(), tp.ID); err != nil || !started {
		t.Fatalf("StartFreshLoopTopic: started=%v err=%v", started, err)
	}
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

	waitUntil(t, 15*time.Second, func() bool {
		cur, err := st.GetTopic(context.Background(), tp.ID)
		return err == nil && !cur.FreshLoopMode && cur.Status == store.TopicIdle
	}, "interrupt replacement + next round settled")
	eng.Wait()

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
	var engRef *Engine
	var topicID string

	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		mu.Lock()
		callNum++
		n := callNum
		prompts = append(prompts, req.Prompt)
		mu.Unlock()

		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: fmt.Sprintf("fl-qsteer-%d", n)})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: fmt.Sprintf("t-%d", n), ToolName: "shell", ToolInput: "echo step"})
		emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: fmt.Sprintf("t-%d", n), ToolName: "shell", ToolOutput: "ok", ToolStatus: "ok"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: fmt.Sprintf("round-%d-out", n)})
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
			go func() {
				time.Sleep(15 * time.Millisecond)
				engRef.Cancel(topicID, "")
			}()
		}
	})
	engRef = eng
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 15)

	tp := mustTopic(t, st, store.Topic{Title: "队列转插话", LeadAgentID: "claude"})
	topicID = tp.ID
	_, _ = st.SetTopicFreshLoopPrompt(context.Background(), tp.ID, "BOOTSTRAP_QSTEER")
	_, _ = st.SetTopicFreshLoopMode(context.Background(), tp.ID, true)
	if started, err := eng.StartFreshLoopTopic(context.Background(), tp.ID); err != nil || !started {
		t.Fatalf("StartFreshLoopTopic: started=%v err=%v", started, err)
	}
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

	waitUntil(t, 15*time.Second, func() bool {
		cur, err := st.GetTopic(context.Background(), tp.ID)
		return err == nil && !cur.FreshLoopMode && cur.Status == store.TopicIdle
	}, "queue steer + next round settled")
	eng.Wait()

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
	var engRef *Engine
	var topicID string

	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		mu.Lock()
		callNum++
		n := callNum
		prompts = append(prompts, req.Prompt)
		mu.Unlock()

		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: fmt.Sprintf("fl-auto-%d", n)})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: fmt.Sprintf("t-%d", n), ToolName: "shell", ToolInput: "echo step"})
		emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: fmt.Sprintf("t-%d", n), ToolName: "shell", ToolOutput: "ok", ToolStatus: "ok"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: fmt.Sprintf("round-%d-out", n)})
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
			go func() {
				time.Sleep(15 * time.Millisecond)
				engRef.Cancel(topicID, "")
			}()
		}
	})
	engRef = eng
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 15)

	tp := mustTopic(t, st, store.Topic{Title: "默认下轮带一次", LeadAgentID: "claude"})
	topicID = tp.ID
	_, _ = st.SetTopicFreshLoopPrompt(context.Background(), tp.ID, "BOOTSTRAP_AUTO")
	_, _ = st.SetTopicFreshLoopMode(context.Background(), tp.ID, true)
	if started, err := eng.StartFreshLoopTopic(context.Background(), tp.ID); err != nil || !started {
		t.Fatalf("StartFreshLoopTopic: started=%v err=%v", started, err)
	}
	<-firstDelta

	if _, err := eng.PostUserMessage(context.Background(), PostInput{
		TopicID: tp.ID, Content: "AUTO_NEXT_ROUND_MSG", Delivery: DeliveryAuto,
	}); err != nil {
		t.Fatalf("PostUserMessage auto: %v", err)
	}
	close(releaseRound1)

	waitUntil(t, 15*time.Second, func() bool {
		cur, err := st.GetTopic(context.Background(), tp.ID)
		return err == nil && !cur.FreshLoopMode && cur.Status == store.TopicIdle
	}, "auto next-round delivery + follow-up settled")
	eng.Wait()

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
	var engRef *Engine
	var topicID string

	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		mu.Lock()
		callNum++
		n := callNum
		prompts = append(prompts, req.Prompt)
		mu.Unlock()

		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: fmt.Sprintf("fl-cancelq-%d", n)})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: fmt.Sprintf("t-%d", n), ToolName: "shell", ToolInput: "echo step"})
		emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: fmt.Sprintf("t-%d", n), ToolName: "shell", ToolOutput: "ok", ToolStatus: "ok"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: fmt.Sprintf("round-%d-out", n)})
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
			go func() {
				time.Sleep(15 * time.Millisecond)
				engRef.Cancel(topicID, "")
			}()
		}
	})
	engRef = eng
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 15)

	tp := mustTopic(t, st, store.Topic{Title: "取消排队不执行", LeadAgentID: "claude"})
	topicID = tp.ID
	_, _ = st.SetTopicFreshLoopPrompt(context.Background(), tp.ID, "BOOTSTRAP_CANCELQ")
	_, _ = st.SetTopicFreshLoopMode(context.Background(), tp.ID, true)
	if started, err := eng.StartFreshLoopTopic(context.Background(), tp.ID); err != nil || !started {
		t.Fatalf("StartFreshLoopTopic: started=%v err=%v", started, err)
	}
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

	waitUntil(t, 15*time.Second, func() bool {
		cur, err := st.GetTopic(context.Background(), tp.ID)
		return err == nil && !cur.FreshLoopMode && cur.Status == store.TopicIdle
	}, "round 2 settled without cancelled entry")
	eng.Wait()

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
	var engRef *Engine
	var topicID string

	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		mu.Lock()
		callNum++
		n := callNum
		prompts = append(prompts, req.Prompt)
		mu.Unlock()

		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: fmt.Sprintf("fl-ab-%d", n)})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: fmt.Sprintf("t-%d", n), ToolName: "shell", ToolInput: "echo step"})
		emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: fmt.Sprintf("t-%d", n), ToolName: "shell", ToolOutput: "ok", ToolStatus: "ok"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: fmt.Sprintf("round-%d-out", n)})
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
			go func() {
				time.Sleep(15 * time.Millisecond)
				engRef.Cancel(topicID, "")
			}()
		}
	})
	engRef = eng
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 15)

	tp := mustTopic(t, st, store.Topic{Title: "插队B不跳过A", LeadAgentID: "claude"})
	topicID = tp.ID
	_, _ = st.SetTopicFreshLoopPrompt(context.Background(), tp.ID, "BOOTSTRAP_AB")
	_, _ = st.SetTopicFreshLoopMode(context.Background(), tp.ID, true)
	if started, err := eng.StartFreshLoopTopic(context.Background(), tp.ID); err != nil || !started {
		t.Fatalf("StartFreshLoopTopic: started=%v err=%v", started, err)
	}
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

	waitUntil(t, 15*time.Second, func() bool {
		cur, err := st.GetTopic(context.Background(), tp.ID)
		return err == nil && !cur.FreshLoopMode && cur.Status == store.TopicIdle
	}, "A drained in round 2 and round 3 settled")
	eng.Wait()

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
