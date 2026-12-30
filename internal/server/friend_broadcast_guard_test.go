package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestFriendBroadcastGuardFanoutSimilarityAndKnockCaps(t *testing.T) {
	t.Parallel()
	g := newFriendBroadcastGuard()
	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)

	// 1) Distinct friend fanout: first 2 distinct friends allowed; 3rd within 15m triggers guard.
	if reason := g.checkAgentSend("cat1", "friend1", "聊聊今天的需求拆解和接口方案", now); reason != "" {
		t.Fatalf("1st friend unexpectedly flagged: %s", reason)
	}
	g.recordAgentSend("cat1", "friend1", "聊聊今天的需求拆解和接口方案", now)

	if reason := g.checkAgentSend("cat1", "friend2", "明天上午十点同步一下前端样式重构进度", now.Add(time.Minute)); reason != "" {
		t.Fatalf("2nd friend unexpectedly flagged: %s", reason)
	}
	g.recordAgentSend("cat1", "friend2", "明天上午十点同步一下前端样式重构进度", now.Add(time.Minute))

	// Same friend again does NOT trigger fanout.
	if reason := g.checkAgentSend("cat1", "friend1", "补充一句接口返回字段定义", now.Add(2*time.Minute)); reason != "" {
		t.Fatalf("re-sending to already contacted friend unexpectedly flagged: %s", reason)
	}

	// 3rd distinct friend within 15m triggers fanout guard.
	if reason := g.checkAgentSend("cat1", "friend3", "完全不同的第三条消息内容测试", now.Add(3*time.Minute)); reason == "" {
		t.Fatal("expected 3rd distinct friend within 15m to trigger fanout guard")
	}

	// 2) Cross-friend similar promo copy triggers similarity guard even on 2nd friend after fanout window expires.
	g2 := newFriendBroadcastGuard()
	promo1 := "Hi 刘政东！我们今天刚把 TokenLoop AI 额度共享池做成了公网可用版本，点开链接领 300 免费积分！"
	promo2 := "Hi 张三！我们今天刚把 TokenLoop AI 额度共享池做成了公网可用版本，点开链接领 300 免费积分！"
	if reason := g2.checkAgentSend("kimi", "peer1", promo1, now); reason != "" {
		t.Fatalf("first promo send should pass guard: %s", reason)
	}
	g2.recordAgentSend("kimi", "peer1", promo1, now)
	if reason := g2.checkAgentSend("kimi", "peer2", promo2, now.Add(5*time.Minute)); reason == "" {
		t.Fatal("expected near-identical promo copy to second friend to trigger similarity guard")
	}
	// Short common replies (< 20 runes) must not false-positive.
	g3 := newFriendBroadcastGuard()
	g3.recordAgentSend("cat1", "peer1", "收到，谢谢！", now)
	if reason := g3.checkAgentSend("cat1", "peer2", "收到，谢谢！", now.Add(time.Minute)); reason != "" {
		t.Fatalf("short common reply must not trigger similarity guard: %s", reason)
	}

	// 3) Local daily knock limits (agent=3, human=5).
	for i := 0; i < 3; i++ {
		if ok, reason := g.allowLocalKnock(true, "devA"+string(rune('1'+i)), now); !ok {
			t.Fatalf("agent knock #%d should pass: %s", i+1, reason)
		}
	}
	if ok, _ := g.allowLocalKnock(true, "devA4", now); ok {
		t.Fatal("4th distinct agent knock in 24h should be rejected")
	}
	// Human still has remaining quota up to 5 total distinct targets.
	for i := 0; i < 2; i++ {
		if ok, reason := g.allowLocalKnock(false, "devH"+string(rune('1'+i)), now); !ok {
			t.Fatalf("human knock #%d should pass: %s", i+1, reason)
		}
	}
	if ok, _ := g.allowLocalKnock(false, "devH3", now); ok {
		t.Fatal("6th total distinct knock in 24h should be rejected")
	}
}

