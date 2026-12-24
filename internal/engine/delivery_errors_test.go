package engine

import (
	"context"
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
	"time"

	_ "modernc.org/sqlite"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// newClosedStoreEngine opens a real SQLite store, seeds agents and a mock runner,
// builds the engine, and returns the store so tests can close it to provoke
// genuine store failures inside the engine's own calls.
func newClosedStoreEngine(t *testing.T, handler func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event))) (*Engine, *store.Store) {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "delivery-errors.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatalf("create agent %s: %v", a.ID, err)
		}
	}
	t.Cleanup(func() { _ = st.Close() })
	mock := runtime.NewMockRunner()
	mock.Handler = handler
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	return New(st, reg), st
}

// TestDispatchHandoffReturnQueueStateErrorPropagates proves a closed store makes
// dispatchHandoffReturn return the raw error wrapped with its context rather than
// silently reporting success.
func TestDispatchHandoffReturnQueueStateErrorPropagates(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := newClosedStoreEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "回传读错"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	err = eng.dispatchHandoffReturn(tp.ID, "claude", "Codex", "汇总", store.Message{TopicID: tp.ID, SenderType: store.SenderAgent, AgentID: "codex"}, 1)
	if err == nil {
		t.Fatalf("expected closed-store error from dispatchHandoffReturn, got nil")
	}
	if !strings.Contains(err.Error(), "read topic queue state") {
		t.Fatalf("expected queue-state context in error chain, got %v", err)
	}
}

// TestReportDeliveryFailurePostsNoticeAndSetsError proves the failure reporter
// logs the raw error, publishes a visible system notice, and transitions an idle
// topic to TopicError.
func TestReportDeliveryFailurePostsNoticeAndSetsError(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := newClosedStoreEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	defer eng.Wait()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "回传失败可见"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	eng.reportDeliveryFailure(tp.ID, "回传 @claude 失败", errString("boom"), "")
	msgs, mErr := st.ListMessages(ctx, tp.ID, 0)
	if mErr != nil {
		t.Fatal(mErr)
	}
	found := false
	for _, m := range msgs {
		if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "回传 @claude 失败") && strings.Contains(m.Content, "boom") {
			found = true
		}
	}
	if !found {
		t.Fatalf("expected system notice with what+error, got %+v", msgs)
	}
	fresh, fErr := st.GetTopic(ctx, tp.ID)
	if fErr != nil {
		t.Fatal(fErr)
	}
	if fresh.Status != store.TopicError {
		t.Fatalf("expected TopicError after delivery failure, got %q", fresh.Status)
	}
	if fresh.StatusNote == "" {
		t.Fatalf("expected topic status note to describe failure")
	}
}

// TestReportDeliveryFailureWakesSystemNoticeEvent proves the report reaches the
// SSE broker so connected clients see it (not just a silent DB write).
func TestReportDeliveryFailureWakesSystemNoticeEvent(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := newClosedStoreEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	defer eng.Wait()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "回传失败推送"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	ch, cancel := eng.Broker().Subscribe(tp.ID)
	defer cancel()

	eng.reportDeliveryFailure(tp.ID, "回传 @claude 失败", errString("note-visible"), "")

	deadline := time.After(2 * time.Second)
	for {
		select {
		case ev := <-ch:
			if ev.Type == "message_created" {
				if msg, ok := ev.Data.(store.Message); ok && msg.SenderType == store.SenderSystem && strings.Contains(msg.Content, "note-visible") {
					return
				}
			}
		case <-deadline:
			t.Fatalf("timed out waiting for system notice SSE event")
		}
	}
}

type errString string

func (e errString) Error() string { return string(e) }

