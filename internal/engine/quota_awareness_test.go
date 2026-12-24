package engine

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestTurnPromptInjectsExhaustedPeersBeforeDelegation(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "quota-prompt.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "banban", Name: "斑斑", DisplayName: "斑斑", Adapter: "mock", Available: true},
		{ID: "feng", Name: "斑斑·丰", DisplayName: "斑斑·丰", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "额度感知", LeadAgentID: "banban"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var capturedSys, capturedPrompt string
	var handoffErr, dmErr, spawnErr error
	var eng *Engine

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			mu.Lock()
			capturedSys = req.SystemPrompt
			capturedPrompt = req.Prompt
			mu.Unlock()

			// Even if an agent races and tries to handoff / DM / spawn to exhausted feng,
			// the server guard rejects it cleanly without waking feng.
			_, hErr := eng.QueueHandoff(runCtx, QueueHandoffInput{
				TopicID:     tp.ID,
				FromAgentID: "banban",
				Targets:     []string{"feng"},
				Goal:        "帮忙改下代码",
			})
			_, dErr := eng.SendPeerDM(runCtx, PeerDMInput{
				TopicID:     tp.ID,
				FromAgentID: "banban",
				ToAgentID:   "feng",
				Content:     "在吗",
			})
			_, sErr := eng.SpawnSubtopic(runCtx, SpawnSubtopicRequest{
				SourceTopicID: tp.ID,
				Title:         "测试子话题",
				Prompt:        "请处理",
				Targets:       []string{"feng"},
				FromAgent:     true,
				FromAgentID:   "banban",
			})
			mu.Lock()
			handoffErr = hErr
			dmErr = dErr
			spawnErr = sErr
			mu.Unlock()

			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "我看到丰额度耗尽了，我自己来处理。"})
			emit(runtime.Event{Kind: runtime.EventDone})
		},
	})

	eng = New(st, reg)
	eng.SetAgentReadinessResolver(func(_ context.Context, agents []store.Agent) []store.Agent {
		for i := range agents {
			if agents[i].ID == "feng" {
				agents[i].QuotaExhausted = true
				agents[i].QuotaExhaustedReason = "额度已耗尽（预计 14:30 恢复）"
			}
		}
		return agents
	})

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@斑斑 帮忙推进一下"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	mu.Lock()
	defer mu.Unlock()
	if !strings.Contains(capturedPrompt, "[同伴额度提醒]") || !strings.Contains(capturedPrompt, "斑斑·丰") || !strings.Contains(capturedPrompt, "14:30") {
		t.Fatalf("expected live exhausted-peer notice in turn prompt, got:\n%s", capturedPrompt)
	}
	if strings.Contains(capturedSys, "14:30") {
		t.Fatalf("dynamic quota reset time should live in turn prompt rather than mutating L0 system prompt cache")
	}
	if handoffErr == nil || !strings.Contains(handoffErr.Error(), "额度已耗尽") {
		t.Fatalf("expected QueueHandoff to reject exhausted target, got %v", handoffErr)
	}
	if dmErr == nil || !strings.Contains(dmErr.Error(), "额度已耗尽") {
		t.Fatalf("expected SendPeerDM to reject exhausted target, got %v", dmErr)
	}
	if spawnErr == nil || !strings.Contains(spawnErr.Error(), "额度已耗尽") {
		t.Fatalf("expected SpawnSubtopic(--to exhausted) to reject cleanly, got %v", spawnErr)
	}
	// Ensure rejected SpawnSubtopic did not leak an orphan child topic.
	topics, err := st.ListTopics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(topics) != 1 {
		t.Fatalf("expected no leaked subtopic after rejected spawn, got %d topics", len(topics))
	}
}

