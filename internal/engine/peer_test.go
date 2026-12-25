package engine

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestCrossTopicPeerDMSteerAndSameAgentClone(t *testing.T) {
	t.Parallel()
	startedB := make(chan struct{})
	steeredCh := make(chan string, 2)
	releaseB := make(chan struct{})

	var onceB sync.Once
	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		if req.Env["CLOWDER_TOPIC_ID"] != "" && strings.Contains(req.Prompt, "启动话题B") {
			emit(runtime.Event{
				Kind:      runtime.EventToolUse,
				ToolUseID: "t1",
				ToolName:  "Edit",
				ToolInput: `{"file_path":"/repo/internal/server/server.go"}`,
			})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "正在修改 server.go 路由逻辑"})
			onceB.Do(func() { close(startedB) })
			select {
			case msg := <-steerCh:
				steeredCh <- msg
			case <-time.After(3 * time.Second):
			case <-ctx.Done():
			}
			<-releaseB
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "，已收到跨话题消息并处理完毕"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	eng.SetCLIEnv("http://127.0.0.1:3030", "/bin/clowder", "")

	ctx := context.Background()
	projShared, err := st.EnsureProject(ctx, "clowder", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	topicA, err := st.CreateTopic(ctx, store.Topic{Title: "话题A-前端"}, []string{projShared.ID})
	if err != nil {
		t.Fatal(err)
	}
	topicB, err := st.CreateTopic(ctx, store.Topic{Title: "话题B-后端"}, []string{projShared.ID})
	if err != nil {
		t.Fatal(err)
	}

	evCh, unsub := eng.Broker().Subscribe(topicB.ID)
	defer unsub()

	// Start Claude working in Topic B.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: topicB.ID, Content: "@claude 启动话题B"}); err != nil {
		t.Fatal(err)
	}
	<-startedB
	waitForTopicSSEEvent(t, evCh, "delta", 3*time.Second)

	// Peek Topic B while Claude is mid-turn: should expose live tool activity and live tail.
	peek, err := eng.PeekTopic(ctx, topicB.ID, "claude", topicA.ID, 8)
	if err != nil {
		t.Fatalf("PeekTopic: %v", err)
	}
	if len(peek.ActiveAgents) != 1 || peek.ActiveAgents[0].AgentID != "claude" {
		t.Fatalf("expected claude active in topic B peek, got %+v", peek.ActiveAgents)
	}
	if !strings.Contains(peek.ActiveAgents[0].Activity, "server.go") && !strings.Contains(strings.Join(peek.ActiveAgents[0].RecentTools, ","), "server.go") {
		t.Fatalf("expected live tool activity mentioning server.go, got %+v", peek.ActiveAgents[0])
	}
	if !strings.Contains(peek.ActiveAgents[0].LiveTail, "正在修改 server.go") {
		t.Fatalf("expected live output tail, got %q", peek.ActiveAgents[0].LiveTail)
	}

	// Same-topic self-DM is still forbidden.
	if _, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID:     topicA.ID,
		FromAgentID: "claude",
		ToAgentID:   "claude",
		Content:     "self talk",
	}); err == nil {
		t.Fatal("expected same-topic self-DM to fail")
	}

	// Cross-topic same-agent clone DM (Claude in A -> Claude in B) must succeed and live-steer B!
	res, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID:     topicB.ID,
		FromTopicID: topicA.ID,
		FromAgentID: "claude",
		ToAgentID:   "claude",
		Content:     "server.go 里 /api/v1/peers 字段定好了吗？",
	})
	if err != nil {
		t.Fatalf("cross-topic SendPeerDM failed: %v", err)
	}
	if !res.CrossTopic || res.Delivered != "steered" || res.OutMessage == nil {
		t.Fatalf("unexpected cross-topic DM result: %+v", res)
	}
	if res.OutMessage.TopicID != topicA.ID || res.OutMessage.PeerDirection != store.PeerDirOut || res.OutMessage.PeerTopicID != topicB.ID {
		t.Fatalf("unexpected outbound mirror message: %+v", res.OutMessage)
	}
	if res.Message.TopicID != topicB.ID || res.Message.PeerDirection != store.PeerDirIn || res.Message.PeerTopicID != topicA.ID {
		t.Fatalf("unexpected inbound message: %+v", res.Message)
	}

	select {
	case steered := <-steeredCh:
		if !strings.Contains(steered, "跨话题私聊") || !strings.Contains(steered, "话题A-前端") || !strings.Contains(steered, "--topic "+topicA.ID) {
			t.Fatalf("unexpected cross-topic steer payload: %s", steered)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for cross-topic steer delivery")
	}

	close(releaseB)
	eng.Wait()

	// Verify DM isolation in Topic A: codex in Topic A must NOT see claude's outbound DM to Topic B.
	msgsA, _ := st.ListMessages(ctx, topicA.ID, 0)
	if codexPrompt := buildPeerPrompt("codex", msgsA, true); strings.Contains(codexPrompt, "/api/v1/peers") {
		t.Fatalf("unrelated agent in Topic A saw outbound cross-topic DM: %s", codexPrompt)
	}
	// Whereas claude in Topic A SHOULD see its own outbound cross-topic DM in history.
	if claudePrompt := buildPeerPrompt("claude", msgsA, true); !strings.Contains(claudePrompt, "跨话题私聊") || !strings.Contains(claudePrompt, "/api/v1/peers") {
		t.Fatalf("sender in Topic A should see its own cross-topic DM in history: %s", claudePrompt)
	}
}

