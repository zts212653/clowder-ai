package engine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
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
	topicA := mustTopic(t, st, store.Topic{Title: "话题A-前端"}, projShared.ID)
	topicB := mustTopic(t, st, store.Topic{Title: "话题B-后端"}, projShared.ID)

	evCh, unsub := eng.Broker().Subscribe(topicB.ID)
	defer unsub()

	// Start Claude working in Topic B.
	mustPost(t, eng, topicB.ID, "@claude 启动话题B")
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

	if steered := waitSignalTimeout(t, steeredCh, 2*time.Second, "timed out waiting for cross-topic steer delivery"); !strings.Contains(steered, "跨话题私聊") || !strings.Contains(steered, "话题A-前端") || !strings.Contains(steered, "--topic "+topicA.ID) {
		t.Fatalf("unexpected cross-topic steer payload: %s", steered)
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
		mustPost(t, eng, tc.topicID, tc.msg)
		p := waitSignalTimeout(t, promptCh, 2*time.Second, "timed out waiting for prompt ("+tc.topicID+")")
		hasHint := strings.Contains(p, "[同项目并发提醒]")
		if tc.wantHint && (!hasHint || !strings.Contains(p, topicB.ID)) {
			t.Fatalf("expected same-project concurrent hint in prompt, got:\n%s", p)
		}
		if !tc.wantHint && hasHint {
			t.Fatalf("unexpected concurrent hint in unrelated project prompt:\n%s", p)
		}
	}

	close(gateB.release)
	eng.Wait()
}

func TestListPeerTopicsHidesRSISiblingsAndLineage(t *testing.T) {
	t.Parallel()
	eng, st := setupTestEngine(t, nil)
	ctx := context.Background()
	parent := mustTopic(t, st, store.Topic{Title: "RSI父", EndlessMode: true, EndlessGoal: "END_GOAL"})
	srcMsg, err := st.CreateMessage(ctx, store.Message{TopicID: parent.ID, SenderType: store.SenderUser, Content: "SECRET_PARENT_DRAFT"})
	if err != nil {
		t.Fatal(err)
	}
	sibA := mustTopic(t, st, store.Topic{Title: "RSI子A", SourceTopicID: parent.ID, SourceMessageID: srcMsg.ID})
	sibB := mustTopic(t, st, store.Topic{Title: "RSI子B", SourceTopicID: parent.ID})
	other := mustTopic(t, st, store.Topic{Title: "普通话题"})
	normalParent := mustTopic(t, st, store.Topic{Title: "非RSI父"})
	normalChild := mustTopic(t, st, store.Topic{Title: "非RSI子", SourceTopicID: normalParent.ID, SourceMessageID: srcMsg.ID})
	normalSib := mustTopic(t, st, store.Topic{Title: "非RSI兄弟", SourceTopicID: normalParent.ID})

	hasID := func(cur string, target string) bool {
		got, err := eng.ListPeerTopics(ctx, ListPeerTopicsOptions{CurrentTopicID: cur})
		if err != nil {
			t.Fatal(err)
		}
		for _, p := range got {
			if p.TopicID == target {
				return true
			}
		}
		return false
	}
	if hasID(sibA.ID, sibB.ID) || !hasID(sibA.ID, parent.ID) || !hasID(sibA.ID, other.ID) {
		t.Fatalf("RSI child peer list isolation mismatch")
	}
	if !hasID(parent.ID, sibA.ID) || !hasID(normalChild.ID, normalSib.ID) {
		t.Fatalf("parent and non-RSI views must keep siblings")
	}
	sysLineage := func(tp store.Topic) string {
		var b strings.Builder
		writeSystemProjectsAndLineage(&b, tp, eng.buildTopicLineage(ctx, tp), true, systemPromptShellVars{cliCmd: "clowder"}, systemCopyForLocale(i18n.LocaleZhCN))
		return b.String()
	}
	if s := sysLineage(sibA); strings.Contains(s, "SECRET_PARENT_DRAFT") || strings.Contains(s, "session read") {
		t.Fatalf("RSI child system prompt leaked parent excerpt/read guide: %s", s)
	}
	if s := sysLineage(normalChild); !strings.Contains(s, "SECRET_PARENT_DRAFT") || !strings.Contains(s, "session read") {
		t.Fatalf("non-RSI child system prompt lost parent excerpt/read guide: %s", s)
	}
}

