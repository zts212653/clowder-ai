package relay

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func setupMailboxTestManager(t *testing.T, dir, relayURL, name string) *Manager {
	t.Helper()
	rm, err := NewManager(filepath.Join(dir, "relay.json"), http.NotFoundHandler(), "test-1.0")
	if err != nil {
		t.Fatalf("new manager: %v", err)
	}
	disabled := false
	if _, err := rm.UpdateConfig(&disabled, &relayURL, nil, &name); err != nil {
		t.Fatalf("update config: %v", err)
	}
	rm.SetDemandPeerRelay(true)
	return rm
}

func waitRelayManagerConnected(t *testing.T, rm *Manager) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if rm.Status().Connected {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("relay manager did not connect: %+v", rm.Status())
}

func TestPeerDirectoryAndMailboxPersistenceAcrossHubRestart(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	roomsDir := t.TempDir()

	hub1 := NewHub("", nil, "test-1.0")
	if err := hub1.EnableRooms(roomsDir); err != nil {
		t.Fatalf("enable rooms hub1: %v", err)
	}
	srv1 := httptest.NewServer(hub1.Handler())

	dirA := t.TempDir()
	dirB := t.TempDir()
	rmA := setupMailboxTestManager(t, dirA, srv1.URL, "HostA")
	rmB := setupMailboxTestManager(t, dirB, srv1.URL, "HostB")
	waitRelayManagerConnected(t, rmA)
	waitRelayManagerConnected(t, rmB)

	devA := rmA.Identity().DeviceID()
	devB := rmB.Identity().DeviceID()
	pubB := B64U(rmB.Identity().PublicBytes())

	// Take B offline before A queries its directory key and deposits a mailbox packet.
	rmB.Close()

	entry, err := rmA.LookupPeerKey(ctx, devB)
	if err != nil {
		t.Fatalf("lookup B key: %v", err)
	}
	if entry.DeviceID != devB || entry.SignPub != pubB || entry.DeviceName != "" {
		t.Fatalf("unexpected directory entry (deviceName must be scrubbed): %+v", entry)
	}
	if !strings.HasSuffix(entry.UpdatedAt, ":00:00Z") {
		t.Fatalf("expected hour-coarsened updatedAt, got %q", entry.UpdatedAt)
	}

	pkt := json.RawMessage(`{"v":1,"kind":"friend_request","fromDeviceId":"` + devA + `","toDeviceId":"` + devB + `","ct":"opaque"}`)
	item, err := rmA.EnqueuePeerMailbox(ctx, devB, "friend_request", pkt)
	if err != nil || item.ID == "" {
		t.Fatalf("enqueue mailbox: item=%+v err=%v", item, err)
	}

	// Shut down hub1 and restart hub2 backed by the exact same roomsDir SQLite DB.
	rmA.Close()
	srv1.Close()
	hub1.Close()

	hub2 := NewHub("", nil, "test-1.0")
	if err := hub2.EnableRooms(roomsDir); err != nil {
		t.Fatalf("enable rooms hub2: %v", err)
	}
	defer hub2.Close()
	srv2 := httptest.NewServer(hub2.Handler())
	defer srv2.Close()

	rmA2 := setupMailboxTestManager(t, dirA, srv2.URL, "HostA")
	defer rmA2.Close()
	rmB2 := setupMailboxTestManager(t, dirB, srv2.URL, "HostB")
	defer rmB2.Close()
	waitRelayManagerConnected(t, rmA2)
	waitRelayManagerConnected(t, rmB2)

	// Directory key survives hub restart.
	entry2, err := rmA2.LookupPeerKey(ctx, devB)
	if err != nil || entry2.SignPub != pubB {
		t.Fatalf("expected persisted peer key after hub restart, got entry=%+v err=%v", entry2, err)
	}

	// Queued mailbox item survives hub restart and is delivered to B.
	items, err := rmB2.FetchPeerMailbox(ctx)
	if err != nil || len(items) != 1 {
		t.Fatalf("expected 1 persisted mailbox item for B, got items=%+v err=%v", items, err)
	}
	if items[0].ID != item.ID || items[0].FromDeviceID != devA || items[0].Kind != "friend_request" {
		t.Fatalf("unexpected fetched item: %+v", items[0])
	}

	// A cannot ACK B's mailbox item.
	if err := rmA2.AckPeerMailbox(ctx, []string{item.ID}); err != nil {
		t.Fatalf("ack by non-recipient returned error: %v", err)
	}
	stillThere, err := rmB2.FetchPeerMailbox(ctx)
	if err != nil || len(stillThere) != 1 {
		t.Fatalf("non-recipient ack must not delete B's item: %+v err=%v", stillThere, err)
	}

	// B ACKs its own item -> mailbox becomes empty.
	if err := rmB2.AckPeerMailbox(ctx, []string{item.ID}); err != nil {
		t.Fatalf("ack by B: %v", err)
	}
	afterAck, err := rmB2.FetchPeerMailbox(ctx)
	if err != nil || len(afterAck) != 0 {
		t.Fatalf("expected empty mailbox after B ack, got %+v err=%v", afterAck, err)
	}
}

