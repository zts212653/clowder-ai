package engine

import (
	"context"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupReturnTestEngine(
	t *testing.T,
	handler func(eng *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)),
) (*Engine, *store.Store) {
	t.Helper()
	st, err := store.Open(t.TempDir() + "/return.db")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
		{ID: "gemini", Name: "Gemini", DisplayName: "Gemini", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatalf("create agent %s: %v", a.ID, err)
		}
	}
	var eng *Engine
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			handler(eng, ctx, req, emit)
		},
	})
	eng = New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:0", "clowder", "")
	eng.SetTransientRetryDelays(nil)
	eng.SetPlannedRestartStagger(0)
	t.Cleanup(func() { eng.Wait() })
	return eng, st
}

func TestSpawnThenMultiHopHandoffFiresOnceAndIgnoresFollowUp(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var mu sync.Mutex
	var events []string

	eng, st := setupReturnTestEngine(t, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		topicID := req.Env["CLOWDER_TOPIC_ID"]
		mu.Lock()
		events = append(events, topicID+":"+req.AgentID)
		mu.Unlock()

		// Inside subtopic: codex hands off to gemini first -> must NOT trigger return yet.
		if req.AgentID == "codex" && strings.Contains(req.Prompt, "完成多棒子任务") {
			if _, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
				TopicID:     topicID,
				FromAgentID: "codex",
				Targets:     []string{"gemini"},
				Goal:        "完成最终收口验证",
			}); err != nil {
				t.Errorf("QueueHandoff failed: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "第一棒已完成，交由 Gemini 收口。"})
			return
		}
		if req.AgentID == "gemini" {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "最终验收通过：3 项测试全部绿灯。"})
			return
		}
		if req.AgentID == "claude" {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "源话题已收到子话题结果。"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "追聊回复"})
	})

	src, err := st.CreateTopic(ctx, store.Topic{Title: "主控话题", LeadAgentID: "claude"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	res, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: src.ID,
		Title:         "实现登录模块",
		Targets:       []string{"codex"},
		ThenNotify:    "claude",
		Prompt:        "完成多棒子任务",
		FromAgent:     true,
		FromAgentID:   "claude",
	})
	if err != nil {
		t.Fatalf("spawn with --then: %v", err)
	}
	sub := res.Topic
	if sub.ReturnTopicID != src.ID || sub.ReturnAgentID != "claude" {
		t.Fatalf("expected return hook persisted, got %+v", sub)
	}
	eng.Wait()

	// Verify one-shot hook was cleared in DB.
	subAfter, _ := st.GetTopic(ctx, sub.ID)
	if subAfter.ReturnTopicID != "" || subAfter.ReturnAgentID != "" {
		t.Fatalf("expected return hook cleared after settlement, got %+v", subAfter)
	}

	// Verify source topic received system receipt with topic link + summary, and claude replied once.
	srcMsgs, _ := st.ListMessages(ctx, src.ID, 0)
	var sysCount, claudeCount int
	var receipt string
	for _, m := range srcMsgs {
		if m.SenderType == store.SenderSystem {
			sysCount++
			receipt = m.Content
		}
		if m.SenderType == store.SenderAgent && m.AgentID == "claude" {
			claudeCount++
		}
	}
	if sysCount != 1 || claudeCount != 1 {
		t.Fatalf("expected 1 return receipt & 1 claude wake, got sys=%d claude=%d msgs=%+v", sysCount, claudeCount, srcMsgs)
	}
	if !strings.Contains(receipt, "clowder://topic/"+sub.ID) || !strings.Contains(receipt, "实现登录模块") || !strings.Contains(receipt, "最终验收通过：3 项测试全部绿灯") {
		t.Fatalf("unexpected return receipt content: %q", receipt)
	}

	// Subsequent human follow-up in the subtopic must NOT notify the source topic again.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: sub.ID, Content: "@codex 再补充个细节"}); err != nil {
		t.Fatalf("follow-up in subtopic: %v", err)
	}
	eng.Wait()

	srcMsgsAfter, _ := st.ListMessages(ctx, src.ID, 0)
	if len(srcMsgsAfter) != len(srcMsgs) {
		t.Fatalf("subsequent subtopic chat must not notify source topic again: before=%d after=%d", len(srcMsgs), len(srcMsgsAfter))
	}
}

