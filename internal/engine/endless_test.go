package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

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

	tp := mustTopic(t, st, store.Topic{Title: "无穷模式测试", LeadAgentID: "claude", EndlessMode: true})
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
	for _, tc := range []struct {
		name, errText, wantSummary string
	}{
		{"http 401 auth", "HTTP 401 Unauthorized: invalid api key", "登录或鉴权失效"},
		{"cursor sign in intercept", "Please sign in to continue", "登录或鉴权失效"},
		{"cursor upgrade plan intercept", "Upgrade your plan to continue", "配额或额度已用尽"},
		{"cursor payment method intercept", "Add a payment method to continue", "配额或额度已用尽"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var attempts atomic.Int32
			eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				attempts.Add(1)
				emit(runtime.Event{Kind: runtime.EventError, Err: tc.errText})
			})
			eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 0)

			tp := mustTopic(t, st, store.Topic{Title: "致命失败必停-" + tc.name, LeadAgentID: "claude", EndlessMode: true})
			mustPostWait(t, eng, tp.ID, "开始")

			if attempts.Load() != 1 {
				t.Fatalf("expected fatal error to stop immediately without endless looping, got %d attempts", attempts.Load())
			}
			cur := mustGetTopic(t, st, tp.ID)
			if cur.Status != store.TopicError || !isEndlessFatalStatusNote(cur.StatusNote) || !strings.Contains(cur.StatusNote, tc.wantSummary) {
				t.Fatalf("unexpected topic state: status=%q note=%q", cur.Status, cur.StatusNote)
			}
			msgs := mustMessages(t, st, tp.ID)
			if last := msgs[len(msgs)-1]; last.Status != store.StatusError || last.Content != "" || !strings.Contains(last.ErrorText, tc.errText) {
				t.Fatalf("unexpected final message: status=%q content=%q err=%q", last.Status, last.Content, last.ErrorText)
			}
		})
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
	for _, w := range []string{"不可变的外部终极目标", "硬验收容差", "安全边界", "成员分工", "临时顶班", "局部实验配方", "<environment>"} {
		if !strings.Contains(captured[0].prompt, w) {
			t.Errorf("zh goal draft missing %q", w)
		}
	}
	if strings.Count(captured[0].prompt, "## 先验与线索") != 1 || !strings.Contains(captured[0].prompt, "## 约束锁尺") {
		t.Errorf("expected one ledger instruction at draft: %s", captured[0].prompt)
	}
	if en := formatEndlessGoalPrefixForTurn(store.Topic{EndlessMode: true, LeadAgentID: "claude"}, store.Agent{ID: "claude"}, false, i18n.LocaleEn); !strings.Contains(en, "immutable external end goal") || !strings.Contains(en, "hard acceptance tolerances") || !strings.Contains(en, "safety boundaries") || !strings.Contains(en, "member assignments") || !strings.Contains(en, "temporary staffing") || !strings.Contains(en, "local experiment recipes") || !strings.Contains(en, "<environment>") || !strings.Contains(en, "## 先验与线索") || !strings.Contains(en, "## 约束锁尺") {
		t.Errorf("en goal draft missing constraints:\n%s", en)
	}
	if captured[1].agent != "codex" || !strings.HasPrefix(captured[1].prompt, "[RSI 模式 · 初始任务基线") || !strings.Contains(captured[1].prompt, wantGoal) {
		t.Fatalf("expected peer turn prompt to start with injected endlessGoal, got agent=%s prompt:\n%s", captured[1].agent, captured[1].prompt)
	}
	for _, prompt := range []string{captured[2].prompt, formatEndlessRoundHint(15, true, true, i18n.LocaleEn)} {
		for _, anchor := range []string{"rsi/evolution.md", "## 约束锁尺", "## 先验与线索", "## 死路"} {
			if !strings.Contains(prompt, anchor) {
				t.Errorf("fresh session missing %s: %s", anchor, prompt)
			}
		}
	}
	if captured[2].agent != "claude" || !strings.HasPrefix(captured[2].prompt, "[RSI 模式 · 初始任务基线") || !strings.Contains(captured[2].prompt, "[周期偏航自检]") || captured[3].agent != "claude" || strings.Contains(captured[3].prompt, "[RSI 模式 · 初始任务基线") {
		t.Fatalf("expected round 2 coordinator prompt with goal + drift self-check, got:\n%s", captured[2].prompt)
	}
}

