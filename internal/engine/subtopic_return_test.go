package engine

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupReturnTestEngine(
	t *testing.T,
	handler func(eng *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)),
) (*Engine, *store.Store) {
	t.Helper()
	eng, st := setupEngineWithSelf(t, handler)
	eng.SetCLIEnv("http://127.0.0.1:0", "clowder", "")
	eng.SetTransientRetryDelays(nil)
	eng.SetPlannedRestartStagger(0)
	t.Cleanup(func() { eng.Wait() })
	return eng, st
}

func mustSpawn(t *testing.T, eng *Engine, req SpawnSubtopicRequest) SpawnSubtopicResult {
	t.Helper()
	res, err := eng.SpawnSubtopic(context.Background(), req)
	if err != nil {
		t.Fatalf("SpawnSubtopic(%q): %v", req.Title, err)
	}
	return res
}

func TestSpawnThenMultiHopHandoffFiresOnceAndIgnoresFollowUp(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var events []string

	eng, st := setupReturnTestEngine(t, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		topicID := req.Env["CLOWDER_TOPIC_ID"]
		mu.Lock()
		events = append(events, topicID+":"+req.AgentID)
		mu.Unlock()

		if req.AgentID == "codex" && strings.Contains(req.Prompt, "完成多棒子任务") {
			if _, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
				TopicID: topicID, FromAgentID: "codex", Targets: []string{"gemini"}, Goal: "完成最终收口验证",
			}); err != nil {
				t.Errorf("QueueHandoff failed: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "第一棒已完成，交由 Gemini 收口。"})
			return
		}
		switch req.AgentID {
		case "gemini":
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "最终验收通过：3 项测试全部绿灯。"})
		case "claude":
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "源话题已收到子话题结果。"})
		default:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "追聊回复"})
		}
	})

	src := mustTopic(t, st, store.Topic{Title: "主控话题", LeadAgentID: "claude"})
	sub := mustSpawn(t, eng, SpawnSubtopicRequest{
		SourceTopicID: src.ID, Title: "实现登录模块", Targets: []string{"codex"},
		ThenNotify: "claude", Prompt: "完成多棒子任务", FromAgent: true, FromAgentID: "claude",
	}).Topic
	if sub.ReturnTopicID != src.ID || sub.ReturnAgentID != "claude" {
		t.Fatalf("expected return hook persisted, got %+v", sub)
	}
	eng.Wait()

	if subAfter := mustGetTopic(t, st, sub.ID); subAfter.ReturnTopicID != "" || subAfter.ReturnAgentID != "" {
		t.Fatalf("expected return hook cleared after settlement, got %+v", subAfter)
	}

	srcMsgs := mustMessages(t, st, src.ID)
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

	mustPostWait(t, eng, sub.ID, "@codex 再补充个细节")
	if srcMsgsAfter := mustMessages(t, st, src.ID); len(srcMsgsAfter) != len(srcMsgs) {
		t.Fatalf("subsequent subtopic chat must not notify source topic again: before=%d after=%d", len(srcMsgs), len(srcMsgsAfter))
	}
}

