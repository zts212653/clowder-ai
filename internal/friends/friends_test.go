package friends

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupTestHost(t *testing.T, relayURL string, hostName string, lanEnabled bool, cats []store.Agent) (*relay.Manager, *Manager) {
	t.Helper()
	dir := t.TempDir()
	rm, err := relay.NewManager(filepath.Join(dir, "relay.json"), http.NotFoundHandler(), "test-1.0")
	if err != nil {
		t.Fatalf("new relay manager: %v", err)
	}
	// Configure relay URL with phone remote disabled to verify demand-driven peer relay.
	disabled := false
	urlCopy := relayURL
	nameCopy := hostName
	if _, err := rm.UpdateConfig(&disabled, &urlCopy, nil, &nameCopy); err != nil {
		t.Fatalf("configure relay: %v", err)
	}

	fm, err := NewManager(filepath.Join(dir, "friends.json"), rm, func(ctx context.Context) ([]store.Agent, error) {
		return cats, nil
	})
	if err != nil {
		t.Fatalf("new friends manager: %v", err)
	}
	portZero := 0
	if _, err := fm.UpdateProfile(context.Background(), &hostName, nil, nil, nil, &lanEnabled, &portZero, nil); err != nil {
		t.Fatalf("update profile: %v", err)
	}
	fm.Start()
	t.Cleanup(func() {
		fm.Close()
		rm.Close()
	})
	return rm, fm
}

func waitConnected(t *testing.T, rm *relay.Manager) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if rm.Status().Connected {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("relay did not connect: %+v", rm.Status())
}

func TestFriendsEndToEndRelayLANOfflineRevocationAndHops(t *testing.T) {
	t.Parallel()
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	catsA := []store.Agent{
		{ID: "banban", Name: "斑斑", DisplayName: "斑斑", Color: "#3186FF", Available: true},
		{ID: "yanyan", Name: "砚砚", DisplayName: "砚砚", Color: "#171715", Available: true},
	}
	catsB := []store.Agent{
		{ID: "zf-banban", Name: "斑斑", DisplayName: "斑斑", Color: "#3186FF", Available: true},
		{ID: "zf-yanyan", Name: "砚砚", DisplayName: "砚砚", Color: "#171715", Available: true},
	}

	rmA, fmA := setupTestHost(t, hubSrv.URL, "政东", false, catsA)
	rmB, fmB := setupTestHost(t, hubSrv.URL, "泽丰", false, catsB)

	// Expose both cats on B.
	exposeB := []string{"zf-banban", "zf-yanyan"}
	if _, err := fmB.UpdateProfile(context.Background(), nil, nil, &exposeB, nil, nil, nil, nil); err != nil {
		t.Fatalf("expose B cats: %v", err)
	}

	ctx := context.Background()
	var mu sync.Mutex
	var receivedB []IncomingMessage
	var receivedA []IncomingMessage

	fmB.SetIncomingHandler(func(ctx context.Context, msg IncomingMessage) (IncomingResult, error) {
		mu.Lock()
		receivedB = append(receivedB, msg)
		mu.Unlock()
		return IncomingResult{LocalTopicID: "topic-b-friend", LocalAgentID: msg.TargetCatID, TargetCat: msg.TargetCatName}, nil
	})
	fmA.SetIncomingHandler(func(ctx context.Context, msg IncomingMessage) (IncomingResult, error) {
		mu.Lock()
		receivedA = append(receivedA, msg)
		mu.Unlock()
		return IncomingResult{LocalTopicID: "topic-a-work", LocalAgentID: msg.TargetCatID, TargetCat: msg.TargetCatName}, nil
	})

	// 1) B shares permanent Friend ID, A sends friend request over blind relay, B approves.
	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatalf("get card B: %v", err)
	}
	waitConnected(t, rmB)
	waitConnected(t, rmA)

	addRes, err := fmA.AddByInput(ctx, cardB.FriendID, "", "我是政东")
	if err != nil || addRes.Status != "pending" {
		t.Fatalf("add by permanent ID expected pending: res=%+v err=%v", addRes, err)
	}
	if addRes.Via != ViaRelay {
		t.Fatalf("expected ViaRelay when LAN disabled, got %s", addRes.Via)
	}
	if _, synced, err := fmB.AcceptRequest(ctx, rmA.Identity().DeviceID(), ""); err != nil || !synced {
		t.Fatalf("accept request on B: synced=%v err=%v", synced, err)
	}
	snapA := fmA.Snapshot(ctx)
	if len(snapA.Friends) != 1 || snapA.Friends[0].Name != "泽丰" || len(snapA.Friends[0].Cats) != 2 {
		t.Fatalf("unexpected added friend view on A: %+v", snapA.Friends)
	}

	// 2) A sends message to B's named cat "砚砚" from work topic -> lands on B, B replies -> matches A's work topic thread.
	resA, err := fmA.SendMessage(ctx, SendRequest{
		FriendQuery:  "泽丰",
		TargetCat:    "砚砚",
		Text:         "PR #50 热区宽度是多少？",
		LocalTopicID: "topic-a-work",
		LocalAgentID: "banban",
		LocalCatName: "斑斑",
	})
	if err != nil {
		t.Fatalf("A->B send failed: %v", err)
	}
	if !resA.Delivered || resA.Via != ViaRelay || resA.TargetCat != "砚砚" {
		t.Fatalf("unexpected send result: %+v", resA)
	}

	mu.Lock()
	if len(receivedB) != 1 || receivedB[0].TargetCatID != "zf-yanyan" || receivedB[0].Text != "PR #50 热区宽度是多少？" {
		mu.Unlock()
		t.Fatalf("unexpected receivedB: %+v", receivedB)
	}
	threadID := receivedB[0].ThreadID
	mu.Unlock()

	// B replies on same thread -> should match A's originating work topic route.
	resB, err := fmB.SendMessage(ctx, SendRequest{
		FriendQuery:  "政东",
		Text:         "22px 透明热区。",
		ThreadID:     threadID,
		LocalTopicID: "topic-b-friend",
		LocalAgentID: "zf-yanyan",
		LocalCatName: "砚砚",
	})
	if err != nil {
		t.Fatalf("B->A reply failed: %v", err)
	}
	if !resB.Delivered {
		t.Fatalf("expected B->A delivered")
	}
	mu.Lock()
	if len(receivedA) != 1 || receivedA[0].MatchedRoute == nil || receivedA[0].MatchedRoute.LocalTopicID != "topic-a-work" {
		mu.Unlock()
		t.Fatalf("expected reply routed back to topic-a-work, got %+v", receivedA)
	}
	mu.Unlock()

	// 3) Enable LAN direct listener on both A and B and point A's manual LAN address at B's loopback port -> must prefer LAN.
	lanOn := true
	portZero := 0
	if _, err := fmA.UpdateProfile(ctx, nil, nil, nil, nil, &lanOn, &portZero, nil); err != nil {
		t.Fatalf("enable LAN on A failed: %v", err)
	}
	snapB, err := fmB.UpdateProfile(ctx, nil, nil, nil, nil, &lanOn, &portZero, nil)
	if err != nil || !snapB.LANListening || snapB.EffectivePort <= 0 {
		t.Fatalf("enable LAN on B failed: snap=%+v err=%v", snapB, err)
	}
	manualLAN := []string{filepath.ToSlash("127.0.0.1:" + itoa(snapB.EffectivePort))}
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, &manualLAN, nil, nil, nil); err != nil {
		t.Fatalf("update manual lan addr: %v", err)
	}

	probed, err := fmA.Probe(ctx, "泽丰")
	if err != nil {
		t.Fatalf("probe over LAN failed: %v", err)
	}
	if probed.Status != ViaLAN {
		t.Fatalf("expected ViaLAN when LAN reachable, got %s", probed.Status)
	}

	resLAN, err := fmA.SendMessage(ctx, SendRequest{
		FriendQuery: "泽丰",
		Text:        "走内网测试",
	})
	if err != nil || resLAN.Via != ViaLAN {
		t.Fatalf("expected message via LAN, res=%+v err=%v", resLAN, err)
	}

	// 4) Close B's LAN listener -> automatic fallback to relay.
	lanOff := false
	if _, err := fmB.UpdateProfile(ctx, nil, nil, nil, nil, &lanOff, nil, nil); err != nil {
		t.Fatalf("disable LAN on B: %v", err)
	}
	resFallback, err := fmA.SendMessage(ctx, SendRequest{
		FriendQuery: "泽丰",
		Text:        "内网关闭后切中继",
	})
	if err != nil || resFallback.Via != ViaRelay {
		t.Fatalf("expected fallback to ViaRelay, res=%+v err=%v", resFallback, err)
	}

	// 5) Disconnect B completely -> synchronous ErrFriendOffline.
	rmB.Close()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if hub.OnlineDeviceCount() == 1 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	resOff, err := fmA.SendMessage(ctx, SendRequest{
		FriendQuery: "泽丰",
		Text:        "对方离线测试",
	})
	if !errors.Is(err, ErrFriendOffline) || !resOff.Offline || resOff.Delivered {
		t.Fatalf("expected synchronous ErrFriendOffline, res=%+v err=%v", resOff, err)
	}

	// 7) Remove A on B -> when B comes back, A's packets must be rejected.
	if _, err := fmB.RemoveFriend(ctx, rmA.Identity().DeviceID()); err != nil {
		t.Fatalf("remove friend on B: %v", err)
	}
	if _, err := fmB.UpdateProfile(ctx, nil, nil, nil, nil, &lanOn, &portZero, nil); err != nil {
		t.Fatalf("re-enable LAN on B: %v", err)
	}
	snapB2 := fmB.Snapshot(ctx)
	manualLAN2 := []string{"127.0.0.1:" + itoa(snapB2.EffectivePort)}
	_, _ = fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, &manualLAN2, nil, nil, nil)
	if _, err := fmA.SendMessage(ctx, SendRequest{
		FriendQuery: "泽丰",
		Text:        "被删后不应通过",
	}); err == nil {
		t.Fatalf("expected packet from removed friend to be rejected")
	}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var digits []byte
	for n > 0 {
		digits = append([]byte{byte('0' + n%10)}, digits...)
		n /= 10
	}
	return string(digits)
}

