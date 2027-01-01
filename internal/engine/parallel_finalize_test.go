package engine

import (
	"context"
	"database/sql"
	"path/filepath"
	"strings"
	"testing"

	_ "modernc.org/sqlite"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// parallelFailureFixture builds a real SQLite-backed engine with a subtopic that
// has a one-shot return hook and an existing public complete reply. A temporary
// SQLite trigger rejects only handoff queue inserts; the subtopic queue is paused
// so dispatchHandoffReturn must take the persistent enqueue path and fail.
type parallelFailureFixture struct {
	eng   *Engine
	st    *store.Store
	rawDB *sql.DB
	src   store.Topic
	sub   store.Topic
}

func newParallelFailureFixture(t *testing.T) *parallelFailureFixture {
	t.Helper()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "parallel-finalize.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
		{ID: "gemini", Name: "Gemini", DisplayName: "Gemini", Adapter: "mock", Available: true},
		{ID: "other", Name: "Other", DisplayName: "Other", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatalf("create agent %s: %v", a.ID, err)
		}
	}
	mock := runtime.NewMockRunner()
	mock.Handler = func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done-" + req.AgentID})
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := New(st, reg)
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

	rawDB, err := sql.Open("sqlite", "file:"+dbPath+"?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)")
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	t.Cleanup(func() { _ = rawDB.Close() })
	if _, err := rawDB.Exec(`
		CREATE TRIGGER test_reject_handoff_enqueue
		BEFORE INSERT ON queue_entries
		WHEN NEW.source_type = 'handoff'
		BEGIN
			SELECT RAISE(ABORT, 'handoff enqueue rejected');
		END`); err != nil {
		t.Fatalf("create handoff reject trigger: %v", err)
	}
	if _, err := eng.SetTopicQueuePaused(ctx, sub.ID, true, "test paused empty queue"); err != nil {
		t.Fatalf("pause subtopic queue: %v", err)
	}
	if _, err := st.UpdateTopicStatus(ctx, sub.ID, store.TopicWorking, "", ""); err != nil {
		t.Fatalf("set subtopic working: %v", err)
	}
	return &parallelFailureFixture{eng: eng, st: st, rawDB: rawDB, src: src, sub: sub}
}

func (f *parallelFailureFixture) runGroup(t *testing.T, thenNotify string) *parallelGroup {
	t.Helper()
	g := &parallelGroup{
		topicID:    f.sub.ID,
		thenNotify: thenNotify,
		targets:    []string{"gemini", "claude"},
		outcomes: map[string]store.MessageStatus{
			"gemini": store.StatusComplete,
			"claude": store.StatusComplete,
		},
	}
	f.eng.mu.Lock()
	f.eng.slotCoord.pendingParallelFinals[f.sub.ID]++
	f.eng.trackTaskLocked()
	f.eng.mu.Unlock()
	f.eng.finishParallelGroup(g)
	return g
}

func (f *parallelFailureFixture) pendingFinals() int {
	f.eng.mu.Lock()
	defer f.eng.mu.Unlock()
	return f.eng.slotCoord.pendingParallelFinals[f.sub.ID]
}

func (f *parallelFailureFixture) countFailureNotices(t *testing.T) int {
	t.Helper()
	msgs, err := f.st.ListMessages(context.Background(), f.sub.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, m := range msgs {
		if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "并行汇总回传 @codex 失败") {
			count++
		}
	}
	return count
}

