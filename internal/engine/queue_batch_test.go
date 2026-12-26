package engine

import (
	"context"
	"database/sql"
	"errors"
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

func activeTriggerSection(prompt string) string {
	if idx := strings.LastIndex(prompt, "[/对话历史]"); idx >= 0 {
		prompt = prompt[idx+len("[/对话历史]"):]
	}
	if idx := strings.Index(prompt, "[话题标题]"); idx >= 0 {
		prompt = prompt[:idx]
	}
	return prompt
}

func enqueueBatchReturn(t *testing.T, st *store.Store, topicID, content, goal, targets string, offsetMS int) store.QueueEntry {
	t.Helper()
	entry, _, err := st.EnqueueTopicEntry(context.Background(), store.QueueEntry{
		TopicID:        topicID,
		SourceType:     store.QueueSourceSystem,
		SenderName:     "子话题回传",
		Content:        content,
		HandoffGoal:    goal,
		PendingTargets: []string{targets},
		Mode:           string(ModeExecute),
		CreatedAt:      time.Now().UTC().Add(time.Duration(offsetMS) * time.Millisecond),
	})
	if err != nil {
		t.Fatalf("enqueue batch return %q: %v", content, err)
	}
	return entry
}

func waitQueueDrained(t *testing.T, eng *Engine, st *store.Store, topicID string) {
	t.Helper()
	waitUntil(t, 30*time.Second, func() bool {
		qs, err := st.GetTopicQueueState(context.Background(), topicID)
		return err == nil && len(qs.Items) == 0 && len(eng.ActiveAgents(topicID)) == 0
	}, "queue drained and agents idle")
	eng.Wait()
}

func installQueueInsertFailTrigger(t *testing.T, st *store.Store, marker string) func() {
	t.Helper()
	return installTableInsertFailTrigger(t, st, "queue_entries", marker)
}

func installMessageInsertFailTrigger(t *testing.T, st *store.Store, marker string) func() {
	t.Helper()
	return installTableInsertFailTrigger(t, st, "messages", marker)
}

func installTableInsertFailTrigger(t *testing.T, st *store.Store, table, marker string) func() {
	t.Helper()
	db, err := sql.Open("sqlite", fmt.Sprintf("file:%s?_pragma=busy_timeout(5000)", st.Path()))
	if err != nil {
		t.Fatalf("open trigger connection: %v", err)
	}
	createSQL := fmt.Sprintf(`
		CREATE TRIGGER inject_%s_insert_fail
		BEFORE INSERT ON %s
		WHEN NEW.content LIKE '%%%s%%'
		BEGIN
			SELECT RAISE(ABORT, 'injected %s insert failure');
		END`, table, table, marker, table)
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
		_, _ = db.Exec(fmt.Sprintf(`DROP TRIGGER IF EXISTS inject_%s_insert_fail`, table))
		_ = db.Close()
	}
	t.Cleanup(drop)
	return drop
}

// installFirstMessageTap blocks the first message_created event whose content
// contains marker; later events pass through immediately.
func installFirstMessageTap(t *testing.T, eng *Engine, marker string) (hit <-chan struct{}, release func()) {
	t.Helper()
	hitCh := make(chan struct{})
	releaseCh := make(chan struct{})
	var claimed atomic.Bool
	var releaseOnce sync.Once
	eng.Broker().SetTap(func(_ string, ev SSEEvent) {
		if ev.Type != "message_created" {
			return
		}
		msg, ok := ev.Data.(store.Message)
		if !ok || !strings.Contains(msg.Content, marker) {
			return
		}
		if claimed.CompareAndSwap(false, true) {
			close(hitCh)
			<-releaseCh
		}
	})
	t.Cleanup(func() { eng.Broker().SetTap(nil) })
	t.Cleanup(func() { releaseOnce.Do(func() { close(releaseCh) }) })
	return hitCh, func() { releaseOnce.Do(func() { close(releaseCh) }) }
}

