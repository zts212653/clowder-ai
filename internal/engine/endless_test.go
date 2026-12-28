package engine

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func evidenceTopic(t *testing.T, st *store.Store) (store.Topic, string) {
	t.Helper()
	dir := t.TempDir()
	proj, err := st.EnsureProject(t.Context(), "review", dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "rsi"), 0700); err != nil {
		t.Fatal(err)
	}
	return mustTopic(t, st, store.Topic{Title: "审查", LeadAgentID: "claude", EndlessMode: true}, proj.ID), filepath.Join(dir, "rsi", "evolution.md")
}

func writeReview(t *testing.T, path, id, progress, review string) {
	t.Helper()
	md := fmt.Sprintf("---\ntitle: Review\ntopic_id: %s\nevidence_at: 2020-01-02T03:04:05+08:00\nreview_at: %s\nevidence_ref: #42\nlast_progress: %s\n---\n## 复验\nprivate-history", id, review, progress)
	if err := os.WriteFile(path, []byte(md), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestEndlessModeLoopsThroughDoneAndStopsOnlyOnCancel(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var roundsSeen []int
	var prompts, sessions []string
	var stRef *store.Store
	var topicID string
	var callNum int

	eng, st := setupEngineWithSelf(t, func(eng *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		callNum++
		n := callNum
		prompts = append(prompts, req.Prompt)
		sessions = append(sessions, req.SessionID)
		mu.Unlock()

		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: fmt.Sprintf("sess-%d", n)})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: fmt.Sprintf("t-%d", n), ToolName: "shell", ToolInput: "echo step"})
		emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: fmt.Sprintf("t-%d", n), ToolName: "shell", ToolOutput: "ok", ToolStatus: "ok"})

		if n == 2 {
			if _, pErr := eng.PingHuman(context.Background(), PingHumanInput{
				TopicID: topicID, FromAgentID: req.AgentID, Reason: "能帮我确认一下吗？",
			}); pErr == nil {
				t.Errorf("expected PingHuman to fail in endless mode")
			}
		}

		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: fmt.Sprintf("第 %d 轮阶段汇报完成。", n)})

		tpNow, _ := stRef.GetTopic(context.Background(), topicID)
		mu.Lock()
		roundsSeen = append(roundsSeen, tpNow.EndlessRounds)
		mu.Unlock()

		if n >= 3 {
			go func() {
				time.Sleep(15 * time.Millisecond)
				eng.Cancel(topicID, "")
			}()
		}
	})
	stRef = st
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 10*time.Millisecond, 5*time.Millisecond, 3)

	tp, path := evidenceTopic(t, st)
	writeReview(t, path, tp.ID, "PR #42 reviewed", "2099-01-01T00:00:00Z")
	topicID = tp.ID
	mustPost(t, eng, tp.ID, "开始持续跑实验")

	waitUntil(t, 15*time.Second, func() bool {
		cur, gErr := st.GetTopic(context.Background(), tp.ID)
		return gErr == nil && !cur.EndlessMode && cur.Status == store.TopicIdle
	}, "topic canceled and settled to idle")
	eng.Wait()

	mu.Lock()
	defer mu.Unlock()
	if callNum < 3 {
		t.Fatalf("expected at least 3 autonomous rounds before Cancel, got %d", callNum)
	}
	if strings.Contains(prompts[0], "#42") || !strings.Contains(prompts[1], "PR #42 reviewed") || strings.Contains(prompts[1], "已到期") || strings.Contains(prompts[2], "private-history") {
		t.Fatal("unexpected review evidence in initial, continued or fresh turn")
	}
	if sessions[0] != "" || sessions[1] != "sess-1" || sessions[2] != "" {
		t.Fatalf("unexpected CLI session progression (expected reset on round 3): sessions=%q rounds=%v", sessions, roundsSeen)
	}
	if !strings.Contains(prompts[1], "第 2 轮自动续推") {
		t.Fatalf("expected round 2 continuation prompt, got:\n%s", prompts[1])
	}
	if !strings.Contains(prompts[2], "系统自动换气") {
		t.Fatalf("expected round 3 fresh-session prompt, got:\n%s", prompts[2])
	}

	var humanCount int
	for _, m := range mustMessages(t, st, tp.ID) {
		if m.SenderType == store.SenderUser {
			humanCount++
		}
	}
	if humanCount != 1 {
		t.Fatalf("expected exactly 1 real human message, got %d", humanCount)
	}
	if cur := mustGetTopic(t, st, tp.ID); cur.NeedsReplyNote != "" {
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
			emit(runtime.Event{Kind: runtime.EventError, Err: "HTTP 429 Too Many Requests: rate limit exceeded"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "限流恢复，继续执行成功。"})
	})
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond, 5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 0)

	tp := mustTopic(t, st, store.Topic{Title: "429 长退避测试", LeadAgentID: "claude", EndlessMode: true})
	mustPost(t, eng, tp.ID, "死磕跑通")

	waitUntil(t, 4*time.Second, func() bool { return attempts.Load() >= 5 }, "5th attempt after 4x 429 retries")

	cur := mustGetTopic(t, st, tp.ID)
	_, _ = st.SetTopicEndlessMode(context.Background(), cur.ID, false)
	eng.CancelEndlessTimer(tp.ID)
	eng.Wait()

	var foundSuccess bool
	for _, m := range mustMessages(t, st, tp.ID) {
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

	tp := mustTopic(t, st, store.Topic{Title: "鉴权失败必停测试", LeadAgentID: "claude", EndlessMode: true})
	mustPostWait(t, eng, tp.ID, "开始")

	if attempts.Load() != 1 {
		t.Fatalf("expected auth error to fail immediately without endless looping, got %d attempts", attempts.Load())
	}
	if cur := mustGetTopic(t, st, tp.ID); cur.Status != store.TopicError {
		t.Fatalf("expected TopicError on auth failure, got %q", cur.Status)
	}
}

