package engine

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"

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

// TestScheduleTriggerQueueStateErrorIsNotSwallowed proves a closed store surfaces
// through TriggerSchedule as an error (not a silent nil that would let the
// scheduler commit a cooldown for an undelivered alert).
func TestScheduleTriggerQueueStateErrorIsNotSwallowed(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := newClosedStoreEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "定时派发"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	_, _, trigErr := eng.TriggerSchedule(ctx, store.Schedule{Name: "t", Prompt: "p"}, false, time.Now(), "")
	if trigErr == nil {
		t.Fatalf("expected raw closed-store error from TriggerSchedule, got nil")
	}
	// Also ensure the queue-state read helper itself returns the raw error.
	if _, qErr := st.GetTopicQueueState(ctx, tp.ID); qErr == nil {
		t.Fatalf("expected closed-store error from GetTopicQueueState")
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

// TestPausePendingQueueOnCancelHandlesQueueStateError proves the cancel-path helper
// treats a queue-state read failure conservatively without panicking when the store
// is unavailable.
func TestPausePendingQueueOnCancelHandlesQueueStateError(t *testing.T) {
	t.Parallel()
	eng, st := newClosedStoreEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	eng.pausePendingQueueOnCancel(context.Background(), "topic-1", "cancel stop")
}
