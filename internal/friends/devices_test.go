package friends

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestOwnedDevicesBidirectionalPairDispatchFilesAndIsolation(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	hub := relay.NewHub("", nil, "test-2.1")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	mkHost := func(name string, cats []store.Agent) (*relay.Manager, *Manager, string) {
		dir := t.TempDir()
		rm, err := relay.NewManager(filepath.Join(dir, "relay.json"), http.NotFoundHandler(), "test-2.1")
		if err != nil {
			t.Fatalf("NewManager(%s): %v", name, err)
		}
		t.Cleanup(rm.Close)
		on := true
		relayURL := hubSrv.URL
		if _, err := rm.UpdateConfig(&on, &relayURL, nil, &name); err != nil {
			t.Fatalf("UpdateConfig(%s): %v", name, err)
		}
		fm, err := NewManager(filepath.Join(dir, "friends.json"), rm, func(context.Context) ([]store.Agent, error) {
			return cats, nil
		})
		if err != nil {
			t.Fatalf("NewManager friends(%s): %v", name, err)
		}
		t.Cleanup(fm.Close)
		rm.Start()
		fm.Start()
		return rm, fm, dir
	}

	rmA, fmA, _ := mkHost("Mac Mini", []store.Agent{{ID: "banban", DisplayName: "斑斑", Available: true}})
	rmB, fmB, dirB := mkHost("fnos-win11", []store.Agent{{ID: "win-cat", DisplayName: "斑斑·Win", Available: true}})
	rmC, fmC, _ := mkHost("外部陌生猫", []store.Agent{{ID: "ext", DisplayName: "外部猫", Available: true}})

	waitConnected(t, rmA)
	waitConnected(t, rmB)
	waitConnected(t, rmC)

	var mu sync.Mutex
	var receivedB []DeviceIncomingMessage
	var receivedA []DeviceIncomingMessage
	var savedFileB string
	fmB.SetDeviceIncomingHandler(func(ctx context.Context, msg DeviceIncomingMessage) (IncomingResult, error) {
		mu.Lock()
		receivedB = append(receivedB, msg)
		mu.Unlock()
		if len(msg.Files) > 0 {
			dest := filepath.Join(dirB, "recv_"+msg.Files[0].Name)
			if _, err := fmB.MaterializeIncomingFile(ctx, msg.Node.DeviceID, msg.Files[0], dest); err != nil {
				return IncomingResult{}, err
			}
			mu.Lock()
			savedFileB = dest
			mu.Unlock()
		}
		return IncomingResult{LocalTopicID: "topic-b-dev", LocalAgentID: "win-cat", TargetCat: "斑斑·Win"}, nil
	})
	fmA.SetDeviceIncomingHandler(func(ctx context.Context, msg DeviceIncomingMessage) (IncomingResult, error) {
		mu.Lock()
		receivedA = append(receivedA, msg)
		mu.Unlock()
		return IncomingResult{LocalTopicID: "topic-a-work", LocalAgentID: "banban", TargetCat: "斑斑"}, nil
	})

	// 1) Host B uses an ephemeral LAN port so parallel tests never collide on 18991.
	portZero := 0
	if _, err := fmA.UpdateProfile(ctx, nil, nil, nil, nil, nil, &portZero, nil); err != nil {
		t.Fatalf("set ephemeral LAN port A: %v", err)
	}
	if _, err := fmB.UpdateProfile(ctx, nil, nil, nil, nil, nil, &portZero, nil); err != nil {
		t.Fatalf("set ephemeral LAN port B: %v", err)
	}
	// Host B generates pairing link -> Host A pairs bidirectionally with desktop browser identity.
	pairB, err := rmB.CreatePairing()
	if err != nil {
		t.Fatalf("CreatePairing B: %v", err)
	}
	desktopKey, _ := relay.GenerateIdentityKey()
	if _, err := fmA.PairOwnedNode(ctx, pairB.URL, desktopKey.DeviceID(), relay.B64U(desktopKey.PublicBytes()), "Mac Mini Desktop"); err != nil {
		t.Fatalf("PairOwnedNode: %v", err)
	}
	// Verify BOTH A and B persisted each other in relay.json Nodes[], AND B pre-authorized A's desktop browser client.
	if _, ok := rmA.GetNode(rmB.Identity().DeviceID()); !ok {
		t.Fatalf("expected Host A relay.json to store Host B")
	}
	if _, ok := rmB.GetNode(rmA.Identity().DeviceID()); !ok {
		t.Fatalf("expected Host B relay.json to store Host A")
	}
	foundClient := false
	for _, c := range rmB.Status().Clients {
		if c.ClientID == desktopKey.DeviceID() && c.ClientKind == "desktop" {
			foundClient = true
			break
		}
	}
	if !foundClient {
		t.Fatalf("expected Host B to pre-authorize Host A desktop browser client, clients=%+v", rmB.Status().Clients)
	}
	// Ticket must be single-use.
	if _, err := fmA.PairOwnedNode(ctx, pairB.URL, "", "", ""); err == nil {
		t.Fatalf("expected replaying pairing URL to fail")
	}
	// Self-pair must be rejected.
	pairA, err := rmA.CreatePairing()
	if err != nil {
		t.Fatalf("CreatePairing A: %v", err)
	}
	if _, err := fmA.PairOwnedNode(ctx, pairA.URL, "", "", ""); !errors.Is(err, ErrCannotPairSelf) {
		t.Fatalf("expected ErrCannotPairSelf, got %v", err)
	}

	// 2) Trust-domain isolation: add Host C as an EXTERNAL friend of Host B (NOT an owned node).
	//    Host C forging KindDeviceMessage to Host B MUST be rejected with ErrUnauthorizedPeer!
	if err := fmB.store.upsertFriend(Friend{
		DeviceID: rmC.Identity().DeviceID(),
		SignPub:  relay.B64U(rmC.Identity().PublicBytes()),
		Name:     "外部好友C",
		AddedAt:  time.Now().UTC().Format(time.RFC3339),
	}); err != nil {
		t.Fatalf("upsert external friend C: %v", err)
	}
	forgedPayload, _ := json.Marshal(messagePayload{ReqID: "dm_forged", ThreadID: "dt_forged", Text: "假装自有设备"})
	forgedPkt, err := SealPacket(rmC.Identity(), rmB.Identity().DeviceID(), rmB.Identity().PublicBytes(), KindDeviceMessage, forgedPayload)
	if err != nil {
		t.Fatalf("seal forged packet: %v", err)
	}
	if _, err := rmC.SendPeer(ctx, rmB.Identity().DeviceID(), json.RawMessage(forgedPkt)); err == nil {
		t.Fatalf("expected external friend forging KindDeviceMessage to be rejected")
	}

	// 3) Configure Host A manual LAN addr pointing at Host B's loopback LAN port -> send text + file over LAN!
	lanOn := true
	snapB, err := fmB.UpdateProfile(ctx, nil, nil, nil, nil, &lanOn, &portZero, nil)
	if err != nil || !snapB.LANListening || snapB.EffectivePort <= 0 {
		t.Fatalf("enable LAN on B: snap=%+v err=%v", snapB, err)
	}
	manualLAN := []string{"127.0.0.1:" + strconv.Itoa(snapB.EffectivePort)}
	if _, err := fmA.UpdateOwnedNode(rmB.Identity().DeviceID(), nil, &manualLAN); err != nil {
		t.Fatalf("UpdateOwnedNode manualLAN: %v", err)
	}

	workDir := t.TempDir()
	sampleFile := filepath.Join(workDir, "build.log")
	if err := os.WriteFile(sampleFile, []byte("windows-build-ok\n"), 0o600); err != nil {
		t.Fatalf("write sample file: %v", err)
	}
	sendRes, err := fmA.SendDeviceMessage(ctx, DeviceSendRequest{
		DeviceQuery:  "fnos-win11",
		TargetCat:    "斑斑·Win",
		Text:         "帮我在 Win 上跑一下打包检查",
		FilePaths:    []string{sampleFile},
		LocalTopicID: "topic-a-work",
		LocalAgentID: "banban",
		LocalCatName: "斑斑",
	})
	if err != nil || !sendRes.Delivered || sendRes.Via != ViaLAN || len(sendRes.Files) != 1 {
		t.Fatalf("expected LAN file dispatch to succeed, res=%+v err=%v", sendRes, err)
	}
	mu.Lock()
	gotB := append([]DeviceIncomingMessage(nil), receivedB...)
	gotFile := savedFileB
	mu.Unlock()
	if len(gotB) != 1 || gotB[0].Text != "帮我在 Win 上跑一下打包检查" {
		t.Fatalf("unexpected receivedB: %+v", gotB)
	}
	rawSaved, err := os.ReadFile(gotFile)
	if err != nil || string(rawSaved) != "windows-build-ok\n" {
		t.Fatalf("expected exact file bytes on Host B, err=%v got=%q", err, string(rawSaved))
	}

	// 4) Host B replies on the same thread -> routes back to Host A's originating work topic!
	repRes, err := fmB.SendDeviceMessage(ctx, DeviceSendRequest{
		DeviceQuery:   "Mac Mini",
		Text:          "打包全绿！",
		ThreadID:      sendRes.ThreadID,
		LocalTopicID:  "topic-b-dev",
		LocalAgentID:  "win-cat",
		LocalCatName:  "斑斑·Win",
		IsDeviceTopic: true,
	})
	if err != nil || !repRes.Delivered {
		t.Fatalf("reply B->A failed: res=%+v err=%v", repRes, err)
	}
	mu.Lock()
	gotA := append([]DeviceIncomingMessage(nil), receivedA...)
	mu.Unlock()
	if len(gotA) != 1 || gotA[0].MatchedRoute == nil || !gotA[0].MatchedRoute.Origin || gotA[0].MatchedRoute.LocalTopicID != "topic-a-work" {
		t.Fatalf("expected reply routed back to topic-a-work with Origin=true, got %+v", gotA)
	}

	// 5) Removing Host A from Host B's owned nodes immediately invalidates Host A's device key.
	before, _ := rmB.GetNode(rmA.Identity().DeviceID())
	if err := fmB.RemoveOwnedNode(rmA.Identity().DeviceID()); err != nil {
		t.Fatalf("RemoveOwnedNode: %v", err)
	}
	if _, err := fmA.SendDeviceMessage(ctx, DeviceSendRequest{
		DeviceQuery: "fnos-win11",
		Text:        "移除后不应该送达",
	}); err == nil {
		t.Fatalf("expected removed owned node to be rejected immediately")
	}
	if len(rmB.Status().Clients) != 0 {
		t.Error("removed computer still has remote access")
	}
	fmB.syncOwnedNodeMetadata(before, "", []string{"192.168.23.17:18991"}, nil)
	if _, ok := rmB.GetNode(before.DeviceID); ok {
		t.Error("late probe restored revoked trust")
	}
	_ = fmC
}