func TestSameProjectActivePeersWorktreeLabelAndStableActivity(t *testing.T) {
	t.Parallel()
	eng, st := setupTestEngine(t, nil)
	ctx := context.Background()
	mainRoot, wtRoot, plainDir := t.TempDir(), t.TempDir(), t.TempDir()
	mustNoErr(t, os.WriteFile(filepath.Join(wtRoot, ".git"), []byte("gitdir: "+filepath.Join(mainRoot, ".git")+"\n"), 0o600))
	proj, _ := st.EnsureProject(ctx, "repo-main", mainRoot)
	topicA, topicB := mustTopic(t, st, store.Topic{Title: "A-当前"}, proj.ID), mustTopic(t, st, store.Topic{Title: "B-隔壁"}, proj.ID)
	key := slotKey{topicID: topicB.ID, agentID: "codex"}
	eng.mu.Lock()
	eng.slots[key] = &agentSlot{busy: true, activeChannel: store.ChannelPublic, lastActivity: "Bash: grep transient-1",
		recentPaths: []string{filepath.Join(wtRoot, "internal", "engine", "x.go"), filepath.Join(plainDir, "y.go")}}
	eng.mu.Unlock()
	defer func() { eng.mu.Lock(); delete(eng.slots, key); eng.mu.Unlock() }()
	first := eng.SameProjectActivePeers(ctx, topicA, nil)
	if len(first) != 1 || len(first[0].ActiveAgents) != 1 || first[0].ActiveAgents[0].Activity != "独立 worktree ("+filepath.Base(wtRoot)+")" {
		t.Fatalf("expected stable worktree label, got %+v", first)
	}
	firstHash := BuildEnvironmentSnapshot(environmentInput{topic: topicA, concurrentPeers: first}).hash
	eng.mu.Lock()
	eng.slots[key].lastActivity = "Bash: grep transient-2"
	eng.mu.Unlock()
	if second := eng.SameProjectActivePeers(ctx, topicA, nil); second[0].ActiveAgents[0].Activity != first[0].ActiveAgents[0].Activity || BuildEnvironmentSnapshot(environmentInput{topic: topicA, concurrentPeers: second}).hash != firstHash {
		t.Fatalf("transient lastActivity must not alter hint activity or hash: %+v", second)
	}
	eng.mu.Lock()
	eng.slots[key].recentPaths = []string{filepath.Join(mainRoot, "a.go"), filepath.Join(plainDir, "b.go")}
	eng.mu.Unlock()
	if got := eng.SameProjectActivePeers(ctx, topicA, nil)[0].ActiveAgents[0].Activity; got != "" {
		t.Fatalf("main repo/plain path must not be labeled: %q", got)
	}
	peek, err := eng.PeekTopic(ctx, topicB.ID, "claude", topicA.ID, 8)
	list, err2 := eng.ListPeerTopics(ctx, ListPeerTopicsOptions{CurrentTopicID: topicA.ID})
	if err != nil || err2 != nil || len(peek.ActiveAgents) != 1 || len(list) != 1 || peek.ActiveAgents[0].Activity != "Bash: grep transient-2" || list[0].ActiveAgents[0].Activity != "Bash: grep transient-2" {
		t.Fatalf("PeekTopic/ListPeerTopics must keep live activity: %+v %+v err=%v/%v", peek.ActiveAgents, list, err, err2)
	}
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
	h.eng.slots[key] = &agentSlot{busy: true, slotTurnState: slotTurnState{hopDepth: 10}}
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
	return mustTopicTitle(h.t, h.st, title)
}

func (h *peerHarness) post(topicID, content string) {
	h.t.Helper()
	mustPost(h.t, h.eng, topicID, content)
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
	waitUntil(h.t, 3*time.Second, cond, desc)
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

func mustNoErr(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

type quietDMFixture struct {
	eng      *Engine
	st       *store.Store
	started  chan struct{}
	release  chan struct{}
	canceled atomic.Bool
}

func newQuietDMFixture(t *testing.T) *quietDMFixture {
	t.Helper()
	f := &quietDMFixture{started: make(chan struct{}), release: make(chan struct{})}
	f.eng, f.st = setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, _ <-chan string, emit func(runtime.Event)) {
		if req.Trigger != nil && req.Trigger.Channel == string(store.ChannelDM) {
			if req.Trigger.Content != "DM-HOLD-BODY" {
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "DM-PROMPT:" + req.Prompt})
				return
			}
			close(f.started)
			select {
			case <-f.release:
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "DM-REPLY-ONLY"})
			case <-ctx.Done():
				f.canceled.Store(true)
				emit(runtime.Event{Kind: runtime.EventError, Err: "interrupted"})
			}
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "PUBLIC-REPLY:" + req.Prompt})
	})
	return f
}

func (f *quietDMFixture) startDM(t *testing.T, topicID, fromTopicID string) {
	t.Helper()
	if _, err := f.eng.SendPeerDM(context.Background(), PeerDMInput{
		TopicID: topicID, FromTopicID: fromTopicID, FromAgentID: "claude", ToAgentID: "codex", Content: "DM-HOLD-BODY",
	}); err != nil {
		t.Fatalf("SendPeerDM: %v", err)
	}
	waitSignalTimeout(t, f.started, 3*time.Second, "timed out waiting for quiet DM turn")
}

