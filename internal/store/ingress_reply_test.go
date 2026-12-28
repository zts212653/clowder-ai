package store

import (
	"context"
	"testing"
)

func TestIngressSourceReplyCommandRoundTrip(t *testing.T) {
	t.Parallel()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()

	created, err := st.CreateIngressSource(ctx, IngressSourceSecret{
		IngressSource: IngressSource{
			ID:           "pilot",
			Name:         "Pilot",
			ReplyCommand: []string{" node ", "pilot.mjs", "send", "", "--peer", "alice"},
		},
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	want := []string{"node", "pilot.mjs", "send", "--peer", "alice"}
	if len(created.ReplyCommand) != len(want) {
		t.Fatalf("created replyCommand = %q, want %q", created.ReplyCommand, want)
	}
	for i := range want {
		if created.ReplyCommand[i] != want[i] {
			t.Fatalf("created replyCommand = %q, want %q", created.ReplyCommand, want)
		}
	}

	got, err := st.GetIngressSource(ctx, "pilot")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if len(got.ReplyCommand) != len(want) {
		t.Fatalf("reloaded replyCommand = %q, want %q", got.ReplyCommand, want)
	}

	// Update with nil ReplyCommand preserves the saved command (PATCH semantics).
	next := got.IngressSource
	next.ReplyCommand = nil
	next.Name = "Pilot Renamed"
	updated, err := st.UpdateIngressSource(ctx, IngressSourceSecret{IngressSource: next}, false, false)
	if err != nil {
		t.Fatalf("update: %v", err)
	}
	if updated.Name != "Pilot Renamed" || len(updated.ReplyCommand) != len(want) {
		t.Fatalf("update dropped replyCommand: name=%q cmd=%q", updated.Name, updated.ReplyCommand)
	}

	// An explicit empty list clears the command.
	next.ReplyCommand = []string{}
	cleared, err := st.UpdateIngressSource(ctx, IngressSourceSecret{IngressSource: next}, false, false)
	if err != nil {
		t.Fatalf("clear: %v", err)
	}
	if len(cleared.ReplyCommand) != 0 {
		t.Fatalf("expected replyCommand cleared, got %q", cleared.ReplyCommand)
	}

	// A lone executable collapses to nil: a reply command needs somewhere to put args.
	lone, err := st.CreateIngressSource(ctx, IngressSourceSecret{
		IngressSource: IngressSource{ID: "lone", ReplyCommand: []string{"only-bin"}},
	})
	if err != nil {
		t.Fatalf("create lone: %v", err)
	}
	if len(lone.ReplyCommand) != 0 {
		t.Fatalf("expected lone executable to collapse to empty, got %q", lone.ReplyCommand)
	}

	// Listed sources expose the field too.
	listed, err := st.ListIngressSources(ctx)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(listed) != 2 {
		t.Fatalf("expected 2 sources, got %d", len(listed))
	}
}