func TestSpawnWithoutThenStaysSilent(t *testing.T) {
	t.Parallel()
	eng, st := setupReturnTestEngine(t, func(_ *Engine, _ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "子话题静默完成"})
	})

	src := mustTopic(t, st, store.Topic{Title: "源话题", LeadAgentID: "claude"})
	res := mustSpawn(t, eng, SpawnSubtopicRequest{
		SourceTopicID: src.ID, Title: "静默支线", Targets: []string{"codex"},
		Prompt: "静默干活", FromAgent: true, FromAgentID: "claude",
	})
	if res.Topic.ReturnTopicID != "" || res.Topic.ReturnAgentID != "" {
		t.Fatalf("expected empty return hook without --then, got %+v", res.Topic)
	}
	eng.Wait()

	if srcMsgs := mustMessages(t, st, src.ID); len(srcMsgs) != 0 {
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
	src := mustTopic(t, st, store.Topic{Title: "项目A主线", LeadAgentID: "claude"}, projA.ID)

	res := mustSpawn(t, eng, SpawnSubtopicRequest{
		SourceTopicID: src.ID, Title: "项目B独立修复", ProjectIDs: []string{projB.ID}, Standalone: true,
		Targets: []string{"codex"}, ThenNotify: "claude", Prompt: "独立排查 repo-b", FromAgent: true, FromAgentID: "claude",
	})
	if res.Topic.SourceTopicID != "" || res.Topic.SourceMessageID != "" || res.Topic.SpawnDepth != 0 {
		t.Fatalf("standalone --then must not pollute parent/child tree: %+v", res.Topic)
	}
	if rels, _ := st.ListRelatedTopics(ctx, src); len(rels) != 0 {
		t.Fatalf("expected no parent/child relations for standalone topic, got %+v", rels)
	}
	eng.Wait()

	srcMsgs := mustMessages(t, st, src.ID)
	if len(srcMsgs) < 2 || !strings.Contains(srcMsgs[0].Content, "clowder://topic/"+res.Topic.ID) || !strings.Contains(srcMsgs[0].Content, "独立跨项目任务搞定") {
		t.Fatalf("unexpected standalone return messages: %+v", srcMsgs)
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
		switch turnCount.Add(1) {
		case 1:
			if _, err := eng.CreateApproval(runCtx, CreateApprovalInput{
				TopicID: req.Env["CLOWDER_TOPIC_ID"], FromAgentID: "codex", Kind: store.ApprovalKindDecision,
				Title:   "选择存储方案",
				Options: []store.ApprovalOption{{ID: "opt-1", Label: "方案A", Recommended: true}, {ID: "opt-2", Label: "方案B"}},
			}); err != nil {
				t.Errorf("CreateApproval(ask): %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "请先拍板方案。"})
		case 2:
			if _, err := eng.PingHuman(runCtx, PingHumanInput{
				TopicID: req.Env["CLOWDER_TOPIC_ID"], FromAgentID: "codex", Reason: "请确认测试环境变量",
			}); err != nil {
				t.Errorf("PingHuman: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "还需要确认一下环境变量。"})
		default:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "全部确认并实施完毕。"})
		}
	})

	src := mustTopic(t, st, store.Topic{Title: "源话题", LeadAgentID: "claude"})
	subID := mustSpawn(t, eng, SpawnSubtopicRequest{
		SourceTopicID: src.ID, Standalone: true, Title: "带拍板的子话题", Targets: []string{"codex"},
		ThenNotify: "claude", Prompt: "请推进并按需请示", FromAgent: true, FromAgentID: "claude",
	}).Topic.ID
	eng.Wait()

	if sub1 := mustGetTopic(t, st, subID); sub1.Status != store.TopicNeedsReply || sub1.ReturnTopicID != src.ID {
		t.Fatalf("expected needs_reply with intact return hook after ask, got %+v", sub1)
	}
	if msgs := mustMessages(t, st, src.ID); len(msgs) != 0 {
		t.Fatalf("source topic must not be notified while waiting on ask, got %+v", msgs)
	}

	approvals, _ := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: subID, Status: "pending"})
	if len(approvals) != 1 {
		t.Fatalf("expected 1 pending approval, got %d", len(approvals))
	}
	if _, err := eng.ResolveApproval(ctx, ResolveApprovalInput{ApprovalID: approvals[0].ID, Decision: "choose", Option: "opt-1"}); err != nil {
		t.Fatalf("ResolveApproval: %v", err)
	}
	eng.Wait()

	if sub2 := mustGetTopic(t, st, subID); sub2.Status != store.TopicNeedsReply || sub2.ReturnTopicID != src.ID {
		t.Fatalf("expected needs_reply with intact return hook after ping, got %+v", sub2)
	}
	if msgs := mustMessages(t, st, src.ID); len(msgs) != 0 {
		t.Fatalf("source topic must not be notified while waiting on ping, got %+v", msgs)
	}

	mustPostWait(t, eng, subID, "@codex 环境变量已确认，继续收口")

	if sub3 := mustGetTopic(t, st, subID); sub3.Status != store.TopicIdle || sub3.ReturnTopicID != "" {
		t.Fatalf("expected idle with consumed return hook after final settle, got %+v", sub3)
	}
	if srcMsgs := mustMessages(t, st, src.ID); len(srcMsgs) < 2 || !strings.Contains(srcMsgs[0].Content, "全部确认并实施完毕") {
		t.Fatalf("expected final return receipt + claude reply, got %+v", srcMsgs)
	}
}

