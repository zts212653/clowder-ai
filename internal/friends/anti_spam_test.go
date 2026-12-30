package friends

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestPlazaKnockSourceManualWakeAndClosedGate(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hub := relay.NewHub("", nil, "test-1.0")
	defer hub.Close()
	ts := httptest.NewServer(hub.Handler())
	defer ts.Close()

	cats := []store.Agent{{ID: "cat1", Name: "Cat1", DisplayName: "Cat1", Available: true}}
	ra, fmA := setupTestHost(t, ts.URL, "DESKTOP-XXXX", false, cats)
	rb, fmB := setupTestHost(t, ts.URL, "TargetHost", false, cats)
	waitConnected(t, ra)
	waitConnected(t, rb)

	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatalf("GetCard: %v", err)
	}

	// 1) When B closes plaza knocks, plaza-sourced request is rejected while direct ID add still works.
	plazaClosed := true
	fmB.SetPlazaClosedChecker(func() bool { return plazaClosed })

	if _, err := fmA.AddByInputWithOptions(ctx, cardB.CardCode, "", "广场打招呼", AddFriendOptions{
		Source:      FriendSourcePlaza,
		SourceLabel: "Codex",
	}); err == nil {
		t.Fatal("expected plaza knock to fail when recipient plaza gateMode is closed")
	}

	// 2) Opening plaza allows knock and preserves source, sourceLabel, sourceNote, defaulting to manual cat wake.
	plazaClosed = false
	res, err := fmA.AddByInputWithOptions(ctx, cardB.CardCode, "", "聊聊用量面板", AddFriendOptions{
		Source:      FriendSourcePlaza,
		SourceLabel: "Codex",
	})
	if err != nil || res.Status != "pending" {
		t.Fatalf("plaza knock failed: res=%+v err=%v", res, err)
	}
	snapB := fmB.Snapshot(ctx)
	if len(snapB.IncomingRequests) != 1 {
		t.Fatalf("expected 1 incoming request, got %d", len(snapB.IncomingRequests))
	}
	inReq := snapB.IncomingRequests[0]
	if inReq.Source != FriendSourcePlaza || inReq.SourceLabel != "Codex" {
		t.Fatalf("incoming request lost plaza origin: %+v", inReq)
	}

	fv, _, err := fmB.AcceptRequest(ctx, ra.Identity().DeviceID(), "")
	if err != nil {
		t.Fatalf("AcceptRequest: %v", err)
	}
	if fv.IncomingCatWake != IncomingCatWakeManual {
		t.Fatalf("plaza friend should default to manual incomingCatWake, got %q", fv.IncomingCatWake)
	}
	if fv.Source != FriendSourcePlaza || fv.SourceLabel != "Codex" || fv.SourceNote != "聊聊用量面板" {
		t.Fatalf("accepted plaza friend lost origin snapshot: %+v", fv)
	}
	fB, ok := fmB.GetFriend(ra.Identity().DeviceID())
	if !ok || ShouldAutoWakeCat(fB) {
		t.Fatalf("plaza friend must not auto-wake local cat by default: %+v", fB)
	}
	if fmB.AllowsAutoGroupInvite(ra.Identity().DeviceID()) {
		t.Fatal("plaza manual-wake friend must not be allowed to auto-join multi-member groups")
	}

	// 3) Explicitly promoting incomingCatWake to "auto" enables auto-wake unless muted.
	auto := IncomingCatWakeAuto
	if _, err := fmB.UpdateFriend(ctx, ra.Identity().DeviceID(), FriendFieldsPatch{IncomingCatWake: &auto}); err != nil {
		t.Fatalf("UpdateFriend auto wake: %v", err)
	}
	fB, _ = fmB.GetFriend(ra.Identity().DeviceID())
	if !ShouldAutoWakeCat(fB) {
		t.Fatalf("expected auto wake after promotion: %+v", fB)
	}
	if _, err := fmB.SetFriendMuted(ctx, ra.Identity().DeviceID(), true); err != nil {
		t.Fatalf("SetFriendMuted: %v", err)
	}
	fB, _ = fmB.GetFriend(ra.Identity().DeviceID())
	if ShouldAutoWakeCat(fB) {
		t.Fatal("muted friend must never auto-wake local cat")
	}
}