func TestFriendsDeliveryHardeningDedupLANPolicyAndHandoverPort(t *testing.T) {
	t.Parallel()
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	rmA, fmA := setupTestHost(t, hubSrv.URL, "A", true, nil)
	rmB, fmB := setupTestHost(t, hubSrv.URL, "B", false, nil)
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
	f := fmA.Snapshot(ctx).Friends[0]

	var received int
	var mu sync.Mutex
	fmB.SetIncomingHandler(func(ctx context.Context, m IncomingMessage) (IncomingResult, error) {
		mu.Lock()
		received++
		mu.Unlock()
		return IncomingResult{LocalTopicID: "B"}, nil
	})

	// 1) 7 independent work-topic questions without explicit threadId all succeed (each gets hop=1).
	for i := 1; i <= 7; i++ {
		res, err := fmA.SendMessage(ctx, SendRequest{FriendQuery: f.DeviceID, LocalTopicID: "work-1", Text: "independent"})
		if err != nil || !res.Delivered {
			t.Fatalf("independent send #%d failed: res=%+v err=%v", i, res, err)
		}
	}

	// 2) Explicit thread replies have no hop cap (multi-turn cat-to-cat chat stays open).
	r1, err := fmA.SendMessage(ctx, SendRequest{FriendQuery: f.DeviceID, LocalTopicID: "work-2", Text: "start"})
	if err != nil {
		t.Fatal(err)
	}
	for turn := 2; turn <= 10; turn++ {
		if _, err := fmA.SendMessage(ctx, SendRequest{FriendQuery: f.DeviceID, LocalTopicID: "work-2", ThreadID: r1.ThreadID, Text: "followup"}); err != nil {
			t.Fatalf("turn %d should pass without hop cap: %v", turn, err)
		}
	}

	// 3) Unrelated HTTP 200 "{}" on stale LAN IP must NOT falsely succeed; with relay online it falls back to relay.
	fake200 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("{}"))
	}))
	defer fake200.Close()
	fakeAddr := fake200.Listener.Addr().String()
	addrs := []string{fakeAddr}
	if _, err := fmA.UpdateFriendFields(ctx, f.DeviceID, nil, &addrs, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	before := received
	mu.Unlock()
	resFallback200, err := fmA.SendMessage(ctx, SendRequest{FriendQuery: f.DeviceID, LocalTopicID: "work-3", Text: "hi"})
	mu.Lock()
	after := received
	mu.Unlock()
	if err != nil || !resFallback200.Delivered || resFallback200.Via != ViaRelay || after-before != 1 {
		t.Fatalf("expected fake 200 to fall back to relay with real delivery: res=%+v err=%v delta=%d", resFallback200, err, after-before)
	}

	// 4) Stale LAN 404 falls back cleanly to online relay.
	fake404 := httptest.NewServer(http.NotFoundHandler())
	defer fake404.Close()
	addrs404 := []string{fake404.Listener.Addr().String()}
	if _, err := fmA.UpdateFriendFields(ctx, f.DeviceID, nil, &addrs404, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	res404, err := fmA.SendMessage(ctx, SendRequest{FriendQuery: f.DeviceID, LocalTopicID: "work-4", Text: "hi404"})
	if err != nil || !res404.Delivered || res404.Via != ViaRelay {
		t.Fatalf("expected stale LAN 404 to fall back to relay: res=%+v err=%v", res404, err)
	}

	// 5) Two simultaneously reachable LAN listeners on peer trigger exactly 1 incoming callback.
	var arrivals int
	var arrMu sync.Mutex
	fmB.SetIncomingHandler(func(ctx context.Context, m IncomingMessage) (IncomingResult, error) {
		arrMu.Lock()
		arrivals++
		arrMu.Unlock()
		return IncomingResult{LocalTopicID: "B"}, nil
	})
	s1, err := startLANServer(0, fmB.handleLANPacket)
	if err != nil {
		t.Fatal(err)
	}
	defer s1.Close()
	s2, err := startLANServer(0, fmB.handleLANPacket)
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	twoLAN := []string{"127.0.0.1:" + itoa(s1.port), "127.0.0.1:" + itoa(s2.port)}
	if _, err := fmA.UpdateFriendFields(ctx, f.DeviceID, nil, &twoLAN, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	resTwo, err := fmA.SendMessage(ctx, SendRequest{FriendQuery: f.DeviceID, LocalTopicID: "work-5", Text: "once"})
	arrMu.Lock()
	gotArrivals := arrivals
	arrMu.Unlock()
	if err != nil || !resTwo.Delivered || resTwo.Via != ViaLAN || gotArrivals != 1 {
		t.Fatalf("expected 1 LAN delivery across two listeners: res=%+v err=%v arrivals=%d", resTwo, err, gotArrivals)
	}

	// 6) Disabling LANEnabled on sender strictly routes via relay even with reachable manual LAN address.
	lanOff := false
	if _, err := fmA.UpdateProfile(ctx, nil, nil, nil, nil, &lanOff, nil, nil); err != nil {
		t.Fatal(err)
	}
	resNoLAN, err := fmA.SendMessage(ctx, SendRequest{FriendQuery: f.DeviceID, LocalTopicID: "work-6", Text: "relay-only"})
	if err != nil || !resNoLAN.Delivered || resNoLAN.Via != ViaRelay {
		t.Fatalf("expected relay-only when LANEnabled=false, got res=%+v err=%v", resNoLAN, err)
	}

	// 7) With LAN enabled, fake 200 and peer offline on relay must fail (never report delivered=true).
	lanOn := true
	if _, err := fmA.UpdateProfile(ctx, nil, nil, nil, nil, &lanOn, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := fmA.UpdateFriendFields(ctx, f.DeviceID, nil, &addrs, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	rmB.Close()
	offDeadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(offDeadline) && hub.OnlineDeviceCount() > 1 {
		time.Sleep(20 * time.Millisecond)
	}
	resFakeOff, err := fmA.SendMessage(ctx, SendRequest{FriendQuery: f.DeviceID, LocalTopicID: "work-7", Text: "must-fail"})
	if err == nil || resFakeOff.Delivered {
		t.Fatalf("unrelated 200 with peer offline must fail, got res=%+v err=%v", resFakeOff, err)
	}

	// 8) Hot handover overlap preserves fixed LAN port once old instance closes.
	cfgFile := filepath.Join(t.TempDir(), "friends.json")
	oldMgr, err := NewManager(cfgFile, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer oldMgr.Close()
	zero := 0
	snapOld, err := oldMgr.UpdateProfile(ctx, nil, nil, nil, nil, &lanOn, &zero, nil)
	if err != nil || snapOld.EffectivePort == 0 {
		t.Fatalf("init old manager port: snap=%+v err=%v", snapOld, err)
	}
	fixedPort := snapOld.EffectivePort
	if _, err := oldMgr.UpdateProfile(ctx, nil, nil, nil, nil, nil, &fixedPort, nil); err != nil {
		t.Fatal(err)
	}
	newMgr, err := NewManager(cfgFile, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer newMgr.Close()
	newMgr.Start()
	oldMgr.Close()
	portDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(portDeadline) {
		if newMgr.Snapshot(ctx).EffectivePort == fixedPort {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if got := newMgr.Snapshot(ctx).EffectivePort; got != fixedPort {
		t.Fatalf("expected overlapping successor to bind fixed port %d, got %d", fixedPort, got)
	}
}

func TestStartLANServerUsesLoopbackUnderGoTest(t *testing.T) {
	t.Parallel()
	if got := lanListenHostFor(false); got != "0.0.0.0" {
		t.Fatalf("lanListenHostFor(false) = %q, want 0.0.0.0", got)
	}
	if got := lanListenHostFor(true); got != "127.0.0.1" {
		t.Fatalf("lanListenHostFor(true) = %q, want 127.0.0.1", got)
	}
	srv, err := startLANServer(0, func(context.Context, []byte) ([]byte, int, error) {
		return []byte("{}"), 200, nil
	})
	if err != nil {
		t.Fatalf("startLANServer: %v", err)
	}
	defer srv.Close()
	tcpAddr, ok := srv.ln.Addr().(*net.TCPAddr)
	if !ok || !tcpAddr.IP.IsLoopback() {
		t.Fatalf("expected loopback listener under go test, got %v", srv.ln.Addr())
	}
}

func TestFriendsLANPortConflictGuards(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	// Helper to reserve an ephemeral loopback port held by another listener.
	occupyLoopback := func(t *testing.T) (net.Listener, int) {
		t.Helper()
		ln, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("listen loopback: %v", err)
		}
		t.Cleanup(func() { _ = ln.Close() })
		return ln, ln.Addr().(*net.TCPAddr).Port
	}

	// 1) listenLAN("0.0.0.0", port) must reject a port already bound on 127.0.0.1
	//    before attempting wildcard bind (prevents Windows/macOS dual-bind overlap).
	_, occupiedLoopbackPort := occupyLoopback(t)
	if ln, err := listenLAN("0.0.0.0", occupiedLoopbackPort); err == nil {
		_ = ln.Close()
		t.Fatalf("expected listenLAN(0.0.0.0, %d) to fail while 127.0.0.1:%d is occupied", occupiedLoopbackPort, occupiedLoopbackPort)
	}

	// 2) UpdateProfile rejects reserved main service port and other occupied fixed ports
	//    without persisting to friends.json or disrupting the existing LAN listener.
	cfgPath := filepath.Join(t.TempDir(), "friends.json")
	fm, err := NewManager(cfgPath, nil, nil)
	if err != nil {
		t.Fatalf("new manager: %v", err)
	}
	defer fm.Close()

	_, mainPort := occupyLoopback(t)
	fm.SetReservedPorts(mainPort)

	lanOn := true
	portZero := 0
	snapInit, err := fm.UpdateProfile(ctx, nil, nil, nil, nil, &lanOn, &portZero, nil)
	if err != nil || !snapInit.LANListening || snapInit.EffectivePort <= 0 {
		t.Fatalf("init LAN on port 0 failed: snap=%+v err=%v", snapInit, err)
	}
	initialPort := snapInit.EffectivePort

	// Attempting to set lanPort == mainPort must fail cleanly.
	if _, err := fm.UpdateProfile(ctx, nil, nil, nil, nil, nil, &mainPort, nil); err == nil || !strings.Contains(err.Error(), "主服务端口冲突") {
		t.Fatalf("expected reserved main port conflict error, got %v", err)
	}
	snapAfterMain := fm.Snapshot(ctx)
	if snapAfterMain.Profile.LANPort != 0 || !snapAfterMain.LANListening || snapAfterMain.EffectivePort != initialPort {
		t.Fatalf("expected existing listener and config untouched after reserved port rejection: %+v", snapAfterMain)
	}

	// Attempting to set lanPort to another occupied loopback port must also fail cleanly.
	if _, err := fm.UpdateProfile(ctx, nil, nil, nil, nil, nil, &occupiedLoopbackPort, nil); err == nil || !strings.Contains(err.Error(), "已被占用") {
		t.Fatalf("expected occupied port error, got %v", err)
	}
	snapAfterOcc := fm.Snapshot(ctx)
	if snapAfterOcc.Profile.LANPort != 0 || !snapAfterOcc.LANListening || snapAfterOcc.EffectivePort != initialPort {
		t.Fatalf("expected existing listener and config untouched after occupied port rejection: %+v", snapAfterOcc)
	}

	// Out-of-range ports remain rejected.
	negPort := -1
	if _, err := fm.UpdateProfile(ctx, nil, nil, nil, nil, nil, &negPort, nil); err == nil {
		t.Fatalf("expected negative port error")
	}
	overPort := 65536
	if _, err := fm.UpdateProfile(ctx, nil, nil, nil, nil, nil, &overPort, nil); err == nil {
		t.Fatalf("expected port > 65535 error")
	}

	// Setting a valid free fixed port succeeds and switches the active listener.
	freeProbe, freePort := occupyLoopback(t)
	_ = freeProbe.Close()
	snapFixed, err := fm.UpdateProfile(ctx, nil, nil, nil, nil, nil, &freePort, nil)
	if err != nil || !snapFixed.LANListening || snapFixed.Profile.LANPort != freePort || snapFixed.EffectivePort != freePort || snapFixed.LANError != "" {
		t.Fatalf("expected valid fixed port %d to bind cleanly: snap=%+v err=%v", freePort, snapFixed, err)
	}

	// 3) Pre-existing friends.json whose lanPort collides with the reserved main port:
	//    reconcileLANListener must never bind mainPort, must fall back to an ephemeral port,
	//    and must report a clear LANError warning.
	conflictCfg := filepath.Join(t.TempDir(), "friends.json")
	rawState, err := json.Marshal(FileState{
		Profile: ProfileConfig{
			DisplayName: "ConflictHost",
			LANEnabled:  true,
			LANPort:     mainPort,
		},
		Friends: []Friend{},
	})
	if err != nil {
		t.Fatalf("marshal conflict state: %v", err)
	}
	if err := os.WriteFile(conflictCfg, rawState, 0o600); err != nil {
		t.Fatalf("write conflict state: %v", err)
	}
	fmConflict, err := NewManager(conflictCfg, nil, nil)
	if err != nil {
		t.Fatalf("new conflict manager: %v", err)
	}
	defer fmConflict.Close()
	fmConflict.SetReservedPorts(mainPort)
	fmConflict.Start()

	snapConflict := fmConflict.Snapshot(ctx)
	if !snapConflict.LANListening || snapConflict.EffectivePort <= 0 || snapConflict.EffectivePort == mainPort {
		t.Fatalf("expected safe ephemeral fallback port != %d, got %+v", mainPort, snapConflict)
	}
	if !strings.Contains(snapConflict.LANError, "主服务端口冲突") {
		t.Fatalf("expected LANError warning mentioning main port conflict, got %q", snapConflict.LANError)
	}

	// Unrelated profile edit keeps the safe fallback port without flapping or clearing warning.
	newName := "RenamedHost"
	snapRenamed, err := fmConflict.UpdateProfile(ctx, &newName, nil, nil, nil, nil, nil, nil)
	if err != nil {
		t.Fatalf("rename host: %v", err)
	}
	if snapRenamed.EffectivePort != snapConflict.EffectivePort || snapRenamed.LANError == "" {
		t.Fatalf("expected fallback listener and warning preserved on rename: %+v", snapRenamed)
	}

	// Explicitly setting lanPort=0 resolves the conflict and clears LANError.
	snapResolved, err := fmConflict.UpdateProfile(ctx, nil, nil, nil, nil, nil, &portZero, nil)
	if err != nil || !snapResolved.LANListening || snapResolved.Profile.LANPort != 0 || snapResolved.LANError != "" {
		t.Fatalf("expected setting lanPort=0 to clear conflict warning: snap=%+v err=%v", snapResolved, err)
	}
}

// makeTestPNGDataURL encodes a valid 1x1 PNG with an optional tEXt padding chunk so callers
// can construct exact-sized valid raster data URLs for cap and budget tests.
func makeTestPNGDataURL(t *testing.T, extraBytes int) string {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 1, 1))
	img.Set(0, 0, color.RGBA{R: 0x31, G: 0x86, B: 0xFF, A: 0xFF})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	raw := buf.Bytes()
	if extraBytes > 0 {
		// Insert a valid tEXt chunk right before the 12-byte IEND chunk.
		iend := raw[len(raw)-12:]
		head := raw[:len(raw)-12]
		var out bytes.Buffer
		out.Write(head)
		var lenBuf [4]byte
		binary.BigEndian.PutUint32(lenBuf[:], uint32(extraBytes))
		out.Write(lenBuf[:])
		out.WriteString("tEXt")
		out.Write(bytes.Repeat([]byte("x"), extraBytes))
		out.Write([]byte{0, 0, 0, 0}) // CRC placeholder (not validated by container structure check)
		out.Write(iend)
		raw = out.Bytes()
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(raw)
}

func makeTestJPEGDataURL(t *testing.T) string {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 1, 1))
	img.Set(0, 0, color.RGBA{R: 0xD9, G: 0x77, B: 0x57, A: 0xFF})
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 80}); err != nil {
		t.Fatalf("encode jpeg: %v", err)
	}
	return "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
}

func TestSanitizeFriendCatAvatarAndExposedCats(t *testing.T) {
	t.Parallel()
	validPNG := makeTestPNGDataURL(t, 0)
	validJPEG := makeTestJPEGDataURL(t)
	validWebP := "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA="
	oversizedPNG := makeTestPNGDataURL(t, MaxFriendCatAvatarBytes) // encoded > 16 KiB

	cases := []struct {
		name string
		in   string
		want string
	}{
		{"empty", "", ""},
		{"glyph sentinel", "glyph:", "glyph:"},
		{"builtin cat jpg", "/avatars/cats/claude.jpg", "/avatars/cats/claude.jpg"},
		{"builtin family png normalized", "/avatars/family/opus-45.png", "/avatars/family/opus-45.webp"},
		{"emoji preset", "emoji:🐾", "emoji:🐾"},
		{"mono preset", "mono:斑", "mono:斑"},
		{"empty emoji rejected", "emoji:   ", ""},
		{"empty mono rejected", "mono:", ""},
		{"valid png preserved", validPNG, validPNG},
		{"valid jpeg preserved", validJPEG, validJPEG},
		{"valid webp preserved", validWebP, validWebP},
		{"oversized png cleared", oversizedPNG, ""},
		{"truncated png with valid base64 cleared", "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk", ""},
		{"truncated webp cleared", "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA", ""},
		{"fake non-png bytes cleared", "data:image/png;base64," + strings.Repeat("A", 300), ""},
		{"data image svg cleared", "data:image/svg+xml,<svg onload=alert(1)>", ""},
		{"http url cleared", "https://example.com/avatar.png", ""},
		{"javascript uri cleared", "javascript:alert(1)", ""},
		{"path traversal cleared", "/avatars/../etc/passwd", ""},
		{"double slash cleared", "/avatars//cats/claude.jpg", ""},
		{"query string cleared", "/avatars/cats/claude.jpg?v=1", ""},
		{"non avatar root path cleared", "/api/v1/friends", ""},
	}
	for _, tc := range cases {
		if got := sanitizeFriendCatAvatar(tc.in); got != tc.want {
			t.Errorf("%s: sanitizeFriendCatAvatar(%q) = %q, want %q", tc.name, tc.in, got, tc.want)
		}
	}

	// Verify LocalExposedCats preserves valid raster avatars & presets while stripping invalid/oversized ones.
	cfgPath := filepath.Join(t.TempDir(), "friends.json")
	agents := []store.Agent{
		{ID: "custom", Name: "自定义猫", Avatar: validPNG, Available: true},
		{ID: "oversized", Name: "超大图猫", Avatar: oversizedPNG, Available: true},
		{ID: "preset", Name: "预设猫", Avatar: "/avatars/cats/claude.jpg", Available: true},
		{ID: "emoji", Name: "表情猫", Avatar: "emoji:🐱", Available: true},
	}
	fm, err := NewManager(cfgPath, nil, func(context.Context) ([]store.Agent, error) { return agents, nil })
	if err != nil {
		t.Fatalf("new manager: %v", err)
	}
	defer fm.Close()
	exposeAll := []string{"custom", "oversized", "preset", "emoji"}
	defID := "custom"
	if _, err := fm.UpdateProfile(context.Background(), nil, &defID, &exposeAll, nil, nil, nil, nil); err != nil {
		t.Fatalf("update profile: %v", err)
	}
	exposed, _ := fm.LocalExposedCats(context.Background())
	gotByID := map[string]string{}
	for _, c := range exposed {
		gotByID[c.ID] = c.Avatar
	}
	if gotByID["custom"] != validPNG {
		t.Fatalf("expected valid custom data:image avatar preserved in LocalExposedCats, got %q", gotByID["custom"])
	}
	if gotByID["oversized"] != "" {
		t.Fatalf("expected oversized data:image avatar cleared, got len=%d", len(gotByID["oversized"]))
	}
	if gotByID["preset"] != "/avatars/cats/claude.jpg" {
		t.Fatalf("expected builtin avatar preserved, got %q", gotByID["preset"])
	}
	if gotByID["emoji"] != "emoji:🐱" {
		t.Fatalf("expected emoji avatar preserved, got %q", gotByID["emoji"])
	}

	// Verify total roster avatar budget (64 KiB) for both 1:1 and group rosters:
	// 4 x ~15 KiB avatars fit (60 KiB <= 64 KiB), 5th ~15 KiB is cleared, while a tiny valid
	// avatar after it still fits within the remaining budget and presets never consume budget.
	bigAvatar := makeTestPNGDataURL(t, 11*1024) // ~14.8 KiB base64 (< 16 KiB)
	if len(bigAvatar) > MaxFriendCatAvatarBytes || len(bigAvatar) < 14*1024 {
		t.Fatalf("unexpected bigAvatar len=%d", len(bigAvatar))
	}
	roster := sanitizeFriendCats([]FriendCat{
		{ID: "c1", Name: "猫1", Avatar: bigAvatar},
		{ID: "c2", Name: "猫2", Avatar: bigAvatar},
		{ID: "c3", Name: "猫3", Avatar: bigAvatar},
		{ID: "c4", Name: "猫4", Avatar: bigAvatar},
		{ID: "c5", Name: "猫5", Avatar: bigAvatar},
		{ID: "c6", Name: "猫6", Avatar: validPNG},
		{ID: "c7", Name: "猫7", Avatar: "/avatars/cats/claude.jpg"},
	})
	for i := 0; i < 4; i++ {
		if roster[i].Avatar != bigAvatar {
			t.Fatalf("cat %d expected bigAvatar preserved, got len=%d", i+1, len(roster[i].Avatar))
		}
	}
	if roster[4].Avatar != "" {
		t.Fatalf("cat 5 expected cleared after exceeding 64 KiB roster budget, got len=%d", len(roster[4].Avatar))
	}
	if roster[5].Avatar != validPNG {
		t.Fatalf("cat 6 small valid PNG expected preserved in remaining budget, got %q", roster[5].Avatar)
	}
	if roster[6].Avatar != "/avatars/cats/claude.jpg" {
		t.Fatalf("cat 7 preset expected preserved, got %q", roster[6].Avatar)
	}

	groupRoster := sanitizeGroupCats([]store.CatGroupCat{
		{ID: "g1", Name: "群猫1", Avatar: bigAvatar},
		{ID: "g2", Name: "群猫2", Avatar: bigAvatar},
		{ID: "g3", Name: "群猫3", Avatar: bigAvatar},
		{ID: "g4", Name: "群猫4", Avatar: bigAvatar},
		{ID: "g5", Name: "群猫5", Avatar: bigAvatar},
	})
	if groupRoster[3].Avatar != bigAvatar || groupRoster[4].Avatar != "" {
		t.Fatalf("group roster budget mismatch: [3]=%d [4]=%d", len(groupRoster[3].Avatar), len(groupRoster[4].Avatar))
	}

	// Verify per-friend exposed subset applies budget AFTER filtering so cat 5 keeps its avatar
	// when a friend is only exposed to cat 5.
	budgetCfg := filepath.Join(t.TempDir(), "friends-budget.json")
	budgetAgents := []store.Agent{
		{ID: "b1", Name: "B1", Avatar: bigAvatar, Available: true},
		{ID: "b2", Name: "B2", Avatar: bigAvatar, Available: true},
		{ID: "b3", Name: "B3", Avatar: bigAvatar, Available: true},
		{ID: "b4", Name: "B4", Avatar: bigAvatar, Available: true},
		{ID: "b5", Name: "B5", Avatar: bigAvatar, Available: true},
	}
	fmBudget, err := NewManager(budgetCfg, nil, func(context.Context) ([]store.Agent, error) { return budgetAgents, nil })
	if err != nil {
		t.Fatalf("new budget manager: %v", err)
	}
	defer fmBudget.Close()
	allFive := []string{"b1", "b2", "b3", "b4", "b5"}
	defB1 := "b1"
	if _, err := fmBudget.UpdateProfile(context.Background(), nil, &defB1, &allFive, nil, nil, nil, nil); err != nil {
		t.Fatalf("update budget profile: %v", err)
	}
	if err := fmBudget.store.upsertFriend(Friend{
		DeviceID:      "peer-only-b5",
		SignPub:       "pub",
		Name:          "Peer",
		ExposedCatIDs: []string{"b5"},
	}); err != nil {
		t.Fatalf("upsert friend: %v", err)
	}
	peerCats, _ := fmBudget.ExposedCatsForFriend(context.Background(), "peer-only-b5")
	if len(peerCats) != 1 || peerCats[0].ID != "b5" || peerCats[0].Avatar != bigAvatar {
		t.Fatalf("expected per-friend subset to retain b5 avatar, got %+v", peerCats)
	}

	// Verify legacy friends.json on disk with truncated data:image avatar is sanitized on load.
	legacyCfg := filepath.Join(t.TempDir(), "friends.json")
	raw, err := json.Marshal(FileState{
		Profile: ProfileConfig{DisplayName: "Host", LANEnabled: false},
		Friends: []Friend{{
			DeviceID: "dev-peer",
			SignPub:  "pub",
			Name:     "Peer",
			Cats: []FriendCat{
				{ID: "c1", Name: "破图猫", Avatar: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg"},
				{ID: "c2", Name: "正常猫", Avatar: "/avatars/cats/codex.jpg"},
				{ID: "c3", Name: "自定义真图猫", Avatar: validWebP},
			},
		}},
	})
	if err != nil {
		t.Fatalf("marshal legacy state: %v", err)
	}
	if err := os.WriteFile(legacyCfg, raw, 0o600); err != nil {
		t.Fatalf("write legacy state: %v", err)
	}
	fmLegacy, err := NewManager(legacyCfg, nil, nil)
	if err != nil {
		t.Fatalf("load legacy manager: %v", err)
	}
	defer fmLegacy.Close()
	loaded, ok := fmLegacy.GetFriend("dev-peer")
	if !ok || len(loaded.Cats) != 3 {
		t.Fatalf("expected loaded friend with 3 cats, ok=%v friend=%+v", ok, loaded)
	}
	if loaded.Cats[0].Avatar != "" || loaded.Cats[1].Avatar != "/avatars/cats/codex.jpg" || loaded.Cats[2].Avatar != validWebP {
		t.Fatalf("unexpected sanitized avatars on load: %+v", loaded.Cats)
	}
}

func TestSendMessageTransientRelayRetryAndContextCancel(t *testing.T) {
	t.Parallel()
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	rmA, fmA := setupTestHost(t, hubSrv.URL, "政东", false, []store.Agent{{ID: "a1", Name: "斑斑", Available: true}})
	rmB, fmB := setupTestHost(t, hubSrv.URL, "泽丰", false, []store.Agent{{ID: "b1", Name: "砚砚", Available: true}})

	ctx := context.Background()
	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatalf("get card B: %v", err)
	}
	waitConnected(t, rmB)
	waitConnected(t, rmA)
	addRes, err := fmA.AddByInput(ctx, cardB.FriendID, "", "测试")
	if err != nil || addRes.Status != "pending" {
		t.Fatalf("add friend: res=%+v err=%v", addRes, err)
	}
	if _, synced, err := fmB.AcceptRequest(ctx, rmA.Identity().DeviceID(), ""); err != nil || !synced {
		t.Fatalf("accept request: synced=%v err=%v", synced, err)
	}

	var mu sync.Mutex
	var gotTexts []string
	fmB.SetIncomingHandler(func(ctx context.Context, msg IncomingMessage) (IncomingResult, error) {
		mu.Lock()
		gotTexts = append(gotTexts, msg.Text)
		mu.Unlock()
		return IncomingResult{LocalTopicID: "topic-b", LocalAgentID: msg.TargetCatID, TargetCat: msg.TargetCatName}, nil
	})

	// 1) Simulate brief peer WebSocket blip: B drops offline then reconnects during the retry window.
	fmA.sendOfflineRetryDelay = 350 * time.Millisecond
	rmB.Close()
	offDeadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(offDeadline) && hub.OnlineDeviceCount() > 1 {
		time.Sleep(20 * time.Millisecond)
	}
	go func() {
		time.Sleep(120 * time.Millisecond)
		rmB.Start()
	}()

	res, err := fmA.SendMessage(ctx, SendRequest{
		FriendQuery: "泽丰",
		Text:        "瞬断重试测试",
	})
	if err != nil || !res.Delivered || res.Via != ViaRelay {
		t.Fatalf("expected transient relay disconnect to recover on retry, res=%+v err=%v", res, err)
	}
	mu.Lock()
	if len(gotTexts) != 1 || gotTexts[0] != "瞬断重试测试" {
		mu.Unlock()
		t.Fatalf("expected exactly 1 delivered message on B, got %+v", gotTexts)
	}
	mu.Unlock()

	// 2) Respect caller ctx cancellation during offline backoff instead of blocking for the full delay.
	rmB.Close()
	offDeadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(offDeadline) && hub.OnlineDeviceCount() > 1 {
		time.Sleep(20 * time.Millisecond)
	}
	fmA.sendOfflineRetryDelay = 2 * time.Second
	cctx, cancel := context.WithTimeout(ctx, 180*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err = fmA.SendMessage(cctx, SendRequest{
		FriendQuery: "泽丰",
		Text:        "取消上下文测试",
	})
	elapsed := time.Since(start)
	if !errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context cancellation error, got %v", err)
	}
	if elapsed > time.Second {
		t.Fatalf("expected cancellation to abort backoff promptly, took %v", elapsed)
	}
}

func TestSendMessageDirectHumanAndThreadHopReset(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	rmA, fmA := setupTestHost(t, hubSrv.URL, "政东", false, []store.Agent{
		{ID: "banban", Name: "斑斑", DisplayName: "斑斑", Available: true},
	})
	rmB, fmB := setupTestHost(t, hubSrv.URL, "泽丰", false, []store.Agent{
		{ID: "xiaoju", Name: "小橘", DisplayName: "小橘", Available: true},
		{ID: "meiqiu", Name: "煤球", DisplayName: "煤球", Available: true},
	})
	waitConnected(t, rmA)
	waitConnected(t, rmB)

	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatalf("get card B: %v", err)
	}
	if _, err := fmA.AddByInput(ctx, cardB.FriendID, "泽丰", ""); err != nil {
		t.Fatalf("add friend B: %v", err)
	}
	if _, synced, err := fmB.AcceptRequest(ctx, rmA.Identity().DeviceID(), "政东"); err != nil || !synced {
		t.Fatalf("accept request: synced=%v err=%v", synced, err)
	}

	var mu sync.Mutex
	var incomingB []IncomingMessage
	fmB.SetIncomingHandler(func(ctx context.Context, msg IncomingMessage) (IncomingResult, error) {
		mu.Lock()
		incomingB = append(incomingB, msg)
		mu.Unlock()
		return IncomingResult{LocalTopicID: "topic-b", LocalAgentID: msg.TargetCatID, TargetCat: msg.TargetCatName}, nil
	})
	var incomingA []IncomingMessage
	fmA.SetIncomingHandler(func(ctx context.Context, msg IncomingMessage) (IncomingResult, error) {
		mu.Lock()
		incomingA = append(incomingA, msg)
		mu.Unlock()
		return IncomingResult{LocalTopicID: "topic-a", LocalAgentID: msg.TargetCatID, TargetCat: msg.TargetCatName}, nil
	})

	// 1) Human direct-send from A to B's default cat sets FromHuman=true, empty FromCatName, and DirectHuman thread flag.
	res1, err := fmA.SendMessage(ctx, SendRequest{
		FriendQuery:   "泽丰",
		Text:          "帮我查下 8080 端口开着吗",
		LocalTopicID:  "topic-a",
		IsFriendTopic: true,
		DirectHuman:   true,
	})
	if err != nil || !res1.Delivered || res1.ThreadID == "" {
		t.Fatalf("direct human send failed: res=%+v err=%v", res1, err)
	}
	mu.Lock()
	if len(incomingB) != 1 || !incomingB[0].FromHuman || incomingB[0].FromCatName != "" {
		mu.Unlock()
		t.Fatalf("expected B to receive FromHuman=true with empty FromCatName, got %+v", incomingB)
	}
	mu.Unlock()

	// 2) B's cat replies on the same thread -> A receives MatchedDirectHuman=true.
	rep, err := fmB.SendMessage(ctx, SendRequest{
		FriendQuery:   "政东",
		Text:          "开着呢，200 ok",
		ThreadID:      res1.ThreadID,
		LocalTopicID:  "topic-b",
		LocalAgentID:  "xiaoju",
		LocalCatName:  "小橘",
		IsFriendTopic: true,
	})
	if err != nil || !rep.Delivered {
		t.Fatalf("reply from B failed: res=%+v err=%v", rep, err)
	}
	mu.Lock()
	if len(incomingA) != 1 || !incomingA[0].MatchedDirectHuman || incomingA[0].FromHuman {
		mu.Unlock()
		t.Fatalf("expected A to see MatchedDirectHuman=true & FromHuman=false, got %+v", incomingA)
	}
	mu.Unlock()

	// 3) Continued human direct-send on an existing thread still succeeds cleanly.
	_ = fmA.store.saveThread(ThreadRoute{
		ThreadID:       res1.ThreadID,
		FriendDeviceID: rmB.Identity().DeviceID(),
		LocalTopicID:   "topic-a",
		Origin:         false,
		DirectHuman:    true,
	})
	res2, err := fmA.SendMessage(ctx, SendRequest{
		FriendQuery:   "泽丰",
		Text:          "再帮我看眼 Redis 版本",
		ThreadID:      res1.ThreadID,
		LocalTopicID:  "topic-a",
		IsFriendTopic: true,
		DirectHuman:   true,
	})
	if err != nil || !res2.Delivered {
		t.Fatalf("expected human direct-send to reset hop and succeed, res=%+v err=%v", res2, err)
	}

	// 4) Subsequent local-cat relay on the same topic flips DirectHuman back to false.
	res3, err := fmA.SendMessage(ctx, SendRequest{
		FriendQuery:   "泽丰",
		Text:          "斑斑代转一条消息",
		ThreadID:      res1.ThreadID,
		LocalTopicID:  "topic-a",
		LocalAgentID:  "banban",
		LocalCatName:  "斑斑",
		IsFriendTopic: true,
		DirectHuman:   false,
	})
	if err != nil || !res3.Delivered {
		t.Fatalf("agent relay send failed: res=%+v err=%v", res3, err)
	}
	tr, ok := fmA.store.findThread(res1.ThreadID)
	if !ok || tr.DirectHuman {
		t.Fatalf("expected thread DirectHuman=false after local cat takes over, got ok=%v tr=%+v", ok, tr)
	}
}

func TestLANCooldownSkipsDeadDialAndResetsOnProbeOrAddrChange(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	rmA, fmA := setupTestHost(t, hubSrv.URL, "政东", true, []store.Agent{
		{ID: "banban", Name: "斑斑", DisplayName: "斑斑", Available: true},
	})
	rmB, fmB := setupTestHost(t, hubSrv.URL, "泽丰", false, []store.Agent{
		{ID: "xiaoju", Name: "小橘", DisplayName: "小橘", Available: true},
	})
	waitConnected(t, rmA)
	waitConnected(t, rmB)

	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatalf("get card B: %v", err)
	}
	if _, err := fmA.AddByInput(ctx, cardB.FriendID, "泽丰", ""); err != nil {
		t.Fatalf("add friend B: %v", err)
	}
	if _, synced, err := fmB.AcceptRequest(ctx, rmA.Identity().DeviceID(), "政东"); err != nil || !synced {
		t.Fatalf("accept request: synced=%v err=%v", synced, err)
	}

	var lanHits atomic.Int32
	deadLAN := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lanHits.Add(1)
		http.Error(w, "wrong host", http.StatusNotFound)
	}))
	defer deadLAN.Close()
	deadAddr := strings.TrimPrefix(deadLAN.URL, "http://")

	if _, _, err := fmA.store.updateFriendMeta(rmB.Identity().DeviceID(), nil, &[]string{deadAddr}, nil, nil, nil, nil, nil); err != nil {
		t.Fatalf("set manual lan addr: %v", err)
	}

	// 1) First send probes LAN once, falls back to relay, and records cooldown.
	res1, err := fmA.SendMessage(ctx, SendRequest{FriendQuery: "泽丰", Text: "第一句", DirectHuman: true, DirectChat: true})
	if err != nil || !res1.Delivered || res1.Via != ViaRelay {
		t.Fatalf("send 1: res=%+v err=%v", res1, err)
	}
	if got := lanHits.Load(); got != 1 {
		t.Fatalf("expected 1 LAN attempt on first send, got %d", got)
	}

	// 2) Second send with unchanged LAN addresses skips LAN and goes straight to relay.
	res2, err := fmA.SendMessage(ctx, SendRequest{FriendQuery: "泽丰", Text: "第二句", DirectHuman: true, DirectChat: true})
	if err != nil || !res2.Delivered || res2.Via != ViaRelay {
		t.Fatalf("send 2: res=%+v err=%v", res2, err)
	}
	if got := lanHits.Load(); got != 1 {
		t.Fatalf("expected cooldown to skip LAN on second send, got %d hits", got)
	}

	// 3) Explicit Probe clears cooldown and retries LAN.
	if _, err := fmA.Probe(ctx, "泽丰"); err != nil {
		t.Fatalf("probe: %v", err)
	}
	if got := lanHits.Load(); got != 2 {
		t.Fatalf("expected manual Probe to bypass cooldown, got %d hits", got)
	}

	// 4) Changed LAN address invalidates cooldown signature immediately.
	var lanHits2 atomic.Int32
	deadLAN2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lanHits2.Add(1)
		http.Error(w, "wrong host 2", http.StatusNotFound)
	}))
	defer deadLAN2.Close()
	deadAddr2 := strings.TrimPrefix(deadLAN2.URL, "http://")
	if _, _, err := fmA.store.updateFriendMeta(rmB.Identity().DeviceID(), nil, &[]string{deadAddr2}, nil, nil, nil, nil, nil); err != nil {
		t.Fatalf("update manual lan addr: %v", err)
	}
	if _, err := fmA.SendMessage(ctx, SendRequest{FriendQuery: "泽丰", Text: "新地址", DirectHuman: true, DirectChat: true}); err != nil {
		t.Fatalf("send 3: %v", err)
	}
	if got := lanHits2.Load(); got != 1 {
		t.Fatalf("expected new LAN addr to invalidate cooldown, got %d hits", got)
	}
}

