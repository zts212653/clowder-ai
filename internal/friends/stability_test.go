package friends

import (
	"bytes"
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestLANFilterExcludesFakeIPAndSelfAddresses(t *testing.T) {
	t.Parallel()
	if isUsableLANIPv4(net.ParseIP("198.18.0.1")) {
		t.Fatal("expected 198.18.0.1 (TUN fake-IP) to be rejected")
	}
	if isUsableLANIPv4(net.ParseIP("198.19.12.34")) {
		t.Fatal("expected 198.19.12.34 (RFC 2544 range) to be rejected")
	}
	if !isUsableLANIPv4(net.ParseIP("192.168.3.53")) || !isUsableLANIPv4(net.ParseIP("100.93.97.106")) {
		t.Fatal("expected real LAN and Tailscale IPs to be accepted")
	}

	got := filterLANAddrsExcluding(
		[]string{"198.18.0.1:18991", "192.168.3.53:18991", "192.168.3.88:18991"},
		[]string{"192.168.3.53:18991"},
	)
	if len(got) != 1 || got[0] != "192.168.3.88:18991" {
		t.Fatalf("expected only non-self real LAN IP, got %v", got)
	}
}

func TestLAN403CollisionFallsBackToRelayDelivery(t *testing.T) {
	t.Parallel()
	hub := relay.NewHub("", nil, "test-1.0")
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	rmA, fmA := setupTestHost(t, hubSrv.URL, "HostA", true, nil)
	rmB, fmB := setupTestHost(t, hubSrv.URL, "HostB", false, nil)
	ctx := context.Background()

	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatal(err)
	}
	waitConnected(t, rmA)
	waitConnected(t, rmB)
	if _, err := fmA.AddByInput(ctx, cardB.FriendID, "", ""); err != nil {
		t.Fatal(err)
	}
	if _, _, err := fmB.AcceptRequest(ctx, rmA.Identity().DeviceID(), ""); err != nil {
		t.Fatal(err)
	}

	var delivered atomic.Int32
	fmB.SetIncomingHandler(func(ctx context.Context, msg IncomingMessage) (IncomingResult, error) {
		delivered.Add(1)
		return IncomingResult{LocalTopicID: "topic-b"}, nil
	})

	// Simulate a third unrelated Clowder instance colliding on the same private LAN IP
	// (e.g. two networks using 192.168.1.50:18991 or TUN 198.18.0.1:18991) returning HTTP 403.
	collidingClowder := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(lanHeaderMarker, "1")
		http.Error(w, ErrUnauthorizedPeer.Error(), http.StatusForbidden)
	}))
	defer collidingClowder.Close()

	lanAddrs := []string{collidingClowder.Listener.Addr().String()}
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, &lanAddrs, nil, nil, nil); err != nil {
		t.Fatal(err)
	}

	res, err := fmA.SendMessage(ctx, SendRequest{
		FriendQuery:  rmB.Identity().DeviceID(),
		LocalTopicID: "work-collision",
		Text:         "撞 IP 后应自动降级中继送达",
	})
	if err != nil || !res.Delivered || res.Via != ViaRelay {
		t.Fatalf("expected 403 LAN collision to fall back to relay, got res=%+v err=%v", res, err)
	}
	if delivered.Load() != 1 {
		t.Fatalf("expected exactly 1 delivery to B, got %d", delivered.Load())
	}
}