func TestFallbackRoutingSkipsQuotaExhaustedButAllowsExplicitMention(t *testing.T) {
	t.Parallel()
	agents := []store.Agent{
		{ID: "feng", Name: "feng", DisplayName: "斑斑·丰", Available: true, QuotaExhausted: true, QuotaExhaustedReason: "额度已耗尽"},
		{ID: "banban", Name: "banban", DisplayName: "斑斑", Available: true},
	}
	tp := store.Topic{LeadAgentID: "feng"}

	// Implicit fallback skips exhausted lead and picks healthy teammate.
	fb := resolveExplicitOrFallbackFromMessages("继续推进吧", tp, agents, nil, true)
	if len(fb.TargetAgentIDs) != 1 || fb.TargetAgentIDs[0] != "banban" {
		t.Fatalf("expected fallback to skip exhausted lead feng and pick banban, got %+v", fb)
	}

	// Explicit human @mention still reaches feng.
	ex := resolveExplicitOrFallbackFromMessages("@斑斑·丰 试一下恢复了没", tp, agents, nil, true)
	if !ex.Explicit || len(ex.TargetAgentIDs) != 1 || ex.TargetAgentIDs[0] != "feng" {
		t.Fatalf("expected explicit human mention of exhausted agent to remain allowed, got %+v", ex)
	}

	// When everyone is exhausted, fallback still resolves rather than deadlocking with zero targets.
	allOut := []store.Agent{
		{ID: "feng", Name: "feng", DisplayName: "斑斑·丰", Available: true, QuotaExhausted: true},
		{ID: "banban", Name: "banban", DisplayName: "斑斑", Available: true, QuotaExhausted: true},
	}
	fbAll := resolveExplicitOrFallbackFromMessages("继续", tp, allOut, nil, true)
	if len(fbAll.TargetAgentIDs) != 1 || fbAll.TargetAgentIDs[0] != "feng" {
		t.Fatalf("expected all-exhausted fallback to still resolve lead, got %+v", fbAll)
	}
}

func TestQuotaExhaustedObserverAndHandoffThenSkip(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "quota-observer.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "feng", Name: "feng", DisplayName: "斑斑·丰", Adapter: "mock", Available: true},
		{ID: "banban", Name: "banban", DisplayName: "斑斑", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "回传跳过与上报", LeadAgentID: "feng"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var observedAgentID string
	var fengExhausted bool
	var fengWoken int
	var eng *Engine

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			if req.AgentID == "feng" {
				mu.Lock()
				fengWoken++
				cnt := fengWoken
				mu.Unlock()
				if cnt == 1 {
					// First turn: feng hands off to banban with --then feng.
					_, _ = eng.QueueHandoff(runCtx, QueueHandoffInput{
						TopicID:     tp.ID,
						FromAgentID: "feng",
						Targets:     []string{"banban"},
						ThenNotify:  "feng",
						Goal:        "完成任务后回交",
					})
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "交给斑斑处理。"})
					emit(runtime.Event{Kind: runtime.EventDone})
					return
				}
				// Explicit retry turn hits quota exhausted error.
				emit(runtime.Event{Kind: runtime.EventError, Err: "quota exceeded for current plan"})
				return
			}
			// While banban is working, feng runs out of quota elsewhere.
			mu.Lock()
			fengExhausted = true
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "斑斑已完成。"})
			emit(runtime.Event{Kind: runtime.EventDone})
		},
	})

	eng = New(st, reg)
	eng.SetAgentReadinessResolver(func(_ context.Context, agents []store.Agent) []store.Agent {
		mu.Lock()
		ex := fengExhausted
		mu.Unlock()
		for i := range agents {
			if agents[i].ID == "feng" && ex {
				agents[i].QuotaExhausted = true
				agents[i].QuotaExhaustedReason = "额度已耗尽"
			}
		}
		return agents
	})
	eng.SetQuotaExhaustedObserver(func(ag store.Agent, _ string) {
		mu.Lock()
		observedAgentID = ag.ID
		mu.Unlock()
	})

	// 1. feng hands off to banban with --then feng; feng becomes exhausted mid-flight;
	// auto-return must skip waking feng and leave a system notice.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@feng 开始"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	mu.Lock()
	wokenAfterHandoff := fengWoken
	mu.Unlock()
	if wokenAfterHandoff != 1 {
		t.Fatalf("expected --then return to skip exhausted feng, but feng was woken %d times", wokenAfterHandoff)
	}
	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	foundSkipNotice := false
	for _, m := range msgs {
		if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "已跳过自动回传") {
			foundSkipNotice = true
			break
		}
	}
	if !foundSkipNotice {
		t.Fatalf("expected system notice explaining skipped --then return for exhausted feng")
	}

	// 2. Explicit @feng hits quota exhausted -> observer fires immediately.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@feng 再试一次"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		got := observedAgentID
		mu.Unlock()
		if got == "feng" {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("expected QuotaExhaustedObserver to be called for feng, got %q", observedAgentID)
}
