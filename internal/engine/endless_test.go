package engine

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func waitUntil(t *testing.T, timeout time.Duration, cond func() bool, desc string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for: %s", desc)
}

func TestEndlessModeLoopsThroughDoneAndStopsOnlyOnCancel(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var roundsSeen []int
	var prompts []string
	var sessions []string
	var engRef *Engine
	var stRef *store.Store
	var topicID string
	var callNum int

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		callNum++
		n := callNum
		prompts = append(prompts, req.Prompt)
		sessions = append(sessions, req.SessionID)
		mu.Unlock()

		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: fmt.Sprintf("sess-%d", n)})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: fmt.Sprintf("t-%d", n), ToolName: "shell", ToolInput: "echo step"})
		emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: fmt.Sprintf("t-%d", n), ToolName: "shell", ToolOutput: "ok", ToolStatus: "ok"})

		// Try calling PingHuman mid-turn; endless mode must hard-block it.
		if n == 2 {
			if _, pErr := engRef.PingHuman(context.Background(), PingHumanInput{
				TopicID:     topicID,
				FromAgentID: req.AgentID,
				Reason:      "能帮我确认一下吗？",
			}); pErr == nil {
				t.Errorf("expected PingHuman to fail in endless mode")
			}
		}

		// Even when the coordinator outputs a plain final summary, endless mode must keep going.
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: fmt.Sprintf("第 %d 轮阶段汇报完成。", n)})

		tpNow, _ := stRef.GetTopic(context.Background(), topicID)
		mu.Lock()
		roundsSeen = append(roundsSeen, tpNow.EndlessRounds)
		mu.Unlock()

		// Once we hit round 3, simulate human clicking Stop (Cancel).
		if n >= 3 {
			go func() {
				time.Sleep(15 * time.Millisecond)
				engRef.Cancel(topicID, "")
			}()
		}
	})
	engRef = eng
	stRef = st
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 10*time.Millisecond, 5*time.Millisecond, 3)

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{
		Title:       "无穷模式测试",
		LeadAgentID: "claude",
		EndlessMode: true,
	}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	topicID = tp.ID

	if _, err := eng.PostUserMessage(ctx, PostInput{
		TopicID: tp.ID,
		Content: "开始持续跑实验",
	}); err != nil {
		t.Fatalf("post user message: %v", err)
	}

	waitUntil(t, 4*time.Second, func() bool {
		cur, gErr := st.GetTopic(ctx, tp.ID)
		return gErr == nil && !cur.EndlessMode && cur.Status == store.TopicIdle
	}, "topic canceled and settled to idle")

	eng.Wait()

	mu.Lock()
	defer mu.Unlock()
	if callNum < 3 {
		t.Fatalf("expected at least 3 autonomous rounds before Cancel, got %d", callNum)
	}
	// Session reset every 3 rounds: round 1 has "", round 2 resumes sess-1, round 3 resets to "".
	if sessions[0] != "" || sessions[1] != "sess-1" || sessions[2] != "" {
		t.Fatalf("unexpected CLI session progression (expected reset on round 3): sessions=%q rounds=%v", sessions, roundsSeen)
	}
	if !strings.Contains(prompts[1], "第 2 轮自动续推") {
		t.Fatalf("expected round 2 continuation prompt, got:\n%s", prompts[1])
	}
	if !strings.Contains(prompts[2], "系统自动换气") {
		t.Fatalf("expected round 3 fresh-session notice, got:\n%s", prompts[2])
	}

	// Ensure no synthetic human messages were injected.
	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	humanCount := 0
	for _, m := range msgs {
		if m.SenderType == store.SenderUser {
			humanCount++
		}
	}
	if humanCount != 1 {
		t.Fatalf("expected exactly 1 real human message, got %d", humanCount)
	}
	cur, _ := st.GetTopic(ctx, tp.ID)
	if cur.NeedsReplyNote != "" {
		t.Fatalf("expected empty NeedsReplyNote in endless mode, got %q", cur.NeedsReplyNote)
	}
}

