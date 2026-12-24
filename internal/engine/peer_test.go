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

func TestCrossTopicQuietDMMirrorQueuesWhenOriginatorCannotSteer(t *testing.T) {
	t.Parallel()

	claudeStarted := make(chan struct{})
	releaseClaude := make(chan struct{})

	var mu sync.Mutex
	var claudePrompts []string
	var codexTurns int
	var engRef *Engine
	var topicA, topicB store.Topic

	// setupTestEngine uses MockRunner without SteerHandler -> staticRunHandle (Steer returns ErrSteerUnsupported).
	eng, st := setupTestEngine(t, func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		switch req.AgentID {
		case "claude":
			mu.Lock()
			claudePrompts = append(claudePrompts, req.Prompt)
			turn := len(claudePrompts)
			mu.Unlock()
			if turn == 1 {
				close(claudeStarted)
				if _, err := engRef.SendPeerDM(runCtx, PeerDMInput{
					TopicID:     topicB.ID,
					FromTopicID: topicA.ID,
					FromAgentID: "claude",
					ToAgentID:   "codex",
					Content:     "请问接口返回结构定了吗？",
				}); err != nil {
					emit(runtime.Event{Kind: runtime.EventError, Err: "SendPeerDM failed: " + err.Error()})
					return
				}
				select {
				case <-releaseClaude:
				case <-runCtx.Done():
					return
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "claude 第一轮主线完成"})
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "claude 已收到跨话题回复并处理"})
		case "codex":
			mu.Lock()
			codexTurns++
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已确认，返回 topics 数组"})
		default:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		}
	})
	engRef = eng
	eng.SetCLIEnv("http://127.0.0.1:3030", "/bin/clowder", "")

	ctx := context.Background()
	topicA, _ = st.CreateTopic(ctx, store.Topic{Title: "话题A-发起方"}, nil)
	topicB, _ = st.CreateTopic(ctx, store.Topic{Title: "话题B-回复方"}, nil)

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: topicA.ID, Content: "@claude 开始主线任务"}); err != nil {
		t.Fatalf("PostUserMessage: %v", err)
	}
	<-claudeStarted

	// Codex finishes its quiet DM turn while Claude (non-steerable) is still busy;
	// mirrorQuietDMReply must queue a quiet DM follow-up onto Claude's slot.
	waitForSlotQueueLen(t, eng, topicA.ID, "claude", 1, 3*time.Second)

	close(releaseClaude)
	eng.Wait()

	mu.Lock()
	gotClaudePrompts := append([]string(nil), claudePrompts...)
	gotCodexTurns := codexTurns
	mu.Unlock()

	if len(gotClaudePrompts) != 2 {
		t.Fatalf("expected claude to run 2 turns (public + queued mirrored DM), got %d", len(gotClaudePrompts))
	}
	if !strings.Contains(gotClaudePrompts[1], "已确认，返回 topics 数组") || !strings.Contains(gotClaudePrompts[1], "跨话题私聊") {
		t.Fatalf("expected claude's queued follow-up prompt to include mirrored cross-topic reply, got:\n%s", gotClaudePrompts[1])
	}
	if gotCodexTurns != 1 {
		t.Fatalf("expected codex to run only 1 turn (no bounce-back mirror), got %d", gotCodexTurns)
	}

	msgsA, _ := st.ListMessages(ctx, topicA.ID, 0)
	var publicClaudeCount, dmInCount, dmFollowUpCount int
	for _, m := range msgsA {
		if m.Channel != store.ChannelDM && m.AgentID == "claude" {
			publicClaudeCount++
		}
		if m.Channel == store.ChannelDM && m.AgentID == "codex" && m.PeerDirection == store.PeerDirIn {
			dmInCount++
		}
		if m.Channel == store.ChannelDM && m.AgentID == "claude" && strings.Contains(m.Content, "已收到跨话题回复") {
			dmFollowUpCount++
		}
	}
	if publicClaudeCount != 1 {
		t.Fatalf("expected exactly 1 public reply from claude (follow-up stays in DM), got %d", publicClaudeCount)
	}
	if dmInCount != 1 || dmFollowUpCount != 1 {
		t.Fatalf("expected 1 mirrored DM in + 1 claude DM follow-up in Topic A, got in=%d followUp=%d msgs=%+v", dmInCount, dmFollowUpCount, msgsA)
	}

	// Topic B must remain clean: only inbound DM question + codex's outbound reply (no bounced mirror).
	msgsB, _ := st.ListMessages(ctx, topicB.ID, 0)
	if len(msgsB) != 2 {
		t.Fatalf("expected 2 DM messages in Topic B (no bounce-back), got %d: %+v", len(msgsB), msgsB)
	}
	gotB, _ := st.GetTopic(ctx, topicB.ID)
	if gotB.Status != store.TopicIdle || gotB.UnreadCount != 0 {
		t.Fatalf("expected Topic B idle with 0 unread, got status=%s unread=%d", gotB.Status, gotB.UnreadCount)
	}

	// Verify history visibility & formatting for the one-way DM follow-up message in Topic A:
	// claude sees it cleanly without a dangling arrow, while unrelated gemini never sees it.
	names := map[string]string{"claude": "Claude", "codex": "Codex", "gemini": "Gemini"}
	claudeHist := testBuildTurnPrompt(
		store.Agent{ID: "claude", DisplayName: "Claude"}, names, msgsA, nil, false,
		store.Message{ID: "next", SenderType: store.SenderUser, Content: "继续"},
		false, "", maxHistoryRunes, maxPerMsgRunes, i18n.LocaleZhCN, nil,
	).Prompt
	if !strings.Contains(claudeHist, "· 私聊 Claude ·") || strings.Contains(claudeHist, "· 私聊 Claude→") {
		t.Fatalf("expected clean DM speaker label for follow-up reply, got:\n%s", claudeHist)
	}
	geminiHist := testBuildTurnPrompt(
		store.Agent{ID: "gemini", DisplayName: "Gemini"}, names, msgsA, nil, false,
		store.Message{ID: "next", SenderType: store.SenderUser, Content: "继续"},
		false, "", maxHistoryRunes, maxPerMsgRunes, i18n.LocaleZhCN, nil,
	).Prompt
	if strings.Contains(geminiHist, "已收到跨话题回复") || strings.Contains(geminiHist, "返回 topics 数组") {
		t.Fatalf("unrelated agent must not see mirrored DM or follow-up reply:\n%s", geminiHist)
	}
}

