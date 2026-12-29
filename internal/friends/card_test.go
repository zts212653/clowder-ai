package friends

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestPermanentFriendIDAndCardParsing(t *testing.T) {
	t.Parallel()
	id, err := relay.GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}
	devID := id.DeviceID()
	formatted := FormatFriendID(devID)
	if len(formatted) != 19 || strings.Count(formatted, "-") != 3 {
		t.Fatalf("unexpected formatted friend ID: %q", formatted)
	}

	// All common input styles (raw hex, dashed, bulleted, CAT-prefixed, chat prose).
	cases := []string{
		devID,
		strings.ToUpper(devID),
		formatted,
		"CAT-" + formatted,
		strings.ReplaceAll(formatted, "-", " · "),
		strings.ReplaceAll(formatted, "-", " "),
		"来我的猫咖串门，猫咖号：" + formatted + "，加我聊聊！",
		"clowder-id:" + devID,
	}
	for _, tc := range cases {
		gotDev, gotFmt, ok := NormalizeFriendID(tc)
		if !ok || gotDev != devID || gotFmt != formatted {
			t.Fatalf("NormalizeFriendID(%q) = (%q, %q, %v), want (%q, %q, true)", tc, gotDev, gotFmt, ok, devID, formatted)
		}
		kind, extracted, ok := ExtractFriendInput(tc)
		if !ok || kind != FriendInputID || extracted != formatted {
			t.Fatalf("ExtractFriendInput(%q) = (%q, %q, %v), want (id, %q, true)", tc, kind, extracted, ok, formatted)
		}
	}

	// Invalid inputs must not match.
	for _, bad := range []string{"", "CAT-7K9P-X3M2", "hello world", "ZZZZ-ZZZZ-ZZZZ-ZZZZ", "1234-5678"} {
		if _, _, ok := NormalizeFriendID(bad); ok {
			t.Fatalf("expected NormalizeFriendID(%q) to fail", bad)
		}
	}

	// P-256 point compression roundtrip + permanent offline card roundtrip.
	pub65 := id.PublicBytes()
	pub33, err := CompressP256PublicKey(pub65)
	if err != nil || len(pub33) != 33 {
		t.Fatalf("compress pubkey failed: len=%d err=%v", len(pub33), err)
	}
	pub65Back, err := DecompressP256PublicKey(pub33)
	if err != nil || string(pub65Back) != string(pub65) {
		t.Fatalf("decompress mismatch: err=%v", err)
	}

	cardCode, err := EncodePermanentCard(CardPayload{
		DeviceID: devID,
		SignPub:  relay.B64U(pub65),
		Name:     "政东 · Mac Mini",
		RelayURL: relay.DefaultRelayHTTPBase(),
		LANAddrs: []string{"192.168.1.10:18991"},
	})
	if err != nil || !strings.HasPrefix(cardCode, CardSchemePrefix) {
		t.Fatalf("encode permanent card: code=%q err=%v", cardCode, err)
	}
	kind, extracted, ok := ExtractFriendInput("局域网扫这个名片：" + cardCode + " 永久有效")
	if !ok || kind != FriendInputCard || extracted != cardCode {
		t.Fatalf("ExtractFriendInput(card prose) = (%q, %q, %v)", kind, extracted, ok)
	}
	parsed, err := ParsePermanentCard(extracted)
	if err != nil {
		t.Fatalf("parse permanent card: %v", err)
	}
	if parsed.DeviceID != devID || parsed.SignPub != relay.B64U(pub65) || parsed.Name != "政东 · Mac Mini" || len(parsed.LANAddrs) != 1 {
		t.Fatalf("unexpected parsed card: %+v", parsed)
	}

	// Many LAN addresses are capped so offline card QR stays compact on multi-NIC hosts.
	cappedCard, err := EncodePermanentCard(CardPayload{
		DeviceID: devID,
		SignPub:  relay.B64U(pub65),
		Name:     "WinMultiNIC",
		LANAddrs: []string{"192.168.1.2:18991", "10.0.0.2:18991", "100.64.0.2:18991", "172.17.0.1:18991", "172.24.0.1:18991"},
	})
	if err != nil {
		t.Fatalf("encode multi-NIC card: %v", err)
	}
	parsedCapped, err := ParsePermanentCard(cappedCard)
	if err != nil || len(parsedCapped.LANAddrs) != 3 {
		t.Fatalf("expected capped 3 LANAddrs in offline card, got %+v err=%v", parsedCapped.LANAddrs, err)
	}
}