func (f *parallelFailureFixture) sourceReceipts(t *testing.T) (success, failure int) {
	t.Helper()
	msgs, err := f.st.ListMessages(context.Background(), f.src.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range msgs {
		if strings.Contains(m.Content, "已完成收口") {
			success++
		}
		if strings.Contains(m.Content, "执行异常中断") {
			failure++
		}
	}
	return success, failure
}

// TestParallelReturnFailurePreservesWorkingStateWhenBusy covers the three busy
// cases: another member busy, the summary target with queued work, and another
// unfinished parallel final. Each keeps the working status, posts one notice, and
// leaves the one-shot return hook unconsumed.
func TestParallelReturnFailurePreservesWorkingStateWhenBusy(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name  string
		setup func(t *testing.T, f *parallelFailureFixture)
		want  int
	}{
		{
			name: "other member busy",
			setup: func(t *testing.T, f *parallelFailureFixture) {
				f.eng.mu.Lock()
				f.eng.slots[slotKey{topicID: f.sub.ID, agentID: "other"}] = &agentSlot{busy: true}
				f.eng.mu.Unlock()
			},
			want: 0,
		},
		{
			name: "summary target has queued task",
			setup: func(t *testing.T, f *parallelFailureFixture) {
				f.eng.mu.Lock()
				f.eng.slots[slotKey{topicID: f.sub.ID, agentID: "codex"}] = &agentSlot{
					busy:  true,
					queue: []queuedTask{{topicID: f.sub.ID, agentID: "codex"}},
				}
				f.eng.mu.Unlock()
			},
			want: 0,
		},
		{
			name: "another parallel final unfinished",
			setup: func(t *testing.T, f *parallelFailureFixture) {
				f.eng.mu.Lock()
				// One other unfinished group; runGroup adds this group's own reservation.
				f.eng.slotCoord.pendingParallelFinals[f.sub.ID] = 1
				f.eng.mu.Unlock()
			},
			want: 1,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newParallelFailureFixture(t)
			tc.setup(t, f)
			f.runGroup(t, "codex")
			f.eng.Wait()

			tp, err := f.st.GetTopic(context.Background(), f.sub.ID)
			if err != nil {
				t.Fatal(err)
			}
			if tp.Status != store.TopicWorking {
				t.Fatalf("busy failure must preserve working status, got %q", tp.Status)
			}
			if tp.ReturnTopicID != f.src.ID || tp.ReturnAgentID != "claude" {
				t.Fatalf("busy failure must not consume return hook, got %q/%q", tp.ReturnTopicID, tp.ReturnAgentID)
			}
			if notices := f.countFailureNotices(t); notices != 1 {
				t.Fatalf("expected 1 failure notice, got %d", notices)
			}
			success, failure := f.sourceReceipts(t)
			if success != 0 || failure != 0 {
				t.Fatalf("busy failure must not deliver a return receipt, got success=%d failure=%d", success, failure)
			}
			if got := f.pendingFinals(); got != tc.want {
				t.Fatalf("pendingParallelFinals=%d, want %d", got, tc.want)
			}
		})
	}
}

