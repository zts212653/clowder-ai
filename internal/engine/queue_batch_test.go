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

type promptLog struct {
	mu sync.Mutex
	by map[string][]string
}

func (l *promptLog) handler(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
	l.mu.Lock()
	p := req.Prompt
	if i := strings.LastIndex(p, "[/对话历史]"); i >= 0 {
		p = p[i+len("[/对话历史]"):]
	}
	if i := strings.Index(p, "[话题标题]"); i >= 0 {
		p = p[:i]
	}
	l.by[req.AgentID] = append(l.by[req.AgentID], p)
	l.mu.Unlock()
	emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
}

func (l *promptLog) get(agent string) []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]string(nil), l.by[agent]...)
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}

func logEngine(t *testing.T) (*Engine, *store.Store, *promptLog) {
	l := promptLog{by: map[string][]string{}}
	eng, st := setupTestEngineWithAgents(t, l.handler, defaultTestAgents()...)
	t.Cleanup(eng.Wait)
	return eng, st, &l
}

func sysEntry(t *testing.T, st *store.Store, topicID, content, goal, target string, ms int) store.QueueEntry {
	e, _, err := st.EnqueueTopicEntry(context.Background(), store.QueueEntry{
		TopicID: topicID, SourceType: store.QueueSourceSystem, SenderName: "子话题回传",
		Content: content, HandoffGoal: goal, PendingTargets: []string{target},
		Mode: string(ModeExecute), CreatedAt: time.Now().UTC().Add(time.Duration(ms) * time.Millisecond),
	})
	must(err)
	return e
}

func drainQueue(t *testing.T, eng *Engine, st *store.Store, id string) {
	waitUntil(t, 10*time.Second, func() bool {
		qs, err := st.GetTopicQueueState(context.Background(), id)
		return err == nil && len(qs.Items) == 0 && len(eng.ActiveAgents(id)) == 0
	}, "queue drained")
	eng.Wait()
}

func TestQueueBatchMergeAndBudget(t *testing.T) {
	t.Parallel()
	eng, st, log := logEngine(t)
	tp := mustTopicTitle(t, st, "合批")
	sysEntry(t, st, tp.ID, "SYS-A [a](clowder://topic/a)", "GA", "claude", 1)
	sysEntry(t, st, tp.ID, "SYS-B [b](clowder://topic/b)", "GB", "claude", 2)
	sysEntry(t, st, tp.ID, "SYS-C [c](clowder://topic/c)", "GC", "claude", 3)
	eng.tryDrainTopic(tp.ID)
	drainQueue(t, eng, st, tp.ID)
	ps := log.get("claude")
	if len(ps) != 1 {
		t.Fatalf("want 1 turn, got %d", len(ps))
	}
	for _, w := range []string{"SYS-A", "SYS-B", "SYS-C", "GA", "GB", "GC", "clowder://topic/a", "clowder://topic/b", "clowder://topic/c"} {
		if strings.Count(ps[0], w) != 1 {
			t.Fatalf("%q count=%d in %q", w, strings.Count(ps[0], w), ps[0])
		}
	}
	after, _ := st.GetTopicQueueState(context.Background(), tp.ID)
	if msgs := mustMessages(t, st, tp.ID); len(after.Items) != 0 || len(countSenderMessages(msgs, store.SenderSystem)) != 0 || len(msgs) != 1 || msgs[0].RoutingNote == "" {
		t.Fatalf("merge delete/bubble wrong: %+v", after)
	}
	bt := mustTopicTitle(t, st, "预算")
	goal := strings.Repeat("g", 4500)
	for i := 0; i < 3; i++ {
		sysEntry(t, st, bt.ID, fmt.Sprintf("OBJ-%d", i), goal, "claude", i+1)
	}
	sysEntry(t, st, bt.ID, "BIG-HEAD "+strings.Repeat("x", 13000)+" BIG-END", "", "codex", 10)
	sysEntry(t, st, bt.ID, "AFTER-BIG", "", "codex", 11)
	eng.tryDrainTopic(bt.ID)
	drainQueue(t, eng, st, bt.ID)
	if ps := log.get("claude")[1:]; len(ps) != 2 || !strings.Contains(ps[0], "OBJ-0") || !strings.Contains(ps[0], "OBJ-1") || strings.Contains(ps[0], "OBJ-2") || !strings.Contains(ps[1], "OBJ-2") {
		t.Fatalf("goal budget split wrong: %d", len(ps))
	}
	if xp := log.get("codex"); len(xp) != 2 || !strings.Contains(xp[0], "BIG-HEAD") || !strings.Contains(xp[0], "BIG-END") || strings.Contains(xp[0], "AFTER-BIG") || !strings.Contains(xp[1], "AFTER-BIG") {
		t.Fatalf("oversize single truncated or merged: %q", xp)
	}
}

