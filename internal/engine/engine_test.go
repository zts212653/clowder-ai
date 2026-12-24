package engine

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupTestEngine(t *testing.T, handler func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event))) (*Engine, *store.Store) {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Aliases: []string{"claude", "opus"}, Available: true},
		{ID: "codex", Name: "codex", DisplayName: "Codex", Adapter: "mock", Aliases: []string{"codex", "gpt"}, Available: true},
		{ID: "gemini", Name: "gemini", DisplayName: "Gemini", Adapter: "mock", Aliases: []string{"gemini"}, Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatalf("create agent: %v", err)
		}
	}

	mock := runtime.NewMockRunner()
	mock.Handler = handler
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)

	return New(st, reg), st
}

func TestLayer1HandoffAndPingHuman(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var calls []string
	var engRef *Engine
	var topicID string

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		calls = append(calls, req.AgentID)
		callCount := len(calls)
		mu.Unlock()

		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-" + req.AgentID})
		switch {
		case req.AgentID == "claude" && callCount == 1:
			if _, err := engRef.QueueHandoff(context.Background(), QueueHandoffInput{
				TopicID:     topicID,
				FromAgentID: "claude",
				Targets:     []string{"codex"},
				Goal:        "审校安全边界",
			}); err != nil {
				t.Errorf("queue handoff failed: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "实现完毕，请审校。"})
		case req.AgentID == "codex" && callCount == 2:
			// Simulate `$CLOWDER_BIN ping "刷新窗口选 7 天还是 30 天？"` mid-turn.
			if _, err := engRef.PingHuman(context.Background(), PingHumanInput{
				TopicID:     topicID,
				FromAgentID: "codex",
				Reason:      "刷新窗口选 7 天还是 30 天？",
			}); err != nil {
				t.Errorf("ping human failed: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "发现一处取舍需要拍板：刷新窗口设 7 天还是 30 天？"})
		default:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已按拍板落地。"})
		}
	})
	engRef = eng

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "鉴权改造"}, nil)
	topicID = tp.ID
	if tp.Status != store.TopicIdle {
		t.Fatalf("new topic should start idle, got %q", tp.Status)
	}

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 改鉴权"}); err != nil {
		t.Fatalf("post: %v", err)
	}
	eng.Wait()

	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	if len(msgs) != 3 {
		t.Fatalf("expected 3 messages (user + claude + codex), got %d", len(msgs))
	}
	if msgs[1].Content != "实现完毕，请审校。" {
		t.Fatalf("unexpected claude visible text: %q", msgs[1].Content)
	}
	if msgs[2].PingReason != "刷新窗口选 7 天还是 30 天？" {
		t.Fatalf("expected pingReason on codex reply, got %q", msgs[2].PingReason)
	}

	tpAfter, _ := st.GetTopic(ctx, tp.ID)
	if tpAfter.Status != store.TopicNeedsReply {
		t.Fatalf("expected topic to be needs_reply after ping, got %q", tpAfter.Status)
	}
	if !strings.Contains(tpAfter.NeedsReplyNote, "Codex @了你") {
		t.Fatalf("expected needsReplyNote to cite Codex, got %q", tpAfter.NeedsReplyNote)
	}
	if tpAfter.UnreadCount != 2 {
		t.Fatalf("expected 2 unread public agent messages (claude + codex), got %d", tpAfter.UnreadCount)
	}

	// Reading the topic clears unreadCount, but does NOT clear active needs_reply.
	tpRead, err := eng.MarkTopicRead(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("mark read: %v", err)
	}
	if tpRead.UnreadCount != 0 {
		t.Fatalf("expected unreadCount=0 after mark read, got %d", tpRead.UnreadCount)
	}
	if tpRead.Status != store.TopicNeedsReply {
		t.Fatalf("marking read must not dismiss needs_reply, got %q", tpRead.Status)
	}

	// Human replying clears needs_reply; subsequent normal reply without ping settles to idle!
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@codex 选 7 天"}); err != nil {
		t.Fatalf("human follow-up: %v", err)
	}
	eng.Wait()

	tpDone, _ := st.GetTopic(ctx, tp.ID)
	if tpDone.Status != store.TopicIdle {
		t.Fatalf("normal reply without ping should settle to idle, got %q (%q)", tpDone.Status, tpDone.StatusNote)
	}
	if tpDone.NeedsReplyNote != "" {
		t.Fatalf("needsReplyNote should be cleared after human reply, got %q", tpDone.NeedsReplyNote)
	}
	if tpDone.UnreadCount != 1 {
		t.Fatalf("expected 1 unread message from codex final reply, got %d", tpDone.UnreadCount)
	}
}

func TestUnreadAndParallelPingPreservation(t *testing.T) {
	t.Parallel()
	var engRef *Engine
	var topicID string

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "claude" {
			// Claude pings human early and finishes quickly.
			_, _ = engRef.PingHuman(context.Background(), PingHumanInput{
				TopicID:     topicID,
				FromAgentID: "claude",
				Reason:      "确认数据库迁移策略",
			})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "请确认迁移策略。"})
			return
		}
		// Codex takes longer and finishes normally without pinging.
		time.Sleep(40 * time.Millisecond)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "前端检查无异常。"})
	})
	engRef = eng

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "并行 Ping 不丢"}, nil)
	topicID = tp.ID

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude @codex 分别看下"}); err != nil {
		t.Fatalf("post: %v", err)
	}
	eng.Wait()

	// Even though Codex finished last without calling ping, Claude's ping must survive!
	after, _ := st.GetTopic(ctx, tp.ID)
	if after.Status != store.TopicNeedsReply {
		t.Fatalf("expected Claude's ping to be preserved as needs_reply, got %q", after.Status)
	}

	// Dismissing needs_reply returns the topic cleanly to idle.
	dismissed, err := eng.DismissNeedsReply(ctx, tp.ID)
	if err != nil {
		t.Fatalf("dismiss: %v", err)
	}
	if dismissed.Status != store.TopicIdle || dismissed.NeedsReplyNote != "" {
		t.Fatalf("expected idle with empty needsReplyNote after dismiss, got status=%q note=%q", dismissed.Status, dismissed.NeedsReplyNote)
	}

	// Peer DM must not create unread messages or needs_reply.
	if _, err := eng.MarkTopicRead(ctx, tp.ID, 0); err != nil {
		t.Fatalf("mark read: %v", err)
	}
	if _, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID:     tp.ID,
		FromAgentID: "claude",
		ToAgentID:   "codex",
		Content:     "内部对齐下字段",
	}); err != nil {
		t.Fatalf("peer dm: %v", err)
	}
	eng.Wait()

	afterDM, _ := st.GetTopic(ctx, tp.ID)
	if afterDM.Status != store.TopicIdle {
		t.Fatalf("quiet peer DM must stay idle, got %q", afterDM.Status)
	}
	if afterDM.UnreadCount != 0 {
		t.Fatalf("peer DM must not increment human unreadCount, got %d", afterDM.UnreadCount)
	}
}

func TestParallelSimultaneousFinishNeverLeavesWorking(t *testing.T) {
	t.Parallel()
	for i := 0; i < 20; i++ {
		var engRef *Engine
		var topicID string
		var startWG sync.WaitGroup
		startWG.Add(2)

		eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			// Synchronize both siblings so they exit executeTask at the exact same instant.
			startWG.Done()
			startWG.Wait()
			if req.AgentID == "claude" {
				_, _ = engRef.PingHuman(context.Background(), PingHumanInput{
					TopicID:     topicID,
					FromAgentID: "claude",
					Reason:      "同步确认",
				})
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
		})
		engRef = eng

		ctx := context.Background()
		tp, err := st.CreateTopic(ctx, store.Topic{Title: "并发同时收工"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		topicID = tp.ID

		if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude @codex 一起看"}); err != nil {
			t.Fatalf("iter %d post: %v", i, err)
		}
		eng.Wait()

		after, err := st.GetTopic(ctx, tp.ID)
		if err != nil {
			t.Fatal(err)
		}
		if after.Status != store.TopicNeedsReply {
			t.Fatalf("iter %d: expected needs_reply after simultaneous finish, got %q (%q)", i, after.Status, after.StatusNote)
		}
	}
}

func TestLayer1ParallelBarrier(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var order []string
	var engRef *Engine
	var topicID string

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "codex" {
			time.Sleep(25 * time.Millisecond)
		}
		mu.Lock()
		order = append(order, req.AgentID)
		n := len(order)
		mu.Unlock()

		if req.AgentID == "claude" && n == 1 {
			if _, err := engRef.QueueHandoff(context.Background(), QueueHandoffInput{
				TopicID:     topicID,
				FromAgentID: "claude",
				Targets:     []string{"codex", "gemini"},
				Goal:        "各自检查",
				ThenNotify:  "claude",
				Parallel:    true,
			}); err != nil {
				t.Errorf("queue parallel handoff failed: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "兵分两路"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: req.AgentID + " 完成"})
	})
	engRef = eng

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "并行屏障"}, nil)
	topicID = tp.ID
	_, _ = eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 并行查一下"})
	eng.Wait()

	// Expect claude first, then codex & gemini in parallel, then claude notified last!
	if len(order) != 4 || order[0] != "claude" || order[3] != "claude" {
		t.Fatalf("unexpected barrier order: %v", order)
	}
}

func TestAutoHandoffNoSixHopLimit(t *testing.T) {
	t.Parallel()
	var turns int
	var mu sync.Mutex
	var engRef *Engine
	var topicID string
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		turns++
		cur := turns
		mu.Unlock()
		if cur >= 8 {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已完成全部 8 轮接力"})
			return
		}
		next := "codex"
		if req.AgentID == "codex" {
			next = "claude"
		}
		if _, err := engRef.QueueHandoff(context.Background(), QueueHandoffInput{
			TopicID:     topicID,
			FromAgentID: req.AgentID,
			Targets:     []string{next},
		}); err != nil {
			t.Errorf("queue handoff failed: %v", err)
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "接力"})
	})
	engRef = eng

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "连续自动接力测试"}, nil)
	topicID = tp.ID
	_, _ = eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 开始"})
	eng.Wait()

	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	if turns != 8 {
		t.Fatalf("expected 8 uninterrupted turns without 6-hop cap, got %d", turns)
	}
	last := msgs[len(msgs)-1]
	if !strings.Contains(last.Content, "已完成全部 8 轮接力") {
		t.Fatalf("expected final turn completion message, got %+v", last)
	}
}

func TestLeadAgentContextPromptInjection(t *testing.T) {
	t.Parallel()
	agents := []store.Agent{
		{ID: "claude", Name: "claude", DisplayName: "林深", Adapter: "claude", Model: "claude-opus-4-6", Available: true},
		{ID: "codex", Name: "codex", DisplayName: "老K", Adapter: "codex", Model: "gpt-5.3-codex", Available: true},
	}
	topic := store.Topic{Title: "方案设计", LeadAgentID: "claude"}

	leadPrompt := testBuildSystemPrompt(agents[0], topic, agents, true, nil)
	if strings.Contains(leadPrompt, "专长/备注") || strings.Contains(leadPrompt, "个性与风格") || strings.Contains(leadPrompt, "| 说明 |") {
		t.Fatalf("did not expect role/persona columns or lines in system prompt, got:\n%s", leadPrompt)
	}
	if !strings.Contains(leadPrompt, "统筹（主动协调与闭环责任人）") || !strings.Contains(leadPrompt, "主动拆解并用") {
		t.Fatalf("expected lead active coordination rules in lead prompt, got:\n%s", leadPrompt)
	}
	if !strings.Contains(leadPrompt, "peer send") {
		t.Fatalf("expected peer DM hint when peerEnabled=true, got:\n%s", leadPrompt)
	}

	peerPrompt := testBuildSystemPrompt(agents[1], topic, agents, false, nil)
	if !strings.Contains(peerPrompt, "统筹**是 **林深（`claude`）") || !strings.Contains(peerPrompt, "明确提出异议") {
		t.Fatalf("expected peer collaboration & objection rules in peer prompt, got:\n%s", peerPrompt)
	}
	if strings.Contains(peerPrompt, "peer send") {
		t.Fatalf("unexpected peer DM hint when peerEnabled=false")
	}
}

func setupSteerTestEngine(t *testing.T, steerHandler func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event))) (*Engine, *store.Store) {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "steer.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Aliases: []string{"claude"}, Available: true},
		{ID: "codex", Name: "codex", DisplayName: "Codex", Adapter: "mock", Aliases: []string{"codex"}, Available: true},
		{ID: "gemini", Name: "gemini", DisplayName: "Gemini", Adapter: "static_mock", Aliases: []string{"gemini"}, Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatalf("create agent: %v", err)
		}
	}

	steerMock := runtime.NewMockRunner()
	steerMock.SteerHandler = steerHandler

	staticMock := runtime.NewMockRunner()
	staticMock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		time.Sleep(40 * time.Millisecond)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "static-reply:" + req.AgentID})
	}

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", steerMock)
	reg.Register("static_mock", staticMock)

	eng := New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder", "/tmp/test-clowder.db")
	return eng, st
}