func TestEndlessGoalInjectedReadOnlyInSameTopicDM(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var mu sync.Mutex
	prompts := map[string][]string{}
	var lockedTopicID string
	eng, st := setupEngineWithSelf(t, func(eng *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		prompts[req.AgentID] = append(prompts[req.AgentID], req.Prompt)
		mu.Unlock()
		if strings.Contains(req.Prompt, "同话题第一问") {
			if _, applied, err := eng.SetTopicEndlessGoal(ctx, lockedTopicID, req.AgentID, "试图篡改目标"); err == nil || applied || !strings.Contains(err.Error(), "私聊") {
				t.Errorf("expected active DM goal write rejection, got applied=%v err=%v", applied, err)
			}
		}
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	},
		store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		store.Agent{ID: "codex", Name: "codex", DisplayName: "Codex", Adapter: "mock", Available: true},
	)
	tp := mustTopic(t, st, store.Topic{Title: "DM目标锁死", LeadAgentID: "claude", EndlessMode: true, EndlessGoal: "LOCKED_DM_GOAL", EndlessGoalSource: store.EndlessGoalSourceManual})
	lockedTopicID = tp.ID
	origin := mustTopic(t, st, store.Topic{Title: "跨话题来源", LeadAgentID: "claude"})
	dm := func(in PeerDMInput) {
		if _, err := eng.SendPeerDM(ctx, in); err != nil {
			t.Fatalf("SendPeerDM: %v", err)
		}
		eng.Wait()
	}
	dm(PeerDMInput{TopicID: tp.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "同话题第一问"})
	if sess, _ := st.GetAgentSession(ctx, tp.ID, "codex"); sess.CLISessionID != "sess-codex" {
		t.Fatalf("expected persisted codex session, got %q", sess.CLISessionID)
	}
	dm(PeerDMInput{TopicID: tp.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "同话题续聊"})
	dm(PeerDMInput{TopicID: tp.ID, FromTopicID: origin.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "跨话题问"})
	mu.Lock()
	codex := append([]string(nil), prompts["codex"]...)
	mu.Unlock()
	if len(codex) != 3 ||
		!strings.HasPrefix(codex[0], "[RSI 模式 · 人类锁定目标") || !strings.Contains(codex[0], "LOCKED_DM_GOAL") ||
		!strings.HasPrefix(codex[1], "[RSI 模式 · 人类锁定目标") || !strings.Contains(codex[1], "LOCKED_DM_GOAL") ||
		strings.Contains(codex[2], "[RSI 模式 ·") || strings.Contains(codex[2], "LOCKED_DM_GOAL") {
		t.Fatalf("unexpected DM prompts: %+v", codex)
	}
	if got := formatEndlessGoalPrefixForTurn(store.Topic{EndlessMode: true, LeadAgentID: "claude"}, store.Agent{ID: "claude"}, true, i18n.LocaleZhCN); got != "" {
		t.Fatalf("DM must not prompt goal drafting, got %q", got)
	}
}