func TestSameTopicQuietDMMirrorQueuesWhenOriginatorCannotSteer(t *testing.T) {
	t.Parallel()

	claudeStarted := make(chan struct{})
	releaseClaude := make(chan struct{})

	var mu sync.Mutex
	var claudePrompts []string
	var codexTurns int
	var engRef *Engine
	var topic store.Topic

	eng, st := setupTestEngine(t, func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		switch req.AgentID {
		case "claude":
			mu.Lock()
			claudePrompts = append(claudePrompts, req.Prompt)
			turn := len(claudePrompts)
			mu.Unlock()
			if turn == 1 {
				close(claudeStarted)
				if _, err := engRef.SendPeerDM(runCtx, PeerDMInput{
					TopicID:     topic.ID,
					FromAgentID: "claude",
					ToAgentID:   "codex",
					Content:     "同话题私聊：字段名是什么？",
				}); err != nil {
					emit(runtime.Event{Kind: runtime.EventError, Err: "SendPeerDM failed: " + err.Error()})
					return
				}
				select {
				case <-releaseClaude:
				case <-runCtx.Done():
					return
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "claude 第一轮主线完成"})
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "claude 收到同话题私聊回复"})
		case "codex":
			mu.Lock()
			codexTurns++
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "字段名叫 user_id"})
		default:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		}
	})
	engRef = eng
	eng.SetCLIEnv("http://127.0.0.1:3030", "/bin/clowder", "")

	ctx := context.Background()
	topic, _ = st.CreateTopic(ctx, store.Topic{Title: "同话题无Steer回镜排队"}, nil)

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: topic.ID, Content: "@claude 先查一下主线"}); err != nil {
		t.Fatalf("PostUserMessage: %v", err)
	}
	<-claudeStarted

	waitForSlotQueueLen(t, eng, topic.ID, "claude", 1, 3*time.Second)

	close(releaseClaude)
	eng.Wait()

	mu.Lock()
	gotClaudePrompts := append([]string(nil), claudePrompts...)
	gotCodexTurns := codexTurns
	mu.Unlock()

	if len(gotClaudePrompts) != 2 {
		t.Fatalf("expected claude to run 2 turns (public + queued same-topic DM), got %d", len(gotClaudePrompts))
	}
	if !strings.Contains(gotClaudePrompts[1], "字段名叫 user_id") {
		t.Fatalf("expected claude's queued follow-up prompt to include codex's DM reply, got:\n%s", gotClaudePrompts[1])
	}
	if gotCodexTurns != 1 {
		t.Fatalf("expected codex to run only 1 turn (no bounce-back), got %d", gotCodexTurns)
	}

	msgs, _ := st.ListMessages(ctx, topic.ID, 0)
	var publicAgentReplies int
	for _, m := range msgs {
		if m.Channel != store.ChannelDM && m.SenderType == store.SenderAgent {
			publicAgentReplies++
		}
	}
	if publicAgentReplies != 1 {
		t.Fatalf("expected exactly 1 public agent reply, got %d", publicAgentReplies)
	}
}

