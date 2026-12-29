package relay

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func newTestRelayManagerAt(t *testing.T, cfgPath, name string) *Manager {
	t.Helper()
	mgr, err := NewManager(cfgPath, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}), "2.1.3-test")
	if err != nil {
		t.Fatalf("NewManager(%s): %v", name, err)
	}
	t.Cleanup(func() { mgr.Close() })
	en := true
	if _, err := mgr.UpdateConfig(&en, nil, nil, &name); err != nil {
		t.Fatalf("UpdateConfig(%s): %v", name, err)
	}
	return mgr
}

func newTestRelayManagerForVoucher(t *testing.T, name string) *Manager {
	t.Helper()
	return newTestRelayManagerAt(t, filepath.Join(t.TempDir(), "relay.json"), name)
}

func linkTestOwnedNodes(t *testing.T, a, b *Manager, nameA, nameB string) {
	t.Helper()
	if _, err := a.UpsertNode(OwnedNode{DeviceID: b.Identity().DeviceID(), SignPub: B64U(b.Identity().PublicBytes()), Name: nameB}); err != nil {
		t.Fatalf("UpsertNode %s->%s: %v", nameA, nameB, err)
	}
	if _, err := b.UpsertNode(OwnedNode{DeviceID: a.Identity().DeviceID(), SignPub: B64U(a.Identity().PublicBytes()), Name: nameA}); err != nil {
		t.Fatalf("UpsertNode %s->%s: %v", nameB, nameA, err)
	}
}

func pairTestClientWithQR(t *testing.T, host *Manager, key *IdentityKey, name, kind string) (string, string) {
	t.Helper()
	if key == nil {
		var err error
		if key, err = GenerateIdentityKey(); err != nil {
			t.Fatalf("GenerateIdentityKey: %v", err)
		}
	}
	cid, pub := key.DeviceID(), B64U(key.PublicBytes())
	if _, err := host.CreatePairing(); err != nil {
		t.Fatalf("CreatePairing: %v", err)
	}
	t1 := BuildHandshakeInitTranscript(host.Identity().DeviceID(), cid, "eph", "nonce")
	if newly, err := host.store.AuthenticateClient(cid, pub, name, kind, t1, ComputePairProof(host.store.ticket.secret, t1)); err != nil || !newly {
		t.Fatalf("AuthenticateClient(%s): newly=%v err=%v", name, newly, err)
	}
	return cid, pub
}

func TestClientVoucherIssueVerifyAndRejectTampering(t *testing.T) {
	t.Parallel()
	hostA := newTestRelayManagerForVoucher(t, "MacMini")
	hostB := newTestRelayManagerForVoucher(t, "MacAir")
	hostC := newTestRelayManagerForVoucher(t, "Stranger")
	linkTestOwnedNodes(t, hostA, hostB, "MacMini", "MacAir")
	phoneID, phonePub := pairTestClientWithQR(t, hostA, nil, "OnePlus", "mobile")

	// Unknown target or unknown caller must fail closed.
	if _, err := hostA.IssueClientVoucher(hostC.Identity().DeviceID(), phoneID); err == nil {
		t.Fatal("expected ErrNodeNotFound for unlinked target hostC")
	}
	if _, err := hostA.IssueClientVoucher(hostB.Identity().DeviceID(), "unknown-client"); err == nil {
		t.Fatal("expected ErrClientNotFound for unknown caller")
	}

	// Valid voucher issued by hostA for hostB.
	voucher, err := hostA.IssueClientVoucher(hostB.Identity().DeviceID(), phoneID)
	if err != nil {
		t.Fatalf("IssueClientVoucher: %v", err)
	}

	// Tampered target, expired voucher, or untrusted hostC must be rejected.
	badTarget := voucher
	badTarget.TargetDeviceID = hostC.Identity().DeviceID()
	if _, err := hostB.store.AuthenticateClientWithVoucher(hostB.Identity().DeviceID(), phoneID, phonePub, "OnePlus", "mobile", &badTarget); err == nil {
		t.Fatal("expected tampered target voucher rejection")
	}
	expired := voucher
	expired.ExpiresAt = time.Now().UTC().Add(-time.Minute).Unix()
	if _, err := hostB.store.AuthenticateClientWithVoucher(hostB.Identity().DeviceID(), phoneID, phonePub, "OnePlus", "mobile", &expired); err == nil {
		t.Fatal("expected expired voucher rejection")
	}
	if _, err := hostC.store.AuthenticateClientWithVoucher(hostC.Identity().DeviceID(), phoneID, phonePub, "OnePlus", "mobile", &voucher); err == nil {
		t.Fatal("expected unlinked hostC to reject voucher")
	}

	// hostB accepts valid voucher from hostA, persists phone into Clients[], and subsequent auth needs no voucher.
	if newly, err := hostB.store.AuthenticateClientWithVoucher(hostB.Identity().DeviceID(), phoneID, phonePub, "OnePlus", "mobile", &voucher); err != nil || !newly {
		t.Fatalf("hostB AuthenticateClientWithVoucher failed: newly=%v err=%v", newly, err)
	}
	t1 := BuildHandshakeInitTranscript(hostB.Identity().DeviceID(), phoneID, "eph", "nonce")
	if newly2, err := hostB.store.AuthenticateClient(phoneID, phonePub, "OnePlus", "mobile", t1, nil); err != nil || newly2 {
		t.Fatalf("subsequent voucherless auth failed: newly=%v err=%v", newly2, err)
	}
}