func TestPublicMessageQueuesBehindQuietDM(t *testing.T) {
	t.Parallel()
	f := newQuietDMFixture(t)
	ctx := context.Background()
	topicA := mustTopicTitle(t, f.st, "DM-Origin")
	topicB := mustTopic(t, f.st, store.Topic{Title: "DM-Target", PreferredAgentIDs: []string{"claude"}})
	f.startDM(t, topicB.ID, topicA.ID)
	if got := f.eng.ActiveAgents(topicB.ID); len(got) != 1 || got[0] != "codex" {
		t.Fatalf("ActiveAgents must keep physical DM busy: %v", got)
	}
	pv, err := f.eng.PreviewRouting(ctx, topicB.ID, "@codex 预插话")
	if err != nil || len(pv.SteeredAgentIDs) != 0 || len(pv.TargetAgentIDs) != 1 || pv.TargetAgentIDs[0] != "codex" {
		t.Fatalf("preview must not mark busy DM steerable: %+v err=%v", pv, err)
	}
	u3 := mustPostInput(t, f.eng, PostInput{TopicID: topicB.ID, Content: "无@追问"})
	if len(u3.Routing.TargetAgentIDs) != 1 || u3.Routing.TargetAgentIDs[0] != "claude" || len(u3.Routing.SteeredAgentIDs) != 0 {
		t.Fatalf("no-@ message must route to public fallback claude: %+v", u3.Routing)
	}
	u1 := mustPostInput(t, f.eng, PostInput{TopicID: topicB.ID, Content: "@codex 公屏排队消息"})
	u2 := mustPostInput(t, f.eng, PostInput{TopicID: topicB.ID, Content: "@codex 显式插话消息", Delivery: DeliverySteer})
	cancel := mustPostInput(t, f.eng, PostInput{TopicID: topicB.ID, Content: "@codex 取消的待办"})
	for _, u := range []PostResult{u1, u2, cancel} {
		if !u.Queued || u.Message.ID != "" || u.QueuedEntry == nil || !u.QueuedEntry.CanRecall() || len(u.Routing.SteeredAgentIDs)+len(u.Routing.InterruptedAgentIDs) != 0 {
			t.Fatalf("expected recallable deferred message: %+v", u)
		}
	}
	for _, m := range mustMessages(t, f.st, topicB.ID) {
		if m.SenderType == store.SenderUser && m.ID != u3.Message.ID {
			t.Fatalf("premature public message: %+v", m)
		}
	}
	_, err = f.eng.DeleteTopicQueueEntry(ctx, topicB.ID, cancel.QueuedEntry.ID, false)
	mustNoErr(t, err)
	close(f.release)
	f.eng.Wait()
	if f.canceled.Load() {
		t.Fatalf("DM turn must not be interrupted by public messages")
	}
	publicReplies, queuedUsers := 0, 0
	var firstID string
	firstAnswered := false
	for _, m := range mustMessages(t, f.st, topicB.ID) {
		if strings.Contains(m.Content, "取消的待办") {
			t.Fatalf("cancelled message resurfaced: %+v", m)
		}
		if m.SenderType == store.SenderUser && m.ID != u3.Message.ID {
			queuedUsers++
			if m.Content == u1.QueuedEntry.Content {
				firstID = m.ID
			}
			if !strings.Contains(m.RoutingNote, "发送时 Codex 正在处理私聊，消息已排队") {
				t.Fatalf("missing DM queue note: %+v", m)
			}
		}
		if firstID != "" && m.TriggerMessageID == firstID {
			firstAnswered = strings.Contains(m.Content, "公屏排队消息")
			if strings.Contains(m.Content, "显式插话消息") {
				t.Fatal("first prompt contains second queued message")
			}
		}
		if m.SenderType == store.SenderAgent && m.Status == store.StatusComplete {
			if m.Channel == store.ChannelDM && strings.HasPrefix(m.Content, "PUBLIC-REPLY:") {
				t.Fatalf("public reply leaked into DM message: %q", m.Content)
			}
			if m.Channel != store.ChannelDM && strings.HasPrefix(m.Content, "PUBLIC-REPLY:") {
				publicReplies++
				if m.RoutingNote != "" {
					t.Fatalf("agent reply leaked queued user note: %q", m.RoutingNote)
				}
			}
		}
	}
	if !firstAnswered || queuedUsers != 2 || publicReplies != 3 {
		t.Fatalf("first answered=%v queued users=%d public replies=%d", firstAnswered, queuedUsers, publicReplies)
	}
	mirrored := false
	for _, m := range mustMessages(t, f.st, topicA.ID) {
		if m.Content == "DM-REPLY-ONLY" {
			mirrored = true
		}
		if strings.Contains(m.Content, "PUBLIC-REPLY") || strings.Contains(m.Content, "无@追问") || strings.Contains(m.Content, "公屏排队消息") {
			t.Fatalf("cross-topic DM mirror leaked public content: %q", m.Content)
		}
	}
	if !mirrored {
		t.Fatalf("expected cross-topic DM reply mirrored to origin topic")
	}
}

