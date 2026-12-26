package server

import (
	"context"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestClearUnboundAdapterSessionsIsolationAndCounts(t *testing.T) {
	ctx := context.Background()
	_, st := newTestSecurityServer(t)

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "switch-test"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	unboundA, err := st.CreateAgent(ctx, store.Agent{
		ID: "unbound-a", Name: "unbound-a", DisplayName: "Unbound A", Adapter: "codex", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	unboundB, err := st.CreateAgent(ctx, store.Agent{
		ID: "unbound-b", Name: "unbound-b", DisplayName: "Unbound B", Adapter: "codex", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	bound, err := st.CreateAgent(ctx, store.Agent{
		ID: "bound-codex", Name: "bound-codex", DisplayName: "Bound Codex", Adapter: "codex", AccountID: "acct-pinned", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	otherAdapter, err := st.CreateAgent(ctx, store.Agent{
		ID: "other-claude", Name: "other-claude", DisplayName: "Other Claude", Adapter: "claude", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	msg, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, SenderType: store.SenderUser, SenderName: "human", Content: "hello", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}

	for _, ag := range []store.Agent{unboundA, unboundB, bound, otherAdapter} {
		if err := st.UpsertAgentSession(ctx, store.AgentSession{
			TopicID: tp.ID, AgentID: ag.ID, CLISessionID: "sess-" + ag.ID, LastSeenSeq: msg.Seq,
		}); err != nil {
			t.Fatal(err)
		}
		if err := st.MarkMessagesSeen(ctx, tp.ID, ag.ID, []string{msg.ID}); err != nil {
			t.Fatal(err)
		}
	}

	affected, deleted, err := st.ClearUnboundAdapterSessions(ctx, "codex")
	if err != nil {
		t.Fatalf("ClearUnboundAdapterSessions error: %v", err)
	}
	if affected != 2 || deleted != 2 {
		t.Fatalf("got affected=%d deleted=%d, want 2, 2", affected, deleted)
	}

	// Unbound codex agents cleared (sessions + seen markers).
	for _, ag := range []store.Agent{unboundA, unboundB} {
		sess, err := st.GetAgentSession(ctx, tp.ID, ag.ID)
		if err != nil {
			t.Fatal(err)
		}
		if sess.CLISessionID != "" {
			t.Fatalf("%s session should be cleared, got %q", ag.ID, sess.CLISessionID)
		}
		seen, err := st.ListSeenMessageIDs(ctx, tp.ID, ag.ID)
		if err != nil {
			t.Fatal(err)
		}
		if seen[msg.ID] {
			t.Fatalf("%s seen marker should be cleared", ag.ID)
		}
	}

	// Bound codex agent and other adapter agent preserved.
	for _, ag := range []store.Agent{bound, otherAdapter} {
		sess, err := st.GetAgentSession(ctx, tp.ID, ag.ID)
		if err != nil {
			t.Fatal(err)
		}
		if sess.CLISessionID != "sess-"+ag.ID {
			t.Fatalf("%s session should be preserved, got %q", ag.ID, sess.CLISessionID)
		}
		seen, err := st.ListSeenMessageIDs(ctx, tp.ID, ag.ID)
		if err != nil {
			t.Fatal(err)
		}
		if !seen[msg.ID] {
			t.Fatalf("%s seen marker should be preserved", ag.ID)
		}
	}
}