func TestCrossTopicPeerDMWakesIdleAndMirrorsReplyQuietly(t *testing.T) {
	t.Parallel()
	h := newPeerHarness(t, func(_ *peerHarness, _ context.Context, req runtime.RunRequest, _ int, emit func(runtime.Event)) {
		if strings.Contains(req.Prompt, "跨话题私聊") {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已定好，返回 topics 数组"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
	})
	topicA, topicB := h.topic("话题A"), h.topic("话题B")

	res, err := h.eng.SendPeerDM(h.ctx, PeerDMInput{
		TopicID: topicB.ID, FromTopicID: topicA.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "你们接口返回结构定了吗？",
	})
	if err != nil || res.Delivered != "woken" {
		t.Fatalf("SendPeerDM: res=%+v err=%v", res, err)
	}
	h.eng.Wait()

	// Topic B stays idle with zero unread count (quiet DM never pollutes public timeline or needs_reply).
	if gotB, err := h.st.GetTopic(h.ctx, topicB.ID); err != nil || gotB.Status != store.TopicIdle || gotB.UnreadCount != 0 {
		t.Fatalf("expected Topic B idle & 0 unread after quiet DM, got=%+v err=%v", gotB, err)
	}

	// Topic A should contain both outbound question and inbound mirrored reply in ChannelDM.
	msgsA, _ := h.st.ListMessages(h.ctx, topicA.ID, 0)
	if len(msgsA) != 2 || msgsA[0].PeerDirection != store.PeerDirOut || msgsA[1].PeerDirection != store.PeerDirIn || !strings.Contains(msgsA[1].Content, "返回 topics 数组") {
		t.Fatalf("unexpected Topic A DM records: %+v", msgsA)
	}

	// Topic B should contain inbound question and outbound reply, all in ChannelDM.
	msgsB, _ := h.st.ListMessages(h.ctx, topicB.ID, 0)
	if len(msgsB) != 2 || msgsB[0].Channel != store.ChannelDM || msgsB[1].Channel != store.ChannelDM || msgsB[1].PeerDirection != store.PeerDirOut || msgsB[1].PeerTopicID != topicA.ID {
		t.Fatalf("unexpected Topic B DM records: %+v", msgsB)
	}
}

func TestSameProjectConcurrentHintAndPeerTopicOrdering(t *testing.T) {
	t.Parallel()
	gateB := newTurnGate()
	promptCh := make(chan string, 4)

	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, _ <-chan string, emit func(runtime.Event)) {
		if strings.Contains(req.Prompt, "hold-topic-b") {
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t1", ToolName: "Bash", ToolInput: `{"command":"go test ./..."}`})
			gateB.hold(ctx)
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "B done"})
			return
		}
		promptCh <- req.Prompt
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
	})
	eng.SetCLIEnv("http://127.0.0.1:3030", "/bin/clowder", "")

	ctx := context.Background()
	proj1, _ := st.EnsureProject(ctx, "repo-main", t.TempDir())
	proj2, _ := st.EnsureProject(ctx, "repo-other", t.TempDir())
	topicA, _ := st.CreateTopic(ctx, store.Topic{Title: "A-当前话题"}, []string{proj1.ID})
	topicB, _ := st.CreateTopic(ctx, store.Topic{Title: "B-同仓干活中"}, []string{proj1.ID})
	topicC, _ := st.CreateTopic(ctx, store.Topic{Title: "C-同仓空闲"}, []string{proj1.ID})
	topicD, _ := st.CreateTopic(ctx, store.Topic{Title: "D-异仓空闲"}, []string{proj2.ID})
	_, _ = st.CreateMessage(ctx, store.Message{TopicID: topicC.ID, SenderType: store.SenderUser, Content: "空闲测试消息"})

	evCh, unsub := eng.Broker().Subscribe(topicB.ID)
	defer unsub()

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: topicB.ID, Content: "@codex hold-topic-b"}); err != nil {
		t.Fatal(err)
	}
	<-gateB.started
	waitForTopicSSEEvent(t, evCh, "tool_event", 3*time.Second)

	// ListPeerTopics from Topic A's perspective: B (same+active) must rank before C (same+idle) and D (other+idle).
	list, err := eng.ListPeerTopics(ctx, ListPeerTopicsOptions{CurrentTopicID: topicA.ID})
	if err != nil || len(list) != 3 {
		t.Fatalf("expected 3 sibling topics, got %d err=%v", len(list), err)
	}
	if list[0].TopicID != topicB.ID || !list[0].SameProject || len(list[0].ActiveAgents) != 1 ||
		list[1].TopicID != topicC.ID || !list[1].SameProject ||
		list[2].TopicID != topicD.ID || list[2].SameProject {
		t.Fatalf("unexpected peer topic ordering: %+v", list)
	}
	if activeOnly, err := eng.ListPeerTopics(ctx, ListPeerTopicsOptions{CurrentTopicID: topicA.ID, OnlyActive: true}); err != nil || len(activeOnly) != 1 || activeOnly[0].TopicID != topicB.ID {
		t.Fatalf("expected only topic B for OnlyActive, got %+v (err=%v)", activeOnly, err)
	}

	// Same-project Topic A gets concurrent hint; different-project Topic D does not.
	for _, tc := range []struct {
		topicID, msg string
		wantHint     bool
	}{
		{topicA.ID, "@claude 开始干活", true},
		{topicD.ID, "@claude 异仓干活", false},
	} {
		if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tc.topicID, Content: tc.msg}); err != nil {
			t.Fatal(err)
		}
		select {
		case p := <-promptCh:
			hasHint := strings.Contains(p, "[同项目并发提醒]")
			if tc.wantHint && (!hasHint || !strings.Contains(p, topicB.ID) || !strings.Contains(p, "go test")) {
				t.Fatalf("expected same-project concurrent hint in prompt, got:\n%s", p)
			}
			if !tc.wantHint && hasHint {
				t.Fatalf("unexpected concurrent hint in unrelated project prompt:\n%s", p)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for prompt (%s)", tc.topicID)
		}
	}

	close(gateB.release)
	eng.Wait()
}

