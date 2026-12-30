package engine

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestPrepareBeforeRunResetsSessionWhenHookSignalsOrClearsDB(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	eng := New(st, nil)
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "reset-session-test"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	ag, err := st.CreateAgent(ctx, store.Agent{
		ID: "ag-reset", Name: "ag-reset", DisplayName: "AG Reset", Adapter: "codex", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	msg, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, SenderType: store.SenderUser, SenderName: "human", Content: "ping", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Case 1: beforeRun explicitly returns ResetSession: true.
	if err := st.UpsertAgentSession(ctx, store.AgentSession{
		TopicID: tp.ID, AgentID: ag.ID, CLISessionID: "old-sess-1", LastSeenSeq: msg.Seq,
	}); err != nil {
		t.Fatal(err)
	}
	eng.SetBeforeRunHook(func(context.Context, TurnBindingRequest) (TurnAccountBinding, error) {
		return TurnAccountBinding{ResetSession: true}, nil
	})
	tr1 := &turnRunner{
		e:               eng,
		ctx:             ctx,
		task:            queuedTask{topicID: tp.ID, agentID: ag.ID, trigger: msg},
		agent:           ag,
		tp:              tp,
		requestedSessID: "old-sess-1",
		persistedSessID: "old-sess-1",
	}
	tr1.applyBeforeRunHook()
	if tr1.requestedSessID != "" || tr1.persistedSessID != "" {
		t.Fatalf("case 1 expected both session ids cleared, got req=%q persisted=%q", tr1.requestedSessID, tr1.persistedSessID)
	}

	// Case 2: beforeRun triggers external active_switch that clears DB session without setting ResetSession.
	if err := st.UpsertAgentSession(ctx, store.AgentSession{
		TopicID: tp.ID, AgentID: ag.ID, CLISessionID: "old-sess-2", LastSeenSeq: msg.Seq,
	}); err != nil {
		t.Fatal(err)
	}
	eng.SetBeforeRunHook(func(ctx context.Context, req TurnBindingRequest) (TurnAccountBinding, error) {
		if err := st.ClearAllAgentSessions(ctx, req.Agent.ID); err != nil {
			return TurnAccountBinding{}, err
		}
		return TurnAccountBinding{}, nil
	})
	tr2 := &turnRunner{
		e:               eng,
		ctx:             ctx,
		task:            queuedTask{topicID: tp.ID, agentID: ag.ID, trigger: msg},
		agent:           ag,
		tp:              tp,
		requestedSessID: "old-sess-2",
		persistedSessID: "old-sess-2",
	}
	tr2.applyBeforeRunHook()
	if tr2.requestedSessID != "" || tr2.persistedSessID != "" {
		t.Fatalf("case 2 expected both session ids cleared after DB wipe, got req=%q persisted=%q", tr2.requestedSessID, tr2.persistedSessID)
	}
}

func TestPrepareBeforeRunRunsCleanupOnSessionLookupError(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	eng := New(st, nil)
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "cleanup-on-err"}, nil)
	if err != nil {
		_ = st.Close()
		t.Fatal(err)
	}
	ag, err := st.CreateAgent(ctx, store.Agent{
		ID: "ag-cleanup", Name: "ag-cleanup", DisplayName: "AG Cleanup", Adapter: "codex", Available: true,
	})
	if err != nil {
		_ = st.Close()
		t.Fatal(err)
	}
	msg, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, SenderType: store.SenderUser, SenderName: "human", Content: "ping", Status: store.StatusComplete,
	})
	if err != nil {
		_ = st.Close()
		t.Fatal(err)
	}
	// Close the store so GetAgentSession returns a real lookup error after beforeHook succeeds.
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}

	cleanupCalls := 0
	eng.SetBeforeRunHook(func(context.Context, TurnBindingRequest) (TurnAccountBinding, error) {
		return TurnAccountBinding{
			Cleanup: func() { cleanupCalls++ },
		}, nil
	})
	tr := &turnRunner{
		e:               eng,
		ctx:             ctx,
		task:            queuedTask{topicID: tp.ID, agentID: ag.ID, trigger: msg},
		agent:           ag,
		tp:              tp,
		requestedSessID: "old-sess-err",
		persistedSessID: "old-sess-err",
	}
	tr.applyBeforeRunHook()
	if tr.accountBindErr == nil {
		t.Fatal("expected session lookup error to be stored in accountBindErr")
	}
	for _, fn := range tr.cleanups {
		fn()
	}
	if cleanupCalls != 1 {
		t.Fatalf("binding.Cleanup calls = %d, want 1", cleanupCalls)
	}
}