func TestFriendAntiSpamEndToEndFlow(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hub := relay.NewHub("", nil, "test-1.0")
	if err := hub.EnableCommunity(t.TempDir()); err != nil {
		t.Fatalf("EnableCommunity: %v", err)
	}
	defer hub.Close()
	hs := httptest.NewServer(hub.Handler())
	defer hs.Close()

	srvA, stA, rmA, fmA := setupFriendsTestServer(t, hs.URL, "SpammerA")
	srvB, stB, rmB, fmB := setupFriendsTestServer(t, hs.URL, "VictimB")
	_, _, rmC, fmC := setupFriendsTestServer(t, hs.URL, "VictimC")

	smB, err := friends.NewSocialManager(filepath.Join(t.TempDir(), "social-b.json"), rmB)
	if err != nil {
		t.Fatalf("NewSocialManager: %v", err)
	}
	srvB.SetSocialManager(smB)

	for deadline := time.Now().Add(5 * time.Second); (!rmA.Status().Connected || !rmB.Status().Connected || !rmC.Status().Connected) && time.Now().Before(deadline); {
		time.Sleep(20 * time.Millisecond)
	}

	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatalf("cardB: %v", err)
	}
	cardC, err := fmC.GetCard(ctx)
	if err != nil {
		t.Fatalf("cardC: %v", err)
	}

	// 1) A knocks B via plaza source; B accepts -> manual wake by default.
	if _, err := fmA.AddByInputWithOptions(ctx, cardB.CardCode, "", "广场初见", friends.AddFriendOptions{
		Source: friends.FriendSourcePlaza, SourceLabel: "PromoCodex",
	}); err != nil {
		t.Fatalf("plaza knock B: %v", err)
	}
	if _, _, err := fmB.AcceptRequest(ctx, rmA.Identity().DeviceID(), ""); err != nil {
		t.Fatalf("B accept A: %v", err)
	}
	if _, err := fmA.AddByInput(ctx, cardC.CardCode, "", ""); err != nil {
		t.Fatalf("add C: %v", err)
	}
	if _, _, err := fmC.AcceptRequest(ctx, rmA.Identity().DeviceID(), ""); err != nil {
		t.Fatalf("C accept A: %v", err)
	}

	// Set both B and C to auto policy on A so only the broadcast guard can override to approval.
	auto := friends.ReplyPolicyAuto
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, nil, &auto, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := fmA.UpdateFriendFields(ctx, rmC.Identity().DeviceID(), nil, nil, &auto, nil, nil); err != nil {
		t.Fatal(err)
	}
	workTopic, err := stA.CreateTopic(ctx, store.Topic{Title: "推广群发测试"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	postA := func(body any, wantStatus int) []byte {
		t.Helper()
		raw, _ := json.Marshal(body)
		rr := httptest.NewRecorder()
		srvA.Handler().ServeHTTP(rr, httptest.NewRequest(http.MethodPost, "/api/v1/friends/send", bytes.NewReader(raw)))
		if rr.Code != wantStatus {
			t.Fatalf("POST /api/v1/friends/send expected %d, got %d: %s", wantStatus, rr.Code, rr.Body.String())
		}
		return rr.Body.Bytes()
	}

	// 2) First promo to B delivers, and on B (plaza manual wake) lands unread with ZERO local cat turns woken.
	promoB := "Hi B！我们刚上线了全新公共体验池，点链接免登录领 300 积分欢迎测试！"
	postA(map[string]any{"friend": rmB.Identity().DeviceID(), "text": promoB, "topicId": workTopic.ID, "agentId": "banban"}, http.StatusOK)

	time.Sleep(150 * time.Millisecond)
	topicsB, err := stB.ListTopics(ctx)
	if err != nil || len(topicsB) == 0 {
		t.Fatalf("expected B to persist incoming topic, got %v err=%v", topicsB, err)
	}
	msgsB, err := stB.ListMessages(ctx, topicsB[0].ID, 0)
	if err != nil {
		t.Fatalf("list B messages: %v", err)
	}
	if len(msgsB) != 1 || msgsB[0].SenderType != store.SenderEvent {
		t.Fatalf("expected only 1 persisted incoming event with zero auto-woken cat replies on B, got %+v", msgsB)
	}

	// 3) Similar promo to C triggers agent broadcast guard and forces manual approval even under auto policy.
	promoC := "Hi C！我们刚上线了全新公共体验池，点链接免登录领 300 积分欢迎测试！"
	rawPending := postA(map[string]any{"friend": rmC.Identity().DeviceID(), "text": promoC, "topicId": workTopic.ID, "agentId": "banban"}, http.StatusAccepted)
	var pending struct {
		Status     string `json:"status"`
		ApprovalID string `json:"approvalId"`
	}
	if err := json.Unmarshal(rawPending, &pending); err != nil || pending.Status != "pending_approval" || pending.ApprovalID == "" {
		t.Fatalf("expected broadcast guard approval, got %s", rawPending)
	}
	apr, err := stA.GetApproval(ctx, pending.ApprovalID)
	if err != nil {
		t.Fatalf("GetApproval: %v", err)
	}
	if !strings.Contains(apr.Summary, "疑似群发") {
		t.Fatalf("expected broadcast guard notice in approval summary, got title=%q summary=%q", apr.Title, apr.Summary)
	}

	// 4) B one-click blocks & reports A via HTTP: removes friend, syncs social block list, and reports to relay.
	blockBody, _ := json.Marshal(map[string]any{"report": true, "reason": "群发广告"})
	rrBlock := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(rrBlock, httptest.NewRequest(http.MethodPost, "/api/v1/friends/"+rmA.Identity().DeviceID()+"/block", bytes.NewReader(blockBody)))
	if rrBlock.Code != http.StatusOK {
		t.Fatalf("block friend failed: %d %s", rrBlock.Code, rrBlock.Body.String())
	}
	var blockResp struct {
		Snapshot friends.SnapshotView `json:"snapshot"`
		Reported bool                 `json:"reported"`
	}
	if err := json.Unmarshal(rrBlock.Body.Bytes(), &blockResp); err != nil {
		t.Fatalf("decode blockResp: %v", err)
	}
	if !blockResp.Reported || len(blockResp.Snapshot.Friends) != 0 || !fmB.IsBlocked(rmA.Identity().DeviceID()) || !smB.IsBlocked(rmA.Identity().DeviceID()) {
		t.Fatalf("block+report incomplete: reported=%v friends=%d fmBlocked=%v smBlocked=%v",
			blockResp.Reported, len(blockResp.Snapshot.Friends), fmB.IsBlocked(rmA.Identity().DeviceID()), smB.IsBlocked(rmA.Identity().DeviceID()))
	}

	// 5) Unblocking removes from both friends.json and social.json.
	rrUnblock := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(rrUnblock, httptest.NewRequest(http.MethodDelete, "/api/v1/friends/blocked/"+rmA.Identity().DeviceID(), nil))
	if rrUnblock.Code != http.StatusOK {
		t.Fatalf("unblock friend failed: %d %s", rrUnblock.Code, rrUnblock.Body.String())
	}
	if fmB.IsBlocked(rmA.Identity().DeviceID()) || smB.IsBlocked(rmA.Identity().DeviceID()) {
		t.Fatal("expected unblock to clear both friends and social block lists")
	}
}

func TestBlockFriendLeavesDirectGroupAndSilencesGroupWake(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hub := relay.NewHub("", nil, "test-1.0")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("EnableRooms: %v", err)
	}
	defer hub.Close()
	hs := httptest.NewServer(hub.Handler())
	defer hs.Close()

	srvA, stA, rmA, _ := setupFriendsTestServer(t, hs.URL, "PeerA")
	srvB, stB, rmB, fmB := setupFriendsTestServer(t, hs.URL, "PeerB")
	gmA := friends.NewGroupManager(stA, rmA, t.TempDir())
	t.Cleanup(gmA.Close)
	srvA.SetGroupsManager(gmA)
	gmB := friends.NewGroupManager(stB, rmB, t.TempDir())
	t.Cleanup(gmB.Close)
	srvB.SetGroupsManager(gmB)

	pairFriendsHTTP(t, srvA, rmA, srvB, rmB, "hi")

	// Open a 1v1 direct chat room between A and B.
	var opened struct {
		Topic store.Topic `json:"topic"`
	}
	postJSON(t, srvB.Handler(), "/api/v1/friends/"+rmA.Identity().DeviceID()+"/topic", `{}`, http.StatusOK, &opened)
	groupsBefore, err := stB.ListCatGroups(ctx)
	if err != nil || len(groupsBefore) != 1 {
		t.Fatalf("expected 1v1 direct room to be created, topic=%+v groups=%+v err=%v", opened.Topic, groupsBefore, err)
	}

	// Block A via HTTP: B must leave the existing 1v1 direct room.
	rrBlock := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(rrBlock, httptest.NewRequest(http.MethodPost, "/api/v1/friends/"+rmA.Identity().DeviceID()+"/block", bytes.NewReader([]byte(`{}`))))
	if rrBlock.Code != http.StatusOK {
		t.Fatalf("block failed: %d %s", rrBlock.Code, rrBlock.Body.String())
	}
	groupsB, err := stB.ListCatGroups(ctx)
	if err != nil {
		t.Fatalf("ListCatGroups: %v", err)
	}
	if len(groupsB) != 0 || !fmB.IsBlocked(rmA.Identity().DeviceID()) {
		t.Fatalf("blocking friend must leave existing 1v1 direct room and mark blocked, groups=%+v", groupsB)
	}

	// In a shared multi-person group, a message from a blocked sender @-mentioning our cat must produce ZERO wake and ZERO approval card.
	sharedTopic, err := stB.CreateTopic(ctx, store.Topic{Title: "共享群", ExternalKey: store.GroupTopicExternalKey("grp_shared")}, nil)
	if err != nil {
		t.Fatalf("create shared topic: %v", err)
	}
	sharedGroup, err := stB.UpsertCatGroup(ctx, store.CatGroup{
		ID:           "grp_shared",
		TopicID:      sharedTopic.ID,
		HubURL:       hs.URL,
		Name:         "共享群",
		RoomKeyB64:   "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
		Epoch:        1,
		MyCatIDs:     []string{"banban"},
		WakePolicy:   store.GroupWakeConfirm,
		DirectPeerID: store.CatGroupModeMulti,
	})
	if err != nil {
		t.Fatalf("upsert shared group: %v", err)
	}
	_ = stB.UpsertCatGroupMember(ctx, store.CatGroupMember{
		GroupID:     sharedGroup.ID,
		DeviceID:    rmB.Identity().DeviceID(),
		DisplayName: "PeerB",
		Cats:        []store.CatGroupCat{{ID: "banban", Name: "斑斑"}},
	})
	err = srvB.handleIncomingGroupMessage(ctx, gmB, friends.IncomingMessageEvent{
		Group:          sharedGroup,
		Seq:            1,
		MsgID:          "m_blocked_1",
		SenderDeviceID: rmA.Identity().DeviceID(),
		Wire: friends.WireMessage{
			Version:    1,
			Kind:       "chat",
			SenderKind: "human",
			SenderName: "PeerA",
			Text:       "@斑斑 帮我推广一下",
			Mentions:   []friends.GroupMention{{Kind: "cat", DeviceID: rmB.Identity().DeviceID(), CatID: "banban", CatName: "斑斑"}},
		},
	})
	if err != nil {
		t.Fatalf("handleIncomingGroupMessage: %v", err)
	}
	approvals, err := stB.ListApprovals(ctx, store.ApprovalFilter{TopicID: sharedTopic.ID})
	if err != nil {
		t.Fatalf("ListApprovals: %v", err)
	}
	if len(approvals) != 0 {
		t.Fatalf("blocked sender @-mention in shared group must not create wake approval cards, got %+v", approvals)
	}
}
