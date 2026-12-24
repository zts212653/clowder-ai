package engine

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestEventSessionInitPersistsCLISessionIDImmediately(t *testing.T) {
	t.Parallel()
	sessEmitted := make(chan struct{})
	releaseRun := make(chan struct{})
	var secondReqSessID string
	var callNum atomic.Int32

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		n := callNum.Add(1)
		if n == 1 {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-first-turn-001"})
			close(sessEmitted)
			select {
			case <-ctx.Done():
			case <-releaseRun:
			}
			return
		}
		secondReqSessID = req.SessionID
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: req.SessionID})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已按原会话续接完成"})
	})

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "首轮会话即时落盘"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 开始任务"}); err != nil {
		t.Fatalf("post: %v", err)
	}

	select {
	case <-sessEmitted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for EventSessionInit")
	}

	// Verify CLISessionID is persisted immediately BEFORE the turn completes or emits text,
	// while LastSeenSeq remains 0 so unseen history is never prematurely marked seen.
	deadline := time.Now().Add(2 * time.Second)
	var sess store.AgentSession
	for time.Now().Before(deadline) {
		sess, _ = st.GetAgentSession(ctx, tp.ID, "claude")
		if sess.CLISessionID == "sess-first-turn-001" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if sess.CLISessionID != "sess-first-turn-001" {
		t.Fatalf("expected immediate persisted CLISessionID, got %+v", sess)
	}
	if sess.LastSeenSeq != 0 {
		t.Fatalf("expected LastSeenSeq=0 before turn completion, got %d", sess.LastSeenSeq)
	}

	// Cancel mid-turn before any text output; persisted session ID must survive for next turn.
	eng.Cancel(tp.ID, "")
	eng.Wait()

	sessAfterCancel, _ := st.GetAgentSession(ctx, tp.ID, "claude")
	if sessAfterCancel.CLISessionID != "sess-first-turn-001" {
		t.Fatalf("expected CLISessionID to survive mid-turn cancel, got %+v", sessAfterCancel)
	}

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 继续"}); err != nil {
		t.Fatalf("post follow-up: %v", err)
	}
	eng.Wait()

	if secondReqSessID != "sess-first-turn-001" {
		t.Fatalf("expected follow-up turn to resume sess-first-turn-001, got %q", secondReqSessID)
	}
}

func TestPlannedRestartPrepareFlushesStreamsAndAtomicConsume(t *testing.T) {
	t.Parallel()
	progressEmitted := make(chan struct{})
	dmStarted := make(chan struct{})

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "claude" {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-flush-1"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "前半段正文尚未到定时刷盘周期"})
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t1", ToolName: "read_file", ToolInput: `{"path":"a.go"}`})
			close(progressEmitted)
			<-ctx.Done()
			return
		}
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-dm-1"})
		close(dmStarted)
		<-ctx.Done()
	})

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "计划内重启刷流"}, nil)

	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 开始长任务"}); err != nil {
		t.Fatalf("post: %v", err)
	}
	select {
	case <-progressEmitted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for claude progress")
	}
	waitForAgentSSE(t, evCh, "tool_event", "claude")

	// Start a quiet DM turn on codex to verify DM slots are excluded from the manifest.
	if _, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID:     tp.ID,
		FromAgentID: "claude",
		ToAgentID:   "codex",
		Content:     "私聊对一下细节",
	}); err != nil {
		t.Fatalf("send dm: %v", err)
	}
	select {
	case <-dmStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for dm start")
	}

	manifest, err := eng.PreparePlannedRestart(ctx, "windows update v2.1.0")
	if err != nil {
		t.Fatalf("PreparePlannedRestart: %v", err)
	}
	if len(manifest.Turns) != 1 {
		t.Fatalf("expected exactly 1 public turn in manifest (DM excluded), got %+v", manifest.Turns)
	}
	turn := manifest.Turns[0]
	if turn.TopicID != tp.ID || turn.AgentID != "claude" || turn.InterruptedMessageID == "" {
		t.Fatalf("unexpected captured turn: %+v", turn)
	}

	// Even BEFORE CancelAll / FinalizeMessage, PreparePlannedRestart must have flushed active stream to SQLite.
	flushedMsg, err := st.GetMessage(ctx, turn.InterruptedMessageID)
	if err != nil {
		t.Fatalf("get flushed msg: %v", err)
	}
	if !strings.Contains(flushedMsg.Content, "前半段正文尚未到定时刷盘周期") {
		t.Fatalf("expected active stream text flushed to SQLite before cancel, got %q", flushedMsg.Content)
	}

	// Cancel with planned restart reason; FinalizeMessage should distinguish from manual stop.
	eng.CancelAllForPlannedRestart("windows update v2.1.0")
	eng.Wait()

	finalMsg, err := st.GetMessage(ctx, turn.InterruptedMessageID)
	if err != nil {
		t.Fatalf("get finalized msg: %v", err)
	}
	if finalMsg.Status != store.StatusInterrupted {
		t.Fatalf("expected StatusInterrupted, got %q", finalMsg.Status)
	}
	if !strings.Contains(finalMsg.ErrorText, "服务更新重启中") {
		t.Fatalf("expected planned restart interruption reason, got %q", finalMsg.ErrorText)
	}

	// Atomic consume: first call succeeds, second call immediately returns ok=false.
	consumed, ok, err := ConsumePlannedRestartManifest(ctx, st)
	if err != nil || !ok {
		t.Fatalf("first ConsumePlannedRestartManifest failed: ok=%v err=%v", ok, err)
	}
	if len(consumed.Turns) != 1 || consumed.Turns[0].InterruptedMessageID != turn.InterruptedMessageID {
		t.Fatalf("consumed manifest mismatch: %+v", consumed)
	}
	if _, ok2, err2 := ConsumePlannedRestartManifest(ctx, st); err2 != nil || ok2 {
		t.Fatalf("expected second consume to return ok=false (one-shot), got ok=%v err=%v", ok2, err2)
	}
}