func TestSpawnWithoutThenStaysSilent(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupReturnTestEngine(t, func(_ *Engine, _ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "子话题静默完成"})
	})

	src, _ := st.CreateTopic(ctx, store.Topic{Title: "源话题", LeadAgentID: "claude"}, nil)
	res, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: src.ID,
		Title:         "静默支线",
		Targets:       []string{"codex"},
		Prompt:        "静默干活",
		FromAgent:     true,
		FromAgentID:   "claude",
	})
	if err != nil {
		t.Fatalf("spawn without --then: %v", err)
	}
	if res.Topic.ReturnTopicID != "" || res.Topic.ReturnAgentID != "" {
		t.Fatalf("expected empty return hook without --then, got %+v", res.Topic)
	}
	eng.Wait()

	srcMsgs, _ := st.ListMessages(ctx, src.ID, 0)
	if len(srcMsgs) != 0 {
		t.Fatalf("expected source topic untouched without --then, got %+v", srcMsgs)
	}
}

func TestSpawnStandaloneCrossProjectWithThenKeepsCleanTree(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupReturnTestEngine(t, func(_ *Engine, _ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "codex" {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "独立跨项目任务搞定"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已收到跨项目回报"})
	})

	projA, _ := st.EnsureProject(ctx, "repo-a", t.TempDir())
	projB, _ := st.EnsureProject(ctx, "repo-b", t.TempDir())
	src, _ := st.CreateTopic(ctx, store.Topic{Title: "项目A主线", LeadAgentID: "claude"}, []string{projA.ID})

	res, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: src.ID,
		Title:         "项目B独立修复",
		ProjectIDs:    []string{projB.ID},
		Standalone:    true,
		Targets:       []string{"codex"},
		ThenNotify:    "claude",
		Prompt:        "独立排查 repo-b",
		FromAgent:     true,
		FromAgentID:   "claude",
	})
	if err != nil {
		t.Fatalf("standalone cross-project spawn with --then: %v", err)
	}
	// Parent/child tree must remain completely clean!
	if res.Topic.SourceTopicID != "" || res.Topic.SourceMessageID != "" || res.Topic.SpawnDepth != 0 {
		t.Fatalf("standalone --then must not pollute parent/child tree: %+v", res.Topic)
	}
	rels, _ := st.ListRelatedTopics(ctx, src)
	if len(rels) != 0 {
		t.Fatalf("expected no parent/child relations for standalone topic, got %+v", rels)
	}
	eng.Wait()

	srcMsgs, _ := st.ListMessages(ctx, src.ID, 0)
	if len(srcMsgs) < 2 {
		t.Fatalf("expected return message + claude reply in source topic, got %+v", srcMsgs)
	}
	if !strings.Contains(srcMsgs[0].Content, "clowder://topic/"+res.Topic.ID) || !strings.Contains(srcMsgs[0].Content, "独立跨项目任务搞定") {
		t.Fatalf("unexpected standalone return content: %q", srcMsgs[0].Content)
	}
}