func TestParallelUnavailableCoordinator(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"offline", "quota", "busy", "stopped"} {
		t.Run(mode, func(t *testing.T) {
			f := newParallelFailureFixture(t)
			// Allow delivery so an accidental dispatch cannot look like a readiness failure.
			if _, err := f.rawDB.Exec("DROP TRIGGER test_reject_handoff_enqueue"); err != nil {
				t.Fatal(err)
			}
			f.eng.SetAgentReadinessResolver(func(_ context.Context, agents []store.Agent) []store.Agent {
				for i := range agents {
					if agents[i].ID == "codex" {
						agents[i].RuntimeUnavailable = mode != "quota"
						agents[i].QuotaExhausted = mode == "quota"
					}
				}
				return agents
			})
			f.eng.mu.Lock()
			switch mode {
			case "busy":
				f.eng.slots[slotKey{f.sub.ID, "other"}] = &agentSlot{busy: true}
			case "stopped":
				f.eng.slotCoord.topicStopEpoch[f.sub.ID]++
			}
			f.eng.mu.Unlock()
			f.runGroup(t, "codex")
			f.eng.Wait()
			if pending, err := f.st.GetTopicQueueState(t.Context(), f.sub.ID); err != nil || len(pending.Items) != 0 || f.pendingFinals() != 0 {
				t.Fatalf("unexpected pending work: %+v err=%v", pending, err)
			}
			notices := f.countFailureNotices(t)
			summary := findSystemSummary(mustMessages(t, f.st, f.sub.ID))
			tp := mustGetTopic(t, f.st, f.sub.ID)
			success, failure := f.sourceReceipts(t)
			if mode == "stopped" {
				if notices != 0 || summary != "" || success != 0 || failure != 0 || tp.Status != store.TopicIdle {
					t.Fatalf("stopped group: status=%s notices=%d summary=%q parent success=%d failure=%d", tp.Status, notices, summary, success, failure)
				}
				return
			}
			if notices != 1 || success != 0 || !strings.Contains(summary, "@gemini 成功") || !strings.Contains(summary, "@claude 成功") || strings.Contains(summary, "交由") {
				t.Fatalf("status=%s notices=%d parent success=%d failure=%d summary=%q", tp.Status, notices, success, failure, summary)
			}
			if mode == "busy" {
				if tp.Status != store.TopicWorking || failure != 0 || tp.ReturnTopicID != f.src.ID {
					t.Fatal("concurrent work lost its status or return hook")
				}
			} else if tp.Status != store.TopicError || failure != 1 || tp.ReturnTopicID != "" {
				t.Fatalf("expected one error return, got status=%s failure=%d hook=%q", tp.Status, failure, tp.ReturnTopicID)
			}
		})
	}
}

// TestParallelGroupNormalSuccessReleasesAndReturns proves the success path still
// settles, releases the count to zero, and consumes the success return hook once.
func TestParallelGroupNormalSuccessReleasesAndReturns(t *testing.T) {
	t.Parallel()
	f := newParallelFailureFixture(t)
	if _, err := f.eng.SetTopicQueuePaused(context.Background(), f.sub.ID, false, ""); err != nil {
		t.Fatal(err)
	}
	f.runGroup(t, "codex")
	f.eng.Wait()

	if got := f.pendingFinals(); got != 0 {
		t.Fatalf("success path must release parallel count to 0, got %d", got)
	}
	if got := f.countFailureNotices(t); got != 0 {
		t.Fatalf("success path must not post failure notices, got %d", got)
	}
	tp, err := f.st.GetTopic(context.Background(), f.sub.ID)
	if err != nil {
		t.Fatal(err)
	}
	if tp.ReturnTopicID != "" || tp.ReturnAgentID != "" {
		t.Fatalf("success path must consume return hook, got %q/%q", tp.ReturnTopicID, tp.ReturnAgentID)
	}
	success, failure := f.sourceReceipts(t)
	if success != 1 || failure != 0 {
		t.Fatalf("expected one success receipt and no failure receipt, got success=%d failure=%d", success, failure)
	}
}

