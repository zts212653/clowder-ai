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

func TestLatestEventMessagePicksMostRecentBeforeSeq(t *testing.T) {
	t.Parallel()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, Topic{Title: "replies"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	mk := func(sender SenderType, meta *EventMeta, content string) Message {
		m, err := st.CreateMessage(ctx, Message{
			TopicID: tp.ID, Channel: ChannelPublic, SenderType: sender, SenderName: "x",
			Content: content, EventMeta: meta, Status: StatusComplete,
		})
		if err != nil {
			t.Fatalf("create message: %v", err)
		}
		return m
	}
	first := mk(SenderEvent, &EventMeta{SourceID: "pilot", Title: "R42", ExternalID: "req-1"}, "**R42**\n\nfirst body")
	mk(SenderAgent, nil, "agent answer to first")
	second := mk(SenderEvent, &EventMeta{SourceID: "pilot", Title: "R43", ExternalID: "req-2"}, "**R43**\n\nsecond body")
	after := mk(SenderAgent, nil, "agent answer to second")

	got, err := st.LatestEventMessage(ctx, tp.ID, after.Seq)
	if err != nil {
		t.Fatalf("latest: %v", err)
	}
	if got.ID != second.ID {
		t.Fatalf("latest before seq %d = %s, want %s", after.Seq, got.ID, second.ID)
	}
	older, err := st.LatestEventMessage(ctx, tp.ID, second.Seq)
	if err != nil {
		t.Fatalf("older: %v", err)
	}
	if older.ID != first.ID {
		t.Fatalf("latest before seq %d = %s, want %s", second.Seq, older.ID, first.ID)
	}
	anyLatest, err := st.LatestEventMessage(ctx, tp.ID, 0)
	if err != nil || anyLatest.ID != second.ID {
		t.Fatalf("latest unbounded = %+v, %v; want %s", anyLatest, err, second.ID)
	}

	other, err := st.CreateTopic(ctx, Topic{Title: "no events"}, nil)
	if err != nil {
		t.Fatalf("create other topic: %v", err)
	}
	if _, err := st.LatestEventMessage(ctx, other.ID, 0); err != ErrNotFound {
		t.Fatalf("expected ErrNotFound for topic without events, got %v", err)
	}
}
