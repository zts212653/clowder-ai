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

func TestTurnPromptInjectsExhaustedPeersBeforeDelegation(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var capturedSys, capturedPrompt string
	var handoffErr, dmErr, spawnErr error
	var topicID string

	eng, st := setupEngineWithSelf(t, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		capturedSys = req.SystemPrompt
		capturedPrompt = req.Prompt
		mu.Unlock()

		_, hErr := eng.QueueHandoff(runCtx, QueueHandoffInput{
			TopicID: topicID, FromAgentID: "banban", Targets: []string{"feng"}, Goal: "帮忙改下代码",
		})
		_, dErr := eng.SendPeerDM(runCtx, PeerDMInput{
			TopicID: topicID, FromAgentID: "banban", ToAgentID: "feng", Content: "在吗",
		})
		_, sErr := eng.SpawnSubtopic(runCtx, SpawnSubtopicRequest{
			SourceTopicID: topicID, Title: "测试子话题", Prompt: "请处理",
			Targets: []string{"feng"}, FromAgent: true, FromAgentID: "banban",
		})
		mu.Lock()
		handoffErr, dmErr, spawnErr = hErr, dErr, sErr
		mu.Unlock()

		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "我看到丰额度耗尽了，我自己来处理。"})
		emit(runtime.Event{Kind: runtime.EventDone})
	},
		store.Agent{ID: "banban", Name: "斑斑", DisplayName: "斑斑", Adapter: "mock", Available: true},
		store.Agent{ID: "feng", Name: "斑斑·丰", DisplayName: "斑斑·丰", Adapter: "mock", Available: true},
	)
	eng.SetAgentReadinessResolver(func(_ context.Context, agents []store.Agent) []store.Agent {
		for i := range agents {
			if agents[i].ID == "feng" {
				agents[i].QuotaExhausted = true
				agents[i].QuotaExhaustedReason = "额度已耗尽（预计 14:30 恢复）"
			}
		}
		return agents
	})

	tp := mustTopic(t, st, store.Topic{Title: "额度感知", LeadAgentID: "banban"})
	topicID = tp.ID
	mustPostWait(t, eng, tp.ID, "@斑斑 帮忙推进一下")

	mu.Lock()
	defer mu.Unlock()
	if !strings.Contains(capturedPrompt, "[同伴额度提醒]") || !strings.Contains(capturedPrompt, "斑斑·丰") || !strings.Contains(capturedPrompt, "14:30") {
		t.Fatalf("expected live exhausted-peer notice in turn prompt, got:\n%s", capturedPrompt)
	}
	if strings.Contains(capturedSys, "14:30") {
		t.Fatalf("dynamic quota reset time should live in turn prompt rather than mutating L0 system prompt cache")
	}
	for name, err := range map[string]error{"QueueHandoff": handoffErr, "SendPeerDM": dmErr, "SpawnSubtopic": spawnErr} {
		if err == nil || !strings.Contains(err.Error(), "额度已耗尽") {
			t.Fatalf("expected %s to reject exhausted target, got %v", name, err)
		}
	}
	if topics, err := st.ListTopics(context.Background()); err != nil || len(topics) != 1 {
		t.Fatalf("expected no leaked subtopic after rejected spawn, got %d topics err=%v", len(topics), err)
	}
}

func TestFallbackRoutingSkipsQuotaExhaustedButAllowsExplicitMention(t *testing.T) {
	t.Parallel()
	agents := []store.Agent{
		{ID: "feng", Name: "feng", DisplayName: "斑斑·丰", Available: true, QuotaExhausted: true, QuotaExhaustedReason: "额度已耗尽"},
		{ID: "banban", Name: "banban", DisplayName: "斑斑", Available: true},
	}
	tp := store.Topic{LeadAgentID: "feng"}

	if fb := resolveExplicitOrFallbackFromMessages("继续推进吧", tp, agents, nil, true); len(fb.TargetAgentIDs) != 1 || fb.TargetAgentIDs[0] != "banban" {
		t.Fatalf("expected fallback to skip exhausted lead feng and pick banban, got %+v", fb)
	}
	if ex := resolveExplicitOrFallbackFromMessages("@斑斑·丰 试一下恢复了没", tp, agents, nil, true); !ex.Explicit || len(ex.TargetAgentIDs) != 1 || ex.TargetAgentIDs[0] != "feng" {
		t.Fatalf("expected explicit human mention of exhausted agent to remain allowed, got %+v", ex)
	}
	allOut := []store.Agent{
		{ID: "feng", Name: "feng", DisplayName: "斑斑·丰", Available: true, QuotaExhausted: true},
		{ID: "banban", Name: "banban", DisplayName: "斑斑", Available: true, QuotaExhausted: true},
	}
	if fbAll := resolveExplicitOrFallbackFromMessages("继续", tp, allOut, nil, true); len(fbAll.TargetAgentIDs) != 1 || fbAll.TargetAgentIDs[0] != "feng" {
		t.Fatalf("expected all-exhausted fallback to still resolve lead, got %+v", fbAll)
	}
}

func TestQuotaExhaustedObserverAndHandoffThenSkip(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var observedAgentID string
	var fengExhausted bool
	var fengWoken int
	var topicID string

	eng, st := setupEngineWithSelf(t, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "feng" {
			mu.Lock()
			fengWoken++
			cnt := fengWoken
			mu.Unlock()
			if cnt == 1 {
				_, _ = eng.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID: topicID, FromAgentID: "feng", Targets: []string{"banban"}, ThenNotify: "feng", Goal: "完成任务后回交",
				})
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "交给斑斑处理。"})
				emit(runtime.Event{Kind: runtime.EventDone})
				return
			}
			emit(runtime.Event{Kind: runtime.EventError, Err: "quota exceeded for current plan"})
			return
		}
		mu.Lock()
		fengExhausted = true
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "斑斑已完成。"})
		emit(runtime.Event{Kind: runtime.EventDone})
	},
		store.Agent{ID: "feng", Name: "feng", DisplayName: "斑斑·丰", Adapter: "mock", Available: true},
		store.Agent{ID: "banban", Name: "banban", DisplayName: "斑斑", Adapter: "mock", Available: true},
	)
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

	tp := mustTopic(t, st, store.Topic{Title: "回传跳过与上报", LeadAgentID: "feng"})
	topicID = tp.ID

	mustPostWait(t, eng, tp.ID, "@feng 开始")
	mu.Lock()
	wokenAfterHandoff := fengWoken
	mu.Unlock()
	if wokenAfterHandoff != 1 {
		t.Fatalf("expected --then return to skip exhausted feng, but feng was woken %d times", wokenAfterHandoff)
	}
	foundSkipNotice := false
	for _, m := range mustMessages(t, st, tp.ID) {
		if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "已跳过自动回传") {
			foundSkipNotice = true
			break
		}
	}
	if !foundSkipNotice {
		t.Fatalf("expected system notice explaining skipped --then return for exhausted feng")
	}

	mustPostWait(t, eng, tp.ID, "@feng 再试一次")
	waitUntil(t, 2*time.Second, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return observedAgentID == "feng"
	}, "QuotaExhaustedObserver called for feng")
}