func TestQuietDMExcludesPendingTriggers(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	f := newQuietDMFixture(t)
	tp := mustTopicTitle(t, f.st, "pending triggers")
	f.startDM(t, tp.ID, "")
	_, err := f.eng.SetTopicQueuePaused(ctx, tp.ID, true, "hold")
	mustNoErr(t, err)
	u := mustPostInput(t, f.eng, PostInput{TopicID: tp.ID, Content: "@codex pending-event", ExternalEvent: &store.EventMeta{}})
	if u.Message.ID == "" || u.QueuedEntry == nil || u.QueuedEntry.SourceMessageID != u.Message.ID {
		t.Fatalf("expected persisted event in queue: %+v", u)
	}
	for _, content := range []string{"second-dm", "third-dm"} {
		m, err := f.st.CreateMessage(ctx, store.Message{TopicID: tp.ID, Channel: store.ChannelDM, SenderType: store.SenderAgent, AgentID: "claude", RecipientAgentID: "codex", Content: content, Status: store.StatusComplete})
		mustNoErr(t, err)
		mustNoErr(t, f.eng.enqueue(queuedTask{topicID: tp.ID, agentID: "codex", trigger: m, replyChannel: store.ChannelDM, replyToAgentID: "claude"}))
	}
	close(f.release)
	f.eng.Wait()
	seen, err := f.st.ListSeenMessageIDs(ctx, tp.ID, "codex")
	mustNoErr(t, err)
	if seen[u.Message.ID] {
		t.Fatal("DM marked pending event seen")
	}
	dms := 0
	for _, m := range mustMessages(t, f.st, tp.ID) {
		if strings.HasPrefix(m.Content, "DM-PROMPT:") {
			dms++
			if strings.Contains(m.Content, "pending-event") || (dms == 1 && strings.Contains(m.Content, "third-dm")) {
				t.Fatalf("premature delivery: %s", m.Content)
			}
		}
	}
	_, err = f.eng.SetTopicQueuePaused(ctx, tp.ID, false, "")
	mustNoErr(t, err)
	f.eng.Wait()
	replies := 0
	for _, m := range mustMessages(t, f.st, tp.ID) {
		if m.TriggerMessageID == u.Message.ID && m.Channel != store.ChannelDM && strings.Contains(m.Content, "pending-event") {
			replies++
		}
	}
	if dms != 2 || replies != 1 {
		t.Fatalf("DM prompts=%d public replies=%d", dms, replies)
	}
}

func TestPublicSteerEntriesDoNotInjectIntoQuietDM(t *testing.T) {
	t.Parallel()
	f := newQuietDMFixture(t)
	ctx := context.Background()
	tp := mustTopic(t, f.st, store.Topic{Title: "Same-Class Public Entries", PreferredAgentIDs: []string{"codex"}})
	f.startDM(t, tp.ID, "")
	agents, err := f.st.ListAgents(ctx)
	mustNoErr(t, err)
	sysMsg, err := f.st.CreateMessage(ctx, store.Message{TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderSystem, SenderName: "evt", Content: "external event", Status: store.StatusComplete})
	mustNoErr(t, err)
	f.eng.deliverApprovalReceiptToAgent(store.Approval{
		ID: "apr1", TopicID: tp.ID, Kind: store.ApprovalKindDecision, Status: store.ApprovalApproved, WakePolicy: store.ApprovalWakeNever,
	}, sysMsg, "approval receipt", "codex")
	if action, err := f.eng.deliverEventToTargets(ctx, tp, sysMsg, agents, []string{"codex"}, ModeIdeate, "evt-note"); err != nil || action == "steered" {
		t.Fatalf("external event must not steer into DM: action=%q err=%v", action, err)
	}
	schedMsg, err := f.st.CreateMessage(ctx, store.Message{TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderSchedule, SenderName: "sched", Content: "scheduled prompt", Status: store.StatusComplete})
	mustNoErr(t, err)
	gotSched, err := f.eng.deliverScheduleMessage(ctx, tp, schedMsg, "sched", "scheduled prompt", "", []string{"codex"}, agents, false, false, "", i18n.LocaleZhCN)
	if err != nil || strings.Contains(gotSched.RoutingNote, "实时注入") {
		t.Fatalf("scheduled task must not claim live steer into DM: note=%q err=%v", gotSched.RoutingNote, err)
	}
	entry, _, err := f.st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID: tp.ID, SourceType: store.QueueSourceUser, Content: "queued steer attempt", PendingTargets: []string{"codex"}, Mode: string(ModeExecute),
	})
	mustNoErr(t, err)
	disp, err := f.eng.DispatchTopicQueueEntry(ctx, tp.ID, entry.ID, DispatchQueueInput{
		Targets: []DispatchTargetAction{{AgentID: "codex", Mode: DispatchModeSteer}},
	})
	if err != nil || len(disp.SteeredIDs) != 0 || len(disp.SkippedIDs) != 1 || disp.SkippedIDs[0] != "codex" {
		t.Fatalf("queue steer must skip busy DM: disp=%+v err=%v", disp, err)
	}
	qs, err := f.st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || len(qs.Items) < 3 {
		t.Fatalf("expected event+schedule+queue entries kept visible, got %+v err=%v", qs.Items, err)
	}
	seen, err := f.st.ListSeenMessageIDs(ctx, tp.ID, "codex")
	mustNoErr(t, err)
	if seen[sysMsg.ID] || seen[schedMsg.ID] {
		t.Fatalf("receipt/event/schedule messages must not be marked seen by a DM turn: %v", seen)
	}
	close(f.release)
	f.eng.Wait()
	if f.canceled.Load() {
		t.Fatalf("quiet DM turn was interrupted by public entries")
	}
}