func TestEndlessModeLongBackoffRetriesUntilSuccess(t *testing.T) {
	t.Parallel()
	var attempts atomic.Int32
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		n := attempts.Add(1)
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-retry"})
		if n <= 4 {
			// Exceeds normal bounded retry limit (2), must keep backing off until 5th attempt succeeds.
			emit(runtime.Event{Kind: runtime.EventError, Err: "HTTP 429 Too Many Requests: rate limit exceeded"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "限流恢复，继续执行成功。"})
	})
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond, 5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 0)

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{
		Title:       "429 长退避测试",
		LeadAgentID: "claude",
		EndlessMode: true,
	}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "死磕跑通"}); err != nil {
		t.Fatalf("post: %v", err)
	}

	waitUntil(t, 4*time.Second, func() bool {
		return attempts.Load() >= 5
	}, "5th attempt after 4x 429 retries")

	// Turn off endless mode gracefully so the test terminates after the 5th attempt finishes.
	cur, _ := st.GetTopic(ctx, tp.ID)
	cur.EndlessMode = false
	_, _ = st.UpdateTopic(ctx, cur)
	eng.Wait()

	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	var foundSuccess bool
	for _, m := range msgs {
		if m.SenderType == store.SenderAgent && m.Status == store.StatusComplete && strings.Contains(m.Content, "限流恢复") {
			foundSuccess = true
			if len(m.ToolEvents) < 8 {
				t.Fatalf("expected 4 pairs of retry tool events recorded on first recovery turn, got %d", len(m.ToolEvents))
			}
			break
		}
	}
	if !foundSuccess {
		t.Fatalf("expected completed agent reply after long backoff retries")
	}
}

func TestEndlessModeAuthFailureStillStops(t *testing.T) {
	t.Parallel()
	var attempts atomic.Int32
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		attempts.Add(1)
		emit(runtime.Event{Kind: runtime.EventError, Err: "HTTP 401 Unauthorized: invalid api key"})
	})
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 0)

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{
		Title:       "鉴权失败必停测试",
		LeadAgentID: "claude",
		EndlessMode: true,
	}, nil)
	_, _ = eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "开始"})
	eng.Wait()

	if attempts.Load() != 1 {
		t.Fatalf("expected auth error to fail immediately without endless looping, got %d attempts", attempts.Load())
	}
	cur, _ := st.GetTopic(ctx, tp.ID)
	if cur.Status != store.TopicError {
		t.Fatalf("expected TopicError on auth failure, got %q", cur.Status)
	}
}

func TestEndlessModePromptHidesPingAndInjectsIronRules(t *testing.T) {
	t.Parallel()
	lead := store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "claude", Available: true}
	peer := store.Agent{ID: "codex", Name: "codex", DisplayName: "Codex", Adapter: "codex", Available: true}
	tp := store.Topic{ID: "t1", LeadAgentID: "claude", EndlessMode: true, EndlessRounds: 4}

	sysLead := testBuildSystemPrompt(lead, tp, []store.Agent{lead, peer}, true, nil)
	if strings.Contains(sysLead, "主动 @ 人类") || strings.Contains(sysLead, `"$CLOWDER_BIN" ping`) {
		t.Fatalf("expected ping protocol hidden in endless mode system prompt, got:\n%s", sysLead)
	}
	if !strings.Contains(sysLead, "无穷模式运行铁律") {
		t.Fatalf("expected endless iron rules in coordinator prompt")
	}

	sysPeer := testBuildSystemPrompt(peer, tp, []store.Agent{lead, peer}, true, nil)
	if strings.Contains(sysPeer, `"$CLOWDER_BIN" ping`) {
		t.Fatalf("expected peer prompt in endless mode to also hide ping command")
	}
}