func TestParallelPeerLiveSteerDMAndHumanMidTurnSteer(t *testing.T) {
	t.Parallel()
	claudeReady := make(chan struct{})
	codexReady := make(chan struct{})
	var engRef *Engine
	var topicID string

	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-" + req.AgentID})
		if req.AgentID == "claude" {
			close(claudeReady)
			<-codexReady
			// Claude sends a live DM to Codex while both are running.
			res, err := engRef.SendPeerDM(ctx, PeerDMInput{
				TopicID:     topicID,
				FromAgentID: "claude",
				ToAgentID:   "codex",
				Content:     "接口字段用 user_id 还是 uid？",
			})
			if err != nil || res.Delivered != "steered" {
				emit(runtime.Event{Kind: runtime.EventError, Err: "dm to codex failed: " + res.Delivered})
				return
			}
			// Wait for Codex's steered reply DM + human mid-turn steer.
			var gotDM, gotHuman string
			deadline := time.After(3 * time.Second)
			for gotDM == "" || gotHuman == "" {
				select {
				case s := <-steerCh:
					if strings.Contains(s, "同伴私聊") {
						gotDM = s
					}
					if strings.Contains(s, "人类中途补充") {
						gotHuman = s
					}
				case <-deadline:
					emit(runtime.Event{Kind: runtime.EventError, Err: "claude timed out waiting for steers"})
					return
				}
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "对齐完成：" + gotDM + " / " + gotHuman})
			return
		}

		if req.AgentID == "codex" {
			close(codexReady)
			select {
			case s := <-steerCh:
				if !strings.Contains(s, "user_id") {
					emit(runtime.Event{Kind: runtime.EventError, Err: "unexpected steer: " + s})
					return
				}
				res, err := engRef.SendPeerDM(ctx, PeerDMInput{
					TopicID:     topicID,
					FromAgentID: "codex",
					ToAgentID:   "claude",
					Content:     "统一用 user_id",
				})
				if err != nil || res.Delivered != "steered" {
					emit(runtime.Event{Kind: runtime.EventError, Err: "dm back failed"})
					return
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "后端已按 user_id 落盘"})
			case <-time.After(3 * time.Second):
				emit(runtime.Event{Kind: runtime.EventError, Err: "codex timed out waiting for peer DM"})
			}
		}
	})
	engRef = eng

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "前后端并行联调"}, nil)
	topicID = tp.ID

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude @codex 并行开发用户模块"}); err != nil {
		t.Fatalf("post parallel: %v", err)
	}
	<-claudeReady
	<-codexReady

	// Human sends mid-turn steer directly to @claude without waiting for turn end.
	steerRes, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, SenderName: "政东", Content: "@claude 记得兼容旧字段"})
	if err != nil {
		t.Fatalf("human steer post: %v", err)
	}
	if len(steerRes.Routing.SteeredAgentIDs) != 1 || steerRes.Routing.SteeredAgentIDs[0] != "claude" {
		t.Fatalf("expected human message to steer claude, got routing: %+v", steerRes.Routing)
	}

	eng.Wait()

	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	var dmCount, publicAgentCount int
	var claudeReply string
	for _, m := range msgs {
		if m.Channel == store.ChannelDM {
			dmCount++
		} else if m.SenderType == store.SenderAgent {
			publicAgentCount++
			if m.AgentID == "claude" {
				claudeReply = m.Content
			}
		}
	}
	if dmCount != 2 {
		t.Fatalf("expected 2 DM messages in dm channel, got %d (msgs=%+v)", dmCount, msgs)
	}
	if publicAgentCount != 2 {
		t.Fatalf("expected 2 public agent replies (zero duplicate turns), got %d", publicAgentCount)
	}
	if !strings.Contains(claudeReply, "统一用 user_id") || !strings.Contains(claudeReply, "兼容旧字段") {
		t.Fatalf("expected claude reply to reflect both peer DM and human steer, got: %q", claudeReply)
	}
}

func TestPeerDMFallbackQueueQuotaAndPrivacy(t *testing.T) {
	t.Parallel()
	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok:" + req.AgentID})
	})

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "降级与配额"}, nil)

	// 1. Start non-steerable agent (gemini), then send DM while busy -> should degrade to "queued".
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@gemini 先跑一个耗时任务"}); err != nil {
		t.Fatalf("start gemini: %v", err)
	}
	// Wait briefly for gemini slot to become active.
	deadline := time.Now().Add(500 * time.Millisecond)
	for len(eng.ActiveAgents(tp.ID)) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}

	dmRes, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID:     tp.ID,
		FromAgentID: "claude",
		ToAgentID:   "gemini",
		Content:     "按钮圆角多少？",
	})
	if err != nil {
		t.Fatalf("dm to busy non-steerable agent failed: %v", err)
	}
	if dmRes.Delivered != "queued" && dmRes.Delivered != "woken" {
		t.Fatalf("expected queued/woken fallback for non-steerable adapter, got %q", dmRes.Delivered)
	}
	eng.Wait()

	// Verify gemini's DM reply stayed in ChannelDM, never polluting public timeline.
	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	var dmMsgs []store.Message
	for _, m := range msgs {
		if m.Channel == store.ChannelDM {
			dmMsgs = append(dmMsgs, m)
		}
	}
	if len(dmMsgs) < 2 {
		t.Fatalf("expected DM request + quiet DM reply in dm channel, got %d", len(dmMsgs))
	}

	// 2. Verify privacy: codex (uninvolved third agent) must NOT see claude<->gemini DMs in its turn prompt.
	unseen, _ := st.ListMessages(ctx, tp.ID, 0)
	codexPrompt := testBuildTurnPrompt(
		store.Agent{ID: "codex", DisplayName: "Codex"},
		map[string]string{"claude": "Claude", "gemini": "Gemini", "codex": "Codex"},
		unseen,
		nil,
		true,
		store.Message{SenderType: store.SenderUser, Content: "查下状态"},
		false, "", maxHistoryRunes, maxPerMsgRunes, i18n.LocaleZhCN, nil,
	).Prompt
	if strings.Contains(codexPrompt, "按钮圆角多少") {
		t.Fatalf("third-party agent leaked peer DM content:\n%s", codexPrompt)
	}

	// 3. Verify peer DMs are no longer capped by a per-turn counter.
	for i := 1; i <= 12; i++ {
		if _, err := eng.SendPeerDM(ctx, PeerDMInput{
			TopicID: tp.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "ping",
		}); err != nil {
			t.Fatalf("unexpected error on DM #%d: %v", i, err)
		}
		eng.Wait()
	}
}

func TestMentionRenamedAgentFollowsNewName(t *testing.T) {
	t.Parallel()
	agents := []store.Agent{
		{ID: "claude", Name: "宪宪", DisplayName: "宪宪", Adapter: "claude", Available: true},
		{ID: "claude2", Name: "Claude", DisplayName: "Claude", Adapter: "claude", Available: true},
	}

	gotRenamed := resolveExplicitOrFallbackFromMessages("@宪宪 帮忙看看这段代码", store.Topic{}, agents, nil, false)
	if !gotRenamed.Explicit || len(gotRenamed.TargetAgentIDs) != 1 || gotRenamed.TargetAgentIDs[0] != "claude" {
		t.Fatalf("expected @宪宪 to match renamed agent, got %+v", gotRenamed)
	}

	gotOther := resolveExplicitOrFallbackFromMessages("@Claude 看下另一个问题", store.Topic{}, agents, nil, false)
	if !gotOther.Explicit || len(gotOther.TargetAgentIDs) != 1 || gotOther.TargetAgentIDs[0] != "claude2" {
		t.Fatalf("expected @Claude to match only Claude without colliding on renamed agent's old ID, got %+v", gotOther)
	}
}

func TestFormatCommonsSchema(t *testing.T) {
	t.Parallel()
	if got := formatCommonsSchema(nil, maxCommonsSchemaChars); got != "" {
		t.Fatalf("expected empty for nil, got %q", got)
	}
	if got := formatCommonsSchema([]string{"  ", "\n"}, maxCommonsSchemaChars); got != "" {
		t.Fatalf("expected empty for blank entries, got %q", got)
	}

	normal := formatCommonsSchema([]string{
		`CREATE TABLE user_profile (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d', 'now', 'localtime')), -- inline comment
			tags TEXT CHECK (json_valid(tags)),
			FOREIGN KEY (key) REFERENCES other(id),
			CONSTRAINT uniq_key UNIQUE (key)
		)`,
		"CREATE VIEW brief AS SELECT * FROM user_profile",
		"CREATE VIEW named_view(a, b) AS SELECT key, value FROM user_profile",
		"CREATE VIRTUAL TABLE docs_fts USING fts5(title, body)",
	}, maxCommonsSchemaChars)
	for _, want := range []string{
		"- `user_profile`(key, value, tags)",
		"- view `brief`",
		"- view `named_view`(a, b)",
		"- CREATE VIRTUAL TABLE docs_fts USING fts5(title, body)",
	} {
		if !strings.Contains(normal, want) {
			t.Fatalf("unexpected normal schema formatting (missing %q):\n%s", want, normal)
		}
	}
	for _, unwanted := range []string{"PRIMARY KEY", "FOREIGN KEY", "CONSTRAINT", "strftime"} {
		if strings.Contains(normal, unwanted) {
			t.Fatalf("expected DDL constraint %q stripped from compact summary:\n%s", unwanted, normal)
		}
	}

	// Budget overflow after first table reports remaining count.
	ddls := []string{
		"CREATE TABLE t1 (id INT)",
		"CREATE TABLE t2 (id INT, note TEXT)",
		"CREATE TABLE t3 (id INT, body TEXT)",
	}
	truncated := formatCommonsSchema(ddls, 16)
	if !strings.Contains(truncated, "`t1`(id)") || strings.Contains(truncated, "`t2`") ||
		!strings.Contains(truncated, "还有 2 项结构未展开") {
		t.Fatalf("unexpected truncated schema formatting:\n%s", truncated)
	}

	// Single oversized UTF-8 table summary truncates safely on rune boundaries.
	giant := "CREATE TABLE 用户画像 (" + strings.Repeat("甲乙丙丁", 10) + " TEXT, 说明 TEXT)"
	giantOut := formatCommonsSchema([]string{giant}, 24)
	if !utf8.ValidString(giantOut) || !strings.Contains(giantOut, "...") || !strings.Contains(giantOut, "部分结构已截断") {
		t.Fatalf("unexpected giant DDL formatting:\n%s", giantOut)
	}

	// Quoted identifiers with spaces or SQL keywords are preserved cleanly.
	quoted := formatCommonsSchema([]string{`CREATE TABLE "my table" ("check" TEXT, [primary] INT, ` + "`note`" + ` TEXT)`}, maxCommonsSchemaChars)
	if quoted != "- `my table`(check, primary, note)" {
		t.Fatalf("unexpected quoted identifier summary: %q", quoted)
	}
}