func TestCrossTopicPeerDMUnboundedHops(t *testing.T) {
	t.Parallel()
	h := newPeerHarness(t, func(_ *peerHarness, _ context.Context, _ runtime.RunRequest, _ int, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	topicA, topicB := h.topic("A"), h.topic("B")

	// Simulate sender slot in Topic A already at a high hopDepth; cross-topic DM must still succeed.
	key := slotKey{topicID: topicA.ID, agentID: "claude"}
	h.eng.mu.Lock()
	h.eng.slots[key] = &agentSlot{busy: true, hopDepth: 10}
	h.eng.mu.Unlock()
	defer func() { h.eng.mu.Lock(); delete(h.eng.slots, key); h.eng.mu.Unlock() }()

	if res, err := h.eng.SendPeerDM(h.ctx, PeerDMInput{
		TopicID: topicB.ID, FromTopicID: topicA.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "继续跨话题沟通",
	}); err != nil || !res.CrossTopic {
		t.Fatalf("expected unbounded cross-topic DM to succeed, res=%+v err=%v", res, err)
	}
	h.eng.Wait()
}

type turnGate struct {
	started chan struct{}
	release chan struct{}
	once    sync.Once
}

func newTurnGate() *turnGate {
	return &turnGate{started: make(chan struct{}), release: make(chan struct{})}
}

func (g *turnGate) markStarted() { g.once.Do(func() { close(g.started) }) }

func (g *turnGate) hold(ctx context.Context) bool {
	g.markStarted()
	select {
	case <-g.release:
		return true
	case <-ctx.Done():
		return false
	}
}

type peerHarness struct {
	t       *testing.T
	ctx     context.Context
	eng     *Engine
	st      *store.Store
	mu      sync.Mutex
	prompts map[string][]string
}

func newPeerHarness(t *testing.T, onTurn func(h *peerHarness, ctx context.Context, req runtime.RunRequest, turn int, emit func(runtime.Event))) *peerHarness {
	t.Helper()
	h := &peerHarness{t: t, ctx: context.Background(), prompts: map[string][]string{}}
	h.eng, h.st = setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		h.mu.Lock()
		h.prompts[req.AgentID] = append(h.prompts[req.AgentID], req.Prompt)
		turn := len(h.prompts[req.AgentID])
		h.mu.Unlock()
		onTurn(h, ctx, req, turn, emit)
	})
	h.eng.SetCLIEnv("http://127.0.0.1:3030", "/bin/clowder", "")
	return h
}

