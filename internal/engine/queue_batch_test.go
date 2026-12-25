package engine

import (
	"context"
	"database/sql"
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

func activeTriggerSection(prompt string) string {
	if idx := strings.LastIndex(prompt, "[/对话历史]"); idx >= 0 {
		prompt = prompt[idx+len("[/对话历史]"):]
	}
	if idx := strings.Index(prompt, "[话题标题]"); idx >= 0 {
		prompt = prompt[:idx]
	}
	return prompt
}

func assertEngineWaitReturns(t *testing.T, eng *Engine, timeout time.Duration) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		eng.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(timeout):
		t.Fatalf("engine Wait did not return within %s (waitgroup leak)", timeout)
	}
}

func installMessageInsertFailTrigger(t *testing.T, st *store.Store, marker string) func() {
	t.Helper()
	db, err := sql.Open("sqlite", fmt.Sprintf("file:%s?_pragma=busy_timeout(5000)", st.Path()))
	if err != nil {
		t.Fatalf("open trigger connection: %v", err)
	}
	createSQL := fmt.Sprintf(`
		CREATE TRIGGER inject_message_insert_fail
		BEFORE INSERT ON messages
		WHEN NEW.content LIKE '%%%s%%'
		BEGIN
			SELECT RAISE(ABORT, 'injected message insert failure');
		END`, marker)
	if _, err := db.Exec(createSQL); err != nil {
		_ = db.Close()
		t.Fatalf("create failure trigger: %v", err)
	}
	dropped := false
	drop := func() {
		if dropped {
			return
		}
		dropped = true
		_, _ = db.Exec(`DROP TRIGGER IF EXISTS inject_message_insert_fail`)
		_ = db.Close()
	}
	t.Cleanup(drop)
	return drop
}

// gateBatchBeforeCommit blocks the first batch launch right after slot reservation
// and before the SQLite transaction starts; later launches pass through.
func gateBatchBeforeCommit(eng *Engine) (entered <-chan struct{}, release func()) {
	enteredCh := make(chan struct{})
	releaseCh := make(chan struct{})
	var claimed atomic.Bool
	var releaseOnce sync.Once
	eng.batchBeforeCommitHookForTest = func() {
		if claimed.CompareAndSwap(false, true) {
			close(enteredCh)
			<-releaseCh
		}
	}
	release = func() { releaseOnce.Do(func() { close(releaseCh) }) }
	return enteredCh, release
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
			var triggerMu sync.Mutex
			var triggers []string
			eng, st := setupTestEngineWithAgents(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				turns.Add(1)
				triggerMu.Lock()
				triggers = append(triggers, activeTriggerSection(req.Prompt))
				triggerMu.Unlock()
				time.Sleep(2 * time.Millisecond)
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
			}, defaultTestAgents()...)
			t.Cleanup(func() { eng.Wait() })
			tp := mustTopicTitle(t, st, "并发控制-"+name)

			for i := 0; i < 6; i++ {
				enqueueBatchReturn(t, st, tp.ID, fmt.Sprintf("MARK-%d clowder://topic/t%d", i, i), "", "", []string{"claude"}, i+1)
			}

			deletedMarker := -1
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
							for i := 0; i < 6; i++ {
								if strings.HasPrefix(item.Content, fmt.Sprintf("MARK-%d ", i)) {
									deletedMarker = i
									break
								}
							}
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
				n := strings.Count(all, marker)
				if n > 1 {
					t.Fatalf("marker %d delivered %d times (double delivery):\n%s", i, n, all)
				}
				if withCancel {
					continue
				}
				expected := 1
				if i == deletedMarker {
					expected = 0
				}
				if n != expected {
					t.Fatalf("marker %d delivered %d times, want %d (deletedMarker=%d, 0 loss required):\n%s", i, n, expected, deletedMarker, all)
				}
			}
			triggerMu.Lock()
			received := strings.Join(triggers, "\n---\n")
			triggerMu.Unlock()
			for i := 0; i < 6; i++ {
				marker := fmt.Sprintf("MARK-%d ", i)
				n := strings.Count(received, marker)
				if n > 1 {
					t.Fatalf("model received marker %d %d times (double delivery):\n%s", i, n, received)
				}
				if withCancel {
					continue
				}
				expected := 1
				if i == deletedMarker {
					expected = 0
				}
				if n != expected {
					t.Fatalf("model received marker %d %d times, want %d (deletedMarker=%d, 0 loss required):\n%s", i, n, expected, deletedMarker, received)
				}
			}
			qs, err := st.GetTopicQueueState(ctx, tp.ID)
			if err != nil || len(qs.Items) != 0 {
				t.Fatalf("expected empty queue after concurrent controls, got %+v err=%v", qs, err)
			}
		})
	}
}