func TestRankReachableLANAddrsReturnsPromptlyOnFastPeer(t *testing.T) {
	t.Parallel()
	const fastAddr = "10.0.0.2:18991"
	const slowAddr = "10.0.0.9:18991"

	start := time.Now()
	got := rankReachableLANAddrsWithDial(context.Background(), []string{fastAddr, slowAddr}, func(pctx context.Context, target string) error {
		if target == fastAddr {
			return nil
		}
		<-pctx.Done()
		return pctx.Err()
	})
	elapsed := time.Since(start)
	if len(got) != 1 || got[0] != fastAddr {
		t.Fatalf("expected fast reachable addr %q, got %v", fastAddr, got)
	}
	if elapsed >= lanDialTimeout/2 {
		t.Fatalf("expected rankReachableLANAddrs to return promptly after grace window, took %v", elapsed)
	}
}

func TestLANCooldownClearedWhenPeerRelayOfflineAndLANRestores(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hub := relay.NewHub("", nil, "test-1.0")
	ts := httptest.NewServer(hub.Handler())
	defer ts.Close()

	cats := []store.Agent{{ID: "test", Name: "Test", DisplayName: "Test", Available: true}}
	ra, fmA := setupTestHost(t, ts.URL, "A", true, cats)
	rb, fmB := setupTestHost(t, ts.URL, "B", false, cats)
	waitConnected(t, ra)
	waitConnected(t, rb)

	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatalf("GetCard: %v", err)
	}
	if _, err := fmA.AddByInput(ctx, cardB.FriendID, "B", ""); err != nil {
		t.Fatalf("AddByInput: %v", err)
	}
	if _, _, err := fmB.AcceptRequest(ctx, ra.Identity().DeviceID(), "A"); err != nil {
		t.Fatalf("AcceptRequest: %v", err)
	}
	peerID := rb.Identity().DeviceID()

	// Reserve a loopback port that is initially closed, then point A's friend record at it.
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	addrs := []string{ln.Addr().String()}
	_ = ln.Close()
	if _, _, err := fmA.store.updateFriendMeta(peerID, nil, &addrs, nil, nil, nil, nil, nil); err != nil {
		t.Fatalf("updateFriendMeta: %v", err)
	}

	// Disconnect B from relay so both LAN and relay fail on the first send.
	rb.Close()
	for i := 0; i < 100 && hub.OnlineDeviceCount() != 1; i++ {
		time.Sleep(20 * time.Millisecond)
	}
	fmA.sendOfflineRetryDelay = 10 * time.Millisecond

	resOff, err := fmA.SendMessage(ctx, SendRequest{FriendDeviceID: peerID, Text: "while-offline", DirectHuman: true, DirectChat: true})
	if err == nil || resOff.Delivered {
		t.Fatalf("expected offline failure before LAN restore, got res=%+v err=%v", resOff, err)
	}

	// Restore B's LAN listener on the same address while B remains offline on relay.
	on := true
	state, err := fmB.UpdateProfile(ctx, nil, nil, nil, nil, &on, &port, nil)
	if err != nil || !state.LANListening {
		t.Fatalf("enable LAN on B: state=%+v err=%v", state, err)
	}

	// Send must immediately discover B on LAN without requiring a manual Probe.
	resLAN, err := fmA.SendMessage(ctx, SendRequest{FriendDeviceID: peerID, Text: "after-lan-restore", DirectHuman: true, DirectChat: true})
	if err != nil || !resLAN.Delivered || resLAN.Via != ViaLAN {
		t.Fatalf("expected direct LAN delivery after restore without probe, got res=%+v err=%v", resLAN, err)
	}
}