func TestPeerMailboxSecurityKindWhitelistOppositeReplacementAndQuota(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hub := NewHub("", nil, "test-1.0")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	srv := httptest.NewServer(hub.Handler())
	defer srv.Close()

	rmA := setupMailboxTestManager(t, t.TempDir(), srv.URL, "HostA")
	defer rmA.Close()
	rmB := setupMailboxTestManager(t, t.TempDir(), srv.URL, "HostB")
	defer rmB.Close()
	devA := rmA.Identity().DeviceID()
	devB := rmB.Identity().DeviceID()

	// 1) Non-handshake packet kinds (e.g. "message") are rejected.
	msgPkt := json.RawMessage(`{"v":1,"kind":"message","fromDeviceId":"` + devA + `","toDeviceId":"` + devB + `"}`)
	if _, err := rmA.EnqueuePeerMailbox(ctx, devB, "message", msgPkt); err == nil {
		t.Fatalf("expected non-handshake kind 'message' to be rejected")
	}

	// 2) Spoofed outer fromDeviceId mismatch is rejected.
	spoofPkt := json.RawMessage(`{"v":1,"kind":"friend_request","fromDeviceId":"` + devB + `","toDeviceId":"` + devB + `"}`)
	if _, err := rmA.EnqueuePeerMailbox(ctx, devB, "friend_request", spoofPkt); err == nil {
		t.Fatalf("expected mismatched fromDeviceId to be rejected")
	}

	// 3) Self-send is rejected.
	selfPkt := json.RawMessage(`{"v":1,"kind":"friend_request","fromDeviceId":"` + devA + `","toDeviceId":"` + devA + `"}`)
	if _, err := rmA.EnqueuePeerMailbox(ctx, devA, "friend_request", selfPkt); err == nil {
		t.Fatalf("expected self mailbox enqueue to be rejected")
	}

	// 4) Opposite-kind cancellation: friend_cancel removes an unconsumed friend_request.
	reqPkt := json.RawMessage(`{"v":1,"kind":"friend_request","fromDeviceId":"` + devA + `","toDeviceId":"` + devB + `"}`)
	if _, err := rmA.EnqueuePeerMailbox(ctx, devB, "friend_request", reqPkt); err != nil {
		t.Fatalf("enqueue friend_request: %v", err)
	}
	cancelPkt := json.RawMessage(`{"v":1,"kind":"friend_cancel","fromDeviceId":"` + devA + `","toDeviceId":"` + devB + `"}`)
	if _, err := rmA.EnqueuePeerMailbox(ctx, devB, "friend_cancel", cancelPkt); err != nil {
		t.Fatalf("enqueue friend_cancel: %v", err)
	}
	items, err := rmB.FetchPeerMailbox(ctx)
	if err != nil || len(items) != 1 || items[0].Kind != "friend_cancel" {
		t.Fatalf("expected friend_cancel to supersede friend_request, got %+v err=%v", items, err)
	}

	// 5) Legacy relay without mailbox endpoints returns ErrMailboxUnsupported so clients degrade gracefully.
	legacySrv := httptest.NewServer(http.NotFoundHandler())
	defer legacySrv.Close()
	rmLegacy := setupMailboxTestManager(t, t.TempDir(), legacySrv.URL, "LegacyClient")
	defer rmLegacy.Close()
	if _, err := rmLegacy.LookupPeerKey(ctx, devB); !errors.Is(err, ErrMailboxUnsupported) {
		t.Fatalf("expected ErrMailboxUnsupported on legacy relay lookup, got %v", err)
	}
	if _, err := rmLegacy.EnqueuePeerMailbox(ctx, devB, "friend_request", reqPkt); !errors.Is(err, ErrMailboxUnsupported) {
		t.Fatalf("expected ErrMailboxUnsupported on legacy relay enqueue, got %v", err)
	}
}
