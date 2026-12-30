package store

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
)

func TestMarkTopicUnreadAndRead(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	// 1. Topic with zero agent messages can still be marked unread and cleared by MarkTopicRead.
	emptyTopic, err := s.CreateTopic(ctx, Topic{Title: "仅用户消息话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	origUpdated := emptyTopic.UpdatedAt
	origActivity := emptyTopic.LastActivityAt

	if _, err := s.CreateMessage(ctx, Message{
		TopicID:    emptyTopic.ID,
		Channel:    ChannelPublic,
		SenderType: SenderUser,
		Content:    "先记一下",
		Status:     StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	beforeUnread, err := s.GetTopic(ctx, emptyTopic.ID)
	if err != nil {
		t.Fatal(err)
	}
	if beforeUnread.UnreadCount != 0 {
		t.Fatalf("expected 0 unread before manual mark, got %d", beforeUnread.UnreadCount)
	}

	marked, err := s.MarkTopicUnread(ctx, emptyTopic.ID)
	if err != nil {
		t.Fatal(err)
	}
	if marked.UnreadCount != 1 {
		t.Fatalf("expected unreadCount=1 after MarkTopicUnread on empty-agent topic, got %d", marked.UnreadCount)
	}
	if !marked.UpdatedAt.Equal(beforeUnread.UpdatedAt) || !marked.LastActivityAt.Equal(beforeUnread.LastActivityAt) {
		t.Fatalf("MarkTopicUnread should not mutate timestamps (orig=%v/%v before=%v/%v after=%v/%v)",
			origUpdated, origActivity, beforeUnread.UpdatedAt, beforeUnread.LastActivityAt, marked.UpdatedAt, marked.LastActivityAt)
	}

	cleared, err := s.MarkTopicRead(ctx, emptyTopic.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if cleared.UnreadCount != 0 {
		t.Fatalf("expected unreadCount=0 after MarkTopicRead, got %d", cleared.UnreadCount)
	}

	// 2. Topic with completed agent messages rolls back last_read_seq cleanly and increments on subsequent replies.
	chatTopic, err := s.CreateTopic(ctx, Topic{Title: "有回复的话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	agentMsg1, err := s.CreateMessage(ctx, Message{
		TopicID:    chatTopic.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "pi",
		Content:    "第一条回复",
		Status:     StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	readTP, err := s.MarkTopicRead(ctx, chatTopic.ID, agentMsg1.Seq)
	if err != nil {
		t.Fatal(err)
	}
	if readTP.UnreadCount != 0 {
		t.Fatalf("expected unreadCount=0 after reading agent msg, got %d", readTP.UnreadCount)
	}

	unreadTP, err := s.MarkTopicUnread(ctx, chatTopic.ID)
	if err != nil {
		t.Fatal(err)
	}
	if unreadTP.UnreadCount != 1 {
		t.Fatalf("expected unreadCount=1 after MarkTopicUnread, got %d", unreadTP.UnreadCount)
	}

	if _, err := s.CreateMessage(ctx, Message{
		TopicID:    chatTopic.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "pi",
		Content:    "第二条回复",
		Status:     StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	afterNewMsg, err := s.GetTopic(ctx, chatTopic.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterNewMsg.UnreadCount != 2 {
		t.Fatalf("expected unreadCount=2 after subsequent reply, got %d", afterNewMsg.UnreadCount)
	}

	// 3. Unknown topic returns ErrNotFound.
	if _, err := s.MarkTopicUnread(ctx, "missing-topic-id"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing topic, got %v", err)
	}
}

func TestMarkTopicReadClampsToCurrentMaxSeq(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "clamp.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	// 1. Empty topic: huge upToSeq must clamp to 0 and clear manual_unread; subsequent arrivals must count as unread.
	emptyTopic, err := s.CreateTopic(ctx, Topic{Title: "空话题防越界"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.MarkTopicUnread(ctx, emptyTopic.ID); err != nil {
		t.Fatal(err)
	}
	clampedEmpty, err := s.MarkTopicRead(ctx, emptyTopic.ID, 999999)
	if err != nil {
		t.Fatal(err)
	}
	if clampedEmpty.LastReadSeq != 0 || clampedEmpty.UnreadCount != 0 {
		t.Fatalf("empty topic: expected lastReadSeq=0 unread=0, got lastReadSeq=%d unread=%d",
			clampedEmpty.LastReadSeq, clampedEmpty.UnreadCount)
	}

	for idx, sender := range []SenderType{SenderAgent, SenderEvent, SenderSchedule} {
		msg := Message{
			TopicID:    emptyTopic.ID,
			Channel:    ChannelPublic,
			SenderType: sender,
			Content:    "后续到达消息",
			Status:     StatusComplete,
		}
		if sender == SenderAgent {
			msg.AgentID = "pi"
		}
		if _, err := s.CreateMessage(ctx, msg); err != nil {
			t.Fatal(err)
		}
		got, err := s.GetTopic(ctx, emptyTopic.ID)
		if err != nil {
			t.Fatal(err)
		}
		wantUnread := idx + 1
		if got.LastReadSeq != 0 || got.UnreadCount != wantUnread {
			t.Fatalf("after %s message: expected lastReadSeq=0 unread=%d, got lastReadSeq=%d unread=%d",
				sender, wantUnread, got.LastReadSeq, got.UnreadCount)
		}
	}

	// 2. Topic with completed + streaming messages: partial read, monotonic guard, and clamping exclude streaming seq.
	tp, err := s.CreateTopic(ctx, Topic{Title: "流式与正常已读上界"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	m1, err := s.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "pi",
		Content:    "消息1",
		Status:     StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	m2, err := s.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "pi",
		Content:    "消息2",
		Status:     StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	streamingMsg, err := s.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "pi",
		Content:    "流式进行中",
		Status:     StatusStreaming,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Partial read to m1 leaves m2 unread.
	got, err := s.MarkTopicRead(ctx, tp.ID, m1.Seq)
	if err != nil {
		t.Fatal(err)
	}
	if got.LastReadSeq != m1.Seq || got.UnreadCount != 1 {
		t.Fatalf("partial read: expected lastReadSeq=%d unread=1, got lastReadSeq=%d unread=%d",
			m1.Seq, got.LastReadSeq, got.UnreadCount)
	}

	// Huge upToSeq (or streaming seq) must clamp to m2.Seq, not streamingMsg.Seq.
	for _, attempt := range []int64{streamingMsg.Seq, 999999} {
		got, err = s.MarkTopicRead(ctx, tp.ID, attempt)
		if err != nil {
			t.Fatal(err)
		}
		if got.LastReadSeq != m2.Seq || got.UnreadCount != 0 {
			t.Fatalf("clamp attempt %d: expected lastReadSeq=%d unread=0, got lastReadSeq=%d unread=%d",
				attempt, m2.Seq, got.LastReadSeq, got.UnreadCount)
		}
	}

	// Lower upToSeq must stay monotonic (not regress from m2.Seq to m1.Seq).
	got, err = s.MarkTopicRead(ctx, tp.ID, m1.Seq)
	if err != nil {
		t.Fatal(err)
	}
	if got.LastReadSeq != m2.Seq || got.UnreadCount != 0 {
		t.Fatalf("monotonic guard: expected lastReadSeq=%d unread=0, got lastReadSeq=%d unread=%d",
			m2.Seq, got.LastReadSeq, got.UnreadCount)
	}

	// Once streamingMsg finishes, it must become unread.
	streamingMsg.Content = "流式已完成"
	streamingMsg.Status = StatusComplete
	if _, err := s.FinalizeMessage(ctx, streamingMsg); err != nil {
		t.Fatal(err)
	}
	got, err = s.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.UnreadCount != 1 {
		t.Fatalf("after finalizing streaming msg: expected unread=1, got %d (lastReadSeq=%d)", got.UnreadCount, got.LastReadSeq)
	}

	// 3. Self-heal legacy corrupted DB row where last_read_seq > maxSeq.
	for _, tc := range []struct {
		name    string
		upToSeq int64
	}{
		{name: "explicit huge upToSeq", upToSeq: 999999},
		{name: "default mark all read", upToSeq: 0},
	} {
		if _, err := s.db.ExecContext(ctx, `UPDATE topics SET last_read_seq = 999999 WHERE id = ?`, tp.ID); err != nil {
			t.Fatal(err)
		}
		healed, err := s.MarkTopicRead(ctx, tp.ID, tc.upToSeq)
		if err != nil {
			t.Fatal(err)
		}
		if healed.LastReadSeq != streamingMsg.Seq || healed.UnreadCount != 0 {
			t.Fatalf("%s: expected healed lastReadSeq=%d unread=0, got lastReadSeq=%d unread=%d",
				tc.name, streamingMsg.Seq, healed.LastReadSeq, healed.UnreadCount)
		}
	}

	if _, err := s.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "pi",
		Content:    "自愈后的新回复",
		Status:     StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	afterHeal, err := s.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterHeal.UnreadCount != 1 {
		t.Fatalf("after self-heal new message: expected unread=1, got %d (lastReadSeq=%d)", afterHeal.UnreadCount, afterHeal.LastReadSeq)
	}
}

func TestReadAndClearAttentionPreserveStatusAndTimestamp(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "status-read.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	tp, err := s.CreateTopic(ctx, Topic{Title: "状态保持回归"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "codex",
		Content:    "回复内容",
		Status:     StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	working, err := s.UpdateTopicStatus(ctx, tp.ID, TopicWorking, "codex 干活中", "")
	if err != nil {
		t.Fatal(err)
	}

	readOne, err := s.MarkTopicRead(ctx, tp.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if readOne.Status != TopicWorking || !readOne.UpdatedAt.Equal(working.UpdatedAt) {
		t.Fatalf("MarkTopicRead mutated status/updatedAt: got %s/%v want %s/%v",
			readOne.Status, readOne.UpdatedAt, working.Status, working.UpdatedAt)
	}

	unread, err := s.MarkTopicUnread(ctx, tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if unread.Status != TopicWorking || !unread.UpdatedAt.Equal(working.UpdatedAt) {
		t.Fatalf("MarkTopicUnread mutated status/updatedAt: got %s/%v want %s/%v",
			unread.Status, unread.UpdatedAt, working.Status, working.UpdatedAt)
	}

	readBatch, err := s.MarkTopicsRead(ctx, []string{tp.ID})
	if err != nil {
		t.Fatal(err)
	}
	if len(readBatch) != 1 || readBatch[0].Status != TopicWorking || !readBatch[0].UpdatedAt.Equal(working.UpdatedAt) {
		t.Fatalf("MarkTopicsRead mutated status/updatedAt: got %+v want %s/%v",
			readBatch, working.Status, working.UpdatedAt)
	}

	attention, err := s.UpdateTopicStatus(ctx, tp.ID, TopicNeedsReply, "群提醒", "请查看")
	if err != nil {
		t.Fatal(err)
	}
	cleared, err := s.ClearTopicAttentionQuiet(ctx, tp.ID, TopicIdle)
	if err != nil {
		t.Fatal(err)
	}
	if cleared.Status != TopicIdle || cleared.StatusNote != "" || cleared.NeedsReplyNote != "" {
		t.Fatalf("ClearTopicAttentionQuiet did not clear attention: %+v", cleared)
	}
	if !cleared.UpdatedAt.Equal(attention.UpdatedAt) {
		t.Fatalf("ClearTopicAttentionQuiet bumped updatedAt: got %v want %v", cleared.UpdatedAt, attention.UpdatedAt)
	}
	reordered, err := s.ReorderTopics(ctx, []string{tp.ID})
	if err != nil {
		t.Fatal(err)
	}
	if working.Rev <= tp.Rev ||
		readOne.Rev <= working.Rev ||
		unread.Rev <= readOne.Rev ||
		readBatch[0].Rev <= unread.Rev ||
		attention.Rev <= readBatch[0].Rev ||
		cleared.Rev <= attention.Rev ||
		len(reordered) != 1 || reordered[0].Rev <= cleared.Rev {
		t.Fatalf("expected strictly monotonic commit-hook Rev across normal and quiet mutations: tp=%d working=%d read=%d unread=%d batch=%d attn=%d cleared=%d reordered=%+v",
			tp.Rev, working.Rev, readOne.Rev, unread.Rev, readBatch[0].Rev, attention.Rev, cleared.Rev, reordered)
	}
	listed, err := s.ListTopics(ctx)
	if err != nil || len(listed) != 1 || listed[0].Rev != reordered[0].Rev {
		t.Fatalf("ListTopics Rev mismatch: err=%v listed=%+v want=%d", err, listed, reordered[0].Rev)
	}
}