func (h *peerHarness) topic(title string) store.Topic {
	h.t.Helper()
	tp, err := h.st.CreateTopic(h.ctx, store.Topic{Title: title}, nil)
	if err != nil {
		h.t.Fatal(err)
	}
	return tp
}

func (h *peerHarness) post(topicID, content string) {
	h.t.Helper()
	if _, err := h.eng.PostUserMessage(h.ctx, PostInput{TopicID: topicID, Content: content}); err != nil {
		h.t.Fatalf("PostUserMessage: %v", err)
	}
}

func (h *peerHarness) agentPrompts(agentID string) []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]string(nil), h.prompts[agentID]...)
}

func (h *peerHarness) slotQueueLen(topicID, agentID string) int {
	h.eng.mu.Lock()
	defer h.eng.mu.Unlock()
	if s := h.eng.slots[slotKey{topicID: topicID, agentID: agentID}]; s != nil {
		return len(s.queue)
	}
	return 0
}

func (h *peerHarness) waitUntil(desc string, cond func() bool) {
	h.t.Helper()
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		if cond() {
			return
		}
	}
	h.t.Fatalf("timed out waiting for %s", desc)
}

func buildPeerPrompt(agentID string, msgs []store.Message, isFirst bool) string {
	names := map[string]string{"claude": "Claude", "codex": "Codex", "gemini": "Gemini"}
	return testBuildTurnPrompt(
		store.Agent{ID: agentID, DisplayName: names[agentID]}, names, msgs, nil, isFirst,
		store.Message{ID: "next", SenderType: store.SenderUser, Content: "继续"},
		false, "", maxHistoryRunes, maxPerMsgRunes, i18n.LocaleZhCN, nil,
	).Prompt
}