func TestSharedWorkspacePromptAndEnv(t *testing.T) {
	t.Parallel()
	self := store.Agent{ID: "solo", Available: true}
	prompt := testBuildSystemPrompt(self, store.Topic{}, []store.Agent{self}, true, nil)
	wantDB := `"$CLOWDER_BIN" db`
	if goruntime.GOOS == "windows" {
		wantDB = `& "$env:CLOWDER_BIN" db`
	}
	if !strings.Contains(prompt, wantDB) || !strings.Contains(prompt, "私聊、凭证") || !strings.Contains(prompt, "peer list") || !strings.Contains(prompt, "peer send <成员ID> --topic") {
		t.Fatalf("unexpected solo CLI instructions: %s", prompt)
	}
	if strings.Contains(prompt, "本话题私聊") {
		t.Fatalf("did not expect same-topic peer hint when solo agent has no teammates: %s", prompt)
	}
	if strings.Contains(prompt, "当前共享库表清单") {
		t.Fatalf("unexpected schema section when schema is empty: %s", prompt)
	}

	data := filepath.Join(t.TempDir(), "instance.db")
	runs := make(chan runtime.RunRequest, 3)
	eng, st := setupTestEngine(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		runs <- req
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
	})
	eng.SetCLIEnv("http://127.0.0.1:3030", "/bin/clowder", data)
	for _, agent := range []string{"claude", "codex"} {
		ctx := t.Context()
		project, err := st.EnsureProject(ctx, agent, t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		topic, err := st.CreateTopic(ctx, store.Topic{Title: agent}, []string{project.ID})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = eng.PostUserMessage(ctx, PostInput{TopicID: topic.ID, Content: "@" + agent + " hello"}); err != nil {
			t.Fatal(err)
		}
		eng.Wait()
		select {
		case req := <-runs:
			if req.Env["CLOWDER_DATA_PATH"] != data || req.Env["CLOWDER_BIN"] != "/bin/clowder" || req.Cwd != project.Path || !strings.Contains(req.SystemPrompt, "sqlite_schema") {
				t.Fatalf("missing workspace CLI in %s: %v", req.Cwd, req.Env)
			}
			if strings.Contains(req.SystemPrompt, "当前共享库表清单") {
				t.Fatalf("expected no schema listing before workspace exists, got:\n%s", req.SystemPrompt)
			}
		default:
			t.Fatal("agent did not run")
		}
	}
	if _, err := os.Stat(data + ".commons"); !os.IsNotExist(err) {
		t.Fatalf("expected .commons not to be created by prompt building, err=%v", err)
	}

	// Once tables exist in the shared workspace, system prompt includes their DDL.
	var out bytes.Buffer
	if err := store.RunCommons(t.Context(), data, "CREATE TABLE user_profile (key TEXT PRIMARY KEY, value TEXT)", false, &out); err != nil {
		t.Fatalf("RunCommons: %v", err)
	}
	ctx := t.Context()
	project, err := st.EnsureProject(ctx, "profile-check", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "schema"}, []string{project.ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = eng.PostUserMessage(ctx, PostInput{TopicID: topic.ID, Content: "@claude hello"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	select {
	case req := <-runs:
		if !strings.Contains(req.SystemPrompt, "当前已有表") ||
			!strings.Contains(req.SystemPrompt, "- `user_profile`(key, value)") {
			t.Fatalf("expected shared workspace schema in system prompt, got:\n%s", req.SystemPrompt)
		}
	default:
		t.Fatal("agent did not run")
	}
}

func TestConcurrentCompletionOrderingAndWatermarks(t *testing.T) {
	t.Parallel()
	claudeStarted := make(chan struct{})
	releaseClaude := make(chan struct{})
	codexDone := make(chan struct{})

	var mu sync.Mutex
	var claudeTurn2Prompt string
	var codexTurn2Prompt string
	claudeCalls := 0
	codexCalls := 0

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		switch req.AgentID {
		case "claude":
			mu.Lock()
			claudeCalls++
			call := claudeCalls
			mu.Unlock()
			if call == 1 {
				close(claudeStarted)
				<-releaseClaude
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Claude 的晚到回复"})
			} else {
				mu.Lock()
				claudeTurn2Prompt = req.Prompt
				mu.Unlock()
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Claude 第二轮收到"})
			}
		case "codex":
			mu.Lock()
			codexCalls++
			call := codexCalls
			mu.Unlock()
			if call == 1 {
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Codex 先回你好呀"})
				close(codexDone)
			} else {
				mu.Lock()
				codexTurn2Prompt = req.Prompt
				mu.Unlock()
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Codex 第二轮收到"})
			}
		}
	})

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "并发收口顺序"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	// 1. User asks Claude; wait until Claude is actively running.
	res1, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 现在你的系统提示词里有啥？"})
	if err != nil {
		t.Fatalf("post 1: %v", err)
	}
	<-claudeStarted

	// 2. While Claude is still running, user asks Codex and Codex finishes first.
	res2, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@codex 你好呀"})
	if err != nil {
		t.Fatalf("post 2: %v", err)
	}
	<-codexDone
	// Wait briefly for Codex's FinalizeMessage to commit before releasing Claude.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		msgs, _ := st.ListMessages(ctx, tp.ID, 0)
		codexCommitted := false
		for _, m := range msgs {
			if m.AgentID == "codex" && m.Status == store.StatusComplete {
				codexCommitted = true
				break
			}
		}
		if codexCommitted {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	// 3. Release Claude so it finishes AFTER Codex.
	close(releaseClaude)
	eng.Wait()

	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("list messages: %v", err)
	}
	if len(msgs) != 4 {
		t.Fatalf("expected 4 messages, got %d: %+v", len(msgs), msgs)
	}
	// Expected causal order: u1 -> u2 -> codex -> claude (promoted to end on finalize).
	if msgs[0].ID != res1.Message.ID || msgs[1].ID != res2.Message.ID || msgs[2].AgentID != "codex" || msgs[3].AgentID != "claude" {
		t.Fatalf("unexpected timeline order: [%s, %s, %s(%s), %s(%s)]",
			msgs[0].SenderType, msgs[1].SenderType, msgs[2].SenderType, msgs[2].AgentID, msgs[3].SenderType, msgs[3].AgentID)
	}
	if msgs[3].TriggerMessageID != res1.Message.ID {
		t.Fatalf("expected claude triggerMessageId=%s, got %s", res1.Message.ID, msgs[3].TriggerMessageID)
	}
	if msgs[2].TriggerMessageID != res2.Message.ID {
		t.Fatalf("expected codex triggerMessageId=%s, got %s", res2.Message.ID, msgs[2].TriggerMessageID)
	}

	// Unread count after u2 must include BOTH codex and claude replies.
	tpAfter, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("get topic: %v", err)
	}
	if tpAfter.UnreadCount != 2 {
		t.Fatalf("expected unreadCount=2, got %d", tpAfter.UnreadCount)
	}

	// 4. Next turn: Codex must see Claude's later reply, and Claude must see u2 + Codex's reply.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@codex 看到 Claude 说的了吗？"}); err != nil {
		t.Fatalf("post 3: %v", err)
	}
	eng.Wait()
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 看到 Codex 说的了吗？"}); err != nil {
		t.Fatalf("post 4: %v", err)
	}
	eng.Wait()

	mu.Lock()
	gotCodexPrompt := codexTurn2Prompt
	gotClaudePrompt := claudeTurn2Prompt
	mu.Unlock()

	if !strings.Contains(gotCodexPrompt, "Claude 的晚到回复") {
		t.Fatalf("expected codex turn 2 to see claude's finalized reply, got:\n%s", gotCodexPrompt)
	}
	if !strings.Contains(gotClaudePrompt, "Codex 先回你好呀") {
		t.Fatalf("expected claude turn 2 to see codex's concurrent reply, got:\n%s", gotClaudePrompt)
	}
}

func TestSteerAndHistoryCarryAttachments(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Aliases: []string{"claude"}, Available: true},
		{ID: "codex", Name: "codex", DisplayName: "Codex", Adapter: "mock", Aliases: []string{"codex"}, Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatalf("create agent: %v", err)
		}
	}
	mock := runtime.NewMockRunner()
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := New(st, reg)

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "steer-att"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	started := make(chan struct{})
	steered := make(chan string, 1)
	mock.SteerHandler = func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-" + req.AgentID})
		if req.AgentID == "claude" {
			close(started)
			select {
			case msg := <-steerCh:
				steered <- msg
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "看到了补充截图"})
			case <-time.After(3 * time.Second):
			}
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "codex ok"})
	}

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 开始排查"}); err != nil {
		t.Fatalf("post 1: %v", err)
	}
	<-started

	// Mid-turn attachment-only steer!
	att := store.Attachment{
		ID:       "att-12345678",
		Name:     "bug-screen.png",
		MimeType: "image/png",
		Size:     1024,
		Path:     "/tmp/bug-screen.png",
		IsImage:  true,
	}
	res, err := eng.PostUserMessage(ctx, PostInput{
		TopicID:     tp.ID,
		Content:     "",
		Attachments: []store.Attachment{att},
	})
	if err != nil {
		t.Fatalf("steer post with attachment only: %v", err)
	}
	if len(res.Routing.SteeredAgentIDs) != 1 || res.Routing.SteeredAgentIDs[0] != "claude" {
		t.Fatalf("expected steered claude, got %+v", res.Routing)
	}
	steerMsg := <-steered
	if !strings.Contains(steerMsg, "bug-screen.png") || !strings.Contains(steerMsg, "/tmp/bug-screen.png") {
		t.Fatalf("expected steer text to include attachment info, got %q", steerMsg)
	}
	eng.Wait()

	if len(mock.SteerAttachments) != 1 || len(mock.SteerAttachments[0]) != 1 || mock.SteerAttachments[0][0].Path != "/tmp/bug-screen.png" {
		t.Fatalf("expected runtime Steer to receive attachment struct, got %+v", mock.SteerAttachments)
	}

	// Next turn for codex should include the attachment-only message in unseen history
	mock.SteerHandler = nil
	var codexPrompt string
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		codexPrompt = req.Prompt
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@codex 帮我看前面那张图"}); err != nil {
		t.Fatalf("post 3: %v", err)
	}
	eng.Wait()
	if !strings.Contains(codexPrompt, "bug-screen.png") {
		t.Fatalf("expected unseen history for codex to preserve attachment-only message, got:\n%s", codexPrompt)
	}
}

func TestSteerDoesNotSkipConcurrentPeerReply(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "steer-peer.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Aliases: []string{"claude"}, Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Aliases: []string{"codex"}, Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatalf("create agent: %v", err)
		}
	}
	mock := runtime.NewMockRunner()
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := New(st, reg)

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "steer不吞同伴发言"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	claudeStarted := make(chan struct{})
	codexDone := make(chan struct{})
	var codexOnce sync.Once
	var mu sync.Mutex
	claudeCalls := 0
	codexCalls := 0
	var claudeTurn2Prompt string

	mock.SteerHandler = func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-" + req.AgentID})
		switch req.AgentID {
		case "claude":
			mu.Lock()
			claudeCalls++
			call := claudeCalls
			mu.Unlock()
			if call == 1 {
				close(claudeStarted)
				select {
				case <-steerCh:
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Claude 收到插话并完成"})
				case <-time.After(3 * time.Second):
					emit(runtime.Event{Kind: runtime.EventError, Err: "timed out waiting for steer"})
				}
			} else {
				mu.Lock()
				claudeTurn2Prompt = req.Prompt
				mu.Unlock()
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Claude 第二轮看到 Codex 啦"})
			}
		case "codex":
			mu.Lock()
			codexCalls++
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Codex 的关键方案结论"})
			codexOnce.Do(func() { close(codexDone) })
		}
	}

	// 1. Claude starts working.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 开始分析"}); err != nil {
		t.Fatalf("post 1: %v", err)
	}
	<-claudeStarted

	// 2. While Claude is still busy, Codex answers on the public timeline and finishes.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@codex 你先给一个结论"}); err != nil {
		t.Fatalf("post 2: %v", err)
	}
	<-codexDone
	codexFinished := false
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		msgs, _ := st.ListMessages(ctx, tp.ID, 0)
		done := false
		for _, m := range msgs {
			if m.AgentID == "codex" && m.Status == store.StatusComplete {
				done = true
				break
			}
		}
		if done && !eng.isAgentActive(tp.ID, "codex") {
			codexFinished = true
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !codexFinished {
		t.Fatalf("timed out waiting for codex to finalize and leave active slots (active=%v)", eng.ActiveAgents(tp.ID))
	}

	// 3. Human sends a mid-turn steer to Claude (higher seq than Codex's reply!).
	steerRes, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "顺便补充一个约束条件XYZ"})
	if err != nil {
		t.Fatalf("post 3 steer: %v", err)
	}
	if len(steerRes.Routing.SteeredAgentIDs) != 1 || steerRes.Routing.SteeredAgentIDs[0] != "claude" {
		t.Fatalf("expected live steer to claude, got %+v", steerRes.Routing)
	}
	eng.Wait()

	// 4. Next turn for Claude: MUST still see Codex's reply, and MUST NOT replay the already-steered message.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 评价一下 Codex 刚才的方案"}); err != nil {
		t.Fatalf("post 4: %v", err)
	}
	eng.Wait()

	mu.Lock()
	gotPrompt := claudeTurn2Prompt
	gotCodexCalls := codexCalls
	mu.Unlock()

	if gotCodexCalls != 1 {
		t.Fatalf("expected codex to run exactly once, got %d", gotCodexCalls)
	}

	if !strings.Contains(gotPrompt, "Codex 的关键方案结论") {
		t.Fatalf("expected claude turn 2 to include codex's concurrent reply (not skipped by steer), got:\n%s", gotPrompt)
	}
	if strings.Contains(gotPrompt, "顺便补充一个约束条件XYZ") {
		t.Fatalf("expected already-steered user message NOT to be duplicated in history, got:\n%s", gotPrompt)
	}
}

func TestConcurrentStreamingPresenceHintAndLateDelivery(t *testing.T) {
	t.Parallel()
	claudeStarted := make(chan struct{})
	releaseClaude := make(chan struct{})
	codexTurn1Done := make(chan struct{})

	var mu sync.Mutex
	var codexTurn1Prompt, codexTurn2Prompt string
	codexCalls := 0

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		switch req.AgentID {
		case "claude":
			close(claudeStarted)
			<-releaseClaude
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Claude 的完整回答内容"})
		case "codex":
			mu.Lock()
			codexCalls++
			call := codexCalls
			if call == 1 {
				codexTurn1Prompt = req.Prompt
			} else {
				codexTurn2Prompt = req.Prompt
			}
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Codex ok"})
			if call == 1 {
				close(codexTurn1Done)
			}
		}
	})

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "并发在场感知"}, nil)

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 帮我查一下"}); err != nil {
		t.Fatalf("post 1: %v", err)
	}
	<-claudeStarted

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@codex 你好"}); err != nil {
		t.Fatalf("post 2: %v", err)
	}
	<-codexTurn1Done

	close(releaseClaude)
	eng.Wait()

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@codex 现在看到 Claude 了吗"}); err != nil {
		t.Fatalf("post 3: %v", err)
	}
	eng.Wait()

	mu.Lock()
	p1, p2 := codexTurn1Prompt, codexTurn2Prompt
	mu.Unlock()

	if !strings.Contains(p1, "[本话题并发状态]") || !strings.Contains(p1, "Claude 正在回复中") {
		t.Fatalf("expected codex turn 1 to see streaming presence hint for Claude, got:\n%s", p1)
	}
	if !strings.Contains(p2, "Claude 的完整回答内容") {
		t.Fatalf("expected codex turn 2 to receive Claude's finalized reply, got:\n%s", p2)
	}
	if strings.Contains(p2, "[本话题并发状态]") {
		t.Fatalf("expected no streaming presence hint once Claude finished, got:\n%s", p2)
	}
}