func TestQuietSubtopicHumanRequests(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupReturnTestEngine(t, func(_ *Engine, _ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已接收"})
	})
	eng.RegisterApprovalHandler(stubApprovalActionHandler{actionType: "custom.deploy"})
	root := mustTopic(t, st, store.Topic{Title: "统筹"})
	for _, kind := range []string{"ask", "anonymous", "ping", "action"} {
		target := root
		if kind == "action" {
			target = mustTopic(t, st, store.Topic{Title: "中间层", SourceTopicID: root.ID})
		}
		sub := mustTopic(t, st, store.Topic{Title: kind, SourceTopicID: target.ID, ReturnTopicID: target.ID, ReturnAgentID: "claude"})
		before := len(mustMessages(t, st, root.ID))
		var err error
		switch kind {
		case "ping":
			var result PingHumanResult
			result, err = eng.PingHuman(ctx, PingHumanInput{TopicID: sub.ID, FromAgentID: "codex", Reason: "环境信息"})
			if err != nil || !strings.Contains(result.Reason, root.Title) {
				t.Fatal(result, err)
			}
		case "anonymous":
			_, err = eng.CreateApproval(ctx, CreateApprovalInput{TopicID: sub.ID, Kind: store.ApprovalKindDecision, Title: "环境信息"})
		case "ask":
			_, err = eng.CreateApproval(ctx, CreateApprovalInput{TopicID: sub.ID, FromAgentID: "codex", Kind: store.ApprovalKindDecision, Title: "环境信息"})
		case "action":
			_, err = eng.CreateApproval(ctx, CreateApprovalInput{TopicID: sub.ID, FromAgentID: "codex", Kind: store.ApprovalKindAction, ActionType: "custom.deploy", Title: "执行变更"})
		}
		if kind != "ping" && (err == nil || !strings.Contains(err.Error(), root.ID)) {
			t.Fatalf("%s: %v", kind, err)
		}
		eng.Wait()
		after := mustGetTopic(t, st, sub.ID)
		if n, err := st.CountPendingApprovalsByTopic(ctx, sub.ID); err != nil || n != 0 || after.NeedsReplyNote != "" {
			t.Fatal(kind, n, err, after)
		}
		msgs := mustMessages(t, st, root.ID)[before:]
		if kind == "action" {
			if len(msgs) != 0 || after.ReturnTopicID == "" {
				t.Fatal(msgs, after)
			}
		} else if len(msgs) != 2 || !strings.Contains(msgs[0].Content, "环境信息") || after.ReturnTopicID != "" {
			t.Fatal(kind, msgs, after)
		}
	}
}

func TestQuietSubtopicWithoutAvailableAgent(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupReturnTestEngine(t, func(_ *Engine, _ context.Context, _ runtime.RunRequest, _ func(runtime.Event)) {
		t.Error("unexpected wake")
	})
	eng.SetAgentReadinessResolver(func(_ context.Context, agents []store.Agent) []store.Agent {
		for i := range agents {
			agents[i].QuotaExhausted = true
		}
		return agents
	})
	root := mustTopic(t, st, store.Topic{Title: "主话题"})
	mid := mustTopic(t, st, store.Topic{Title: "中间层", SourceTopicID: root.ID})
	sub := mustTopic(t, st, store.Topic{Title: "子话题", SourceTopicID: mid.ID, ReturnTopicID: mid.ID, ReturnAgentID: "claude"})
	res, err := eng.PingHuman(ctx, PingHumanInput{TopicID: sub.ID, Reason: "缺少配置"})
	msgs := mustMessages(t, st, root.ID)
	if err != nil || !strings.Contains(res.Reason, root.ID) || len(msgs) != 1 || msgs[0].SenderType != store.SenderSystem || !strings.Contains(msgs[0].Content, "缺少配置") || mustGetTopic(t, st, root.ID).Status != store.TopicNeedsReply {
		t.Fatal(err, msgs)
	}
}