func TestSpawnThenWaitsPastAskApproveAndPingUntilSettled(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var turnCount atomic.Int32

	eng, st := setupReturnTestEngine(t, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "claude" {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已收到最终结果"})
			return
		}
		n := turnCount.Add(1)
		switch n {
		case 1:
			// Turn 1: agent creates an `ask` decision card -> must pause and NOT consume return hook.
			if _, err := eng.CreateApproval(runCtx, CreateApprovalInput{
				TopicID:     req.Env["CLOWDER_TOPIC_ID"],
				FromAgentID: "codex",
				Kind:        store.ApprovalKindDecision,
				Title:       "选择存储方案",
				Options: []store.ApprovalOption{
					{ID: "opt-1", Label: "方案A", Recommended: true},
					{ID: "opt-2", Label: "方案B"},
				},
			}); err != nil {
				t.Errorf("CreateApproval(ask): %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "请先拍板方案。"})
		case 2:
			// Turn 2: after decision resolved, agent pings human -> must STILL NOT consume return hook.
			if _, err := eng.PingHuman(runCtx, PingHumanInput{
				TopicID:     req.Env["CLOWDER_TOPIC_ID"],
				FromAgentID: "codex",
				Reason:      "请确认测试环境变量",
			}); err != nil {
				t.Errorf("PingHuman: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "还需要确认一下环境变量。"})
		default:
			// Turn 3: after user replies to ping, agent finishes cleanly -> NOW return hook fires.
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "全部确认并实施完毕。"})
		}
	})

	src, _ := st.CreateTopic(ctx, store.Topic{Title: "源话题", LeadAgentID: "claude"}, nil)
	res, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: src.ID,
		Title:         "带拍板的子话题",
		Targets:       []string{"codex"},
		ThenNotify:    "claude",
		Prompt:        "请推进并按需请示",
		FromAgent:     true,
		FromAgentID:   "claude",
	})
	if err != nil {
		t.Fatal(err)
	}
	subID := res.Topic.ID
	eng.Wait()

	// After Turn 1 (ask): topic is needs_reply, hook MUST still exist, source topic untouched.
	sub1, _ := st.GetTopic(ctx, subID)
	if sub1.Status != store.TopicNeedsReply || sub1.ReturnTopicID != src.ID {
		t.Fatalf("expected needs_reply with intact return hook after ask, got %+v", sub1)
	}
	if msgs, _ := st.ListMessages(ctx, src.ID, 0); len(msgs) != 0 {
		t.Fatalf("source topic must not be notified while waiting on ask, got %+v", msgs)
	}

	// Resolve approval -> wakes codex for Turn 2 (which calls ping).
	approvals, _ := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: subID, Status: "pending"})
	if len(approvals) != 1 {
		t.Fatalf("expected 1 pending approval, got %d", len(approvals))
	}
	if _, err := eng.ResolveApproval(ctx, ResolveApprovalInput{
		ApprovalID: approvals[0].ID,
		Decision:   "choose",
		Option:     "opt-1",
	}); err != nil {
		t.Fatalf("ResolveApproval: %v", err)
	}
	eng.Wait()

	// After Turn 2 (ping): topic is needs_reply, hook MUST still exist, source topic untouched.
	sub2, _ := st.GetTopic(ctx, subID)
	if sub2.Status != store.TopicNeedsReply || sub2.ReturnTopicID != src.ID {
		t.Fatalf("expected needs_reply with intact return hook after ping, got %+v", sub2)
	}
	if msgs, _ := st.ListMessages(ctx, src.ID, 0); len(msgs) != 0 {
		t.Fatalf("source topic must not be notified while waiting on ping, got %+v", msgs)
	}

	// User replies in subtopic -> Turn 3 finishes cleanly -> NOW source topic receives return & wakes claude.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: subID, Content: "@codex 环境变量已确认，继续收口"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	sub3, _ := st.GetTopic(ctx, subID)
	if sub3.Status != store.TopicIdle || sub3.ReturnTopicID != "" {
		t.Fatalf("expected idle with consumed return hook after final settle, got %+v", sub3)
	}
	srcMsgs, _ := st.ListMessages(ctx, src.ID, 0)
	if len(srcMsgs) < 2 || !strings.Contains(srcMsgs[0].Content, "全部确认并实施完毕") {
		t.Fatalf("expected final return receipt + claude reply, got %+v", srcMsgs)
	}
}

