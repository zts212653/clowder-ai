package server

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func waitForCondition(t *testing.T, timeout time.Duration, desc string, fn func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if fn() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", desc)
}

func TestFriendDirectChatNoWakeByDefaultAndExplicitMentionSync(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hub, hubURL := newTestFriendsHub(t)
	srvA, stA, rmA, fmA := setupFriendsTestServer(t, hubURL, "政东")
	srvB, stB, rmB, fmB := setupFriendsTestServer(t, hubURL, "泽丰")

	// Give B a second unexposed cat ("hidden") and expose only "banban" to A.
	if _, err := stB.CreateAgent(ctx, store.Agent{
		ID: "hidden", Name: "暗暗", DisplayName: "暗暗", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatalf("create hidden agent: %v", err)
	}
	defB, exposedB := "banban", []string{"banban"}
	if _, err := fmB.UpdateProfile(ctx, nil, &defB, &exposedB, nil, nil, nil, nil); err != nil {
		t.Fatalf("update B exposed cats: %v", err)
	}

	pairFriendsHTTP(t, srvA, rmA, srvB, rmB, "")
	devA := rmA.Identity().DeviceID()
	devB := rmB.Identity().DeviceID()

	// Refresh peer cat list on A; give B a local-only remark for A to verify it never leaks over replyTo.
	postJSON(t, srvA.Handler(), "/api/v1/friends/"+devB+"/probe", "{}", http.StatusOK, nil)
	localRemark := "本地备注甲"
	if _, err := fmB.UpdateFriendFields(ctx, devA, &localRemark, nil, nil, nil, nil); err != nil {
		t.Fatalf("set local remark on B: %v", err)
	}

	// Open P2P 1v1 friend topic on A.
	var topicA store.Topic
	postJSON(t, srvA.Handler(), "/api/v1/friends/"+devB+"/topic", "{}", http.StatusOK, &topicA)
	if topicA.ExternalKey != store.FriendTopicExternalKey(devB) {
		t.Fatalf("expected P2P friend topic key, got %q", topicA.ExternalKey)
	}
	// Verify system prompt for P2P 1v1 friend topic omits the conflicting "正文 @ 不会唤醒" rule.
	if prompt := engine.BuildSystemPromptWithLineageAndLocale(store.Agent{ID: "banban", Name: "斑斑"}, topicA, nil, true, engine.TopicLineageContext{}, ""); strings.Contains(prompt, "不会唤醒同伴") {
		t.Fatalf("P2P friend topic system prompt must not conflict with @-mention rule")
	}
	// Verify spaced owner mentions ("@Bob Jones/斑斑") pass defense-in-depth text verification while prose does not.
	if !friends.TextHasExplicitCatMention("@Bob Jones/斑斑 帮我看下", "斑斑") ||
		friends.TextHasExplicitCatMention("@alice hello world please check a/斑斑", "斑斑") {
		t.Fatalf("TextHasExplicitCatMention failed spaced-owner / prose-rejection contract")
	}

	// 1) Routing preview without @ returns zero targets.
	var prevNoMention engine.RoutingDecision
	postJSON(t, srvA.Handler(), "/api/v1/topics/"+topicA.ID+"/routing/preview", map[string]string{
		"content": "晚上吃什么？",
	}, http.StatusOK, &prevNoMention)
	if prevNoMention.Explicit || len(prevNoMention.TargetAgentIDs) != 0 {
		t.Fatalf("plain 1v1 chat must not target any cat: %+v", prevNoMention)
	}

	// 2) Plain human-to-human message wakes NEITHER A's cat NOR B's cat.
	var postPlain engine.PostResult
	postJSON(t, srvA.Handler(), "/api/v1/topics/"+topicA.ID+"/messages", map[string]string{
		"content": "晚上吃什么？",
	}, http.StatusCreated, &postPlain)
	if len(postPlain.Routing.TargetAgentIDs) != 0 {
		t.Fatalf("plain 1v1 chat must not wake local cat: %+v", postPlain.Routing)
	}
	time.Sleep(100 * time.Millisecond)
	srvA.engine.Wait()
	srvB.engine.Wait()

	msgsA, _ := stA.ListMessages(ctx, topicA.ID, 0)
	if len(msgsA) != 1 || msgsA[0].SenderType != store.SenderUser {
		t.Fatalf("expected only 1 user message on A (no local cat wake), got %+v", msgsA)
	}
	topicB, err := stB.GetTopicByExternalKey(ctx, store.FriendTopicExternalKey(devA))
	if err != nil {
		t.Fatalf("expected P2P friend topic on B: %v", err)
	}
	msgsB, _ := stB.ListMessages(ctx, topicB.ID, 0)
	if len(msgsB) != 1 || msgsB[0].SenderType != store.SenderEvent || msgsB[0].EventMeta == nil ||
		msgsB[0].EventMeta.EventType != engine.FriendDirectEventType || !strings.Contains(msgsB[0].EventMeta.Title, "kind=human") {
		t.Fatalf("expected 1 quiet human direct message on B (no remote cat wake), got %+v", msgsB)
	}

	// 2b) B replies quoting A's message: local remark & local SQLite seq must NEVER cross the wire to A.
	postJSON(t, srvB.Handler(), "/api/v1/topics/"+topicB.ID+"/messages", map[string]any{
		"content": "吃火锅吧",
		"quote": map[string]any{
			"messageId":  msgsB[0].ID,
			"seq":        msgsB[0].Seq,
			"senderName": localRemark,
		},
	}, http.StatusCreated, nil)
	waitForCondition(t, 3*time.Second, "A to receive B's quoted reply without remark/seq leak", func() bool {
		msgs, _ := stA.ListMessages(ctx, topicA.ID, 0)
		for _, m := range msgs {
			if m.Content == "吃火锅吧" {
				if m.Quote == nil {
					t.Errorf("expected quote on A, got nil")
				} else {
					if m.Quote.SenderName == localRemark || strings.Contains(m.Quote.SenderName, localRemark) {
						t.Errorf("local friend remark leaked into A's received quote: %+v", m.Quote)
					}
					if m.Quote.SenderName != "政东" {
						t.Errorf("expected A's own self name on received quote, got %+v", m.Quote)
					}
					if m.Quote.Seq != 0 || m.Quote.MessageID != "" {
						t.Errorf("direct chat quote must not carry local seq/messageId across hosts: %+v", m.Quote)
					}
				}
				return true
			}
		}
		return false
	})

	// 3) Mentioning @政东/斑斑 (A's own cat): wakes A's cat AND syncs its final reply to B!
	var postOwnCat engine.PostResult
	postJSON(t, srvA.Handler(), "/api/v1/topics/"+topicA.ID+"/messages", map[string]string{
		"content": "@政东/斑斑 帮我们推荐个晚饭",
	}, http.StatusCreated, &postOwnCat)
	if len(postOwnCat.Routing.TargetAgentIDs) != 1 || postOwnCat.Routing.TargetAgentIDs[0] != "banban" {
		t.Fatalf("expected explicit wake of A's banban, got %+v", postOwnCat.Routing)
	}
	srvA.engine.Wait()
	waitForCondition(t, 3*time.Second, "B to receive A's cat reply", func() bool {
		msgs, _ := stB.ListMessages(ctx, topicB.ID, 0)
		for _, m := range msgs {
			if m.SenderType == store.SenderEvent && m.EventMeta != nil &&
				m.EventMeta.EventType == engine.FriendDirectEventType &&
				strings.Contains(m.EventMeta.Title, "kind=cat") {
				return true
			}
		}
		return false
	})

	// 4) Mentioning @泽丰/斑斑 (B's exposed cat) under default ask_before_send:
	//    creates friend.wake approval card on B without auto-waking; approving wakes B's cat and syncs back to A!
	postJSON(t, srvA.Handler(), "/api/v1/topics/"+topicA.ID+"/messages", map[string]string{
		"content": "@泽丰/斑斑 你也来建议一下",
	}, http.StatusCreated, nil)
	srvB.engine.Wait()

	var wakeApproval store.Approval
	waitForCondition(t, 3*time.Second, "B to create friend.wake approval", func() bool {
		list, _ := stB.ListApprovals(ctx, store.ApprovalFilter{TopicID: topicB.ID, Status: string(store.ApprovalPending)})
		for _, a := range list {
			if a.ActionType == friendWakeAction {
				wakeApproval = a
				return true
			}
		}
		return false
	})
	// Before approval, B must NOT have any local agent reply in topicB.
	msgsBBefore, _ := stB.ListMessages(ctx, topicB.ID, 0)
	for _, m := range msgsBBefore {
		if m.SenderType == store.SenderAgent {
			t.Fatalf("B's cat must not auto-wake under ask_before_send: %+v", m)
		}
	}

	// Approve friend.wake -> B's cat wakes and its final reply syncs back to A WITHOUT leaking B's local remark!
	postJSON(t, srvB.Handler(), "/api/v1/approvals/"+wakeApproval.ID+"/resolve", map[string]any{
		"decision": "approve",
	}, http.StatusOK, nil)
	waitForCondition(t, 3*time.Second, "A to receive B's cat reply after approval", func() bool {
		msgs, _ := stA.ListMessages(ctx, topicA.ID, 0)
		for _, m := range msgs {
			if m.SenderType == store.SenderEvent && m.EventMeta != nil &&
				m.EventMeta.EventType == engine.FriendDirectEventType &&
				strings.Contains(m.EventMeta.Title, "kind=cat") {
				if strings.Contains(m.EventMeta.Title, localRemark) {
					t.Errorf("local friend remark leaked into wire replyTo: %q", m.EventMeta.Title)
				}
				return true
			}
		}
		return false
	})

	// 4b) Direct-chat cat send for a non-exposed / revoked cat must fail closed (never fall back to default cat).
	if _, err := fmB.SendMessage(ctx, friends.SendRequest{
		FriendDeviceID: devA,
		Text:           "未开放猫回复",
		LocalAgentID:   "hidden",
		LocalCatName:   "暗暗",
		DirectChat:     true,
		DirectHuman:    false,
		IsFriendTopic:  true,
	}); !errors.Is(err, friends.ErrNoExposedCat) {
		t.Fatalf("revoked/unexposed cat direct reply must return ErrNoExposedCat, got %v", err)
	}

	// 5) Mentioning B's unexposed cat ("@泽丰/暗暗") must NEVER wake or create an approval card.
	postJSON(t, srvA.Handler(), "/api/v1/topics/"+topicA.ID+"/messages", map[string]string{
		"content": "@泽丰/暗暗 你在吗",
	}, http.StatusCreated, nil)
	time.Sleep(100 * time.Millisecond)
	srvB.engine.Wait()
	if pending, _ := stB.ListApprovals(ctx, store.ApprovalFilter{TopicID: topicB.ID, Status: string(store.ApprovalPending)}); len(pending) != 0 {
		t.Fatalf("unexposed cat mention must not create approval card: %+v", pending)
	}

	// 6) Under auto policy on B for A, @泽丰/斑斑 wakes directly with auth=auto and syncs back to A.
	autoPolicy := friends.ReplyPolicyAuto
	if _, err := fmB.UpdateFriendFields(ctx, devA, nil, nil, &autoPolicy, nil, nil); err != nil {
		t.Fatalf("set auto policy on B: %v", err)
	}
	beforeCatCountA := 0
	for _, m := range mustListMsgs(t, stA, topicA.ID) {
		if m.SenderType == store.SenderEvent && m.EventMeta != nil && strings.Contains(m.EventMeta.Title, "kind=cat") {
			beforeCatCountA++
		}
	}
	postJSON(t, srvA.Handler(), "/api/v1/topics/"+topicA.ID+"/messages", map[string]string{
		"content": "@泽丰/斑斑 自动放行测试",
	}, http.StatusCreated, nil)
	waitForCondition(t, 3*time.Second, "A to receive auto-woken reply from B's cat", func() bool {
		count := 0
		for _, m := range mustListMsgs(t, stA, topicA.ID) {
			if m.SenderType == store.SenderEvent && m.EventMeta != nil && strings.Contains(m.EventMeta.Title, "kind=cat") {
				count++
			}
		}
		return count > beforeCatCountA
	})

	// 7) When B goes offline, posting in A's 1v1 topic records an offline error bubble and wakes ZERO local cats.
	rmB.Close()
	for d := time.Now().Add(3 * time.Second); time.Now().Before(d) && hub.OnlineDeviceCount() > 1; {
		time.Sleep(25 * time.Millisecond)
	}
	_ = fmA // keep ref
	var offPost engine.PostResult
	postJSON(t, srvA.Handler(), "/api/v1/topics/"+topicA.ID+"/messages", map[string]string{
		"content": "@政东/斑斑 对方离线时不该分裂",
	}, http.StatusCreated, &offPost)
	if offPost.Message.ErrorText == "" || len(offPost.Routing.TargetAgentIDs) != 0 {
		t.Fatalf("offline P2P send must record offline error and wake zero cats: %+v", offPost)
	}
}

func mustListMsgs(t *testing.T, st *store.Store, topicID string) []store.Message {
	t.Helper()
	msgs, err := st.ListMessages(context.Background(), topicID, 0)
	if err != nil {
		t.Fatalf("list messages: %v", err)
	}
	return msgs
}

func TestFriendDirectOutOfBandSendDoesNotLeakOwnerReceipt(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, hubURL := newTestFriendsHub(t)
	srvA, stA, rmA, _ := setupFriendsTestServer(t, hubURL, "Leo")
	srvB, stB, rmB, fmB := setupFriendsTestServer(t, hubURL, "好友B")
	pairFriendsHTTP(t, srvA, rmA, srvB, rmB, "")
	devA := rmA.Identity().DeviceID()
	devB := rmB.Identity().DeviceID()
	postJSON(t, srvA.Handler(), "/api/v1/friends/"+devB+"/probe", "{}", http.StatusOK, nil)

	var topicA store.Topic
	postJSON(t, srvA.Handler(), "/api/v1/friends/"+devB+"/topic", "{}", http.StatusOK, &topicA)

	rawRunner, err := srvB.runners.Get("mock")
	mockB, ok := rawRunner.(*runtime.MockRunner)
	if err != nil || !ok {
		t.Fatalf("expected mock runner on B: err=%v", err)
	}
	const ownerReceipt = "已回复 Leo（提交给你确认后发送）：内部回执不应外泄"
	wantSendStatus := http.StatusAccepted
	var topicB store.Topic
	mockB.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		postJSON(t, srvB.Handler(), "/api/v1/friends/send", map[string]any{
			"friend":  devA,
			"text":    "真正发给 Leo 的答复",
			"topicId": topicB.ID,
			"agentId": "banban",
		}, wantSendStatus, nil)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: ownerReceipt})
	}

	// 1) Default ask_before_send: A @-mentions B's cat -> B approves friend.wake -> B's cat calls friend send (202)
	//    and outputs an owner-facing receipt -> receipt stays local on B and NEVER appears in A's 1v1 topic.
	postJSON(t, srvA.Handler(), "/api/v1/topics/"+topicA.ID+"/messages", map[string]string{
		"content": "@好友B/斑斑 帮我确认一下",
	}, http.StatusCreated, nil)
	waitForCondition(t, 3*time.Second, "B friend topic created", func() bool {
		tp, err := stB.GetTopicByExternalKey(ctx, store.FriendTopicExternalKey(devA))
		if err != nil {
			return false
		}
		topicB = tp
		return true
	})
	var wakeApr store.Approval
	waitForCondition(t, 3*time.Second, "B friend.wake approval created", func() bool {
		list, _ := stB.ListApprovals(ctx, store.ApprovalFilter{TopicID: topicB.ID, Status: string(store.ApprovalPending)})
		for _, a := range list {
			if a.ActionType == friendWakeAction {
				wakeApr = a
				return true
			}
		}
		return false
	})
	postJSON(t, srvB.Handler(), "/api/v1/approvals/"+wakeApr.ID+"/resolve", map[string]any{"decision": "approve"}, http.StatusOK, nil)
	srvB.engine.Wait()
	time.Sleep(100 * time.Millisecond)

	for _, m := range mustListMsgs(t, stA, topicA.ID) {
		if strings.Contains(m.Content, ownerReceipt) {
			t.Fatalf("ask_before_send owner receipt leaked to A's 1v1 topic: %+v", m)
		}
	}

	// 2) Auto policy: B's cat calls friend send (200) directly mid-turn and writes a closing receipt -> still must not leak.
	wantSendStatus = http.StatusOK
	autoPolicy := friends.ReplyPolicyAuto
	if _, err := fmB.UpdateFriendFields(ctx, devA, nil, nil, &autoPolicy, nil, nil); err != nil {
		t.Fatalf("set auto policy: %v", err)
	}
	postJSON(t, srvA.Handler(), "/api/v1/topics/"+topicA.ID+"/messages", map[string]string{
		"content": "@好友B/斑斑 再帮我确认一次",
	}, http.StatusCreated, nil)
	srvB.engine.Wait()
	time.Sleep(100 * time.Millisecond)

	for _, m := range mustListMsgs(t, stA, topicA.ID) {
		if strings.Contains(m.Content, ownerReceipt) {
			t.Fatalf("auto-mode owner receipt leaked to A's 1v1 topic: %+v", m)
		}
	}
}