// TestReportDeliveryFailurePreservesWorkingStatusWhileOtherAgentBusy proves a
// delivery failure never overwrites the topic's in-progress status while another
// member still has active work there; the visible system notice still appears.
func TestReportDeliveryFailurePreservesWorkingStatusWhileOtherAgentBusy(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	eng, st := newClosedStoreEngine(t, func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "claude" {
			select {
			case started <- struct{}{}:
			default:
			}
			select {
			case <-release:
			case <-runCtx.Done():
				return
			}
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "其他成员仍在工作"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 先干着"}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		close(release)
		eng.Wait()
		t.Fatal("timed out waiting for claude to start")
	}

	eng.reportDeliveryFailure(tp.ID, "回传 @codex 失败", errString("boom"), "codex")
	fresh, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		close(release)
		eng.Wait()
		t.Fatal(err)
	}
	if fresh.Status == store.TopicError {
		close(release)
		eng.Wait()
		t.Fatalf("busy topic status must not be overwritten to TopicError, got %q", fresh.Status)
	}
	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		close(release)
		eng.Wait()
		t.Fatal(err)
	}
	found := false
	for _, m := range msgs {
		if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "回传 @codex 失败") {
			found = true
		}
	}
	if !found {
		close(release)
		eng.Wait()
		t.Fatalf("expected visible notice while other agent busy, got %+v", msgs)
	}
	close(release)
	eng.Wait()
}

// TestReportDeliveryFailurePreservesStatusForExcludedAgentQueuedTask proves the
// busy check only discounts the excluded member's currently running turn, not
// queued work that still belongs to that member.
func TestReportDeliveryFailurePreservesStatusForExcludedAgentQueuedTask(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := newClosedStoreEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "排队任务未完成"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.UpdateTopicStatus(ctx, tp.ID, store.TopicWorking, "", ""); err != nil {
		t.Fatal(err)
	}
	key := slotKey{topicID: tp.ID, agentID: "claude"}
	eng.mu.Lock()
	eng.slots[key] = &agentSlot{busy: true, queue: []queuedTask{{topicID: tp.ID, agentID: "claude"}}}
	eng.mu.Unlock()
	defer func() {
		eng.mu.Lock()
		delete(eng.slots, key)
		eng.mu.Unlock()
	}()

	eng.reportDeliveryFailure(tp.ID, "回传 @claude 失败", errString("boom"), "claude")
	fresh, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if fresh.Status == store.TopicError {
		t.Fatalf("excluded member still has queued work; status must stay non-error, got %q", fresh.Status)
	}
}

// TestReportDeliveryFailureDiscountsOwnParallelFinalAfterRelease proves a group's
// own pendingParallelFinals reservation keeps the topic busy while held, and once
// released (as finishParallelGroup defers) the failure reporter can mark TopicError.
func TestReportDeliveryFailureDiscountsOwnParallelFinalAfterRelease(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := newClosedStoreEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "并行汇总自身计数"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.UpdateTopicStatus(ctx, tp.ID, store.TopicWorking, "", ""); err != nil {
		t.Fatal(err)
	}
	eng.mu.Lock()
	eng.slotCoord.pendingParallelFinals[tp.ID] = 1
	eng.mu.Unlock()

	eng.reportDeliveryFailure(tp.ID, "并行汇总回传 @claude 失败", errString("first"), "")
	held, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if held.Status == store.TopicError {
		t.Fatalf("own pending parallel final must count as busy before release, got %q", held.Status)
	}

	eng.releaseParallelTopic(tp.ID)
	eng.mu.Lock()
	remaining := eng.slotCoord.pendingParallelFinals[tp.ID]
	eng.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("releaseParallelTopic must discount own reservation, remaining=%d", remaining)
	}
	eng.reportDeliveryFailure(tp.ID, "并行汇总回传 @claude 失败", errString("second"), "")
	after, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if after.Status != store.TopicError {
		t.Fatalf("after own reservation released, failure must surface TopicError, got %q", after.Status)
	}
}