func TestQueueBatchCompactsConsecutiveSystemReturnsIntoOneTurn(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	rec := &agentPromptRecorder{}
	eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
	t.Cleanup(func() { eng.Wait() })
	tp := mustTopicTitle(t, st, "合批入门")

	enqueueBatchReturn(t, st, tp.ID, "子话题 [A](clowder://topic/topic-a) 已完成收口：\n\n成果ALPHA", "目标ALPHA", "claude", 1)
	enqueueBatchReturn(t, st, tp.ID, "子话题 [B](clowder://topic/topic-b) 执行异常中断：\n\n错误BRAVO", "目标BRAVO", "claude", 2)
	enqueueBatchReturn(t, st, tp.ID, "子话题 [C](clowder://topic/topic-c) 已完成收口：\n\n成果CHARLIE", "目标CHARLIE", "claude", 3)
	before, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || len(before.Items) != 3 {
		t.Fatalf("expected 3 queued entries, got %+v err=%v", before, err)
	}
	eng.tryDrainTopic(tp.ID)
	waitQueueDrained(t, eng, st, tp.ID)

	prompts := rec.prompts("claude")
	if len(prompts) != 1 {
		t.Fatalf("expected 3 system returns to compact into 1 turn, got %d", len(prompts))
	}
	trigger := activeTriggerSection(prompts[0])
	for _, want := range []string{
		"clowder://topic/topic-a", "clowder://topic/topic-b", "clowder://topic/topic-c",
		"成果ALPHA", "错误BRAVO", "异常", "成果CHARLIE", "目标ALPHA", "目标BRAVO", "目标CHARLIE",
	} {
		if strings.Count(trigger, want) != 1 {
			t.Fatalf("model trigger must contain %q exactly once, got %d in %q", want, strings.Count(trigger, want), trigger)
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
		"成果ALPHA", "错误BRAVO", "异常", "成果CHARLIE",
	} {
		if strings.Count(combined.Content, want) != 1 {
			t.Fatalf("combined message must contain %q exactly once, got %q", want, combined.Content)
		}
	}
	if combined.RoutingNote != "子话题回传汇总" {
		t.Fatalf("expected fixed merged routing note, got %q", combined.RoutingNote)
	}
	after, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || len(after.Items) != 0 {
		t.Fatalf("expected empty queue with zero tombstones, got %+v err=%v", after, err)
	}
	if after.Revision != before.Revision+2 {
		t.Fatalf("expected compaction + claim revision bumps (before+2=%d), got %d", before.Revision+2, after.Revision)
	}
}

func TestQueueBatchTruncatesAtNonSystemMultiTargetAndMaterialized(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("non-system", func(t *testing.T) {
		t.Parallel()
		rec := &agentPromptRecorder{}
		eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
		t.Cleanup(func() { eng.Wait() })
		tp := mustTopicTitle(t, st, "人类条目截断")
		enqueueBatchReturn(t, st, tp.ID, "SYS-A clowder://topic/a", "GA", "claude", 1)
		enqueueBatchReturn(t, st, tp.ID, "SYS-B clowder://topic/b", "GB", "claude", 2)
		if _, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
			TopicID: tp.ID, SourceType: store.QueueSourceUser, Content: "HUMAN-X 人类任务",
			PendingTargets: []string{"claude"}, Mode: string(ModeExecute),
			CreatedAt: time.Now().UTC().Add(3 * time.Millisecond),
		}); err != nil {
			t.Fatalf("enqueue human: %v", err)
		}
		enqueueBatchReturn(t, st, tp.ID, "SYS-C clowder://topic/c", "GC", "claude", 4)
		eng.tryDrainTopic(tp.ID)
		waitQueueDrained(t, eng, st, tp.ID)
		prompts := rec.prompts("claude")
		if len(prompts) != 3 {
			t.Fatalf("expected turns [A+B, human, C], got %d", len(prompts))
		}
		p0, p1, p2 := activeTriggerSection(prompts[0]), activeTriggerSection(prompts[1]), activeTriggerSection(prompts[2])
		if !strings.Contains(p0, "SYS-A") || !strings.Contains(p0, "SYS-B") || strings.Contains(p0, "HUMAN-X") || strings.Contains(p0, "SYS-C") {
			t.Fatalf("first batch should contain only consecutive systems A+B: %q", p0)
		}
		if !strings.Contains(p1, "HUMAN-X") || !strings.Contains(p2, "SYS-C") {
			t.Fatalf("expected human then SYS-C after barrier, got %q / %q", p1, p2)
		}
		sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)
		if len(sysMsgs) != 2 || strings.Contains(sysMsgs[0].Content, "SYS-C") || !strings.Contains(sysMsgs[1].Content, "SYS-C") {
			t.Fatalf("expected [A+B] then [C] system messages, got %+v", sysMsgs)
		}
	})

	t.Run("multi-target", func(t *testing.T) {
		t.Parallel()
		rec := &agentPromptRecorder{}
		eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
		t.Cleanup(func() { eng.Wait() })
		tp := mustTopicTitle(t, st, "多目标截断")
		enqueueBatchReturn(t, st, tp.ID, "SYS-A clowder://topic/a", "GA", "claude", 1)
		enqueueBatchReturn(t, st, tp.ID, "SYS-B clowder://topic/b", "GB", "claude", 2)
		multi, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
			TopicID: tp.ID, SourceType: store.QueueSourceSystem, Content: "MULTI-M clowder://topic/m",
			PendingTargets: []string{"claude", "codex"}, Mode: string(ModeExecute),
			CreatedAt: time.Now().UTC().Add(3 * time.Millisecond),
		})
		if err != nil {
			t.Fatalf("enqueue multi: %v", err)
		}
		_ = multi
		enqueueBatchReturn(t, st, tp.ID, "SYS-D clowder://topic/d", "GD", "claude", 4)
		eng.tryDrainTopic(tp.ID)
		waitQueueDrained(t, eng, st, tp.ID)
		claudePrompts := rec.prompts("claude")
		if len(claudePrompts) != 3 {
			t.Fatalf("expected claude turns [A+B, MULTI-M, D], got %d", len(claudePrompts))
		}
		p0, p1, p2 := activeTriggerSection(claudePrompts[0]), activeTriggerSection(claudePrompts[1]), activeTriggerSection(claudePrompts[2])
		if !strings.Contains(p0, "SYS-A") || !strings.Contains(p0, "SYS-B") || strings.Contains(p0, "MULTI-M") {
			t.Fatalf("multi-target entry must truncate batch: %q", p0)
		}
		if !strings.Contains(p1, "MULTI-M") || !strings.Contains(p2, "SYS-D") {
			t.Fatalf("expected MULTI-M then SYS-D after batch, got %q / %q", p1, p2)
		}
		codexPrompts := rec.prompts("codex")
		if len(codexPrompts) != 1 || !strings.Contains(activeTriggerSection(codexPrompts[0]), "MULTI-M") {
			t.Fatalf("expected codex to run multi-target entry once, got %+v", codexPrompts)
		}
	})

	t.Run("materialized", func(t *testing.T) {
		t.Parallel()
		rec := &agentPromptRecorder{}
		eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
		t.Cleanup(func() { eng.Wait() })
		tp := mustTopicTitle(t, st, "已物化截断")
		preMsg, err := st.CreateMessage(ctx, store.Message{
			TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderSystem,
			SenderName: "子话题回传", Content: "PRE-BOUND clowder://topic/pre", Status: store.StatusComplete,
		})
		if err != nil {
			t.Fatalf("create pre message: %v", err)
		}
		enqueueBatchReturn(t, st, tp.ID, "SYS-A clowder://topic/a", "", "claude", 1)
		enqueueBatchReturn(t, st, tp.ID, "SYS-B clowder://topic/b", "", "claude", 2)
		if _, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
			TopicID: tp.ID, SourceType: store.QueueSourceSystem, SourceMessageID: preMsg.ID,
			SenderName: "子话题回传", Content: preMsg.Content, PendingTargets: []string{"claude"},
			Mode: string(ModeExecute), CreatedAt: time.Now().UTC().Add(3 * time.Millisecond),
		}); err != nil {
			t.Fatalf("enqueue bound: %v", err)
		}
		enqueueBatchReturn(t, st, tp.ID, "SYS-C clowder://topic/c", "", "claude", 4)
		eng.tryDrainTopic(tp.ID)
		waitQueueDrained(t, eng, st, tp.ID)
		prompts := rec.prompts("claude")
		if len(prompts) != 3 {
			t.Fatalf("expected [A+B, PRE-BOUND, C], got %d turns", len(prompts))
		}
		p0 := activeTriggerSection(prompts[0])
		if !strings.Contains(p0, "SYS-A") || !strings.Contains(p0, "SYS-B") {
			t.Fatalf("materialized entry must truncate batch: %q", p0)
		}
		sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)
		if len(sysMsgs) != 3 {
			t.Fatalf("expected PRE-BOUND + combined A+B + C system messages, got %d", len(sysMsgs))
		}
		for _, m := range sysMsgs {
			if strings.Contains(m.Content, "SYS-A") && (strings.Contains(m.Content, "PRE-BOUND") || strings.Contains(m.Content, "SYS-C")) {
				t.Fatalf("combined A+B message must not swallow barrier entries: %q", m.Content)
			}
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
	eng, st := setupTestEngineWithAgents(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		byAgent[req.AgentID] = append(byAgent[req.AgentID], activeTriggerSection(req.Prompt))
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
	enqueueBatchReturn(t, st, tp.ID, "SYS-A claude", "", "claude", 1)
	enqueueBatchReturn(t, st, tp.ID, "SYS-B claude", "", "claude", 2)
	enqueueBatchReturn(t, st, tp.ID, "SYS-C codex", "", "codex", 3)
	eng.tryDrainTopic(tp.ID)
	waitSignal(t, claudeStarted, "timed out waiting for claude batch turn")
	waitSignal(t, codexStarted, "codex was blocked behind claude's batch")
	mu.Lock()
	claudeTurns, codexTurns := len(byAgent["claude"]), len(byAgent["codex"])
	mu.Unlock()
	if claudeTurns != 1 || codexTurns != 1 {
		t.Fatalf("expected claude batch + codex concurrently, got claude=%d codex=%d", claudeTurns, codexTurns)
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

func TestQueueBatchSplitsByBudgetAndDoesNotTruncateOversize(t *testing.T) {
	t.Parallel()

	t.Run("goal-budget", func(t *testing.T) {
		t.Parallel()
		rec := &agentPromptRecorder{}
		eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
		t.Cleanup(func() { eng.Wait() })
		tp := mustTopicTitle(t, st, "目标预算分批")
		goal := strings.Repeat("g", 4500)
		for i := 0; i < 3; i++ {
			enqueueBatchReturn(t, st, tp.ID, fmt.Sprintf("SYSOBJ-%d clowder://topic/g%d", i, i), goal, "claude", i+1)
		}
		eng.tryDrainTopic(tp.ID)
		waitQueueDrained(t, eng, st, tp.ID)
		prompts := rec.prompts("claude")
		if len(prompts) != 2 {
			t.Fatalf("expected goal budget split [0,1]+[2] => 2 turns, got %d", len(prompts))
		}
		p0, p1 := activeTriggerSection(prompts[0]), activeTriggerSection(prompts[1])
		if !strings.Contains(p0, "SYSOBJ-0") || !strings.Contains(p0, "SYSOBJ-1") || strings.Contains(p0, "SYSOBJ-2") {
			t.Fatalf("first goal-budget batch wrong: %q", p0[:min(len(p0), 300)])
		}
		if !strings.Contains(p1, "SYSOBJ-2") {
			t.Fatalf("second goal-budget batch missing third item")
		}
		sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)
		if len(sysMsgs) != 2 {
			t.Fatalf("expected 2 budget-split system messages, got %d", len(sysMsgs))
		}
	})

	t.Run("single-oversize-untruncated", func(t *testing.T) {
		t.Parallel()
		rec := &agentPromptRecorder{}
		eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
		t.Cleanup(func() { eng.Wait() })
		tp := mustTopicTitle(t, st, "单条超预算不截断")
		big := "BIG-HEAD " + strings.Repeat("x", 13000) + " BIG-TAIL"
		enqueueBatchReturn(t, st, tp.ID, big, "", "claude", 1)
		enqueueBatchReturn(t, st, tp.ID, "SMALL-AFTER", "", "claude", 2)
		eng.tryDrainTopic(tp.ID)
		waitQueueDrained(t, eng, st, tp.ID)
		prompts := rec.prompts("claude")
		if len(prompts) != 2 {
			t.Fatalf("oversize single entry must not merge with following entry, got %d turns", len(prompts))
		}
		p0, p1 := activeTriggerSection(prompts[0]), activeTriggerSection(prompts[1])
		if !strings.Contains(p0, "BIG-HEAD") || !strings.Contains(p0, "BIG-TAIL") || strings.Contains(p0, "SMALL-AFTER") {
			t.Fatalf("oversize entry must be delivered whole without truncation: head=%q tail=%v", p0[:min(len(p0), 80)], strings.Contains(p0, "BIG-TAIL"))
		}
		if !strings.Contains(p1, "SMALL-AFTER") {
			t.Fatalf("following entry must run in its own turn")
		}
		sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)
		if len(sysMsgs) != 2 {
			t.Fatalf("expected 2 system messages, got %d", len(sysMsgs))
		}
	})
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

func TestQueueBatchOldIDsCannotDeleteOrDispatchCompactedCarrier(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	rec := &agentPromptRecorder{}
	eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
	t.Cleanup(func() { eng.Wait() })
	tp := mustTopicTitle(t, st, "旧ID不误伤")
	enqueueBatchReturn(t, st, tp.ID, "SYS-ALPHA clowder://topic/a", "GA", "claude", 1)
	enqueueBatchReturn(t, st, tp.ID, "SYS-BRAVO clowder://topic/b", "GB", "claude", 2)
	enqueueBatchReturn(t, st, tp.ID, "SYS-CHARLIE clowder://topic/c", "GC", "claude", 3)
	before, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || len(before.Items) != 3 {
		t.Fatalf("initial queue: %+v err=%v", before, err)
	}
	ids := []string{before.Items[0].ID, before.Items[1].ID, before.Items[2].ID}
	compacted := buildSpawnReturnBatchEntry(tp.ID, before.Items, eng.resolvedLocale(ctx))
	carrier, rev, err := st.CompactQueueEntriesBatch(ctx, tp.ID, before.Revision, ids, "claude", compacted)
	if err != nil {
		t.Fatalf("compact: %v", err)
	}
	if rev != before.Revision+1 {
		t.Fatalf("expected compaction revision +1, got %d", rev)
	}

	if _, err := eng.DeleteTopicQueueEntry(ctx, tp.ID, ids[0], false); err == nil {
		t.Fatalf("deleting an old compacted id must fail")
	}
	if _, err := eng.DispatchTopicQueueEntry(ctx, tp.ID, ids[1], DispatchQueueInput{
		Targets: []DispatchTargetAction{{AgentID: "claude", Mode: DispatchModeNow}},
	}); err == nil {
		t.Fatalf("dispatching an old compacted id must fail")
	}
	qs, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || len(qs.Items) != 1 || qs.Items[0].ID != carrier.ID || qs.Revision != rev {
		t.Fatalf("old-id operations must not affect compacted carrier, got %+v err=%v", qs, err)
	}
	if prompts := rec.prompts("claude"); len(prompts) != 0 {
		t.Fatalf("old-id delete/dispatch must not start turns, got %d", len(prompts))
	}

	eng.tryDrainTopic(tp.ID)
	waitQueueDrained(t, eng, st, tp.ID)
	prompts := rec.prompts("claude")
	if len(prompts) != 1 {
		t.Fatalf("compacted carrier must launch once, got %d turns", len(prompts))
	}
	trigger := activeTriggerSection(prompts[0])
	for _, want := range []string{"SYS-ALPHA", "SYS-BRAVO", "SYS-CHARLIE", "clowder://topic/a", "clowder://topic/b", "clowder://topic/c"} {
		if strings.Count(trigger, want) != 1 {
			t.Fatalf("model trigger must contain %q once, got %d", want, strings.Count(trigger, want))
		}
	}
	if sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem); len(sysMsgs) != 1 || sysMsgs[0].RoutingNote != "子话题回传汇总" {
		t.Fatalf("expected one merged system message with fixed note, got %+v", sysMsgs)
	}
}

func TestQueueBatchPauseResumeAndSecondaryCompaction(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("pause-resume-compacts-once", func(t *testing.T) {
		t.Parallel()
		rec := &agentPromptRecorder{}
		eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
		t.Cleanup(func() { eng.Wait() })
		tp := mustTopicTitle(t, st, "暂停恢复合批")
		a := enqueueBatchReturn(t, st, tp.ID, "SYS-A clowder://topic/a", "GA", "claude", 1)
		b := enqueueBatchReturn(t, st, tp.ID, "SYS-B clowder://topic/b", "GB", "claude", 2)
		if _, err := eng.SetTopicQueuePaused(ctx, tp.ID, true, "手动暂停"); err != nil {
			t.Fatalf("pause: %v", err)
		}
		pausedQs, _ := st.GetTopicQueueState(ctx, tp.ID)
		eng.tryDrainTopic(tp.ID)
		qsAfterTry, _ := st.GetTopicQueueState(ctx, tp.ID)
		if len(qsAfterTry.Items) != 2 || qsAfterTry.Revision != pausedQs.Revision || qsAfterTry.Items[0].ID != a.ID || qsAfterTry.Items[1].ID != b.ID {
			t.Fatalf("paused drain must not compact rows, got %+v", qsAfterTry)
		}
		if prompts := rec.prompts("claude"); len(prompts) != 0 {
			t.Fatalf("paused drain must not start turns, got %d", len(prompts))
		}

		if _, err := eng.SetTopicQueuePaused(ctx, tp.ID, false, ""); err != nil {
			t.Fatalf("resume: %v", err)
		}
		waitUntil(t, 5*time.Second, func() bool {
			qs, err := st.GetTopicQueueState(ctx, tp.ID)
			return err == nil && len(qs.Items) == 0 && len(rec.prompts("claude")) == 1 && len(eng.ActiveAgents(tp.ID)) == 0
		}, "resumed queue compacts and delivers")
		eng.Wait()
		trigger := activeTriggerSection(rec.prompts("claude")[0])
		if strings.Count(trigger, "SYS-A") != 1 || strings.Count(trigger, "SYS-B") != 1 {
			t.Fatalf("resumed batch trigger wrong: %q", trigger)
		}
		sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)
		if len(sysMsgs) != 1 || sysMsgs[0].RoutingNote != "子话题回传汇总" {
			t.Fatalf("expected one merged system message, got %+v", sysMsgs)
		}
	})

	t.Run("secondary-compaction-idempotent", func(t *testing.T) {
		t.Parallel()
		rec := &agentPromptRecorder{}
		eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
		t.Cleanup(func() { eng.Wait() })
		tp := mustTopicTitle(t, st, "二次合并幂等")
		enqueueBatchReturn(t, st, tp.ID, "SYS-A clowder://topic/a", "GA", "claude", 1)
		enqueueBatchReturn(t, st, tp.ID, "SYS-B clowder://topic/b", "GB", "claude", 2)
		enqueueBatchReturn(t, st, tp.ID, "SYS-C clowder://topic/c", "GC", "claude", 3)
		before, _ := st.GetTopicQueueState(ctx, tp.ID)
		loc := eng.resolvedLocale(ctx)

		firstInput := buildSpawnReturnBatchEntry(tp.ID, before.Items[:2], loc)
		if firstInput.RoutingNote != "子话题回传汇总" {
			t.Fatalf("unexpected first note: %q", firstInput.RoutingNote)
		}
		carrier1, rev1, err := st.CompactQueueEntriesBatch(ctx, tp.ID, before.Revision, []string{before.Items[0].ID, before.Items[1].ID}, "claude", firstInput)
		if err != nil || rev1 != before.Revision+1 {
			t.Fatalf("first compact: rev=%d err=%v", rev1, err)
		}
		if strings.Count(carrier1.Content, "SYS-A") != 1 || strings.Count(carrier1.Content, "SYS-B") != 1 || strings.Count(carrier1.Content, "clowder://topic/") != 2 {
			t.Fatalf("unexpected first carrier content: %q", carrier1.Content)
		}
		if strings.Count(carrier1.RoutingNote, "汇总") != 1 {
			t.Fatalf("first carrier note must be fixed once: %q", carrier1.RoutingNote)
		}

		secondBatch := []store.QueueEntry{carrier1, before.Items[2]}
		secondInput := buildSpawnReturnBatchEntry(tp.ID, secondBatch, loc)
		if secondInput.RoutingNote != "子话题回传汇总" || strings.Count(secondInput.RoutingNote, "汇总") != 1 {
			t.Fatalf("secondary compaction note must stay fixed without stacking: %q", secondInput.RoutingNote)
		}
		carrier2, rev2, err := st.CompactQueueEntriesBatch(ctx, tp.ID, rev1, []string{carrier1.ID, before.Items[2].ID}, "claude", secondInput)
		if err != nil || rev2 != rev1+1 {
			t.Fatalf("second compact: rev=%d err=%v", rev2, err)
		}
		if carrier2.ID == carrier1.ID || carrier2.ID == before.Items[2].ID {
			t.Fatalf("secondary carrier must get another fresh id: %s", carrier2.ID)
		}
		for _, oldID := range []string{carrier1.ID, before.Items[2].ID} {
			if _, err := st.GetQueueEntry(ctx, tp.ID, oldID); !errors.Is(err, store.ErrNotFound) {
				t.Fatalf("old id %s must be gone, got %v", oldID, err)
			}
		}
		for _, want := range []string{"SYS-A", "SYS-B", "SYS-C", "clowder://topic/a", "clowder://topic/b", "clowder://topic/c"} {
			if strings.Count(carrier2.Content, want) != 1 {
				t.Fatalf("secondary carrier must contain %q once, got %q", want, carrier2.Content)
			}
		}
		if strings.Count(carrier2.Content, "\n\n---\n\n") != 2 {
			t.Fatalf("secondary carrier must keep two separators, got %q", carrier2.Content)
		}
		for _, g := range []string{"GA", "GB", "GC"} {
			if strings.Count(carrier2.HandoffGoal, g) != 1 {
				t.Fatalf("secondary carrier goal missing %q once: %q", g, carrier2.HandoffGoal)
			}
		}
		qs, _ := st.GetTopicQueueState(ctx, tp.ID)
		if len(qs.Items) != 1 || qs.Items[0].ID != carrier2.ID || qs.Items[0].SourceMessageID != "" {
			t.Fatalf("expected single unmaterialized carrier before delivery, got %+v", qs.Items)
		}

		eng.tryDrainTopic(tp.ID)
		waitQueueDrained(t, eng, st, tp.ID)
		prompts := rec.prompts("claude")
		if len(prompts) != 1 {
			t.Fatalf("expected one turn for secondary carrier, got %d", len(prompts))
		}
		trigger := activeTriggerSection(prompts[0])
		for _, want := range []string{"SYS-A", "SYS-B", "SYS-C", "clowder://topic/a", "clowder://topic/b", "clowder://topic/c"} {
			if strings.Count(trigger, want) != 1 {
				t.Fatalf("model trigger must contain %q once, got %d", want, strings.Count(trigger, want))
			}
		}
		sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)
		if len(sysMsgs) != 1 || sysMsgs[0].RoutingNote != "子话题回传汇总" {
			t.Fatalf("expected one merged system message with fixed note, got %+v", sysMsgs)
		}
	})
}