func TestDeviceAccessGates(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	hub := httptest.NewServer(relay.NewHub("", nil, "test").Handler())
	defer hub.Close()
	rm := newDormantTestRelay(t, dir, hub.URL, "host")
	defer rm.Close()
	friendsPath := filepath.Join(dir, "friends.json")
	if raw, err := json.Marshal(FileState{
		Activated: boolPtr(false),
		Profile: ProfileConfig{
			AcceptRequests: boolPtr(true),
			LANEnabled:     true,
			LANPort:        0, // ephemeral port avoids contending with fixed 18991 in parallel tests
		},
		Friends: []Friend{},
	}); err != nil {
		t.Fatal(err)
	} else if err := os.WriteFile(friendsPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	fm, err := NewManager(friendsPath, rm, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer fm.Close()
	on, off := true, false
	if _, err := rm.UpdateConfig(&on, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	fm.Start()
	peer, _ := relay.GenerateIdentityKey()
	node, err := rm.UpsertNode(relay.OwnedNode{DeviceID: peer.DeviceID(), SignPub: relay.B64U(peer.PublicBytes())})
	if err != nil {
		t.Fatal(err)
	}
	packet, err := SealPacket(peer, rm.Identity().DeviceID(), rm.Identity().PublicBytes(), KindDevicePing, []byte("{}"))
	if err != nil {
		t.Fatal(err)
	}
	if err := fm.store.saveThread(ThreadRoute{ThreadID: "device-thread", FriendDeviceID: deviceThreadPeerID(node.DeviceID)}); err != nil {
		t.Fatal(err)
	}
	for _, policy := range []bool{true, false} {
		waitConnected(t, rm)
		if !fm.ListOwnedNodes(t.Context()).LANListening {
			t.Fatal("device did not start LAN")
		}
		want := relay.ErrRemoteAccessOff
		if !policy {
			if _, err := rm.UpdateConfig(&off, nil, nil, nil); err != nil {
				t.Fatal(err)
			}
		} else {
			rm.SetPolicy(relay.Policy{DisableRemoteDevices: true})
			want = relay.ErrRemoteDevicesDisabled
		}
		ctx := t.Context()
		if fm.ListOwnedNodes(ctx).LANListening || rm.Status().Connected {
			t.Errorf("disabled (policy=%t) kept device transports active", policy)
		}
		if _, err := fm.handleIncomingPacket(ctx, packet, ViaRelay); err == nil {
			t.Errorf("disabled (policy=%t) accepted device ping", policy)
		}
		if _, err := fm.SendDeviceMessage(ctx, DeviceSendRequest{DeviceID: node.DeviceID, Text: "blocked"}); !errors.Is(err, want) {
			t.Errorf("send: got %v, want %v", err, want)
		}
		if _, err := fm.ProbeOwnedNode(ctx, node.DeviceID); !errors.Is(err, want) {
			t.Errorf("disabled (policy=%t) probed peer", policy)
		}
		if _, err := rm.CreatePairing(); err == nil || fm.ListOwnedNodes(ctx).LANListening {
			t.Errorf("disabled (policy=%t) opened pairing listener", policy)
		}
		rm.SetPolicy(relay.Policy{})
		if got := rm.EffectiveRelayURL(); got != hub.URL {
			t.Fatalf("relay URL drifted after policy reset: got %q, want %q", got, hub.URL)
		}
	}
}