func TestQueueBatchSplitsByHandoffGoalBudget(t *testing.T) {
	t.Parallel()
	rec := &agentPromptRecorder{}
	eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
	t.Cleanup(func() { eng.Wait() })
	tp := mustTopicTitle(t, st, "目标预算分批")

	goal := strings.Repeat("g", 4500)
	for i := 0; i < 3; i++ {
		content := fmt.Sprintf("SYSOBJ-%d clowder://topic/g%d", i, i)
		enqueueBatchReturn(t, st, tp.ID, content, goal, "", []string{"claude"}, i+1)
	}
	eng.tryDrainTopic(tp.ID)
	waitQueueDrained(t, eng, st, tp.ID)

	prompts := rec.prompts("claude")
	if len(prompts) != 2 {
		t.Fatalf("expected handoff-goal budget split [0,1] + [2] => 2 turns, got %d", len(prompts))
	}
	if !strings.Contains(prompts[0], "SYSOBJ-0") || !strings.Contains(prompts[0], "SYSOBJ-1") {
		t.Fatalf("first goal-budget batch missing items: %q", prompts[0][:min(len(prompts[0]), 200)])
	}
	if strings.Contains(prompts[0], "SYSOBJ-2") {
		t.Fatalf("first goal-budget batch must not include third item")
	}
	if !strings.Contains(prompts[1], "SYSOBJ-2") {
		t.Fatalf("second goal-budget batch missing third item")
	}
	if sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem); len(sysMsgs) != 2 {
		t.Fatalf("expected 2 goal-budget system messages, got %d", len(sysMsgs))
	}
}

func TestQueueBatchMaterializeFailureNoTurnAndNoDirtyState(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	rec := &agentPromptRecorder{}
	eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
	t.Cleanup(func() { eng.Wait() })
	tp := mustTopicTitle(t, st, "合批失败无脏状态")

	baseline, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser,
		Content: "baseline", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatalf("create baseline message: %v", err)
	}
	topicBefore := mustGetTopic(t, st, tp.ID)
	publicBefore := st.LatestVisiblePublicSeq(tp.ID)
	a := enqueueBatchReturn(t, st, tp.ID, "SYS-A BATCH_INJECT_FAIL clowder://topic/a", "GA", "", []string{"claude"}, 1)
	b := enqueueBatchReturn(t, st, tp.ID, "SYS-B clowder://topic/b", "GB", "", []string{"claude"}, 2)
	beforeQs, _ := st.GetTopicQueueState(ctx, tp.ID)

	drop := installMessageInsertFailTrigger(t, st, "BATCH_INJECT_FAIL")
	eng.tryDrainTopic(tp.ID)

	if got := rec.prompts("claude"); len(got) != 0 {
		t.Fatalf("failed batch materialize must not start a turn, got %d prompts", len(got))
	}
	qs, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || len(qs.Items) != 2 || qs.Revision != beforeQs.Revision {
		t.Fatalf("failed batch must keep queue rows and revision, got %+v err=%v", qs, err)
	}
	if qs.Items[0].ID != a.ID || qs.Items[1].ID != b.ID {
		t.Fatalf("failed batch must preserve FIFO order, got %+v", qs.Items)
	}
	msgs := mustMessages(t, st, tp.ID)
	if len(msgs) != 1 || msgs[0].ID != baseline.ID {
		t.Fatalf("failed batch must not leave partial messages, got %+v", msgs)
	}
	if topicAfter := mustGetTopic(t, st, tp.ID); !topicAfter.LastActivityAt.Equal(topicBefore.LastActivityAt) {
		t.Fatalf("failed batch must not touch last_activity_at: before=%s after=%s", topicBefore.LastActivityAt, topicAfter.LastActivityAt)
	}
	if got := st.LatestVisiblePublicSeq(tp.ID); got != publicBefore {
		t.Fatalf("failed batch must not advance public max seq: before=%d after=%d", publicBefore, got)
	}

	drop()
	eng.tryDrainTopic(tp.ID)
	waitQueueDrained(t, eng, st, tp.ID)
	prompts := rec.prompts("claude")
	if len(prompts) != 1 || !strings.Contains(prompts[0], "SYS-A") || !strings.Contains(prompts[0], "SYS-B") {
		t.Fatalf("intact rows must still batch into one turn after failure is cleared, got %d prompts", len(prompts))
	}
	if sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem); len(sysMsgs) != 1 {
		t.Fatalf("expected exactly one combined system message after recovery, got %+v", sysMsgs)
	}
}