func TestPlannedRestartExpiredManifestDiscarded(t *testing.T) {
	t.Parallel()
	_, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {})
	ctx := context.Background()

	expired := PlannedRestartManifest{
		Version:   1,
		Reason:    "stale update",
		CreatedAt: time.Now().UTC().Add(-10 * time.Minute),
		ExpiresAt: time.Now().UTC().Add(-5 * time.Minute),
		Turns:     []PlannedRestartTurn{{TopicID: "t1", AgentID: "claude"}},
	}
	raw, _ := json.Marshal(expired)
	if err := st.SetSetting(ctx, PlannedRestartSettingKey, string(raw)); err != nil {
		t.Fatalf("set setting: %v", err)
	}

	_, ok, err := ConsumePlannedRestartManifest(ctx, st)
	if err != nil {
		t.Fatalf("consume expired: %v", err)
	}
	if ok {
		t.Fatal("expected expired manifest to be discarded (ok=false)")
	}
	// Setting must also be deleted after atomic consume.
	val, err := st.GetSetting(ctx, PlannedRestartSettingKey)
	if err != nil || val != "" {
		t.Fatalf("expected expired setting deleted, got val=%q err=%v", val, err)
	}
}

func TestCrashAndManualStopNeverAutoResume(t *testing.T) {
	t.Parallel()
	started := make(chan struct{})
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-manual"})
		close(started)
		<-ctx.Done()
	})
	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "手动停止与崩溃不复活"}, nil)

	// 1. Crash without PreparePlannedRestart leaves no manifest.
	if _, ok, err := ConsumePlannedRestartManifest(ctx, st); err != nil || ok {
		t.Fatalf("expected no manifest on crash/normal run, got ok=%v err=%v", ok, err)
	}

	// 2. Manual stop removes slot before a later planned restart -> must NOT be captured or resurrected.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 开始"}); err != nil {
		t.Fatalf("post: %v", err)
	}
	<-started
	eng.Cancel(tp.ID, "")
	eng.Wait()

	manifest, err := eng.PreparePlannedRestart(ctx, "later update")
	if err != nil {
		t.Fatalf("PreparePlannedRestart: %v", err)
	}
	if len(manifest.Turns) != 0 {
		t.Fatalf("expected manually stopped turn NOT to be captured in planned restart manifest, got %+v", manifest.Turns)
	}
}