func TestQueueBatchTruncationAndOtherAgentConcurrency(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	log := promptLog{by: map[string][]string{}}
	startedC, startedX, release := make(chan struct{}, 16), make(chan struct{}, 16), make(chan struct{})
	eng, st := setupTestEngineWithAgents(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "claude" {
			startedC <- struct{}{}
			waitSignal(t, release, "release claude")
		} else {
			startedX <- struct{}{}
		}
		log.handler(context.Background(), req, emit)
	}, defaultTestAgents()...)
	t.Cleanup(eng.Wait)
	tp := mustTopicTitle(t, st, "截断并发")
	sysEntry(t, st, tp.ID, "SYS-A", "", "claude", 1)
	sysEntry(t, st, tp.ID, "SYS-B", "", "claude", 2)
	_, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{TopicID: tp.ID, SourceType: store.QueueSourceUser, Content: "HUMAN-X", PendingTargets: []string{"claude"}, Mode: string(ModeExecute), CreatedAt: time.Now().UTC().Add(3 * time.Millisecond)})
	must(err)
	sysEntry(t, st, tp.ID, "SYS-C", "", "codex", 4)
	_, _, err = st.EnqueueTopicEntry(ctx, store.QueueEntry{TopicID: tp.ID, SourceType: store.QueueSourceSystem, Content: "MULTI", PendingTargets: []string{"claude", "codex"}, Mode: string(ModeExecute), CreatedAt: time.Now().UTC().Add(5 * time.Millisecond)})
	must(err)
	pre, err := st.CreateMessage(ctx, store.Message{TopicID: tp.ID, SenderType: store.SenderSystem, Content: "PRE", Status: store.StatusComplete})
	must(err)
	_, _, err = st.EnqueueTopicEntry(ctx, store.QueueEntry{TopicID: tp.ID, SourceType: store.QueueSourceSystem, SourceMessageID: pre.ID, SenderName: "子话题回传", Content: pre.Content, PendingTargets: []string{"claude"}, Mode: string(ModeExecute), CreatedAt: time.Now().UTC().Add(6 * time.Millisecond)})
	must(err)
	sysEntry(t, st, tp.ID, "SYS-D", "", "claude", 7)
	eng.tryDrainTopic(tp.ID)
	waitSignal(t, startedC, "claude not started")
	waitSignal(t, startedX, "codex blocked")
	close(release)
	drainQueue(t, eng, st, tp.ID)
	cp := log.get("claude")
	if len(cp) != 5 || !strings.Contains(cp[0], "SYS-A") || !strings.Contains(cp[0], "SYS-B") || strings.Contains(cp[0], "SYS-C") || !strings.Contains(cp[1], "HUMAN-X") || !strings.Contains(cp[2], "MULTI") || !strings.Contains(cp[3], "PRE") || !strings.Contains(cp[4], "SYS-D") {
		t.Fatalf("barrier order claude=%q", cp)
	}
	if xp := log.get("codex"); len(xp) != 2 || !strings.Contains(xp[0], "SYS-C") || !strings.Contains(xp[1], "MULTI") {
		t.Fatalf("codex prompt=%q", xp)
	}
}

