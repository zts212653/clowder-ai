package engine

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestSameTopicDMHandoffWakesIdleSenderInPublic(t *testing.T) {
	t.Parallel()

	var mu sync.Mutex
	var claudePrompt string
	var dmPrompt string
	var handoffErr error
	var eng *Engine

	eng, st := setupTestEngine(t, func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "codex" {
			mu.Lock()
			dmPrompt = req.Prompt
			mu.Unlock()
			_, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
				TopicID:     req.Env["CLOWDER_TOPIC_ID"],
				FromAgentID: "codex",
				Targets:     []string{"claude"},
				Goal:        "已查完接口差异，请汇总后向人类汇报",
			})
			mu.Lock()
			handoffErr = err
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已完成排查：A 接口缺字段 x"})
			return
		}
		if req.AgentID == "claude" {
			mu.Lock()
			claudePrompt = req.Prompt
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "公屏汇总：Codex 已确认 A 接口缺字段 x"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	eng.SetCLIEnv("http://127.0.0.1:3030", "/bin/clowder", "")

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "同话题私聊交接回公屏"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	res, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID:     tp.ID,
		FromAgentID: "claude",
		ToAgentID:   "codex",
		Content:     "请帮忙排查一下 A 接口缺字段问题",
	})
	if err != nil {
		t.Fatalf("SendPeerDM: %v", err)
	}
	if res.Delivered != "woken" {
		t.Fatalf("expected woken for idle codex, got %q", res.Delivered)
	}
	eng.Wait()

	mu.Lock()
	gotErr := handoffErr
	gotDMPrompt := dmPrompt
	gotClaudePrompt := claudePrompt
	mu.Unlock()

	if gotErr != nil {
		t.Fatalf("expected same-topic DM QueueHandoff to succeed, got error: %v", gotErr)
	}
	if !strings.Contains(gotDMPrompt, "显式调用 `handoff") {
		t.Fatalf("expected same-topic DM prompt to explain explicit handoff option, got:\n%s", gotDMPrompt)
	}
	if !strings.Contains(gotClaudePrompt, "[明确交接目标] 已查完接口差异，请汇总后向人类汇报") {
		t.Fatalf("expected claude public prompt to contain handoff goal, got:\n%s", gotClaudePrompt)
	}
	if !strings.Contains(gotClaudePrompt, "私聊交接") {
		t.Fatalf("expected claude public prompt to label trigger as DM handoff, got:\n%s", gotClaudePrompt)
	}
	if strings.Contains(gotClaudePrompt, "[私聊回复说明]") {
		t.Fatalf("public turn woken from DM handoff must NOT contain DM-only reply note:\n%s", gotClaudePrompt)
	}
	if !strings.Contains(gotClaudePrompt, "[当前身份]") {
		t.Fatalf("public turn woken from DM handoff should include public identity anchor:\n%s", gotClaudePrompt)
	}

	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	var codexDM *store.Message
	var claudePub *store.Message
	for i := range msgs {
		m := &msgs[i]
		if m.AgentID == "codex" && m.Channel == store.ChannelDM {
			codexDM = m
		}
		if m.AgentID == "claude" && m.Channel == store.ChannelPublic {
			claudePub = m
		}
	}
	if codexDM == nil || codexDM.Action == nil || codexDM.Action.Action != "handoff" {
		t.Fatalf("expected codex DM reply with persisted handoff action, got %+v", codexDM)
	}
	if claudePub == nil || !strings.Contains(claudePub.Content, "公屏汇总") {
		t.Fatalf("expected claude to reply in public channel after DM handoff, msgs=%+v", msgs)
	}
}

