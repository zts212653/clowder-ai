package engine

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestEventSessionInitPersistsCLISessionIDImmediately(t *testing.T) {
	t.Parallel()
	sessEmitted, releaseRun := make(chan struct{}), make(chan struct{})
	var secondReqSessID string
	var callNum atomic.Int32

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if callNum.Add(1) == 1 {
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
	tp := mustTopicTitle(t, st, "首轮会话即时落盘")
	mustPost(t, eng, tp.ID, "@claude 开始任务")
	waitSignal(t, sessEmitted, "timed out waiting for EventSessionInit")

	// Verify CLISessionID is persisted immediately BEFORE the turn completes or emits text,
	// while LastSeenSeq remains 0 so unseen history is never prematurely marked seen.
	var sess store.AgentSession
	waitUntil(t, 2*time.Second, func() bool {
		sess, _ = st.GetAgentSession(ctx, tp.ID, "claude")
		return sess.CLISessionID == "sess-first-turn-001"
	}, "immediate persisted CLISessionID")
	if sess.LastSeenSeq != 0 {
		t.Fatalf("expected LastSeenSeq=0 before turn completion, got %d", sess.LastSeenSeq)
	}

	eng.Cancel(tp.ID, "")
	eng.Wait()

	if sessAfterCancel, _ := st.GetAgentSession(ctx, tp.ID, "claude"); sessAfterCancel.CLISessionID != "sess-first-turn-001" {
		t.Fatalf("expected CLISessionID to survive mid-turn cancel, got %+v", sessAfterCancel)
	}

	mustPostWait(t, eng, tp.ID, "@claude 继续")
	if secondReqSessID != "sess-first-turn-001" {
		t.Fatalf("expected follow-up turn to resume sess-first-turn-001, got %q", secondReqSessID)
	}
}

func TestPlannedRestartPrepareFlushesStreamsAndAtomicConsume(t *testing.T) {
	t.Parallel()
	progressEmitted, dmStarted := make(chan struct{}), make(chan struct{})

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
	tp := mustTopicTitle(t, st, "计划内重启刷流")
	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()

	mustPost(t, eng, tp.ID, "@claude 开始长任务")
	waitSignal(t, progressEmitted, "timed out waiting for claude progress")
	waitForAgentSSE(t, evCh, "tool_event", "claude")

	// Start a quiet DM turn on codex to verify both channels survive a restart.
	if _, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID: tp.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "私聊对一下细节",
	}); err != nil {
		t.Fatalf("send dm: %v", err)
	}
	waitSignal(t, dmStarted, "timed out waiting for dm start")

	manifest, err := eng.PreparePlannedRestart(ctx, "windows update v2.1.0")
	if err != nil {
		t.Fatalf("PreparePlannedRestart: %v", err)
	}
	if len(manifest.Turns) != 2 || manifest.Turns[1].Channel != store.ChannelDM || manifest.Turns[1].AgentID != "codex" {
		t.Fatalf("expected public and private turns in manifest, got %+v", manifest.Turns)
	}
	turn := manifest.Turns[0]
	if turn.TopicID != tp.ID || turn.AgentID != "claude" || turn.InterruptedMessageID == "" {
		t.Fatalf("unexpected captured turn: %+v", turn)
	}

	flushedMsg, err := st.GetMessage(ctx, turn.InterruptedMessageID)
	if err != nil || !strings.Contains(flushedMsg.Content, "前半段正文尚未到定时刷盘周期") {
		t.Fatalf("expected active stream text flushed to SQLite before cancel, got %q err=%v", flushedMsg.Content, err)
	}

	eng.CancelAllForPlannedRestart("windows update v2.1.0")
	eng.Wait()

	finalMsg, err := st.GetMessage(ctx, turn.InterruptedMessageID)
	if err != nil || finalMsg.Status != store.StatusInterrupted || !strings.Contains(finalMsg.ErrorText, "服务即将退出") {
		t.Fatalf("unexpected finalized msg: status=%q errText=%q err=%v", finalMsg.Status, finalMsg.ErrorText, err)
	}

	consumed, ok, err := ConsumePlannedRestartManifest(ctx, st)
	if err != nil || !ok || len(consumed.Turns) != 2 || consumed.Turns[1].Channel != store.ChannelDM || consumed.Turns[0].InterruptedMessageID != turn.InterruptedMessageID {
		t.Fatalf("first ConsumePlannedRestartManifest failed: ok=%v err=%v consumed=%+v", ok, err, consumed)
	}
	if _, ok2, err2 := ConsumePlannedRestartManifest(ctx, st); err2 != nil || ok2 {
		t.Fatalf("expected second consume to return ok=false (one-shot), got ok=%v err=%v", ok2, err2)
	}
	// Reopen, then quit again while the private continuation is running.
	started := make(chan struct{})
	next := newMockEngine(st, func(ctx context.Context, req runtime.RunRequest, _ func(runtime.Event)) {
		close(started)
		<-ctx.Done()
	})
	cleanupEngine(t, next)
	next.RecoverPlannedRestartTurns(ctx, consumed, []string{tp.ID})
	waitSignal(t, started, "DM continuation did not start")
	fresh, err := next.PreparePlannedRestart(ctx, "desktop quit")
	mustNoErr(t, err)
	if len(fresh.Turns) != 1 || fresh.Turns[0].Channel != store.ChannelDM || fresh.Turns[0].InterruptedMessageID == "" || fresh.Turns[0].InterruptedMessageID == consumed.Turns[1].InterruptedMessageID {
		t.Fatalf("second exit did not capture the resumed DM: %+v", fresh.Turns)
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
	if _, ok, err := ConsumePlannedRestartManifest(ctx, st); err != nil || ok {
		t.Fatalf("expected expired manifest discarded, got ok=%v err=%v", ok, err)
	}
	if val, err := st.GetSetting(ctx, PlannedRestartSettingKey); err != nil || val != "" {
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
	tp := mustTopicTitle(t, st, "手动停止与崩溃不复活")

	if _, ok, err := ConsumePlannedRestartManifest(ctx, st); err != nil || ok {
		t.Fatalf("expected no manifest on crash/normal run, got ok=%v err=%v", ok, err)
	}

	mustPost(t, eng, tp.ID, "@claude 开始")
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
	mkInterrupted := func(topicID, agentID string) store.Message {
		m, _ := st.CreateMessage(ctx, store.Message{TopicID: topicID, SenderType: store.SenderAgent, AgentID: agentID, Status: store.StatusInterrupted})
		return m
	}

	// 1. Eligible topic with parallel interrupted turns (claude + codex) + duplicate entry.
	tpEligible := mustTopicTitle(t, st, "可续接话题")
	_ = st.UpsertAgentSession(ctx, store.AgentSession{TopicID: tpEligible.ID, AgentID: "claude", CLISessionID: "sess-c-prev"})
	msgC, msgX := mkInterrupted(tpEligible.ID, "claude"), mkInterrupted(tpEligible.ID, "codex")

	// 2. Archived topic -> must skip.
	tpArchived := mustTopicTitle(t, st, "已归档话题")
	msgArch := mkInterrupted(tpArchived.ID, "claude")
	tpArchived.Archived = true
	_, _ = st.UpdateTopic(ctx, tpArchived)

	// 3. Endless-managed topic -> must skip.
	tpEndless := mustTopicTitle(t, st, "无穷模式话题")
	msgEnd := mkInterrupted(tpEndless.ID, "claude")

	// 4. Topic with newer reply after interrupted message -> must skip.
	tpNewer := mustTopicTitle(t, st, "已有新消息话题")
	msgOld := mkInterrupted(tpNewer.ID, "claude")
	if _, err := st.CreateMessage(ctx, store.Message{TopicID: tpEligible.ID, SenderType: store.SenderSystem, Content: "子话题回传", Status: store.StatusComplete}); err != nil {
		t.Fatal(err)
	}
	tpDone := mustTopicTitle(t, st, "快照后完成")
	done, err := st.CreateMessage(ctx, store.Message{TopicID: tpDone.ID, SenderType: store.SenderAgent, AgentID: "claude", Status: store.StatusComplete})
	if err != nil {
		t.Fatal(err)
	}

	// 5. Topic with pending persisted queue entry for claude -> must skip.
	tpQueued := mustTopicTitle(t, st, "已有排队话题")
	msgQ := mkInterrupted(tpQueued.ID, "claude")
	_, _, _ = st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID: tpQueued.ID, SourceType: store.QueueSourceUser, Content: "排队中的后续任务",
		PendingTargets: []string{"claude"}, Mode: string(ModeExecute),
	})

	// 6. Unavailable agent -> must skip.
	tpUnavail := mustTopicTitle(t, st, "不可用成员话题")
	seedAgents(t, st, store.Agent{ID: "offline-bot", Name: "offline-bot", DisplayName: "离线猫", Adapter: "mock", Available: false})
	msgUnavail := mkInterrupted(tpUnavail.ID, "offline-bot")

	manifest := PlannedRestartManifest{
		Version: 1, Reason: "desktop update v2.1.0",
		CreatedAt: time.Now().UTC(), ExpiresAt: time.Now().UTC().Add(5 * time.Minute),
		Turns: []PlannedRestartTurn{
			{TopicID: tpEligible.ID, AgentID: "claude", InterruptedMessageID: msgC.ID},
			{TopicID: tpEligible.ID, AgentID: "claude", InterruptedMessageID: msgC.ID},
			{TopicID: tpEligible.ID, AgentID: "codex", InterruptedMessageID: msgX.ID},
			{TopicID: tpArchived.ID, AgentID: "claude", InterruptedMessageID: msgArch.ID},
			{TopicID: tpEndless.ID, AgentID: "claude", InterruptedMessageID: msgEnd.ID},
			{TopicID: tpNewer.ID, AgentID: "claude", InterruptedMessageID: msgOld.ID},
			{TopicID: tpDone.ID, AgentID: "claude", InterruptedMessageID: done.ID},
			{TopicID: tpQueued.ID, AgentID: "claude", InterruptedMessageID: msgQ.ID},
			{TopicID: tpUnavail.ID, AgentID: "offline-bot", InterruptedMessageID: msgUnavail.ID},
		},
	}

	if _, err := st.UpdateTopicStatus(ctx, tpNewer.ID, store.TopicWorking, "", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{TopicID: tpNewer.ID, SenderType: store.SenderUser, Content: "用户已经手动发了新指令", Status: store.StatusComplete}); err != nil {
		t.Fatal(err)
	}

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
	if tp, err := st.GetTopic(ctx, tpNewer.ID); err != nil || tp.Status != store.TopicIdle {
		t.Fatalf("superseded topic: %v %v", tp.Status, err)
	}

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
	_, okX := seenAgents["codex"]
	if !okC || !okX {
		t.Fatalf("expected both claude and codex to resume, got %+v", seenAgents)
	}
	if cReq.SessionID != "sess-c-prev" {
		t.Fatalf("expected claude to resume persisted session sess-c-prev, got %q", cReq.SessionID)
	}
	if !strings.Contains(cReq.Prompt, "[系统]") || !strings.Contains(cReq.Prompt, "不要重复执行已完成或带副作用的操作") {
		t.Fatalf("expected system continuation prompt with safety guidance, got:\n%s", cReq.Prompt)
	}
	if strings.Contains(cReq.Prompt, "[用户]\n服务重启完成") {
		t.Fatalf("continuation message must NOT be disguised as user message:\n%s", cReq.Prompt)
	}

	sysCount := 0
	for _, m := range mustMessages(t, st, tpEligible.ID) {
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
		}
	})

	ctx := context.Background()
	tp := mustTopic(t, st, store.Topic{Title: "保留 --then 回流链", LeadAgentID: "claude"})
	trigMsg, _ := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, SenderType: store.SenderAgent, AgentID: "claude", Content: "请 codex 完成修改", Status: store.StatusComplete,
	})
	if err := eng1.dispatch(dispatchRequest{topicID: tp.ID, targets: []string{"codex"}, mode: ModeExecute, trigger: trigMsg, handoffGoal: "完成修改", hopDepth: 1, thenNotify: "claude"}); err != nil {
		t.Fatalf("dispatch: %v", err)
	}
	waitSignal(t, codexRunning, "timed out waiting for codex to start")

	manifest, err := eng1.PreparePlannedRestart(ctx, "cli cold restart")
	if err != nil {
		t.Fatalf("PreparePlannedRestart: %v", err)
	}
	if len(manifest.Turns) != 1 || manifest.Turns[0].ReturnToAgentID != "claude" {
		t.Fatalf("expected ReturnToAgentID=claude captured in manifest, got %+v", manifest.Turns)
	}
	eng1.CancelAllForPlannedRestart("cli cold restart")
	eng1.Wait()

	phase.Store(1)
	eng2 := newMockEngine(st, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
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
	})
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
			t.Parallel()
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
			seedAgents(t, st, store.Agent{ID: "extra", Name: "extra", DisplayName: "Extra", Adapter: "mock", Available: true})
			tp := mustTopic(t, st, store.Topic{Title: scenario, LeadAgentID: "claude"})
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
			if err := old.dispatch(dispatchRequest{topicID: tp.ID, targets: targets, mode: ModeIdeate, trigger: trigger, handoffGoal: "review", hopDepth: 2, thenNotify: then}); err != nil {
				t.Fatal(err)
			}
			for range targets {
				waitSignalTimeout(t, started, 5*time.Second, "workers did not start")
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
				in := CreateApprovalInput{TopicID: tp.ID, FromAgentID: "codex", Title: "review?"}
				if scenario == "resolved" {
					old.RegisterApprovalHandler(stubApprovalActionHandler{actionType: "test.review", wakePolicy: store.ApprovalWakeAlways})
					in.Kind = store.ApprovalKindAction
					in.ActionType = "test.review"
				}
				card, err := old.CreateApproval(ctx, in)
				if err != nil {
					t.Fatal(err)
				}
				if scenario == "approvalFinished" {
					finishCodex()
				}
				if scenario == "resolved" {
					if _, err := old.ResolveApproval(ctx, ResolveApprovalInput{ApprovalID: card.ID, Decision: "approve"}); err != nil {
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
			next := newMockEngine(st, func(run context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				if req.AgentID == "claude" {
					reviews.Add(1)
					if strings.HasPrefix(scenario, "endless") {
						msgs, _ := st.ListMessages(ctx, tp.ID, 0)
						if scenario == "endless" && !strings.Contains(msgs[len(msgs)-2].Content, "@gemini") {
							t.Error("lead ran before summary")
						}
						cur, _ := st.GetTopic(ctx, tp.ID)
						_, _ = st.SetTopicEndlessMode(ctx, cur.ID, false)
					}
				} else {
					workers.Add(1)
					if scenario == "cancel" || scenario == "stop" {
						<-run.Done()
						return
					}
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
			})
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
				if _, err := st.UpdateTopic(ctx, cur); err != nil {
					t.Fatal(err)
				}
				if _, err := st.SetTopicEndlessMode(ctx, tp.ID, strings.HasPrefix(scenario, "endless")); err != nil {
					t.Fatal(err)
				}
			}
			if ok {
				next.RecoverStartupTopics(ctx, &manifest)
			}
			if scenario == "cancel" || scenario == "stop" {
				waitUntil(t, 5*time.Second, func() bool { return workers.Load() == 2 }, "resumed workers")
				if scenario == "stop" {
					next.StopRunning(tp.ID, "")
				} else {
					for _, id := range targets {
						next.StopRunning(tp.ID, id)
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
				wantWorkers, wantReviews = 1, 0
			case "archive", "user", "resolved":
				wantWorkers, wantReviews = 0, 0
			case "stop", "human", "paused", "invalid", "ping", "approval":
				wantReviews = 0
			}
			switch scenario {
			case "missing", "archive", "user", "stop", "resolved", "endlessFallback":
				wantSummary = 0
			}
			summaries := 0
			for _, m := range mustMessages(t, st, tp.ID) {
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
			if scenario == "ping" || scenario == "approval" || scenario == "approvalFinished" {
				if cur := mustGetTopic(t, st, tp.ID); cur.Status != store.TopicNeedsReply || cur.NeedsReplyNote == "" {
					t.Errorf("%s lost needs_reply: status=%s", scenario, cur.Status)
				}
				if scenario != "ping" {
					if pending, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Status: "pending"}); err != nil || len(pending) != 1 || pending[0].CardMessageID == "" {
						t.Errorf("%s expected 1 published pending card, got %+v err=%v", scenario, pending, err)
					}
				}
			}
			if scenario == "missing" || scenario == "invalid" {
				cur := mustGetTopic(t, st, tp.ID)
				if scenario == "invalid" {
					if cur.Status != store.TopicError || !strings.Contains(cur.StatusNote, "并行汇总回传 @claude 失败") {
						t.Errorf("missing coordinator failure: %s %s", cur.Status, cur.StatusNote)
					}
				} else if cur.Status != store.TopicIdle {
					t.Errorf("status=%s", cur.Status)
				}
			}
		})
	}
}