func TestQuietDMMirrorQueuesWhenOriginatorCannotSteer(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name          string
		crossTopic    bool
		dmContent     string
		explicitReply string
		codexReply    string
		followUpReply string
		wantPromptSub []string
		waitCodexIdle bool
		verify        func(t *testing.T, h *peerHarness, topicA, topicB store.Topic)
	}{
		{
			name:          "cross_topic",
			crossTopic:    true,
			dmContent:     "请问接口返回结构定了吗？",
			codexReply:    "已确认，返回 topics 数组",
			followUpReply: "claude 已收到跨话题回复并处理",
			wantPromptSub: []string{"已确认，返回 topics 数组", "跨话题私聊"},
			verify: func(t *testing.T, h *peerHarness, topicA, topicB store.Topic) {
				msgsA, _ := h.st.ListMessages(h.ctx, topicA.ID, 0)
				var pubClaude, dmIn, dmFollowUp int
				for _, m := range msgsA {
					if m.Channel != store.ChannelDM && m.AgentID == "claude" {
						pubClaude++
					}
					if m.Channel == store.ChannelDM && m.AgentID == "codex" && m.PeerDirection == store.PeerDirIn {
						dmIn++
					}
					if m.Channel == store.ChannelDM && m.AgentID == "claude" && strings.Contains(m.Content, "已收到跨话题回复") {
						dmFollowUp++
					}
				}
				if pubClaude != 1 || dmIn != 1 || dmFollowUp != 1 {
					t.Fatalf("Topic A counts pub=%d dmIn=%d followUp=%d msgs=%+v", pubClaude, dmIn, dmFollowUp, msgsA)
				}
				if msgsB, _ := h.st.ListMessages(h.ctx, topicB.ID, 0); len(msgsB) != 2 {
					t.Fatalf("expected 2 DM messages in Topic B (no bounce-back), got %d: %+v", len(msgsB), msgsB)
				}
				if gotB, _ := h.st.GetTopic(h.ctx, topicB.ID); gotB.Status != store.TopicIdle || gotB.UnreadCount != 0 {
					t.Fatalf("expected Topic B idle & 0 unread, got status=%s unread=%d", gotB.Status, gotB.UnreadCount)
				}
				if claudeHist := buildPeerPrompt("claude", msgsA, false); !strings.Contains(claudeHist, "· 私聊 Claude ·") || strings.Contains(claudeHist, "· 私聊 Claude→") {
					t.Fatalf("expected clean DM speaker label for follow-up reply, got:\n%s", claudeHist)
				}
				if geminiHist := buildPeerPrompt("gemini", msgsA, false); strings.Contains(geminiHist, "已收到跨话题回复") || strings.Contains(geminiHist, "返回 topics 数组") {
					t.Fatalf("unrelated agent must not see mirrored DM or follow-up reply:\n%s", geminiHist)
				}
			},
		},
		{
			name:          "same_topic",
			dmContent:     "同话题私聊：字段名是什么？",
			codexReply:    "字段名叫 user_id",
			followUpReply: "claude 收到同话题私聊回复",
			wantPromptSub: []string{"字段名叫 user_id"},
			verify: func(t *testing.T, h *peerHarness, topicA, _ store.Topic) {
				msgs, _ := h.st.ListMessages(h.ctx, topicA.ID, 0)
				var pubAgents int
				for _, m := range msgs {
					if m.Channel != store.ChannelDM && m.SenderType == store.SenderAgent {
						pubAgents++
					}
				}
				if pubAgents != 1 {
					t.Fatalf("expected 1 public agent reply, got %d", pubAgents)
				}
			},
		},
		{
			name:          "explicit_peer_send_dedup",
			crossTopic:    true,
			dmContent:     "请显式回传结果",
			explicitReply: "显式回传结果：ok",
			codexReply:    "已显式回复，无需重复回镜",
			followUpReply: "claude 收到显式回传",
			wantPromptSub: []string{"显式回传结果：ok"},
			waitCodexIdle: true,
			verify: func(t *testing.T, h *peerHarness, topicA, _ store.Topic) {
				msgsA, _ := h.st.ListMessages(h.ctx, topicA.ID, 0)
				var inbound int
				for _, m := range msgsA {
					if m.Channel == store.ChannelDM && m.PeerDirection == store.PeerDirIn {
						inbound++
					}
				}
				if inbound != 1 {
					t.Fatalf("expected 1 inbound cross-topic DM in Topic A, got %d: %+v", inbound, msgsA)
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			gate := newTurnGate()
			var topicA, topicB store.Topic
			h := newPeerHarness(t, func(h *peerHarness, runCtx context.Context, req runtime.RunRequest, turn int, emit func(runtime.Event)) {
				switch req.AgentID {
				case "claude":
					if turn == 1 {
						gate.markStarted()
						in := PeerDMInput{TopicID: topicA.ID, FromAgentID: "claude", ToAgentID: "codex", Content: tc.dmContent}
						if tc.crossTopic {
							in.TopicID, in.FromTopicID = topicB.ID, topicA.ID
						}
						if _, err := h.eng.SendPeerDM(runCtx, in); err != nil {
							emit(runtime.Event{Kind: runtime.EventError, Err: "SendPeerDM failed: " + err.Error()})
							return
						}
						if gate.hold(runCtx) {
							emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "claude 第一轮主线完成"})
						}
						return
					}
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: tc.followUpReply})
				case "codex":
					if tc.explicitReply != "" {
						if _, err := h.eng.SendPeerDM(runCtx, PeerDMInput{
							TopicID: topicA.ID, FromTopicID: topicB.ID, FromAgentID: "codex", ToAgentID: "claude", Content: tc.explicitReply,
						}); err != nil {
							emit(runtime.Event{Kind: runtime.EventError, Err: "explicit reply failed: " + err.Error()})
							return
						}
					}
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: tc.codexReply})
				default:
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
				}
			})
			topicA = h.topic(tc.name + "-A")
			if tc.crossTopic {
				topicB = h.topic(tc.name + "-B")
			}
			h.post(topicA.ID, "@claude 开始主线任务")
			<-gate.started
			h.waitUntil("claude queued", func() bool { return h.slotQueueLen(topicA.ID, "claude") >= 1 })
			if tc.waitCodexIdle {
				h.waitUntil("codex idle", func() bool { return !h.eng.isAgentActive(topicB.ID, "codex") })
			}
			close(gate.release)
			h.eng.Wait()

			claudePrompts := h.agentPrompts("claude")
			if len(claudePrompts) != 2 {
				t.Fatalf("expected 2 claude turns, got %d", len(claudePrompts))
			}
			for _, sub := range tc.wantPromptSub {
				if !strings.Contains(claudePrompts[1], sub) {
					t.Fatalf("expected claude follow-up prompt to contain %q, got:\n%s", sub, claudePrompts[1])
				}
			}
			if got := len(h.agentPrompts("codex")); got != 1 {
				t.Fatalf("expected 1 codex turn, got %d", got)
			}
			tc.verify(t, h, topicA, topicB)
		})
	}
}