func TestSpawnThenConcurrentSubtopicsQueueSerially(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	sub1Gate := make(chan struct{})
	sub2Gate := make(chan struct{})
	claudeFirstStarted := make(chan struct{})
	var claudeInFlight atomic.Int32
	var maxConcurrentClaude atomic.Int32
	var claudePrompts []string
	var mu sync.Mutex

	eng, st := setupReturnTestEngine(t, func(_ *Engine, _ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		switch req.AgentID {
		case "codex":
			<-sub1Gate
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "子任务一成果"})
		case "gemini":
			<-sub2Gate
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "子任务二成果"})
		case "claude":
			cur := claudeInFlight.Add(1)
			for {
				prev := maxConcurrentClaude.Load()
				if cur <= prev || maxConcurrentClaude.CompareAndSwap(prev, cur) {
					break
				}
			}
			defer claudeInFlight.Add(-1)

			mu.Lock()
			claudePrompts = append(claudePrompts, req.Prompt)
			idx := len(claudePrompts)
			mu.Unlock()
			if idx == 1 {
				close(claudeFirstStarted)
				// Wait briefly so sub2 completes while claude is actively handling sub1.
				time.Sleep(80 * time.Millisecond)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已处理回传"})
		}
	})

	src, _ := st.CreateTopic(ctx, store.Topic{Title: "并发汇总源话题", LeadAgentID: "claude"}, nil)
	r1, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: src.ID, Title: "子线A", Targets: []string{"codex"}, ThenNotify: "claude", Prompt: "跑任务A",
	})
	if err != nil {
		t.Fatal(err)
	}
	r2, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: src.ID, Title: "子线B", Targets: []string{"gemini"}, ThenNotify: "claude", Prompt: "跑任务B",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Let sub1 finish first, wait for claude to start handling sub1, then finish sub2 while claude is busy.
	close(sub1Gate)
	select {
	case <-claudeFirstStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for claude first return turn")
	}
	close(sub2Gate)
	eng.Wait()

	if maxConcurrentClaude.Load() != 1 {
		t.Fatalf("expected serial claude wakeups, max concurrency=%d", maxConcurrentClaude.Load())
	}
	mu.Lock()
	gotTurns := len(claudePrompts)
	mu.Unlock()
	if gotTurns != 2 {
		t.Fatalf("expected 2 serial claude wakeups for 2 subtopics, got %d", gotTurns)
	}

	srcMsgs, _ := st.ListMessages(ctx, src.ID, 0)
	var saw1, saw2 bool
	for _, m := range srcMsgs {
		if m.SenderType == store.SenderSystem {
			if strings.Contains(m.Content, r1.Topic.ID) && strings.Contains(m.Content, "子任务一成果") {
				saw1 = true
			}
			if strings.Contains(m.Content, r2.Topic.ID) && strings.Contains(m.Content, "子任务二成果") {
				saw2 = true
			}
		}
	}
	if !saw1 || !saw2 {
		t.Fatalf("expected both subtopic returns recorded in source topic, saw1=%v saw2=%v msgs=%+v", saw1, saw2, srcMsgs)
	}
	qs, _ := st.GetTopicQueueState(ctx, src.ID)
	if len(qs.Items) != 0 {
		t.Fatalf("expected source queue fully drained, got %+v", qs.Items)
	}
}

func TestSpawnThenErrorReturnAndManualCancelDoesNotReturn(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	cancelReady := make(chan struct{})

	eng, st := setupReturnTestEngine(t, func(_ *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "claude" {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已收到异常汇报并记录"})
			return
		}
		if strings.Contains(req.Prompt, "触发失败") {
			emit(runtime.Event{Kind: runtime.EventError, Err: "模拟构建脚本退出码 1"})
			return
		}
		// Manual stop case: block until canceled.
		close(cancelReady)
		<-runCtx.Done()
	})

	// Case 1: Subtopic fails with StatusError -> consumes once and reports failure to source topic.
	srcErr, _ := st.CreateTopic(ctx, store.Topic{Title: "异常源话题", LeadAgentID: "claude"}, nil)
	resErr, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: srcErr.ID, Title: "失败子线", Targets: []string{"codex"}, ThenNotify: "claude", Prompt: "触发失败",
	})
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	subErrAfter, _ := st.GetTopic(ctx, resErr.Topic.ID)
	if subErrAfter.Status != store.TopicError || subErrAfter.ReturnTopicID != "" {
		t.Fatalf("expected error status and consumed hook, got %+v", subErrAfter)
	}
	errSrcMsgs, _ := st.ListMessages(ctx, srcErr.ID, 0)
	if len(errSrcMsgs) < 2 {
		t.Fatalf("expected failure return message + claude reply, got %+v", errSrcMsgs)
	}
	if !strings.Contains(errSrcMsgs[0].Content, "异常") || !strings.Contains(errSrcMsgs[0].Content, resErr.Topic.ID) || !strings.Contains(errSrcMsgs[0].Content, "模拟构建脚本退出码 1") {
		t.Fatalf("unexpected error return content: %q", errSrcMsgs[0].Content)
	}

	// Case 2: User manually stops/cancels subtopic -> must NOT fire error/success return.
	srcCancel, _ := st.CreateTopic(ctx, store.Topic{Title: "手动取消源话题", LeadAgentID: "claude"}, nil)
	resCancel, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: srcCancel.ID, Title: "手停子线", Targets: []string{"codex"}, ThenNotify: "claude", Prompt: "长耗时任务",
	})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-cancelReady:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for cancellable turn")
	}
	eng.Cancel(resCancel.Topic.ID, "")
	eng.Wait()

	cancelSrcMsgs, _ := st.ListMessages(ctx, srcCancel.ID, 0)
	if len(cancelSrcMsgs) != 0 {
		t.Fatalf("manual cancel must not notify source topic, got %+v", cancelSrcMsgs)
	}
}