func TestRecoverPlannedRestartTurnsSkipsAndResumes(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var resumedCalls []runtime.RunRequest

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		resumedCalls = append(resumedCalls, req)
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "resumed-" + req.AgentID})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已核对现场并续接完成"})
	})
	eng.SetPlannedRestartStagger(5 * time.Millisecond)

	ctx := context.Background()
	// 1. Eligible topic with parallel interrupted turns (claude + codex) + duplicate entry.
	tpEligible, _ := st.CreateTopic(ctx, store.Topic{Title: "可续接话题"}, nil)
	_ = st.UpsertAgentSession(ctx, store.AgentSession{TopicID: tpEligible.ID, AgentID: "claude", CLISessionID: "sess-c-prev"})
	msgC, _ := st.CreateMessage(ctx, store.Message{TopicID: tpEligible.ID, SenderType: store.SenderAgent, AgentID: "claude", Status: store.StatusInterrupted})
	msgX, _ := st.CreateMessage(ctx, store.Message{TopicID: tpEligible.ID, SenderType: store.SenderAgent, AgentID: "codex", Status: store.StatusInterrupted})

	// 2. Archived topic -> must skip.
	tpArchived, _ := st.CreateTopic(ctx, store.Topic{Title: "已归档话题"}, nil)
	msgArch, _ := st.CreateMessage(ctx, store.Message{TopicID: tpArchived.ID, SenderType: store.SenderAgent, AgentID: "claude", Status: store.StatusInterrupted})
	tpArchived.Archived = true
	_, _ = st.UpdateTopic(ctx, tpArchived)

	// 3. Endless-managed topic -> must skip.
	tpEndless, _ := st.CreateTopic(ctx, store.Topic{Title: "无穷模式话题"}, nil)
	msgEnd, _ := st.CreateMessage(ctx, store.Message{TopicID: tpEndless.ID, SenderType: store.SenderAgent, AgentID: "claude", Status: store.StatusInterrupted})

	// 4. Topic with newer reply after interrupted message -> must skip.
	tpNewer, _ := st.CreateTopic(ctx, store.Topic{Title: "已有新消息话题"}, nil)
	msgOld, _ := st.CreateMessage(ctx, store.Message{TopicID: tpNewer.ID, SenderType: store.SenderAgent, AgentID: "claude", Status: store.StatusInterrupted})
	_, _ = st.CreateMessage(ctx, store.Message{TopicID: tpNewer.ID, SenderType: store.SenderUser, Content: "用户已经手动发了新指令", Status: store.StatusComplete})

	// 5. Topic with pending persisted queue entry for claude -> must skip.
	tpQueued, _ := st.CreateTopic(ctx, store.Topic{Title: "已有排队话题"}, nil)
	msgQ, _ := st.CreateMessage(ctx, store.Message{TopicID: tpQueued.ID, SenderType: store.SenderAgent, AgentID: "claude", Status: store.StatusInterrupted})
	_, _, _ = st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID:        tpQueued.ID,
		SourceType:     store.QueueSourceUser,
		Content:        "排队中的后续任务",
		PendingTargets: []string{"claude"},
		Mode:           string(ModeExecute),
	})

	// 6. Unavailable agent -> must skip.
	tpUnavail, _ := st.CreateTopic(ctx, store.Topic{Title: "不可用成员话题"}, nil)
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "offline-bot", Name: "offline-bot", DisplayName: "离线猫", Adapter: "mock", Available: false})
	msgUnavail, _ := st.CreateMessage(ctx, store.Message{TopicID: tpUnavail.ID, SenderType: store.SenderAgent, AgentID: "offline-bot", Status: store.StatusInterrupted})

	manifest := PlannedRestartManifest{
		Version:   1,
		Reason:    "desktop update v2.1.0",
		CreatedAt: time.Now().UTC(),
		ExpiresAt: time.Now().UTC().Add(5 * time.Minute),
		Turns: []PlannedRestartTurn{
			{TopicID: tpEligible.ID, AgentID: "claude", InterruptedMessageID: msgC.ID},
			{TopicID: tpEligible.ID, AgentID: "claude", InterruptedMessageID: msgC.ID}, // duplicate -> deduped
			{TopicID: tpEligible.ID, AgentID: "codex", InterruptedMessageID: msgX.ID},  // parallel sibling -> must ALSO resume
			{TopicID: tpArchived.ID, AgentID: "claude", InterruptedMessageID: msgArch.ID},
			{TopicID: tpEndless.ID, AgentID: "claude", InterruptedMessageID: msgEnd.ID},
			{TopicID: tpNewer.ID, AgentID: "claude", InterruptedMessageID: msgOld.ID},
			{TopicID: tpQueued.ID, AgentID: "claude", InterruptedMessageID: msgQ.ID},
			{TopicID: tpUnavail.ID, AgentID: "offline-bot", InterruptedMessageID: msgUnavail.ID},
		},
	}

	// Round-trip a v1 handover with no parallel metadata through the real setting.
	raw, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetSetting(ctx, PlannedRestartSettingKey, string(raw)); err != nil {
		t.Fatal(err)
	}
	legacy, ok, err := ConsumePlannedRestartManifest(ctx, st)
	if err != nil || !ok {
		t.Fatalf("consume legacy manifest: %v %v", ok, err)
	}
	eng.RecoverPlannedRestartTurns(ctx, legacy, []string{tpEndless.ID})
	eng.Wait()

	mu.Lock()
	calls := append([]runtime.RunRequest(nil), resumedCalls...)
	mu.Unlock()

	if len(calls) != 2 {
		t.Fatalf("expected exactly 2 resumed turns (claude + codex on eligible topic), got %d: %+v", len(calls), calls)
	}

	seenAgents := map[string]runtime.RunRequest{}
	for _, c := range calls {
		seenAgents[c.AgentID] = c
	}
	cReq, okC := seenAgents["claude"]
	xReq, okX := seenAgents["codex"]
	if !okC || !okX {
		t.Fatalf("expected both claude and codex to resume, got %+v", seenAgents)
	}
	if cReq.SessionID != "sess-c-prev" {
		t.Fatalf("expected claude to resume persisted session sess-c-prev, got %q", cReq.SessionID)
	}
	if !strings.Contains(cReq.Prompt, "[系统]") || !strings.Contains(cReq.Prompt, "不要重复执行已完成或带副作用的操作") {
		t.Fatalf("expected system continuation prompt with safety guidance, got:\n%s", cReq.Prompt)
	}
	if strings.Contains(cReq.Prompt, "[用户]\n服务更新重启完成") {
		t.Fatalf("continuation message must NOT be disguised as user message:\n%s", cReq.Prompt)
	}
	_ = xReq

	// Verify visible SenderSystem continuation messages with routing_note were created on eligible topic.
	msgs, _ := st.ListMessages(ctx, tpEligible.ID, 0)
	sysCount := 0
	for _, m := range msgs {
		if m.SenderType == store.SenderSystem && m.RoutingNote == "重启自动续接" {
			sysCount++
		}
	}
	if sysCount != 2 {
		t.Fatalf("expected 2 visible SenderSystem continuation messages, got %d", sysCount)
	}
}

