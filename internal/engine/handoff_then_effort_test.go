package engine

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestSingleHandoffThenReturnAndEffortOverride(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "single-handoff-then.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", ReasoningEffort: "high", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", ReasoningEffort: "high", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "单棒回交与单轮档位", LeadAgentID: "claude"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	type turnRec struct {
		agentID string
		effort  string
		prompt  string
	}
	var mu sync.Mutex
	var turns []turnRec
	var eng *Engine

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			mu.Lock()
			turns = append(turns, turnRec{agentID: req.AgentID, effort: req.ReasoningEffort, prompt: req.Prompt})
			idx := len(turns)
			mu.Unlock()

			switch idx {
			case 1:
				// Coordinator hands off to codex with single-turn low effort + auto-return to claude.
				if _, hErr := eng.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID:     tp.ID,
					FromAgentID: "claude",
					Targets:     []string{"codex"},
					Goal:        "按定稿实现测试",
					Effort:      "low",
					ThenNotify:  "claude",
				}); hErr != nil {
					t.Errorf("QueueHandoff failed: %v", hErr)
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已拆好方案，交给 Codex 实现。"})
			case 2:
				// Codex finishes cleanly without calling handoff -> engine auto-returns to claude.
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已完成实现并通过全部测试。"})
			case 3:
				// Coordinator reviews and settles cleanly.
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "验收通过，可以交付。"})
			case 4:
				// Subsequent direct user turn to codex should use its default "high" effort, not stale "low".
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "第二轮普通回答。"})
			}
		},
	})

	eng = New(st, reg)
	defer eng.Wait()

	if _, err := eng.PostUserMessage(ctx, PostInput{
		TopicID: tp.ID,
		Content: "@Claude 协调推进这个需求",
	}); err != nil {
		t.Fatalf("PostUserMessage: %v", err)
	}
	eng.Wait()

	mu.Lock()
	if len(turns) != 3 {
		t.Fatalf("expected 3 turns (claude -> codex -> claude), got %d: %+v", len(turns), turns)
	}
	if turns[0].agentID != "claude" || turns[0].effort != "high" {
		t.Fatalf("turn 0 unexpected: %+v", turns[0])
	}
	if turns[1].agentID != "codex" || turns[1].effort != "low" {
		t.Fatalf("turn 1 expected codex with single-turn effort=low, got %+v", turns[1])
	}
	if turns[2].agentID != "claude" || turns[2].effort != "high" || !strings.Contains(turns[2].prompt, "验收") {
		t.Fatalf("turn 2 expected auto-return to claude for review, got %+v", turns[2])
	}
	mu.Unlock()

	// Verify next normal turn for codex restores default "high" effort.
	if _, err := eng.PostUserMessage(ctx, PostInput{
		TopicID: tp.ID,
		Content: "@Codex 再帮我深度审一下边界",
	}); err != nil {
		t.Fatalf("second PostUserMessage: %v", err)
	}
	eng.Wait()
	mu.Lock()
	if len(turns) != 4 || turns[3].agentID != "codex" || turns[3].effort != "high" {
		t.Fatalf("turn 4 expected codex effort restored to high, got %+v", turns)
	}
	mu.Unlock()
}

func TestSingleHandoffThenRespectsHumanPingAndRejectsSelfTarget(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "single-handoff-ping.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "单棒回交遇 ping 停住", LeadAgentID: "claude"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var called []string
	var eng *Engine

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			mu.Lock()
			called = append(called, req.AgentID)
			idx := len(called)
			mu.Unlock()

			switch idx {
			case 1:
				// Self-target --then must be rejected.
				if _, badErr := eng.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID:     tp.ID,
					FromAgentID: "claude",
					Targets:     []string{"codex"},
					Goal:        "自指校验",
					ThenNotify:  "codex",
				}); badErr == nil {
					t.Errorf("expected error when single-handoff --then points to target itself")
				}
				if _, hErr := eng.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID:     tp.ID,
					FromAgentID: "claude",
					Targets:     []string{"codex"},
					Goal:        "检查方案风险",
					ThenNotify:  "claude",
				}); hErr != nil {
					t.Errorf("QueueHandoff failed: %v", hErr)
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "请 Codex 查一下风险。"})
			case 2:
				// Codex pings human -> must NOT auto-return to claude.
				if _, pErr := eng.PingHuman(runCtx, PingHumanInput{
					TopicID:     tp.ID,
					FromAgentID: "codex",
					Reason:      "发现产品边界分歧，需要人类拍板",
				}); pErr != nil {
					t.Errorf("PingHuman failed: %v", pErr)
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "这里需要人类先定一下边界。"})
			}
		},
	})

	eng = New(st, reg)
	defer eng.Wait()

	if _, err := eng.PostUserMessage(ctx, PostInput{
		TopicID: tp.ID,
		Content: "@Claude 协调评估一下",
	}); err != nil {
		t.Fatalf("PostUserMessage: %v", err)
	}
	eng.Wait()

	mu.Lock()
	if len(called) != 2 || called[0] != "claude" || called[1] != "codex" {
		t.Fatalf("expected ping to suppress auto-return to claude, got calls=%v", called)
	}
	mu.Unlock()
	gotTp, _ := st.GetTopic(ctx, tp.ID)
	if gotTp.Status != store.TopicNeedsReply {
		t.Fatalf("expected topic status needs_reply, got %s", gotTp.Status)
	}
}