func TestPublicInterruptStillBreaksQuietDM(t *testing.T) {
	t.Parallel()
	f := newQuietDMFixture(t)
	tp := mustTopicTitle(t, f.st, "Interrupt Quiet DM")
	f.startDM(t, tp.ID, "")
	u := mustPostInput(t, f.eng, PostInput{TopicID: tp.ID, Content: "@codex 立刻打断", Delivery: DeliveryInterrupt})
	if len(u.Routing.InterruptedAgentIDs) != 1 || u.Routing.InterruptedAgentIDs[0] != "codex" || !strings.Contains(u.Message.RoutingNote, "已打断") {
		t.Fatalf("explicit interrupt must still break DM turn: routing=%+v note=%q", u.Routing, u.Message.RoutingNote)
	}
	f.eng.Wait()
	if !f.canceled.Load() {
		t.Fatalf("expected DM turn to be interrupted")
	}
}

func TestStartingDMSlotReportsDMChannelAndIsolatesPublicAttention(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	f := newQuietDMFixture(t)
	tp := mustTopic(t, f.st, store.Topic{Title: "DM Slot Lifecycle Isolation", LeadAgentID: "claude", EndlessMode: true})

	// Cover both pre-dequeue (enqueue -> dequeueSlotTask) and post-reset (resetSlotAfterTurn -> exit) windows.
	key := slotKey{topicID: tp.ID, agentID: "codex"}
	s := &agentSlot{busy: true, queue: []queuedTask{{topicID: tp.ID, agentID: "codex", replyChannel: store.ChannelDM}}}
	f.eng.mu.Lock()
	f.eng.slots[key] = s
	f.eng.mu.Unlock()
	defer func() {
		f.eng.mu.Lock()
		delete(f.eng.slots, key)
		f.eng.mu.Unlock()
	}()

	assertDMChannel := func(phase string) {
		t.Helper()
		if _, ch, active := f.eng.ActiveTurnInfo(tp.ID, "codex"); !active || ch != store.ChannelDM {
			t.Fatalf("%s: ActiveTurnInfo=%v/%s, want active/dm", phase, active, ch)
		}
		if pub := f.eng.ActivePublicAgents(tp.ID); len(pub) != 0 {
			t.Fatalf("%s: quiet DM leaked into ActivePublicAgents: %v", phase, pub)
		}
		if !f.eng.isAgentInActiveDMTurn(tp.ID, "codex") {
			t.Fatalf("%s: expected isAgentInActiveDMTurn=true", phase)
		}
		if ok, err := f.eng.steerPublic(tp.ID, "codex", "hello", ""); ok || !errors.Is(err, errSteerNotPublicTurn) {
			t.Fatalf("%s: steerPublic got ok=%v err=%v, want errSteerNotPublicTurn", phase, ok, err)
		}
	}
	assertDMChannel("pre-dequeue")

	task, _, cancel, ok := f.eng.dequeueSlotTask(key, s)
	if !ok {
		t.Fatal("dequeueSlotTask returned false")
	}
	cancel()
	f.eng.resetSlotAfterTurn(s, task, store.StatusComplete, false)
	assertDMChannel("post-reset")
	mustNoErr(t, f.eng.StopRunning(tp.ID, "codex"))
	if !mustGetTopic(t, f.st, tp.ID).EndlessMode {
		t.Fatal("stopping quiet DM between reset and dequeue must not disable public RSI")
	}
	_, err := f.st.SetTopicEndlessMode(ctx, tp.ID, false)
	mustNoErr(t, err)
	_, err = f.eng.PingHuman(ctx, PingHumanInput{TopicID: tp.ID, FromAgentID: "claude", Reason: "需要确认"})
	mustNoErr(t, err)
	if cur := mustGetTopic(t, f.st, tp.ID); cur.Status != store.TopicNeedsReply {
		t.Fatalf("PingHuman during quiet DM must surface TopicNeedsReply, got %s", cur.Status)
	}
}