func TestRSITurnDispatchAndParentScope(t *testing.T) {
	t.Parallel()
	eng, st, _ := newRSIPlainEngine(t)
	parent := mustTopic(t, st, store.Topic{Title: "HTTP", LeadAgentID: "claude", EndlessMode: true, EndlessGoal: "HTTP_LIMIT"})
	child, err := eng.SetTopicParent(t.Context(), mustTopicTitle(t, st, "SQLite").ID, parent.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		tp                    store.Topic
		agent, session, reply string
		round, reviews, goals int
		loc                   i18n.Locale
	}{
		{parent, "claude", "resume", "", 0, 1, 0, i18n.LocaleZhCN},
		{parent, "claude", "", "", 2, 1, 1, i18n.LocaleEn},
		{parent, "codex", "", "", 0, 0, 1, i18n.LocaleZhCN},
		{parent, "claude", "", parent.ID, 0, 0, 1, i18n.LocaleEn},
		{child, "claude", "", "", 0, 0, 1, i18n.LocaleEn},
		{child, "claude", "", "", 0, 0, 1, i18n.LocaleZhCN},
		{child, "claude", "resume", "", 0, 0, 0, i18n.LocaleEn},
		{child, "claude", "", parent.ID, 0, 0, 0, i18n.LocaleZhCN},
	} {
		tr := turnRunner{e: eng, ctx: t.Context(), tp: tc.tp, turnLocale: tc.loc, channel: store.ChannelPublic,
			agent: store.Agent{ID: tc.agent}, lineage: eng.buildTopicLineage(t.Context(), tc.tp),
			task: queuedTask{topicID: tc.tp.ID, replyToTopicID: tc.reply, endlessRound: tc.round}}
		if tc.reply != "" {
			tr.channel = store.ChannelDM
		}
		got, _ := tr.preparePrompt(tc.session)
		if strings.Count(got.Prompt, "## 先验与线索") != tc.reviews || strings.Count(got.Prompt, "## 约束锁尺") != tc.reviews {
			t.Errorf("unexpected ledger instructions: %s", got.Prompt)
		}
		if want := tc.tp.ID == child.ID && tc.goals == 1; want && !(strings.Contains(got.Prompt, "[父级 RSI 终极目标与权限基线 · 只读遵循]") || strings.Contains(got.Prompt, "[Parent RSI end goal and permissions · read-only]")) {
			t.Errorf("unexpected parent goal boundary: %s", got.Prompt)
		}
		if strings.Count(got.Prompt, "--review") != tc.reviews || strings.Count(got.Prompt, "HTTP_LIMIT") != tc.goals {
			t.Errorf("topic=%s agent=%s session=%s reply=%s round=%d: %s", tc.tp.Title, tc.agent, tc.session, tc.reply, tc.round, got.Prompt)
		}
	}
}

func TestEndlessGoalResumeChanges(t *testing.T) {
	t.Parallel()
	eng, st, _ := newRSIPlainEngine(t)
	tp := mustTopic(t, st, store.Topic{Title: "HTTP", LeadAgentID: "claude", EndlessMode: true, EndlessGoal: "HTTP_LIMIT", EndlessGoalSource: store.EndlessGoalSourceAgent})
	tr := turnRunner{e: eng, ctx: t.Context(), tp: tp, turnLocale: i18n.LocaleZhCN, channel: store.ChannelPublic,
		agent: store.Agent{ID: "codex"}, task: queuedTask{topicID: tp.ID}}
	check := func(session, prefix, goal string) {
		t.Helper()
		want := 0
		if prefix != "" {
			want = 1
		}
		got, _ := tr.preparePrompt(session)
		tr.sessLastContextHash = tr.env.hash
		if strings.Contains(got.Prompt, "<environment_update>") || strings.Count(got.Prompt, "HTTP_") != want ||
			(prefix != "" && (!strings.HasPrefix(got.Prompt, "[RSI 模式 · "+prefix) || !strings.Contains(got.Prompt, goal))) {
			t.Fatalf("want %q %q, got %s", prefix, goal, got.Prompt)
		}
	}
	check("", "初始任务基线", "HTTP_LIMIT")
	check("resume", "", "")
	before, tail, _ := strings.Cut(tr.env.hash, ";goal=")
	_, after, _ := strings.Cut(tail, ";")
	tr.sessLastContextHash = before + ";" + after
	check("resume", "", "")
	for _, goal := range []string{"HTTP_LIMIT", "HTTP_NEW"} {
		if _, err := st.SetTopicEndlessGoalManual(t.Context(), tp.ID, goal); err != nil {
			t.Fatal(err)
		}
		check("resume", "人类锁定目标", goal)
		check("resume", "", "")
	}
	if _, err := st.SetTopicEndlessMode(t.Context(), tp.ID, false); err != nil {
		t.Fatal(err)
	}
	check("resume", "", "")
}