func TestQueueBatchCompactionFailureKeepsRowsBlocksSameTargetAndOthersContinue(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	rec := &agentPromptRecorder{}
	eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
	t.Cleanup(func() { eng.Wait() })
	tp := mustTopicTitle(t, st, "压缩失败保序")
	a := enqueueBatchReturn(t, st, tp.ID, "SYS-A BATCH_COMPACT_FAIL clowder://topic/a", "GA", "claude", 1)
	b := enqueueBatchReturn(t, st, tp.ID, "SYS-B clowder://topic/b", "GB", "claude", 2)
	human, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID: tp.ID, SourceType: store.QueueSourceUser, Content: "HUMAN-X",
		PendingTargets: []string{"claude"}, Mode: string(ModeExecute),
		CreatedAt: time.Now().UTC().Add(3 * time.Millisecond),
	})
	if err != nil {
		t.Fatalf("enqueue human: %v", err)
	}
	enqueueBatchReturn(t, st, tp.ID, "SYS-D clowder://topic/d", "GD", "codex", 4)
	before, _ := st.GetTopicQueueState(ctx, tp.ID)
	drop := installQueueInsertFailTrigger(t, st, "BATCH_COMPACT_FAIL")

	eng.tryDrainTopic(tp.ID)
	waitUntil(t, 5*time.Second, func() bool {
		return len(rec.prompts("codex")) == 1 && len(eng.ActiveAgents(tp.ID)) == 0
	}, "codex turn completes while claude batch stays blocked")
	eng.Wait()

	if prompts := rec.prompts("claude"); len(prompts) != 0 {
		t.Fatalf("failed compaction must not start claude turns, got %d", len(prompts))
	}
	qs, _ := st.GetTopicQueueState(ctx, tp.ID)
	if len(qs.Items) != 3 || qs.Items[0].ID != a.ID || qs.Items[1].ID != b.ID || qs.Items[2].ID != human.ID || qs.Revision != before.Revision+1 {
		t.Fatalf("failed compaction must preserve rows/order and only sys-D claim bump, got %+v", qs)
	}
	sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)
	if len(sysMsgs) != 1 || !strings.Contains(sysMsgs[0].Content, "SYS-D") || strings.Contains(sysMsgs[0].Content, "SYS-A") {
		t.Fatalf("failed compaction must not create merged system message, got %+v", sysMsgs)
	}

	drop()
	eng.tryDrainTopic(tp.ID)
	waitQueueDrained(t, eng, st, tp.ID)
	prompts := rec.prompts("claude")
	if len(prompts) != 2 {
		t.Fatalf("expected batch turn then human turn after recovery, got %d", len(prompts))
	}
	p0, p1 := activeTriggerSection(prompts[0]), activeTriggerSection(prompts[1])
	if !strings.Contains(p0, "SYS-A") || !strings.Contains(p0, "SYS-B") || strings.Contains(p0, "HUMAN-X") {
		t.Fatalf("recovered batch must keep FIFO before human: %q", p0)
	}
	if !strings.Contains(p1, "HUMAN-X") {
		t.Fatalf("human entry must run after recovered batch: %q", p1)
	}
	if sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem); len(sysMsgs) != 2 {
		t.Fatalf("expected SYS-D + merged batch messages, got %+v", sysMsgs)
	}
}