func TestQueueBatchPauseCancelDeleteFailure(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	for _, mode := range []string{"pause", "cancel", "delete-fail"} {
		eng, st, log := logEngine(t)
		tp := mustTopicTitle(t, st, mode)
		a := sysEntry(t, st, tp.ID, "SYS-A", "", "claude", 1)
		b := sysEntry(t, st, tp.ID, "SYS-B", "", "claude", 2)
		if mode == "delete-fail" {
			db, err := sql.Open("sqlite", fmt.Sprintf("file:%s?_pragma=busy_timeout(5000)", st.Path()))
			must(err)
			_, err = db.Exec(`CREATE TRIGGER fail_del BEFORE DELETE ON queue_entries WHEN OLD.content LIKE '%SYS-A%' BEGIN SELECT RAISE(ABORT, 'del'); END`)
			must(err)
			t.Cleanup(func() { _, _ = db.Exec(`DROP TRIGGER IF EXISTS fail_del`); _ = db.Close() })
		} else if mode == "pause" {
			_, _ = eng.SetTopicQueuePaused(ctx, tp.ID, true, "p")
		} else {
			eng.StopRunning(tp.ID, "")
		}
		eng.tryDrainTopic(tp.ID)
		if mode == "delete-fail" {
			waitUntil(t, 3*time.Second, func() bool { return len(log.get("claude")) == 1 }, "model turn started")
		}
		qs, _ := st.GetTopicQueueState(ctx, tp.ID)
		if !qs.Paused || len(qs.Items) != 2 || qs.Items[0].ID != a.ID || qs.Items[1].ID != b.ID || len(countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)) != 0 {
			t.Fatalf("%s rows not preserved: %+v", mode, qs)
		}
		if mode == "delete-fail" {
			continue
		}
		if len(log.get("claude")) != 0 {
			t.Fatalf("%s started model unexpectedly", mode)
		}
		_, _ = eng.SetTopicQueuePaused(ctx, tp.ID, false, "")
		drainQueue(t, eng, st, tp.ID)
		if ps := log.get("claude"); len(ps) != 1 || !strings.Contains(ps[0], "SYS-A") || !strings.Contains(ps[0], "SYS-B") || len(countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)) != 0 {
			t.Fatalf("%s resume delivery wrong: %q", mode, ps)
		}
	}
}

func TestQueueBatchUserQueueFullPreservesFIFO(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	for _, human := range []bool{true, false} {
		eng, st, log := logEngine(t)
		tp := mustTopicTitle(t, st, "满队FIFO")
		event, n := "topic_updated", 0
		if human {
			event, n = "message_created", 1
			_, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{TopicID: tp.ID, SourceType: store.QueueSourceUser, Content: "USER-A", PendingTargets: []string{"claude"}, Mode: string(ModeExecute)})
			must(err)
		}
		b := sysEntry(t, st, tp.ID, "SYS-B", "", "claude", 1)
		c := sysEntry(t, st, tp.ID, "SYS-C", "", "claude", 2)
		key := slotKey{topicID: tp.ID, agentID: "claude"}
		eng.Broker().SetTap(func(id string, ev SSEEvent) {
			if id == tp.ID && ev.Type == event {
				eng.mu.Lock()
				eng.slots[key] = &agentSlot{busy: true, queue: make([]queuedTask, MaxQueueDepth)}
				eng.mu.Unlock()
			}
		})
		eng.tryDrainTopic(tp.ID)
		eng.Broker().SetTap(nil)
		qs, err := st.GetTopicQueueState(ctx, tp.ID)
		if err != nil || len(qs.Items) != n+2 || (human && qs.Items[0].SourceMessageID == "") ||
			qs.Items[n].ID != b.ID || qs.Items[n+1].ID != c.ID || len(countSenderMessages(mustMessages(t, st, tp.ID), store.SenderSystem)) != 0 {
			t.Fatalf("full queue must keep A bound and B/C intact: %+v", qs)
		}
		eng.mu.Lock()
		delete(eng.slots, key)
		eng.mu.Unlock()
		eng.tryDrainTopic(tp.ID)
		drainQueue(t, eng, st, tp.ID)
		if ps := log.get("claude"); len(ps) != n+1 || (human && !strings.Contains(ps[0], "USER-A")) ||
			strings.Count(ps[n], "SYS-B") != 1 || strings.Count(ps[n], "SYS-C") != 1 {
			t.Fatalf("FIFO recovery wrong: %q", ps)
		}
	}

}
func TestQueueBatchClearDuringDelivery(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st, log := logEngine(t)
	tp := mustTopicTitle(t, st, "clear")
	sysEntry(t, st, tp.ID, "SYS-A", "", "claude", 1)
	sysEntry(t, st, tp.ID, "SYS-B", "", "claude", 2)
	db, err := sql.Open("sqlite", st.Path())
	must(err)
	defer db.Close()
	// Commit the concurrent clear once enqueue succeeds, before batch DELETE can write.
	ready := make(chan *sql.Tx, 1)
	eng.Broker().SetTap(func(id string, ev SSEEvent) {
		if id == tp.ID && ev.Type == "topic_updated" {
			eng.Broker().SetTap(nil)
			tx, err := db.Begin()
			must(err)
			_, err = tx.Exec("DELETE FROM queue_entries WHERE topic_id=?", tp.ID)
			must(err)
			ready <- tx
		}
	})
	done := make(chan struct{})
	go func() { defer close(done); eng.tryDrainTopic(tp.ID) }()
	tx := waitSignal(t, ready, "clear not started")
	defer tx.Rollback()
	waitUntil(t, 3*time.Second, func() bool { return len(eng.ActiveAgents(tp.ID)) > 0 }, "batch accepted")
	must(tx.Commit())
	waitSignal(t, done, "batch delete stalled")
	drainQueue(t, eng, st, tp.ID)
	if qs, err := st.GetTopicQueueState(ctx, tp.ID); err != nil || qs.Paused || len(qs.Items) != 0 {
		t.Fatalf("clear must leave empty queue running: %+v err=%v", qs, err)
	}
	_, err = eng.enqueuePersistentEntry(ctx, store.QueueEntry{TopicID: tp.ID, SourceType: store.QueueSourceUser, Content: "NEXT", PendingTargets: []string{"claude"}, Mode: string(ModeExecute)})
	must(err)
	drainQueue(t, eng, st, tp.ID)
	if ps := log.get("claude"); len(ps) != 2 || !strings.Contains(ps[1], "NEXT") {
		t.Fatalf("unexpected deliveries: %q", ps)
	}
}