func TestPlannedRestartTwiceDuringStagger(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		ctx := context.Background()
		started := make(chan struct{}, 10)
		eng, st := setupTestEngine(t, func(ctx context.Context, _ runtime.RunRequest, _ func(runtime.Event)) { <-ctx.Done() })
		eng.SetBeforeRunHook(func(ctx context.Context, req TurnBindingRequest) (TurnAccountBinding, error) {
			started <- struct{}{}
			if req.TopicID == "preparing" {
				<-ctx.Done()
			}
			return TurnAccountBinding{}, nil
		})
		eng.SetPlannedRestartStagger(500 * time.Millisecond)
		first := PlannedRestartManifest{CreatedAt: time.Now().UTC()}
		for i := range 10 {
			id := fmt.Sprintf("restart-%d", i)
			if i == 0 {
				id = "preparing"
			}
			tp := mustTopic(t, st, store.Topic{ID: id, Title: id})
			first.Turns = append(first.Turns, PlannedRestartTurn{TopicID: tp.ID, AgentID: "claude"})
		}
		eng.RegisterRestartTurns(first.Turns)
		snapshot, err := eng.PreparePlannedRestart(ctx, "before dispatch")
		mustNoErr(t, err)
		if len(snapshot.Turns) != 10 {
			t.Fatal("lost pending turns before dispatch")
		}
		eng.RecoverStartupTopics(ctx, &first)
		mustNoErr(t, eng.ClearPlannedRestart(ctx))
		if got := len(eng.ActiveTopicIDs()); got != 10 {
			t.Fatalf("active=%d", got)
		}
		waitSignal(t, started, "first dispatch")
		time.Sleep(3 * time.Second)
		synctest.Wait()
		second, err := eng.PreparePlannedRestart(ctx, "reopen")
		mustNoErr(t, err)
		eng.CancelAllForPlannedRestart("reopen")
		eng.Wait()
		if len(second.Turns) != 10 || len(started) >= 9 {
			t.Fatalf("saved %d turns, %d started", len(second.Turns), 1+len(started))
		}
		next := newMockEngine(st, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
		})
		cleanupEngine(t, next)
		next.SetPlannedRestartStagger(0)
		saved, ok, err := ConsumePlannedRestartManifest(ctx, st)
		if err != nil || !ok {
			t.Fatalf("consume: %v %v", ok, err)
		}
		next.RecoverStartupTopics(ctx, &saved)
		next.Wait()
		for _, turn := range first.Turns {
			n := 0
			for _, m := range mustMessages(t, st, turn.TopicID) {
				if m.SenderType == store.SenderAgent && m.Status == store.StatusComplete {
					n++
				}
			}
			if n != 1 {
				t.Fatalf("%s completed %d times", turn.TopicID, n)
			}
		}
	})
}

func TestRestartLateInterruptedTrigger(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var runs atomic.Int32
	eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		runs.Add(1)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	eng.SetPlannedRestartStagger(0)
	m := PlannedRestartManifest{CreatedAt: time.Now().Add(-time.Minute)}
	for _, mode := range []string{"late", "new", "complete", "error", "wrong"} {
		tp := mustTopicTitle(t, st, mode)
		trigger, err := st.CreateMessage(ctx, store.Message{TopicID: tp.ID, SenderType: store.SenderSystem, Content: "resume", Status: store.StatusComplete})
		mustNoErr(t, err)
		m.Turns = append(m.Turns, PlannedRestartTurn{TopicID: tp.ID, AgentID: "claude", TriggerMessageID: trigger.ID})
		reply := store.Message{TopicID: tp.ID, AgentID: "claude", SenderType: store.SenderAgent, TriggerMessageID: trigger.ID, Status: store.StatusInterrupted}
		switch mode {
		case "complete":
			reply.Status = store.StatusComplete
		case "error":
			reply.Status = store.StatusError
		case "wrong":
			reply.TriggerMessageID = ""
		}
		_, err = st.CreateMessage(ctx, reply)
		mustNoErr(t, err)
		if mode == "new" {
			_, err = st.CreateMessage(ctx, store.Message{TopicID: tp.ID, SenderType: store.SenderUser, Content: "stop", Status: store.StatusComplete})
			mustNoErr(t, err)
		}
	}
	eng.RecoverStartupTopics(ctx, &m)
	eng.Wait()
	if runs.Load() != 1 || len(mustMessages(t, st, m.Turns[0].TopicID)) != 4 {
		t.Fatalf("late restart count=%d", runs.Load())
	}
}