func TestQueueBatchCompactedRowBoundOnCancelAndResumedOnce(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	rec := &agentPromptRecorder{}
	eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
	t.Cleanup(func() { eng.Wait() })
	tp := mustTopicTitle(t, st, "压缩后取消绑定")
	a := enqueueBatchReturn(t, st, tp.ID, "SYS-A clowder://topic/a", "GA", "claude", 1)
	b := enqueueBatchReturn(t, st, tp.ID, "SYS-B clowder://topic/b", "GB", "claude", 2)

	hit, release := installFirstMessageTap(t, eng, "SYS-A")
	drainDone := make(chan struct{})
	go func() {
		defer close(drainDone)
		eng.tryDrainTopic(tp.ID)
	}()
	waitSignal(t, hit, "timed out waiting for compacted message publish")
	eng.CancelRunningKeepQueue(tp.ID, "")
	release()
	waitSignal(t, drainDone, "tryDrainTopic did not return")
	assertEngineWaitReturns(t, eng, 3*time.Second)

	qs, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || !qs.Paused || len(qs.Items) != 1 {
		t.Fatalf("expected paused single compacted carrier, got %+v err=%v", qs, err)
	}
	item := qs.Items[0]
	if item.ID == a.ID || item.ID == b.ID || item.SourceMessageID == "" {
		t.Fatalf("compacted carrier must have new id and bound SourceMessageID, got %+v", item)
	}
	if !strings.Contains(item.Content, "SYS-A") || !strings.Contains(item.Content, "SYS-B") {
		t.Fatalf("compacted carrier lost content: %q", item.Content)
	}
	sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)
	if len(sysMsgs) != 1 || sysMsgs[0].ID != item.SourceMessageID {
		t.Fatalf("expected one system message bound to carrier, got %+v", sysMsgs)
	}
	msgID := sysMsgs[0].ID
	if prompts := rec.prompts("claude"); len(prompts) != 0 {
		t.Fatalf("stop after compaction must not start model turns, got %d", len(prompts))
	}

	if _, err := eng.SetTopicQueuePaused(ctx, tp.ID, false, ""); err != nil {
		t.Fatalf("resume: %v", err)
	}
	waitUntil(t, 5*time.Second, func() bool {
		qs, err := st.GetTopicQueueState(ctx, tp.ID)
		return err == nil && len(qs.Items) == 0 && len(rec.prompts("claude")) == 1 && len(eng.ActiveAgents(tp.ID)) == 0
	}, "resumed bound carrier delivers once")
	eng.Wait()
	prompts := rec.prompts("claude")
	trigger := activeTriggerSection(prompts[0])
	if strings.Count(trigger, "SYS-A") != 1 || strings.Count(trigger, "SYS-B") != 1 {
		t.Fatalf("resumed carrier prompt wrong: %q", trigger)
	}
	sysMsgs = countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)
	if len(sysMsgs) != 1 || sysMsgs[0].ID != msgID {
		t.Fatalf("resuming bound carrier must reuse the same system message, got %+v", sysMsgs)
	}
}

