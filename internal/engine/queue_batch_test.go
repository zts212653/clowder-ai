package engine

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type agentPromptRecorder struct {
	mu      sync.Mutex
	byAgent map[string][]string
}

func (r *agentPromptRecorder) handler(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
	r.mu.Lock()
	if r.byAgent == nil {
		r.byAgent = map[string][]string{}
	}
	r.byAgent[req.AgentID] = append(r.byAgent[req.AgentID], req.Prompt)
	r.mu.Unlock()
	emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ack-" + req.AgentID})
}

func (r *agentPromptRecorder) prompts(agentID string) []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.byAgent[agentID]...)
}

func enqueueBatchReturn(t *testing.T, st *store.Store, topicID, content, goal, note string, targets []string, offsetMS int) store.QueueEntry {
	t.Helper()
	entry, _, err := st.EnqueueTopicEntry(context.Background(), store.QueueEntry{
		TopicID:        topicID,
		SourceType:     store.QueueSourceSystem,
		SenderName:     "子话题回传",
		Content:        content,
		PendingTargets: targets,
		Mode:           string(ModeExecute),
		HandoffGoal:    goal,
		RoutingNote:    note,
		CreatedAt:      time.Now().UTC().Add(time.Duration(offsetMS) * time.Millisecond),
	})
	if err != nil {
		t.Fatalf("enqueue batch return %q: %v", content, err)
	}
	return entry
}

func waitQueueDrained(t *testing.T, eng *Engine, st *store.Store, topicID string) {
	t.Helper()
	waitUntil(t, 10*time.Second, func() bool {
		qs, err := st.GetTopicQueueState(context.Background(), topicID)
		return err == nil && len(qs.Items) == 0 && len(eng.ActiveAgents(topicID)) == 0
	}, "queue drained and agents idle")
	eng.Wait()
}

func TestQueueBatchConsecutiveSystemReturnsIntoOneTurn(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	rec := &agentPromptRecorder{}
	eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
	t.Cleanup(func() { eng.Wait() })
	tp := mustTopicTitle(t, st, "合批测试")

	enqueueBatchReturn(t, st, tp.ID,
		"子话题 [A](clowder://topic/topic-a) 已完成收口：\n\n成果A", "目标A", "子话题「A」收口回传",
		[]string{"claude"}, 1)
	enqueueBatchReturn(t, st, tp.ID,
		"子话题 [B](clowder://topic/topic-b) 执行异常中断：\n\n错误B", "目标B", "子话题「B」异常回传",
		[]string{"claude"}, 2)
	enqueueBatchReturn(t, st, tp.ID,
		"子话题 [C](clowder://topic/topic-c) 已完成收口：\n\n成果C", "目标C", "子话题「C」收口回传",
		[]string{"claude"}, 3)

	before, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || len(before.Items) != 3 {
		t.Fatalf("expected 3 queued system returns, got %+v err=%v", before, err)
	}
	eng.tryDrainTopic(tp.ID)
	waitQueueDrained(t, eng, st, tp.ID)

	prompts := rec.prompts("claude")
	if len(prompts) != 1 {
		t.Fatalf("expected 3 system returns to merge into 1 turn, got %d turns", len(prompts))
	}
	prompt := prompts[0]
	for _, want := range []string{
		"clowder://topic/topic-a", "clowder://topic/topic-b", "clowder://topic/topic-c",
		"成果A", "错误B", "异常", "成果C", "目标A", "目标B", "目标C",
	} {
		if !strings.Contains(prompt, want) {
			t.Fatalf("batched prompt missing %q", want)
		}
	}

	msgs := mustMessages(t, st, tp.ID)
	sysMsgs := countSenderMessages(msgs, store.SenderSystem)
	if len(sysMsgs) != 1 {
		t.Fatalf("expected 1 combined system message, got %d: %+v", len(sysMsgs), msgs)
	}
	combined := sysMsgs[0]
	for _, want := range []string{
		"clowder://topic/topic-a", "clowder://topic/topic-b", "clowder://topic/topic-c",
		"成果A", "错误B", "异常", "成果C",
	} {
		if !strings.Contains(combined.Content, want) {
			t.Fatalf("combined system message missing %q: %q", want, combined.Content)
		}
	}
	if !strings.Contains(combined.RoutingNote, "合并 3 条子话题回传") {
		t.Fatalf("expected merged routing note, got %q", combined.RoutingNote)
	}

	after, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || len(after.Items) != 0 {
		t.Fatalf("expected zero tombstone queue items, got %+v err=%v", after, err)
	}
	if after.Revision != before.Revision+1 {
		t.Fatalf("expected queue_revision bump exactly once: before=%d after=%d", before.Revision, after.Revision)
	}
}