func TestRecoverEndlessTopicsOnColdStart(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "recover.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer func() { _ = st.Close() }()

	ctx := context.Background()
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true})

	// Topic 1: interrupted during cold shutdown -> MUST auto-resume.
	tpInterrupted, _ := st.CreateTopic(ctx, store.Topic{
		Title:       "冷重启续跑话题",
		LeadAgentID: "claude",
		EndlessMode: true,
		Status:      store.TopicWorking,
	}, nil)
	_, _ = st.CreateMessage(ctx, store.Message{
		TopicID:    tpInterrupted.ID,
		SenderType: store.SenderUser,
		Content:    "持续巡检",
		Status:     store.StatusComplete,
	})
	_, _ = st.CreateMessage(ctx, store.Message{
		TopicID:    tpInterrupted.ID,
		SenderType: store.SenderAgent,
		AgentID:    "claude",
		Status:     store.StatusStreaming,
	})

	// Topic 2: halted due to auth error -> must NOT auto-resume on boot.
	tpAuthErr, _ := st.CreateTopic(ctx, store.Topic{
		Title:       "鉴权错误话题",
		LeadAgentID: "claude",
		EndlessMode: true,
		Status:      store.TopicError,
		StatusNote:  "Claude 执行出错（登录或鉴权失效）：401",
	}, nil)
	_, _ = st.CreateMessage(ctx, store.Message{
		TopicID:    tpAuthErr.ID,
		SenderType: store.SenderUser,
		Content:    "开始",
		Status:     store.StatusComplete,
	})

	overflow, err := st.CreateTopic(ctx, store.Topic{
		Title: "上下文超限", LeadAgentID: "claude", EndlessMode: true, Status: store.TopicError,
		StatusNote: formatTopicErrorNote("Claude", "执行出错", ClassifyRuntimeError(nil, overflowSample), overflowSample, 0),
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{TopicID: overflow.ID, SenderType: store.SenderUser, Content: "继续", Status: store.StatusComplete}); err != nil {
		t.Fatal(err)
	}

	// Simulate cold boot cleanup.
	if _, err := st.MarkInterruptedStreamingMessages(ctx); err != nil {
		t.Fatalf("mark interrupted: %v", err)
	}

	var resumed atomic.Int32
	var engRef *Engine
	mock := runtime.NewMockRunner()
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		resumed.Add(1)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "冷重启后自动恢复推进！"})
		go func() {
			time.Sleep(10 * time.Millisecond)
			engRef.Cancel(tpInterrupted.ID, "")
		}()
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := New(st, reg)
	engRef = eng
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 0)

	count := len(eng.RecoverStartupTopics(ctx, nil))
	if count != 1 {
		t.Fatalf("expected exactly 1 endless topic recovered, got %d", count)
	}
	eng.Wait()

	if resumed.Load() < 1 {
		t.Fatalf("expected recovered topic to execute coordinator turn")
	}
	if cur, err := st.GetTopic(ctx, overflow.ID); err != nil || cur.Status != store.TopicError {
		t.Fatalf("overflow topic after restart: %s, %v", cur.Status, err)
	}
	curAuth, _ := st.GetTopic(ctx, tpAuthErr.ID)
	if curAuth.Status != store.TopicError {
		t.Fatalf("expected auth-failed topic to remain in TopicError, got %q", curAuth.Status)
	}
}

func TestEngineCancelAllCancelsEndlessTimerAndPreservesMode(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	started := make(chan struct{}, 1)
	eng, st := setupTestEngine(t, func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		select {
		case started <- struct{}{}:
		default:
		}
		<-runCtx.Done()
	})
	eng.SetEndlessTuningForTest([]time.Duration{10 * time.Minute}, 10*time.Minute, 10*time.Minute, 0)

	tp, err := st.CreateTopic(ctx, store.Topic{
		Title:       "关停取消无穷计时器",
		LeadAgentID: "claude",
		EndlessMode: true,
	}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	trigger, err := st.CreateMessage(ctx, store.Message{
		TopicID:    tp.ID,
		SenderType: store.SenderUser,
		Content:    "继续",
		Status:     store.StatusComplete,
	})
	if err != nil {
		t.Fatalf("create trigger: %v", err)
	}

	// Schedule a long sleeping endless cooldown timer AND a blocked running slot.
	eng.scheduleEndlessDispatch(tp.ID, "claude", "宪宪", trigger, 2, false, 10*time.Minute, 0)
	if _, err := eng.PostUserMessage(ctx, PostInput{
		TopicID: tp.ID,
		Content: "@宪宪 开始",
	}); err != nil {
		t.Fatalf("PostUserMessage: %v", err)
	}
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("mock agent did not start")
	}

	eng.CancelAll()
	waitCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if err := eng.WaitContext(waitCtx); err != nil {
		t.Fatalf("WaitContext did not unblock after CancelAll: %v", err)
	}

	// Persisted EndlessMode must remain enabled so RecoverEndlessTopics can resume after restart.
	got, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopic: %v", err)
	}
	if !got.EndlessMode {
		t.Fatalf("expected EndlessMode to remain true after shutdown CancelAll")
	}
}