func TestDirectTunnelHandshakeWithClientVoucherEndToEnd(t *testing.T) {
	t.Parallel()
	hostA := newTestRelayManagerForVoucher(t, "MacMini")
	hostB := newTestRelayManagerForVoucher(t, "MacAir")
	linkTestOwnedNodes(t, hostA, hostB, "MacMini", "MacAir")
	phoneKey, err := GenerateIdentityKey()
	if err != nil {
		t.Fatalf("GenerateIdentityKey phone: %v", err)
	}
	phoneID, phonePub := pairTestClientWithQR(t, hostA, phoneKey, "OnePlus", "mobile")

	voucher, err := hostA.IssueClientVoucher(hostB.Identity().DeviceID(), phoneID)
	if err != nil {
		t.Fatalf("IssueClientVoucher: %v", err)
	}

	// Start hostB direct LAN tunnel listener and connect with voucher over real WebSocket.
	srv := httptest.NewServer(http.HandlerFunc(hostB.ServeDirectTunnel))
	t.Cleanup(srv.Close)
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial hostB: %v", err)
	}
	defer conn.CloseNow()

	eph, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("eph keygen: %v", err)
	}
	nonce, _ := RandomBytes(16)
	ephB64 := B64U(eph.PublicKey().Bytes())
	nonceB64 := B64U(nonce)
	t1B := BuildHandshakeInitTranscript(hostB.Identity().DeviceID(), phoneID, ephB64, nonceB64)
	sig, err := phoneKey.Sign(t1B)
	if err != nil {
		t.Fatalf("phone sign: %v", err)
	}
	initRaw, _ := json.Marshal(HandshakeInit{
		ClientID:      phoneID,
		ClientSignPub: phonePub,
		ClientEphPub:  ephB64,
		ClientNonce:   nonceB64,
		ClientName:    "OnePlus",
		ClientKind:    "mobile",
		Voucher:       &voucher,
		Sig:           B64U(sig),
	})
	if err := writeEnvelope(ctx, conn, &sync.Mutex{}, Envelope{
		Op:        "hs_init",
		DeviceID:  hostB.Identity().DeviceID(),
		SessionID: "sess_voucher_1",
		Payload:   initRaw,
	}); err != nil {
		t.Fatalf("send hs_init: %v", err)
	}
	respEnv, err := readEnvelope(ctx, conn)
	if err != nil {
		t.Fatalf("read hs_resp: %v", err)
	}
	if respEnv.Op != "hs_resp" {
		t.Fatalf("expected hs_resp, got op=%s error=%s", respEnv.Op, respEnv.Error)
	}
	var resp HandshakeResp
	if err := json.Unmarshal(respEnv.Payload, &resp); err != nil || !resp.Paired {
		t.Fatalf("expected paired=true HandshakeResp, got %+v err=%v", resp, err)
	}
}