func TestPlannedRestartPreservesThenReturnChain(t *testing.T) {
	t.Parallel()
	codexRunning := make(chan struct{})
	var phase atomic.Int32
	var claudeReviewCalled atomic.Bool

	// Phase 1 engine: claude hands off to codex with --then claude; codex gets interrupted by planned restart.
	eng1, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "claude" {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-lead-1"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "交接给 codex 执行并在完成后交回我验收"})
			return
		}
		if req.AgentID == "codex" && phase.Load() == 0 {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-worker-1"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "正在修改代码…"})
			close(codexRunning)
			<-ctx.Done()
			return
		}
	})

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "保留 --then 回流链", LeadAgentID: "claude"}, nil)

	// Start codex with explicit returnToAgentID="claude" (same path as `handoff codex --then claude`).
	trigMsg, _ := st.CreateMessage(ctx, store.Message{
		TopicID:    tp.ID,
		SenderType: store.SenderAgent,
		AgentID:    "claude",
		Content:    "请 codex 完成修改",
		Status:     store.StatusComplete,
	})
	if err := eng1.dispatchTargetsWithOptions(tp.ID, []string{"codex"}, ModeExecute, trigMsg, false, "完成修改", "", "", 1, "claude", nil); err != nil {
		t.Fatalf("dispatch: %v", err)
	}

	select {
	case <-codexRunning:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for codex to start")
	}

	manifest, err := eng1.PreparePlannedRestart(ctx, "cli cold restart")
	if err != nil {
		t.Fatalf("PreparePlannedRestart: %v", err)
	}
	if len(manifest.Turns) != 1 || manifest.Turns[0].ReturnToAgentID != "claude" {
		t.Fatalf("expected ReturnToAgentID=claude captured in manifest, got %+v", manifest.Turns)
	}
	eng1.CancelAllForPlannedRestart("cli cold restart")
	eng1.Wait()

	// Phase 2 engine (simulating new process after restart on same SQLite store).
	phase.Store(1)
	mock2 := runtime.NewMockRunner()
	mock2.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "codex" {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: req.SessionID})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已核对文件并完成剩余修改"})
			return
		}
		if req.AgentID == "claude" {
			claudeReviewCalled.Store(true)
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-lead-2"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已验收 codex 产出，全部通过"})
		}
	}
	reg2 := runtime.NewDefaultRegistry()
	reg2.Register("mock", mock2)
	eng2 := New(st, reg2)
	eng2.SetPlannedRestartStagger(0)

	consumed, ok, err := ConsumePlannedRestartManifest(ctx, st)
	if err != nil || !ok {
		t.Fatalf("ConsumePlannedRestartManifest: ok=%v err=%v", ok, err)
	}
	eng2.RecoverPlannedRestartTurns(ctx, consumed, nil)
	eng2.Wait()

	if !claudeReviewCalled.Load() {
		t.Fatal("expected codex completion after restart resume to automatically return to claude (--then chain)")
	}
}