func TestQueueBatchCompactedRowBoundOnDrainAndResumedOnce(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	rec := &agentPromptRecorder{}
	eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
	t.Cleanup(func() { eng.Wait() })
	tp := mustTopicTitle(t, st, "压缩后排空绑定")
	enqueueBatchReturn(t, st, tp.ID, "SYS-A clowder://topic/a", "GA", "claude", 1)
	enqueueBatchReturn(t, st, tp.ID, "SYS-B clowder://topic/b", "GB", "claude", 2)

	hit, release := installFirstMessageTap(t, eng, "SYS-A")
	drainDone := make(chan struct{})
	go func() {
		defer close(drainDone)
		eng.tryDrainTopic(tp.ID)
	}()
	waitSignal(t, hit, "timed out waiting for compacted message publish")
	eng.EnterDrainMode(nil)
	release()
	waitSignal(t, drainDone, "tryDrainTopic did not return during drain")
	assertEngineWaitReturns(t, eng, 3*time.Second)

	qs, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || qs.Paused || len(qs.Items) != 1 || qs.Items[0].SourceMessageID == "" {
		t.Fatalf("drain after compaction must keep bound carrier row, got %+v err=%v", qs, err)
	}
	sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)
	if len(sysMsgs) != 1 || sysMsgs[0].ID != qs.Items[0].SourceMessageID {
		t.Fatalf("expected one system message bound during drain, got %+v", sysMsgs)
	}
	msgID := sysMsgs[0].ID
	if prompts := rec.prompts("claude"); len(prompts) != 0 {
		t.Fatalf("drain stop must not start model turns, got %d", len(prompts))
	}

	eng.ExitDrainMode()
	eng.tryDrainTopic(tp.ID)
	waitQueueDrained(t, eng, st, tp.ID)
	prompts := rec.prompts("claude")
	if len(prompts) != 1 {
		t.Fatalf("expected one resumed turn, got %d", len(prompts))
	}
	trigger := activeTriggerSection(prompts[0])
	if strings.Count(trigger, "SYS-A") != 1 || strings.Count(trigger, "SYS-B") != 1 {
		t.Fatalf("resumed drained carrier prompt wrong: %q", trigger)
	}
	sysMsgs = countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)
	if len(sysMsgs) != 1 || sysMsgs[0].ID != msgID {
		t.Fatalf("resumed drained carrier must reuse same message, got %+v", sysMsgs)
	}
}