func TestQuietDMMirrorNoPingPongWhenBothNonSteerableActive(t *testing.T) {
	t.Parallel()

	claudeTurn1Started := make(chan struct{})
	releaseClaudeTurn1 := make(chan struct{})
	claudeDMFollowUpDone := make(chan struct{})
	codexTurn1Started := make(chan struct{})
	releaseCodexTurn1 := make(chan struct{})
	codexTurn2Started := make(chan struct{})
	releaseCodexTurn2 := make(chan struct{})

	var mu sync.Mutex
	var claudeTurns, codexTurns int
	var engRef *Engine
	var topicA, topicB store.Topic

	eng, st := setupTestEngine(t, func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		switch req.AgentID {
		case "claude":
			mu.Lock()
			claudeTurns++
			turn := claudeTurns
			mu.Unlock()
			if turn == 1 {
				close(claudeTurn1Started)
				select {
				case <-releaseClaudeTurn1:
				case <-runCtx.Done():
					return
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "claude 第一轮结束"})
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "claude 收到回复，不再回镜"})
			if turn == 2 {
				close(claudeDMFollowUpDone)
			}
		case "codex":
			mu.Lock()
			codexTurns++
			turn := codexTurns
			mu.Unlock()
			switch turn {
			case 1:
				close(codexTurn1Started)
				select {
				case <-releaseCodexTurn1:
				case <-runCtx.Done():
					return
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "codex 第一轮结束"})
			case 2:
				// Quiet DM turn answering claude while claude Turn 1 is still active.
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "codex 私聊回复结果"})
			case 3:
				// Codex starts another active turn in Topic B while claude runs its queued DM follow-up.
				close(codexTurn2Started)
				select {
				case <-releaseCodexTurn2:
				case <-runCtx.Done():
					return
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "codex 第二轮结束"})
			default:
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "unexpected-bounce"})
			}
		default:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		}
	})
	engRef = eng
	eng.SetCLIEnv("http://127.0.0.1:3030", "/bin/clowder", "")

	ctx := context.Background()
	topicA, _ = st.CreateTopic(ctx, store.Topic{Title: "双向无Steer-A"}, nil)
	topicB, _ = st.CreateTopic(ctx, store.Topic{Title: "双向无Steer-B"}, nil)

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: topicA.ID, Content: "@claude 启动A"}); err != nil {
		t.Fatal(err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: topicB.ID, Content: "@codex 启动B"}); err != nil {
		t.Fatal(err)
	}
	<-claudeTurn1Started
	<-codexTurn1Started

	// Claude sends cross-topic DM to busy non-steerable Codex -> queued behind Codex Turn 1.
	res, err := engRef.SendPeerDM(ctx, PeerDMInput{
		TopicID:     topicB.ID,
		FromTopicID: topicA.ID,
		FromAgentID: "claude",
		ToAgentID:   "codex",
		Content:     "查一下 B 进展",
	})
	if err != nil || res.Delivered != "queued" {
		t.Fatalf("expected queued DM to busy non-steerable codex, res=%+v err=%v", res, err)
	}

	// Release Codex Turn 1 so Codex runs its DM turn (Turn 2) and mirrors reply onto Claude's queue.
	close(releaseCodexTurn1)
	waitForSlotQueueLen(t, eng, topicA.ID, "claude", 1, 3*time.Second)

	// Make Codex active again in Topic B BEFORE releasing Claude so we prove Claude's
	// mirrored DM follow-up does NOT mirror/enqueue back onto an active Codex!
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: topicB.ID, Content: "@codex 再跑一轮"}); err != nil {
		t.Fatal(err)
	}
	<-codexTurn2Started

	close(releaseClaudeTurn1)
	<-claudeDMFollowUpDone
	// Wait briefly for Claude's follow-up finalize to finish while Codex is still active.
	waitForSlotIdle(t, eng, topicA.ID, "claude", 3*time.Second)

	close(releaseCodexTurn2)
	eng.Wait()

	mu.Lock()
	gotClaudeTurns := claudeTurns
	gotCodexTurns := codexTurns
	mu.Unlock()

	if gotClaudeTurns != 2 {
		t.Fatalf("expected exactly 2 claude turns (no ping-pong), got %d", gotClaudeTurns)
	}
	if gotCodexTurns != 3 {
		t.Fatalf("expected exactly 3 codex turns (no bounced DM follow-up), got %d", gotCodexTurns)
	}

	msgsB, _ := st.ListMessages(ctx, topicB.ID, 0)
	for _, m := range msgsB {
		if m.Channel == store.ChannelDM && strings.Contains(m.Content, "不再回镜") {
			t.Fatalf("claude's mirrored follow-up must not bounce back into Topic B: %+v", m)
		}
	}
}