func TestQuietDMOutlivingPublicTurnPreservesSubtopicReturnAndEndless(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	newOverlapEngine := func(t *testing.T, onPublic func(req runtime.RunRequest, emit func(runtime.Event))) (*Engine, *store.Store, chan struct{}, chan struct{}) {
		t.Helper()
		dmStarted, releaseDM := make(chan struct{}), make(chan struct{})
		eng, st := setupTestEngine(t, func(rctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			if req.AgentID == "codex" && strings.Contains(req.Prompt, "dm-hold") {
				close(dmStarted)
				select {
				case <-releaseDM:
				case <-rctx.Done():
					return
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "dm-ok"})
				return
			}
			onPublic(req, emit)
		})
		return eng, st, dmStarted, releaseDM
	}

	t.Run("subtopic_return", func(t *testing.T) {
		t.Parallel()
		pubDone := make(chan struct{})
		eng, st, dmStarted, releaseDM := newOverlapEngine(t, func(req runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "public-finished"})
			if req.AgentID == "claude" && strings.Contains(req.Prompt, "work-in-sub") {
				close(pubDone)
			}
		})
		parent := mustTopicTitle(t, st, "parent-return")
		sub := mustTopic(t, st, store.Topic{
			Title: "sub-dm-overlap", IsSubtopic: true, SourceTopicID: parent.ID,
			ReturnTopicID: parent.ID, ReturnAgentID: "claude",
		})
		_, err := eng.SendPeerDM(ctx, PeerDMInput{TopicID: sub.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "dm-hold"})
		mustNoErr(t, err)
		waitSignal(t, dmStarted, "dm started")
		mustPost(t, eng, sub.ID, "@claude work-in-sub")
		waitSignal(t, pubDone, "public turn finished")
		waitUntil(t, 3*time.Second, func() bool { return !eng.isAgentActive(sub.ID, "claude") }, "claude slot drained")
		close(releaseDM)
		eng.Wait()

		if got := mustGetTopic(t, st, sub.ID); got.Status != store.TopicIdle || got.ReturnTopicID != "" {
			t.Fatalf("subtopic should settle idle and consume return hook, got status=%s returnTopic=%q", got.Status, got.ReturnTopicID)
		}
		var foundReturn bool
		for _, m := range mustMessages(t, st, parent.ID) {
			if strings.Contains(m.Content, "public-finished") {
				foundReturn = true
			}
		}
		if !foundReturn {
			t.Fatal("expected subtopic return delivered to parent after concurrent DM finished")
		}
	})

	for _, noToolPause := range []bool{false, true} {
		name := "endless_with_tools_continues"
		if noToolPause {
			name = "endless_third_no_tool_pauses"
		}
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			var leadRuns atomic.Int32
			round2Seen, round3Ready, releaseR3 := make(chan struct{}), make(chan struct{}), make(chan struct{})
			eng, st, dmStarted, releaseDM := newOverlapEngine(t, func(req runtime.RunRequest, emit func(runtime.Event)) {
				n := leadRuns.Add(1)
				if !noToolPause {
					emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t1", ToolName: "bash"})
					emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "t1", ToolName: "bash", ToolOutput: "ok"})
				} else if n == 3 {
					close(round3Ready)
					<-releaseR3
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "round-ok"})
				if !noToolPause && n == 2 {
					close(round2Seen)
				}
			})
			eng.SetEndlessTuningForTest(nil, time.Millisecond, time.Millisecond, 15)
			tp := mustTopic(t, st, store.Topic{Title: name, LeadAgentID: "claude", EndlessMode: true})
			if noToolPause {
				mustPost(t, eng, tp.ID, "@claude start-rsi")
				waitSignal(t, round3Ready, "round 3")
				_, err := eng.SendPeerDM(ctx, PeerDMInput{TopicID: tp.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "dm-hold"})
				mustNoErr(t, err)
				waitSignal(t, dmStarted, "dm started")
				close(releaseR3)
				waitUntil(t, 3*time.Second, func() bool { return !eng.isAgentActive(tp.ID, "claude") }, "round 3 drained")
				close(releaseDM)
				eng.Wait()
				if got := mustGetTopic(t, st, tp.ID); got.EndlessMode || leadRuns.Load() != 3 || got.Status != store.TopicNeedsReply {
					t.Fatalf("expected RSI paused at round 3, got runs=%d status=%s endless=%v", leadRuns.Load(), got.Status, got.EndlessMode)
				}
				return
			}
			_, err := eng.SendPeerDM(ctx, PeerDMInput{TopicID: tp.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "dm-hold"})
			mustNoErr(t, err)
			waitSignal(t, dmStarted, "dm started")
			mustPost(t, eng, tp.ID, "@claude start-rsi")
			waitUntil(t, 3*time.Second, func() bool { return leadRuns.Load() >= 1 && !eng.isAgentActive(tp.ID, "claude") }, "round 1 finished")
			close(releaseDM)
			waitSignalTimeout(t, round2Seen, 5*time.Second, "expected RSI round 2 to start after concurrent DM finished")
			eng.Cancel(tp.ID, "")
			eng.Wait()
		})
	}

	t.Run("idle_subtopic_dm_does_not_return", func(t *testing.T) {
		t.Parallel()
		eng, st := setupTestEngine(t, staticReplyHandler("dm-only"))
		parent := mustTopicTitle(t, st, "parent-idle-dm")
		sub := mustTopic(t, st, store.Topic{
			Title: "sub-idle-dm", IsSubtopic: true, SourceTopicID: parent.ID,
			ReturnTopicID: parent.ID, ReturnAgentID: "claude",
		})
		_, err := st.CreateMessage(ctx, store.Message{TopicID: sub.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent, AgentID: "claude", Content: "prior", Status: store.StatusComplete})
		mustNoErr(t, err)
		_, err = eng.SendPeerDM(ctx, PeerDMInput{TopicID: sub.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "quiet ping"})
		mustNoErr(t, err)
		eng.Wait()
		if got := mustGetTopic(t, st, sub.ID); got.ReturnTopicID != parent.ID {
			t.Fatalf("idle subtopic DM must not consume return hook, got %+v", got)
		}
	})
}