func TestQueueBatchTruncationAtNonSystemMultiTargetAndMaterialized(t *testing.T) {
	t.Parallel()
	t.Run("non-system", func(t *testing.T) {
		t.Parallel()
		rec := &agentPromptRecorder{}
		eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
		t.Cleanup(func() { eng.Wait() })
		tp := mustTopicTitle(t, st, "人类条目截断")

		enqueueBatchReturn(t, st, tp.ID, "SYS-A clowder://topic/a", "GA", "", []string{"claude"}, 1)
		enqueueBatchReturn(t, st, tp.ID, "SYS-B clowder://topic/b", "GB", "", []string{"claude"}, 2)
		if _, _, err := st.EnqueueTopicEntry(context.Background(), store.QueueEntry{
			TopicID: tp.ID, SourceType: store.QueueSourceUser, Content: "HUMAN-X 人类插队任务",
			PendingTargets: []string{"claude"}, Mode: string(ModeExecute),
			CreatedAt: time.Now().UTC().Add(3 * time.Millisecond),
		}); err != nil {
			t.Fatalf("enqueue human entry: %v", err)
		}
		enqueueBatchReturn(t, st, tp.ID, "SYS-C clowder://topic/c", "GC", "", []string{"claude"}, 4)

		eng.tryDrainTopic(tp.ID)
		waitQueueDrained(t, eng, st, tp.ID)
		prompts := rec.prompts("claude")
		if len(prompts) != 3 {
			t.Fatalf("expected turns [A+B, human, C], got %d", len(prompts))
		}
		if !strings.Contains(prompts[0], "SYS-A") || !strings.Contains(prompts[0], "SYS-B") || strings.Contains(prompts[0], "HUMAN-X") || strings.Contains(prompts[0], "SYS-C") {
			t.Fatalf("first batch should only contain consecutive system entries A+B: %q", prompts[0])
		}
		if !strings.Contains(prompts[1], "HUMAN-X") {
			t.Fatalf("human entry must run in its own second turn: %q", prompts[1])
		}
		if !strings.Contains(prompts[2], "SYS-C") {
			t.Fatalf("trailing system entry must run after human entry: %q", prompts[2])
		}
		sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)
		if len(sysMsgs) != 2 || strings.Contains(sysMsgs[0].Content, "SYS-C") || !strings.Contains(sysMsgs[1].Content, "SYS-C") {
			t.Fatalf("expected [A+B] then [C] as two system messages, got %+v", sysMsgs)
		}
	})

	t.Run("multi-target", func(t *testing.T) {
		t.Parallel()
		rec := &agentPromptRecorder{}
		eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
		t.Cleanup(func() { eng.Wait() })
		tp := mustTopicTitle(t, st, "多目标截断")

		enqueueBatchReturn(t, st, tp.ID, "SYS-A clowder://topic/a", "GA", "", []string{"claude"}, 1)
		enqueueBatchReturn(t, st, tp.ID, "SYS-B clowder://topic/b", "GB", "", []string{"claude"}, 2)
		enqueueBatchReturn(t, st, tp.ID, "MULTI-M clowder://topic/m", "GM", "", []string{"claude", "codex"}, 3)
		enqueueBatchReturn(t, st, tp.ID, "SYS-D clowder://topic/d", "GD", "", []string{"claude"}, 4)

		eng.tryDrainTopic(tp.ID)
		waitQueueDrained(t, eng, st, tp.ID)
		claudePrompts := rec.prompts("claude")
		if len(claudePrompts) != 3 {
			t.Fatalf("expected claude turns [A+B, MULTI-M, D], got %d", len(claudePrompts))
		}
		if !strings.Contains(claudePrompts[0], "SYS-A") || !strings.Contains(claudePrompts[0], "SYS-B") || strings.Contains(claudePrompts[0], "MULTI-M") {
			t.Fatalf("multi-target entry must truncate batch: %q", claudePrompts[0])
		}
		if !strings.Contains(claudePrompts[1], "MULTI-M") || !strings.Contains(claudePrompts[2], "SYS-D") {
			t.Fatalf("expected MULTI-M then SYS-D after batch, got %q / %q", claudePrompts[1], claudePrompts[2])
		}
		codexPrompts := rec.prompts("codex")
		if len(codexPrompts) != 1 || !strings.Contains(codexPrompts[0], "MULTI-M") {
			t.Fatalf("expected codex to run the multi-target entry once, got %d prompts", len(codexPrompts))
		}
		sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)
		if len(sysMsgs) != 3 || strings.Contains(sysMsgs[0].Content, "MULTI-M") {
			t.Fatalf("expected 3 system messages with batch first, got %+v", sysMsgs)
		}
	})

	t.Run("materialized", func(t *testing.T) {
		t.Parallel()
		rec := &agentPromptRecorder{}
		eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
		t.Cleanup(func() { eng.Wait() })
		tp := mustTopicTitle(t, st, "已物化截断")

		preMsg, err := st.CreateMessage(context.Background(), store.Message{
			TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderSystem,
			SenderName: "子话题回传", Content: "PRE-BOUND clowder://topic/pre", Status: store.StatusComplete,
		})
		if err != nil {
			t.Fatalf("create pre-existing message: %v", err)
		}
		enqueueBatchReturn(t, st, tp.ID, "SYS-A clowder://topic/a", "", "", []string{"claude"}, 1)
		enqueueBatchReturn(t, st, tp.ID, "SYS-B clowder://topic/b", "", "", []string{"claude"}, 2)
		if _, _, err := st.EnqueueTopicEntry(context.Background(), store.QueueEntry{
			TopicID: tp.ID, SourceType: store.QueueSourceSystem, SourceMessageID: preMsg.ID,
			SenderName: "子话题回传", Content: "PRE-BOUND clowder://topic/pre",
			PendingTargets: []string{"claude"}, Mode: string(ModeExecute),
			CreatedAt: time.Now().UTC().Add(3 * time.Millisecond),
		}); err != nil {
			t.Fatalf("enqueue bound entry: %v", err)
		}
		enqueueBatchReturn(t, st, tp.ID, "SYS-C clowder://topic/c", "", "", []string{"claude"}, 4)

		eng.tryDrainTopic(tp.ID)
		waitQueueDrained(t, eng, st, tp.ID)
		prompts := rec.prompts("claude")
		if len(prompts) != 3 {
			t.Fatalf("expected [A+B, PRE-BOUND, C], got %d turns", len(prompts))
		}
		if !strings.Contains(prompts[0], "SYS-A") || !strings.Contains(prompts[0], "SYS-B") {
			t.Fatalf("materialized entry must truncate batch: %q", prompts[0])
		}
		sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)
		if len(sysMsgs) != 3 {
			t.Fatalf("expected combined A+B plus PRE-BOUND plus C system messages, got %d", len(sysMsgs))
		}
		if strings.Contains(sysMsgs[1].Content, "PRE-BOUND") || strings.Contains(sysMsgs[1].Content, "SYS-C") {
			t.Fatalf("combined A+B message must not swallow bound or trailing entries: %q", sysMsgs[1].Content)
		}
	})
}