func TestQueueBatchMaterializeFailureBlocksSameTargetButKeepsOtherAgents(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	rec := &agentPromptRecorder{}
	eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
	t.Cleanup(func() { eng.Wait() })
	tp := mustTopicTitle(t, st, "合批失败同目标阻塞他猫继续")

	a := enqueueBatchReturn(t, st, tp.ID, "SYS-A BATCH_INJECT_FAIL clowder://topic/a", "", "", []string{"claude"}, 1)
	b := enqueueBatchReturn(t, st, tp.ID, "SYS-B clowder://topic/b", "", "", []string{"claude"}, 2)
	enqueueBatchReturn(t, st, tp.ID, "SYS-C clowder://topic/c", "", "", []string{"codex"}, 3)

	drop := installMessageInsertFailTrigger(t, st, "BATCH_INJECT_FAIL")
	eng.tryDrainTopic(tp.ID)
	waitUntil(t, 5*time.Second, func() bool {
		qs, err := st.GetTopicQueueState(ctx, tp.ID)
		return err == nil && len(qs.Items) == 2 && len(rec.prompts("codex")) == 1 && len(eng.ActiveAgents(tp.ID)) == 0
	}, "codex delivered while claude batch stays blocked")

	if got := rec.prompts("claude"); len(got) != 0 {
		t.Fatalf("failed claude batch must block later claude entries, got %d turns", len(got))
	}
	codexPrompts := rec.prompts("codex")
	if len(codexPrompts) != 1 || !strings.Contains(codexPrompts[0], "SYS-C") {
		t.Fatalf("other agent must still drain normally, got %+v", codexPrompts)
	}
	qs, _ := st.GetTopicQueueState(ctx, tp.ID)
	if len(qs.Items) != 2 || qs.Items[0].ID != a.ID || qs.Items[1].ID != b.ID {
		t.Fatalf("failed batch must keep same-target FIFO order, got %+v", qs.Items)
	}
	sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)
	if len(sysMsgs) != 1 || !strings.Contains(sysMsgs[0].Content, "SYS-C") || strings.Contains(sysMsgs[0].Content, "SYS-A") || strings.Contains(sysMsgs[0].Content, "BATCH_INJECT_FAIL") {
		t.Fatalf("failed batch must not create a system message, got %+v", sysMsgs)
	}

	drop()
	eng.tryDrainTopic(tp.ID)
	waitQueueDrained(t, eng, st, tp.ID)
	claudePrompts := rec.prompts("claude")
	if len(claudePrompts) != 1 || !strings.Contains(claudePrompts[0], "SYS-A") || !strings.Contains(claudePrompts[0], "SYS-B") {
		t.Fatalf("recovered batch must run both entries in FIFO order as one turn, got %d prompts", len(claudePrompts))
	}
	if sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem); len(sysMsgs) != 2 {
		t.Fatalf("expected SYS-C plus one recovered combined batch message, got %+v", sysMsgs)
	}
}

