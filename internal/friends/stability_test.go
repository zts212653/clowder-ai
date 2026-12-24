package friends

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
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
