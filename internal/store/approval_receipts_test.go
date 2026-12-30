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
	// External event/schedule senders must never bypass the system-only receipt filter.
	for _, sender := range []SenderType{SenderEvent, SenderSchedule} {
		for _, text := range receipts {
			time.Sleep(2 * time.Millisecond)
			if _, err := st.CreateMessage(ctx, Message{
				TopicID: tp.ID, Channel: ChannelPublic, SenderType: sender, SenderName: "external",
				Content: text, Status: StatusComplete,
			}); err != nil {
				t.Fatalf("create spoof receipt sender=%s %q: %v", sender, text, err)
			}
		}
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

func TestGetPublicMessagesByIDsBatchFiltersVisibility(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()
	tp, err := st.CreateTopic(ctx, Topic{Title: "批量证据话题"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	report, err := st.CreateMessage(ctx, Message{
		TopicID: tp.ID, Channel: ChannelPublic, SenderType: SenderAgent, SenderName: "砚砚",
		AgentID: "codex", Content: "已完成实测与回归验证", Status: StatusComplete,
	})
	if err != nil {
		t.Fatalf("create report: %v", err)
	}
	dm, err := st.CreateMessage(ctx, Message{
		TopicID: tp.ID, Channel: ChannelDM, SenderType: SenderAgent, AgentID: "codex",
		RecipientAgentID: "deepseek", Content: "私聊不可见", Status: StatusComplete,
	})
	if err != nil {
		t.Fatalf("create dm: %v", err)
	}
	streaming, err := st.CreateMessage(ctx, Message{
		TopicID: tp.ID, Channel: ChannelPublic, SenderType: SenderUser, SenderName: "用户",
		Content: "未完成内容", Status: StatusStreaming,
	})
	if err != nil {
		t.Fatalf("create streaming: %v", err)
	}
	friend, err := st.CreateTopic(ctx, Topic{Title: "好友话题", ExternalKey: FriendTopicExternalKeyPrefix + "dev9"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic friend: %v", err)
	}
	friendMsg, err := st.CreateMessage(ctx, Message{
		TopicID: friend.ID, Channel: ChannelPublic, SenderType: SenderUser, SenderName: "好友",
		Content: "好友正文", Status: StatusComplete,
	})
	if err != nil {
		t.Fatalf("create friend msg: %v", err)
	}
	got, err := st.GetPublicMessagesByIDs(ctx, []string{report.ID, report.ID, dm.ID, streaming.ID, friendMsg.ID, "msg_missing"})
	if err != nil {
		t.Fatalf("GetPublicMessagesByIDs: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("expected only 1 public message, got %+v", got)
	}
	item, ok := got[report.ID]
	if !ok || item.TopicTitle != "批量证据话题" || item.AgentID != "codex" || item.SenderName != "砚砚" || item.SenderType != SenderAgent || item.CreatedAt.IsZero() {
		t.Fatalf("unexpected batch projection: %+v", item)
	}
}

func TestExternalContextTopicScopeContract(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	prefixes := ExternalContextTopicKeyPrefixes()
	hasPluginPrefix := false
	for _, p := range prefixes {
		if p == PluginExternalTopicKeyPrefix {
			hasPluginPrefix = true
		}
		if !IsExternalContextTopicKey(p + "sample-1") {
			t.Fatalf("ExternalContextTopicKeyPrefixes entry %q must satisfy IsExternalContextTopicKey", p)
		}
	}
	if !hasPluginPrefix {
		t.Fatalf("ExternalContextTopicKeyPrefixes missing %q: %v", PluginExternalTopicKeyPrefix, prefixes)
	}

	normal, err := st.CreateTopic(ctx, Topic{Title: "普通本地话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	normalMsg, err := st.CreateMessage(ctx, Message{
		TopicID: normal.ID, Channel: ChannelPublic, SenderType: SenderUser, Content: "本地可见消息", Status: StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}

	allTopicIDs := []string{normal.ID}
	allMsgIDs := []string{normalMsg.ID}
	extTopicIDs := make([]string, 0, len(prefixes))
	for i, p := range prefixes {
		extKey := p + "ext-" + string(rune('a'+i))
		tp, err := st.CreateTopic(ctx, Topic{Title: "外部隔离话题 " + extKey, ExternalKey: extKey}, nil)
		if err != nil {
			t.Fatalf("CreateTopic(%s): %v", extKey, err)
		}
		extTopicIDs = append(extTopicIDs, tp.ID)
		allTopicIDs = append(allTopicIDs, tp.ID)
		for _, sender := range []SenderType{SenderUser, SenderAgent} {
			time.Sleep(time.Millisecond)
			m, err := st.CreateMessage(ctx, Message{
				TopicID: tp.ID, Channel: ChannelPublic, SenderType: sender, AgentID: "codex",
				Content: "外部隐私内容 " + extKey, Status: StatusComplete,
			})
			if err != nil {
				t.Fatalf("CreateMessage(%s): %v", extKey, err)
			}
			allMsgIDs = append(allMsgIDs, m.ID)
		}
	}

	if cnt, err := st.CountCompletedPublicMessagesSince(ctx, time.Time{}); err != nil || cnt != 1 {
		t.Fatalf("CountCompletedPublicMessagesSince leaked external topic messages: cnt=%d err=%v", cnt, err)
	}
	if delta, err := st.ListRecentPublicMessagesSince(ctx, time.Time{}, 50); err != nil || len(delta) != 1 || delta[0].MessageID != normalMsg.ID {
		t.Fatalf("ListRecentPublicMessagesSince(zero) leaked external topics: %+v err=%v", delta, err)
	}
	if delta, err := st.ListRecentPublicMessagesSince(ctx, normalMsg.CreatedAt.Add(-time.Second), 50); err != nil || len(delta) != 1 || delta[0].MessageID != normalMsg.ID {
		t.Fatalf("ListRecentPublicMessagesSince(since) leaked external topics: %+v err=%v", delta, err)
	}
	if titles, err := st.TopicTitlesByIDs(ctx, allTopicIDs); err != nil || len(titles) != 1 || titles[normal.ID] != normal.Title {
		t.Fatalf("TopicTitlesByIDs leaked external topics: %+v err=%v", titles, err)
	}
	if acts, err := st.GetTopicPublicCompletionActivity(ctx, allTopicIDs); err != nil || len(acts) != 1 {
		t.Fatalf("GetTopicPublicCompletionActivity leaked external topics: %+v err=%v", acts, err)
	}
	if evs, err := st.GetPublicMessagesByIDs(ctx, allMsgIDs); err != nil || len(evs) != 1 || evs[normalMsg.ID].ID != normalMsg.ID {
		t.Fatalf("GetPublicMessagesByIDs leaked external topics: %+v err=%v", evs, err)
	}
	for _, tid := range extTopicIDs {
		if latest, err := st.ListLatestPublicMessagesForTopic(ctx, tid, 5); err != nil || len(latest) != 0 {
			t.Fatalf("ListLatestPublicMessagesForTopic(%s) leaked external messages: %+v err=%v", tid, latest, err)
		}
	}
}