func TestBlockDeviceProtocolEnforcementAndNewThreadRateLimit(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hub := relay.NewHub("", nil, "test-1.0")
	defer hub.Close()
	ts := httptest.NewServer(hub.Handler())
	defer ts.Close()

	cats := []store.Agent{{ID: "cat1", Name: "Cat1", DisplayName: "Cat1", Available: true}}
	ra, fmA := setupTestHost(t, ts.URL, "Sender", false, cats)
	rb, fmB := setupTestHost(t, ts.URL, "Receiver", false, cats)
	waitConnected(t, ra)
	waitConnected(t, rb)

	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatalf("GetCard: %v", err)
	}
	if _, err := fmA.AddByInput(ctx, cardB.CardCode, "B", ""); err != nil {
		t.Fatalf("AddByInput: %v", err)
	}
	if _, _, err := fmB.AcceptRequest(ctx, ra.Identity().DeviceID(), "A"); err != nil {
		t.Fatalf("AcceptRequest: %v", err)
	}

	// 1) New-thread rate limit blocks spawning spammy fresh threads, while replies in an existing thread keep flowing.
	fmB.SetNewThreadRateLimit(2, time.Hour)
	fmB.SetIncomingHandler(func(ctx context.Context, msg IncomingMessage) (IncomingResult, error) {
		return IncomingResult{LocalTopicID: "tp_" + msg.ThreadID, LocalAgentID: "cat1", TargetCat: "Cat1"}, nil
	})
	res1, err := fmA.SendMessage(ctx, SendRequest{FriendDeviceID: rb.Identity().DeviceID(), Text: "topic 1", ThreadID: "ft_spam_1"})
	if err != nil || !res1.Delivered {
		t.Fatalf("thread 1 failed: %+v err=%v", res1, err)
	}
	res2, err := fmA.SendMessage(ctx, SendRequest{FriendDeviceID: rb.Identity().DeviceID(), Text: "topic 2", ThreadID: "ft_spam_2"})
	if err != nil || !res2.Delivered {
		t.Fatalf("thread 2 failed: %+v err=%v", res2, err)
	}
	// Existing thread still succeeds even after hitting the new-thread cap.
	if resExist, err := fmA.SendMessage(ctx, SendRequest{FriendDeviceID: rb.Identity().DeviceID(), Text: "reply 1", ThreadID: "ft_spam_1"}); err != nil || !resExist.Delivered {
		t.Fatalf("existing thread reply should pass, got %+v err=%v", resExist, err)
	}
	// 3rd fresh thread is rate limited.
	if _, err := fmA.SendMessage(ctx, SendRequest{FriendDeviceID: rb.Identity().DeviceID(), Text: "topic 3", ThreadID: "ft_spam_3"}); !errors.Is(err, ErrRateLimited) {
		t.Fatalf("3rd fresh thread expected ErrRateLimited, got %v", err)
	}

	// 2) Blocking removes friendship and rejects subsequent messages and re-knock requests at the protocol layer.
	var syncedBlocked bool
	fmB.SetBlockSyncHook(func(deviceID string, blocked bool) {
		if deviceID == ra.Identity().DeviceID() {
			syncedBlocked = blocked
		}
	})
	snap, err := fmB.BlockDevice(ctx, ra.Identity().DeviceID())
	if err != nil {
		t.Fatalf("BlockDevice: %v", err)
	}
	if !syncedBlocked || len(snap.Friends) != 0 || !fmB.IsBlocked(ra.Identity().DeviceID()) {
		t.Fatalf("block state incomplete: synced=%v friends=%d blocked=%v", syncedBlocked, len(snap.Friends), snap.BlockedDeviceIDs)
	}
	if _, err := fmA.SendMessage(ctx, SendRequest{FriendDeviceID: rb.Identity().DeviceID(), Text: "after block"}); err == nil {
		t.Fatal("blocked sender must not be able to deliver messages")
	}
	if _, err := fmA.AddByInput(ctx, cardB.CardCode, "B", "re-knock"); err == nil {
		t.Fatal("blocked sender must not be able to re-knock using permanent card")
	}
}