func TestCrossTopicPeerDMProjectsWorkingAndBumpsActivity(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	var startedMu sync.Mutex
	startedByContent := map[string]chan struct{}{
		"wake-idle": make(chan struct{}),
		"wake-err":  make(chan struct{}),
		"same-dm":   make(chan struct{}),
	}
	releaseByContent := map[string]chan struct{}{
		"wake-idle": make(chan struct{}),
		"wake-err":  make(chan struct{}),
		"same-dm":   make(chan struct{}),
	}
	eng, st := setupTestEngine(t, func(rctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		for _, key := range []string{"same-dm", "wake-err", "wake-idle"} {
			if strings.Contains(req.Prompt, key) {
				ch := startedByContent[key]
				startedMu.Lock()
				select {
				case <-ch:
				default:
					close(ch)
				}
				startedMu.Unlock()
				select {
				case <-releaseByContent[key]:
				case <-rctx.Done():
					return
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "reply-" + key})
				return
			}
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})

	oldIdle := mustTopicTitle(t, st, "旧空闲话题")
	oldErr := mustTopic(t, st, store.Topic{Title: "旧报错话题", Status: store.TopicError, StatusNote: "旧报错原因"})
	newer := mustTopicTitle(t, st, "最新活跃话题")
	_, err := st.CreateMessage(ctx, store.Message{TopicID: newer.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, Content: "最新公屏发言", Status: store.StatusComplete})
	mustNoErr(t, err)
	newer = mustGetTopic(t, st, newer.ID)

	globalCh, unsub := eng.Broker().Subscribe(GlobalTopicKey)
	defer unsub()

	waitTopicSSE := func(topicID string, wantStatus store.TopicStatus, wantCrossDM bool) store.Topic {
		t.Helper()
		deadline := time.After(3 * time.Second)
		for {
			select {
			case ev := <-globalCh:
				if ev.Type != "topic_updated" {
					continue
				}
				tp, ok := ev.Data.(store.Topic)
				if ok && tp.ID == topicID && tp.Status == wantStatus && tp.CrossTopicDMWorking == wantCrossDM {
					return tp
				}
			case <-deadline:
				t.Fatalf("timed out waiting for topic %s SSE status=%s crossDM=%v", topicID, wantStatus, wantCrossDM)
			}
		}
	}

	// 1. Cross-topic DM wakes an idle topic: shows working + bumps lastActivityAt to top without public leak/unread.
	_, err = eng.SendPeerDM(ctx, PeerDMInput{TopicID: oldIdle.ID, FromTopicID: newer.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "wake-idle"})
	mustNoErr(t, err)
	waitSignal(t, startedByContent["wake-idle"], "wake-idle started")

	workingEv := waitTopicSSE(oldIdle.ID, store.TopicWorking, true)
	if len(workingEv.ActiveAgentIDs) != 0 || workingEv.UnreadCount != 0 || !workingEv.LastActivityAt.After(newer.LastActivityAt) {
		t.Fatalf("unexpected working cross-topic DM event: %+v (newer.LastActivityAt=%v)", workingEv, newer.LastActivityAt)
	}

	// ListTopics + ProjectTopicViews ranks the woken topic first and marks it working.
	listed, err := st.ListTopics(ctx)
	mustNoErr(t, err)
	eng.ProjectTopicViews(listed)
	if listed[0].ID != oldIdle.ID || listed[0].Status != store.TopicWorking || !listed[0].CrossTopicDMWorking {
		t.Fatalf("expected woken topic first & working in list, got %+v", listed[0])
	}

	// Clicking the topic to mark read mid-turn preserves the projected working status.
	readTP, err := eng.MarkTopicRead(ctx, oldIdle.ID, 0)
	mustNoErr(t, err)
	if readTP.Status != store.TopicWorking || !readTP.CrossTopicDMWorking {
		t.Fatalf("MarkTopicRead must preserve cross-topic DM working projection, got %+v", readTP)
	}

	close(releaseByContent["wake-idle"])
	idleEv := waitTopicSSE(oldIdle.ID, store.TopicIdle, false)
	if idleEv.UnreadCount != 0 {
		t.Fatalf("expected 0 unread after cross-topic DM settles, got %+v", idleEv)
	}
	eng.Wait()

	// 2. Cross-topic DM waking an errored topic projects working while active and restores the persisted error afterward.
	_, err = eng.SendPeerDM(ctx, PeerDMInput{TopicID: oldErr.ID, FromTopicID: newer.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "wake-err"})
	mustNoErr(t, err)
	waitSignal(t, startedByContent["wake-err"], "wake-err started")
	_ = waitTopicSSE(oldErr.ID, store.TopicWorking, true)
	close(releaseByContent["wake-err"])
	errEv := waitTopicSSE(oldErr.ID, store.TopicError, false)
	if errEv.StatusNote != "旧报错原因" {
		t.Fatalf("expected persisted error note restored after cross-topic DM, got %+v", errEv)
	}
	eng.Wait()

	// 3. Same-topic DM keeps lastActivityAt unchanged and does not project crossTopicDmWorking.
	beforeSame := mustGetTopic(t, st, oldIdle.ID)
	_, err = eng.SendPeerDM(ctx, PeerDMInput{TopicID: oldIdle.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "same-dm"})
	mustNoErr(t, err)
	waitSignal(t, startedByContent["same-dm"], "same-dm started")
	projSame := eng.ProjectTopicView(mustGetTopic(t, st, oldIdle.ID))
	if projSame.Status != store.TopicIdle || projSame.CrossTopicDMWorking || !projSame.LastActivityAt.Equal(beforeSame.LastActivityAt) {
		t.Fatalf("same-topic DM must stay quiet and preserve lastActivityAt: got=%+v before=%v", projSame, beforeSame.LastActivityAt)
	}
	close(releaseByContent["same-dm"])
	eng.Wait()
}