func TestQueueBatchCancelDuringReservationRollsBackAndPauses(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	rec := &agentPromptRecorder{}
	eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
	t.Cleanup(func() { eng.Wait() })
	tp := mustTopicTitle(t, st, "预占期取消回滚")
	a := enqueueBatchReturn(t, st, tp.ID, "SYS-A clowder://topic/a", "GA", "", []string{"claude"}, 1)
	b := enqueueBatchReturn(t, st, tp.ID, "SYS-B clowder://topic/b", "GB", "", []string{"claude"}, 2)

	entered, releaseGate := gateBatchBeforeCommit(eng)
	t.Cleanup(releaseGate)
	drainDone := make(chan struct{})
	go func() {
		defer close(drainDone)
		eng.tryDrainTopic(tp.ID)
	}()
	waitSignal(t, entered, "batch slot reserved before SQLite transaction")

	eng.CancelRunningKeepQueue(tp.ID, "")
	releaseGate()
	waitSignal(t, drainDone, "tryDrainTopic did not return after rollback")
	assertEngineWaitReturns(t, eng, 3*time.Second)

	if prompts := rec.prompts("claude"); len(prompts) != 0 {
		t.Fatalf("cancelled reservation must not start a model turn, got %d", len(prompts))
	}
	qs, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || !qs.Paused || len(qs.Items) != 2 || qs.Items[0].ID != a.ID || qs.Items[1].ID != b.ID {
		t.Fatalf("cancelled reservation must preserve rows and pause queue, got %+v err=%v", qs, err)
	}
	if sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem); len(sysMsgs) != 0 {
		t.Fatalf("cancelled reservation must not persist a summary message, got %+v", sysMsgs)
	}

	if _, err := eng.SetTopicQueuePaused(ctx, tp.ID, false, ""); err != nil {
		t.Fatalf("resume queue: %v", err)
	}
	waitUntil(t, 5*time.Second, func() bool {
		qs, err := st.GetTopicQueueState(ctx, tp.ID)
		return err == nil && len(qs.Items) == 0 && len(rec.prompts("claude")) == 1 && len(eng.ActiveAgents(tp.ID)) == 0
	}, "resumed batch delivered to model")
	eng.Wait()
	prompts := rec.prompts("claude")
	trigger := activeTriggerSection(prompts[0])
	if !strings.Contains(trigger, "SYS-A") || !strings.Contains(trigger, "SYS-B") {
		t.Fatalf("resumed batch prompt missing markers: %q", trigger)
	}
	if sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem); len(sysMsgs) != 1 {
		t.Fatalf("expected one combined system message after resume, got %+v", sysMsgs)
	}
}

func TestQueueBatchRejectsReservationWhenSlotBusyThenDrainsAfterTurn(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var mu sync.Mutex
	var triggers []string
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseTurn := func() { releaseOnce.Do(func() { close(release) }) }
	eng, st := setupTestEngineWithAgents(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		triggers = append(triggers, activeTriggerSection(req.Prompt))
		call := len(triggers)
		mu.Unlock()
		if call == 1 {
			select {
			case started <- struct{}{}:
			default:
			}
			<-release
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	}, defaultTestAgents()...)
	t.Cleanup(func() { eng.Wait() })
	t.Cleanup(releaseTurn)
	tp := mustTopicTitle(t, st, "忙槽拒预占")

	mustPost(t, eng, tp.ID, "@claude 长任务占用槽位")
	waitSignal(t, started, "timed out waiting for busy slot turn")
	enqueueBatchReturn(t, st, tp.ID, "SYS-A clowder://topic/a", "GA", "", []string{"claude"}, 1)
	enqueueBatchReturn(t, st, tp.ID, "SYS-B clowder://topic/b", "GB", "", []string{"claude"}, 2)
	before, _ := st.GetTopicQueueState(ctx, tp.ID)

	var epoch uint64
	eng.mu.Lock()
	epoch = eng.slotCoord.topicStopEpoch[tp.ID]
	eng.mu.Unlock()
	blocked := map[string]bool{}
	skip := map[string]bool{}
	changed, keepGoing := eng.launchQueueBatch(ctx, tp.ID, epoch, before.Items, "claude", eng.resolvedLocale(ctx), blocked, skip)
	if changed || !keepGoing || !blocked["claude"] || len(skip) != 0 {
		t.Fatalf("busy slot must reject reservation without touching SQLite: changed=%v keepGoing=%v blocked=%v skip=%v", changed, keepGoing, blocked, skip)
	}
	eng.tryDrainTopic(tp.ID)

	qs, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || len(qs.Items) != 2 || qs.Revision != before.Revision {
		t.Fatalf("busy slot must keep queued rows untouched, got %+v err=%v", qs, err)
	}
	if sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem); len(sysMsgs) != 0 {
		t.Fatalf("busy slot rejection must not persist a summary message, got %+v", sysMsgs)
	}
	mu.Lock()
	turnCount := len(triggers)
	mu.Unlock()
	if turnCount != 1 {
		t.Fatalf("busy slot rejection must not start an extra turn, got %d", turnCount)
	}

	releaseTurn()
	waitUntil(t, 5*time.Second, func() bool {
		qs, err := st.GetTopicQueueState(ctx, tp.ID)
		mu.Lock()
		n := len(triggers)
		mu.Unlock()
		return err == nil && len(qs.Items) == 0 && n == 2 && len(eng.ActiveAgents(tp.ID)) == 0
	}, "busy turn ended and queued batch delivered")
	eng.Wait()
	mu.Lock()
	batchTrigger := triggers[1]
	mu.Unlock()
	if !strings.Contains(batchTrigger, "SYS-A") || !strings.Contains(batchTrigger, "SYS-B") {
		t.Fatalf("post-turn batch prompt missing markers: %q", batchTrigger)
	}
	if sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem); len(sysMsgs) != 1 {
		t.Fatalf("expected one combined system message after busy turn, got %+v", sysMsgs)
	}
}