// TestScheduleTriggerQueueStateReadErrorSurfacesAtTargetBranch proves the queue
// state read inside TriggerSchedule's dispatchScheduleQueuedTargets path returns
// its raw error. The topics table is renamed exactly after the schedule message is
// published, so the failure lands on the target queue-state read (not earlier
// agent/topic lookups) and the persisted message stays intact.
func TestScheduleTriggerQueueStateReadErrorSurfacesAtTargetBranch(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	eng, st := newClosedStoreEngine(t, func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "claude" {
			select {
			case started <- struct{}{}:
			default:
			}
			select {
			case <-release:
			case <-runCtx.Done():
				return
			}
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "定时派发-队列读错分支"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 先占着"}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		close(release)
		eng.Wait()
		t.Fatal("timed out waiting for claude to start")
	}

	rawDB, err := sql.Open("sqlite", "file:"+st.Path()+"?_pragma=busy_timeout(5000)")
	if err != nil {
		close(release)
		eng.Wait()
		t.Fatal(err)
	}
	defer rawDB.Close()
	renamed := false
	eng.Broker().SetTap(func(_ string, ev SSEEvent) {
		if ev.Type != "message_created" || renamed {
			return
		}
		msg, ok := ev.Data.(store.Message)
		if !ok || msg.SenderType != store.SenderSchedule {
			return
		}
		if _, execErr := rawDB.Exec("ALTER TABLE topics RENAME TO topics_unavailable"); execErr == nil {
			renamed = true
		}
	})

	_, _, trigErr := eng.TriggerSchedule(ctx, store.Schedule{
		Name:      "queue-read",
		Prompt:    "should fail at queue state read",
		TopicMode: store.ScheduleTopicReuse,
		TopicID:   tp.ID,
		AgentIDs:  []string{"claude"},
	}, false, time.Now(), "")
	eng.Broker().SetTap(nil)
	if renamed {
		if _, restoreErr := rawDB.Exec("ALTER TABLE topics_unavailable RENAME TO topics"); restoreErr != nil {
			t.Errorf("restore topics table: %v", restoreErr)
		}
	}
	close(release)
	eng.Wait()

	if !renamed {
		t.Fatalf("test tap never reached schedule message publication")
	}
	if trigErr == nil {
		t.Fatalf("expected queue-state read error from TriggerSchedule, got nil")
	}
	if !strings.Contains(trigErr.Error(), "read topic queue state") || !strings.Contains(strings.ToLower(trigErr.Error()), "topics") {
		t.Fatalf("expected raw queue-state read error, got %v", trigErr)
	}
	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	persisted := false
	for _, m := range msgs {
		if m.SenderType == store.SenderSchedule && m.Content == "should fail at queue state read" {
			persisted = true
		}
	}
	if !persisted {
		t.Fatalf("schedule message must remain persisted before queue-state failure, got %+v", msgs)
	}
}

// TestCanConsumeSpawnReturnFailsClosedOnQueueStateError proves a queue-state read
// failure does not let a subtopic consume its one-shot return hook as if no work
// were pending.
func TestCanConsumeSpawnReturnFailsClosedOnQueueStateError(t *testing.T) {
	t.Parallel()
	eng, st := newClosedStoreEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	tp := store.Topic{ID: "subtopic-1", ReturnTopicID: "source-topic", ReturnAgentID: "claude"}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	if eng.canConsumeSpawnReturn(context.Background(), tp, "") {
		t.Fatalf("queue-state read error must not consume the return hook")
	}
}

// TestCancelRunningKeepQueuePausesPendingQueue proves cancelling a turn with
// keepQueue actually pauses the topic's persisted queue (observable via the store),
// preserving the queued entry for manual resume.
func TestCancelRunningKeepQueuePausesPendingQueue(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	eng, st := newClosedStoreEngine(t, func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "claude" {
			select {
			case started <- struct{}{}:
			default:
			}
			select {
			case <-release:
			case <-runCtx.Done():
				return
			}
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "取消后暂挂队列"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 先干着"}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		close(release)
		eng.Wait()
		t.Fatal("timed out waiting for claude to start")
	}
	if _, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID:        tp.ID,
		SourceType:     store.QueueSourceUser,
		Content:        "排队任务",
		PendingTargets: []string{"claude"},
		Mode:           string(ModeExecute),
	}); err != nil {
		close(release)
		eng.Wait()
		t.Fatal(err)
	}

	eng.CancelRunningKeepQueue(tp.ID, "")
	qs, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil {
		close(release)
		eng.Wait()
		t.Fatal(err)
	}
	if !qs.Paused {
		close(release)
		eng.Wait()
		t.Fatalf("expected queue paused after CancelRunningKeepQueue, got %+v", qs)
	}
	if qs.PauseReason != "已停止当前运行，排队项已暂挂，点击恢复继续" {
		close(release)
		eng.Wait()
		t.Fatalf("unexpected pause reason %q", qs.PauseReason)
	}
	if len(qs.Items) != 1 || qs.Items[0].Content != "排队任务" {
		close(release)
		eng.Wait()
		t.Fatalf("queued entry must be preserved and paused, got %+v", qs.Items)
	}
	close(release)
	eng.Wait()
}