func TestSessionExpiredRebuildsFullHistoryAndOwnReplies(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "session-expired.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Aliases: []string{"claude"}, Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Aliases: []string{"codex"}, Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatalf("create agent: %v", err)
		}
	}
	mock := runtime.NewMockRunner()
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := New(st, reg)

	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "过期会话自动重灌"}, nil)

	var mu sync.Mutex
	expireNextCodexResume := false
	var rebuiltPrompt string
	var rebuiltSessionID string

	mock.BeforeRun = func(req runtime.RunRequest) error {
		mu.Lock()
		shouldExpire := expireNextCodexResume && req.AgentID == "codex" && req.SessionID != ""
		mu.Unlock()
		if shouldExpire {
			return fmt.Errorf("%w: thread missing", runtime.ErrSessionExpired)
		}
		return nil
	}
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		switch req.AgentID {
		case "claude":
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "claude-s1"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Claude 第一轮提出的架构方案"})
		case "codex":
			mu.Lock()
			if expireNextCodexResume && req.SessionID == "" {
				rebuiltPrompt = req.Prompt
				rebuiltSessionID = req.SessionID
			}
			mu.Unlock()
			sid := "codex-s1"
			if expireNextCodexResume {
				sid = "codex-s2-fresh"
			}
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: sid})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Codex 第一轮的补充意见"})
		}
	}

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 先出架构"}); err != nil {
		t.Fatalf("post 1: %v", err)
	}
	eng.Wait()
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@codex 补充一下"}); err != nil {
		t.Fatalf("post 2: %v", err)
	}
	eng.Wait()

	mu.Lock()
	expireNextCodexResume = true
	mu.Unlock()

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@codex 总结一下前面所有人说的"}); err != nil {
		t.Fatalf("post 3: %v", err)
	}
	eng.Wait()

	mu.Lock()
	gotPrompt := rebuiltPrompt
	gotSID := rebuiltSessionID
	mu.Unlock()

	if gotSID != "" {
		t.Fatalf("expected fresh retry with empty SessionID, got %q", gotSID)
	}
	if !strings.Contains(gotPrompt, "Claude 第一轮提出的架构方案") {
		t.Fatalf("expected rebuilt full history to contain Claude's earlier reply, got:\n%s", gotPrompt)
	}
	if !strings.Contains(gotPrompt, "Codex（你之前的发言）") || !strings.Contains(gotPrompt, "Codex 第一轮的补充意见") {
		t.Fatalf("expected rebuilt full history to preserve Codex's own earlier reply, got:\n%s", gotPrompt)
	}
	sess, _ := st.GetAgentSession(ctx, tp.ID, "codex")
	if sess.CLISessionID != "codex-s2-fresh" {
		t.Fatalf("expected persisted session to update to fresh id, got %+v", sess)
	}
	tpAfter, _ := st.GetTopic(ctx, tp.ID)
	if tpAfter.Status == store.TopicError {
		t.Fatalf("expected topic not to end in error after automatic session rebuild, got %+v", tpAfter)
	}
}

func TestAsyncResumeErrorFallbackRetriesWithFullHistory(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	claudeCalls := 0
	var retryPrompt string

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "codex" {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "codex-s1"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Codex 的基准测试数据"})
			return
		}
		mu.Lock()
		claudeCalls++
		call := claudeCalls
		mu.Unlock()
		switch call {
		case 1:
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "claude-old"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Claude 首轮回答"})
		case 2:
			// Simulate `claude --resume claude-old` exiting with an async resume error and zero text.
			emit(runtime.Event{Kind: runtime.EventError, Err: "No conversation found with session ID: claude-old"})
		case 3:
			mu.Lock()
			retryPrompt = req.Prompt
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "claude-new"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Claude 重建会话后成功回答"})
		}
	})

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "异步resume重建"}, nil)

	_, _ = eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 先聊一句"})
	eng.Wait()
	_, _ = eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@codex 跑一下数据"})
	eng.Wait()
	_, _ = eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 综合一下"})
	eng.Wait()

	mu.Lock()
	calls := claudeCalls
	gotRetry := retryPrompt
	mu.Unlock()

	if calls != 3 {
		t.Fatalf("expected 3 claude runs (initial + failed resume + fresh retry), got %d", calls)
	}
	if !strings.Contains(gotRetry, "Claude 首轮回答") || !strings.Contains(gotRetry, "Codex 的基准测试数据") {
		t.Fatalf("expected async retry prompt to rebuild full history, got:\n%s", gotRetry)
	}
	tpAfter, _ := st.GetTopic(ctx, tp.ID)
	if tpAfter.Status == store.TopicError {
		t.Fatalf("expected clean idle status after async resume recovery, got %+v", tpAfter)
	}
}

func TestTurnPromptRuneBudgetAndExplicitTruncationNotice(t *testing.T) {
	t.Parallel()
	self := store.Agent{ID: "codex", DisplayName: "Codex"}
	agentNames := map[string]string{"claude": "Claude", "codex": "Codex"}
	longCN := func(ch string, n int) string { return strings.Repeat(ch, n) }

	// 3 Chinese messages of 1000 runes (3000 UTF-8 bytes) each.
	// With a 2500-rune budget, rune counting fits 2 messages (2000+ runes),
	// whereas byte counting would wrongly fit only 1.
	msgs := []store.Message{
		{ID: "m1", Seq: 1, SenderType: store.SenderAgent, AgentID: "claude", Content: "早期甲" + longCN("甲", 997), Status: store.StatusComplete},
		{ID: "m2", Seq: 2, SenderType: store.SenderAgent, AgentID: "claude", Content: "中期乙" + longCN("乙", 997), Status: store.StatusComplete},
		{ID: "m3", Seq: 3, SenderType: store.SenderAgent, AgentID: "claude", Content: "近期丙" + longCN("丙", 997), Status: store.StatusComplete},
	}
	trig := store.Message{ID: "m4", Seq: 4, SenderType: store.SenderUser, Content: "@codex 看一下"}

	res := testBuildTurnPrompt(self, agentNames, msgs, nil, true, trig, false, "", 2500, 1200, i18n.LocaleZhCN, nil)
	if res.OmittedHistoryCount != 1 {
		t.Fatalf("expected exactly 1 omitted message under 2500-rune budget, got %d", res.OmittedHistoryCount)
	}
	if !strings.Contains(res.Prompt, "另有 1 条更早消息因篇幅未展开") {
		t.Fatalf("expected explicit truncation notice, got:\n%s", res.Prompt)
	}
	if !strings.Contains(res.Prompt, `session read "clowder:$CLOWDER_TOPIC_ID"`) {
		t.Fatalf("expected full-history lookup command hint, got:\n%s", res.Prompt)
	}
	if strings.Contains(res.Prompt, "早期甲") {
		t.Fatalf("expected oldest message m1 to be omitted")
	}
	if !strings.Contains(res.Prompt, "中期乙") || !strings.Contains(res.Prompt, "近期丙") {
		t.Fatalf("expected recent 2 Chinese messages (m2 and m3) to fit under 2500-rune budget")
	}

	// Single over-limit message includes exact dropped rune count.
	oversized := []store.Message{
		{ID: "m-big", Seq: 1, SenderType: store.SenderAgent, AgentID: "claude", Content: longCN("文", 500), Status: store.StatusComplete},
	}
	resBig := testBuildTurnPrompt(self, agentNames, oversized, nil, true, trig, false, "", 2500, 100, i18n.LocaleZhCN, nil)
	if !strings.Contains(resBig.Prompt, "中间省略 400 字") {
		t.Fatalf("expected per-message dropped rune count notice, got:\n%s", resBig.Prompt)
	}
}

func TestTurnPromptHistoryFormatting(t *testing.T) {
	t.Parallel()
	self := store.Agent{ID: "antigravity", DisplayName: "斑斑"}
	agentNames := map[string]string{"antigravity": "斑斑", "codex": "砚砚", "claude": "宪宪"}
	base := time.Date(2026, 12, 15, 11, 20, 0, 0, time.Local)
	prevDay := base.Add(-24 * time.Hour)

	msgs := []store.Message{
		{
			ID:         "m1",
			Seq:        1,
			SenderType: store.SenderUser,
			Content:    "之前的提问",
			Status:     store.StatusComplete,
			CreatedAt:  prevDay,
		},
		{
			ID:         "m2",
			Seq:        2,
			SenderType: store.SenderUser,
			Content:    "看看这张截图\n```txt\nline1\n```",
			Attachments: []store.Attachment{
				{Name: "shot.png", MimeType: "image/png", Size: 2048, IsImage: true, Path: "/tmp/shot.png"},
			},
			Status:    store.StatusComplete,
			CreatedAt: base.Add(2 * time.Minute),
		},
		{
			ID:               "m3",
			Seq:              3,
			SenderType:       store.SenderAgent,
			AgentID:          "codex",
			TriggerMessageID: "m1",
			Content:          "第一段结论\n\n第二段补充",
			WorkRefs:         []store.WorkCardRef{{Title: "架构全景", Slug: "arch", Version: 2}},
			Action:           &store.ActionIntent{Action: "handoff", Targets: []string{"claude"}},
			Status:           store.StatusComplete,
			CreatedAt:        base.Add(5 * time.Minute),
		},
	}
	trig := store.Message{ID: "m4", Seq: 4, SenderType: store.SenderUser, Content: "继续", CreatedAt: base.Add(6 * time.Minute)}

	// m1 was already seen in an earlier turn, but m3's reply relation to #1 should still resolve.
	seen := map[string]bool{"m1": true}
	res := testBuildTurnPrompt(self, agentNames, msgs, seen, true, trig, false, "", maxHistoryRunes, maxPerMsgRunes, i18n.LocaleZhCN, nil)
	p := res.Prompt

	if !strings.Contains(p, "[对话历史 - 自你上次发言后的 2 条消息]") {
		t.Fatalf("expected updated delta history header, got:\n%s", p)
	}
	wantM2Header := fmt.Sprintf("[#2 · %s · 用户]", msgs[1].CreatedAt.Local().Format("15:04"))
	if !strings.Contains(p, wantM2Header+"\n看看这张截图\n```txt\nline1\n```\n[附件: shot.png (image/png, 2.0KB, path: /tmp/shot.png)]") {
		t.Fatalf("expected m2 header, body, and separate attachment line, got:\n%s", p)
	}
	wantM3Header := fmt.Sprintf("[#3 · %s · 砚砚 · 回复 #1 用户 · 交接→宪宪]", msgs[2].CreatedAt.Local().Format("15:04"))
	wantBetween := "\n[附件: shot.png (image/png, 2.0KB, path: /tmp/shot.png)]\n\n" + wantM3Header + "\n第一段结论\n\n第二段补充\n[发布作品：架构全景（slug=arch, v2）]"
	if !strings.Contains(p, wantBetween) {
		t.Fatalf("expected blank-line separation, reply link, handoff tag, and separate work line, got:\n%s", p)
	}

	// Cross-day message shows MM-DD HH:MM when included (cold session).
	cold := testBuildTurnPrompt(self, agentNames, msgs, nil, false, trig, false, "", maxHistoryRunes, maxPerMsgRunes, i18n.LocaleZhCN, nil)
	wantM1Header := fmt.Sprintf("[#1 · %s · 用户]", prevDay.Local().Format("01-02 15:04"))
	if !strings.Contains(cold.Prompt, "[对话历史 - 本话题此前 3 条消息]\n"+wantM1Header) {
		t.Fatalf("expected cross-day date prefix in cold session header, got:\n%s", cold.Prompt)
	}
}

func TestEnginePreservesInterleavedThinkingAndToolTrace(t *testing.T) {
	t.Parallel()
	exitTwo := 2
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: "第一段"})
		emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: "思考"})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t1", ToolName: "Bash", ToolInput: `{"command":"rg foo"}`})
		time.Sleep(25 * time.Millisecond)
		emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "t1", ToolName: "Bash", ToolOutput: "err", ToolStatus: "error", ToolExitCode: &exitTwo})
		emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: "第二段思考"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "最终回答"})
	})

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "时间线测试"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 测试"}); err != nil {
		t.Fatalf("post user msg: %v", err)
	}

	deadline := time.Now().Add(3 * time.Second)
	var agentMsg *store.Message
	for time.Now().Before(deadline) {
		msgs, _ := st.ListMessages(ctx, tp.ID, 0)
		for i := range msgs {
			if msgs[i].SenderType == store.SenderAgent && msgs[i].Status == store.StatusComplete {
				agentMsg = &msgs[i]
				break
			}
		}
		if agentMsg != nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if agentMsg == nil {
		t.Fatalf("timed out waiting for completed agent message")
	}
	if agentMsg.Thinking != "第一段思考第二段思考" {
		t.Fatalf("expected combined Thinking for backward compat, got %q", agentMsg.Thinking)
	}
	if len(agentMsg.ToolEvents) != 4 {
		t.Fatalf("expected 4 interleaved trace events (think, tool_use, tool_result, think), got %d: %#v", len(agentMsg.ToolEvents), agentMsg.ToolEvents)
	}
	if agentMsg.ToolEvents[0].Type != "thinking" || agentMsg.ToolEvents[0].Output != "第一段思考" {
		t.Fatalf("unexpected event[0]: %#v", agentMsg.ToolEvents[0])
	}
	if agentMsg.ToolEvents[1].Type != "tool_use" || agentMsg.ToolEvents[1].ID != "t1" {
		t.Fatalf("unexpected event[1]: %#v", agentMsg.ToolEvents[1])
	}
	if agentMsg.ToolEvents[2].Type != "tool_result" || agentMsg.ToolEvents[2].ExitCode == nil || *agentMsg.ToolEvents[2].ExitCode != 2 || agentMsg.ToolEvents[2].DurationMS <= 0 {
		t.Fatalf("unexpected event[2]: %#v", agentMsg.ToolEvents[2])
	}
	if agentMsg.ToolEvents[3].Type != "thinking" || agentMsg.ToolEvents[3].Output != "第二段思考" {
		t.Fatalf("unexpected event[3]: %#v", agentMsg.ToolEvents[3])
	}
}

