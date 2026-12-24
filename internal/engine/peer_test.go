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
	codexPrompt := testBuildTurnPrompt(
		store.Agent{ID: "codex", DisplayName: "Codex"},
		map[string]string{"claude": "Claude", "codex": "Codex"},
		msgsA,
		nil,
		true,
		store.Message{ID: "new", SenderType: store.SenderUser, Content: "继续"},
		false,
		"",
		maxHistoryRunes,
		maxPerMsgRunes,
		i18n.LocaleZhCN,
		nil,
	).Prompt
	if strings.Contains(codexPrompt, "/api/v1/peers") {
		t.Fatalf("unrelated agent in Topic A saw outbound cross-topic DM: %s", codexPrompt)
	}
	// Whereas claude in Topic A SHOULD see its own outbound cross-topic DM in history.
	claudePrompt := testBuildTurnPrompt(
		store.Agent{ID: "claude", DisplayName: "Claude"},
		map[string]string{"claude": "Claude", "codex": "Codex"},
		msgsA,
		nil,
		true,
		store.Message{ID: "new", SenderType: store.SenderUser, Content: "继续"},
		false,
		"",
		maxHistoryRunes,
		maxPerMsgRunes,
		i18n.LocaleZhCN,
		nil,
	).Prompt
	if !strings.Contains(claudePrompt, "跨话题私聊") || !strings.Contains(claudePrompt, "/api/v1/peers") {
		t.Fatalf("sender in Topic A should see its own cross-topic DM in history: %s", claudePrompt)
	}
}

func TestCrossTopicPeerDMWakesIdleAndMirrorsReplyQuietly(t *testing.T) {
	t.Parallel()
	eng, st := setupTestEngine(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if strings.Contains(req.Prompt, "跨话题私聊") {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已定好，返回 topics 数组"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
	})
	eng.SetCLIEnv("http://127.0.0.1:3030", "/bin/clowder", "")

	ctx := context.Background()
	topicA, _ := st.CreateTopic(ctx, store.Topic{Title: "话题A"}, nil)
	topicB, _ := st.CreateTopic(ctx, store.Topic{Title: "话题B"}, nil)

	res, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID:     topicB.ID,
		FromTopicID: topicA.ID,
		FromAgentID: "claude",
		ToAgentID:   "codex",
		Content:     "你们接口返回结构定了吗？",
	})
	if err != nil {
		t.Fatalf("SendPeerDM: %v", err)
	}
	if res.Delivered != "woken" {
		t.Fatalf("expected woken for idle recipient, got %s", res.Delivered)
	}
	eng.Wait()

	// Topic B stays idle with zero unread count (quiet DM never pollutes public timeline or needs_reply).
	gotB, err := st.GetTopic(ctx, topicB.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotB.Status != store.TopicIdle || gotB.UnreadCount != 0 {
		t.Fatalf("expected Topic B idle & 0 unread after quiet DM, got status=%s unread=%d", gotB.Status, gotB.UnreadCount)
	}

	// Topic A should contain both outbound question and inbound mirrored reply in ChannelDM.
	msgsA, _ := st.ListMessages(ctx, topicA.ID, 0)
	if len(msgsA) != 2 {
		t.Fatalf("expected 2 DM records in Topic A (out + mirrored in), got %d: %+v", len(msgsA), msgsA)
	}
	if msgsA[0].PeerDirection != store.PeerDirOut || msgsA[1].PeerDirection != store.PeerDirIn {
		t.Fatalf("unexpected directions in Topic A: %+v", msgsA)
	}
	if !strings.Contains(msgsA[1].Content, "返回 topics 数组") {
		t.Fatalf("expected mirrored reply content in Topic A, got %q", msgsA[1].Content)
	}

	// Topic B should contain inbound question and outbound reply, all in ChannelDM.
	msgsB, _ := st.ListMessages(ctx, topicB.ID, 0)
	if len(msgsB) != 2 {
		t.Fatalf("expected 2 DM records in Topic B, got %d", len(msgsB))
	}
	for _, m := range msgsB {
		if m.Channel != store.ChannelDM {
			t.Fatalf("expected only DM channel in Topic B, got %s", m.Channel)
		}
	}
	if msgsB[1].PeerDirection != store.PeerDirOut || msgsB[1].PeerTopicID != topicA.ID {
		t.Fatalf("expected Topic B reply marked outbound to Topic A, got %+v", msgsB[1])
	}
}