func TestEndlessModePromptHidesHumanInputAndInjectsIronRules(t *testing.T) {
	t.Parallel()
	lead := store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "claude", Available: true}
	peer := store.Agent{ID: "codex", Name: "codex", DisplayName: "Codex", Adapter: "codex", Available: true}
	tp := store.Topic{ID: "t1", LeadAgentID: "claude", EndlessMode: true, EndlessRounds: 4}

	for _, goos := range []string{"windows", "darwin"} {
		cmd := cliCommandForOS(goos)
		for _, agent := range []store.Agent{lead, peer} {
			sys := buildSystemPromptForOS(agent, tp, []store.Agent{lead, peer}, true, TopicLineageContext{}, goos)
			for _, fragment := range []string{"主动 @ 人类", cmd + " ask", cmd + " ping"} {
				if strings.Contains(sys, fragment) {
					t.Errorf("%s %s: endless prompt contains %q", goos, agent.ID, fragment)
				}
			}
			if agent.ID == tp.LeadAgentID && !strings.Contains(sys, "RSI 模式硬边界") {
				t.Errorf("%s: missing coordinator iron rules", goos)
			}
		}
	}
}

func TestRecoverEndlessTopicsOnColdStart(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var resumed atomic.Int32
	var tpInterruptedID string

	eng, st := setupEngineWithSelf(t, func(eng *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		resumed.Add(1)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "冷重启后自动恢复推进！"})
		go func() {
			time.Sleep(10 * time.Millisecond)
			eng.Cancel(tpInterruptedID, "")
		}()
	}, store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true})
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 0)

	// Topic 1: interrupted during cold shutdown -> MUST auto-resume.
	tpInterrupted := mustTopic(t, st, store.Topic{Title: "冷重启续跑话题", LeadAgentID: "claude", EndlessMode: true, Status: store.TopicWorking})
	tpInterruptedID = tpInterrupted.ID
	_, _ = st.CreateMessage(ctx, store.Message{TopicID: tpInterrupted.ID, SenderType: store.SenderUser, Content: "持续巡检", Status: store.StatusComplete})
	_, _ = st.CreateMessage(ctx, store.Message{TopicID: tpInterrupted.ID, SenderType: store.SenderAgent, AgentID: "claude", Status: store.StatusStreaming})

	// Topic 2: halted due to auth error -> must NOT auto-resume on boot.
	tpAuthErr := mustTopic(t, st, store.Topic{
		Title: "鉴权错误话题", LeadAgentID: "claude", EndlessMode: true, Status: store.TopicError, StatusNote: "Claude 执行出错（登录或鉴权失效）：401",
	})
	_, _ = st.CreateMessage(ctx, store.Message{TopicID: tpAuthErr.ID, SenderType: store.SenderUser, Content: "开始", Status: store.StatusComplete})

	overflow := mustTopic(t, st, store.Topic{
		Title: "上下文超限", LeadAgentID: "claude", EndlessMode: true, Status: store.TopicError,
		StatusNote: formatTopicErrorNote("Claude", "执行出错", ClassifyRuntimeError(nil, overflowSample), overflowSample, 0),
	})
	if _, err := st.CreateMessage(ctx, store.Message{TopicID: overflow.ID, SenderType: store.SenderUser, Content: "继续", Status: store.StatusComplete}); err != nil {
		t.Fatal(err)
	}

	if _, err := st.MarkInterruptedStreamingMessages(ctx); err != nil {
		t.Fatalf("mark interrupted: %v", err)
	}
	if count := len(eng.RecoverStartupTopics(ctx, nil)); count != 1 {
		t.Fatalf("expected exactly 1 endless topic recovered, got %d", count)
	}
	eng.Wait()

	if resumed.Load() < 1 {
		t.Fatalf("expected recovered topic to execute coordinator turn")
	}
	if cur := mustGetTopic(t, st, overflow.ID); cur.Status != store.TopicError {
		t.Fatalf("overflow topic after restart: %s", cur.Status)
	}
	if curAuth := mustGetTopic(t, st, tpAuthErr.ID); curAuth.Status != store.TopicError {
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

	tp := mustTopic(t, st, store.Topic{Title: "关停取消无穷计时器", LeadAgentID: "claude", EndlessMode: true})
	trigger, err := st.CreateMessage(ctx, store.Message{TopicID: tp.ID, SenderType: store.SenderUser, Content: "继续", Status: store.StatusComplete})
	if err != nil {
		t.Fatalf("create trigger: %v", err)
	}

	eng.scheduleEndlessDispatch(tp.ID, "claude", "宪宪", trigger, 2, false, 10*time.Minute, 0)
	mustPost(t, eng, tp.ID, "@宪宪 开始")
	waitSignal(t, started, "mock agent did not start")

	eng.CancelAll()
	waitCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if err := eng.WaitContext(waitCtx); err != nil {
		t.Fatalf("WaitContext did not unblock after CancelAll: %v", err)
	}
	if got := mustGetTopic(t, st, tp.ID); !got.EndlessMode {
		t.Fatalf("expected EndlessMode to remain true after shutdown CancelAll")
	}
}

