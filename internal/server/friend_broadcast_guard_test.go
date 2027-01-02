package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestLocalKnockDailyCaps(t *testing.T) {
	t.Parallel()
	g := newFriendBroadcastGuard()
	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)

	// Local daily knock limits (agent=3, human=5).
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

	waitRelayConnected(t, rmA, rmB, rmC)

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

	// 3) Friends explicitly configured as auto policy are sent directly without local broadcast override.
	promoC := "Hi C！我们刚上线了全新公共体验池，点链接免登录领 300 积分欢迎测试！"
	postA(map[string]any{"friend": rmC.Identity().DeviceID(), "text": promoC, "topicId": workTopic.ID, "agentId": "banban"}, http.StatusOK)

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