func TestSendMessageRetriesTransientLocalDisconnect(t *testing.T) {
	t.Parallel()
	hub := relay.NewHub("", nil, "test-1.0")
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	rmA, fmA := setupTestHost(t, hubSrv.URL, "HostA", false, nil)
	rmB, fmB := setupTestHost(t, hubSrv.URL, "HostB", false, nil)
	ctx := context.Background()

	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatal(err)
	}
	waitConnected(t, rmA)
	waitConnected(t, rmB)
	if _, err := fmA.AddByInput(ctx, cardB.FriendID, "", ""); err != nil {
		t.Fatal(err)
	}
	if _, _, err := fmB.AcceptRequest(ctx, rmA.Identity().DeviceID(), ""); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var texts []string
	fmB.SetIncomingHandler(func(ctx context.Context, msg IncomingMessage) (IncomingResult, error) {
		mu.Lock()
		texts = append(texts, msg.Text)
		mu.Unlock()
		return IncomingResult{LocalTopicID: "topic-b"}, nil
	})

	// Drop A's relay connection right before sending; waitForRelay + retry should absorb the flap.
	disabled := false
	enabled := true
	urlCopy := hubSrv.URL
	if _, err := rmA.UpdateConfig(&disabled, &urlCopy, nil, nil); err != nil {
		t.Fatal(err)
	}
	rmA.SetDemandPeerRelay(false)
	go func() {
		time.Sleep(300 * time.Millisecond)
		rmA.SetDemandPeerRelay(true)
		_, _ = rmA.UpdateConfig(&enabled, &urlCopy, nil, nil)
	}()

	res, err := fmA.SendMessage(ctx, SendRequest{
		FriendQuery:  rmB.Identity().DeviceID(),
		LocalTopicID: "work-flap",
		Text:         "闪断期间发消息也应成功",
	})
	if err != nil || !res.Delivered || res.Via != ViaRelay {
		t.Fatalf("expected transient disconnect to recover and deliver, got res=%+v err=%v", res, err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(texts) != 1 || texts[0] != "闪断期间发消息也应成功" {
		t.Fatalf("expected exactly 1 delivered text, got %v", texts)
	}
}

func TestManagerCloseBlocksLateWritesAndSupportsHandoverResume(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	dir := t.TempDir()
	friendsPath := filepath.Join(dir, "friends.json")
	if err := os.WriteFile(friendsPath, []byte(`{"activated":true,"profile":{"displayName":"旧进程","lanEnabled":true,"lanPort":0},"friends":[]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	rm := newDormantTestRelay(t, dir, "http://127.0.0.1:1", "旧进程")
	defer rm.Close()

	fm, err := NewManager(friendsPath, rm, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer fm.Close()

	peerKey, err := relay.GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}
	peerID := peerKey.DeviceID()
	if err := fm.store.upsertFriend(Friend{
		DeviceID: peerID,
		SignPub:  relay.B64U(peerKey.PublicBytes()),
		Name:     "老友",
		AddedAt:  time.Now().UTC().Format(time.RFC3339),
	}); err != nil {
		t.Fatal(err)
	}

	// Verify Start() does not drop the cancel func of background work started before Start(),
	// and a client-side request timeout after onMessage succeeds still caches the dedup ACK.
	preStartCanceled := make(chan struct{}, 1)
	if !fm.bg.goRun(func(bgCtx context.Context) {
		<-bgCtx.Done()
		preStartCanceled <- struct{}{}
	}) {
		t.Fatal("expected pre-Start bg.goRun to succeed")
	}

	var dedupCalls atomic.Int32
	reqCtx, cancelReq := context.WithCancel(ctx)
	fm.SetIncomingHandler(func(_ context.Context, _ IncomingMessage) (IncomingResult, error) {
		dedupCalls.Add(1)
		cancelReq() // simulate LAN client timeout after delivery succeeds
		return IncomingResult{LocalTopicID: "topic-dedup"}, nil
	})
	dedupPkt, err := SealPacket(peerKey, rm.Identity().DeviceID(), rm.Identity().PublicBytes(), KindMessage, []byte(`{"reqId":"r_dedup","threadId":"th_dedup","text":"once"}`))
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := fm.handleLANPacket(reqCtx, dedupPkt); err != nil {
		t.Fatalf("LAN delivery after client timeout err = %v, want nil ACK", err)
	}
	if _, err := fm.handleRelayPacket(ctx, peerID, dedupPkt); err != nil {
		t.Fatalf("relay retry after LAN timeout err = %v", err)
	}
	if dedupCalls.Load() != 1 {
		t.Fatalf("expected exactly 1 delivery across LAN-timeout + relay retry, got %d", dedupCalls.Load())
	}

	// Verify an in-flight LAN handler is canceled and awaited by Close() rather than leaking across restart.
	lanEntered := make(chan struct{}, 1)
	lanCanceled := make(chan struct{}, 1)
	lanRelease := make(chan struct{})
	fm.SetIncomingHandler(func(hctx context.Context, _ IncomingMessage) (IncomingResult, error) {
		lanEntered <- struct{}{}
		<-hctx.Done()
		lanCanceled <- struct{}{}
		<-lanRelease
		return IncomingResult{LocalTopicID: "topic-stale"}, nil
	})
	fm.Start()
	pkt, err := SealPacket(peerKey, rm.Identity().DeviceID(), rm.Identity().PublicBytes(), KindMessage, []byte(`{"reqId":"r1","threadId":"th_stale","text":"hi"}`))
	if err != nil {
		t.Fatal(err)
	}
	lanDone := make(chan error, 1)
	go func() {
		_, _, herr := fm.handleLANPacket(context.Background(), pkt)
		lanDone <- herr
	}()
	<-lanEntered

	// Concurrent Close calls must block until the in-flight LAN handler exits.
	var closeWG sync.WaitGroup
	closeDone := make(chan struct{})
	for i := 0; i < 2; i++ {
		closeWG.Add(1)
		go func() {
			defer closeWG.Done()
			fm.Close()
		}()
	}
	go func() {
		closeWG.Wait()
		close(closeDone)
	}()

	select {
	case <-preStartCanceled:
	case <-time.After(2 * time.Second):
		t.Fatal("Close did not cancel pre-Start background task after Start()")
	}
	select {
	case <-lanCanceled:
	case <-time.After(2 * time.Second):
		t.Fatal("Close did not cancel in-flight LAN handler context")
	}
	select {
	case <-closeDone:
		t.Fatal("Close returned while in-flight LAN handler was still running")
	default:
	}
	close(lanRelease)
	if herr := <-lanDone; !errors.Is(herr, ErrManagerClosed) {
		t.Fatalf("in-flight LAN handler err = %v, want ErrManagerClosed", herr)
	}
	<-closeDone

	// Failed mutations while closed must neither write disk nor poison memory across handover rollback.
	beforeCloseDisk, err := os.ReadFile(friendsPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fm.RemoveFriend(ctx, peerID); !errors.Is(err, ErrManagerClosed) {
		t.Fatalf("RemoveFriend after Close = %v, want ErrManagerClosed", err)
	}
	if err := fm.Activate(); !errors.Is(err, ErrManagerClosed) {
		t.Fatalf("Activate after Close = %v, want ErrManagerClosed", err)
	}
	name := "旧进程迟到写入"
	if _, err := fm.UpdateUserProfile(ctx, &name, nil); !errors.Is(err, ErrManagerClosed) {
		t.Fatalf("UpdateUserProfile after Close = %v, want ErrManagerClosed", err)
	}
	fm.HandleAgentDeleted("agent-1")
	fm.handleRelayConnected()
	fm.handleRelayPeerStatus(peerID, true, "迟到改名")

	afterCloseDisk, err := os.ReadFile(friendsPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(afterCloseDisk, beforeCloseDisk) {
		t.Fatalf("closed Manager modified friends.json")
	}
	if _, ok := fm.GetFriend(peerID); !ok {
		t.Fatal("failed RemoveFriend while closed poisoned in-memory friends list")
	}

	// Handover rollback: Start() resumes writes, unrelated update preserves the friend and has no stale route.
	fm.Start()
	resumed := "回滚恢复"
	if _, err := fm.UpdateUserProfile(ctx, &resumed, nil); err != nil {
		t.Fatalf("UpdateUserProfile after Start resume: %v", err)
	}
	reloaded, err := os.ReadFile(friendsPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(reloaded, []byte(resumed)) || !bytes.Contains(reloaded, []byte(peerID)) {
		t.Fatalf("resumed friends.json lost friend or profile: %s", reloaded)
	}
	if bytes.Contains(reloaded, []byte("th_stale")) {
		t.Fatalf("canceled pre-Close LAN handler leaked thread route into friends.json: %s", reloaded)
	}
}

func TestGroupManagerCloseCancelsInFlightSyncAndTimers(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	syncEntered := make(chan struct{}, 1)
	syncCanceled := make(chan struct{}, 1)
	slowHub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/relay/rooms/mine" {
			select {
			case syncEntered <- struct{}{}:
			default:
			}
			<-r.Context().Done()
			select {
			case syncCanceled <- struct{}{}:
			default:
			}
			return
		}
		http.NotFound(w, r)
	}))
	defer slowHub.Close()

	gm, st, _, _, _ := setupTestGroupPeer(t, slowHub.URL, "OLD", nil)
	if _, err := st.UpsertCatGroup(ctx, store.CatGroup{
		ID:         "grp_close_01",
		TopicID:    "topic_close_01",
		Name:       "停机测试群",
		HubURL:     slowHub.URL,
		RoomKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
		WakePolicy: store.GroupWakeAll,
	}); err != nil {
		t.Fatal(err)
	}

	timerEntered := make(chan struct{}, 1)
	timerRelease := make(chan struct{})
	gm.SetObservers(nil, func(gid string, working []WorkingPayload) {
		if gid == "grp_close_01" && len(working) == 0 {
			select {
			case timerEntered <- struct{}{}:
			default:
			}
			<-timerRelease
		}
	})
	gm.mu.Lock()
	gm.workingTTL = 5 * time.Millisecond
	gm.mu.Unlock()

	gm.Start()
	gm.updateWorking("grp_close_01", WorkingPayload{DeviceID: "peer-1", CatID: "cat-1", CatName: "斑斑", Working: true})

	// Wait until the expiry timer callback is actively blocked inside the working observer.
	select {
	case <-timerEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for working expiry timer callback")
	}

	// Arm a second long-lived timer to assert Close() explicitly stops and clears pending timers.
	gm.mu.Lock()
	gm.workingTTL = time.Hour
	gm.mu.Unlock()
	gm.updateWorking("grp_pending_02", WorkingPayload{DeviceID: "peer-2", CatID: "cat-2", CatName: "砚砚", Working: true})

	syncDone := make(chan struct{})
	go func() {
		defer close(syncDone)
		gm.handleRelayConnected()
	}()
	select {
	case <-syncEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for in-flight SyncAll request")
	}

	closeDone := make(chan struct{})
	go func() {
		defer close(closeDone)
		gm.Close()
	}()

	select {
	case <-syncCanceled:
	case <-time.After(2 * time.Second):
		t.Fatal("GroupManager.Close did not cancel in-flight SyncAll request")
	}
	select {
	case <-closeDone:
		t.Fatal("GroupManager.Close returned while working timer observer was still blocked")
	default:
	}

	close(timerRelease)
	select {
	case <-closeDone:
	case <-time.After(2 * time.Second):
		t.Fatal("GroupManager.Close did not finish after releasing timer observer")
	}
	<-syncDone

	gm.mu.RLock()
	pendingTimers := len(gm.workingTimers)
	gm.mu.RUnlock()
	if pendingTimers != 0 {
		t.Fatalf("expected all working timers cleared on Close, got %d", pendingTimers)
	}

	// Post-Close file index write and profile broadcast must be no-ops.
	gm.saveFileRefs("topic_close_01", []GroupFileRef{{FileID: "file_01", Name: "late.txt"}})
	idxPath, err := gm.fileIndexPath("topic_close_01")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(idxPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("saveFileRefs wrote index after Close: stat err=%v", err)
	}
	gm.BroadcastLocalProfile(ctx)
	if members, err := st.ListCatGroupMembers(ctx, "grp_close_01"); err != nil || len(members) != 0 {
		t.Fatalf("BroadcastLocalProfile wrote SQLite after Close: members=%+v err=%v", members, err)
	}
}