func TestSpawnThenSurvivesPlannedRestartAndDraining(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := t.TempDir() + "/planned-restart-return.db"
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}

	// Instance 1: subtopic turn is running when PreparePlannedRestart + CancelAllForPlannedRestart runs.
	turnStarted := make(chan struct{})
	reg1 := runtime.NewDefaultRegistry()
	reg1.Register("mock", &runtime.MockRunner{
		Handler: func(runCtx context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-restart-sub-1"})
			close(turnStarted)
			<-runCtx.Done()
		},
	})
	eng1 := New(st, reg1)
	eng1.SetPlannedRestartStagger(0)

	src, _ := st.CreateTopic(ctx, store.Topic{Title: "重启源话题", LeadAgentID: "claude"}, nil)
	res, err := eng1.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: src.ID, Title: "跨重启子话题", Targets: []string{"codex"}, ThenNotify: "claude", Prompt: "执行长任务",
	})
	if err != nil {
		t.Fatal(err)
	}
	subID := res.Topic.ID

	select {
	case <-turnStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for subtopic turn start")
	}

	manifest, err := eng1.PreparePlannedRestart(ctx, "upgrade")
	if err != nil {
		t.Fatalf("PreparePlannedRestart: %v", err)
	}
	eng1.CancelAllForPlannedRestart("upgrade")
	eng1.Wait()

	// Return hook must NOT have been consumed during planned restart shutdown.
	subMid, _ := st.GetTopic(ctx, subID)
	if subMid.ReturnTopicID != src.ID || subMid.ReturnAgentID != "claude" {
		t.Fatalf("expected return hook preserved across planned restart, got %+v", subMid)
	}
	if msgs, _ := st.ListMessages(ctx, src.ID, 0); len(msgs) != 0 {
		t.Fatalf("expected no premature return during planned restart, got %+v", msgs)
	}

	// Also verify draining mode does NOT prematurely consume the hook when no bridge is attached.
	eng1.EnterDrainMode(nil)
	eng1.maybeNotifySpawnReturnOnIdle(ctx, subMid, "", nil)
	subStill, _ := st.GetTopic(ctx, subID)
	if subStill.ReturnTopicID != src.ID {
		t.Fatalf("draining mode must not consume return hook, got %+v", subStill)
	}

	// Instance 2: consumes manifest, recovers subtopic turn -> completes -> fires return to source topic!
	consumedManifest, ok, err := ConsumePlannedRestartManifest(ctx, st)
	if err != nil || !ok || len(consumedManifest.Turns) != len(manifest.Turns) {
		t.Fatalf("ConsumePlannedRestartManifest failed: ok=%v err=%v manifest=%+v", ok, err, consumedManifest)
	}

	reg2 := runtime.NewDefaultRegistry()
	reg2.Register("mock", &runtime.MockRunner{
		Handler: func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			if req.AgentID == "codex" {
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "重启续接后顺利完成！"})
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "收到重启后子话题的最终汇报。"})
		},
	})
	eng2 := New(st, reg2)
	eng2.SetPlannedRestartStagger(0)
	defer eng2.Wait()

	eng2.RecoverPlannedRestartTurns(ctx, consumedManifest, nil)
	eng2.Wait()

	subDone, _ := st.GetTopic(ctx, subID)
	if subDone.Status != store.TopicIdle || subDone.ReturnTopicID != "" {
		t.Fatalf("expected subtopic idle and return hook consumed after restart recovery, got %+v", subDone)
	}
	srcMsgs, _ := st.ListMessages(ctx, src.ID, 0)
	if len(srcMsgs) < 2 || !strings.Contains(srcMsgs[0].Content, "重启续接后顺利完成") {
		t.Fatalf("expected source topic notified after planned restart recovery, got %+v", srcMsgs)
	}
}