func TestSpawnThenConcurrentSubtopicsQueueSerially(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	sub1Gate, sub2Gate, claudeFirstStarted, claudeFirstRelease := make(chan struct{}), make(chan struct{}), make(chan struct{}), make(chan struct{})
	var claudeInFlight, maxConcurrentClaude atomic.Int32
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
				<-claudeFirstRelease
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已处理回传"})
		}
	})

	src := mustTopic(t, st, store.Topic{Title: "并发汇总源话题", LeadAgentID: "claude"})
	r1 := mustSpawn(t, eng, SpawnSubtopicRequest{SourceTopicID: src.ID, Title: "子线A", Targets: []string{"codex"}, ThenNotify: "claude", Prompt: "跑任务A"})
	r2 := mustSpawn(t, eng, SpawnSubtopicRequest{SourceTopicID: src.ID, Title: "子线B", Targets: []string{"gemini"}, ThenNotify: "claude", Prompt: "跑任务B"})

	close(sub1Gate)
	waitSignal(t, claudeFirstStarted, "timed out waiting for claude first return turn")
	close(sub2Gate)
	waitUntil(t, 5*time.Second, func() bool {
		qs, qErr := st.GetTopicQueueState(ctx, src.ID)
		return qErr == nil && len(qs.Items) >= 1
	}, "timed out waiting for second subtopic return to enqueue while claude is busy")
	close(claudeFirstRelease)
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

	srcMsgs := mustMessages(t, st, src.ID)
	var saw1, saw2 bool
	for _, m := range srcMsgs {
		if m.SenderType == store.SenderSystem {
			saw1 = saw1 || (strings.Contains(m.Content, r1.Topic.ID) && strings.Contains(m.Content, "子任务一成果"))
			saw2 = saw2 || (strings.Contains(m.Content, r2.Topic.ID) && strings.Contains(m.Content, "子任务二成果"))
		}
	}
	if !saw1 || !saw2 {
		t.Fatalf("expected both subtopic returns recorded in source topic, saw1=%v saw2=%v msgs=%+v", saw1, saw2, srcMsgs)
	}
	if qs, _ := st.GetTopicQueueState(ctx, src.ID); len(qs.Items) != 0 {
		t.Fatalf("expected source queue fully drained, got %+v", qs.Items)
	}
}

func TestSpawnReturnParentUnavailable(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"offline", "quota", "queue-rejected", "queue-rejected-error"} {
		t.Run(mode, func(t *testing.T) {
			db := filepath.Join(t.TempDir(), "return.db")
			st := openTestStore(t, db)
			seedAgents(t, st, defaultTestAgents()...)
			var finished atomic.Bool
			eng := newMockEngine(st, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				if req.AgentID != "codex" {
					t.Errorf("unexpected wake: %s", req.AgentID)
					return
				}
				finished.Store(true)
				if mode == "queue-rejected-error" {
					emit(runtime.Event{Kind: runtime.EventError, Err: "检查未通过"})
				} else {
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "核验已经完成"})
				}
			})
			cleanupEngine(t, eng)
			eng.SetTransientRetryDelays(nil)
			eng.SetAgentReadinessResolver(func(_ context.Context, agents []store.Agent) []store.Agent {
				for i := range agents {
					if agents[i].ID == "claude" && finished.Load() {
						agents[i].QuotaExhausted = mode == "quota"
						agents[i].RuntimeUnavailable = mode == "offline"
					}
				}
				return agents
			})
			root := mustTopic(t, st, store.Topic{Title: "接收结果", LeadAgentID: "claude"})
			if strings.HasPrefix(mode, "queue-rejected") {
				execRawSQL(t, db, `CREATE TRIGGER reject_return BEFORE INSERT ON queue_entries
					WHEN NEW.source_type = 'system' BEGIN SELECT RAISE(ABORT, 'test rejection'); END`)
			}
			sub := mustSpawn(t, eng, SpawnSubtopicRequest{SourceTopicID: root.ID, Title: "检查", Targets: []string{"codex"}, ThenNotify: "claude", Prompt: "执行检查"}).Topic
			eng.Wait()
			tp := mustGetTopic(t, st, root.ID)
			msgs := mustMessages(t, st, root.ID)
			q, err := st.GetTopicQueueState(t.Context(), root.ID)
			t.Logf("parent=%s messages=%d pending=%d note=%q", tp.Status, len(msgs), len(q.Items), tp.NeedsReplyNote)
			if err != nil || len(q.Items) != 0 || len(msgs) != 1 || tp.Status != store.TopicNeedsReply || mustGetTopic(t, st, sub.ID).ReturnTopicID != "" {
				t.Fatalf("expected one durable receipt without pending wake: %v", err)
			}
			want, reason := "核验已经完成", "接收成员不可用"
			switch mode {
			case "quota":
				reason = "额度已耗尽"
			case "queue-rejected", "queue-rejected-error":
				reason = "回传入队失败"
			}
			if mode == "queue-rejected-error" {
				want = "检查未通过"
			}
			m := msgs[0]
			if m.SenderType != store.SenderSystem || !strings.Contains(m.Content, sub.ID) || !strings.Contains(m.Content, want) || !strings.Contains(m.RoutingNote, reason) || tp.NeedsReplyNote != m.RoutingNote {
				t.Fatalf("missing result or delivery explanation: %q %q", m.Content, m.RoutingNote)
			}
		})
	}
}