func TestSameTopicDMHandoffQueuesWhenSenderBusyWithoutDuplicateSteer(t *testing.T) {
	t.Parallel()

	claudeStarted := make(chan struct{})
	codexDone := make(chan struct{})
	releaseClaude := make(chan struct{})

	var mu sync.Mutex
	var claudeTurns int
	var claudeSteers []string
	var eng *Engine

	eng, st := setupSteerTestEngine(t, func(runCtx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		switch req.AgentID {
		case "claude":
			mu.Lock()
			claudeTurns++
			turn := claudeTurns
			mu.Unlock()
			if turn == 1 {
				close(claudeStarted)
				for {
					select {
					case s := <-steerCh:
						mu.Lock()
						claudeSteers = append(claudeSteers, s)
						mu.Unlock()
					case <-releaseClaude:
						emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "claude 第一轮公屏回复"})
						return
					case <-runCtx.Done():
						return
					}
				}
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "claude 接棒公屏收尾"})
		case "codex":
			if _, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
				TopicID:     req.Env["CLOWDER_TOPIC_ID"],
				FromAgentID: "codex",
				Targets:     []string{"claude"},
				Goal:        "请在我完成后接回公屏",
			}); err != nil {
				t.Errorf("QueueHandoff in same-topic DM: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "codex 私聊活已干完"})
			close(codexDone)
		default:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		}
	})
	eng.SetCLIEnv("http://127.0.0.1:3030", "/bin/clowder", "")

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "发起方忙碌时私聊交接排队"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 先跑主线"}); err != nil {
		t.Fatal(err)
	}
	<-claudeStarted

	if _, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID:     tp.ID,
		FromAgentID: "claude",
		ToAgentID:   "codex",
		Content:     "顺手补查一下配置",
	}); err != nil {
		t.Fatalf("SendPeerDM: %v", err)
	}
	<-codexDone
	// Allow codex finalize to enqueue claude's handoff before releasing claude turn 1.
	time.Sleep(80 * time.Millisecond)
	close(releaseClaude)
	eng.Wait()

	mu.Lock()
	gotTurns := claudeTurns
	gotSteers := append([]string(nil), claudeSteers...)
	mu.Unlock()

	if len(gotSteers) != 0 {
		t.Fatalf("expected no duplicate DM steer when DM already handed off to sender, got steers=%v", gotSteers)
	}
	if gotTurns != 2 {
		t.Fatalf("expected claude to run 2 public turns (initial + queued DM handoff), got %d", gotTurns)
	}

	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	foundSecondPublic := false
	for _, m := range msgs {
		if m.AgentID == "claude" && m.Channel == store.ChannelPublic && strings.Contains(m.Content, "接棒公屏收尾") {
			foundSecondPublic = true
		}
	}
	if !foundSecondPublic {
		t.Fatalf("expected queued DM handoff to produce second public reply from claude, msgs=%+v", msgs)
	}
}

func TestSameTopicDMWithoutHandoffStaysQuietWhenSenderIdle(t *testing.T) {
	t.Parallel()

	var mu sync.Mutex
	var claudeRuns int
	eng, st := setupTestEngine(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "claude" {
			mu.Lock()
			claudeRuns++
			mu.Unlock()
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "私聊简短回复：字段名叫 user_id"})
	})
	eng.SetCLIEnv("http://127.0.0.1:3030", "/bin/clowder", "")

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "普通私聊保持静默"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID:     tp.ID,
		FromAgentID: "claude",
		ToAgentID:   "codex",
		Content:     "字段名是什么？",
	}); err != nil {
		t.Fatalf("SendPeerDM: %v", err)
	}
	eng.Wait()

	mu.Lock()
	gotClaudeRuns := claudeRuns
	mu.Unlock()
	if gotClaudeRuns != 0 {
		t.Fatalf("expected idle sender not to be woken by plain DM reply, got %d runs", gotClaudeRuns)
	}
	gotTopic, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotTopic.Status != store.TopicIdle || gotTopic.UnreadCount != 0 {
		t.Fatalf("expected topic idle & 0 unread after plain DM, got status=%s unread=%d", gotTopic.Status, gotTopic.UnreadCount)
	}
	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	for _, m := range msgs {
		if m.Channel != store.ChannelDM {
			t.Fatalf("expected all messages to remain in DM channel, got %+v", m)
		}
	}
}