func TestClientVoucherRevocationBlocksReplayAndCrossHostResurrection(t *testing.T) {
	t.Parallel()
	cfgPathB := filepath.Join(t.TempDir(), "relay-b.json")
	hostA := newTestRelayManagerForVoucher(t, "MacMini")
	hostB := newTestRelayManagerAt(t, cfgPathB, "MacAir")
	linkTestOwnedNodes(t, hostA, hostB, "MacMini", "MacAir")
	phoneKey, err := GenerateIdentityKey()
	if err != nil {
		t.Fatalf("GenerateIdentityKey: %v", err)
	}
	phoneID, phonePub := pairTestClientWithQR(t, hostA, phoneKey, "Phone", "mobile")

	// 1. Pair via voucher1; immediate replay of the same voucher must be rejected.
	v1, err := hostA.IssueClientVoucher(hostB.Identity().DeviceID(), phoneID)
	if err != nil {
		t.Fatalf("IssueClientVoucher v1: %v", err)
	}
	if newly, err := hostB.store.AuthenticateClientWithVoucher(hostB.Identity().DeviceID(), phoneID, phonePub, "Phone", "mobile", &v1); err != nil || !newly {
		t.Fatalf("first voucher auth failed: newly=%v err=%v", newly, err)
	}
	if _, err := hostB.store.AuthenticateClientWithVoucher(hostB.Identity().DeviceID(), phoneID, phonePub, "Phone", "mobile", &v1); err == nil {
		t.Fatal("expected single-use voucher replay rejection")
	}

	// 2. Local revocation blocks cached v1, fresh v2 from peer hostA, and returns client_revoked.
	if err := hostB.RevokeClient(phoneID); err != nil {
		t.Fatalf("RevokeClient hostB: %v", err)
	}
	t1 := BuildHandshakeInitTranscript(hostB.Identity().DeviceID(), phoneID, "eph", "nonce")
	if _, err := hostB.store.AuthenticateClient(phoneID, phonePub, "Phone", "mobile", t1, nil); err == nil || err.Error() != "client_revoked" {
		t.Fatalf("expected client_revoked after revocation, got %v", err)
	}
	if _, err := hostB.store.AuthenticateClientWithVoucher(hostB.Identity().DeviceID(), phoneID, phonePub, "Phone", "mobile", &v1); err == nil {
		t.Fatal("expected cached voucher replay blocked after revocation")
	}
	v2, err := hostA.IssueClientVoucher(hostB.Identity().DeviceID(), phoneID)
	if err != nil {
		t.Fatalf("IssueClientVoucher v2: %v", err)
	}
	if _, err := hostB.store.AuthenticateClientWithVoucher(hostB.Identity().DeviceID(), phoneID, phonePub, "Phone", "mobile", &v2); err == nil {
		t.Fatal("expected fresh peer voucher blocked after local revocation")
	}

	// 3. Revocation barrier survives daemon restart; explicit local QR re-pairing clears it.
	hostB.Close()
	hostB2 := newTestRelayManagerAt(t, cfgPathB, "MacAir")
	if _, err := hostB2.store.AuthenticateClientWithVoucher(hostB2.Identity().DeviceID(), phoneID, phonePub, "Phone", "mobile", &v2); err == nil {
		t.Fatal("expected revocation barrier to survive reload")
	}
	pairTestClientWithQR(t, hostB2, phoneKey, "Phone", "mobile")
}

func TestClientVoucherBlocksDesktopPivotAndKindSpoofing(t *testing.T) {
	t.Parallel()
	hostA := newTestRelayManagerForVoucher(t, "DesktopA")
	hostB := newTestRelayManagerForVoucher(t, "DesktopB")
	hostC := newTestRelayManagerForVoucher(t, "DesktopC")
	linkTestOwnedNodes(t, hostB, hostC, "DesktopB", "DesktopC")

	// Pair A -> B as an owned desktop node (A is NOT paired with C).
	if _, err := hostB.CreatePairing(); err != nil {
		t.Fatalf("hostB CreatePairing: %v", err)
	}
	pairT := BuildNodePairTranscript(hostB.Identity().DeviceID(), hostA.Identity().DeviceID(), "req1")
	if _, _, err := hostB.AuthenticateNodePair(
		OwnedNode{DeviceID: hostA.Identity().DeviceID(), SignPub: B64U(hostA.Identity().PublicBytes()), Name: "DesktopA"},
		&PairedClient{ClientID: hostA.Identity().DeviceID(), SignPub: B64U(hostA.Identity().PublicBytes()), Name: "DesktopA", ClientKind: "desktop"},
		pairT, ComputePairProof(hostB.store.ticket.secret, pairT),
	); err != nil {
		t.Fatalf("AuthenticateNodePair A->B: %v", err)
	}

	// Neither a peer desktop node nor a standalone desktop client may obtain vouchers for C.
	if _, err := hostB.IssueClientVoucher(hostC.Identity().DeviceID(), hostA.Identity().DeviceID()); err == nil {
		t.Fatal("expected IssueClientVoucher to reject desktop node caller")
	}
	deskID, _ := pairTestClientWithQR(t, hostB, nil, "DeskBrowser", "desktop")
	if _, err := hostB.IssueClientVoucher(hostC.Identity().DeviceID(), deskID); err == nil {
		t.Fatal("expected IssueClientVoucher to reject desktop clientKind caller")
	}

	// Mobile voucher rejects unsigned wire clientKind spoofing and persists signed kind ("mobile").
	phoneID, phonePub := pairTestClientWithQR(t, hostB, nil, "Phone", "mobile")
	voucher, err := hostB.IssueClientVoucher(hostC.Identity().DeviceID(), phoneID)
	if err != nil {
		t.Fatalf("IssueClientVoucher mobile: %v", err)
	}
	if _, err := hostC.store.AuthenticateClientWithVoucher(hostC.Identity().DeviceID(), phoneID, phonePub, "Phone", "desktop", &voucher); err == nil {
		t.Fatal("expected AuthenticateClientWithVoucher to reject mismatched/desktop wire clientKind")
	}
	if newly, err := hostC.store.AuthenticateClientWithVoucher(hostC.Identity().DeviceID(), phoneID, phonePub, "Phone", "", &voucher); err != nil || !newly {
		t.Fatalf("expected valid mobile voucher acceptance: newly=%v err=%v", newly, err)
	}
	cfgC, _ := hostC.store.snapshot()
	if len(cfgC.Clients) != 1 || cfgC.Clients[0].ClientKind != "mobile" {
		t.Fatalf("expected persisted clientKind=mobile, got %+v", cfgC.Clients)
	}
}