func TestRejectWeakTrustMultiMemberGroupInviteLeavesRelayRoom(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hub := relay.NewHub("", nil, "test-1.0")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("EnableRooms: %v", err)
	}
	defer hub.Close()
	ts := httptest.NewServer(hub.Handler())
	defer ts.Close()

	cats := []store.Agent{{ID: "cat1", Name: "Cat1", DisplayName: "Cat1", Available: true}}
	gmA, _, rmA, _, _ := setupTestGroupPeer(t, ts.URL, "SpammerA", []store.CatGroupCat{{ID: "cat1", Name: "Cat1"}})
	gmB, stB, rmB, _, _ := setupTestGroupPeer(t, ts.URL, "VictimB", []store.CatGroupCat{{ID: "cat1", Name: "Cat1"}})

	fmA, err := NewManager(t.TempDir()+"/friends-a.json", rmA, func(context.Context) ([]store.Agent, error) { return cats, nil })
	if err != nil {
		t.Fatalf("fmA: %v", err)
	}
	t.Cleanup(fmA.Close)
	fmB, err := NewManager(t.TempDir()+"/friends-b.json", rmB, func(context.Context) ([]store.Agent, error) { return cats, nil })
	if err != nil {
		t.Fatalf("fmB: %v", err)
	}
	t.Cleanup(fmB.Close)
	lanOff, portZero := false, 0
	nameA, nameB := "SpammerA", "VictimB"
	if _, err := fmA.UpdateProfile(ctx, &nameA, nil, nil, nil, &lanOff, &portZero, nil); err != nil {
		t.Fatalf("fmA profile: %v", err)
	}
	if _, err := fmB.UpdateProfile(ctx, &nameB, nil, nil, nil, &lanOff, &portZero, nil); err != nil {
		t.Fatalf("fmB profile: %v", err)
	}
	fmA.Start()
	fmB.Start()
	waitConnected(t, rmA)
	waitConnected(t, rmB)

	// Pair via plaza knock so B marks A as incomingCatWake=manual (weak trust).
	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatalf("GetCard: %v", err)
	}
	if _, err := fmA.AddByInputWithOptions(ctx, cardB.CardCode, "", "广场敲门", AddFriendOptions{Source: FriendSourcePlaza}); err != nil {
		t.Fatalf("plaza knock: %v", err)
	}
	if _, _, err := fmB.AcceptRequest(ctx, rmA.Identity().DeviceID(), ""); err != nil {
		t.Fatalf("accept: %v", err)
	}

	trustedPubs := map[string]string{
		rmA.Identity().DeviceID(): relay.B64U(rmA.Identity().PublicBytes()),
		rmB.Identity().DeviceID(): relay.B64U(rmB.Identity().PublicBytes()),
	}
	lookupPub := func(id string) (string, bool) { p, ok := trustedPubs[id]; return p, ok }
	gmA.SetFriendSignPubProvider(lookupPub)
	gmB.SetFriendSignPubProvider(lookupPub)
	gmB.AttachLANManager(fmB)

	// A invites B into a multi-member group; B must reject auto-join AND actively leave the room on the hub.
	if _, err := gmA.CreateGroup(ctx, "广告推广大群", []string{"cat1"}, []InviteTarget{{
		DeviceID:    rmB.Identity().DeviceID(),
		SignPub:     relay.B64U(rmB.Identity().PublicBytes()),
		DisplayName: "VictimB",
		Cats:        []store.CatGroupCat{{ID: "cat1", Name: "Cat1"}},
	}}, ts.URL); err != nil {
		t.Fatalf("CreateGroup: %v", err)
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatalf("SyncAll: %v", err)
	}
	groupsB, err := stB.ListCatGroups(ctx)
	if err != nil {
		t.Fatalf("ListCatGroups: %v", err)
	}
	if len(groupsB) != 0 {
		t.Fatalf("weak-trust plaza friend must not silently auto-join B into multi-member group, got %+v", groupsB)
	}
	var mine struct {
		Rooms []relay.RoomSummary `json:"rooms"`
	}
	if err := gmB.doHubJSON(ctx, ts.URL, http.MethodGet, "/relay/rooms/mine", nil, &mine); err != nil {
		t.Fatalf("GET /relay/rooms/mine: %v", err)
	}
	if len(mine.Rooms) != 0 {
		t.Fatalf("expected B to actively leave rejected group on hub (no 50-room quota leak), still member of %+v", mine.Rooms)
	}
}