func TestSpawnThenSingleReviewerReadiness(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"ready", "quota", "offline"} {
		t.Run(mode, func(t *testing.T) {
			var workerDone atomic.Bool
			var coordinator, parent atomic.Int32
			eng, st := setupReturnTestEngine(t, func(e *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				text := "收到回执"
				switch req.AgentID {
				case "codex":
					if coordinator.Add(1) == 1 {
						_, err := e.QueueHandoff(ctx, QueueHandoffInput{TopicID: req.Env["CLOWDER_TOPIC_ID"], FromAgentID: "codex", Targets: []string{"gemini"}, Goal: "执行检查", ThenNotify: "codex"})
						if err != nil {
							t.Error(err)
						}
						text = "已派发"
					} else {
						text = "复核通过"
					}
				case "gemini":
					workerDone.Store(true)
					text = "执行完成，尚未复核"
				case "claude":
					parent.Add(1)
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: text})
			})
			eng.SetAgentReadinessResolver(func(_ context.Context, agents []store.Agent) []store.Agent {
				for i := range agents {
					if agents[i].ID == "codex" && workerDone.Load() {
						agents[i].QuotaExhausted = mode == "quota"
						agents[i].RuntimeUnavailable = mode == "offline"
					}
				}
				return agents
			})
			src := mustTopic(t, st, store.Topic{Title: "父话题", LeadAgentID: "claude"})
			sub := mustSpawn(t, eng, SpawnSubtopicRequest{SourceTopicID: src.ID, Title: "验收子话题", Targets: []string{"codex"}, ThenNotify: "claude", Prompt: "安排检查并复核"}).Topic
			eng.Wait()
			final := mustGetTopic(t, st, sub.ID)
			var receipts []string
			for _, m := range mustMessages(t, st, src.ID) {
				if m.SenderType == store.SenderSystem {
					receipts = append(receipts, m.Content)
				}
			}
			t.Logf("status=%s coordinator=%d parent=%d receipts=%q", final.Status, coordinator.Load(), parent.Load(), receipts)
			if !workerDone.Load() || parent.Load() != 1 || len(receipts) != 1 || final.ReturnTopicID != "" || final.ReturnAgentID != "" {
				t.Fatal("expected exactly one parent receipt and wake, and consumed return hook")
			}
			if mode == "ready" {
				if final.Status != store.TopicIdle || coordinator.Load() != 2 || !strings.Contains(receipts[0], "复核通过") {
					t.Fatal("review result did not reach parent")
				}
			} else if final.Status != store.TopicError || coordinator.Load() != 1 || !strings.Contains(receipts[0], "回传 @codex 失败") || strings.Contains(receipts[0], "已完成收口") {
				t.Fatal("missing or misleading failure receipt")
			}
		})
	}
}