func TestPlannedRestartTTLExpiryResetsActiveAndCancelReason(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		turnStarted := make(chan struct{})
		eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-ttl"})
			close(turnStarted)
			<-ctx.Done()
		})

		ctx := context.Background()
		tp := mustTopicTitle(t, st, "计划重启超时复位")

		if _, err := eng.PreparePlannedRestart(ctx, "active window"); err != nil {
			t.Fatalf("PreparePlannedRestart: %v", err)
		}
		if !eng.isShuttingDownOrPlannedRestart() {
			t.Fatal("expected planned restart flag active within TTL window")
		}
		if raw, err := st.GetSetting(ctx, PlannedRestartSettingKey); err != nil || raw == "" {
			t.Fatalf("expected persisted manifest within TTL window, got raw=%q err=%v", raw, err)
		}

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

		mustPost(t, eng, tp.ID, "@claude 开始任务")
		waitSignal(t, turnStarted, "timed out waiting for turn start")
		eng.CancelAll()
		eng.Wait()

		agentMsg := persistedAgentMessage(t, st, tp.ID)
		if strings.Contains(agentMsg.ErrorText, "服务即将退出") || strings.Contains(agentMsg.ErrorText, "Service stopping") {
			t.Fatalf("unexpected planned-restart cancel reason after TTL expiry: %q", agentMsg.ErrorText)
		}
	})
}