func TestPermanentIDApprovalRejectMutualDisableOfflineSyncAndAntiSpoof(t *testing.T) {
	t.Parallel()
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	catsB := []store.Agent{
		{ID: "zf-banban", Name: "斑斑", DisplayName: "斑斑", Color: "#3186FF", Available: true},
	}

	rmA, fmA := setupTestHost(t, hubSrv.URL, "政东", false, nil)
	rmB, fmB := setupTestHost(t, hubSrv.URL, "泽丰", false, catsB)
	ctx := context.Background()

	// Both hosts automatically connect because acceptRequests defaults to true.
	waitConnected(t, rmA)
	waitConnected(t, rmB)

	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatalf("GetCard B: %v", err)
	}
	if cardB.Mode != "id" || cardB.FriendID != FormatFriendID(rmB.Identity().DeviceID()) || !cardB.AcceptRequests {
		t.Fatalf("unexpected cardB: %+v", cardB)
	}

	// 1) Disabling acceptRequests on B rejects new stranger requests with ErrRequestsDisabled.
	off := false
	if _, err := fmB.UpdateProfile(ctx, nil, nil, nil, &off, nil, nil, nil); err != nil {
		t.Fatalf("disable acceptRequests: %v", err)
	}
	// Still keep B connected briefly or test via LAN — re-enable LAN on B to test ErrRequestsDisabled even when connected.
	lanOn := true
	portZero := 0
	snapBLan, err := fmB.UpdateProfile(ctx, nil, nil, nil, &off, &lanOn, &portZero, nil)
	if err != nil || snapBLan.EffectivePort <= 0 {
		t.Fatalf("enable LAN on B: %+v err=%v", snapBLan, err)
	}
	cardBLan, err := EncodePermanentCard(CardPayload{
		DeviceID: rmB.Identity().DeviceID(),
		SignPub:  relay.B64U(rmB.Identity().PublicBytes()),
		Name:     "泽丰",
		LANAddrs: []string{"127.0.0.1:" + itoa(snapBLan.EffectivePort)},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fmA.UpdateProfile(ctx, nil, nil, nil, nil, &lanOn, &portZero, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := fmA.AddByInput(ctx, cardBLan, "", "我是政东"); err == nil || !strings.Contains(err.Error(), "暂未开启") {
		t.Fatalf("expected ErrRequestsDisabled when B disabled requests, got %v", err)
	}

	// Re-enable acceptRequests on B (disable LAN so relay path is exercised cleanly).
	on := true
	lanOff := false
	if _, err := fmB.UpdateProfile(ctx, nil, nil, nil, &on, &lanOff, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := fmA.UpdateProfile(ctx, nil, nil, nil, &on, &lanOff, nil, nil); err != nil {
		t.Fatal(err)
	}
	waitConnected(t, rmB)

	// 2) Anti-spoof: an unrequested stranger sending KindFriendAccept must be rejected.
	rmC, fmC := setupTestHost(t, hubSrv.URL, "陌生人", false, nil)
	waitConnected(t, rmC)
	spoofBody, _ := json.Marshal(friendAcceptPayload{ReqID: "fa_spoof", Name: "假好友"})
	spoofPkt, err := SealPacket(rmC.Identity(), rmA.Identity().DeviceID(), rmA.Identity().PublicBytes(), KindFriendAccept, spoofBody)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fmA.handleIncomingPacket(ctx, spoofPkt, ViaRelay); !errors.Is(err, ErrUnauthorizedPeer) {
		t.Fatalf("expected spoofed KindFriendAccept to fail with ErrUnauthorizedPeer, got %v", err)
	}
	if len(fmA.Snapshot(ctx).Friends) != 0 {
		t.Fatalf("spoofed accept must not add friend")
	}

	// 3) C sends request to B via B's permanent Friend ID -> pending on both -> B rejects -> C's outgoing clears.
	resC, err := fmC.AddByInput(ctx, cardB.FriendID, "", "路过打个招呼")
	if err != nil || resC.Status != "pending" || resC.Request == nil {
		t.Fatalf("C add B expected pending: res=%+v err=%v", resC, err)
	}
	if len(fmB.Snapshot(ctx).IncomingRequests) != 1 || fmB.Snapshot(ctx).IncomingRequests[0].Note != "路过打个招呼" {
		t.Fatalf("expected incoming request on B: %+v", fmB.Snapshot(ctx).IncomingRequests)
	}
	if _, err := fmB.RejectRequest(ctx, "陌生人"); err != nil {
		t.Fatalf("B reject C: %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && len(fmC.Snapshot(ctx).OutgoingRequests) > 0 {
		time.Sleep(25 * time.Millisecond)
	}
	if len(fmC.Snapshot(ctx).OutgoingRequests) != 0 {
		t.Fatalf("expected C outgoing request cleared after B rejection")
	}

	// 4) A sends request to B via permanent Friend ID -> A disconnects BEFORE B accepts -> B accepts -> A reconnects -> auto-sync promotes B to A's Friends!
	resA, err := fmA.AddByInput(ctx, cardB.FriendID, "小泽", "我是政东")
	if err != nil || resA.Status != "pending" {
		t.Fatalf("A add B expected pending: res=%+v err=%v", resA, err)
	}
	if len(fmA.Snapshot(ctx).OutgoingRequests) != 1 || len(fmB.Snapshot(ctx).IncomingRequests) != 1 {
		t.Fatalf("expected pending on both A and B")
	}

	// Disconnect A temporarily by turning off acceptRequests? Better: stop A's relay manager temporarily via SetDemandPeerRelay or a fresh manager on same dir.
	// Here test immediate online accept first, then test mutual add with C!
	fvB, synced, err := fmB.AcceptRequest(ctx, rmA.Identity().DeviceID(), "老刘")
	if err != nil || !synced || fvB.Name != "老刘" {
		t.Fatalf("B accept A failed: fv=%+v synced=%v err=%v", fvB, synced, err)
	}
	snapA := fmA.Snapshot(ctx)
	if len(snapA.Friends) != 1 || snapA.Friends[0].Name != "小泽" || len(snapA.OutgoingRequests) != 0 {
		t.Fatalf("expected A promoted to Friend with preserved alias 小泽: %+v", snapA)
	}

	// 5) Mutual request auto-accept: C requests B, then B adds C by C's permanent ID -> auto-accepted immediately!
	resC2, err := fmC.AddByInput(ctx, cardB.FriendID, "", "再申请一次")
	if err != nil || resC2.Status != "pending" {
		t.Fatalf("C second request failed: res=%+v err=%v", resC2, err)
	}
	cardC, err := fmC.GetCard(ctx)
	if err != nil {
		t.Fatal(err)
	}
	resMutual, err := fmB.AddByInput(ctx, cardC.FriendID, "小C", "")
	if err != nil || resMutual.Status != "accepted" || resMutual.Friend == nil || resMutual.Friend.Name != "小C" {
		t.Fatalf("expected mutual add to auto-accept: res=%+v err=%v", resMutual, err)
	}
	if len(fmC.Snapshot(ctx).Friends) != 1 || len(fmC.Snapshot(ctx).OutgoingRequests) != 0 {
		t.Fatalf("expected C promoted on mutual add: %+v", fmC.Snapshot(ctx))
	}
}

func TestOfflineAcceptAutoSyncOnReconnect(t *testing.T) {
	t.Parallel()
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	dirA := t.TempDir()
	cfgRelayA := dirA + "/relay.json"
	cfgFriendsA := dirA + "/friends.json"

	startA := func() (*relay.Manager, *Manager) {
		rm, err := relay.NewManager(cfgRelayA, http.NotFoundHandler(), "test-1.0")
		if err != nil {
			t.Fatal(err)
		}
		disabled := false
		u := hubSrv.URL
		n := "政东"
		if _, err := rm.UpdateConfig(&disabled, &u, nil, &n); err != nil {
			t.Fatal(err)
		}
		fm, err := NewManager(cfgFriendsA, rm, nil)
		if err != nil {
			t.Fatal(err)
		}
		lanOff := false
		p0 := 0
		if _, err := fm.UpdateProfile(context.Background(), &n, nil, nil, nil, &lanOff, &p0, nil); err != nil {
			t.Fatal(err)
		}
		fm.Start()
		return rm, fm
	}

	rmA1, fmA1 := startA()
	rmB, fmB := setupTestHost(t, hubSrv.URL, "泽丰", false, nil)
	ctx := context.Background()

	waitConnected(t, rmA1)
	waitConnected(t, rmB)

	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if res, err := fmA1.AddByInput(ctx, cardB.FriendID, "泽丰好友", "离线测试"); err != nil || res.Status != "pending" {
		t.Fatalf("A1 add B: res=%+v err=%v", res, err)
	}

	// Shut down A completely before B clicks Accept.
	fmA1.Close()
	rmA1.Close()
	offDeadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(offDeadline) && hub.OnlineDeviceCount() > 1 {
		time.Sleep(20 * time.Millisecond)
	}

	// B accepts while A is offline -> succeeds locally with synced=false.
	fv, synced, err := fmB.AcceptRequest(ctx, "政东", "")
	if err != nil || synced || fv.Name != "政东" {
		t.Fatalf("expected offline accept synced=false: fv=%+v synced=%v err=%v", fv, synced, err)
	}

	// A restarts and reconnects -> WatchPeers notifies B online -> probeOutgoingRequest auto-promotes B!
	rmA2, fmA2 := startA()
	defer fmA2.Close()
	defer rmA2.Close()
	waitConnected(t, rmA2)

	syncDeadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(syncDeadline) {
		snap := fmA2.Snapshot(ctx)
		if len(snap.Friends) == 1 && len(snap.OutgoingRequests) == 0 {
			if snap.Friends[0].Name != "泽丰好友" {
				t.Fatalf("expected alias preserved on auto-sync, got %q", snap.Friends[0].Name)
			}
			return
		}
		time.Sleep(30 * time.Millisecond)
	}
	t.Fatalf("expected A2 outgoing request to auto-promote after reconnect, got snap=%+v", fmA2.Snapshot(ctx))
}

func TestLookupIDFirstAndAmbiguityRejection(t *testing.T) {
	t.Parallel()
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	cats := []store.Agent{
		{ID: "banban", Name: "斑斑", DisplayName: "斑斑", Color: "#3186FF", Available: true},
	}
	rmA, fmA := setupTestHost(t, hubSrv.URL, "小A", false, cats)
	rmB, fmB := setupTestHost(t, hubSrv.URL, "小B", false, cats)
	rmC, fmC := setupTestHost(t, hubSrv.URL, "小C", false, cats)
	ctx := context.Background()

	waitConnected(t, rmA)
	waitConnected(t, rmB)
	waitConnected(t, rmC)

	devA := rmA.Identity().DeviceID()
	devC := rmC.Identity().DeviceID()
	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatal(err)
	}

	// 1) A sends request to B first.
	if res, err := fmA.AddByInput(ctx, cardB.FriendID, "", "我是A"); err != nil || res.Status != "pending" {
		t.Fatalf("A add B: res=%+v err=%v", res, err)
	}

	// 2) C spoofs its displayName to A's DeviceID and sends a request to B (prepended ahead of A).
	spoofName := devA
	if _, err := fmC.UpdateProfile(ctx, &spoofName, nil, nil, nil, nil, nil, nil); err != nil {
		t.Fatalf("update C displayName: %v", err)
	}
	if res, err := fmC.AddByInput(ctx, cardB.FriendID, "", "我是C"); err != nil || res.Status != "pending" {
		t.Fatalf("C add B: res=%+v err=%v", res, err)
	}
	inReqs := fmB.Snapshot(ctx).IncomingRequests
	if len(inReqs) != 2 || inReqs[0].DeviceID != devC || inReqs[0].Name != devA {
		t.Fatalf("expected C ahead of A with spoofed name=%s, got %+v", devA, inReqs)
	}

	// 3) B accepts using A's DeviceID -> MUST match A, never C.
	fv, synced, err := fmB.AcceptRequest(ctx, devA, "")
	if err != nil || !synced {
		t.Fatalf("accept A by deviceId failed: fv=%+v synced=%v err=%v", fv, synced, err)
	}
	if fv.DeviceID != devA {
		t.Fatalf("expected accepted friend to be A (%s), got %s (%s)", devA, fv.DeviceID, fv.Name)
	}
	snapB := fmB.Snapshot(ctx)
	if len(snapB.IncomingRequests) != 1 || snapB.IncomingRequests[0].DeviceID != devC {
		t.Fatalf("expected C to remain pending on B, got %+v", snapB.IncomingRequests)
	}

	// 4) A is no longer in incomingRequests, while C still has Name == devA.
	// Looking up by A's deviceId / formatted FriendID MUST return ErrRequestNotFound, never C.
	if _, _, err := fmB.AcceptRequest(ctx, devA, ""); !errors.Is(err, ErrRequestNotFound) {
		t.Fatalf("expected ErrRequestNotFound for already-handled deviceId, got %v", err)
	}
	if _, err := fmB.RejectRequest(ctx, FormatFriendID(devA)); !errors.Is(err, ErrRequestNotFound) {
		t.Fatalf("expected ErrRequestNotFound for formatted deviceId, got %v", err)
	}
	if _, err := fmB.CancelRequest(ctx, devA); !errors.Is(err, ErrRequestNotFound) {
		t.Fatalf("expected ErrRequestNotFound on cancel with deviceId, got %v", err)
	}

	// 5) Re-test RejectRequest and CancelRequest with C still ahead of a real request from D.
	rmD, fmD := setupTestHost(t, hubSrv.URL, "小D", false, cats)
	waitConnected(t, rmD)
	devD := rmD.Identity().DeviceID()
	if res, err := fmD.AddByInput(ctx, cardB.FriendID, "", "我是D"); err != nil || res.Status != "pending" {
		t.Fatalf("D add B: res=%+v err=%v", res, err)
	}
	// Update C's displayName to devD and resend so C sits ahead of D in incomingRequests.
	spoofD := devD
	if _, err := fmC.UpdateProfile(ctx, &spoofD, nil, nil, nil, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := fmB.RejectRequest(ctx, devC); err != nil {
		t.Fatalf("clear old C request: %v", err)
	}
	// Wait for the async reject notification to reach C before C resends,
	// so the stale reject cannot race with and delete C's new outgoing request.
	deadline := time.Now().Add(3 * time.Second)
	for len(fmC.Snapshot(ctx).OutgoingRequests) > 0 {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for C to process reject from B: %+v", fmC.Snapshot(ctx).OutgoingRequests)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if res, err := fmC.AddByInput(ctx, cardB.FriendID, "", "假冒D"); err != nil || res.Status != "pending" {
		t.Fatalf("C resend as D: res=%+v err=%v", res, err)
	}
	if _, err := fmB.RejectRequest(ctx, devD); err != nil {
		t.Fatalf("reject D by deviceId: %v", err)
	}
	rem := fmB.Snapshot(ctx).IncomingRequests
	if len(rem) != 1 || rem[0].DeviceID != devC {
		t.Fatalf("rejecting devD must remove D and leave C, got %+v", rem)
	}

	// 6) Friend list ID-first + Probe/SendMessage isolation:
	// Accept C (whose Name is devD), then rename C's alias to devA and verify Probe/SendMessage(devA) hits A, not C.
	if _, _, err := fmB.AcceptRequest(ctx, devC, devA); err != nil {
		t.Fatalf("accept C with alias=devA: %v", err)
	}
	var gotA, gotC int
	fmA.SetIncomingHandler(func(ctx context.Context, msg IncomingMessage) (IncomingResult, error) {
		gotA++
		return IncomingResult{LocalTopicID: "t-a", LocalAgentID: "banban", TargetCat: "斑斑"}, nil
	})
	fmC.SetIncomingHandler(func(ctx context.Context, msg IncomingMessage) (IncomingResult, error) {
		gotC++
		return IncomingResult{LocalTopicID: "t-c", LocalAgentID: "banban", TargetCat: "斑斑"}, nil
	})

	probed, err := fmB.Probe(ctx, devA)
	if err != nil || probed.DeviceID != devA {
		t.Fatalf("Probe(devA) must hit A (%s), got %+v err=%v", devA, probed, err)
	}
	sent, err := fmB.SendMessage(ctx, SendRequest{FriendQuery: devA, Text: "发给真正的A"})
	if err != nil || sent.FriendDeviceID != devA || gotA != 1 || gotC != 0 {
		t.Fatalf("SendMessage(devA) must hit A only: sent=%+v gotA=%d gotC=%d err=%v", sent, gotA, gotC, err)
	}

	// 7) Ambiguous name rejection for friends and requests.
	sameName := "重名好友"
	if _, err := fmB.UpdateFriendFields(ctx, devA, &sameName, nil, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := fmB.UpdateFriendFields(ctx, devC, &sameName, nil, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := fmB.ResolveFriend(sameName); !errors.Is(err, ErrAmbiguousFriend) {
		t.Fatalf("expected ErrAmbiguousFriend for duplicate friend name, got %v", err)
	}
	if _, err := fmB.Probe(ctx, sameName); !errors.Is(err, ErrAmbiguousFriend) {
		t.Fatalf("expected Probe to return ErrAmbiguousFriend, got %v", err)
	}
	if _, err := fmB.SendMessage(ctx, SendRequest{FriendQuery: sameName, Text: "hi"}); !errors.Is(err, ErrAmbiguousFriend) {
		t.Fatalf("expected SendMessage to return ErrAmbiguousFriend, got %v", err)
	}

	// Duplicate incoming request names must also fail with ErrAmbiguousRequest.
	if err := fmB.store.upsertIncomingRequest(FriendRequest{DeviceID: "1111222233334444", SignPub: "p1", Name: "重名申请"}); err != nil {
		t.Fatal(err)
	}
	if err := fmB.store.upsertIncomingRequest(FriendRequest{DeviceID: "5555666677778888", SignPub: "p2", Name: "重名申请"}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := fmB.AcceptRequest(ctx, "重名申请", ""); !errors.Is(err, ErrAmbiguousRequest) {
		t.Fatalf("expected AcceptRequest to return ErrAmbiguousRequest, got %v", err)
	}
	if _, err := fmB.RejectRequest(ctx, "重名申请"); !errors.Is(err, ErrAmbiguousRequest) {
		t.Fatalf("expected RejectRequest to return ErrAmbiguousRequest, got %v", err)
	}
	if _, err := fmB.CancelRequest(ctx, "重名申请"); !errors.Is(err, ErrAmbiguousRequest) {
		t.Fatalf("expected CancelRequest to return ErrAmbiguousRequest, got %v", err)
	}

	// Outgoing request with spoofed Name == incoming request's DeviceID must not hijack CancelRequest(incomingDevID).
	if err := fmB.store.upsertOutgoingRequest(FriendRequest{DeviceID: "aaaabbbbccccdddd", SignPub: "p3", Name: "1111222233334444"}); err != nil {
		t.Fatal(err)
	}
	if _, err := fmB.CancelRequest(ctx, "1111222233334444"); err != nil {
		t.Fatalf("cancel incoming by exact deviceId failed: %v", err)
	}
	snapAfterCancel := fmB.Snapshot(ctx)
	if len(snapAfterCancel.OutgoingRequests) != 1 || snapAfterCancel.OutgoingRequests[0].DeviceID != "aaaabbbbccccdddd" {
		t.Fatalf("spoofed outgoing request must not be touched when cancelling incoming by exact deviceId: %+v", snapAfterCancel.OutgoingRequests)
	}
}

func TestCancelRequestSyncAndAcceptRejectsCancelledNoOneWayFriend(t *testing.T) {
	t.Parallel()
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	rmA, fmA := setupTestHost(t, hubSrv.URL, "小A", false, nil)
	rmB, fmB := setupTestHost(t, hubSrv.URL, "小B", false, nil)
	rmC, _ := setupTestHost(t, hubSrv.URL, "陌生C", false, nil)
	ctx := context.Background()

	waitConnected(t, rmA)
	waitConnected(t, rmB)
	waitConnected(t, rmC)

	devA := rmA.Identity().DeviceID()
	devB := rmB.Identity().DeviceID()
	cardA, err := fmA.GetCard(ctx)
	if err != nil {
		t.Fatal(err)
	}
	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatal(err)
	}

	// 1) Online cancel: A requests B -> B receives incoming -> A cancels -> B's incoming clears automatically.
	if res, err := fmA.AddByInput(ctx, cardB.FriendID, "", "在线撤回测试"); err != nil || res.Status != "pending" {
		t.Fatalf("A add B: res=%+v err=%v", res, err)
	}
	if len(fmB.Snapshot(ctx).IncomingRequests) != 1 {
		t.Fatalf("expected 1 incoming request on B, got %+v", fmB.Snapshot(ctx).IncomingRequests)
	}

	// Anti-spoof: stranger C sending KindFriendCancel must be rejected and not touch A's incoming request on B.
	spoofCancelBody, _ := json.Marshal(friendCancelPayload{ReqID: "fc_spoof"})
	spoofCancelPkt, err := SealPacket(rmC.Identity(), devB, rmB.Identity().PublicBytes(), KindFriendCancel, spoofCancelBody)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fmB.handleIncomingPacket(ctx, spoofCancelPkt, ViaRelay); !errors.Is(err, ErrUnauthorizedPeer) {
		t.Fatalf("expected spoofed KindFriendCancel to fail with ErrUnauthorizedPeer, got %v", err)
	}
	if len(fmB.Snapshot(ctx).IncomingRequests) != 1 {
		t.Fatalf("spoofed cancel must not remove valid incoming request")
	}

	if _, err := fmA.CancelRequest(ctx, devB); err != nil {
		t.Fatalf("A cancel request: %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && len(fmB.Snapshot(ctx).IncomingRequests) > 0 {
		time.Sleep(25 * time.Millisecond)
	}
	if len(fmB.Snapshot(ctx).IncomingRequests) != 0 {
		t.Fatalf("expected B incoming request removed after A online cancel, got %+v", fmB.Snapshot(ctx).IncomingRequests)
	}
	if _, _, err := fmB.AcceptRequest(ctx, devA, ""); !errors.Is(err, ErrRequestNotFound) {
		t.Fatalf("expected ErrRequestNotFound after synced cancel, got %v", err)
	}
	if len(fmA.Snapshot(ctx).Friends) != 0 || len(fmB.Snapshot(ctx).Friends) != 0 {
		t.Fatalf("expected zero friends on both sides after cancel")
	}

	// 2) Missed/offline cancel fallback: A sends request to B, then A drops its local outgoing request
	// without notifying B (simulating offline cancel or legacy client). When B tries to accept while A
	// is online, A rejects KindFriendAccept -> B MUST NOT create a one-way friend and must remove the stale request.
	if res, err := fmA.AddByInput(ctx, cardB.FriendID, "", "撤回丢失测试"); err != nil || res.Status != "pending" {
		t.Fatalf("A second add B: res=%+v err=%v", res, err)
	}
	if _, _, err := fmA.store.removeOutgoingRequest(devB); err != nil {
		t.Fatalf("simulate missed cancel on A: %v", err)
	}
	if len(fmB.Snapshot(ctx).IncomingRequests) != 1 {
		t.Fatalf("expected stale incoming request still on B")
	}

	if _, _, err := fmB.AcceptRequest(ctx, devA, ""); !errors.Is(err, ErrRequestCancelled) {
		t.Fatalf("expected ErrRequestCancelled when accepting a peer-withdrawn request, got %v", err)
	}
	snapB := fmB.Snapshot(ctx)
	if len(snapB.Friends) != 0 || len(snapB.IncomingRequests) != 0 {
		t.Fatalf("expected B to have 0 friends and 0 stale incoming requests, got friends=%+v in=%+v", snapB.Friends, snapB.IncomingRequests)
	}
	snapA := fmA.Snapshot(ctx)
	if len(snapA.Friends) != 0 || len(snapA.OutgoingRequests) != 0 {
		t.Fatalf("expected A to remain clean with 0 friends and 0 outgoing requests, got %+v", snapA)
	}

	// 3) Stale incoming request during mutual-add shortcut: if B has a stale incoming request from A
	// (A already withdrew offline) and B proactively adds A by FriendID, B cleans the stale incoming
	// and falls through to send a fresh request instead of failing or creating a one-way friend.
	if res, err := fmA.AddByInput(ctx, cardB.FriendID, "", "互加回退测试"); err != nil || res.Status != "pending" {
		t.Fatalf("A third add B: res=%+v err=%v", res, err)
	}
	if _, _, err := fmA.store.removeOutgoingRequest(devB); err != nil {
		t.Fatal(err)
	}
	resBAddA, err := fmB.AddByInput(ctx, cardA.FriendID, "", "反加一次")
	if err != nil || resBAddA.Status != "pending" {
		t.Fatalf("expected B AddByInput to fall through to fresh pending request after stale incoming cleared, got res=%+v err=%v", resBAddA, err)
	}
	if len(fmB.Snapshot(ctx).Friends) != 0 || len(fmA.Snapshot(ctx).IncomingRequests) != 1 {
		t.Fatalf("expected fresh pending request on A and no one-way friend on B: snapB=%+v snapA=%+v", fmB.Snapshot(ctx), fmA.Snapshot(ctx))
	}

	// 4) KindFriendCancel from an already-accepted friend must never delete the friend.
	if _, _, err := fmA.AcceptRequest(ctx, devB, ""); err != nil {
		t.Fatalf("A accept B: %v", err)
	}
	cancelFromFriendBody, _ := json.Marshal(friendCancelPayload{ReqID: "fc_friend"})
	cancelFromFriendPkt, err := SealPacket(rmA.Identity(), devB, rmB.Identity().PublicBytes(), KindFriendCancel, cancelFromFriendBody)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fmB.handleIncomingPacket(ctx, cancelFromFriendPkt, ViaRelay); !errors.Is(err, ErrUnauthorizedPeer) {
		t.Fatalf("expected KindFriendCancel without pending incoming request to return ErrUnauthorizedPeer, got %v", err)
	}
	if len(fmB.Snapshot(ctx).Friends) != 1 {
		t.Fatalf("KindFriendCancel must never remove an existing friend")
	}
}

func TestReAddExistingFriendPreservesLocalAliasAndRefreshesMetadata(t *testing.T) {
	t.Parallel()
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	catsB := []store.Agent{
		{ID: "zf-banban", Name: "斑斑", DisplayName: "斑斑", Color: "#3186FF", Available: true},
		{ID: "zf-yanyan", Name: "砚砚", DisplayName: "砚砚", Color: "#171715", Available: true},
	}
	rmA, fmA := setupTestHost(t, hubSrv.URL, "政东", false, nil)
	rmB, fmB := setupTestHost(t, hubSrv.URL, "泽丰", false, catsB)
	ctx := context.Background()

	waitConnected(t, rmA)
	waitConnected(t, rmB)

	devA := rmA.Identity().DeviceID()
	devB := rmB.Identity().DeviceID()
	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatal(err)
	}

	// 1) Establish friendship and set a custom local alias on A.
	if res, err := fmA.AddByInput(ctx, cardB.FriendID, "", "加好友"); err != nil || res.Status != "pending" {
		t.Fatalf("A add B: res=%+v err=%v", res, err)
	}
	if _, synced, err := fmB.AcceptRequest(ctx, devA, ""); err != nil || !synced {
		t.Fatalf("B accept A: synced=%v err=%v", synced, err)
	}
	alias := "老王"
	if _, err := fmA.UpdateFriendFields(ctx, devB, &alias, nil, nil, nil, nil); err != nil {
		t.Fatalf("A rename B to 老王: %v", err)
	}

	// 2) B updates its own displayName and exposes a second cat.
	newRemoteName := "泽丰新昵称"
	exposeBoth := []string{"zf-banban", "zf-yanyan"}
	if _, err := fmB.UpdateProfile(ctx, &newRemoteName, nil, &exposeBoth, nil, nil, nil, nil); err != nil {
		t.Fatalf("B update profile: %v", err)
	}

	// 3) A re-adds B with empty alias -> MUST preserve local alias "老王" while refreshing remote metadata (exposed cats).
	reAddEmpty, err := fmA.AddByInput(ctx, cardB.FriendID, "", "")
	if err != nil || reAddEmpty.Status != "accepted" || reAddEmpty.Friend == nil {
		t.Fatalf("re-add with empty alias failed: res=%+v err=%v", reAddEmpty, err)
	}
	if reAddEmpty.Friend.Name != "老王" {
		t.Fatalf("expected local alias 老王 preserved on empty-alias re-add, got %q", reAddEmpty.Friend.Name)
	}
	if len(reAddEmpty.Friend.Cats) != 2 {
		t.Fatalf("expected remote exposed cats refreshed to 2, got %+v", reAddEmpty.Friend.Cats)
	}

	// 4) A re-adds B with explicit new alias "王总" -> MUST update local alias to "王总".
	reAddNew, err := fmA.AddByInput(ctx, cardB.FriendID, "王总", "")
	if err != nil || reAddNew.Status != "accepted" || reAddNew.Friend == nil {
		t.Fatalf("re-add with explicit alias failed: res=%+v err=%v", reAddNew, err)
	}
	if reAddNew.Friend.Name != "王总" {
		t.Fatalf("expected explicit new alias 王总 applied on re-add, got %q", reAddNew.Friend.Name)
	}
	gotB, ok := fmA.GetFriend(devB)
	if !ok || gotB.Name != "王总" {
		t.Fatalf("persisted friend name mismatch: %+v ok=%v", gotB, ok)
	}
}

func TestCancelAndRejectMatchOriginalReqIDAndLegacyFallback(t *testing.T) {
	t.Parallel()
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	rmA, fmA := setupTestHost(t, hubSrv.URL, "小A", false, nil)
	rmB, fmB := setupTestHost(t, hubSrv.URL, "小B", false, nil)
	ctx := context.Background()

	waitConnected(t, rmA)
	waitConnected(t, rmB)

	devA := rmA.Identity().DeviceID()
	devB := rmB.Identity().DeviceID()
	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatal(err)
	}

	// 1) A sends request 1 -> both sides persist the same original fr_ ReqID.
	if res, err := fmA.AddByInput(ctx, cardB.FriendID, "", "第一版申请"); err != nil || res.Status != "pending" {
		t.Fatalf("A add B (req1): res=%+v err=%v", res, err)
	}
	out1, ok := fmA.store.getOutgoingRequest(devB)
	if !ok || out1.ReqID == "" {
		t.Fatalf("expected non-empty outgoing ReqID on A, got %+v ok=%v", out1, ok)
	}
	in1, ok := fmB.store.getIncomingRequest(devA)
	if !ok || in1.ReqID != out1.ReqID {
		t.Fatalf("expected B incoming ReqID=%q to match A outgoing ReqID, got %+v ok=%v", out1.ReqID, in1, ok)
	}

	// Build delayed cancel & reject packets targeting req1.
	staleCancelBody, _ := json.Marshal(friendCancelPayload{ReqID: "fc_stale", TargetReqID: out1.ReqID})
	staleCancelPkt, err := SealPacket(rmA.Identity(), devB, rmB.Identity().PublicBytes(), KindFriendCancel, staleCancelBody)
	if err != nil {
		t.Fatal(err)
	}
	staleRejectBody, _ := json.Marshal(friendRejectPayload{ReqID: "fj_stale", TargetReqID: in1.ReqID})
	staleRejectPkt, err := SealPacket(rmB.Identity(), devA, rmA.Identity().PublicBytes(), KindFriendReject, staleRejectBody)
	if err != nil {
		t.Fatal(err)
	}

	// 2) A resends request 2 -> both sides replace ReqID with a new fr_ ID.
	if res, err := fmA.AddByInput(ctx, cardB.FriendID, "", "第二版申请"); err != nil || res.Status != "pending" {
		t.Fatalf("A resend B (req2): res=%+v err=%v", res, err)
	}
	out2, ok := fmA.store.getOutgoingRequest(devB)
	if !ok || out2.ReqID == "" || out2.ReqID == out1.ReqID {
		t.Fatalf("expected fresh outgoing ReqID on A (old=%q), got %+v ok=%v", out1.ReqID, out2, ok)
	}
	in2, ok := fmB.store.getIncomingRequest(devA)
	if !ok || in2.ReqID != out2.ReqID {
		t.Fatalf("expected B incoming ReqID=%q to match req2, got %+v ok=%v", out2.ReqID, in2, ok)
	}

	// 3) Delayed cancel for req1 arrives online -> must NOT delete req2 on B and must return clean ACK (Accepted=false).
	replyRaw, err := fmB.handleIncomingPacket(ctx, staleCancelPkt, ViaRelay)
	if err != nil {
		t.Fatalf("stale online cancel should return clean ACK without error, got %v", err)
	}
	openedAck, err := OpenPacket(rmA.Identity(), replyRaw, rmB.Identity().PublicBytes())
	if err != nil {
		t.Fatalf("open stale cancel ack: %v", err)
	}
	var cancelAck friendAcceptAckPayload
	if err := json.Unmarshal(openedAck.Plaintext, &cancelAck); err != nil || cancelAck.ReqID != "fc_stale" || cancelAck.Accepted {
		t.Fatalf("expected stale cancel ACK(reqId=fc_stale, accepted=false), got %+v err=%v", cancelAck, err)
	}
	if curIn, ok := fmB.store.getIncomingRequest(devA); !ok || curIn.ReqID != in2.ReqID || curIn.Note != "第二版申请" {
		t.Fatalf("stale online cancel must preserve req2 on B, got %+v ok=%v", curIn, ok)
	}

	// Stale cancel arriving via relay mailbox must be ACKed (consumed) without deleting req2.
	if !fmB.processMailboxItem(ctx, rmB.Identity(), relay.PeerMailboxItem{
		ID:           "mb_stale_cancel",
		FromDeviceID: devA,
		Kind:         KindFriendCancel,
		Payload:      json.RawMessage(staleCancelPkt),
	}) {
		t.Fatalf("expected stale mailbox cancel to be ACKed instead of looping")
	}
	if curIn, ok := fmB.store.getIncomingRequest(devA); !ok || curIn.ReqID != in2.ReqID {
		t.Fatalf("stale mailbox cancel must preserve req2 on B, got %+v ok=%v", curIn, ok)
	}

	// 4) Delayed reject for req1 arrives on A (online + mailbox) -> must NOT delete req2 on A.
	if _, err := fmA.handleIncomingPacket(ctx, staleRejectPkt, ViaRelay); err != nil {
		t.Fatalf("stale online reject should return clean ACK without error, got %v", err)
	}
	if !fmA.processMailboxItem(ctx, rmA.Identity(), relay.PeerMailboxItem{
		ID:           "mb_stale_reject",
		FromDeviceID: devB,
		Kind:         KindFriendReject,
		Payload:      json.RawMessage(staleRejectPkt),
	}) {
		t.Fatalf("expected stale mailbox reject to be ACKed instead of looping")
	}
	if curOut, ok := fmA.store.getOutgoingRequest(devB); !ok || curOut.ReqID != out2.ReqID || curOut.Note != "第二版申请" {
		t.Fatalf("stale reject must preserve req2 on A, got %+v ok=%v", curOut, ok)
	}

	// 5) Exact-match cancel (targetReqId == req2) removes req2 on B.
	matchCancelBody, _ := json.Marshal(friendCancelPayload{ReqID: "fc_match", TargetReqID: out2.ReqID})
	matchCancelPkt, err := SealPacket(rmA.Identity(), devB, rmB.Identity().PublicBytes(), KindFriendCancel, matchCancelBody)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fmB.handleIncomingPacket(ctx, matchCancelPkt, ViaRelay); err != nil {
		t.Fatalf("matching cancel failed: %v", err)
	}
	if _, ok := fmB.store.getIncomingRequest(devA); ok {
		t.Fatalf("matching cancel must remove incoming req2 on B")
	}

	// Exact-match reject (targetReqId == req2) removes req2 on A.
	matchRejectBody, _ := json.Marshal(friendRejectPayload{ReqID: "fj_match", TargetReqID: out2.ReqID})
	matchRejectPkt, err := SealPacket(rmB.Identity(), devA, rmA.Identity().PublicBytes(), KindFriendReject, matchRejectBody)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fmA.handleIncomingPacket(ctx, matchRejectPkt, ViaRelay); err != nil {
		t.Fatalf("matching reject failed: %v", err)
	}
	if _, ok := fmA.store.getOutgoingRequest(devB); ok {
		t.Fatalf("matching reject must remove outgoing req2 on A")
	}

	// 6) Legacy compatibility:
	// (a) Legacy sender omitting targetReqId still removes new receiver's request.
	if res, err := fmA.AddByInput(ctx, cardB.FriendID, "", "兼容旧端测试"); err != nil || res.Status != "pending" {
		t.Fatalf("A add B (req3): res=%+v err=%v", res, err)
	}
	legacyCancelBody, _ := json.Marshal(friendCancelPayload{ReqID: "fc_legacy_only"})
	legacyCancelPkt, err := SealPacket(rmA.Identity(), devB, rmB.Identity().PublicBytes(), KindFriendCancel, legacyCancelBody)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fmB.handleIncomingPacket(ctx, legacyCancelPkt, ViaRelay); err != nil {
		t.Fatalf("legacy cancel failed: %v", err)
	}
	if _, ok := fmB.store.getIncomingRequest(devA); ok {
		t.Fatalf("legacy cancel with empty targetReqId must still remove incoming request")
	}

	// (b) Pre-upgrade stored request with empty ReqID still gets removed by a new cancel carrying targetReqId.
	if err := fmB.store.upsertIncomingRequest(FriendRequest{
		DeviceID: devA,
		SignPub:  relay.B64U(rmA.Identity().PublicBytes()),
		Name:     "旧存量申请",
	}); err != nil {
		t.Fatal(err)
	}
	newCancelForLegacyStoredBody, _ := json.Marshal(friendCancelPayload{ReqID: "fc_new", TargetReqID: "fr_any"})
	newCancelForLegacyStoredPkt, err := SealPacket(rmA.Identity(), devB, rmB.Identity().PublicBytes(), KindFriendCancel, newCancelForLegacyStoredBody)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fmB.handleIncomingPacket(ctx, newCancelForLegacyStoredPkt, ViaRelay); err != nil {
		t.Fatalf("new cancel against legacy stored request failed: %v", err)
	}
	if _, ok := fmB.store.getIncomingRequest(devA); ok {
		t.Fatalf("new cancel must remove legacy stored incoming request whose ReqID is empty")
	}

	// 7) Real concurrent cancel + immediate resend loop: delayed async cancel of old request must never delete new request.
	for i := 0; i < 6; i++ {
		if res, err := fmA.AddByInput(ctx, cardB.FriendID, "", "并发旧申请"); err != nil || res.Status != "pending" {
			t.Fatalf("iter %d initial add: res=%+v err=%v", i, res, err)
		}
		if _, err := fmA.CancelRequest(ctx, devB); err != nil {
			t.Fatalf("iter %d cancel: %v", i, err)
		}
		// Immediately resend without waiting for the async cancel goroutine to finish.
		if res, err := fmA.AddByInput(ctx, cardB.FriendID, "", "并发新申请"); err != nil || res.Status != "pending" {
			t.Fatalf("iter %d immediate resend: res=%+v err=%v", i, res, err)
		}
		newOut, ok := fmA.store.getOutgoingRequest(devB)
		if !ok || newOut.ReqID == "" {
			t.Fatalf("iter %d missing new outgoing request", i)
		}
		// Give the async cancel goroutine time to land and verify B still holds the new request.
		time.Sleep(60 * time.Millisecond)
		curIn, ok := fmB.store.getIncomingRequest(devA)
		if !ok || curIn.ReqID != newOut.ReqID || curIn.Note != "并发新申请" {
			t.Fatalf("iter %d delayed cancel clobbered new request on B: got %+v ok=%v wantReqID=%q", i, curIn, ok, newOut.ReqID)
		}
		// Clean up for next iteration.
		if _, err := fmA.CancelRequest(ctx, devB); err != nil {
			t.Fatalf("iter %d cleanup cancel: %v", i, err)
		}
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if _, exists := fmB.store.getIncomingRequest(devA); !exists {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
}