func TestEndlessGoalDraftOnceReadOnlyForAgentsAndFreshSessionSelfCheck(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var mu sync.Mutex
	var prompts []struct{ agent, prompt string }
	var claudeCalls, codexCalls int
	doneCh := make(chan struct{})
	var closeOnce sync.Once
	var topicID string

	eng, st := setupEngineWithSelf(t, func(eng *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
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
				if _, applied, err := eng.SetTopicEndlessGoal(context.Background(), topicID, "claude", "目标：验证持续学习正向迁移。\n红线：禁止人工代学。"); err != nil || !applied {
					t.Errorf("round 1 SetTopicEndlessGoal failed: applied=%v err=%v", applied, err)
				}
				if _, err := eng.QueueHandoff(context.Background(), QueueHandoffInput{
					TopicID: topicID, FromAgentID: "claude", Targets: []string{"codex"}, Goal: "核对实验口径",
				}); err != nil {
					t.Errorf("round 1 QueueHandoff failed: %v", err)
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "首轮起草完成。"})
			case 2:
				if _, applied, err := eng.SetTopicEndlessGoal(context.Background(), topicID, "claude", "试图篡改目标为优化 SQLite 缓存"); err != nil || applied {
					t.Errorf("round 2 SetTopicEndlessGoal should be read-only: applied=%v err=%v", applied, err)
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "继续推进。"})
			case 3:
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "收尾。"})
				closeOnce.Do(func() { close(doneCh) })
			default:
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "收尾"})
			}
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "同伴核对完毕。"})
	},
		store.Agent{ID: "claude", Name: "claude", DisplayName: "宪宪", Adapter: "mock", Available: true},
		store.Agent{ID: "codex", Name: "codex", DisplayName: "砚砚", Adapter: "mock", Available: true},
	)
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 2)
	defer eng.CancelAll()

	tp := mustTopic(t, st, store.Topic{Title: "目标锁死测试", LeadAgentID: "claude", EndlessMode: true})
	topicID = tp.ID
	mustPost(t, eng, tp.ID, "开始持续学习探索")
	waitSignal(t, doneCh, "timed out waiting for round 2")

	if _, err := st.SetTopicEndlessMode(ctx, tp.ID, false); err != nil {
		t.Fatalf("disable endless: %v", err)
	}
	eng.OnEndlessDisabled(tp.ID)
	eng.Wait()

	wantGoal := "目标：验证持续学习正向迁移。\n红线：禁止人工代学。"
	if finalTP := mustGetTopic(t, st, tp.ID); finalTP.EndlessGoal != wantGoal || finalTP.EndlessGoalSource != store.EndlessGoalSourceAgent {
		t.Fatalf("expected agent-drafted goal locked against overwrite, got goal=%q source=%q", finalTP.EndlessGoal, finalTP.EndlessGoalSource)
	}

	mu.Lock()
	captured := append([]struct{ agent, prompt string }(nil), prompts...)
	mu.Unlock()
	if len(captured) < 4 {
		t.Fatalf("expected at least 4 turns (claude1, codex1, claude2, claude3), got %d", len(captured))
	}
	if !strings.HasPrefix(captured[0].prompt, "[RSI 模式 · 首次起草初始任务基线]") {
		t.Fatalf("expected round 1 coordinator prompt to request first draft at top, got:\n%s", captured[0].prompt)
	}
	if captured[1].agent != "codex" || !strings.HasPrefix(captured[1].prompt, "[RSI 模式 · 初始任务基线") || !strings.Contains(captured[1].prompt, wantGoal) {
		t.Fatalf("expected peer turn prompt to start with injected endlessGoal, got agent=%s prompt:\n%s", captured[1].agent, captured[1].prompt)
	}
	if captured[2].agent != "claude" || !strings.HasPrefix(captured[2].prompt, "[RSI 模式 · 初始任务基线") || !strings.Contains(captured[2].prompt, "[周期偏航自检]") || captured[3].agent != "claude" || strings.Contains(captured[3].prompt, "[RSI 模式 · 初始任务基线") {
		t.Fatalf("expected round 2 coordinator prompt with goal + drift self-check, got:\n%s", captured[2].prompt)
	}
}