func TestSpawnThenErrorReturnAndManualCancelDoesNotReturn(t *testing.T) {
	t.Parallel()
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
		close(cancelReady)
		<-runCtx.Done()
	})

	// Case 1: Subtopic fails with StatusError -> consumes once and reports failure to source topic.
	srcErr := mustTopic(t, st, store.Topic{Title: "异常源话题", LeadAgentID: "claude"})
	resErr := mustSpawn(t, eng, SpawnSubtopicRequest{
		SourceTopicID: srcErr.ID, Title: "失败子线", Targets: []string{"codex"}, ThenNotify: "claude", Prompt: "触发失败",
	})
	eng.Wait()

	if subErrAfter := mustGetTopic(t, st, resErr.Topic.ID); subErrAfter.Status != store.TopicError || subErrAfter.ReturnTopicID != "" {
		t.Fatalf("expected error status and consumed hook, got %+v", subErrAfter)
	}
	errSrcMsgs := mustMessages(t, st, srcErr.ID)
	if len(errSrcMsgs) < 2 || !strings.Contains(errSrcMsgs[0].Content, "异常") || !strings.Contains(errSrcMsgs[0].Content, resErr.Topic.ID) || !strings.Contains(errSrcMsgs[0].Content, "模拟构建脚本退出码 1") {
		t.Fatalf("unexpected error return messages: %+v", errSrcMsgs)
	}

	parent := mustTopic(t, st, store.Topic{Title: "嵌套派发", SourceTopicID: srcErr.ID})
	failed := mustSpawn(t, eng, SpawnSubtopicRequest{SourceTopicID: parent.ID, Title: "无钩子失败", Targets: []string{"codex"}, Prompt: "触发失败"})
	eng.Wait()
	if msgs := mustMessages(t, st, srcErr.ID); len(msgs) != len(errSrcMsgs)+2 || !strings.Contains(msgs[len(errSrcMsgs)].Content, failed.Topic.ID) {
		t.Fatalf("missing root error: %+v", msgs)
	}

	// Case 2: User manually stops/cancels subtopic -> must NOT fire error/success return.
	srcCancel := mustTopic(t, st, store.Topic{Title: "手动取消源话题", LeadAgentID: "claude"})
	resCancel := mustSpawn(t, eng, SpawnSubtopicRequest{
		SourceTopicID: srcCancel.ID, Title: "手停子线", Targets: []string{"codex"}, ThenNotify: "claude", Prompt: "长耗时任务",
	})
	waitSignal(t, cancelReady, "timed out waiting for cancellable turn")
	eng.Cancel(resCancel.Topic.ID, "")
	eng.Wait()

	if cancelSrcMsgs := mustMessages(t, st, srcCancel.ID); len(cancelSrcMsgs) != 0 {
		t.Fatalf("manual cancel must not notify source topic, got %+v", cancelSrcMsgs)
	}
}

func TestSpawnThenSurvivesPlannedRestartAndDraining(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st := openTestStore(t, t.TempDir()+"/planned-restart-return.db")
	seedAgents(t, st,
		store.Agent{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		store.Agent{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
	)

	turnStarted := make(chan struct{})
	eng1 := newMockEngine(st, func(runCtx context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-restart-sub-1"})
		close(turnStarted)
		<-runCtx.Done()
	})
	eng1.SetPlannedRestartStagger(0)

	src := mustTopic(t, st, store.Topic{Title: "重启源话题", LeadAgentID: "claude"})
	subID := mustSpawn(t, eng1, SpawnSubtopicRequest{
		SourceTopicID: src.ID, Title: "跨重启子话题", Targets: []string{"codex"}, ThenNotify: "claude", Prompt: "执行长任务",
	}).Topic.ID
	waitSignal(t, turnStarted, "timed out waiting for subtopic turn start")

	manifest, err := eng1.PreparePlannedRestart(ctx, "upgrade")
	if err != nil {
		t.Fatalf("PreparePlannedRestart: %v", err)
	}
	eng1.CancelAllForPlannedRestart("upgrade")
	eng1.Wait()

	subMid := mustGetTopic(t, st, subID)
	if subMid.ReturnTopicID != src.ID || subMid.ReturnAgentID != "claude" {
		t.Fatalf("expected return hook preserved across planned restart, got %+v", subMid)
	}
	if msgs := mustMessages(t, st, src.ID); len(msgs) != 0 {
		t.Fatalf("expected no premature return during planned restart, got %+v", msgs)
	}

	eng1.EnterDrainMode(nil)
	eng1.maybeNotifySpawnReturnOnIdle(ctx, subMid, "", nil)
	if subStill := mustGetTopic(t, st, subID); subStill.ReturnTopicID != src.ID {
		t.Fatalf("draining mode must not consume return hook, got %+v", subStill)
	}

	consumedManifest, ok, err := ConsumePlannedRestartManifest(ctx, st)
	if err != nil || !ok || len(consumedManifest.Turns) != len(manifest.Turns) {
		t.Fatalf("ConsumePlannedRestartManifest failed: ok=%v err=%v manifest=%+v", ok, err, consumedManifest)
	}

	eng2 := newMockEngine(st, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "codex" {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "重启续接后顺利完成！"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "收到重启后子话题的最终汇报。"})
	})
	eng2.SetPlannedRestartStagger(0)
	defer eng2.Wait()

	eng2.RecoverPlannedRestartTurns(ctx, consumedManifest, nil)
	eng2.Wait()

	if subDone := mustGetTopic(t, st, subID); subDone.Status != store.TopicIdle || subDone.ReturnTopicID != "" {
		t.Fatalf("expected subtopic idle and return hook consumed after restart recovery, got %+v", subDone)
	}
	if srcMsgs := mustMessages(t, st, src.ID); len(srcMsgs) < 2 || !strings.Contains(srcMsgs[0].Content, "重启续接后顺利完成") {
		t.Fatalf("expected source topic notified after planned restart recovery, got %+v", srcMsgs)
	}
}

