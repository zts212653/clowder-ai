package engine

import (
	"context"
	"database/sql"
	"strings"
	"testing"
	"time"

	_ "modernc.org/sqlite"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func newClosedStoreEngine(t *testing.T, handler func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event))) (*Engine, *store.Store) {
	t.Helper()
	return setupTestEngineWithAgents(t, handler,
		store.Agent{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		store.Agent{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
	)
}

func startBlockedClaude(t *testing.T, title string) (*Engine, *store.Store, store.Topic, func()) {
	t.Helper()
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
	cleanup := func() {
		select {
		case <-release:
		default:
			close(release)
		}
		eng.Wait()
	}
	t.Cleanup(cleanup)
	tp := mustTopicTitle(t, st, title)
	mustPost(t, eng, tp.ID, "@claude 先干着")
	waitSignalTimeout(t, started, 5*time.Second, "timed out waiting for claude to start")
	return eng, st, tp, cleanup
}

type errString string

func (e errString) Error() string { return string(e) }

func TestDispatchHandoffReturnQueueStateErrorPropagates(t *testing.T) {
	t.Parallel()
	eng, st := newClosedStoreEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	tp := mustTopicTitle(t, st, "回传读错")
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	err := eng.dispatchHandoffReturn(tp.ID, "claude", "Codex", "汇总", store.Message{TopicID: tp.ID, SenderType: store.SenderAgent, AgentID: "codex"}, 1)
	if err == nil || !strings.Contains(err.Error(), "read topic queue state") {
		t.Fatalf("expected queue-state context in error chain, got %v", err)
	}
}

func TestReportDeliveryFailurePostsNoticeAndSetsError(t *testing.T) {
	t.Parallel()
	eng, st := newClosedStoreEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	defer eng.Wait()
	tp := mustTopicTitle(t, st, "回传失败可见")
	eng.reportDeliveryFailure(tp.ID, "回传 @claude 失败", errString("boom"), "")

	found := false
	for _, m := range mustMessages(t, st, tp.ID) {
		if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "回传 @claude 失败") && strings.Contains(m.Content, "boom") {
			found = true
		}
	}
	if !found {
		t.Fatalf("expected system notice with what+error")
	}
	if fresh := mustGetTopic(t, st, tp.ID); fresh.Status != store.TopicError || fresh.StatusNote == "" {
		t.Fatalf("expected TopicError with note after delivery failure, got %+v", fresh)
	}
}

func TestReportDeliveryFailureWakesSystemNoticeEvent(t *testing.T) {
	t.Parallel()
	eng, st := newClosedStoreEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	defer eng.Wait()
	tp := mustTopicTitle(t, st, "回传失败推送")
	ch, cancel := eng.Broker().Subscribe(tp.ID)
	defer cancel()

	eng.reportDeliveryFailure(tp.ID, "回传 @claude 失败", errString("note-visible"), "")
	waitSSE(t, ch, 2*time.Second, func(ev SSEEvent) bool {
		if ev.Type != "message_created" {
			return false
		}
		msg, ok := ev.Data.(store.Message)
		return ok && msg.SenderType == store.SenderSystem && strings.Contains(msg.Content, "note-visible")
	}, "system notice SSE event")
}

func TestReportDeliveryFailurePreservesWorkingStatusWhileOtherAgentBusy(t *testing.T) {
	t.Parallel()
	eng, st, tp, _ := startBlockedClaude(t, "其他成员仍在工作")

	eng.reportDeliveryFailure(tp.ID, "回传 @codex 失败", errString("boom"), "codex")
	if fresh := mustGetTopic(t, st, tp.ID); fresh.Status == store.TopicError {
		t.Fatalf("busy topic status must not be overwritten to TopicError, got %q", fresh.Status)
	}
	found := false
	for _, m := range mustMessages(t, st, tp.ID) {
		if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "回传 @codex 失败") {
			found = true
		}
	}
	if !found {
		t.Fatalf("expected visible notice while other agent busy")
	}
}

func TestReportDeliveryFailurePreservesStatusForExcludedAgentQueuedTask(t *testing.T) {
	t.Parallel()
	eng, st := newClosedStoreEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	tp := mustTopicTitle(t, st, "排队任务未完成")
	if _, err := st.UpdateTopicStatus(context.Background(), tp.ID, store.TopicWorking, "", ""); err != nil {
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
	if fresh := mustGetTopic(t, st, tp.ID); fresh.Status == store.TopicError {
		t.Fatalf("excluded member still has queued work; status must stay non-error, got %q", fresh.Status)
	}
}

func TestScheduleTriggerQueueStateReadErrorSurfacesAtTargetBranch(t *testing.T) {
	t.Parallel()
	eng, st, tp, release := startBlockedClaude(t, "定时派发-队列读错分支")

	rawDB, err := sql.Open("sqlite", "file:"+st.Path()+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	defer rawDB.Close()
	renamed := false
	eng.Broker().SetTap(func(_ string, ev SSEEvent) {
		if ev.Type != "message_created" || renamed {
			return
		}
		if msg, ok := ev.Data.(store.Message); ok && msg.SenderType == store.SenderSchedule {
			if _, execErr := rawDB.Exec("ALTER TABLE topics RENAME TO topics_unavailable"); execErr == nil {
				renamed = true
			}
		}
	})

	_, _, trigErr := eng.TriggerSchedule(context.Background(), store.Schedule{
		Name: "queue-read", Prompt: "should fail at queue state read",
		TopicMode: store.ScheduleTopicReuse, TopicID: tp.ID, AgentIDs: []string{"claude"},
	}, false, time.Now(), "")
	eng.Broker().SetTap(nil)
	if renamed {
		if _, restoreErr := rawDB.Exec("ALTER TABLE topics_unavailable RENAME TO topics"); restoreErr != nil {
			t.Errorf("restore topics table: %v", restoreErr)
		}
	}
	release()

	if !renamed {
		t.Fatalf("test tap never reached schedule message publication")
	}
	if trigErr == nil || !strings.Contains(trigErr.Error(), "read topic queue state") || !strings.Contains(strings.ToLower(trigErr.Error()), "topics") {
		t.Fatalf("expected raw queue-state read error, got %v", trigErr)
	}
	persisted := false
	for _, m := range mustMessages(t, st, tp.ID) {
		if m.SenderType == store.SenderSchedule && m.Content == "should fail at queue state read" {
			persisted = true
		}
	}
	if !persisted {
		t.Fatalf("schedule message must remain persisted before queue-state failure")
	}
}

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

func TestCancelRunningKeepQueuePausesPendingQueue(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st, tp, _ := startBlockedClaude(t, "取消后暂挂队列")

	if _, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID: tp.ID, SourceType: store.QueueSourceUser, Content: "排队任务",
		PendingTargets: []string{"claude"}, Mode: string(ModeExecute),
	}); err != nil {
		t.Fatal(err)
	}

	eng.CancelRunningKeepQueue(tp.ID, "")
	qs, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !qs.Paused || qs.PauseReason != "已停止当前运行，排队项已暂挂，点击恢复继续" || len(qs.Items) != 1 || qs.Items[0].Content != "排队任务" {
		t.Fatalf("unexpected paused queue state: %+v", qs)
	}
}