// TestParallelGroupNoTargetStillSettlesAndErrorReturn proves target=="" keeps the
// original parallelErrMsg semantics: normal settles to idle and succeeds; an
// already-errored topic emits the error return once.
func TestParallelGroupNoTargetStillSettlesAndErrorReturn(t *testing.T) {
	t.Parallel()
	t.Run("normal settles to idle", func(t *testing.T) {
		f := newParallelFailureFixture(t)
		f.runGroup(t, "")
		f.eng.Wait()

		if got := f.pendingFinals(); got != 0 {
			t.Fatalf("no-target path must release parallel count to 0, got %d", got)
		}
		tp, err := f.st.GetTopic(context.Background(), f.sub.ID)
		if err != nil {
			t.Fatal(err)
		}
		if tp.Status != store.TopicIdle {
			t.Fatalf("expected idle no-target finish, got %q", tp.Status)
		}
		if tp.ReturnTopicID != "" || tp.ReturnAgentID != "" {
			t.Fatalf("no-target success must consume return hook, got %q/%q", tp.ReturnTopicID, tp.ReturnAgentID)
		}
		success, failure := f.sourceReceipts(t)
		if success != 1 || failure != 0 {
			t.Fatalf("expected one success receipt, got success=%d failure=%d", success, failure)
		}
	})
	t.Run("existing topic error emits error return", func(t *testing.T) {
		f := newParallelFailureFixture(t)
		if _, err := f.st.UpdateTopicStatus(context.Background(), f.sub.ID, store.TopicError, "已有错误", ""); err != nil {
			t.Fatal(err)
		}
		f.runGroup(t, "")
		f.eng.Wait()

		if got := f.pendingFinals(); got != 0 {
			t.Fatalf("no-target error path must release parallel count to 0, got %d", got)
		}
		tp, err := f.st.GetTopic(context.Background(), f.sub.ID)
		if err != nil {
			t.Fatal(err)
		}
		if tp.Status != store.TopicError {
			t.Fatalf("existing topic error must be preserved, got %q", tp.Status)
		}
		if tp.ReturnTopicID != "" || tp.ReturnAgentID != "" {
			t.Fatalf("no-target error must consume return hook, got %q/%q", tp.ReturnTopicID, tp.ReturnAgentID)
		}
		success, failure := f.sourceReceipts(t)
		if success != 0 || failure != 1 {
			t.Fatalf("expected one error receipt, got success=%d failure=%d", success, failure)
		}
	})
}

// TestReleaseParallelTopicEntryReleasesOnce proves the retained release entry used
// by planned_restart decrements the count once, settles, and is safe on repeat.
func TestReleaseParallelTopicEntryReleasesOnce(t *testing.T) {
	t.Parallel()
	f := newParallelFailureFixture(t)
	f.eng.mu.Lock()
	f.eng.slotCoord.pendingParallelFinals[f.sub.ID] = 1
	f.eng.mu.Unlock()

	f.eng.releaseParallelTopic(f.sub.ID)
	if got := f.pendingFinals(); got != 0 {
		t.Fatalf("releaseParallelTopic must decrement to 0, got %d", got)
	}
	tp, err := f.st.GetTopic(context.Background(), f.sub.ID)
	if err != nil {
		t.Fatal(err)
	}
	if tp.Status != store.TopicIdle {
		t.Fatalf("releaseParallelTopic should settle working topic, got %q", tp.Status)
	}
	// Repeated release must not underflow or settle a second time.
	f.eng.releaseParallelTopic(f.sub.ID)
	if got := f.pendingFinals(); got != 0 {
		t.Fatalf("repeat release must not underflow counter, got %d", got)
	}
	f.eng.Wait()
	success, failure := f.sourceReceipts(t)
	if success != 1 || failure != 0 {
		t.Fatalf("expected single success return receipt, got success=%d failure=%d", success, failure)
	}
}

func TestParallelGroupDrainsEndlessReturnBeforeIdle(t *testing.T) {
	t.Parallel()
	runner := newControlledSteerRunner(nil)
	eng, st := setupControlledReturnEngine(t, runner, "")
	defer runner.Release()
	tp := mustTopic(t, st, store.Topic{Title: "并行收口", LeadAgentID: "claude", Status: store.TopicWorking, EndlessMode: true})
	defer st.SetTopicEndlessMode(context.Background(), tp.ID, false)
	sysEntry(t, st, tp.ID, "回传", "目标", "claude", 0)
	events, cancel := eng.Broker().Subscribe(tp.ID)
	defer cancel()
	f := parallelFailureFixture{eng: eng, sub: tp}
	f.runGroup(t, "")
	waitSignal(t, runner.started, "queued return did not start")
	for len(events) > 0 {
		if ev := <-events; ev.Type == "topic_updated" && ev.Data.(store.Topic).Status == store.TopicIdle {
			t.Fatal("parallel completion published idle before the queued return started")
		}
	}
}