func BenchmarkSpawnReturnQueueBatch(b *testing.B) {
	small := "子话题 [bench](clowder://topic/bench) 已完成收口：\n\n" + strings.Repeat("x", 64)
	real := "子话题 [bench](clowder://topic/bench) 已完成收口：\n\n" + strings.Repeat("x", 1360)
	names, contents := []string{"short-4", "short-9", "short-100", "long-4", "long-9", "long-100"}, []string{small, small, small, real, real, real}
	for idx, n := range []int{4, 9, 100, 4, 9, 100} {
		cname, content, cgoal := names[idx], contents[idx], ""
		if idx >= 3 {
			cgoal = strings.Repeat("g", 100)
		}
		b.Run(cname, func(b *testing.B) {
			st := openTestStore(b, "")
			seedAgents(b, st, defaultTestAgents()...)
			var turns atomic.Int64
			eng := newMockEngine(st, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
				turns.Add(1)
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
			})
			defer eng.Wait()
			var total int64
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				b.StopTimer()
				tp, err := st.CreateTopic(context.Background(), store.Topic{Title: fmt.Sprintf("%s-%d", cname, i)}, nil)
				must(err)
				for j := 0; j < n; j++ {
					_, _, err := st.EnqueueTopicEntry(context.Background(), store.QueueEntry{
						TopicID: tp.ID, SourceType: store.QueueSourceSystem, SenderName: "子话题回传",
						Content: fmt.Sprintf("%s-%d", content, j), HandoffGoal: cgoal, PendingTargets: []string{"claude"},
						Mode: string(ModeExecute), CreatedAt: time.Now().UTC().Add(time.Duration(j) * time.Microsecond)})
					must(err)
				}
				turns.Store(0)
				b.StartTimer()
				eng.tryDrainTopic(tp.ID)
				eng.Wait()
				b.StopTimer()
				total += turns.Load()
			}
			b.ReportMetric(float64(total)/float64(b.N), "turns/op")
		})
	}
}