func TestPlannedRestartParallel(t *testing.T) {
	t.Parallel()
	for _, scenario := range []string{"reverse", "stagger", "human", "paused", "invalid", "late", "backfill", "summarized", "ping", "approval", "approvalFinished", "resolved", "handoff", "missing", "user", "archive", "cancel", "stop", "clear", "endless", "endlessFallback"} {
		t.Run(scenario, func(t *testing.T) {
			ctx := context.Background()
			started := make(chan string, 4)
			releases := map[string]chan struct{}{"codex": make(chan struct{}), "gemini": make(chan struct{}), "extra": make(chan struct{})}
			var reviews atomic.Int32
			old, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				if req.AgentID == "claude" {
					reviews.Add(1)
				} else {
					if scenario == "approval" || scenario == "approvalFinished" || scenario == "resolved" {
						emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "working"})
					}
					started <- req.AgentID
					select {
					case <-ctx.Done():
						return
					case <-releases[req.AgentID]:
					}
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
			})
			defer func() { old.CancelAll(); old.Wait() }()
			if _, err := st.CreateAgent(ctx, store.Agent{ID: "extra", Name: "extra", DisplayName: "Extra", Adapter: "mock", Available: true}); err != nil {
				t.Fatal(err)
			}
			tp, err := st.CreateTopic(ctx, store.Topic{Title: scenario, LeadAgentID: "claude"}, nil)
			if err != nil {
				t.Fatal(err)
			}
			trigger, err := st.CreateMessage(ctx, store.Message{TopicID: tp.ID, SenderType: store.SenderUser, Content: "review", Status: store.StatusComplete})
			if err != nil {
				t.Fatal(err)
			}
			targets := []string{"gemini", "codex"}
			if scenario == "stagger" {
				targets = append(targets, "extra")
			}
			then := "claude"
			if scenario == "human" {
				then = "human"
			}
			if err := old.dispatchTargets(tp.ID, targets, ModeIdeate, trigger, false, "review", "", 2, then); err != nil {
				t.Fatal(err)
			}
			for range targets {
				select {
				case <-started:
				case <-time.After(5 * time.Second):
					t.Fatal("workers did not start")
				}
			}
			finishCodex := func() {
				close(releases["codex"])
				waitUntil(t, 5*time.Second, func() bool { return !old.isAgentActive(tp.ID, "codex") }, "codex completion")
			}
			switch scenario {
			case "reverse":
				finishCodex()
			case "ping":
				if _, err := old.PingHuman(ctx, PingHumanInput{TopicID: tp.ID, FromAgentID: "codex", Reason: "review"}); err != nil {
					t.Fatal(err)
				}
			case "approval", "approvalFinished", "resolved":
				waitUntil(t, 5*time.Second, func() bool {
					old.FlushActiveStreams()
					for _, id := range targets {
						m, err := st.GetMessage(ctx, old.ActiveMessageID(tp.ID, id))
						if err != nil || m.Content == "" {
							return false
						}
					}
					return true
				}, "progress persisted before approval")
				card, err := old.CreateApproval(ctx, CreateApprovalInput{TopicID: tp.ID, FromAgentID: "codex", Title: "review?"})
				if err != nil {
					t.Fatal(err)
				}
				if scenario == "approvalFinished" {
					finishCodex()
				}
				if scenario == "resolved" {
					if _, err := old.ResolveApproval(ctx, ResolveApprovalInput{ApprovalID: card.ID, Decision: "choose", Option: card.Options[0].ID}); err != nil {
						t.Fatal(err)
					}
				}
			case "handoff":
				if _, err := old.QueueHandoff(ctx, QueueHandoffInput{TopicID: tp.ID, FromAgentID: "codex", Targets: []string{"extra"}, Goal: "review"}); err != nil {
					t.Fatal(err)
				}
				close(releases["extra"])
				finishCodex()
				waitUntil(t, 5*time.Second, func() bool { return !old.isAgentActive(tp.ID, "extra") }, "explicit handoff")
			}
			if _, err := old.PreparePlannedRestart(ctx, "update"); err != nil {
				t.Fatal(err)
			}
			switch scenario {
			case "late":
				finishCodex()
			case "clear", "summarized", "backfill":
				if scenario == "clear" {
					if err := old.ClearPlannedRestart(ctx); err != nil {
						t.Fatal(err)
					}
				}
				// Let the workers finalize naturally while the old engine cannot dispatch a summary.
				if scenario == "backfill" {
					old.EnterDrainMode(nil)
				}
				close(releases["codex"])
				close(releases["gemini"])
				old.Wait()
			}
			old.CancelAllForPlannedRestart("update")
			old.Wait()
			if _, err := st.MarkInterruptedStreamingMessages(ctx); err != nil {
				t.Fatal(err)
			}
			manifest, ok, err := ConsumePlannedRestartManifest(ctx, st)
			if err != nil || ok != (scenario != "clear") {
				t.Fatalf("consume: %v %v", ok, err)
			}
			if _, again, err := ConsumePlannedRestartManifest(ctx, st); err != nil || again {
				t.Fatalf("repeat consume: %v %v", again, err)
			}
			var workers atomic.Int32
			mock := runtime.NewMockRunner()
			mock.Handler = func(run context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				if req.AgentID == "claude" {
					reviews.Add(1)
					if strings.HasPrefix(scenario, "endless") {
						msgs, _ := st.ListMessages(ctx, tp.ID, 0)
						if scenario == "endless" && !strings.Contains(msgs[len(msgs)-2].Content, "@gemini") {
							t.Error("lead ran before summary")
						}
						cur, _ := st.GetTopic(ctx, tp.ID)
						cur.EndlessMode = false
						if _, err := st.UpdateTopic(ctx, cur); err != nil {
							t.Error(err)
						}
					}
				} else {
					workers.Add(1)
					if scenario == "cancel" || scenario == "stop" {
						<-run.Done()
						return
					}
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
			}
			reg := runtime.NewDefaultRegistry()
			reg.Register("mock", mock)
			next := New(st, reg)
			defer next.CancelAll()
			next.SetPlannedRestartStagger(0)
			switch scenario {
			case "stagger":
				next.SetPlannedRestartStagger(150 * time.Millisecond)
			case "invalid", "missing":
				id := "claude"
				if scenario == "missing" {
					id = "gemini"
				}
				a, err := st.GetAgent(ctx, id)
				if err != nil {
					t.Fatal(err)
				}
				a.Available = false
				if _, err := st.UpdateAgent(ctx, a); err != nil {
					t.Fatal(err)
				}
			case "paused":
				if _, err := next.SetTopicQueuePaused(ctx, tp.ID, true, "test"); err != nil {
					t.Fatal(err)
				}
			case "user":
				if _, err := st.CreateMessage(ctx, store.Message{TopicID: tp.ID, SenderType: store.SenderUser, Content: "stop", Status: store.StatusComplete}); err != nil {
					t.Fatal(err)
				}
			case "archive", "endless", "endlessFallback":
				if scenario == "endlessFallback" {
					if _, err := st.CreateMessage(ctx, store.Message{TopicID: tp.ID, SenderType: store.SenderSystem, Content: "new trigger", Status: store.StatusComplete}); err != nil {
						t.Fatal(err)
					}
				}
				if scenario == "endless" {
					next.SetPlannedRestartStagger(150 * time.Millisecond)
				}
				cur, _ := st.GetTopic(ctx, tp.ID)
				cur.Archived = scenario == "archive"
				cur.EndlessMode = strings.HasPrefix(scenario, "endless")
				if _, err := st.UpdateTopic(ctx, cur); err != nil {
					t.Fatal(err)
				}
			}
			if ok {
				next.RecoverStartupTopics(ctx, &manifest)
			}
			if scenario == "cancel" || scenario == "stop" {
				waitUntil(t, 5*time.Second, func() bool { return workers.Load() == 2 }, "resumed workers")
				if scenario == "stop" {
					next.CancelRunningKeepQueue(tp.ID, "")
				} else {
					for _, id := range targets {
						next.CancelRunningKeepQueue(tp.ID, id)
					}
				}
			}
			next.Wait()
			wantWorkers, wantReviews, wantSummary := len(targets), 1, 1
			switch scenario {
			case "clear", "backfill", "summarized", "endlessFallback":
				wantWorkers = 0
			case "late", "reverse":
				wantWorkers = 1
			case "handoff", "missing", "approvalFinished":
				wantWorkers = 1
				wantReviews = 0
			case "archive", "user", "resolved":
				wantWorkers = 0
				wantReviews = 0
			case "stop", "human", "paused", "invalid", "ping", "approval":
				wantReviews = 0
			}
			switch scenario {
			case "missing", "archive", "user", "stop", "resolved", "endlessFallback":
				wantSummary = 0
			}
			msgs, err := st.ListMessages(ctx, tp.ID, 0)
			if err != nil {
				t.Fatal(err)
			}
			summaries := 0
			for _, m := range msgs {
				if m.SenderType != store.SenderSystem || !strings.Contains(m.Content, "@gemini") || !strings.Contains(m.Content, "@codex") {
					continue
				}
				summaries++
				if strings.Index(m.Content, "@gemini") > strings.Index(m.Content, "@codex") {
					t.Errorf("order: %s", m.Content)
				}
				if wantReviews == 1 || scenario == "paused" {
					if m.HopDepth != 3 {
						t.Errorf("hop=%d", m.HopDepth)
					}
				} else if strings.Contains(m.Content, "@claude") {
					t.Errorf("unexpected return: %s", m.Content)
				}
			}
			if int(workers.Load()) != wantWorkers || int(reviews.Load()) != wantReviews || summaries != wantSummary {
				t.Fatalf("workers/reviews/summaries = %d/%d/%d, want %d/%d/%d", workers.Load(), reviews.Load(), summaries, wantWorkers, wantReviews, wantSummary)
			}
			if scenario == "paused" {
				qs, err := st.GetTopicQueueState(ctx, tp.ID)
				if err != nil || len(qs.Items) != 1 || qs.Items[0].PendingTargets[0] != "claude" {
					t.Fatalf("queue=%+v err=%v", qs, err)
				}
			}
			if scenario == "ping" {
				cur, err := st.GetTopic(ctx, tp.ID)
				if err != nil || cur.Status != store.TopicNeedsReply || cur.NeedsReplyNote == "" {
					t.Errorf("ping lost: status=%s err=%v", cur.Status, err)
				}
			}
			if scenario == "missing" || scenario == "invalid" {
				cur, _ := st.GetTopic(ctx, tp.ID)
				if cur.Status != store.TopicIdle {
					t.Errorf("status=%s", cur.Status)
				}
			}
		})
	}
}

