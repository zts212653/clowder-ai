package friends

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

func startPersistentFriendHost(t *testing.T, dir, hubURL, displayName string) (*relay.Manager, *Manager) {
	t.Helper()
	rm, err := relay.NewManager(filepath.Join(dir, "relay.json"), http.NotFoundHandler(), "test-1.0")
	if err != nil {
		t.Fatalf("new relay manager: %v", err)
	}
	disabled := false
	if _, err := rm.UpdateConfig(&disabled, &hubURL, nil, &displayName); err != nil {
		t.Fatalf("update relay config: %v", err)
	}
	fm, err := NewManager(filepath.Join(dir, "friends.json"), rm, nil)
	if err != nil {
		t.Fatalf("new friends manager: %v", err)
	}
	lanOff := false
	p0 := 0
	if _, err := fm.UpdateProfile(context.Background(), &displayName, nil, nil, nil, &lanOff, &p0, nil); err != nil {
		t.Fatalf("update profile: %v", err)
	}
	fm.Start()
	return rm, fm
}

func waitOfflineOnHub(t *testing.T, hub *relay.Hub, expectedOnline int) {
	t.Helper()
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		if hub.OnlineDeviceCount() <= expectedOnline {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("hub online device count remained %d (want <= %d)", hub.OnlineDeviceCount(), expectedOnline)
}

func waitCondition(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", desc)
}

func TestOfflineAddAndAcceptZeroOnlineOverlapViaRelayMailbox(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hub := relay.NewHub("", nil, "test-1.0")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	dirA := t.TempDir()
	dirB := t.TempDir()

	// 1) B comes online once so the relay records its self-certifying public key, then B goes completely offline.
	rmB1, fmB1 := startPersistentFriendHost(t, dirB, hubSrv.URL, "泽丰")
	waitConnected(t, rmB1)
	cardB, err := fmB1.GetCard(ctx)
	if err != nil {
		t.Fatalf("get card B: %v", err)
	}
	devB := rmB1.Identity().DeviceID()
	fmB1.Close()
	rmB1.Close()
	waitOfflineOnHub(t, hub, 0)

	// 2) A comes online while B is offline and adds B by permanent Friend ID -> queued into relay E2EE mailbox.
	rmA1, fmA1 := startPersistentFriendHost(t, dirA, hubSrv.URL, "政东")
	waitConnected(t, rmA1)
	devA := rmA1.Identity().DeviceID()

	res, err := fmA1.AddByInput(ctx, cardB.FriendID, "小泽备注", "离线加个好友")
	if err != nil {
		t.Fatalf("A offline AddByInput failed: %v", err)
	}
	if res.Status != "queued" || res.Via != ViaRelay || res.Request == nil || res.Request.Delivery != RequestDeliveryMailbox {
		t.Fatalf("expected queued mailbox result, got %+v", res)
	}

	// 3) A goes completely offline BEFORE B comes back online (zero online overlap!).
	fmA1.Close()
	rmA1.Close()
	waitOfflineOnHub(t, hub, 0)

	// 4) B reconnects while A is offline -> automatically pulls encrypted request from relay mailbox.
	rmB2, fmB2 := startPersistentFriendHost(t, dirB, hubSrv.URL, "泽丰")
	waitConnected(t, rmB2)
	waitCondition(t, 5*time.Second, "B receives queued incoming request from mailbox", func() bool {
		snap := fmB2.Snapshot(ctx)
		return len(snap.IncomingRequests) == 1 && snap.IncomingRequests[0].DeviceID == devA && snap.IncomingRequests[0].Note == "离线加个好友"
	})

	// 5) B accepts while A is still offline -> synced=false locally, accept packet deposited in A's mailbox.
	fvB, synced, err := fmB2.AcceptRequest(ctx, devA, "老刘")
	if err != nil || synced || fvB.Name != "老刘" {
		t.Fatalf("expected offline accept synced=false: fv=%+v synced=%v err=%v", fvB, synced, err)
	}

	// 6) B goes completely offline again BEFORE A wakes up.
	fmB2.Close()
	rmB2.Close()
	waitOfflineOnHub(t, hub, 0)

	// 7) A reconnects while B is offline -> pulls encrypted accept from relay mailbox and becomes friends!
	rmA2, fmA2 := startPersistentFriendHost(t, dirA, hubSrv.URL, "政东")
	defer fmA2.Close()
	defer rmA2.Close()
	waitConnected(t, rmA2)

	waitCondition(t, 5*time.Second, "A auto-promotes B from relay mailbox accept", func() bool {
		snap := fmA2.Snapshot(ctx)
		return len(snap.Friends) == 1 && snap.Friends[0].DeviceID == devB && snap.Friends[0].Name == "小泽备注" && len(snap.OutgoingRequests) == 0
	})
}

func TestOfflineCancelAndOfflineRejectViaRelayMailbox(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hub := relay.NewHub("", nil, "test-1.0")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	dirA := t.TempDir()
	dirB := t.TempDir()

	// Seed B's public key on the relay, then take B offline.
	rmB1, fmB1 := startPersistentFriendHost(t, dirB, hubSrv.URL, "泽丰")
	waitConnected(t, rmB1)
	cardB, err := fmB1.GetCard(ctx)
	if err != nil {
		t.Fatal(err)
	}
	devB := rmB1.Identity().DeviceID()
	fmB1.Close()
	rmB1.Close()
	waitOfflineOnHub(t, hub, 0)

	// 1) A sends offline request to B, then cancels BEFORE B comes online.
	rmA1, fmA1 := startPersistentFriendHost(t, dirA, hubSrv.URL, "政东")
	waitConnected(t, rmA1)
	devA := rmA1.Identity().DeviceID()

	if res, err := fmA1.AddByInput(ctx, cardB.FriendID, "", "马上撤回"); err != nil || res.Status != "queued" {
		t.Fatalf("A offline add B: res=%+v err=%v", res, err)
	}
	if _, err := fmA1.CancelRequest(ctx, devB); err != nil {
		t.Fatalf("A offline cancel B: %v", err)
	}
	// Give async cancel goroutine a moment to enqueue into mailbox before shutting down A.
	waitCondition(t, 3*time.Second, "cancel enqueued to mailbox", func() bool {
		return len(fmA1.Snapshot(ctx).OutgoingRequests) == 0
	})
	time.Sleep(150 * time.Millisecond)
	fmA1.Close()
	rmA1.Close()
	waitOfflineOnHub(t, hub, 0)

	// B comes online: unconsumed friend_request was superseded by friend_cancel, so B sees 0 incoming requests.
	rmB2, fmB2 := startPersistentFriendHost(t, dirB, hubSrv.URL, "泽丰")
	waitConnected(t, rmB2)
	time.Sleep(250 * time.Millisecond)
	if in := fmB2.Snapshot(ctx).IncomingRequests; len(in) != 0 {
		t.Fatalf("expected 0 incoming requests on B after offline cancel, got %+v", in)
	}
	fmB2.Close()
	rmB2.Close()
	waitOfflineOnHub(t, hub, 0)

	// 2) Offline reject: A sends offline request, A goes offline, B comes online and rejects, B goes offline,
	// A comes online -> A's outgoing request is cleared automatically.
	rmA2, fmA2 := startPersistentFriendHost(t, dirA, hubSrv.URL, "政东")
	waitConnected(t, rmA2)
	if res, err := fmA2.AddByInput(ctx, cardB.FriendID, "", "请拒绝我"); err != nil || res.Status != "queued" {
		t.Fatalf("A second offline add B: res=%+v err=%v", res, err)
	}
	fmA2.Close()
	rmA2.Close()
	waitOfflineOnHub(t, hub, 0)

	rmB3, fmB3 := startPersistentFriendHost(t, dirB, hubSrv.URL, "泽丰")
	waitConnected(t, rmB3)
	waitCondition(t, 5*time.Second, "B receives second offline request", func() bool {
		return len(fmB3.Snapshot(ctx).IncomingRequests) == 1
	})
	if _, err := fmB3.RejectRequest(ctx, devA); err != nil {
		t.Fatalf("B offline reject A: %v", err)
	}
	time.Sleep(150 * time.Millisecond)
	fmB3.Close()
	rmB3.Close()
	waitOfflineOnHub(t, hub, 0)

	rmA3, fmA3 := startPersistentFriendHost(t, dirA, hubSrv.URL, "政东")
	defer fmA3.Close()
	defer rmA3.Close()
	waitConnected(t, rmA3)
	waitCondition(t, 5*time.Second, "A clears outgoing request after offline reject", func() bool {
		return len(fmA3.Snapshot(ctx).OutgoingRequests) == 0 && len(fmA3.Snapshot(ctx).Friends) == 0
	})
}

func TestLocalQueueFallbackForNeverSeenPeerAutoFlushesOnFirstOnline(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hub := relay.NewHub("", nil, "test-1.0")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	// Create B's identity on disk WITHOUT connecting B to the relay yet.
	dirB := t.TempDir()
	rmBInit, err := relay.NewManager(filepath.Join(dirB, "relay.json"), http.NotFoundHandler(), "test-1.0")
	if err != nil {
		t.Fatal(err)
	}
	friendIDB := FormatFriendID(rmBInit.Identity().DeviceID())
	devB := rmBInit.Identity().DeviceID()
	rmBInit.Close()

	// A adds never-seen B by Friend ID -> falls back to local queue (no error!).
	rmA, fmA := startPersistentFriendHost(t, t.TempDir(), hubSrv.URL, "政东")
	defer fmA.Close()
	defer rmA.Close()
	waitConnected(t, rmA)
	devA := rmA.Identity().DeviceID()

	res, err := fmA.AddByInput(ctx, friendIDB, "新朋友", "等你首次上线")
	if err != nil {
		t.Fatalf("expected local queue fallback instead of error, got err=%v", err)
	}
	if res.Status != "queued" || res.Via != ViaOffline || res.Request == nil || res.Request.Delivery != RequestDeliveryLocal {
		t.Fatalf("expected local queued result, got %+v", res)
	}

	// B comes online for the very first time -> A receives peer_status(online) and auto-flushes!
	rmB, fmB := startPersistentFriendHost(t, dirB, hubSrv.URL, "新人小陈")
	defer fmB.Close()
	defer rmB.Close()
	waitConnected(t, rmB)

	waitCondition(t, 5*time.Second, "B receives auto-flushed request on first online", func() bool {
		snap := fmB.Snapshot(ctx)
		return len(snap.IncomingRequests) == 1 && snap.IncomingRequests[0].DeviceID == devA && snap.IncomingRequests[0].Note == "等你首次上线"
	})
	waitCondition(t, 5*time.Second, "A updates outgoing delivery from local to delivered", func() bool {
		snap := fmA.Snapshot(ctx)
		return len(snap.OutgoingRequests) == 1 && snap.OutgoingRequests[0].DeviceID == devB && snap.OutgoingRequests[0].Delivery == RequestDeliveryDelivered
	})
}

func TestMailboxRejectsForgedAcceptExpiredPacketAndDisabledRequests(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hub := relay.NewHub("", nil, "test-1.0")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	dirTarget := t.TempDir()
	rmTarget1, fmTarget1 := startPersistentFriendHost(t, dirTarget, hubSrv.URL, "受保护主机")
	waitConnected(t, rmTarget1)
	acceptOff := false
	if _, err := fmTarget1.UpdateProfile(ctx, nil, nil, nil, &acceptOff, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	targetID := rmTarget1.Identity().DeviceID()
	targetPub := rmTarget1.Identity().PublicBytes()
	fmTarget1.Close()
	rmTarget1.Close()
	waitOfflineOnHub(t, hub, 0)

	// Stranger deposits both a forged friend_accept and a friend_request into target's mailbox.
	rmStranger, fmStranger := startPersistentFriendHost(t, t.TempDir(), hubSrv.URL, "陌生人")
	defer fmStranger.Close()
	defer rmStranger.Close()
	waitConnected(t, rmStranger)

	forgedAcceptBody, _ := json.Marshal(friendAcceptPayload{ReqID: "fa_forged", Name: "冒牌好友"})
	forgedAcceptPkt, err := SealPacket(rmStranger.Identity(), targetID, targetPub, KindFriendAccept, forgedAcceptBody)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rmStranger.EnqueuePeerMailbox(ctx, targetID, KindFriendAccept, json.RawMessage(forgedAcceptPkt)); err != nil {
		t.Fatalf("enqueue forged accept: %v", err)
	}

	reqBody, _ := json.Marshal(friendRequestPayload{ReqID: "fr_disabled", Name: "陌生人", Note: "关开关测试"})
	reqPkt, err := SealPacket(rmStranger.Identity(), targetID, targetPub, KindFriendRequest, reqBody)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rmStranger.EnqueuePeerMailbox(ctx, targetID, KindFriendRequest, json.RawMessage(reqPkt)); err != nil {
		t.Fatalf("enqueue request while disabled: %v", err)
	}

	// Target comes back online (with relay active, e.g. remote access enabled): both packets must be
	// rejected AND ACKed out of the mailbox (no poison loop).
	rmTarget2, fmTarget2 := startPersistentFriendHost(t, dirTarget, hubSrv.URL, "受保护主机")
	defer fmTarget2.Close()
	defer rmTarget2.Close()
	rmTarget2.SetDemandPeerRelay(true)
	waitConnected(t, rmTarget2)

	waitCondition(t, 5*time.Second, "poison/disabled mailbox items drained and ACKed", func() bool {
		items, err := rmTarget2.FetchPeerMailbox(ctx)
		return err == nil && len(items) == 0
	})
	snap := fmTarget2.Snapshot(ctx)
	if len(snap.Friends) != 0 || len(snap.IncomingRequests) != 0 {
		t.Fatalf("expected 0 friends and 0 incoming requests, got friends=%+v in=%+v", snap.Friends, snap.IncomingRequests)
	}

	// Verify OpenMailboxPacket rejects packets older than the 7-day mailbox window.
	var wire WirePacket
	if err := json.Unmarshal(reqPkt, &wire); err != nil {
		t.Fatal(err)
	}
	wire.Timestamp = time.Now().Add(-(relay.DefaultPeerMailboxTTL + time.Hour)).Unix()
	sig, err := rmStranger.Identity().Sign(buildPacketTranscript(wire))
	if err != nil {
		t.Fatal(err)
	}
	wire.Sig = relay.B64U(sig)
	expiredRaw, _ := json.Marshal(wire)
	if _, err := OpenMailboxPacket(rmTarget2.Identity(), expiredRaw, nil); !errors.Is(err, ErrPacketExpired) {
		t.Fatalf("expected ErrPacketExpired for >7d mailbox packet, got %v", err)
	}
}

func TestOfflineMutualAddAutoPromotesBothPeers(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hub := relay.NewHub("", nil, "test-1.0")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	dirA := t.TempDir()
	dirB := t.TempDir()

	// Seed both A and B public keys on the relay, then take both offline.
	rmA0, fmA0 := startPersistentFriendHost(t, dirA, hubSrv.URL, "政东")
	rmB0, fmB0 := startPersistentFriendHost(t, dirB, hubSrv.URL, "泽丰")
	waitConnected(t, rmA0)
	waitConnected(t, rmB0)
	cardA, _ := fmA0.GetCard(ctx)
	cardB, _ := fmB0.GetCard(ctx)
	devA := rmA0.Identity().DeviceID()
	devB := rmB0.Identity().DeviceID()
	fmA0.Close()
	rmA0.Close()
	fmB0.Close()
	rmB0.Close()
	waitOfflineOnHub(t, hub, 0)

	// 1) A comes online alone and queues a request to offline B, then goes offline.
	rmA1, fmA1 := startPersistentFriendHost(t, dirA, hubSrv.URL, "政东")
	waitConnected(t, rmA1)
	if res, err := fmA1.AddByInput(ctx, cardB.FriendID, "小泽", "互加A"); err != nil || res.Status != "queued" {
		t.Fatalf("A offline add B: res=%+v err=%v", res, err)
	}
	fmA1.Close()
	rmA1.Close()
	waitOfflineOnHub(t, hub, 0)

	// 2) B comes online alone, pulls A's request, and proactively adds A by FriendID -> auto-accepts!
	rmB1, fmB1 := startPersistentFriendHost(t, dirB, hubSrv.URL, "泽丰")
	waitConnected(t, rmB1)
	waitCondition(t, 5*time.Second, "B receives A request from mailbox", func() bool {
		return len(fmB1.Snapshot(ctx).IncomingRequests) == 1
	})
	resB, err := fmB1.AddByInput(ctx, cardA.FriendID, "老刘", "互加B")
	if err != nil || resB.Status != "accepted" || resB.Friend == nil || resB.Friend.Name != "老刘" {
		t.Fatalf("expected B mutual add to auto-accept even while A is offline, got res=%+v err=%v", resB, err)
	}
	fmB1.Close()
	rmB1.Close()
	waitOfflineOnHub(t, hub, 0)

	// 3) A comes back online alone -> receives B's accept from mailbox and becomes friends automatically!
	rmA2, fmA2 := startPersistentFriendHost(t, dirA, hubSrv.URL, "政东")
	defer fmA2.Close()
	defer rmA2.Close()
	waitConnected(t, rmA2)
	waitCondition(t, 5*time.Second, "A auto-promotes after offline mutual add", func() bool {
		snap := fmA2.Snapshot(ctx)
		return len(snap.Friends) == 1 && snap.Friends[0].DeviceID == devB && snap.Friends[0].Name == "小泽" && len(snap.OutgoingRequests) == 0
	})
	_ = devA
}

func TestLANOnlyOfflineCardQueuesLocallyAndFlushesWhenPeerReturns(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	dirA := t.TempDir()
	dirB := t.TempDir()
	lanPolicy := relay.Policy{DisableRemoteDevices: true, DisablePublicRelay: true}

	newLANHost := func(dir, name string, lanPort int) (*relay.Manager, *Manager) {
		rm, err := relay.NewManager(filepath.Join(dir, "relay.json"), http.NotFoundHandler(), "lan-1.0")
		if err != nil {
			t.Fatal(err)
		}
		rm.SetPolicy(lanPolicy)
		fm, err := NewManager(filepath.Join(dir, "friends.json"), rm, nil)
		if err != nil {
			t.Fatal(err)
		}
		lanOn := true
		if _, err := fm.UpdateProfile(ctx, &name, nil, nil, nil, &lanOn, &lanPort, nil); err != nil {
			t.Fatal(err)
		}
		fm.Start()
		return rm, fm
	}

	// Start B on an ephemeral LAN port, export its offline card with loopback addr, then stop B.
	rmB1, fmB1 := newLANHost(dirB, "内网B", 0)
	portB := fmB1.Snapshot(ctx).EffectivePort
	if portB <= 0 {
		t.Fatalf("expected valid LAN port for B")
	}
	extraB := []string{"127.0.0.1:" + strconv.Itoa(portB)}
	if _, err := fmB1.UpdateProfile(ctx, nil, nil, nil, nil, nil, nil, &extraB); err != nil {
		t.Fatal(err)
	}
	cardB, err := fmB1.GetCard(ctx)
	if err != nil || cardB.Mode != "card" {
		t.Fatalf("expected LAN offline card, got card=%+v err=%v", cardB, err)
	}
	devB := rmB1.Identity().DeviceID()
	fmB1.Close()
	rmB1.Close()

	// A adds B's offline card while B is down -> queued locally without error.
	rmA, fmA := newLANHost(dirA, "内网A", 0)
	defer fmA.Close()
	defer rmA.Close()
	devA := rmA.Identity().DeviceID()

	res, err := fmA.AddByInput(ctx, cardB.CardCode, "同网伙伴", "内网离线排队")
	if err != nil {
		t.Fatalf("LAN offline card AddByInput failed: %v", err)
	}
	if res.Status != "queued" || res.Via != ViaOffline || res.Request == nil || res.Request.Delivery != RequestDeliveryLocal {
		t.Fatalf("expected local queued result for offline LAN card, got %+v", res)
	}

	// Bring B back up on the same LAN port, then flush A's local queue -> B receives request over LAN.
	rmB2, fmB2 := newLANHost(dirB, "内网B", portB)
	defer fmB2.Close()
	defer rmB2.Close()

	fmA.flushLocalOutgoingRequests(ctx)

	waitCondition(t, 4*time.Second, "B receives LAN flushed request", func() bool {
		snap := fmB2.Snapshot(ctx)
		return len(snap.IncomingRequests) == 1 && snap.IncomingRequests[0].DeviceID == devA && snap.IncomingRequests[0].Note == "内网离线排队"
	})
	waitCondition(t, 4*time.Second, "A marks LAN outgoing request delivered", func() bool {
		snap := fmA.Snapshot(ctx)
		return len(snap.OutgoingRequests) == 1 && snap.OutgoingRequests[0].DeviceID == devB && snap.OutgoingRequests[0].Delivery == RequestDeliveryDelivered
	})
}

func TestRelayDisconnectedDoesNotMasqueradeAsFriendOffline(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	// Closed local port guarantees the configured relay is unreachable so local daemon stays disconnected.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	deadRelayURL := "http://" + ln.Addr().String()
	_ = ln.Close()

	rmA, fmA := startPersistentFriendHost(t, t.TempDir(), deadRelayURL, "Alice")
	fmA.relayConnectWait = 80 * time.Millisecond
	defer fmA.Close()
	defer rmA.Close()

	peerKey, err := relay.GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}
	peerID := peerKey.DeviceID()
	cardCode, err := EncodePermanentCard(CardPayload{
		DeviceID: peerID,
		SignPub:  relay.B64U(peerKey.PublicBytes()),
		Name:     "Bob",
		RelayURL: deadRelayURL,
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1) Adding by Friend ID while local relay is disconnected must fail with ErrRelayDisconnected,
	//    never silently queue locally as "peer offline".
	if res, err := fmA.AddByInput(ctx, FormatFriendID(peerID), "Bob", "hi"); !errors.Is(err, relay.ErrRelayDisconnected) || errors.Is(err, ErrFriendOffline) {
		t.Fatalf("AddByInput(FriendID) while relay disconnected: res=%+v err=%v", res, err)
	} else if !strings.Contains(err.Error(), "本机尚未连接中继服务器") {
		t.Fatalf("expected clear local relay disconnected message, got %q", err.Error())
	}

	// 2) Adding by offline card while relay is configured but disconnected must also report local relay error.
	if res, err := fmA.AddByInput(ctx, cardCode, "", "hi"); !errors.Is(err, relay.ErrRelayDisconnected) || errors.Is(err, ErrFriendOffline) {
		t.Fatalf("AddByInput(Card) while relay disconnected: res=%+v err=%v", res, err)
	}
	if got := len(fmA.Snapshot(ctx).OutgoingRequests); got != 0 {
		t.Fatalf("expected no false local queued outgoing request when local relay is disconnected, got %d", got)
	}

	// 3) Sending a message to an existing friend when LAN is absent and local relay is disconnected
	//    must report local relay disconnection instead of blaming the friend as offline.
	if err := fmA.store.upsertFriend(Friend{
		DeviceID: peerID,
		SignPub:  relay.B64U(peerKey.PublicBytes()),
		Name:     "Bob",
		RelayURL: deadRelayURL,
		AddedAt:  time.Now().UTC().Format(time.RFC3339),
	}); err != nil {
		t.Fatal(err)
	}
	if res, err := fmA.SendMessage(ctx, SendRequest{FriendDeviceID: peerID, Text: "ping"}); !errors.Is(err, relay.ErrRelayDisconnected) || errors.Is(err, ErrFriendOffline) || res.Offline {
		t.Fatalf("SendMessage while relay disconnected: res=%+v err=%v", res, err)
	}
}