func TestSubtopicReturnCountsEndlessRoundAndFreshSession(t *testing.T) {
	t.Parallel()
	var claudeReq runtime.RunRequest
	var claudeN atomic.Int32
	releaseCodex := make(chan struct{})
	eng, st := setupEngineWithSelf(t, func(eng *Engine, _ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "codex" {
			<-releaseCodex
		} else {
			claudeReq = req
			claudeN.Add(1)
			if req.Trigger != nil {
				_, _ = eng.store.SetTopicEndlessMode(context.Background(), req.Trigger.TopicID, false)
			}
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	}, defaultTestAgents()[:2]...)
	eng.SetEndlessTuningForTest(nil, time.Hour, time.Hour, 2)
	tp1 := mustTopic(t, st, store.Topic{Title: "rsi-single", LeadAgentID: "claude", EndlessMode: true, EndlessGoal: "goal", EndlessRounds: 1})
	must(st.UpsertAgentSession(context.Background(), store.AgentSession{TopicID: tp1.ID, AgentID: "claude", CLISessionID: "old"}))
	sysEntry(t, st, tp1.ID, "RETURN-SINGLE", "review single", "claude", 1)
	eng.tryDrainTopic(tp1.ID)
	drainQueue(t, eng, st, tp1.ID)
	if got := claudeReq; got.SessionID != "" || !strings.Contains(got.Prompt, "RETURN-SINGLE") || !strings.Contains(got.Prompt, "[RSI 模式 · 第 2 轮自动续推]") || !strings.Contains(got.Prompt, "[系统自动换气]") || !strings.Contains(got.Prompt, "[周期偏航自检]") || got.Trigger == nil || got.Trigger.SenderType != "system" || !strings.Contains(got.Trigger.Content, "RETURN-SINGLE") || mustGetTopic(t, st, tp1.ID).EndlessRounds != 2 || claudeN.Load() != 1 {
		t.Fatalf("single boundary wrong: trigger=%+v prompt:\n%s", got.Trigger, got.Prompt)
	}
	tp2 := mustTopic(t, st, store.Topic{Title: "rsi-batch", LeadAgentID: "claude", EndlessMode: true, EndlessGoal: "goal"})
	sysEntry(t, st, tp2.ID, "BATCH-A", "goal-a", "claude", 1)
	sysEntry(t, st, tp2.ID, "BATCH-B", "goal-b", "claude", 2)
	eng.tryDrainTopic(tp2.ID)
	drainQueue(t, eng, st, tp2.ID)
	if got := claudeReq; claudeN.Load() != 2 || mustGetTopic(t, st, tp2.ID).EndlessRounds != 1 || !strings.Contains(got.Prompt, "BATCH-A") || !strings.Contains(got.Prompt, "BATCH-B") || !strings.Contains(got.Prompt, "[RSI 模式 · 第 1 轮自动续推]") || got.Trigger == nil || !strings.Contains(got.Trigger.Content, "BATCH-A") {
		t.Fatalf("batch return wrong: turns=%d rounds=%d trigger=%+v prompt:\n%s", claudeN.Load(), mustGetTopic(t, st, tp2.ID).EndlessRounds, got.Trigger, got.Prompt)
	}
	for _, tc := range []struct {
		title   string
		lead    string
		endless bool
	}{{"non-rsi", "claude", false}, {"non-lead-rsi", "codex", true}} {
		tp := mustTopic(t, st, store.Topic{Title: tc.title, LeadAgentID: tc.lead, EndlessMode: tc.endless, EndlessGoal: "goal"})
		sysEntry(t, st, tp.ID, "RETURN-PLAIN", "review plain", "claude", 1)
		eng.tryDrainTopic(tp.ID)
		drainQueue(t, eng, st, tp.ID)
		if got := claudeReq; mustGetTopic(t, st, tp.ID).EndlessRounds != 0 || strings.Contains(got.Prompt, "[RSI 模式 · 第") || got.Trigger == nil {
			t.Fatalf("%s should not count or get RSI hint: rounds=%d prompt:\n%s", tc.title, mustGetTopic(t, st, tp.ID).EndlessRounds, got.Prompt)
		}
	}
	want := claudeN.Load() + 1
	tp4 := mustTopic(t, st, store.Topic{Title: "rsi-busy", LeadAgentID: "claude", EndlessMode: true, EndlessGoal: "goal", EndlessRounds: 1})
	must(st.UpsertAgentSession(context.Background(), store.AgentSession{TopicID: tp4.ID, AgentID: "claude", CLISessionID: "keep"}))
	sysEntry(t, st, tp4.ID, "CODEX-HOLD", "hold", "codex", 1)
	sysEntry(t, st, tp4.ID, "RETURN-BUSY", "review busy", "claude", 2)
	eng.tryDrainTopic(tp4.ID)
	waitUntil(t, 10*time.Second, func() bool { return claudeN.Load() == want }, "claude busy return")
	close(releaseCodex)
	drainQueue(t, eng, st, tp4.ID)
	if got := claudeReq; got.SessionID != "keep" || !strings.Contains(got.Prompt, "[RSI 模式 · 第 2 轮自动续推]") || strings.Contains(got.Prompt, "[系统自动换气]") || strings.Contains(got.Prompt, "[周期偏航自检]") || mustGetTopic(t, st, tp4.ID).EndlessRounds != 2 || claudeN.Load() != want {
		t.Fatalf("busy sibling return wrong: session=%q rounds=%d prompt:\n%s", got.SessionID, mustGetTopic(t, st, tp4.ID).EndlessRounds, got.Prompt)
	}
}