func TestCrossTopicQuietDMMirrorSkipsDuplicateWhenExplicitPeerSendUsed(t *testing.T) {
	t.Parallel()

	claudeStarted := make(chan struct{})
	releaseClaude := make(chan struct{})

	var mu sync.Mutex
	var claudePrompts []string
	var engRef *Engine
	var topicA, topicB store.Topic

	eng, st := setupTestEngine(t, func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		switch req.AgentID {
		case "claude":
			mu.Lock()
			claudePrompts = append(claudePrompts, req.Prompt)
			turn := len(claudePrompts)
			mu.Unlock()
			if turn == 1 {
				close(claudeStarted)
				if _, err := engRef.SendPeerDM(runCtx, PeerDMInput{
					TopicID:     topicB.ID,
					FromTopicID: topicA.ID,
					FromAgentID: "claude",
					ToAgentID:   "codex",
					Content:     "请显式回传结果",
				}); err != nil {
					emit(runtime.Event{Kind: runtime.EventError, Err: "SendPeerDM failed: " + err.Error()})
					return
				}
				select {
				case <-releaseClaude:
				case <-runCtx.Done():
					return
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "claude 第一轮完成"})
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "claude 收到显式回传"})
		case "codex":
			// Codex explicitly replies via peer send AND emits closing plain text.
			if _, err := engRef.SendPeerDM(runCtx, PeerDMInput{
				TopicID:     topicA.ID,
				FromTopicID: topicB.ID,
				FromAgentID: "codex",
				ToAgentID:   "claude",
				Content:     "显式回传结果：ok",
			}); err != nil {
				emit(runtime.Event{Kind: runtime.EventError, Err: "explicit reply failed: " + err.Error()})
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已显式回复，无需重复回镜"})
		default:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		}
	})
	engRef = eng
	eng.SetCLIEnv("http://127.0.0.1:3030", "/bin/clowder", "")

	ctx := context.Background()
	topicA, _ = st.CreateTopic(ctx, store.Topic{Title: "显式回传去重-A"}, nil)
	topicB, _ = st.CreateTopic(ctx, store.Topic{Title: "显式回传去重-B"}, nil)

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: topicA.ID, Content: "@claude 开始"}); err != nil {
		t.Fatal(err)
	}
	<-claudeStarted

	// Wait until Codex finishes its DM turn in Topic B (so both explicit SendPeerDM and mirrorQuietDMReply have run).
	waitForSlotQueueLen(t, eng, topicA.ID, "claude", 1, 3*time.Second)
	waitForSlotIdle(t, eng, topicB.ID, "codex", 3*time.Second)

	close(releaseClaude)
	eng.Wait()

	mu.Lock()
	gotClaudePrompts := append([]string(nil), claudePrompts...)
	mu.Unlock()

	if len(gotClaudePrompts) != 2 {
		t.Fatalf("expected exactly 2 claude turns (no duplicate mirror enqueue after explicit peer send), got %d", len(gotClaudePrompts))
	}
	if !strings.Contains(gotClaudePrompts[1], "显式回传结果：ok") {
		t.Fatalf("expected claude follow-up to carry explicit peer send content, got:\n%s", gotClaudePrompts[1])
	}

	msgsA, _ := st.ListMessages(ctx, topicA.ID, 0)
	var inboundCount int
	for _, m := range msgsA {
		if m.Channel == store.ChannelDM && m.PeerDirection == store.PeerDirIn {
			inboundCount++
		}
	}
	if inboundCount != 1 {
		t.Fatalf("expected exactly 1 inbound cross-topic DM in Topic A, got %d: %+v", inboundCount, msgsA)
	}
}

func waitForSlotQueueLen(t *testing.T, eng *Engine, topicID, agentID string, want int, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	key := slotKey{topicID: topicID, agentID: agentID}
	for time.Now().Before(deadline) {
		eng.mu.Lock()
		s := eng.slots[key]
		n := 0
		if s != nil {
			n = len(s.queue)
		}
		eng.mu.Unlock()
		if n >= want {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for slot (%s, %s) queue len >= %d", topicID, agentID, want)
}

func waitForSlotIdle(t *testing.T, eng *Engine, topicID, agentID string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if !eng.isAgentActive(topicID, agentID) {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for slot (%s, %s) to become idle", topicID, agentID)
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