func TestSameTopicDMHandoffToThirdAgentStillSteersBusySender(t *testing.T) {
	t.Parallel()

	claudeStarted := make(chan struct{})
	steeredCh := make(chan string, 1)
	releaseClaude := make(chan struct{})

	var eng *Engine
	eng, st := setupSteerTestEngine(t, func(runCtx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		switch req.AgentID {
		case "claude":
			close(claudeStarted)
			select {
			case s := <-steerCh:
				steeredCh <- s
			case <-time.After(3 * time.Second):
			case <-runCtx.Done():
				return
			}
			<-releaseClaude
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "claude 已收到通知"})
		case "codex":
			if _, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
				TopicID:     req.Env["CLOWDER_TOPIC_ID"],
				FromAgentID: "codex",
				Targets:     []string{"gemini"},
				Goal:        "请接力跑前端验证",
			}); err != nil {
				t.Errorf("QueueHandoff to third agent: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "codex 后端部分完成，已转交 gemini"})
		case "gemini":
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "gemini 公屏完成前端验证"})
		default:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		}
	})
	eng.SetCLIEnv("http://127.0.0.1:3030", "/bin/clowder", "")

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "私聊交接给第三成员"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 统筹推进"}); err != nil {
		t.Fatal(err)
	}
	<-claudeStarted

	if _, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID:     tp.ID,
		FromAgentID: "claude",
		ToAgentID:   "codex",
		Content:     "检查完直接转给 gemini 验证",
	}); err != nil {
		t.Fatal(err)
	}

	select {
	case s := <-steeredCh:
		if !strings.Contains(s, "同伴私聊回复") || !strings.Contains(s, "已转交 gemini") {
			t.Fatalf("unexpected steer content to busy sender: %q", s)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for busy sender to receive DM reply steer")
	}

	close(releaseClaude)
	eng.Wait()

	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	foundGeminiPublic := false
	for _, m := range msgs {
		if m.AgentID == "gemini" && m.Channel == store.ChannelPublic && m.Status == store.StatusComplete && strings.TrimSpace(m.Content) != "" {
			foundGeminiPublic = true
		}
	}
	if !foundGeminiPublic {
		t.Fatalf("expected gemini to be woken in public channel, msgs=%+v", msgs)
	}
}

func TestCrossTopicDMHandoffStillRejectedWithGuidance(t *testing.T) {
	t.Parallel()

	var mu sync.Mutex
	var gotErr error
	var eng *Engine

	eng, st := setupTestEngine(t, func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "codex" {
			_, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
				TopicID:     req.Env["CLOWDER_TOPIC_ID"],
				FromAgentID: "codex",
				Targets:     []string{"claude"},
				Goal:        "尝试跨话题触发公屏交接",
			})
			mu.Lock()
			gotErr = err
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已通过私聊回复接口字段"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	eng.SetCLIEnv("http://127.0.0.1:3030", "/bin/clowder", "")

	ctx := context.Background()
	topicA, err := st.CreateTopic(ctx, store.Topic{Title: "来源话题A"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	topicB, err := st.CreateTopic(ctx, store.Topic{Title: "目标话题B"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID:     topicB.ID,
		FromTopicID: topicA.ID,
		FromAgentID: "claude",
		ToAgentID:   "codex",
		Content:     "请问字段定好了吗？",
	}); err != nil {
		t.Fatalf("SendPeerDM cross-topic: %v", err)
	}
	eng.Wait()

	mu.Lock()
	errVal := gotErr
	mu.Unlock()
	if errVal == nil {
		t.Fatal("expected cross-topic DM QueueHandoff to be rejected")
	}
	if !strings.Contains(errVal.Error(), "peer send --topic") {
		t.Fatalf("expected rejection error to guide peer send --topic, got: %v", errVal)
	}
	if strings.Contains(errVal.Error(), "回到主对话") {
		t.Fatalf("rejection error should not contain dead-end '回到主对话' hint, got: %v", errVal)
	}

	msgsB, _ := st.ListMessages(ctx, topicB.ID, 0)
	for _, m := range msgsB {
		if m.Channel != store.ChannelDM {
			t.Fatalf("cross-topic DM rejection must not pollute topic B public timeline, got %+v", m)
		}
	}
}