func TestQueueBatchKeepsOtherAgentConcurrency(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	byAgent := map[string][]string{}
	claudeRelease := make(chan struct{})
	claudeStarted := make(chan struct{}, 1)
	codexStarted := make(chan struct{}, 1)
	eng, st := setupTestEngineWithAgents(t, func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		byAgent[req.AgentID] = append(byAgent[req.AgentID], req.Prompt)
		mu.Unlock()
		if req.AgentID == "claude" {
			select {
			case claudeStarted <- struct{}{}:
			default:
			}
			<-claudeRelease
		} else {
			select {
			case codexStarted <- struct{}{}:
			default:
			}
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok-" + req.AgentID})
	}, defaultTestAgents()...)
	t.Cleanup(func() { eng.Wait() })
	tp := mustTopicTitle(t, st, "他猫并发")

	enqueueBatchReturn(t, st, tp.ID, "SYS-A claude", "", "", []string{"claude"}, 1)
	enqueueBatchReturn(t, st, tp.ID, "SYS-B claude", "", "", []string{"claude"}, 2)
	enqueueBatchReturn(t, st, tp.ID, "SYS-C codex", "", "", []string{"codex"}, 3)

	eng.tryDrainTopic(tp.ID)
	waitSignal(t, claudeStarted, "timed out waiting for claude batch turn")
	// codex must start while claude is still blocked in its own batch turn.
	waitSignalTimeout(t, codexStarted, 3*time.Second, "codex was blocked behind claude's batch")
	mu.Lock()
	claudeTurns := len(byAgent["claude"])
	codexTurns := len(byAgent["codex"])
	mu.Unlock()
	if claudeTurns != 1 || codexTurns != 1 {
		t.Fatalf("expected claude batch (1 turn) + codex (1 turn) concurrently, got claude=%d codex=%d", claudeTurns, codexTurns)
	}
	close(claudeRelease)
	waitQueueDrained(t, eng, st, tp.ID)

	mu.Lock()
	defer mu.Unlock()
	if len(byAgent["claude"]) != 1 || !strings.Contains(byAgent["claude"][0], "SYS-A") || !strings.Contains(byAgent["claude"][0], "SYS-B") {
		t.Fatalf("unexpected claude batch prompt: %+v", byAgent["claude"])
	}
	if len(byAgent["codex"]) != 1 || !strings.Contains(byAgent["codex"][0], "SYS-C") {
		t.Fatalf("unexpected codex prompt: %+v", byAgent["codex"])
	}
}