func TestQueueBatchCompactedRowBoundOnQueueFullAndResumedOnce(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var mu sync.Mutex
	callCount := map[string]int{}
	triggers := map[string][]string{}
	longStarted := make(chan struct{}, 1)
	releaseLong := make(chan struct{})
	var releaseOnce sync.Once
	releaseTurn := func() { releaseOnce.Do(func() { close(releaseLong) }) }
	eng, st := setupTestEngineWithAgents(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		callCount[req.AgentID]++
		n := callCount[req.AgentID]
		triggers[req.AgentID] = append(triggers[req.AgentID], activeTriggerSection(req.Prompt))
		mu.Unlock()
		if req.AgentID == "claude" && n == 1 {
			select {
			case longStarted <- struct{}{}:
			default:
			}
			<-releaseLong
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	}, defaultTestAgents()...)
	t.Cleanup(func() { eng.Wait() })
	t.Cleanup(releaseTurn)
	tp := mustTopicTitle(t, st, "压缩后满队绑定")
	enqueueBatchReturn(t, st, tp.ID, "SYS-A clowder://topic/a", "GA", "claude", 1)
	enqueueBatchReturn(t, st, tp.ID, "SYS-B clowder://topic/b", "GB", "claude", 2)

	longMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser,
		Content: "LONG-TASK", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatalf("create long msg: %v", err)
	}
	dummyMsgs := make([]store.Message, 0, MaxQueueDepth)
	for i := 0; i < MaxQueueDepth; i++ {
		msg, err := st.CreateMessage(ctx, store.Message{
			TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser,
			Content: fmt.Sprintf("DUMMY-%d", i), Status: store.StatusComplete,
		})
		if err != nil {
			t.Fatalf("create dummy msg %d: %v", i, err)
		}
		dummyMsgs = append(dummyMsgs, msg)
	}

	hit, release := installFirstMessageTap(t, eng, "SYS-A")
	drainDone := make(chan struct{})
	go func() {
		defer close(drainDone)
		eng.tryDrainTopic(tp.ID)
	}()
	waitSignal(t, hit, "timed out waiting for compacted message publish")
	if err := eng.enqueue(queuedTask{
		topicID: tp.ID, agentID: "claude", trigger: longMsg, replyChannel: store.ChannelPublic,
	}); err != nil {
		t.Fatalf("enqueue long task: %v", err)
	}
	waitSignal(t, longStarted, "long task did not start during tap")
	for i, msg := range dummyMsgs {
		if err := eng.enqueue(queuedTask{
			topicID: tp.ID, agentID: "claude", trigger: msg, replyChannel: store.ChannelPublic,
		}); err != nil {
			t.Fatalf("enqueue dummy %d: %v", i, err)
		}
	}
	eng.mu.Lock()
	queueLen := len(eng.slots[slotKey{topicID: tp.ID, agentID: "claude"}].queue)
	eng.mu.Unlock()
	if queueLen != MaxQueueDepth {
		t.Fatalf("expected full queue len=%d, got %d", MaxQueueDepth, queueLen)
	}
	release()
	waitSignal(t, drainDone, "tryDrainTopic did not return after ErrQueueFull")

	qs, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || len(qs.Items) != 1 || qs.Items[0].SourceMessageID == "" {
		t.Fatalf("ErrQueueFull must keep bound compacted carrier, got %+v err=%v", qs, err)
	}
	sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)
	if len(sysMsgs) != 1 || sysMsgs[0].ID != qs.Items[0].SourceMessageID {
		t.Fatalf("expected one bound system message after ErrQueueFull, got %+v", sysMsgs)
	}
	msgID := sysMsgs[0].ID
	mu.Lock()
	callsBeforeRelease := callCount["claude"]
	mu.Unlock()
	if callsBeforeRelease != 1 {
		t.Fatalf("batch must not start while queue is full; claude calls=%d", callsBeforeRelease)
	}

	releaseTurn()
	waitUntil(t, 10*time.Second, func() bool {
		mu.Lock()
		calls := callCount["claude"]
		mu.Unlock()
		qs, err := st.GetTopicQueueState(ctx, tp.ID)
		return err == nil && len(qs.Items) == 0 && calls == 1+MaxQueueDepth+1 && len(eng.ActiveAgents(tp.ID)) == 0
	}, "long turn + queued dummies + bound batch all delivered")
	eng.Wait()

	mu.Lock()
	claudeTriggers := append([]string(nil), triggers["claude"]...)
	mu.Unlock()
	if len(claudeTriggers) != 1+MaxQueueDepth+1 {
		t.Fatalf("expected %d claude turns, got %d", 2+MaxQueueDepth, len(claudeTriggers))
	}
	batchTrigger := claudeTriggers[len(claudeTriggers)-1]
	if strings.Count(batchTrigger, "SYS-A") != 1 || strings.Count(batchTrigger, "SYS-B") != 1 {
		t.Fatalf("bound batch delivered wrong trigger: %q", batchTrigger)
	}
	joined := strings.Join(claudeTriggers, "\n---\n")
	for i := 0; i < MaxQueueDepth; i++ {
		if !strings.Contains(joined, fmt.Sprintf("DUMMY-%d", i)) {
			t.Fatalf("queued dummy %d was lost", i)
		}
	}
	sysMsgs = countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)
	if len(sysMsgs) != 1 || sysMsgs[0].ID != msgID {
		t.Fatalf("bound batch must reuse original system message, got %+v", sysMsgs)
	}
}