func TestSpawnThenValidationRejectsInvalidMemberAndArchivedSource(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupReturnTestEngine(t, func(_ *Engine, _ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})

	src, _ := st.CreateTopic(ctx, store.Topic{Title: "校验源话题"}, nil)
	if _, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: src.ID,
		Title:         "无效回传成员",
		ThenNotify:    "nonexistent-agent",
	}); err == nil {
		t.Fatalf("expected error for unknown --then member")
	}

	if _, err := eng.ArchiveTopic(ctx, src.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: src.ID,
		Title:         "已归档源话题",
		ThenNotify:    "claude",
	}); err == nil {
		t.Fatalf("expected error when source topic is archived")
	}
}

func TestSpawnThenWaitsPastParallelGroupAndActionApproval(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var turnCount atomic.Int32

	eng, st := setupReturnTestEngine(t, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		topicID := req.Env["CLOWDER_TOPIC_ID"]
		if req.AgentID == "claude" && strings.Contains(req.Prompt, "子话题回传") || (req.AgentID == "claude" && strings.Contains(req.Prompt, "已汇总并行结果")) {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "源话题已验收并行子话题"})
			return
		}
		switch req.AgentID {
		case "codex":
			n := turnCount.Add(1)
			if n == 1 {
				// First turn: kick off parallel(gemini, claude) with --then codex inside subtopic.
				if _, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID:     topicID,
					FromAgentID: "codex",
					Targets:     []string{"gemini", "claude"},
					Goal:        "并行调研两套方案",
					Parallel:    true,
					ThenNotify:  "codex",
				}); err != nil {
					t.Errorf("QueueHandoff parallel: %v", err)
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "启动并行调研"})
				return
			}
			if n == 2 {
				// Second turn (after parallel summary): propose an action approval -> must pause and NOT return yet.
				if _, err := eng.CreateApproval(runCtx, CreateApprovalInput{
					TopicID:     topicID,
					FromAgentID: "codex",
					Kind:        store.ApprovalKindAction,
					ActionType:  "custom.deploy",
					Title:       "审批执行变更",
					WakePolicy:  store.ApprovalWakeAlways,
				}); err != nil {
					t.Errorf("CreateApproval(action): %v", err)
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "请审批后再最终收口。"})
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已汇总并行结果并完成审批后收口"})
		case "gemini":
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Gemini 并行结果"})
		default:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Claude 并行结果"})
		}
	})

	eng.RegisterApprovalHandler(stubApprovalActionHandler{actionType: "custom.deploy"})
	src, _ := st.CreateTopic(ctx, store.Topic{Title: "并行主话题", LeadAgentID: "claude"}, nil)
	res, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: src.ID,
		Title:         "并行与审批子话题",
		Targets:       []string{"codex"},
		ThenNotify:    "claude",
		Prompt:        "先并行再审批再收口",
	})
	if err != nil {
		t.Fatal(err)
	}
	subID := res.Topic.ID
	eng.Wait()

	// After parallel -> codex summary -> action approval: must still be waiting on approval, not returned!
	subMid, _ := st.GetTopic(ctx, subID)
	if subMid.Status != store.TopicNeedsReply || subMid.ReturnTopicID != src.ID {
		t.Fatalf("expected needs_reply with intact return hook after action approval, got %+v", subMid)
	}
	if msgs, _ := st.ListMessages(ctx, src.ID, 0); len(msgs) != 0 {
		t.Fatalf("source topic must not be notified during parallel or pending approval, got %+v", msgs)
	}

	// Approve action -> wakes codex -> settles cleanly -> returns to src!
	approvals, _ := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: subID, Status: "pending"})
	if len(approvals) != 1 {
		t.Fatalf("expected 1 pending action approval, got %d", len(approvals))
	}
	if _, err := eng.ResolveApproval(ctx, ResolveApprovalInput{
		ApprovalID: approvals[0].ID,
		Decision:   "approve",
	}); err != nil {
		t.Fatalf("ResolveApproval: %v", err)
	}
	eng.Wait()

	subDone, _ := st.GetTopic(ctx, subID)
	if subDone.Status != store.TopicIdle || subDone.ReturnTopicID != "" {
		t.Fatalf("expected idle and consumed return hook after approval resolution, got %+v", subDone)
	}
	srcMsgs, _ := st.ListMessages(ctx, src.ID, 0)
	if len(srcMsgs) < 2 || !strings.Contains(srcMsgs[0].Content, "已汇总并行结果并完成审批后收口") {
		t.Fatalf("expected final return receipt in source topic, got %+v", srcMsgs)
	}
}