func TestRoutingIgnoresMixedCaseURLMentions(t *testing.T) {
	t.Parallel()
	agents := []store.Agent{
		{ID: "claude", Name: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", Adapter: "mock", Available: true},
	}
	got := resolveExplicitOrFallbackFromMessages("HTTPS://a.test/@claude?q=@all#ideate @codex", store.Topic{}, agents, nil, true)
	if !got.Explicit || got.Mode != ModeExecute || len(got.TargetAgentIDs) != 1 || got.TargetAgentIDs[0] != "codex" {
		t.Fatalf("expected only the standalone mention, got %+v", got)
	}
}

func TestFallbackRoutingLeadFirstAndSingleTarget(t *testing.T) {
	t.Parallel()
	agents := []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
		{ID: "gemini", Name: "Gemini", DisplayName: "Gemini", Adapter: "mock", Available: true},
		{ID: "offline", Name: "Offline", DisplayName: "Offline", Adapter: "mock", Available: false},
	}

	multiMentionHistory := []store.Message{
		{ID: "m1", SenderType: store.SenderUser, Content: "@codex @gemini 一起看看这个设计"},
		{ID: "m2", SenderType: store.SenderAgent, AgentID: "gemini", Status: store.StatusComplete, Content: "gemini 回复"},
	}

	// 1. Topic has an available lead: implicit message routes ONLY to lead even after multi-@ history.
	gotLead := resolveExplicitOrFallbackFromMessages("继续推进吧", store.Topic{LeadAgentID: "claude"}, agents, multiMentionHistory, true)
	if gotLead.Explicit || gotLead.Layer != "fallback" || gotLead.Mode != ModeExecute ||
		len(gotLead.TargetAgentIDs) != 1 || gotLead.TargetAgentIDs[0] != "claude" {
		t.Fatalf("expected fallback to lead claude (serial), got %+v", gotLead)
	}

	// 2. Explicit @ still overrides topic lead.
	gotExplicit := resolveExplicitOrFallbackFromMessages("@gemini 你来写单测", store.Topic{LeadAgentID: "claude"}, agents, multiMentionHistory, true)
	if !gotExplicit.Explicit || gotExplicit.Layer != "layer1_explicit" ||
		len(gotExplicit.TargetAgentIDs) != 1 || gotExplicit.TargetAgentIDs[0] != "gemini" {
		t.Fatalf("expected explicit @gemini to override lead, got %+v", gotExplicit)
	}

	// 3. Unavailable lead degrades cleanly to first available @ from previous user message.
	gotOfflineLead := resolveExplicitOrFallbackFromMessages("继续", store.Topic{LeadAgentID: "offline"}, agents, multiMentionHistory, true)
	if len(gotOfflineLead.TargetAgentIDs) != 1 || gotOfflineLead.TargetAgentIDs[0] != "codex" || gotOfflineLead.Mode != ModeExecute {
		t.Fatalf("expected offline lead to degrade to first previous @ (codex), got %+v", gotOfflineLead)
	}

	// 4. No lead + previous user message @'d multiple agents -> ONLY first available @ (not all).
	gotFirstMention := resolveExplicitOrFallbackFromMessages("补充一句", store.Topic{}, agents, multiMentionHistory, true)
	if gotFirstMention.Mode != ModeExecute || len(gotFirstMention.TargetAgentIDs) != 1 || gotFirstMention.TargetAgentIDs[0] != "codex" {
		t.Fatalf("expected single target [codex] after multi-@ without lead, got %+v", gotFirstMention)
	}

	// 5. Previous user message had unavailable first @ -> skips to first available @ (gemini).
	partialAvailHistory := []store.Message{
		{ID: "m1", SenderType: store.SenderUser, Content: "@offline @gemini @codex 帮忙看下"},
	}
	gotSkipOffline := resolveExplicitOrFallbackFromMessages("继续", store.Topic{}, agents, partialAvailHistory, true)
	if len(gotSkipOffline.TargetAgentIDs) != 1 || gotSkipOffline.TargetAgentIDs[0] != "gemini" {
		t.Fatalf("expected skip unavailable first @ to [gemini], got %+v", gotSkipOffline)
	}

	// 6. Previous user message used @all -> implicit follow-up still picks only first available agent.
	allMentionHistory := []store.Message{
		{ID: "m1", SenderType: store.SenderUser, Content: "@all 各自发表意见"},
	}
	gotAfterAll := resolveExplicitOrFallbackFromMessages("再补充一点", store.Topic{}, agents, allMentionHistory, true)
	if len(gotAfterAll.TargetAgentIDs) != 1 || gotAfterAll.TargetAgentIDs[0] != "claude" {
		t.Fatalf("expected single target [claude] after @all without lead, got %+v", gotAfterAll)
	}

	// 7. No lead and no prior user @ -> falls back to latest completed PUBLIC agent replier (ignoring DM & streaming).
	replierHistory := []store.Message{
		{ID: "m1", SenderType: store.SenderUser, Content: "开场白无提及"},
		{ID: "m2", SenderType: store.SenderAgent, AgentID: "codex", Status: store.StatusComplete, Content: "公开回复"},
		{ID: "m3", Channel: store.ChannelDM, SenderType: store.SenderAgent, AgentID: "gemini", Status: store.StatusComplete, Content: "私聊内容"},
		{ID: "m4", SenderType: store.SenderAgent, AgentID: "claude", Status: store.StatusStreaming, Content: "未完成流"},
	}
	gotReplier := resolveExplicitOrFallbackFromMessages("那接着做吧", store.Topic{}, agents, replierHistory, true)
	if len(gotReplier.TargetAgentIDs) != 1 || gotReplier.TargetAgentIDs[0] != "codex" {
		t.Fatalf("expected latest completed public replier [codex], got %+v", gotReplier)
	}

	// 8. Empty history without lead falls back to preferred[0], then first available.
	gotPref := resolveExplicitOrFallbackFromMessages("你好", store.Topic{PreferredAgentIDs: []string{"offline", "gemini", "codex"}}, agents, nil, true)
	if len(gotPref.TargetAgentIDs) != 1 || gotPref.TargetAgentIDs[0] != "gemini" {
		t.Fatalf("expected first available preferred agent [gemini], got %+v", gotPref)
	}
	gotDefault := resolveExplicitOrFallbackFromMessages("你好", store.Topic{}, agents, nil, true)
	if len(gotDefault.TargetAgentIDs) != 1 || gotDefault.TargetAgentIDs[0] != "claude" {
		t.Fatalf("expected global first available [claude], got %+v", gotDefault)
	}

	// 9. Explicit #ideate with multiple preferred agents still fans out in parallel.
	gotIdeate := resolveExplicitOrFallbackFromMessages("#ideate 发散下方案", store.Topic{
		LeadAgentID:       "claude",
		PreferredAgentIDs: []string{"codex", "gemini"},
	}, agents, multiMentionHistory, true)
	if gotIdeate.Mode != ModeIdeate || len(gotIdeate.TargetAgentIDs) != 2 {
		t.Fatalf("expected #ideate with preferred agents to fan out, got %+v", gotIdeate)
	}
}

func TestPostUserMessageFallbackAfterMultiMention(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var calls []string
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		calls = append(calls, req.AgentID)
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})

	ctx := context.Background()

	// Case A: Topic without lead -> @codex @gemini followed by unmentioned message wakes ONLY codex.
	tpNoLead, err := st.CreateTopic(ctx, store.Topic{Title: "无统筹多猫"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tpNoLead.ID, Content: "@codex @gemini 先看一眼"}); err != nil {
		t.Fatalf("post multi-mention: %v", err)
	}
	eng.Wait()

	mu.Lock()
	calls = nil
	mu.Unlock()

	previewNoLead, err := eng.PreviewRouting(ctx, tpNoLead.ID, "补一句不带提及")
	if err != nil {
		t.Fatalf("preview routing: %v", err)
	}
	if len(previewNoLead.TargetAgentIDs) != 1 || previewNoLead.TargetAgentIDs[0] != "codex" {
		t.Fatalf("expected preview [codex], got %+v", previewNoLead)
	}
	resNoLead, err := eng.PostUserMessage(ctx, PostInput{TopicID: tpNoLead.ID, Content: "补一句不带提及"})
	if err != nil {
		t.Fatalf("post unmentioned: %v", err)
	}
	eng.Wait()
	if len(resNoLead.Routing.TargetAgentIDs) != 1 || resNoLead.Routing.TargetAgentIDs[0] != "codex" {
		t.Fatalf("expected routing [codex], got %+v", resNoLead.Routing)
	}
	mu.Lock()
	gotCallsA := append([]string(nil), calls...)
	calls = nil
	mu.Unlock()
	if len(gotCallsA) != 1 || gotCallsA[0] != "codex" {
		t.Fatalf("expected only codex invoked, got %v", gotCallsA)
	}

	// Case B: Topic with lead claude -> @codex @gemini followed by unmentioned message wakes ONLY claude.
	tpWithLead, err := st.CreateTopic(ctx, store.Topic{Title: "有统筹多猫", LeadAgentID: "claude"}, nil)
	if err != nil {
		t.Fatalf("create topic with lead: %v", err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tpWithLead.ID, Content: "@codex @gemini 讨论下方案"}); err != nil {
		t.Fatalf("post multi-mention with lead: %v", err)
	}
	eng.Wait()

	mu.Lock()
	calls = nil
	mu.Unlock()

	previewLead, err := eng.PreviewRouting(ctx, tpWithLead.ID, "请收口")
	if err != nil {
		t.Fatalf("preview routing with lead: %v", err)
	}
	if len(previewLead.TargetAgentIDs) != 1 || previewLead.TargetAgentIDs[0] != "claude" {
		t.Fatalf("expected preview [claude], got %+v", previewLead)
	}
	resLead, err := eng.PostUserMessage(ctx, PostInput{TopicID: tpWithLead.ID, Content: "请收口"})
	if err != nil {
		t.Fatalf("post unmentioned with lead: %v", err)
	}
	eng.Wait()
	if len(resLead.Routing.TargetAgentIDs) != 1 || resLead.Routing.TargetAgentIDs[0] != "claude" {
		t.Fatalf("expected routing [claude], got %+v", resLead.Routing)
	}
	mu.Lock()
	gotCallsB := append([]string(nil), calls...)
	mu.Unlock()
	if len(gotCallsB) != 1 || gotCallsB[0] != "claude" {
		t.Fatalf("expected only lead claude invoked, got %v", gotCallsB)
	}
}

func TestSanitizeTopicTitle(t *testing.T) {
	t.Parallel()
	cases := []struct {
		in   string
		want string
	}{
		{"", ""},
		{"   \n  ", ""},
		{"新话题", ""},
		{"未命名话题", ""},
		{"  「话题标题自动命名」\n第二行忽略 ", "话题标题自动命名"},
		{"**Fix   login\tbug**", "Fix login bug"},
		{strings.Repeat("字", 40), strings.Repeat("字", 36) + "…"},
	}
	for _, tc := range cases {
		if got := sanitizeTopicTitle(tc.in); got != tc.want {
			t.Fatalf("sanitizeTopicTitle(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestAutoTopicTitleLifecycleAndManualLock(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var prompts []string
	turn := 0
	var engRef *Engine
	var topicID string

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		turn++
		curTurn := turn
		prompts = append(prompts, req.Prompt)
		mu.Unlock()

		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-" + req.AgentID})
		switch curTurn {
		case 1:
			if _, applied, err := engRef.SetTopicTitle(context.Background(), topicID, req.AgentID, "排查登录接口报错"); err != nil || !applied {
				t.Errorf("turn 1 SetTopicTitle failed: applied=%v err=%v", applied, err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "我先帮你查一下。"})
		case 2:
			if _, applied, err := engRef.SetTopicTitle(context.Background(), topicID, req.AgentID, "重构 OAuth 鉴权流程"); err != nil || !applied {
				t.Errorf("turn 2 SetTopicTitle failed: applied=%v err=%v", applied, err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已切到 OAuth 改造。"})
		case 3:
			// Quiet DM turn must be rejected if it tries to rename the public topic.
			if _, _, err := engRef.SetTopicTitle(context.Background(), topicID, req.AgentID, "DM 不该改标题"); err == nil {
				t.Errorf("turn 3 DM SetTopicTitle should be rejected")
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "DM 回复。"})
		default:
			// Even if agent tries to rename after manual lock, engine must ignore it.
			if _, applied, err := engRef.SetTopicTitle(context.Background(), topicID, req.AgentID, "不该覆盖手动标题"); err != nil || applied {
				t.Errorf("turn 4 SetTopicTitle should be ignored after manual lock: applied=%v err=%v", applied, err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已处理。"})
		}
		emit(runtime.Event{Kind: runtime.EventDone})
	})
	engRef = eng

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: ""}, nil)
	if err != nil {
		t.Fatal(err)
	}
	topicID = tp.ID
	if tp.Title != "新话题" || tp.TitleSource != store.TitleSourceAuto {
		t.Fatalf("expected auto default topic title, got %+v", tp)
	}

	// Turn 1: placeholder prompt hint + agent names topic.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 帮我看看这个报错"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	after1, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if after1.Title != "排查登录接口报错" || after1.TitleSource != store.TitleSourceAgent {
		t.Fatalf("expected agent-set title after turn 1, got title=%q source=%q", after1.Title, after1.TitleSource)
	}

	// Turn 2: light refresh hint + agent refreshes title on topic shift.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 我们干脆把 OAuth 鉴权整套重构吧"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	after2, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if after2.Title != "重构 OAuth 鉴权流程" || after2.TitleSource != store.TitleSourceAgent {
		t.Fatalf("expected refreshed title after turn 2, got title=%q source=%q", after2.Title, after2.TitleSource)
	}

	// Quiet DM turn must never emit title hint or change topic title.
	if _, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID:     tp.ID,
		FromAgentID: "claude",
		ToAgentID:   "codex",
		Content:     "私聊对一下细节",
	}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	afterDM, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterDM.Title != "重构 OAuth 鉴权流程" {
		t.Fatalf("DM turn must not alter topic title, got %q", afterDM.Title)
	}

	// Manual rename locks title against future agent overwrites and suppresses title prompt hints.
	afterDM.Title = "人类定名"
	afterDM.TitleSource = store.TitleSourceManual
	if _, err := st.UpdateTopic(ctx, afterDM); err != nil {
		t.Fatal(err)
	}

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 继续"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	after3, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if after3.Title != "人类定名" || after3.TitleSource != store.TitleSourceManual {
		t.Fatalf("manual title must stay locked, got title=%q source=%q", after3.Title, after3.TitleSource)
	}

	mu.Lock()
	gotPrompts := append([]string(nil), prompts...)
	mu.Unlock()
	if len(gotPrompts) != 4 {
		t.Fatalf("expected 4 prompts recorded, got %d", len(gotPrompts))
	}
	if !strings.Contains(gotPrompts[0], "（自动占位）") {
		t.Fatalf("expected turn 1 prompt to contain auto placeholder hint, got:\n%s", gotPrompts[0])
	}
	if !strings.Contains(gotPrompts[1], "当前标题为「排查登录接口报错」") || strings.Contains(gotPrompts[1], "（自动占位）") {
		t.Fatalf("expected turn 2 prompt to contain light refresh hint, got:\n%s", gotPrompts[1])
	}
	if strings.Contains(gotPrompts[2], "[话题标题]") {
		t.Fatalf("expected DM prompt to omit topic title hint, got:\n%s", gotPrompts[2])
	}
	if strings.Contains(gotPrompts[3], "[话题标题]") {
		t.Fatalf("expected manually locked topic prompt to omit topic title hint, got:\n%s", gotPrompts[3])
	}
}