func TestQueueBatchCompactSuccessThenMaterializeFailureKeepsCarrierAndOrder(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	rec := &agentPromptRecorder{}
	eng, st := setupTestEngineWithAgents(t, rec.handler, defaultTestAgents()...)
	t.Cleanup(func() { eng.Wait() })
	tp := mustTopicTitle(t, st, "物化失败保留载体")
	a := enqueueBatchReturn(t, st, tp.ID, "SYS-A BATCH_MAT_FAIL clowder://topic/a", "GA", "claude", 1)
	b := enqueueBatchReturn(t, st, tp.ID, "SYS-B clowder://topic/b", "GB", "claude", 2)
	human, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID: tp.ID, SourceType: store.QueueSourceUser, Content: "HUMAN-Y",
		PendingTargets: []string{"claude"}, Mode: string(ModeExecute),
		CreatedAt: time.Now().UTC().Add(3 * time.Millisecond),
	})
	if err != nil {
		t.Fatalf("enqueue human: %v", err)
	}
	enqueueBatchReturn(t, st, tp.ID, "SYS-D clowder://topic/d", "GD", "codex", 4)
	before, _ := st.GetTopicQueueState(ctx, tp.ID)
	drop := installMessageInsertFailTrigger(t, st, "BATCH_MAT_FAIL")

	eng.tryDrainTopic(tp.ID)
	waitUntil(t, 5*time.Second, func() bool {
		return len(rec.prompts("codex")) == 1 && len(eng.ActiveAgents(tp.ID)) == 0
	}, "codex delivered while claude materialize failed")
	eng.Wait()

	if prompts := rec.prompts("claude"); len(prompts) != 0 {
		t.Fatalf("materialize failure must not start claude turns, got %d", len(prompts))
	}
	qs, _ := st.GetTopicQueueState(ctx, tp.ID)
	if len(qs.Items) != 2 {
		t.Fatalf("expected compacted carrier + human, got %+v", qs.Items)
	}
	carrier := qs.Items[0]
	if carrier.ID == a.ID || carrier.ID == b.ID || carrier.SourceMessageID != "" {
		t.Fatalf("compacted carrier must stay unmaterialized with fresh id, got %+v", carrier)
	}
	if !strings.Contains(carrier.Content, "SYS-A") || !strings.Contains(carrier.Content, "SYS-B") {
		t.Fatalf("compacted carrier lost content: %q", carrier.Content)
	}
	if qs.Items[1].ID != human.ID {
		t.Fatalf("human entry must stay after failed carrier, got %+v", qs.Items)
	}
	if qs.Revision != before.Revision+2 {
		t.Fatalf("expected compaction + codex claim bumps (before+2=%d), got %d", before.Revision+2, qs.Revision)
	}
	sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)
	if len(sysMsgs) != 1 || !strings.Contains(sysMsgs[0].Content, "SYS-D") || strings.Contains(sysMsgs[0].Content, "BATCH_MAT_FAIL") {
		t.Fatalf("materialize failure must not persist merged message, got %+v", sysMsgs)
	}

	drop()
	eng.tryDrainTopic(tp.ID)
	waitQueueDrained(t, eng, st, tp.ID)
	prompts := rec.prompts("claude")
	if len(prompts) != 2 {
		t.Fatalf("expected carrier batch then human turn, got %d", len(prompts))
	}
	p0, p1 := activeTriggerSection(prompts[0]), activeTriggerSection(prompts[1])
	if !strings.Contains(p0, "SYS-A") || !strings.Contains(p0, "SYS-B") || strings.Contains(p0, "HUMAN-Y") {
		t.Fatalf("recovered carrier must stay before human: %q", p0[:min(len(p0), 300)])
	}
	if !strings.Contains(p1, "HUMAN-Y") {
		t.Fatalf("human must run after recovered carrier: %q", p1)
	}
	if sysMsgs := countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem); len(sysMsgs) != 2 {
		t.Fatalf("expected SYS-D + merged carrier system messages, got %+v", sysMsgs)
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
			var triggerMu sync.Mutex
			var triggers []string
			eng, st := setupTestEngineWithAgents(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				triggerMu.Lock()
				triggers = append(triggers, activeTriggerSection(req.Prompt))
				triggerMu.Unlock()
				time.Sleep(2 * time.Millisecond)
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
			}, defaultTestAgents()...)
			t.Cleanup(func() { eng.Wait() })
			tp := mustTopicTitle(t, st, "并发控制-"+name)
			for i := 0; i < 6; i++ {
				enqueueBatchReturn(t, st, tp.ID, fmt.Sprintf("MARK-%d clowder://topic/t%d", i, i), "", "claude", i+1)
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
			triggerMu.Lock()
			received := strings.Join(triggers, "\n---\n")
			triggerMu.Unlock()
			for i := 0; i < 6; i++ {
				marker := fmt.Sprintf("MARK-%d ", i)
				dbCount := strings.Count(all, marker)
				modelCount := strings.Count(received, marker)
				if dbCount > 1 || modelCount > 1 {
					t.Fatalf("marker %d duplicated: db=%d model=%d\nDB:%s\nMODEL:%s", i, dbCount, modelCount, all, received)
				}
				if withCancel {
					continue
				}
				expected := 1
				if i == deletedMarker {
					expected = 0
				}
				if dbCount != expected || modelCount != expected {
					t.Fatalf("marker %d expected %d (deletedMarker=%d, 0 loss/dup required): db=%d model=%d", i, expected, deletedMarker, dbCount, modelCount)
				}
			}
			qs, err := st.GetTopicQueueState(ctx, tp.ID)
			if err != nil || len(qs.Items) != 0 {
				t.Fatalf("expected empty queue after concurrent controls, got %+v err=%v", qs, err)
			}
		})
	}
}

