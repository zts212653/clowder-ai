package store

import (
	"context"
	"testing"
	"time"
)

func TestIngressReplyChainIsolationAndReplay(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	tp, err := s.CreateTopic(ctx, Topic{Title: "shared"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	create := func(m Message) string {
		t.Helper()
		m.TopicID = tp.ID
		msg, err := s.CreateMessage(ctx, m)
		if err != nil {
			t.Fatal(err)
		}
		return msg.ID
	}
	wake := func() string {
		t.Helper()
		root := create(Message{SenderType: SenderEvent, EventMeta: &EventMeta{SourceID: "ci", Mode: EventModeWake, ReplyTracked: true}})
		if _, _, err := s.ClaimEventReceipt(ctx, "ci", root); err != nil {
			t.Fatal(err)
		}
		if err := s.CompleteEventReceipt(ctx, EventReceipt{TopicID: tp.ID, SourceID: "ci", IdempotencyKey: root, MessageID: root, Action: "woken", Woke: true}); err != nil {
			t.Fatal(err)
		}
		return root
	}
	reply := func(root string) string {
		return create(Message{SenderType: SenderAgent, TriggerMessageID: root, Content: "done"})
	}
	for _, bad := range []string{"", "{broken"} {
		if _, err := s.db.ExecContext(ctx, `UPDATE messages SET event_meta_json=? WHERE id=?`, bad, wake()); err != nil {
			t.Fatal(err)
		}
	}
	record := func() {
		t.Helper()
		if _, pending, err := s.RecordIngressReplies(ctx, tp.ID, true); err != nil || pending {
			t.Fatalf("pending=%v err=%v", pending, err)
		}
	}
	if _, err = s.UpdateTopicStatus(ctx, tp.ID, TopicNeedsReply, "", "old ping"); err != nil {
		t.Fatal(err)
	}
	first := wake()
	reply(first)
	record()
	rows, err := s.IngressReplies(ctx, "ci", "", false, 0)
	if err != nil || len(rows) != 1 || rows[0].Status != "complete" {
		t.Fatalf("stale ping or malformed history: %+v %v", rows, err)
	}
	cursor := rows[0].Cursor
	// Reset both wall time and the process-local watermark, as after a restart.
	s.setNowFn(func() time.Time { return time.Unix(1, 0) })
	if _, err = s.UpdateTopicStatus(ctx, tp.ID, TopicError, "other failure", ""); err != nil {
		t.Fatal(err)
	}
	clean, source, card, failed, interrupted := wake(), wake(), wake(), wake(), wake()
	reply(clean)
	for _, a := range []Approval{{SourceMessageID: reply(source)}, {CardMessageID: reply(card)}} {
		a.TopicID = tp.ID
		a.Title = "choose"
		if _, err = s.CreateApproval(ctx, a); err != nil {
			t.Fatal(err)
		}
	}
	create(Message{SenderType: SenderAgent, TriggerMessageID: failed, Status: StatusError, ErrorText: "quota exhausted"})
	reply(failed)
	create(Message{SenderType: SenderAgent, TriggerMessageID: interrupted, Status: StatusInterrupted})
	resumed := wake()
	prior := create(Message{SenderType: SenderAgent, TriggerMessageID: resumed, Status: StatusInterrupted})
	continuation := create(Message{SenderType: SenderSystem, TriggerMessageID: prior})
	answer := reply(continuation)
	record()
	rows, err = s.IngressReplies(ctx, "ci", "", false, cursor)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{clean: "complete", source: "needs_reply", card: "needs_reply", failed: "error", interrupted: "error", resumed: "complete"}
	for _, r := range rows {
		if r.Cursor <= cursor {
			t.Fatalf("cursor %d after %d", r.Cursor, cursor)
		}
		cursor = r.Cursor
		if !r.Final {
			continue
		}
		if want[r.RequestMessageID] != r.Status || r.RequestMessageID == failed && r.Error != "quota exhausted" || r.RequestMessageID == interrupted && r.Error == "" {
			t.Fatalf("wrong terminal: %+v", r)
		}
		if r.RequestMessageID == resumed && r.MessageID != answer {
			t.Fatalf("expected resumed answer, got %+v", r)
		}
		delete(want, r.RequestMessageID)
	}
	if len(want) != 0 {
		t.Fatalf("missing terminals: %v", want)
	}
}