func TestSpawnThenValidationRejectsInvalidMemberAndArchivedSource(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupReturnTestEngine(t, func(_ *Engine, _ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})

	src := mustTopicTitle(t, st, "校验源话题")
	if _, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{SourceTopicID: src.ID, Title: "无效回传成员", ThenNotify: "nonexistent-agent"}); err == nil {
		t.Fatalf("expected error for unknown --then member")
	}
	if _, err := eng.ArchiveTopic(ctx, src.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{SourceTopicID: src.ID, Title: "已归档源话题", ThenNotify: "claude"}); err == nil {
		t.Fatalf("expected error when source topic is archived")
	}
}

func TestSpawnThenWaitsPastParallelGroupAndActionApproval(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var turnCount atomic.Int32

	eng, st := setupReturnTestEngine(t, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		topicID := req.Env["CLOWDER_TOPIC_ID"]
		if req.AgentID == "claude" && (strings.Contains(req.Prompt, "子话题回传") || strings.Contains(req.Prompt, "已汇总并行结果")) {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "源话题已验收并行子话题"})
			return
		}
		switch req.AgentID {
		case "codex":
			switch turnCount.Add(1) {
			case 1:
				if _, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID: topicID, FromAgentID: "codex", Targets: []string{"gemini", "claude"},
					Goal: "并行调研两套方案", Parallel: true, ThenNotify: "codex",
				}); err != nil {
					t.Errorf("QueueHandoff parallel: %v", err)
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "启动并行调研"})
			case 2:
				if _, err := eng.CreateApproval(runCtx, CreateApprovalInput{
					TopicID: topicID, FromAgentID: "codex", Kind: store.ApprovalKindAction,
					ActionType: "custom.deploy", Title: "审批执行变更", WakePolicy: store.ApprovalWakeAlways,
				}); err != nil {
					t.Errorf("CreateApproval(action): %v", err)
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "请审批后再最终收口。"})
			default:
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已汇总并行结果并完成审批后收口"})
			}
		case "gemini":
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Gemini 并行结果"})
		default:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Claude 并行结果"})
		}
	})

	eng.RegisterApprovalHandler(stubApprovalActionHandler{actionType: "custom.deploy"})
	src := mustTopic(t, st, store.Topic{Title: "并行主话题", LeadAgentID: "claude"})
	subID := mustSpawn(t, eng, SpawnSubtopicRequest{
		SourceTopicID: src.ID, Standalone: true, Title: "并行与审批子话题", Targets: []string{"codex"}, ThenNotify: "claude", Prompt: "先并行再审批再收口",
	}).Topic.ID
	eng.Wait()

	if subMid := mustGetTopic(t, st, subID); subMid.Status != store.TopicNeedsReply || subMid.ReturnTopicID != src.ID {
		t.Fatalf("expected needs_reply with intact return hook after action approval, got %+v", subMid)
	}
	if msgs := mustMessages(t, st, src.ID); len(msgs) != 0 {
		t.Fatalf("source topic must not be notified during parallel or pending approval, got %+v", msgs)
	}

	approvals, _ := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: subID, Status: "pending"})
	if len(approvals) != 1 {
		t.Fatalf("expected 1 pending action approval, got %d", len(approvals))
	}
	if _, err := eng.ResolveApproval(ctx, ResolveApprovalInput{ApprovalID: approvals[0].ID, Decision: "approve"}); err != nil {
		t.Fatalf("ResolveApproval: %v", err)
	}
	eng.Wait()

	if subDone := mustGetTopic(t, st, subID); subDone.Status != store.TopicIdle || subDone.ReturnTopicID != "" {
		t.Fatalf("expected idle and consumed return hook after approval resolution, got %+v", subDone)
	}
	if srcMsgs := mustMessages(t, st, src.ID); len(srcMsgs) < 2 || !strings.Contains(srcMsgs[0].Content, "已汇总并行结果并完成审批后收口") {
		t.Fatalf("expected final return receipt in source topic, got %+v", srcMsgs)
	}
}