func TestSpawnReturnSuppressedDuringPlannedRestartAndRecoversAfterClearOrTTL(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupTestEngine(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "codex" {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "子任务已完成"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "收到子话题回传"})
	})

	src, err := st.CreateTopic(ctx, store.Topic{Title: "主话题", LeadAgentID: "claude"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Inside valid planned-restart window: --then return MUST stay suppressed.
	if _, err := eng.PreparePlannedRestart(ctx, "window check"); err != nil {
		t.Fatalf("PreparePlannedRestart: %v", err)
	}
	resDuring, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: src.ID,
		Title:         "窗口内子话题",
		Targets:       []string{"codex"},
		ThenNotify:    "claude",
		Prompt:        "窗口内执行",
	})
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if subDuring, _ := st.GetTopic(ctx, resDuring.Topic.ID); subDuring.ReturnTopicID != src.ID {
		t.Fatalf("expected return hook preserved during active planned-restart window, got %+v", subDuring)
	}
	if msgs, _ := st.ListMessages(ctx, src.ID, 0); len(msgs) != 0 {
		t.Fatalf("expected no return message while planned-restart window is active, got %+v", msgs)
	}

	// 2. Explicit ClearPlannedRestart immediately restores --then return for new subtopics.
	if err := eng.ClearPlannedRestart(ctx); err != nil {
		t.Fatalf("ClearPlannedRestart: %v", err)
	}
	resCleared, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: src.ID,
		Title:         "清理后子话题",
		Targets:       []string{"codex"},
		ThenNotify:    "claude",
		Prompt:        "清理后执行",
	})
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if subCleared, _ := st.GetTopic(ctx, resCleared.Topic.ID); subCleared.ReturnTopicID != "" {
		t.Fatalf("expected return hook consumed after ClearPlannedRestart, got %+v", subCleared)
	}
	msgsAfterClear, _ := st.ListMessages(ctx, src.ID, 0)
	if len(msgsAfterClear) < 2 || !strings.Contains(msgsAfterClear[0].Content, "清理后子话题") {
		t.Fatalf("expected return receipt in source topic after ClearPlannedRestart, got %+v", msgsAfterClear)
	}

	// 3. After TTL expires without restart or manual clear: --then return auto-recovers and clears manifest.
	eng.SetPlannedRestartTTL(30 * time.Millisecond)
	if _, err := eng.PreparePlannedRestart(ctx, "abandoned ttl check"); err != nil {
		t.Fatalf("PreparePlannedRestart 2: %v", err)
	}
	time.Sleep(50 * time.Millisecond)

	resAfterTTL, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: src.ID,
		Title:         "超时恢复子话题",
		Targets:       []string{"codex"},
		ThenNotify:    "claude",
		Prompt:        "TTL 过期后执行",
	})
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if subTTL, _ := st.GetTopic(ctx, resAfterTTL.Topic.ID); subTTL.ReturnTopicID != "" {
		t.Fatalf("expected return hook consumed after planned-restart TTL expiry, got %+v", subTTL)
	}
	if raw, err := st.GetSetting(ctx, PlannedRestartSettingKey); err != nil || raw != "" {
		t.Fatalf("expected expired planned-restart manifest deleted automatically, got raw=%q err=%v", raw, err)
	}
	msgsAfterTTL, _ := st.ListMessages(ctx, src.ID, 0)
	foundTTLReturn := false
	for _, m := range msgsAfterTTL {
		if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "超时恢复子话题") {
			foundTTLReturn = true
			break
		}
	}
	if !foundTTLReturn {
		t.Fatalf("expected return receipt for TTL-recovered subtopic, got %+v", msgsAfterTTL)
	}
}