func TestHumanMidTurnSteerSealsSegmentAndContinuesAfterInterjection(t *testing.T) {
	t.Parallel()
	firstTextEmitted := make(chan struct{})
	dmSent := make(chan struct{})
	var engRef *Engine
	var topicID string

	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-" + req.AgentID})
		if req.AgentID == "claude" {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "🚀 已推送分支。"})
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t1", ToolName: "Bash", ToolInput: `{"command":"git push"}`})
			exit0 := 0
			emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "t1", ToolName: "Bash", ToolOutput: "ok", ToolStatus: "ok", ToolExitCode: &exit0})
			close(firstTextEmitted)

			var gotHuman, gotDM bool
			deadline := time.After(3 * time.Second)
			for !gotHuman || !gotDM {
				select {
				case s := <-steerCh:
					if strings.Contains(s, "顺便更新 README") {
						gotHuman = true
					}
					if strings.Contains(s, "私聊对齐") {
						gotDM = true
					}
				case <-deadline:
					emit(runtime.Event{Kind: runtime.EventError, Err: "timed out waiting for steers"})
					return
				}
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已顺便更新 README。"})
			return
		}
		if req.AgentID == "codex" {
			<-firstTextEmitted
			res, err := engRef.SendPeerDM(ctx, PeerDMInput{
				TopicID:     topicID,
				FromAgentID: "codex",
				ToAgentID:   "claude",
				Content:     "私聊对齐：不用改 CHANGELOG",
			})
			if err != nil || res.Delivered != "steered" {
				emit(runtime.Event{Kind: runtime.EventError, Err: "dm steer failed"})
				return
			}
			close(dmSent)
		}
	})
	engRef = eng

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "插话时间线测试"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	topicID = tp.ID

	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude @codex 开始干活"}); err != nil {
		t.Fatalf("post: %v", err)
	}
	<-firstTextEmitted
	waitForAgentSSE(t, evCh, "tool_event", "claude")
	waitForAgentSSE(t, evCh, "tool_event", "claude")
	<-dmSent

	steerRes, err := eng.PostUserMessage(ctx, PostInput{
		TopicID:    tp.ID,
		SenderName: "政东",
		Content:    "@claude 顺便更新 README",
	})
	if err != nil {
		t.Fatalf("human steer: %v", err)
	}
	eng.Wait()

	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	var claudeMsgs []store.Message
	for _, m := range msgs {
		if m.Channel != store.ChannelDM && m.SenderType == store.SenderAgent && m.AgentID == "claude" {
			claudeMsgs = append(claudeMsgs, m)
		}
	}
	if len(claudeMsgs) != 2 {
		t.Fatalf("expected 2 claude public segments (sealed before steer + continuation after steer), got %d: %+v", len(claudeMsgs), claudeMsgs)
	}
	seg1, seg2 := claudeMsgs[0], claudeMsgs[1]
	if seg1.Content != "🚀 已推送分支。" || seg1.Status != store.StatusComplete {
		t.Fatalf("unexpected seg1: %+v", seg1)
	}
	if seg2.Content != "已顺便更新 README。" || seg2.Status != store.StatusComplete {
		t.Fatalf("unexpected seg2: %+v", seg2)
	}
	if !(seg1.Seq < steerRes.Message.Seq && steerRes.Message.Seq < seg2.Seq) {
		t.Fatalf("expected seg1.Seq(%d) < steer.Seq(%d) < seg2.Seq(%d)", seg1.Seq, steerRes.Message.Seq, seg2.Seq)
	}
	if seg2.TriggerMessageID != steerRes.Message.ID {
		t.Fatalf("expected seg2.TriggerMessageID=%s, got %s", steerRes.Message.ID, seg2.TriggerMessageID)
	}
	for _, m := range claudeMsgs {
		for _, ev := range m.ToolEvents {
			if ev.Type == "steer" {
				t.Fatalf("segmented timeline must not emit redundant steer ToolEvents: %+v", ev)
			}
			if strings.Contains(ev.Output, "私聊对齐") {
				t.Fatalf("quiet peer DM must never leak into public ToolEvents: %+v", ev)
			}
		}
	}
}

func TestConcurrentPublicInterjectionSplitsRunningAgentInPlace(t *testing.T) {
	t.Parallel()
	claudeSeg1Ready := make(chan struct{})
	releaseClaudeSeg2 := make(chan struct{})
	var mu sync.Mutex
	var claudeTurn2Prompt string
	claudeCalls := 0
	codexCalls := 0

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		switch req.AgentID {
		case "claude":
			mu.Lock()
			claudeCalls++
			call := claudeCalls
			mu.Unlock()
			if call == 1 {
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "前半段进展"})
				emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t-pending", ToolName: "Bash", ToolInput: `{"command":"sleep 1"}`})
				close(claudeSeg1Ready)
				<-releaseClaudeSeg2
				exit0 := 0
				// In-flight tool_result must still stay paired inside seg1 before seg2 splits on new output.
				emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "t-pending", ToolName: "Bash", ToolOutput: "ok", ToolStatus: "ok", ToolExitCode: &exit0})
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "后半段结论"})
			} else {
				mu.Lock()
				claudeTurn2Prompt = req.Prompt
				mu.Unlock()
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "第二轮已看到插话"})
			}
		case "codex":
			mu.Lock()
			codexCalls++
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Codex 插话回复"})
		}
	})

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "并发旁路分段测试"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()

	u1, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 开始长任务"})
	if err != nil {
		t.Fatalf("post u1: %v", err)
	}
	<-claudeSeg1Ready
	// Wait until the engine has consumed Claude's pre-output delta and tool_use before posting u2.
	waitForAgentSSE(t, evCh, "tool_event", "claude")

	u2, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@codex 旁路问一句"})
	if err != nil {
		t.Fatalf("post u2: %v", err)
	}
	// Wait until Codex finishes before letting Claude emit seg2.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		msgs, _ := st.ListMessages(ctx, tp.ID, 0)
		done := false
		for _, m := range msgs {
			if m.AgentID == "codex" && m.Status == store.StatusComplete {
				done = true
				break
			}
		}
		if done {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	close(releaseClaudeSeg2)
	eng.Wait()

	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	// Expected chronological order: u1 -> claude(seg1) -> u2 -> codex -> claude(seg2).
	if len(msgs) != 5 {
		t.Fatalf("expected 5 messages, got %d: %+v", len(msgs), msgs)
	}
	if msgs[0].ID != u1.Message.ID ||
		msgs[1].AgentID != "claude" ||
		msgs[2].ID != u2.Message.ID ||
		msgs[3].AgentID != "codex" ||
		msgs[4].AgentID != "claude" {
		t.Fatalf("unexpected order: [%s, %s, %s, %s, %s]",
			msgs[0].SenderType, msgs[1].AgentID, msgs[2].SenderType, msgs[3].AgentID, msgs[4].AgentID)
	}
	seg1, seg2 := msgs[1], msgs[4]
	if seg1.Content != "前半段进展" || len(seg1.ToolEvents) != 2 {
		t.Fatalf("expected seg1 to retain pre-output and paired tool_result, got content=%q tools=%+v", seg1.Content, seg1.ToolEvents)
	}
	if seg2.Content != "后半段结论" || seg2.TriggerMessageID != seg1.ID {
		t.Fatalf("expected seg2 continuation referencing seg1(%s), got content=%q trig=%s", seg1.ID, seg2.Content, seg2.TriggerMessageID)
	}

	// Next turn for Claude must still see u2 and codex's reply (watermark must not skip past seg2.Seq).
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 下一步"}); err != nil {
		t.Fatalf("post u3: %v", err)
	}
	eng.Wait()

	mu.Lock()
	gotPrompt := claudeTurn2Prompt
	mu.Unlock()
	if !strings.Contains(gotPrompt, "旁路问一句") || !strings.Contains(gotPrompt, "Codex 插话回复") {
		t.Fatalf("expected turn 2 prompt to include concurrent u2 and codex reply, got:\n%s", gotPrompt)
	}
}

func TestConcurrentPublicInterjectionPreservesCompletedPreOutput(t *testing.T) {
	t.Parallel()
	claudePreDone := make(chan struct{})
	releaseClaudeExit := make(chan struct{})

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		if req.AgentID == "claude" {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "14:25 的输出"})
			close(claudePreDone)
			<-releaseClaudeExit
			return
		}
		if req.AgentID == "codex" {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "14:51 的回复"})
		}
	})

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "前段输出不瞬移"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()

	u1, _ := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 先跑"})
	<-claudePreDone
	// Wait until the engine has consumed Claude's pre-output delta and marked seg.hasProgress before posting u2.
	waitForAgentSSE(t, evCh, "delta", "claude")

	u2, _ := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@codex 你来说"})
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		msgs, _ := st.ListMessages(ctx, tp.ID, 0)
		done := false
		for _, m := range msgs {
			if m.AgentID == "codex" && m.Status == store.StatusComplete {
				done = true
				break
			}
		}
		if done {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Claude exits without emitting anything after u2 -> must stay BEFORE u2!
	close(releaseClaudeExit)
	eng.Wait()

	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(msgs) != 4 {
		t.Fatalf("expected 4 messages, got %d: %+v", len(msgs), msgs)
	}
	if msgs[0].ID != u1.Message.ID || msgs[1].AgentID != "claude" || msgs[2].ID != u2.Message.ID || msgs[3].AgentID != "codex" {
		t.Fatalf("expected claude to stay anchored before u2, got [%s, %s, %s, %s]",
			msgs[0].SenderType, msgs[1].AgentID, msgs[2].SenderType, msgs[3].AgentID)
	}
}

func waitForAgentSSE(t *testing.T, evCh <-chan SSEEvent, wantType, wantAgentID string) {
	t.Helper()
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	for {
		select {
		case ev := <-evCh:
			if ev.Type != wantType {
				continue
			}
			if m, ok := ev.Data.(map[string]any); ok && m["agentId"] == wantAgentID {
				return
			}
		case <-timer.C:
			t.Fatalf("timed out waiting for SSE %q from agent %q", wantType, wantAgentID)
		}
	}
}

func TestClowderActionTextBlocksArePlainProse(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var calls []string

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		calls = append(calls, req.AgentID)
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-" + req.AgentID})
		emit(runtime.Event{
			Kind: runtime.EventTextDelta,
			Text: "协议说明：正文里的 ```clowder-action` 或代码块不再触发动作。\n\n```clowder-action\n{\"action\":\"handoff\",\"targets\":[\"codex\"],\"title\":\"不应生效\"}\n```\n\n后续正文完整保留。",
		})
	})

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "纯正文验证"}, nil)
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 说明一下"}); err != nil {
		t.Fatalf("post: %v", err)
	}
	eng.Wait()

	mu.Lock()
	gotCalls := append([]string(nil), calls...)
	mu.Unlock()
	if len(gotCalls) != 1 || gotCalls[0] != "claude" {
		t.Fatalf("expected inline/fenced clowder-action text NOT to trigger handoff, got calls=%v", gotCalls)
	}
	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	if len(msgs) != 2 || !strings.Contains(msgs[1].Content, "```clowder-action") || !strings.Contains(msgs[1].Content, "后续正文完整保留。") {
		t.Fatalf("expected message prose preserved verbatim, got %+v", msgs)
	}
	tpAfter, _ := st.GetTopic(ctx, tp.ID)
	if tpAfter.Title != "纯正文验证" {
		t.Fatalf("expected title untouched by text block, got %q", tpAfter.Title)
	}
}

func TestQueueHandoffMidTurnAndLoop(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var calls []string
	var engRef *Engine
	var topicID string

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		calls = append(calls, req.AgentID)
		step := len(calls)
		mu.Unlock()

		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-" + req.AgentID})
		switch {
		case req.AgentID == "claude" && step == 1:
			// Simulate `$CLOWDER_BIN handoff codex "审校改动" --title "双猫接力验证"`.
			if _, err := engRef.QueueHandoff(context.Background(), QueueHandoffInput{
				TopicID:     topicID,
				FromAgentID: "claude",
				Targets:     []string{"codex"},
				Goal:        "审校改动",
				Title:       "双猫接力验证",
			}); err != nil {
				t.Errorf("QueueHandoff failed: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "第一轮实验方案已写完。"})
		case req.AgentID == "codex" && step == 2:
			if _, err := engRef.QueueHandoff(context.Background(), QueueHandoffInput{
				TopicID:     topicID,
				FromAgentID: "codex",
				Targets:     []string{"claude"},
				Goal:        "按审校意见跑第二轮",
			}); err != nil {
				t.Errorf("QueueHandoff back failed: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已抓出两条问题，退回继续改。"})
		default:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "全部核验通过，收口。"})
		}
	})
	engRef = eng

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "新话题"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	topicID = tp.ID

	// Outside an active turn, QueueHandoff must fail cleanly.
	if _, err := eng.QueueHandoff(ctx, QueueHandoffInput{
		TopicID:     tp.ID,
		FromAgentID: "claude",
		Targets:     []string{"codex"},
		Goal:        "invalid",
	}); err == nil {
		t.Fatal("expected QueueHandoff outside active turn to fail")
	}

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 开始协作"}); err != nil {
		t.Fatalf("post: %v", err)
	}
	eng.Wait()

	mu.Lock()
	gotCalls := append([]string(nil), calls...)
	mu.Unlock()
	if len(gotCalls) != 3 || gotCalls[0] != "claude" || gotCalls[1] != "codex" || gotCalls[2] != "claude" {
		t.Fatalf("expected claude -> codex -> claude loop, got %v", gotCalls)
	}

	tpAfter, _ := st.GetTopic(ctx, tp.ID)
	if tpAfter.Title != "双猫接力验证" {
		t.Fatalf("expected title preserved from handoff CLI flag, got %q", tpAfter.Title)
	}
	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	if len(msgs) != 4 {
		t.Fatalf("expected 4 messages (user + 3 agent turns), got %d", len(msgs))
	}
	if msgs[1].Action == nil || msgs[1].Action.Action != "handoff" || msgs[1].Action.Targets[0] != "codex" {
		t.Fatalf("expected claude turn to persist handoff action, got %+v", msgs[1].Action)
	}
	if msgs[2].Action == nil || msgs[2].Action.Action != "handoff" || msgs[2].Action.Targets[0] != "claude" {
		t.Fatalf("expected codex turn to persist handoff action, got %+v", msgs[2].Action)
	}
}