func TestPlannedRestartTTLExpiryResetsActiveAndCancelReason(t *testing.T) {
	t.Parallel()
	turnStarted := make(chan struct{})
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-ttl"})
		close(turnStarted)
		<-ctx.Done()
	})

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "计划重启超时复位"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	if _, err := eng.PreparePlannedRestart(ctx, "active window"); err != nil {
		t.Fatalf("PreparePlannedRestart: %v", err)
	}
	if !eng.isShuttingDownOrPlannedRestart() {
		t.Fatal("expected planned restart flag active within TTL window")
	}
	if raw, err := st.GetSetting(ctx, PlannedRestartSettingKey); err != nil || raw == "" {
		t.Fatalf("expected persisted manifest within TTL window, got raw=%q err=%v", raw, err)
	}

	// Re-prepare with a short TTL and wait past it so planned-restart state auto-expires.
	eng.SetPlannedRestartTTL(30 * time.Millisecond)
	if _, err := eng.PreparePlannedRestart(ctx, "abandoned restart"); err != nil {
		t.Fatalf("PreparePlannedRestart short TTL: %v", err)
	}
	time.Sleep(50 * time.Millisecond)

	if eng.isShuttingDownOrPlannedRestart() {
		t.Fatal("expected planned restart flag auto-cleared after TTL expiry")
	}
	if raw, err := st.GetSetting(ctx, PlannedRestartSettingKey); err != nil || raw != "" {
		t.Fatalf("expected expired manifest removed after TTL expiry, got raw=%q err=%v", raw, err)
	}

	// Start a turn after TTL expiry and trigger an unplanned CancelAll(); it must NOT be labeled as planned restart.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 开始任务"}); err != nil {
		t.Fatalf("post: %v", err)
	}
	select {
	case <-turnStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for turn start")
	}
	eng.CancelAll()
	eng.Wait()

	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("list messages: %v", err)
	}
	var agentMsg *store.Message
	for i := range msgs {
		if msgs[i].SenderType == store.SenderAgent {
			agentMsg = &msgs[i]
		}
	}
	if agentMsg == nil {
		t.Fatalf("expected interrupted agent message, got %+v", msgs)
	}
	if strings.Contains(agentMsg.ErrorText, "服务更新重启中") || strings.Contains(agentMsg.ErrorText, "restarting for update") {
		t.Fatalf("unexpected planned-restart cancel reason after TTL expiry: %q", agentMsg.ErrorText)
	}
}