func TestRestartInterruptedChildren(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"idle", "error", "endless", "paused", "needs_reply"} {
		t.Run(mode, func(t *testing.T) {
			ctx := context.Background()
			started := make(chan string, 4)
			eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, _ func(runtime.Event)) {
				started <- req.Prompt
				<-ctx.Done()
			})
			parent := store.Topic{Title: mode, LeadAgentID: "claude", EndlessMode: mode == "endless"}
			if mode == "error" || mode == "endless" {
				parent.Status = store.TopicWorking
			}
			if mode == "needs_reply" {
				parent.Status = store.TopicNeedsReply
			}
			p := mustTopic(t, st, parent)
			if mode == "paused" {
				_, err := st.SetTopicQueuePaused(ctx, p.ID, true, "manual")
				mustNoErr(t, err)
			}
			child := store.Topic{Title: "old", Status: store.TopicError, SourceTopicID: p.ID, ReturnTopicID: p.ID, ReturnAgentID: "claude"}
			old := mustTopic(t, st, child)
			child.Status = store.TopicWorking
			var children []string
			for _, name := range []string{"alpha", "beta", "private"} {
				child.Title = name
				tp := mustTopic(t, st, child)
				msg := store.Message{TopicID: tp.ID, SenderType: store.SenderAgent, AgentID: "codex", Status: store.StatusStreaming}
				if name == "private" {
					msg.Channel = store.ChannelDM
					msg.RecipientAgentID = "claude"
				} else {
					children = append(children, tp.ID)
				}
				_, err := st.CreateMessage(ctx, msg)
				mustNoErr(t, err)
			}
			raw, err := json.Marshal(PlannedRestartManifest{ExpiresAt: time.Now().Add(-time.Minute), Turns: []PlannedRestartTurn{{TopicID: children[0], AgentID: "codex"}}})
			mustNoErr(t, err)
			mustNoErr(t, st.SetSetting(ctx, PlannedRestartSettingKey, string(raw)))
			if _, ok, err := ConsumePlannedRestartManifest(ctx, st); ok || err != nil {
				t.Fatalf("expired manifest: %v %v", ok, err)
			}
			_, ids, err := st.MarkInterruptedStreamingMessagesExcept(ctx, nil, nil)
			mustNoErr(t, err)
			eng.RecoverStartupTopics(ctx, nil, ids...)
			if mode == "idle" || mode == "endless" {
				prompt := waitSignal(t, started, "missing parent wake")
				if !strings.Contains(prompt, "alpha") || !strings.Contains(prompt, "beta") {
					t.Errorf("incomplete prompt: %.400s", prompt)
				}
			} else {
				want := p.Status
				if mode == "error" {
					want = store.TopicError
				}
				if got := mustGetTopic(t, st, p.ID); got.Status != want || len(eng.ActiveTopicIDs()) != 0 {
					t.Fatalf("parent woke: %s", got.Status)
				}
			}
			eng.CancelAll()
			eng.Wait()
			if len(started) != 0 || len(ids) != 2 || mustGetTopic(t, st, old.ID).ReturnTopicID == "" {
				t.Fatal("duplicate wake or unrelated child included")
			}
			for _, id := range children {
				if got := mustGetTopic(t, st, id); got.Status != store.TopicError || got.ReturnTopicID != "" {
					t.Fatalf("child %s status=%s hook=%s", id, got.Status, got.ReturnTopicID)
				}
			}
			var reports int
			for _, msg := range mustMessages(t, st, p.ID) {
				if msg.SenderType == store.SenderSystem && strings.Contains(msg.Content, "alpha") && strings.Contains(msg.Content, "beta") {
					reports++
				}
			}
			if reports != 1 {
				t.Fatalf("reports=%d", reports)
			}
		})
	}
}

func TestPausedChildQueueDoesNotBlockEndless(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, st := setupTestEngine(t, nil)
	p := mustTopicTitle(t, st, "parent")
	child := mustTopic(t, st, store.Topic{Title: "child", SourceTopicID: p.ID, ReturnTopicID: p.ID, ReturnAgentID: "claude"})
	_, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{TopicID: child.ID, SourceType: store.QueueSourceSystem, Content: "work", PendingTargets: []string{"codex"}})
	mustNoErr(t, err)
	for _, paused := range []bool{false, true} {
		_, err = st.SetTopicQueuePaused(ctx, child.ID, paused, "manual")
		mustNoErr(t, err)
		if n, err := st.CountPendingReturnSubtopics(ctx, p.ID); err != nil || (n == 0) != paused {
			t.Fatalf("paused=%v n=%d err=%v", paused, n, err)
		}
	}
}