func TestQueueBatchConcurrentEnqueueDuringReservation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("commit-success-head-insert-runs-all", func(t *testing.T) {
		t.Parallel()
		rec := &agentPromptRecorder{}
		eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
		t.Cleanup(func() { eng.Wait() })
		tp := mustTopicTitle(t, st, "预占期并发入队-成功")
		enqueueBatchReturn(t, st, tp.ID, "SYS-A clowder://topic/a", "GA", "", []string{"claude"}, 1)
		enqueueBatchReturn(t, st, tp.ID, "SYS-B clowder://topic/b", "GB", "", []string{"claude"}, 2)
		before, _ := st.GetTopicQueueState(ctx, tp.ID)

		concMsgs := make([]store.Message, 0, MaxQueueDepth)
		for i := 0; i < MaxQueueDepth; i++ {
			msg, err := st.CreateMessage(ctx, store.Message{
				TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser,
				Content: fmt.Sprintf("CONC-%d", i), Status: store.StatusComplete,
			})
			if err != nil {
				t.Fatalf("create concurrent trigger %d: %v", i, err)
			}
			concMsgs = append(concMsgs, msg)
		}

		entered, releaseGate := gateBatchBeforeCommit(eng)
		t.Cleanup(releaseGate)
		drainDone := make(chan struct{})
		go func() {
			defer close(drainDone)
			eng.tryDrainTopic(tp.ID)
		}()
		waitSignal(t, entered, "batch slot reserved before SQLite transaction")
		for i, msg := range concMsgs {
			if err := eng.enqueue(queuedTask{
				topicID: tp.ID, agentID: "claude", trigger: msg, replyChannel: store.ChannelPublic,
			}); err != nil {
				t.Fatalf("concurrent enqueue %d during reservation: %v", i, err)
			}
		}
		eng.mu.Lock()
		queuedDuringPrep := len(eng.slots[slotKey{topicID: tp.ID, agentID: "claude"}].queue)
		eng.mu.Unlock()
		if queuedDuringPrep != len(concMsgs) {
			t.Fatalf("expected %d concurrent tasks queued during reservation, got %d", len(concMsgs), queuedDuringPrep)
		}

		releaseGate()
		waitSignal(t, drainDone, "tryDrainTopic did not return")
		waitUntil(t, 5*time.Second, func() bool {
			return len(rec.prompts("claude")) == 1+len(concMsgs) && len(eng.ActiveAgents(tp.ID)) == 0
		}, "batch plus all concurrent tasks delivered")
		eng.Wait()

		prompts := rec.prompts("claude")
		if len(prompts) != 1+len(concMsgs) {
			t.Fatalf("expected batch + %d concurrent turns, got %d", len(concMsgs), len(prompts))
		}
		batchTrigger := activeTriggerSection(prompts[0])
		if !strings.Contains(batchTrigger, "SYS-A") || !strings.Contains(batchTrigger, "SYS-B") {
			t.Fatalf("batch task must be head-inserted before concurrent tasks: %q", batchTrigger)
		}
		joined := strings.Join(prompts, "\n---\n")
		for i := 0; i < len(concMsgs); i++ {
			marker := fmt.Sprintf("CONC-%d", i)
			if n := strings.Count(joined, marker); n < 1 {
				t.Fatalf("concurrent task %s was lost during reservation success", marker)
			}
			// Each prompt only carries one active trigger section; count exact active trigger delivery.
			n := 0
			for _, p := range prompts {
				if strings.Contains(activeTriggerSection(p), marker) {
					n++
				}
			}
			if n != 1 {
				t.Fatalf("concurrent task %s delivered %d times, want 1", marker, n)
			}
		}
		qs, err := st.GetTopicQueueState(ctx, tp.ID)
		if err != nil || len(qs.Items) != 0 || qs.Revision != before.Revision+1 {
			t.Fatalf("expected queue consumed with one revision bump, got %+v err=%v", qs, err)
		}
		if sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem); len(sysMsgs) != 1 {
			t.Fatalf("expected one combined system message, got %+v", sysMsgs)
		}
		eng.mu.Lock()
		leaked := eng.slots[slotKey{topicID: tp.ID, agentID: "claude"}] != nil
		eng.mu.Unlock()
		if leaked {
			t.Fatalf("slot must be deleted after draining")
		}
	})

	t.Run("rollback-takeover-runs-concurrent-task", func(t *testing.T) {
		t.Parallel()
		rec := &agentPromptRecorder{}
		eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
		t.Cleanup(func() { eng.Wait() })
		tp := mustTopicTitle(t, st, "预占期并发入队-回滚")
		a := enqueueBatchReturn(t, st, tp.ID, "SYS-A BATCH_INJECT_FAIL clowder://topic/a", "GA", "", []string{"claude"}, 1)
		b := enqueueBatchReturn(t, st, tp.ID, "SYS-B clowder://topic/b", "GB", "", []string{"claude"}, 2)
		before, _ := st.GetTopicQueueState(ctx, tp.ID)
		concMsg, err := st.CreateMessage(ctx, store.Message{
			TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser,
			Content: "CONC-ROLL", Status: store.StatusComplete,
		})
		if err != nil {
			t.Fatalf("create concurrent trigger: %v", err)
		}
		drop := installMessageInsertFailTrigger(t, st, "BATCH_INJECT_FAIL")

		entered, releaseGate := gateBatchBeforeCommit(eng)
		t.Cleanup(releaseGate)
		drainDone := make(chan struct{})
		go func() {
			defer close(drainDone)
			eng.tryDrainTopic(tp.ID)
		}()
		waitSignal(t, entered, "batch slot reserved before SQLite transaction")
		if err := eng.enqueue(queuedTask{
			topicID: tp.ID, agentID: "claude", trigger: concMsg, replyChannel: store.ChannelPublic,
		}); err != nil {
			t.Fatalf("concurrent enqueue during reservation: %v", err)
		}
		releaseGate()
		waitSignal(t, drainDone, "tryDrainTopic did not return")
		assertEngineWaitReturns(t, eng, 5*time.Second)

		prompts := rec.prompts("claude")
		if len(prompts) != 1 || !strings.Contains(activeTriggerSection(prompts[0]), "CONC-ROLL") {
			t.Fatalf("concurrent task must survive rollback takeover exactly once, got %d prompts", len(prompts))
		}
		qs, err := st.GetTopicQueueState(ctx, tp.ID)
		if err != nil || len(qs.Items) != 2 || qs.Revision != before.Revision || qs.Items[0].ID != a.ID || qs.Items[1].ID != b.ID {
			t.Fatalf("rollback must keep batch rows and FIFO order, got %+v err=%v", qs, err)
		}
		if sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem); len(sysMsgs) != 0 {
			t.Fatalf("rollback must not persist a batch summary message, got %+v", sysMsgs)
		}
		eng.mu.Lock()
		_, slotStillPresent := eng.slots[slotKey{topicID: tp.ID, agentID: "claude"}]
		eng.mu.Unlock()
		if slotStillPresent {
			t.Fatalf("rollback takeover must not leak s.busy/slot state")
		}

		drop()
		eng.tryDrainTopic(tp.ID)
		waitQueueDrained(t, eng, st, tp.ID)
		prompts = rec.prompts("claude")
		if len(prompts) != 2 || !strings.Contains(activeTriggerSection(prompts[1]), "SYS-A") || !strings.Contains(activeTriggerSection(prompts[1]), "SYS-B") {
			t.Fatalf("preserved rows must batch after failure clears, got %d prompts", len(prompts))
		}
		if n := strings.Count(strings.Join(prompts, "\n---\n"), "CONC-ROLL"); n < 1 {
			t.Fatalf("concurrent task marker missing after recovery")
		}
		if sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem); len(sysMsgs) != 1 {
			t.Fatalf("expected one combined system message after recovery, got %+v", sysMsgs)
		}
	})
}
