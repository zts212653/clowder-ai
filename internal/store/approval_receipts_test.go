package store

import (
	"context"
	"testing"
	"time"
)

func TestPublicCollaborationQueriesIncludeOnlyReceiptSystemMessages(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()
	tp, err := st.CreateTopic(ctx, Topic{Title: "回执纳入测试"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	base, err := st.CreateMessage(ctx, Message{
		TopicID: tp.ID, Channel: ChannelPublic, SenderType: SenderUser, SenderName: "用户",
		Content: "基准用户消息", Status: StatusComplete,
	})
	if err != nil {
		t.Fatalf("base message: %v", err)
	}
	time.Sleep(2 * time.Millisecond)
	since := base.CreatedAt

	receipts := []string{
		"【拍板回执】已选定「按方案推进」（针对「测试」）",
		"【审批回执】已批准「测试」",
		"[Decision Receipt] Selected \"go\"",
		"[Approval Receipt] Approved \"test\"",
	}
	expected := make([]string, 0, len(receipts))
	for _, text := range receipts {
		time.Sleep(2 * time.Millisecond)
		msg, err := st.CreateMessage(ctx, Message{
			TopicID: tp.ID, Channel: ChannelPublic, SenderType: SenderSystem, SenderName: "用户",
			Content: text, Status: StatusComplete,
		})
		if err != nil {
			t.Fatalf("create receipt %q: %v", text, err)
		}
		expected = append(expected, msg.ID)
	}
	noise := []struct {
		name, content string
	}{
		{"chat card", ""},
		{"system notice", "系统通知：话题已归档"},
		{"unfinished receipt", "【拍板回执】未完成的流式回执"},
	}
	for _, n := range noise {
		time.Sleep(2 * time.Millisecond)
		status := StatusComplete
		if n.name == "unfinished receipt" {
			status = StatusStreaming
		}
		if _, err := st.CreateMessage(ctx, Message{
			TopicID: tp.ID, Channel: ChannelPublic, SenderType: SenderSystem, SenderName: "system",
			Content: n.content, Status: status,
		}); err != nil {
			t.Fatalf("create noise %s: %v", n.name, err)
		}
	}

	if cnt, err := st.CountCompletedPublicMessagesSince(ctx, since); err != nil || cnt != len(receipts) {
		t.Fatalf("CountCompletedPublicMessagesSince = %d err=%v, want %d", cnt, err, len(receipts))
	}
	delta, err := st.ListRecentPublicMessagesSince(ctx, since, 20)
	if err != nil {
		t.Fatalf("ListRecentPublicMessagesSince: %v", err)
	}
	if len(delta) != len(receipts) {
		t.Fatalf("delta count = %d, want %d: %+v", len(delta), len(receipts), delta)
	}
	for i, want := range expected {
		if delta[i].MessageID != want || delta[i].SenderType != SenderSystem {
			t.Fatalf("delta[%d] = %+v, want receipt %s", i, delta[i], want)
		}
	}
	latest, err := st.ListLatestPublicMessagesForTopic(ctx, tp.ID, 10)
	if err != nil {
		t.Fatalf("ListLatestPublicMessagesForTopic: %v", err)
	}
	if len(latest) != len(receipts)+1 {
		t.Fatalf("latest count = %d, want %d (base + receipts): %+v", len(latest), len(receipts)+1, latest)
	}
	found := map[string]bool{}
	for _, item := range latest {
		found[item.MessageID] = true
	}
	for _, want := range expected {
		if !found[want] {
			t.Fatalf("latest missing receipt %s: %+v", want, latest)
		}
	}
	zeroDelta, err := st.ListRecentPublicMessagesSince(ctx, time.Time{}, 10)
	if err != nil {
		t.Fatalf("zero-since list: %v", err)
	}
	for _, item := range zeroDelta {
		if item.MessageID == base.ID {
			continue
		}
		matched := false
		for _, want := range expected {
			if item.MessageID == want {
				matched = true
				break
			}
		}
		if !matched {
			t.Fatalf("unrelated system noise leaked into delta: %+v", item)
		}
	}

	for _, tc := range []struct {
		msg  Message
		want bool
	}{
		{Message{ID: "m1", SenderType: SenderSystem, Content: "【拍板回执】x", Status: StatusComplete}, true},
		{Message{ID: "m2", SenderType: SenderSystem, Content: "【审批回执】x", Status: StatusComplete}, true},
		{Message{ID: "m3", SenderType: SenderSystem, Content: "普通通知", Status: StatusComplete}, false},
		{Message{ID: "m4", SenderType: SenderEvent, Content: "外部事件", Status: StatusComplete}, false},
		{Message{ID: "m5", SenderType: SenderUser, Content: "", Status: StatusComplete}, false},
		{Message{ID: "m6", SenderType: SenderUser, Content: "继续", Status: StatusComplete}, true},
		{Message{ID: "m7", SenderType: SenderAgent, Content: "汇报", Status: StatusStreaming}, false},
		{Message{ID: "m8", SenderType: SenderAgent, Content: "汇报", Status: StatusComplete, EventMeta: &EventMeta{SourceID: "x"}}, false},
	} {
		if got := IsTrustedLocalCollaborationMessage(tc.msg); got != tc.want {
			t.Errorf("IsTrustedLocalCollaborationMessage(%s) = %v, want %v", tc.msg.ID, got, tc.want)
		}
		if wantReceipt := tc.msg.SenderType == SenderSystem && (tc.msg.ID == "m1" || tc.msg.ID == "m2"); IsApprovalReceiptMessage(tc.msg) != wantReceipt {
			t.Errorf("IsApprovalReceiptMessage(%s) = %v, want %v", tc.msg.ID, IsApprovalReceiptMessage(tc.msg), wantReceipt)
		}
	}
}