func TestPlannedRestartCancelActiveReversibleByClearAndTTLButHardShutdownIrreversible(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		calls.Add(1)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "恢复后正常完成"})
	})

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "取消活跃回合后可恢复"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	// 1. Prepare + CancelAllForPlannedRestart, then explicit ClearPlannedRestart recovers enqueue.
	if _, err := eng.PreparePlannedRestart(ctx, "cli restart"); err != nil {
		t.Fatalf("PreparePlannedRestart: %v", err)
	}
	eng.CancelAllForPlannedRestart("cli restart")
	if !eng.isShuttingDownOrPlannedRestart() {
		t.Fatal("expected planned restart shutdown active")
	}
	if err := eng.ClearPlannedRestart(ctx); err != nil {
		t.Fatalf("ClearPlannedRestart: %v", err)
	}
	if eng.isShuttingDownOrPlannedRestart() {
		t.Fatal("expected planned restart shutdown cleared")
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 显式清理后继续"}); err != nil {
		t.Fatalf("post after ClearPlannedRestart: %v", err)
	}
	eng.Wait()
	if calls.Load() != 1 {
		t.Fatalf("expected 1 turn executed after ClearPlannedRestart, got %d", calls.Load())
	}

	// 2. Prepare + CancelAllForPlannedRestart without clear; TTL expiry also recovers enqueue.
	eng.SetPlannedRestartTTL(30 * time.Millisecond)
	if _, err := eng.PreparePlannedRestart(ctx, "cli restart abandoned"); err != nil {
		t.Fatalf("PreparePlannedRestart 2: %v", err)
	}
	eng.CancelAllForPlannedRestart("cli restart abandoned")
	time.Sleep(50 * time.Millisecond)
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude TTL 过期后继续"}); err != nil {
		t.Fatalf("post after TTL expiry: %v", err)
	}
	eng.Wait()
	if calls.Load() != 2 {
		t.Fatalf("expected 2 turns executed after TTL recovery, got %d", calls.Load())
	}

	// 3. Hard shutdown CancelAll() must remain irreversible even if ClearPlannedRestart is called.
	eng.CancelAll()
	if err := eng.ClearPlannedRestart(ctx); err != nil {
		t.Fatalf("ClearPlannedRestart after hard shutdown: %v", err)
	}
	if !eng.isShuttingDownOrPlannedRestart() {
		t.Fatal("hard shutdown must remain active after ClearPlannedRestart")
	}
}