func TestSteerPreservesSealedSegmentHandoffOnEmptyTail(t *testing.T) {
	t.Parallel()
	claudePreDone := make(chan struct{})
	releaseClaudeExit := make(chan struct{})
	var mu sync.Mutex
	var calls []string
	var engRef *Engine
	var topicID string

	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		mu.Lock()
		calls = append(calls, req.AgentID)
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-" + req.AgentID})
		if req.AgentID == "claude" {
			if _, err := engRef.QueueHandoff(context.Background(), QueueHandoffInput{
				TopicID:     topicID,
				FromAgentID: "claude",
				Targets:     []string{"codex"},
				Goal:        "复核",
			}); err != nil {
				t.Errorf("QueueHandoff failed: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已完成。"})
			close(claudePreDone)
			<-steerCh
			<-releaseClaudeExit
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已接手复核。"})
	})
	engRef = eng

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "分段保留交接"}, nil)
	topicID = tp.ID
	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 开始"}); err != nil {
		t.Fatalf("post u1: %v", err)
	}
	<-claudePreDone
	waitForAgentSSE(t, evCh, "delta", "claude")

	// Mid-turn steer right after claude emitted handoff, followed by empty exit.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "顺便注意边界"}); err != nil {
		t.Fatalf("post steer: %v", err)
	}
	close(releaseClaudeExit)
	eng.Wait()

	mu.Lock()
	gotCalls := append([]string(nil), calls...)
	mu.Unlock()
	if len(gotCalls) != 2 || gotCalls[0] != "claude" || gotCalls[1] != "codex" {
		t.Fatalf("expected codex woken by preserved segment handoff, got %v", gotCalls)
	}
}

func TestAntigravityQueuesUserAndDMWithoutPrematureSeen(t *testing.T) {
	t.Parallel()
	testAntigravityBusyDM(t, "1.4.0")
}
func TestAntigravitySteersBusyDM(t *testing.T) {
	t.Parallel()
	testAntigravityBusyDM(t, "1.6.1")
}
func testAntigravityBusyDM(t *testing.T, version string) {
	if goruntime.GOOS == "windows" {
		t.Skip("requires POSIX sh fake agy binary")
	}
	dir := t.TempDir()
	fakeAgy := filepath.Join(dir, "agy")
	startedFile := filepath.Join(dir, "turn1.started")
	gateFile := filepath.Join(dir, "turn1.release")

	script := fmt.Sprintf(`#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%%s,"result":{"protocolVersion":1,"agentInfo":{"name":"Antigravity ACP Server","version":"%s"},"agentCapabilities":{"loadSession":true,"_meta":{"antigravity":{"systemPrompt":{"append":true}}}}}}\n' "$id"
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":%%s,"result":{"sessionId":"conv-agy-1"}}\n' "$id"
      ;;
    *'"method":"session/load"'*)
      printf '{"jsonrpc":"2.0","id":%%s,"result":{"sessionId":"conv-agy-1"}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      if [ ! -f %q ]; then
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"conv-agy-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"first-turn"}}}}\n'
        touch %q
        while [ ! -f %q ]; do
          sleep 0.02
        done
        printf '{"jsonrpc":"2.0","id":%%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      else
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"conv-agy-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"resumed-turn"}}}}\n'
        printf '{"jsonrpc":"2.0","id":%%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      fi
      ;;
  esac
done
`, version, startedFile, startedFile, gateFile)
	if err := os.WriteFile(fakeAgy, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	st, err := store.Open(filepath.Join(dir, "agy-queue.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "antigravity", Name: "斑斑", DisplayName: "斑斑", Adapter: "antigravity", Aliases: []string{"antigravity"}, Available: true},
		{ID: "codex", Name: "砚砚", DisplayName: "砚砚", Adapter: "mock", Aliases: []string{"codex"}, Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatalf("create agent: %v", err)
		}
	}

	reg := runtime.NewDefaultRegistry()
	reg.Register("antigravity", &runtime.AntigravityRunner{Binary: fakeAgy})
	eng := New(st, reg)
	t.Cleanup(func() { _ = os.WriteFile(gateFile, nil, 0600); eng.Wait() })
	eng.SetCLIEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder", "/tmp/test-clowder.db")

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "斑斑私聊排队与人类插话打断"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@斑斑 先跑第一轮"}); err != nil {
		t.Fatalf("post initial: %v", err)
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if _, statErr := os.Stat(startedFile); statErr == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, statErr := os.Stat(startedFile); statErr != nil {
		t.Fatalf("timed out waiting for fake agy turn 1 to start")
	}

	// Both versions receive the DM while the initial prompt is blocked.
	dmRes, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID:     tp.ID,
		FromAgentID: "codex",
		ToAgentID:   "antigravity",
		Content:     "本地实测更快，先看状态",
	})
	if err != nil {
		t.Fatalf("send peer dm: %v", err)
	}
	if version == "1.6.1" {
		if dmRes.Delivered != "steered" {
			t.Fatalf("DM delivery: %s", dmRes.Delivered)
		}
		if err := os.WriteFile(gateFile, nil, 0600); err != nil {
			t.Fatal(err)
		}
		eng.Wait()
		msgs, err := st.ListMessages(ctx, tp.ID, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range msgs {
			if m.AgentID == "antigravity" && strings.Contains(m.Content, "first-turn") && m.Status == store.StatusComplete {
				return
			}
		}
		t.Fatalf("first turn did not complete: %+v", msgs)
	}
	if dmRes.Delivered != "queued" {
		t.Fatalf("expected antigravity DM to queue instead of steering, got %q", dmRes.Delivered)
	}

	seenBeforeExit, err := st.ListSeenMessageIDs(ctx, tp.ID, "antigravity")
	if err != nil {
		t.Fatalf("list seen: %v", err)
	}
	if seenBeforeExit[dmRes.Message.ID] {
		t.Fatalf("expected queued DM NOT marked seen before turn 1 ends, got %+v", seenBeforeExit)
	}

	// 2. Human follow-up while antigravity is blocked in turn 1 must immediately interrupt turn 1
	//    (via session/cancel + process cancel) and jump ahead to run the replacement turn without waiting for gateFile.
	u2, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@斑斑 别等了，直接改用新方案"})
	if err != nil {
		t.Fatalf("post u2: %v", err)
	}
	if len(u2.Routing.InterruptedAgentIDs) != 1 || u2.Routing.InterruptedAgentIDs[0] != "antigravity" {
		t.Fatalf("expected antigravity in InterruptedAgentIDs, got %+v", u2.Routing)
	}
	if !strings.Contains(u2.Message.RoutingNote, "已打断 斑斑") {
		t.Fatalf("expected interrupt RoutingNote on user message, got %q", u2.Message.RoutingNote)
	}

	// Wait WITHOUT releasing gateFile: turn 1 must have been killed and replaced immediately.
	waitDone := make(chan struct{})
	go func() {
		eng.Wait()
		close(waitDone)
	}()
	select {
	case <-waitDone:
	case <-time.After(6 * time.Second):
		t.Fatalf("timed out waiting for interrupted turn1 and replacement turns to finish (gateFile was never released)")
	}

	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("list messages: %v", err)
	}
	var agyPublic []store.Message
	var agyDM []store.Message
	for _, m := range msgs {
		if m.AgentID != "antigravity" {
			continue
		}
		if m.Channel == store.ChannelDM {
			agyDM = append(agyDM, m)
		} else {
			agyPublic = append(agyPublic, m)
		}
	}
	if len(agyPublic) != 2 {
		t.Fatalf("expected 2 public replies (interrupted turn1 + replacement turn2), got %d: %+v", len(agyPublic), agyPublic)
	}
	if agyPublic[0].Status != store.StatusInterrupted || agyPublic[0].Content != "first-turn" {
		t.Fatalf("expected first public reply interrupted with partial content, got status=%q content=%q", agyPublic[0].Status, agyPublic[0].Content)
	}
	if agyPublic[1].Status != store.StatusComplete || agyPublic[1].Content != "resumed-turn" {
		t.Fatalf("expected replacement turn complete with resumed-turn, got status=%q content=%q", agyPublic[1].Status, agyPublic[1].Content)
	}
	if len(agyDM) != 1 || agyDM[0].Content != "resumed-turn" {
		t.Fatalf("expected queued DM to still run after prioritized human replacement, got %+v", agyDM)
	}
	seenAfter, err := st.ListSeenMessageIDs(ctx, tp.ID, "antigravity")
	if err != nil {
		t.Fatalf("list seen after: %v", err)
	}
	if !seenAfter[dmRes.Message.ID] || !seenAfter[u2.Message.ID] {
		t.Fatalf("expected DM and replacement user message marked seen after processing, got %+v", seenAfter)
	}
}

func TestConcurrentStreamingAgentsDoNotFragmentEachOther(t *testing.T) {
	t.Parallel()
	// Synchronize strictly between two simultaneously streaming agents so their
	// deltas interleave back-and-forth (A1 -> B1 -> A2 -> B2 -> B completes -> A finishes)
	// and verify neither agent's message splits into fragmented segments.
	claudeTurn1 := make(chan struct{})
	codexTurn1 := make(chan struct{})
	claudeTurn2 := make(chan struct{})
	var stRef *store.Store
	var topicID string

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		switch req.AgentID {
		case "claude":
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "第一段："})
			close(claudeTurn1)
			<-codexTurn1
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "第二段："})
			close(claudeTurn2)
			// Wait until codex has completely finalized in SQLite before claude finishes.
			deadline := time.Now().Add(3 * time.Second)
			for time.Now().Before(deadline) {
				msgs, _ := stRef.ListMessages(context.Background(), topicID, 0)
				codexCompleted := false
				for _, m := range msgs {
					if m.AgentID == "codex" && m.Status == store.StatusComplete {
						codexCompleted = true
						break
					}
				}
				if codexCompleted {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			// Even after codex has completed, claude continuing its reply must stay in one bubble.
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "收尾结论。"})
		case "codex":
			<-claudeTurn1
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "A1|"})
			close(codexTurn1)
			<-claudeTurn2
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "A2|"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "A3"})
		}
	})
	stRef = st

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "双猫并发不碎片化"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	topicID = tp.ID

	u1, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude @codex 各自同步结论"})
	if err != nil {
		t.Fatalf("post u1: %v", err)
	}
	eng.Wait()

	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(msgs) != 3 {
		t.Fatalf("expected exactly 3 public messages (user + claude + codex), got %d: %+v", len(msgs), msgs)
	}
	if msgs[0].ID != u1.Message.ID {
		t.Fatalf("expected first message to be u1, got %+v", msgs[0])
	}
	byAgent := map[string]store.Message{}
	for _, m := range msgs[1:] {
		byAgent[m.AgentID] = m
	}
	if byAgent["claude"].Content != "第一段：第二段：收尾结论。" {
		t.Fatalf("expected unfragmented claude reply, got %q", byAgent["claude"].Content)
	}
	if byAgent["codex"].Content != "A1|A2|A3" {
		t.Fatalf("expected unfragmented codex reply, got %q", byAgent["codex"].Content)
	}
}

