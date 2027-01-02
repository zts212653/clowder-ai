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
	var claudePrompt, dmPrompt string
	var handoffErr error

	eng, st := setupEngineWithSelf(t, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		switch req.AgentID {
		case "codex":
			mu.Lock()
			dmPrompt = req.Prompt
			mu.Unlock()
			_, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
				TopicID: req.Env["CLOWDER_TOPIC_ID"], FromAgentID: "codex", Targets: []string{"claude"},
				Goal: "已查完接口差异，请汇总后向人类汇报",
			})
			mu.Lock()
			handoffErr = err
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已完成排查：A 接口缺字段 x"})
		case "claude":
			mu.Lock()
			claudePrompt = req.Prompt
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "公屏汇总：Codex 已确认 A 接口缺字段 x"})
		default:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		}
	})
	eng.SetCLIEnv("http://127.0.0.1:3030", "/bin/clowder", "")

	tp := mustTopicTitle(t, st, "同话题私聊交接回公屏")
	res, err := eng.SendPeerDM(context.Background(), PeerDMInput{
		TopicID: tp.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "请帮忙排查一下 A 接口缺字段问题",
	})
	if err != nil || res.Delivered != "woken" {
		t.Fatalf("SendPeerDM: res=%+v err=%v", res, err)
	}
	eng.Wait()

	mu.Lock()
	gotErr, gotDMPrompt, gotClaudePrompt := handoffErr, dmPrompt, claudePrompt
	mu.Unlock()
	if gotErr != nil {
		t.Fatalf("expected same-topic DM QueueHandoff to succeed, got error: %v", gotErr)
	}
	if !strings.Contains(gotDMPrompt, "显式调用 `handoff") {
		t.Fatalf("expected same-topic DM prompt to explain explicit handoff option, got:\n%s", gotDMPrompt)
	}
	if !strings.Contains(gotClaudePrompt, "[明确交接目标] 已查完接口差异，请汇总后向人类汇报") ||
		!strings.Contains(gotClaudePrompt, "私聊交接") ||
		strings.Contains(gotClaudePrompt, "[私聊回复说明]") ||
		!strings.Contains(gotClaudePrompt, "[当前身份]") {
		t.Fatalf("unexpected claude public prompt:\n%s", gotClaudePrompt)
	}

	var codexDM, claudePub *store.Message
	msgs := mustMessages(t, st, tp.ID)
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
	claudeStarted, codexDone, releaseClaude := make(chan struct{}), make(chan struct{}), make(chan struct{})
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
				TopicID: req.Env["CLOWDER_TOPIC_ID"], FromAgentID: "codex", Targets: []string{"claude"}, Goal: "请在我完成后接回公屏",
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

	tp := mustTopicTitle(t, st, "发起方忙碌时私聊交接排队")
	mustPost(t, eng, tp.ID, "@claude 先跑主线")
	<-claudeStarted

	if _, err := eng.SendPeerDM(context.Background(), PeerDMInput{
		TopicID: tp.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "顺手补查一下配置",
	}); err != nil {
		t.Fatalf("SendPeerDM: %v", err)
	}
	<-codexDone
	waitUntil(t, 5*time.Second, func() bool {
		qs, qErr := st.GetTopicQueueState(context.Background(), tp.ID)
		return qErr == nil && len(qs.Items) >= 1
	}, "timed out waiting for DM handoff to enqueue while claude is busy")
	close(releaseClaude)
	eng.Wait()

	mu.Lock()
	gotTurns, gotSteers := claudeTurns, append([]string(nil), claudeSteers...)
	mu.Unlock()
	if len(gotSteers) != 0 || gotTurns != 2 {
		t.Fatalf("expected 0 duplicate steers and 2 public turns, got steers=%v turns=%d", gotSteers, gotTurns)
	}

	foundSecondPublic := false
	for _, m := range mustMessages(t, st, tp.ID) {
		if m.AgentID == "claude" && m.Channel == store.ChannelPublic && strings.Contains(m.Content, "接棒公屏收尾") {
			foundSecondPublic = true
		}
	}
	if !foundSecondPublic {
		t.Fatalf("expected queued DM handoff to produce second public reply from claude")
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

	tp := mustTopicTitle(t, st, "普通私聊保持静默")
	if _, err := eng.SendPeerDM(context.Background(), PeerDMInput{
		TopicID: tp.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "字段名是什么？",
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
	if gotTopic := mustGetTopic(t, st, tp.ID); gotTopic.Status != store.TopicIdle || gotTopic.UnreadCount != 0 {
		t.Fatalf("expected topic idle & 0 unread after plain DM, got status=%s unread=%d", gotTopic.Status, gotTopic.UnreadCount)
	}
	for _, m := range mustMessages(t, st, tp.ID) {
		if m.Channel != store.ChannelDM {
			t.Fatalf("expected all messages to remain in DM channel, got %+v", m)
		}
	}
}

func TestSameTopicDMHandoffToThirdAgentStillSteersBusySender(t *testing.T) {
	t.Parallel()
	claudeStarted, releaseClaude := make(chan struct{}), make(chan struct{})
	steeredCh := make(chan string, 1)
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
				TopicID: req.Env["CLOWDER_TOPIC_ID"], FromAgentID: "codex", Targets: []string{"gemini"}, Goal: "请接力跑前端验证",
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

	tp := mustTopicTitle(t, st, "私聊交接给第三成员")
	mustPost(t, eng, tp.ID, "@claude 统筹推进")
	<-claudeStarted

	if _, err := eng.SendPeerDM(context.Background(), PeerDMInput{
		TopicID: tp.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "检查完直接转给 gemini 验证",
	}); err != nil {
		t.Fatal(err)
	}

	if s := waitSignal(t, steeredCh, "timed out waiting for busy sender to receive DM reply steer"); !strings.Contains(s, "同伴私聊回复") || !strings.Contains(s, "已转交 gemini") {
		t.Fatalf("unexpected steer content to busy sender: %q", s)
	}
	close(releaseClaude)
	eng.Wait()

	foundGeminiPublic := false
	for _, m := range mustMessages(t, st, tp.ID) {
		if m.AgentID == "gemini" && m.Channel == store.ChannelPublic && m.Status == store.StatusComplete && strings.TrimSpace(m.Content) != "" {
			foundGeminiPublic = true
		}
	}
	if !foundGeminiPublic {
		t.Fatalf("expected gemini to be woken in public channel")
	}
}

func TestCrossTopicDMHandoffStillRejectedWithGuidance(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var gotErr error

	eng, st := setupEngineWithSelf(t, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "codex" {
			_, err := eng.QueueHandoff(runCtx, QueueHandoffInput{
				TopicID: req.Env["CLOWDER_TOPIC_ID"], FromAgentID: "codex", Targets: []string{"claude"}, Goal: "尝试跨话题触发公屏交接",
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

	topicA := mustTopicTitle(t, st, "来源话题A")
	topicB := mustTopicTitle(t, st, "目标话题B")

	if _, err := eng.SendPeerDM(context.Background(), PeerDMInput{
		TopicID: topicB.ID, FromTopicID: topicA.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "请问字段定好了吗？",
	}); err != nil {
		t.Fatalf("SendPeerDM cross-topic: %v", err)
	}
	eng.Wait()

	mu.Lock()
	errVal := gotErr
	mu.Unlock()
	if errVal == nil || !strings.Contains(errVal.Error(), "peer send --topic") || strings.Contains(errVal.Error(), "回到主对话") {
		t.Fatalf("unexpected cross-topic DM rejection error: %v", errVal)
	}
	for _, m := range mustMessages(t, st, topicB.ID) {
		if m.Channel != store.ChannelDM {
			t.Fatalf("cross-topic DM rejection must not pollute topic B public timeline, got %+v", m)
		}
	}
}

func TestPlannedRestartQuietDM(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"same", "cross", "one-way", "missing", "superseded", "wrong-agent", "public", "queued"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			ctx := context.Background()
			eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "resumed"})
			})
			tp := mustTopicTitle(t, st, "dm")
			src := store.Message{TopicID: tp.ID, Channel: store.ChannelDM, SenderType: store.SenderAgent, AgentID: "codex", RecipientAgentID: "claude", Status: store.StatusInterrupted}
			switch mode {
			case "cross":
				peer := mustTopicTitle(t, st, "peer")
				src.PeerTopicID, src.PeerTopicTitle, src.PeerDirection = peer.ID, peer.Title, store.PeerDirOut
			case "one-way":
				src.RecipientAgentID = ""
			case "wrong-agent":
				src.AgentID = "claude"
			case "public":
				src.Channel = store.ChannelPublic
			}
			if mode == "queued" {
				src.AgentID, src.RecipientAgentID, src.Status = "claude", "codex", store.StatusComplete
			}
			if mode != "missing" {
				var err error
				src, err = st.CreateMessage(ctx, src)
				mustNoErr(t, err)
			}
			if mode == "superseded" {
				_, err := st.CreateMessage(ctx, store.Message{TopicID: tp.ID, Channel: store.ChannelDM, SenderType: store.SenderAgent, AgentID: "claude", RecipientAgentID: "codex", Status: store.StatusComplete})
				mustNoErr(t, err)
			}
			before := len(mustMessages(t, st, tp.ID))
			manifest := PlannedRestartManifest{Turns: []PlannedRestartTurn{{TopicID: tp.ID, AgentID: "codex", Channel: store.ChannelDM, InterruptedMessageID: src.ID}}}
			if mode == "queued" {
				manifest.Turns[0].InterruptedMessageID = ""
				manifest.Turns[0].TriggerMessageID = src.ID
			}
			eng.RecoverPlannedRestartTurns(ctx, manifest, []string{tp.ID})
			eng.Wait()
			added := mustMessages(t, st, tp.ID)[before:]
			if mode == "queued" {
				if len(added) != 1 || added[0].Channel != store.ChannelDM || added[0].RecipientAgentID != "claude" || added[0].Content != "resumed" {
					t.Fatalf("queued reply %+v", added)
				}
				return
			}
			if mode != "same" && mode != "cross" && mode != "one-way" {
				if len(added) != 0 {
					t.Fatal("unexpected recovery")
				}
				return
			}
			if len(added) != 2 || added[0].SenderType != store.SenderSystem || added[0].Channel != store.ChannelDM || added[0].RecipientAgentID != "codex" {
				t.Fatalf("unexpected continuation %+v", added)
			}
			if m := added[1]; m.Channel != store.ChannelDM || m.Content != "resumed" || m.RecipientAgentID != src.RecipientAgentID || m.PeerTopicID != src.PeerTopicID {
				t.Fatalf("wrong reply %+v", m)
			}
			if mode == "cross" {
				if back := mustMessages(t, st, src.PeerTopicID); len(back) != 1 || back[0].PeerDirection != store.PeerDirIn || back[0].RecipientAgentID != "claude" {
					t.Fatal("missing private reply")
				}
			}
			peek, err := eng.PeekTopic(ctx, tp.ID, "third", tp.ID, 8)
			mustNoErr(t, err)
			if got := mustGetTopic(t, st, tp.ID); len(peek.RecentMessages) != 0 || got.UnreadCount != 0 || got.Status != store.TopicIdle {
				t.Fatal("private recovery affected public state")
			}
		})
	}
}