func TestSameProjectConcurrentHintAndPeerTopicOrdering(t *testing.T) {
	t.Parallel()
	startedB := make(chan struct{})
	releaseB := make(chan struct{})
	var onceB sync.Once

	promptCh := make(chan string, 4)

	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, _ <-chan string, emit func(runtime.Event)) {
		if strings.Contains(req.Prompt, "hold-topic-b") {
			emit(runtime.Event{
				Kind:      runtime.EventToolUse,
				ToolUseID: "t1",
				ToolName:  "Bash",
				ToolInput: `{"command":"go test ./..."}`,
			})
			onceB.Do(func() { close(startedB) })
			select {
			case <-releaseB:
			case <-ctx.Done():
			}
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

	// Start Topic B running.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: topicB.ID, Content: "@codex hold-topic-b"}); err != nil {
		t.Fatal(err)
	}
	<-startedB
	waitForTopicSSEEvent(t, evCh, "tool_event", 3*time.Second)

	// ListPeerTopics from Topic A's perspective: B (same+active) must rank before C (same+idle) and D (other+idle).
	list, err := eng.ListPeerTopics(ctx, ListPeerTopicsOptions{CurrentTopicID: topicA.ID})
	if err != nil {
		t.Fatalf("ListPeerTopics: %v", err)
	}
	if len(list) != 3 {
		t.Fatalf("expected 3 sibling topics (excluding A), got %d", len(list))
	}
	if list[0].TopicID != topicB.ID || !list[0].SameProject || len(list[0].ActiveAgents) != 1 {
		t.Fatalf("expected topic B ranked first (sameProject+active), got %+v", list[0])
	}
	if list[1].TopicID != topicC.ID || !list[1].SameProject {
		t.Fatalf("expected topic C ranked second (sameProject+idle), got %+v", list[1])
	}
	if list[2].TopicID != topicD.ID || list[2].SameProject {
		t.Fatalf("expected topic D ranked third (other+idle), got %+v", list[2])
	}

	// Active-only filter should return only Topic B.
	activeOnly, err := eng.ListPeerTopics(ctx, ListPeerTopicsOptions{CurrentTopicID: topicA.ID, OnlyActive: true})
	if err != nil || len(activeOnly) != 1 || activeOnly[0].TopicID != topicB.ID {
		t.Fatalf("expected only topic B for OnlyActive, got %+v (err=%v)", activeOnly, err)
	}

	// Trigger Topic A (same project as active B): prompt MUST include concurrent peer hint!
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: topicA.ID, Content: "@claude 开始干活"}); err != nil {
		t.Fatal(err)
	}
	select {
	case pA := <-promptCh:
		if !strings.Contains(pA, "[同项目并发提醒]") || !strings.Contains(pA, topicB.ID) || !strings.Contains(pA, "go test") {
			t.Fatalf("expected same-project concurrent hint in Topic A prompt, got:\n%s", pA)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for Topic A prompt")
	}

	// Trigger Topic D (different project from active B): prompt must NOT include concurrent peer hint!
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: topicD.ID, Content: "@claude 异仓干活"}); err != nil {
		t.Fatal(err)
	}
	select {
	case pD := <-promptCh:
		if strings.Contains(pD, "[同项目并发提醒]") {
			t.Fatalf("did not expect same-project concurrent hint in unrelated project Topic D, got:\n%s", pD)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for Topic D prompt")
	}

	close(releaseB)
	eng.Wait()
}

func TestCrossTopicPeerDMUnboundedHops(t *testing.T) {
	t.Parallel()
	eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})

	ctx := context.Background()
	topicA, _ := st.CreateTopic(ctx, store.Topic{Title: "A"}, nil)
	topicB, _ := st.CreateTopic(ctx, store.Topic{Title: "B"}, nil)

	// Simulate sender slot in Topic A already at a high hopDepth; cross-topic DM must still succeed.
	eng.mu.Lock()
	eng.slots[slotKey{topicID: topicA.ID, agentID: "claude"}] = &agentSlot{
		busy:     true,
		hopDepth: 10,
	}
	eng.mu.Unlock()
	defer func() {
		eng.mu.Lock()
		delete(eng.slots, slotKey{topicID: topicA.ID, agentID: "claude"})
		eng.mu.Unlock()
	}()

	res, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID:     topicB.ID,
		FromTopicID: topicA.ID,
		FromAgentID: "claude",
		ToAgentID:   "codex",
		Content:     "继续跨话题沟通",
	})
	if err != nil || !res.CrossTopic {
		t.Fatalf("expected unbounded cross-topic DM to succeed, res=%+v err=%v", res, err)
	}
	eng.Wait()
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