func TestTopicAgentEffortOverrideAndCodexStickyReset(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "effort-engine.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:              "codex",
		Name:            "codex",
		DisplayName:     "Codex",
		Adapter:         "codex",
		Model:           "gpt-6.3-astra",
		ReasoningEffort: "",
		Available:       true,
	}); err != nil {
		t.Fatalf("create codex agent: %v", err)
	}
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:              "claude",
		Name:            "claude",
		DisplayName:     "Claude",
		Adapter:         "mock",
		ReasoningEffort: "high",
		Available:       true,
	}); err != nil {
		t.Fatalf("create claude agent: %v", err)
	}

	var mu sync.Mutex
	var gotEfforts []string
	mock := runtime.NewMockRunner()
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		gotEfforts = append(gotEfforts, req.AgentID+":"+req.ReasoningEffort)
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "thr-" + req.AgentID})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	reg.Register("codex", mock)

	eng := New(st, reg)
	eng.SetDefaultEffortLookup(func(_ context.Context, adapter, model string) string {
		if adapter == "codex" && model == "gpt-6.3-astra" {
			return "medium"
		}
		return ""
	})

	tpA, err := st.CreateTopic(ctx, store.Topic{
		Title:        "长实验",
		AgentEfforts: map[string]string{"codex": "persistent"},
	}, nil)
	if err != nil {
		t.Fatalf("create topic A: %v", err)
	}
	tpB, err := st.CreateTopic(ctx, store.Topic{Title: "普通话题"}, nil)
	if err != nil {
		t.Fatalf("create topic B: %v", err)
	}

	// Turn 1 in topic A uses topic override "persistent".
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tpA.ID, Content: "@codex 跑实验"}); err != nil {
		t.Fatalf("post A1: %v", err)
	}
	eng.Wait()

	// Topic B without override keeps agent's global default ("" for codex, "high" for claude).
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tpB.ID, Content: "@codex @claude 普通讨论"}); err != nil {
		t.Fatalf("post B1: %v", err)
	}
	eng.Wait()

	// Clear topic A override while codex global ReasoningEffort is "".
	// Turn 2 on the resumed codex thread must explicitly pass "medium" once to clear sticky thread effort.
	tpA.AgentEfforts = map[string]string{}
	if _, err := st.UpdateTopic(ctx, tpA); err != nil {
		t.Fatalf("clear topic A effort: %v", err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tpA.ID, Content: "@codex 恢复默认再跑一次"}); err != nil {
		t.Fatalf("post A2: %v", err)
	}
	eng.Wait()

	// Turn 3 in topic A now has clean LastEffort="", so it omits effort ("") cleanly again.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tpA.ID, Content: "@codex 再聊一句"}); err != nil {
		t.Fatalf("post A3: %v", err)
	}
	eng.Wait()

	mu.Lock()
	defer mu.Unlock()
	if len(gotEfforts) != 5 {
		t.Fatalf("gotEfforts=%v, want 5 entries", gotEfforts)
	}
	if gotEfforts[0] != "codex:persistent" {
		t.Fatalf("turn 1 got %q, want codex:persistent (all=%v)", gotEfforts[0], gotEfforts)
	}
	// @codex @claude in Topic B run concurrently, so check indices 1..2 as a set.
	bSet := map[string]bool{gotEfforts[1]: true, gotEfforts[2]: true}
	if !bSet["codex:"] || !bSet["claude:high"] {
		t.Fatalf("topic B concurrent efforts = %v, want codex: and claude:high", gotEfforts[1:3])
	}
	if gotEfforts[3] != "codex:medium" {
		t.Fatalf("turn A2 sticky reset got %q, want codex:medium (all=%v)", gotEfforts[3], gotEfforts)
	}
	if gotEfforts[4] != "codex:" {
		t.Fatalf("turn A3 got %q, want codex:", gotEfforts[4])
	}
}

func TestHumanInterjectionInterruptsDuringStartupAndPreservesEndless(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "startup-interrupt.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:          "antigravity",
		Name:        "斑斑",
		DisplayName: "斑斑",
		Adapter:     "antigravity",
		Aliases:     []string{"antigravity"},
		Available:   true,
	}); err != nil {
		t.Fatalf("create agent: %v", err)
	}

	var mu sync.Mutex
	var prompts []string
	turn1Entered := make(chan struct{})
	turn1Block := make(chan struct{})
	turn2Done := make(chan struct{})
	var turn2Once sync.Once

	mockAgy := &runtime.MockRunner{
		BeforeRun: func(req runtime.RunRequest) error {
			mu.Lock()
			idx := len(prompts)
			prompts = append(prompts, req.Prompt)
			mu.Unlock()
			if idx == 0 {
				// Simulate slow ACP handshake before handle is attached to slot.
				close(turn1Entered)
				<-turn1Block
			}
			return nil
		},
		Handler: func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			mu.Lock()
			count := len(prompts)
			mu.Unlock()
			if count == 1 {
				emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-replace-1"})
				<-runCtx.Done()
				return
			}
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-replace-2"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "replaced-ok"})
			turn2Once.Do(func() { close(turn2Done) })
		},
	}

	reg := runtime.NewDefaultRegistry()
	reg.Register("antigravity", mockAgy)
	eng := New(st, reg)
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 200*time.Millisecond, 5*time.Millisecond, 3)

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "启动中隐式插话", EndlessMode: true, LeadAgentID: "antigravity"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@斑斑 先开始"}); err != nil {
		t.Fatalf("post u1: %v", err)
	}
	<-turn1Entered

	// Implicit follow-up (no @mention) while antigravity is still starting up (handle == nil).
	// Unblock BeforeRun after 50ms (within the 3s handleReady wait) so handle attaches and is interrupted immediately.
	go func() {
		time.Sleep(50 * time.Millisecond)
		close(turn1Block)
	}()
	u2, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "等下，直接按 B 方案来"})
	if err != nil {
		t.Fatalf("post u2: %v", err)
	}
	if u2.Routing.Layer != "layer1_steer" || len(u2.Routing.InterruptedAgentIDs) != 1 || u2.Routing.InterruptedAgentIDs[0] != "antigravity" {
		t.Fatalf("expected layer1_steer interrupt for antigravity, got %+v", u2.Routing)
	}

	select {
	case <-turn2Done:
	case <-time.After(6 * time.Second):
		t.Fatalf("timed out waiting for startup interrupt & replacement")
	}

	freshTP, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("get topic: %v", err)
	}
	if !freshTP.EndlessMode {
		t.Fatalf("expected EndlessMode preserved across interrupt-and-replace")
	}
	eng.Cancel(tp.ID, "")
	eng.Wait()

	mu.Lock()
	defer mu.Unlock()
	if len(prompts) < 2 {
		t.Fatalf("expected at least 2 runs (interrupted turn1 + replacement), got %d", len(prompts))
	}
	if !strings.Contains(prompts[1], "先开始") || !strings.Contains(prompts[1], "直接按 B 方案来") {
		t.Fatalf("expected replacement prompt to retain unseen u1 and carry u2, got %q", prompts[1])
	}
}

func TestFastNoticeOncePerSession(t *testing.T) {
	t.Parallel()
	observed := "priority"
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.CodexServiceTier != "priority" {
			t.Error(req.CodexServiceTier)
		}
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "thread", ServiceTier: &observed})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	ctx := t.Context()
	a, err := st.GetAgent(ctx, "codex")
	if err != nil {
		t.Fatal(err)
	}
	a.CodexServiceTier = "priority"
	if _, err := st.UpdateAgent(ctx, a); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "fast"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@codex hello"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	initial, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range initial {
		if m.SenderType == store.SenderSystem {
			t.Fatal("unexpected notice for active Fast")
		}
	}
	observed = "default"
	for range 2 {
		if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@codex hello"}); err != nil {
			t.Fatal(err)
		}
		eng.Wait()
	}
	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	notices := 0
	for _, m := range msgs {
		if m.SenderType == store.SenderSystem {
			notices++
		}
	}
	if notices != 1 {
		t.Fatalf("system notices: %d", notices)
	}
}

func TestWorkRefsOnlyMessageIncludedInPromptAndEndlessTrigger(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var seenPromptMu sync.Mutex
	var seenPrompts []string
	var stRef *store.Store
	var topicID string
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		seenPromptMu.Lock()
		seenPrompts = append(seenPrompts, req.Prompt)
		seenPromptMu.Unlock()
		if stRef != nil && topicID != "" {
			if cur, err := stRef.GetTopic(ctx, topicID); err == nil && cur.EndlessMode {
				cur.EndlessMode = false
				_, _ = stRef.UpdateTopic(ctx, cur)
			}
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	stRef = st
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "WorkRefs Prompt & Endless", LeadAgentID: "claude"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	topicID = tp.ID
	workMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID:    tp.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderSystem,
		SenderName: "砚砚",
		AgentID:    "codex",
		WorkRefs: []store.WorkCardRef{
			{WorkID: "wk-1", Slug: "proto-a", Title: "原型 A", Kind: store.WorkKindHTML, Version: 1, FileName: "a.html"},
			{WorkID: "wk-2", Slug: "proto-b", Title: "原型 B", Kind: store.WorkKindHTML, Version: 2, FileName: "b.html"},
		},
		Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. endless.go latestPublicTrigger must recognize a content-empty message with WorkRefs.
	gotTrig, ok := eng.latestPublicTrigger(ctx, tp.ID)
	if !ok || gotTrig.ID != workMsg.ID {
		t.Fatalf("expected latestPublicTrigger to return work-only message %s, got ok=%v msg=%+v", workMsg.ID, ok, gotTrig)
	}

	// 2. prompt_turn.go must retain the work-only message in history and emit lines for all WorkRefs.
	self := store.Agent{ID: "claude", Name: "claude", DisplayName: "宪宪"}
	agentNames := map[string]string{"claude": "宪宪", "codex": "砚砚"}
	trig := store.Message{ID: "m-next", Seq: 2, SenderType: store.SenderUser, Content: "点评下", CreatedAt: time.Now().UTC()}
	res := testBuildTurnPrompt(self, agentNames, []store.Message{workMsg}, nil, false, trig, false, "", maxHistoryRunes, maxPerMsgRunes, i18n.LocaleZhCN, nil)
	if !strings.Contains(res.Prompt, "[发布作品：原型 A（slug=proto-a, v1）]") ||
		!strings.Contains(res.Prompt, "[发布作品：原型 B（slug=proto-b, v2）]") {
		t.Fatalf("expected history prompt to include all WorkRefs lines, got:\n%s", res.Prompt)
	}

	// 3. When the work-only message itself IS the trigger (excluded from history), writeTurnTriggerSection
	// must still format all WorkRefs instead of emitting only "[系统]".
	directRes := testBuildTurnPrompt(self, agentNames, []store.Message{workMsg}, nil, false, gotTrig, false, "", maxHistoryRunes, maxPerMsgRunes, i18n.LocaleZhCN, nil)
	if !strings.Contains(directRes.Prompt, "[发布作品：原型 A（slug=proto-a, v1）]") ||
		!strings.Contains(directRes.Prompt, "[发布作品：原型 B（slug=proto-b, v2）]") {
		t.Fatalf("expected direct trigger prompt to include all WorkRefs lines, got:\n%s", directRes.Prompt)
	}

	// 4. End-to-end StartEndlessTopic with workMsg as the latest public message must pass WorkRefs to runner.
	tp.EndlessMode = true
	if _, err := st.UpdateTopic(ctx, tp); err != nil {
		t.Fatal(err)
	}
	started, err := eng.StartEndlessTopic(ctx, tp.ID)
	if err != nil || !started {
		t.Fatalf("expected StartEndlessTopic to schedule a round, got started=%v err=%v", started, err)
	}
	eng.Wait()

	seenPromptMu.Lock()
	prompts := append([]string(nil), seenPrompts...)
	seenPromptMu.Unlock()
	if len(prompts) == 0 {
		t.Fatalf("expected mock runner to be invoked by StartEndlessTopic")
	}
	if !strings.Contains(prompts[0], "proto-a") || !strings.Contains(prompts[0], "proto-b") {
		t.Fatalf("expected StartEndlessTopic runner prompt to include proto-a and proto-b, got:\n%s", prompts[0])
	}
}

func TestSteerEmptySplitTailRecoversUnansweredHumanSteer(t *testing.T) {
	t.Parallel()
	turn1Emitted := make(chan struct{})
	releaseTurn1 := make(chan struct{})
	var mu sync.Mutex
	var prompts []string
	var turnCount int

	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		mu.Lock()
		turnCount++
		turn := turnCount
		prompts = append(prompts, req.Prompt)
		mu.Unlock()

		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-recover-1"})
		if turn == 1 {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "第一轮先完成了。"})
			close(turn1Emitted)
			// Simulate two rapid steers arriving right before runtime exits without producing any output.
			<-steerCh
			<-steerCh
			<-releaseTurn1
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已补回两条插话的答复。"})
	})

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "收尾插话自动续跑"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 开始做任务"}); err != nil {
		t.Fatalf("post u1: %v", err)
	}
	<-turn1Emitted
	waitForAgentSSE(t, evCh, "delta", "claude")

	steer1, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "插话A：补充条件一"})
	if err != nil {
		t.Fatalf("post steer1: %v", err)
	}
	steer2, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "插话B：再确认一下结论"})
	if err != nil {
		t.Fatalf("post steer2: %v", err)
	}
	if len(steer1.Routing.SteeredAgentIDs) != 1 || len(steer2.Routing.SteeredAgentIDs) != 1 {
		t.Fatalf("expected both messages steered, got %+v / %+v", steer1.Routing, steer2.Routing)
	}
	close(releaseTurn1)
	eng.Wait()

	mu.Lock()
	gotTurns := turnCount
	gotPrompts := append([]string(nil), prompts...)
	mu.Unlock()
	if gotTurns != 2 {
		t.Fatalf("expected automatic recovery turn 2 for unanswered human steers, got %d turns", gotTurns)
	}
	if !strings.Contains(gotPrompts[1], "插话A：补充条件一") || !strings.Contains(gotPrompts[1], "插话B：再确认一下结论") {
		t.Fatalf("expected recovery turn prompt to include both unanswered steers, got:\n%s", gotPrompts[1])
	}

	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	var agentReplies []store.Message
	for _, m := range msgs {
		if m.SenderType == store.SenderAgent && m.Channel == store.ChannelPublic {
			agentReplies = append(agentReplies, m)
		}
	}
	if len(agentReplies) != 2 {
		t.Fatalf("expected sealed turn1 reply + recovered reply (no empty stub), got %d: %+v", len(agentReplies), agentReplies)
	}
	if agentReplies[0].Content != "第一轮先完成了。" || agentReplies[1].Content != "已补回两条插话的答复。" {
		t.Fatalf("unexpected agent replies: %+v", agentReplies)
	}
	if agentReplies[1].Seq <= steer2.Message.Seq {
		t.Fatalf("expected recovery reply seq(%d) > steer2 seq(%d)", agentReplies[1].Seq, steer2.Message.Seq)
	}
}