func TestQueueBatchSplitsByVolumeBudget(t *testing.T) {
	t.Parallel()
	rec := &agentPromptRecorder{}
	eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
	t.Cleanup(func() { eng.Wait() })
	tp := mustTopicTitle(t, st, "体积预算分批")

	pad := strings.Repeat("x", 2990)
	for i := 0; i < 5; i++ {
		content := fmt.Sprintf("ITEM-%d:%s:-END%d", i, pad, i)
		enqueueBatchReturn(t, st, tp.ID, content, "", "", []string{"claude"}, i+1)
	}
	eng.tryDrainTopic(tp.ID)
	waitQueueDrained(t, eng, st, tp.ID)

	prompts := rec.prompts("claude")
	if len(prompts) != 2 {
		t.Fatalf("expected budget split [0,1,2] + [3,4] => 2 turns, got %d", len(prompts))
	}
	for _, want := range []string{"ITEM-0", "ITEM-1", "ITEM-2"} {
		if !strings.Contains(prompts[0], want) {
			t.Fatalf("first budget batch missing %q", want)
		}
	}
	for _, unwanted := range []string{"ITEM-3", "ITEM-4"} {
		if strings.Contains(prompts[0], unwanted) {
			t.Fatalf("first budget batch must not include %q", unwanted)
		}
	}
	for _, want := range []string{"ITEM-3", "ITEM-4"} {
		if !strings.Contains(prompts[1], want) {
			t.Fatalf("second budget batch missing %q", want)
		}
	}
	sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)
	if len(sysMsgs) != 2 {
		t.Fatalf("expected 2 budget-split system messages, got %d", len(sysMsgs))
	}
}

func TestQueueBatchConcurrentControlsNoDoubleDelivery(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	for _, withCancel := range []bool{false, true} {
		withCancel := withCancel
		name := "pause-reorder-delete"
		if withCancel {
			name = "cancel"
		}
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			var turns atomic.Int32
			eng, st := setupTestEngineWithAgents(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				turns.Add(1)
				time.Sleep(2 * time.Millisecond)
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
			}, defaultTestAgents()...)
			t.Cleanup(func() { eng.Wait() })
			tp := mustTopicTitle(t, st, "并发控制-"+name)

			for i := 0; i < 6; i++ {
				enqueueBatchReturn(t, st, tp.ID, fmt.Sprintf("MARK-%d clowder://topic/t%d", i, i), "", "", []string{"claude"}, i+1)
			}

			var wg sync.WaitGroup
			wg.Add(2)
			go func() {
				defer wg.Done()
				eng.tryDrainTopic(tp.ID)
			}()
			go func() {
				defer wg.Done()
				time.Sleep(time.Millisecond)
				if withCancel {
					eng.Cancel(tp.ID, "")
					return
				}
				if snap, err := eng.GetTopicQueue(ctx, tp.ID); err == nil && len(snap.Items) >= 2 {
					ids := make([]string, 0, len(snap.Items))
					for i := len(snap.Items) - 1; i >= 0; i-- {
						ids = append(ids, snap.Items[i].ID)
					}
					_, _ = eng.ReorderTopicQueue(ctx, tp.ID, snap.Revision, ids)
				}
				time.Sleep(time.Millisecond)
				if snap, err := eng.GetTopicQueue(ctx, tp.ID); err == nil {
					for _, item := range snap.Items {
						if _, delErr := eng.DeleteTopicQueueEntry(ctx, tp.ID, item.ID, false); delErr == nil {
							break
						}
					}
				}
				time.Sleep(time.Millisecond)
				_, _ = eng.SetTopicQueuePaused(ctx, tp.ID, true, "concurrent pause")
				time.Sleep(time.Millisecond)
				_, _ = eng.SetTopicQueuePaused(ctx, tp.ID, false, "")
			}()
			wg.Wait()
			if !withCancel {
				_, _ = eng.SetTopicQueuePaused(ctx, tp.ID, false, "")
			}
			eng.tryDrainTopic(tp.ID)
			waitQueueDrained(t, eng, st, tp.ID)

			msgs := mustMessages(t, st, tp.ID)
			var b strings.Builder
			for _, m := range msgs {
				b.WriteString(m.Content)
				b.WriteString("\n---\n")
			}
			all := b.String()
			for i := 0; i < 6; i++ {
				marker := fmt.Sprintf("MARK-%d ", i)
				if n := strings.Count(all, marker); n > 1 {
					t.Fatalf("marker %d delivered %d times (double delivery):\n%s", i, n, all)
				}
			}
			qs, err := st.GetTopicQueueState(ctx, tp.ID)
			if err != nil || len(qs.Items) != 0 {
				t.Fatalf("expected empty queue after concurrent controls, got %+v err=%v", qs, err)
			}
		})
	}
}