func TestSpawnReturnSuppressedDuringPlannedRestartAndRecoversAfterClearOrTTL(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		ctx := context.Background()
		eng, st := setupTestEngine(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			if req.AgentID == "codex" {
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "子任务已完成"})
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "收到子话题回传"})
		})

		src := mustTopic(t, st, store.Topic{Title: "主话题", LeadAgentID: "claude"})

		// 1. Inside valid planned-restart window: --then return MUST stay suppressed.
		if _, err := eng.PreparePlannedRestart(ctx, "window check"); err != nil {
			t.Fatalf("PreparePlannedRestart: %v", err)
		}
		resDuring := mustSpawn(t, eng, SpawnSubtopicRequest{
			SourceTopicID: src.ID, Title: "窗口内子话题", Targets: []string{"codex"}, ThenNotify: "claude", Prompt: "窗口内执行",
		})
		eng.Wait()
		if subDuring := mustGetTopic(t, st, resDuring.Topic.ID); subDuring.ReturnTopicID != src.ID {
			t.Fatalf("expected return hook preserved during active planned-restart window, got %+v", subDuring)
		}
		if msgs := mustMessages(t, st, src.ID); len(msgs) != 0 {
			t.Fatalf("expected no return message while planned-restart window is active, got %+v", msgs)
		}

		// 2. Explicit ClearPlannedRestart immediately restores --then return for new subtopics.
		if err := eng.ClearPlannedRestart(ctx); err != nil {
			t.Fatalf("ClearPlannedRestart: %v", err)
		}
		resCleared := mustSpawn(t, eng, SpawnSubtopicRequest{
			SourceTopicID: src.ID, Title: "清理后子话题", Targets: []string{"codex"}, ThenNotify: "claude", Prompt: "清理后执行",
		})
		eng.Wait()
		if subCleared := mustGetTopic(t, st, resCleared.Topic.ID); subCleared.ReturnTopicID != "" {
			t.Fatalf("expected return hook consumed after ClearPlannedRestart, got %+v", subCleared)
		}
		if msgsAfterClear := mustMessages(t, st, src.ID); len(msgsAfterClear) < 2 || !strings.Contains(msgsAfterClear[0].Content, "清理后子话题") {
			t.Fatalf("expected return receipt in source topic after ClearPlannedRestart, got %+v", msgsAfterClear)
		}

		// 3. After TTL expires without restart or manual clear: --then return auto-recovers and clears manifest.
		eng.SetPlannedRestartTTL(30 * time.Millisecond)
		if _, err := eng.PreparePlannedRestart(ctx, "abandoned ttl check"); err != nil {
			t.Fatalf("PreparePlannedRestart 2: %v", err)
		}
		time.Sleep(50 * time.Millisecond)

		resAfterTTL := mustSpawn(t, eng, SpawnSubtopicRequest{
			SourceTopicID: src.ID, Title: "超时恢复子话题", Targets: []string{"codex"}, ThenNotify: "claude", Prompt: "TTL 过期后执行",
		})
		eng.Wait()
		if subTTL := mustGetTopic(t, st, resAfterTTL.Topic.ID); subTTL.ReturnTopicID != "" {
			t.Fatalf("expected return hook consumed after planned-restart TTL expiry, got %+v", subTTL)
		}
		if raw, err := st.GetSetting(ctx, PlannedRestartSettingKey); err != nil || raw != "" {
			t.Fatalf("expected expired planned-restart manifest deleted automatically, got raw=%q err=%v", raw, err)
		}
		foundTTLReturn := false
		for _, m := range mustMessages(t, st, src.ID) {
			if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "超时恢复子话题") {
				foundTTLReturn = true
				break
			}
		}
		if !foundTTLReturn {
			t.Fatalf("expected return receipt for TTL-recovered subtopic")
		}
	})
}