func TestQuietDMMirrorNoPingPongWhenBothNonSteerableActive(t *testing.T) {
	t.Parallel()
	claudeT1, codexT1, codexT3 := newTurnGate(), newTurnGate(), newTurnGate()
	claudeFollowUpDone := make(chan struct{})

	h := newPeerHarness(t, func(_ *peerHarness, runCtx context.Context, req runtime.RunRequest, turn int, emit func(runtime.Event)) {
		switch req.AgentID {
		case "claude":
			if turn == 1 {
				if claudeT1.hold(runCtx) {
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "claude 第一轮结束"})
				}
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "claude 收到回复，不再回镜"})
			if turn == 2 {
				close(claudeFollowUpDone)
			}
		case "codex":
			switch turn {
			case 1:
				if codexT1.hold(runCtx) {
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "codex 第一轮结束"})
				}
			case 2:
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "codex 私聊回复结果"})
			case 3:
				if codexT3.hold(runCtx) {
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "codex 第二轮结束"})
				}
			default:
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "unexpected-bounce"})
			}
		}
	})
	topicA, topicB := h.topic("双向无Steer-A"), h.topic("双向无Steer-B")
	h.post(topicA.ID, "@claude 启动A")
	h.post(topicB.ID, "@codex 启动B")
	<-claudeT1.started
	<-codexT1.started

	res, err := h.eng.SendPeerDM(h.ctx, PeerDMInput{
		TopicID: topicB.ID, FromTopicID: topicA.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "查一下 B 进展",
	})
	if err != nil || res.Delivered != "queued" {
		t.Fatalf("expected queued DM to busy non-steerable codex, res=%+v err=%v", res, err)
	}
	close(codexT1.release)
	h.waitUntil("claude queued", func() bool { return h.slotQueueLen(topicA.ID, "claude") >= 1 })

	// Keep Codex active in Topic B while Claude runs its queued DM follow-up to prove no bounce-back.
	h.post(topicB.ID, "@codex 再跑一轮")
	<-codexT3.started
	close(claudeT1.release)
	<-claudeFollowUpDone
	h.waitUntil("claude idle", func() bool { return !h.eng.isAgentActive(topicA.ID, "claude") })
	close(codexT3.release)
	h.eng.Wait()

	if got := len(h.agentPrompts("claude")); got != 2 {
		t.Fatalf("expected 2 claude turns (no ping-pong), got %d", got)
	}
	if got := len(h.agentPrompts("codex")); got != 3 {
		t.Fatalf("expected 3 codex turns (no bounced DM follow-up), got %d", got)
	}
	msgsB, _ := h.st.ListMessages(h.ctx, topicB.ID, 0)
	for _, m := range msgsB {
		if m.Channel == store.ChannelDM && strings.Contains(m.Content, "不再回镜") {
			t.Fatalf("claude's mirrored follow-up must not bounce back into Topic B: %+v", m)
		}
	}
}

func waitForTopicSSEEvent(t *testing.T, ch <-chan SSEEvent, wantType string, timeout time.Duration) SSEEvent {
	t.Helper()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		select {
		case ev := <-ch:
			if ev.Type == wantType {
				return ev
			}
		case <-timer.C:
			t.Fatalf("timed out waiting for SSE event %q", wantType)
		}
	}
}