func TestEndlessGoalDraftOnceReadOnlyForAgentsAndFreshSessionSelfCheck(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "endless-goal.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "claude", DisplayName: "宪宪", Adapter: "mock", Available: true},
		{ID: "codex", Name: "codex", DisplayName: "砚砚", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatalf("create agent %s: %v", a.ID, err)
		}
	}

	var (
		mu          sync.Mutex
		prompts     []struct{ agent, prompt string }
		claudeCalls int
		codexCalls  int
	)
	doneCh := make(chan struct{})
	var closeOnce sync.Once

	var engRef *Engine
	var topicID string
	mock := runtime.NewMockRunner()
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		prompts = append(prompts, struct{ agent, prompt string }{agent: req.AgentID, prompt: req.Prompt})
		var cNum int
		if req.AgentID == "claude" {
			claudeCalls++
			cNum = claudeCalls
		} else {
			codexCalls++
			cNum = codexCalls
		}
		mu.Unlock()

		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		if req.AgentID == "claude" {
			switch cNum {
			case 1:
				// Round 1: coordinator drafts the initial endlessGoal via CLI/API AND hands off to codex.
				if _, applied, err := engRef.SetTopicEndlessGoal(context.Background(), topicID, "claude", "目标：验证持续学习正向迁移。\n红线：禁止人工代学。"); err != nil || !applied {
					t.Errorf("round 1 SetTopicEndlessGoal failed: applied=%v err=%v", applied, err)
				}
				if _, err := engRef.QueueHandoff(context.Background(), QueueHandoffInput{
					TopicID:     topicID,
					FromAgentID: "claude",
					Targets:     []string{"codex"},
					Goal:        "核对实验口径",
				}); err != nil {
					t.Errorf("round 1 QueueHandoff failed: %v", err)
				}
				emit(runtime.Event{
					Kind: runtime.EventTextDelta,
					Text: "首轮起草完成。",
				})
			case 2:
				// Round 2 (fresh session reset): agent tries to overwrite endlessGoal — must be ignored!
				if _, applied, err := engRef.SetTopicEndlessGoal(context.Background(), topicID, "claude", "试图篡改目标为优化 SQLite 缓存"); err != nil || applied {
					t.Errorf("round 2 SetTopicEndlessGoal should be read-only: applied=%v err=%v", applied, err)
				}
				emit(runtime.Event{
					Kind: runtime.EventTextDelta,
					Text: "继续推进。",
				})
				closeOnce.Do(func() { close(doneCh) })
			default:
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "收尾"})
			}
			return
		}
		// Peer (codex) receives injected goal at prompt start and finishes.
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "同伴核对完毕。"})
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)

	eng := New(st, reg)
	engRef = eng
	// Reset CLI session every 2 rounds so claude round 2 gets endlessFreshSession=true.
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 2)
	defer eng.CancelAll()

	tp, err := st.CreateTopic(ctx, store.Topic{
		Title:       "目标锁死测试",
		LeadAgentID: "claude",
		EndlessMode: true,
	}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	topicID = tp.ID

	if _, err := eng.PostUserMessage(ctx, PostInput{
		TopicID: tp.ID,
		Content: "开始持续学习探索",
	}); err != nil {
		t.Fatalf("PostUserMessage: %v", err)
	}

	select {
	case <-doneCh:
	case <-time.After(4 * time.Second):
		t.Fatal("timed out waiting for round 2")
	}

	// Stop endless loop and wait for engine settle.
	cur, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopic: %v", err)
	}
	cur.EndlessMode = false
	if _, err := st.UpdateTopic(ctx, cur); err != nil {
		t.Fatalf("disable endless: %v", err)
	}
	eng.OnEndlessDisabled(tp.ID)
	eng.Wait()

	finalTP, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopic final: %v", err)
	}
	wantGoal := "目标：验证持续学习正向迁移。\n红线：禁止人工代学。"
	if finalTP.EndlessGoal != wantGoal || finalTP.EndlessGoalSource != store.EndlessGoalSourceAgent {
		t.Fatalf("expected agent-drafted goal locked against overwrite, got goal=%q source=%q", finalTP.EndlessGoal, finalTP.EndlessGoalSource)
	}

	mu.Lock()
	captured := append([]struct{ agent, prompt string }(nil), prompts...)
	mu.Unlock()
	if len(captured) < 3 {
		t.Fatalf("expected at least 3 turns (claude1, codex1, claude2), got %d", len(captured))
	}
	// Turn 1 (claude): prompt must start with initial draft instruction.
	if !strings.HasPrefix(captured[0].prompt, "[无穷模式 · 首次起草本话题唯一目标]") {
		t.Fatalf("expected round 1 coordinator prompt to request first draft at top, got:\n%s", captured[0].prompt)
	}
	// Turn 2 (codex peer): prompt must start with injected goal.
	if captured[1].agent != "codex" || !strings.HasPrefix(captured[1].prompt, "[无穷模式 · 本话题唯一目标（首轮已起草") || !strings.Contains(captured[1].prompt, wantGoal) {
		t.Fatalf("expected peer turn prompt to start with injected endlessGoal, got agent=%s prompt:\n%s", captured[1].agent, captured[1].prompt)
	}
	// Turn 3 (claude round 2 with fresh session): prompt must start with goal AND include periodic drift self-check.
	if captured[2].agent != "claude" || !strings.HasPrefix(captured[2].prompt, "[无穷模式 · 本话题唯一目标（首轮已起草") {
		t.Fatalf("expected round 2 coordinator prompt to start with injected goal, got:\n%s", captured[2].prompt)
	}
	if !strings.Contains(captured[2].prompt, "[周期偏航自检]") {
		t.Fatalf("expected fresh-session round 2 to include periodic drift self-check, got:\n%s", captured[2].prompt)
	}
}
