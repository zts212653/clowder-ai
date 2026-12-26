package scheduler

import (
	"context"
	"database/sql"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	_ "modernc.org/sqlite"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// TestParallelReturnFailureNeverSettlesIdleOrScheduleOK drives the real parallel
// handoff flow in a subtopic with a one-shot return hook, an existing public
// complete reply, a running schedule, and a paused empty queue. A temporary SQLite
// trigger rejects only handoff queue inserts, so finishParallelGroup hits the
// failure+idle path. It asserts the full topic status sequence never publishes
// TopicIdle, the error return is delivered once (success return never), and the
// schedule settles to error without ever becoming ok.
func TestParallelReturnFailureNeverSettlesIdleOrScheduleOK(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "parallel-failure-schedule.db")
	st, err := store.OpenTest(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
		{ID: "gemini", Name: "Gemini", DisplayName: "Gemini", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatalf("create agent %s: %v", a.ID, err)
		}
	}

	var eng *engine.Engine
	var subID string
	var handoffErr error
	var handoffMu sync.Mutex
	releaseWorkers := make(chan struct{})
	workersStarted := make(chan string, 2)
	mock := runtime.NewMockRunner()
	mock.Handler = func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "codex" && strings.Contains(req.Prompt, "并行启动") {
			_, qErr := eng.QueueHandoff(runCtx, engine.QueueHandoffInput{
				TopicID:     subID,
				FromAgentID: "codex",
				Targets:     []string{"gemini", "claude"},
				Goal:        "并行执行",
				Parallel:    true,
				ThenNotify:  "codex",
			})
			handoffMu.Lock()
			handoffErr = qErr
			handoffMu.Unlock()
		}
		if req.AgentID == "gemini" || req.AgentID == "claude" {
			select {
			case workersStarted <- req.AgentID:
			default:
			}
			select {
			case <-releaseWorkers:
			case <-runCtx.Done():
				return
			}
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done-" + req.AgentID})
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng = engine.New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:0", "clowder", dbPath)
	// Real scheduler installs its ObserveTopicUpdate hook on the engine.
	_ = New(st, eng)
	t.Cleanup(func() { eng.Wait() })

	src, err := st.CreateTopic(ctx, store.Topic{Title: "并行失败源话题", LeadAgentID: "claude"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	sub, err := st.CreateTopic(ctx, store.Topic{
		Title:         "并行失败子话题",
		ReturnTopicID: src.ID,
		ReturnAgentID: "claude",
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	subID = sub.ID
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:    sub.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderAgent,
		AgentID:    "gemini",
		SenderName: "Gemini",
		Content:    "已有公开完整回复",
		Status:     store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}

	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:      "running-on-sub",
		CronExpr:  "0 10 * * *",
		Timezone:  "UTC",
		Prompt:    "p",
		AgentIDs:  []string{"claude"},
		TopicMode: store.ScheduleTopicReuse,
		TopicID:   sub.ID,
		Enabled:   true,
	})
	if err != nil {
		t.Fatal(err)
	}

	rawDB, err := sql.Open("sqlite", "file:"+dbPath+"?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)")
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	defer rawDB.Close()
	for _, stmt := range []string{
		`CREATE TABLE test_schedule_status_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, status TEXT NOT NULL)`,
		`CREATE TRIGGER test_log_schedule_status AFTER UPDATE OF last_status ON schedules
		 WHEN OLD.last_status != NEW.last_status
		 BEGIN INSERT INTO test_schedule_status_log(status) VALUES (NEW.last_status); END`,
		`CREATE TRIGGER test_reject_handoff_enqueue BEFORE INSERT ON queue_entries
		 WHEN NEW.source_type = 'handoff'
		 BEGIN SELECT RAISE(ABORT, 'handoff enqueue rejected'); END`,
	} {
		if _, err := rawDB.Exec(stmt); err != nil {
			t.Fatalf("setup raw sqlite %q: %v", stmt, err)
		}
	}

	if _, err := eng.SetTopicQueuePaused(ctx, sub.ID, true, "测试暂停空队列"); err != nil {
		t.Fatal(err)
	}

	var seqMu sync.Mutex
	var statusSeq []store.TopicStatus
	recordStatuses := false
	eng.Broker().SetTap(func(id string, ev engine.SSEEvent) {
		if id != sub.ID || ev.Type != "topic_updated" {
			return
		}
		if tp, ok := ev.Data.(store.Topic); ok {
			seqMu.Lock()
			// The user message is persisted while the topic is still idle before the
			// run starts; only record the actual turn/settlement status sequence.
			if tp.Status == store.TopicWorking {
				recordStatuses = true
			}
			if recordStatuses {
				statusSeq = append(statusSeq, tp.Status)
			}
			seqMu.Unlock()
		}
	})

	if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: sub.ID, Content: "@codex 并行启动"}); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		select {
		case <-workersStarted:
		case <-time.After(5 * time.Second):
			close(releaseWorkers)
			eng.Wait()
			t.Fatal("timed out waiting for parallel workers to start")
		}
	}
	// Bind the running schedule while the parallel group is actively executing, so
	// the first non-working topic status the scheduler observes is the failure.
	now := time.Now().UTC()
	if err := st.UpdateScheduleRunState(ctx, sc.ID, &now, "running", "", sub.ID, sub.ID); err != nil {
		close(releaseWorkers)
		eng.Wait()
		t.Fatal(err)
	}
	close(releaseWorkers)
	eng.Wait()

	handoffMu.Lock()
	qErr := handoffErr
	handoffMu.Unlock()
	if qErr != nil {
		t.Fatalf("QueueHandoff failed: %v", qErr)
	}

	// Final topic state must be error and the one-shot return hook consumed.
	subAfter, err := st.GetTopic(ctx, sub.ID)
	if err != nil {
		t.Fatal(err)
	}
	if subAfter.Status != store.TopicError {
		t.Fatalf("expected subtopic TopicError, got %q", subAfter.Status)
	}
	if subAfter.ReturnTopicID != "" || subAfter.ReturnAgentID != "" {
		t.Fatalf("expected error return hook consumed, got %q/%q", subAfter.ReturnTopicID, subAfter.ReturnAgentID)
	}

	// Broker status sequence: never TopicIdle, ends in TopicError.
	seqMu.Lock()
	seq := append([]store.TopicStatus(nil), statusSeq...)
	seqMu.Unlock()
	for _, status := range seq {
		if status == store.TopicIdle {
			t.Fatalf("failed parallel return must never publish TopicIdle, sequence=%v", seq)
		}
	}
	if len(seq) == 0 || seq[len(seq)-1] != store.TopicError {
		t.Fatalf("expected status sequence ending in TopicError, got %v", seq)
	}

	// Error return delivered exactly once, success return never.
	srcMsgs, err := st.ListMessages(ctx, src.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	successReturns, errorReturns := 0, 0
	for _, m := range srcMsgs {
		if strings.Contains(m.Content, "已完成收口") {
			successReturns++
		}
		if strings.Contains(m.Content, "执行异常中断") {
			errorReturns++
		}
	}
	if successReturns != 0 || errorReturns != 1 {
		t.Fatalf("expected successReturns=0 errorReturns=1, got success=%d error=%d msgs=%+v", successReturns, errorReturns, srcMsgs)
	}

	// Wait for the scheduler's async topic-updated hook to settle the schedule.
	deadline := time.Now().Add(3 * time.Second)
	var final store.Schedule
	for {
		final, err = st.GetSchedule(ctx, sc.ID)
		if err != nil {
			t.Fatal(err)
		}
		if final.LastStatus != "running" || time.Now().After(deadline) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if final.LastStatus != "error" {
		t.Fatalf("expected running schedule to settle to error, got %q", final.LastStatus)
	}
	rows, err := rawDB.Query(`SELECT status FROM test_schedule_status_log ORDER BY seq`)
	if err != nil {
		t.Fatal(err)
	}
	var logged []string
	for rows.Next() {
		var status string
		if err := rows.Scan(&status); err != nil {
			rows.Close()
			t.Fatal(err)
		}
		logged = append(logged, status)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		t.Fatal(err)
	}
	rows.Close()
	if len(logged) == 0 {
		t.Fatalf("expected schedule status transitions to be logged, got none")
	}
	for _, status := range logged {
		if status == "ok" {
			t.Fatalf("schedule must never settle to ok on parallel return failure, log=%v", logged)
		}
	}
	if logged[len(logged)-1] != "error" {
		t.Fatalf("expected final logged schedule status error, got %v", logged)
	}
}