func TestPlannedRestartCancelActiveReversibleByClearAndTTLButHardShutdownIrreversible(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		ctx := context.Background()
		started := make(chan struct{}, 1)
		var calls atomic.Int32
		eng, st := setupTestEngine(t, func(ctx context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			if calls.Add(1)%2 == 1 {
				started <- struct{}{}
				<-ctx.Done()
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "恢复后正常完成"})
		})
		tp := mustTopicTitle(t, st, "取消活跃回合后可恢复")
		for i, expire := range []bool{false, true} {
			mustPost(t, eng, tp.ID, "@claude 开始")
			waitSignal(t, started, "waiting for active turn")
			if expire {
				eng.SetPlannedRestartTTL(100 * time.Millisecond)
			}
			manifest, err := eng.PreparePlannedRestart(ctx, "restart")
			if err != nil {
				t.Fatal(err)
			}
			eng.CancelAllForPlannedRestart("restart")
			eng.Wait()
			if !eng.isShuttingDownOrPlannedRestart() {
				t.Fatal("expected planned restart shutdown active")
			}
			if expire {
				time.Sleep(time.Until(manifest.ExpiresAt) + time.Millisecond)
			} else if err := eng.ClearPlannedRestart(ctx); err != nil {
				t.Fatal(err)
			}
			if eng.isShuttingDownOrPlannedRestart() {
				t.Fatal("restart still active")
			}
			if got := mustGetTopic(t, st, tp.ID); got.Status != store.TopicIdle {
				t.Fatalf("expire %v: %s", expire, got.Status)
			}
			mustPostWait(t, eng, tp.ID, "@claude 继续")
			if calls.Load() != int32(2*(i+1)) {
				t.Fatal("expected a new turn after restart was abandoned")
			}
		}
		eng.CancelAll()
		if err := eng.ClearPlannedRestart(ctx); err != nil {
			t.Fatal(err)
		}
		if !eng.isShuttingDownOrPlannedRestart() {
			t.Fatal("hard shutdown must remain active after ClearPlannedRestart")
		}
	})
}

func TestEnqueueFailureSettlesPostAndRetry(t *testing.T) {
	t.Parallel()
	eng, st := setupTestEngine(t, func(context.Context, runtime.RunRequest, func(runtime.Event)) {})
	ctx := context.Background()
	tp := mustTopicTitle(t, st, "停机时发消息")
	eng.CancelAll()
	_, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 继续"})
	if err == nil || len(mustMessages(t, st, tp.ID)) == 0 {
		t.Fatal("expected rejected dispatch with persisted user message")
	}
	check := func() {
		t.Helper()
		if got, err := st.GetTopic(ctx, tp.ID); err != nil || got.Status != store.TopicIdle {
			t.Fatalf("topic after failure: %s %v", got.Status, err)
		}
	}
	check()
	if err := eng.RetryAgent(ctx, tp.ID, "claude"); err == nil {
		t.Fatal("retry accepted during shutdown")
	}
	check()
}