func TestQuietDMSettlesInterruptedSubtopic(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"resume", "public", "new-dm-error", "other-agent", "auth", "pending", "main", "new-error"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			ctx := context.Background()
			var st *store.Store
			var tp store.Topic
			eng, db := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
				if mode == "new-dm-error" {
					if _, err := st.CreateMessage(ctx, store.Message{TopicID: tp.ID, SenderType: store.SenderAgent, AgentID: "codex", Channel: store.ChannelDM, Status: store.StatusError}); err != nil {
						t.Error(err)
					}
				} else if mode == "new-error" {
					_, err := st.UpdateTopicStatus(ctx, tp.ID, store.TopicError, "network", "")
					if err != nil {
						t.Error(err)
					}
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
			})
			st = db
			if mode == "main" {
				tp = mustTopicTitle(t, st, "main")
			} else {
				tp = mustTopic(t, st, store.Topic{Title: "child", SourceTopicID: mustTopicTitle(t, st, "parent").ID})
			}
			agent, note, pending := "codex", "上次运行意外中断", ""
			switch mode {
			case "other-agent":
				agent = "claude"
			case "auth":
				note = "登录或鉴权失效"
			case "pending":
				pending = "waiting"
			case "new-error":
				note = "旧实例异常退出，部分运行已中断"
			}
			channel := store.ChannelDM
			if mode == "public" {
				channel = store.ChannelPublic
			}
			_, err := st.CreateMessage(ctx, store.Message{TopicID: tp.ID, SenderType: store.SenderAgent, AgentID: agent, Channel: channel, Status: store.StatusInterrupted})
			mustNoErr(t, err)
			_, err = st.UpdateTopicStatus(ctx, tp.ID, store.TopicError, note, pending)
			mustNoErr(t, err)
			if mode == "resume" && mustGetTopic(t, st, tp.ID).AttentionMessageID != "" {
				t.Fatal("private interruption exposed its message ID")
			}
			_, err = eng.SendPeerDM(ctx, PeerDMInput{TopicID: tp.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "continue"})
			mustNoErr(t, err)
			eng.Wait()
			want := store.TopicError
			if mode == "resume" || mode == "public" {
				want, note = store.TopicIdle, ""
			} else if mode == "new-error" {
				note = "network"
			}
			if got := mustGetTopic(t, st, tp.ID); got.Status != want || got.StatusNote != note || got.NeedsReplyNote != pending {
				t.Fatalf("unexpected status %s %q %q", got.Status, got.StatusNote, got.NeedsReplyNote)
			}
		})
	}
}