func TestQueueBatchUserQueueFullPreservesFIFO(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var rec agentPromptRecorder
	started, unblock := make(chan struct{}), make(chan struct{})
	var first sync.Once
	eng, st := setupTestEngineWithAgents(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		first.Do(func() { close(started); <-unblock })
		rec.handler(ctx, req, emit)
	}, defaultTestAgents()...)
	t.Cleanup(func() { eng.Wait() })
	resume := sync.OnceFunc(func() { close(unblock) })
	defer resume()
	tp := mustTopicTitle(t, st, "FIFO")
	a, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID: tp.ID, SourceType: store.QueueSourceUser, Content: "USER-A",
		PendingTargets: []string{"claude"}, Mode: string(ModeExecute),
	})
	if err != nil {
		t.Fatal(err)
	}
	b := enqueueBatchReturn(t, st, tp.ID, "SYS-B", "GB", "claude", 1)
	c := enqueueBatchReturn(t, st, tp.ID, "SYS-C", "GC", "claude", 2)
	hit, release := installFirstMessageTap(t, eng, "USER-A")
	defer release()
	done := make(chan struct{})
	go func() {
		defer close(done)
		eng.tryDrainTopic(tp.ID)
	}()
	waitSignal(t, hit, "user message not published")
	for i := 0; i <= MaxQueueDepth; i++ {
		msg, err := st.CreateMessage(ctx, store.Message{
			TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser,
			Content: fmt.Sprintf("busy-%d", i), Status: store.StatusComplete,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := eng.enqueue(queuedTask{topicID: tp.ID, agentID: "claude", trigger: msg, replyChannel: store.ChannelPublic}); err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			waitSignal(t, started, "busy turn did not start")
		}
	}
	release()
	waitSignal(t, done, "full queue drain stalled")
	qs, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil || len(qs.Items) != 3 || qs.Items[0].ID != a.ID || qs.Items[0].SourceMessageID == "" ||
		qs.Items[1].ID != b.ID || qs.Items[2].ID != c.ID || qs.Items[1].SourceMessageID != "" || qs.Items[2].SourceMessageID != "" ||
		len(countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)) != 0 {
		t.Fatalf("want bound A and untouched B/C, got %+v err=%v", qs, err)
	}
	resume()
	waitQueueDrained(t, eng, st, tp.ID)
	got := rec.prompts("claude")
	for i := range got {
		got[i] = activeTriggerSection(got[i])
	}
	for marker, index := range map[string]int{"USER-A": MaxQueueDepth + 1, "SYS-B": MaxQueueDepth + 2, "SYS-C": MaxQueueDepth + 2} {
		if len(got) != MaxQueueDepth+3 || !strings.Contains(got[index], marker) || strings.Count(strings.Join(got, "\n"), marker) != 1 {
			t.Fatalf("expected %s once at turn index %d, got %q", marker, index, got)
		}
	}
}