func TestSummarizeToolActivity(t *testing.T) {
	t.Parallel()
	longScript := "node -e '\nconst { spawn } = require(\"child_process\");\nconst p = spawn(\"/Applications/App/dsh\", [\"--profile\", \"acp\"]);\nconsole.log(p.pid);\n'"
	cases := []struct {
		name      string
		toolName  string
		rawInput  string
		wantExact string
		wantHas   string
		wantNo    string
	}{
		{
			name:     "dedupe multiline command",
			toolName: longScript,
			rawInput: `{"CommandLine": ` + fmt.Sprintf("%q", longScript) + `}`,
			wantHas:  "node -e ' const { spawn }",
			wantNo:   ": node -e",
		},
		{
			name:     "dedupe long file path keeping basename",
			toolName: "File ../clowder-ai-win-elevate/internal/elevate/win_platform_windows.go",
			rawInput: `{"path": "../clowder-ai-win-elevate/internal/elevate/win_platform_windows.go"}`,
			wantHas:  "win_platform_windows.go",
			wantNo:   ": win_platform_windows.go",
		},
		{
			name:      "standard read tool",
			toolName:  "Read",
			rawInput:  `{"file_path": "/repo/internal/server/server.go"}`,
			wantExact: "Read: server.go",
		},
		{
			name:      "standard shell tool",
			toolName:  "run_command",
			rawInput:  `{"CommandLine": "go test ./internal/engine"}`,
			wantExact: "run_command: go test ./internal/engine",
		},
		{
			name:      "subagent role",
			toolName:  "invoke_subagent",
			rawInput:  `{"Role": "Code Reviewer"}`,
			wantExact: "子代理: Code Reviewer",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := summarizeToolActivity(tc.toolName, tc.rawInput)
			if strings.ContainsAny(got, "\r\n") {
				t.Fatalf("activity must be single-line, got %q", got)
			}
			if n := len([]rune(got)); n > maxToolActivityRunes {
				t.Fatalf("activity rune length %d > %d: %q", n, maxToolActivityRunes, got)
			}
			if tc.wantExact != "" && got != tc.wantExact {
				t.Fatalf("got %q, want %q", got, tc.wantExact)
			}
			if tc.wantHas != "" && !strings.Contains(got, tc.wantHas) {
				t.Fatalf("got %q, missing %q", got, tc.wantHas)
			}
			if tc.wantNo != "" && strings.Contains(got, tc.wantNo) {
				t.Fatalf("got %q, must not contain %q", got, tc.wantNo)
			}
		})
	}
}