func TestRSIQueuedReturnReadsCurrentReview(t *testing.T) {
	t.Parallel()
	for _, scenario := range []string{"updated", "batch", "elsewhere", "missing", "invalid", "ordinary", "non-lead", "oversized", "escape"} {
		t.Run(scenario, func(t *testing.T) {
			ctx := t.Context()
			var sourceID string
			got := make(chan string, 2)
			eng, st := setupReturnTestEngine(t, func(eng *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				if req.AgentID == "codex" {
					emit(runtime.Event{Kind: runtime.EventError, Err: "build failed"})
					return
				}
				_, _ = eng.store.SetTopicEndlessMode(ctx, sourceID, false)
				got <- req.Prompt
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "received"})
			})
			src, path := evidenceTopic(t, st)
			sourceID = src.ID
			if scenario == "ordinary" {
				if _, err := st.SetTopicEndlessMode(ctx, src.ID, false); err != nil {
					t.Fatal(err)
				}
			}
			target := "claude"
			if scenario == "non-lead" {
				target = "gemini"
			}
			if _, err := eng.SetTopicQueuePaused(ctx, src.ID, true, "review"); err != nil {
				t.Fatal(err)
			}
			if scenario != "missing" {
				writeReview(t, path, src.ID, "old-review", "2020-01-03T00:00:00Z")
			}
			n := 1
			if scenario == "batch" {
				n = 2
			}
			for range n {
				mustSpawn(t, eng, SpawnSubtopicRequest{SourceTopicID: src.ID, Title: "failure", Targets: []string{"codex"}, ThenNotify: target, Prompt: "check"})
			}
			eng.Wait()
			id, review := src.ID, "2099-01-01T00:00:00Z"
			if scenario == "elsewhere" {
				id = mustTopic(t, st, store.Topic{Title: "other"}, src.Projects[0].ID).ID
			}
			if scenario == "invalid" {
				review = "2099-01-01T00:00:00"
			}
			if scenario != "missing" {
				writeReview(t, path, id, "new-review", review)
			}
			if scenario == "escape" {
				dir := filepath.Dir(path)
				outside := filepath.Join(t.TempDir(), "outside")
				if err := procutil.RenameWithRetry(dir, outside); err != nil {
					t.Fatal(err)
				}
				if err := procutil.LinkDir(outside, dir); err != nil {
					t.Fatal(err)
				}
			}
			if scenario == "oversized" {
				if err := os.Truncate(path, 1<<20); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := eng.SetTopicQueuePaused(ctx, src.ID, false, ""); err != nil {
				t.Fatal(err)
			}
			select {
			case prompt := <-got:
				want := scenario == "updated" || scenario == "batch"
				if !strings.Contains(prompt, "build failed") || strings.Contains(prompt, "old-review") || strings.Contains(prompt, "new-review") != want || strings.Contains(prompt, "#42") != want || strings.Count(prompt, "new-review") > 1 {
					t.Fatalf("incorrect queued review: %s", prompt)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("return blocked")
			}
		})
	}
}
