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

func newTestRelayManagerForVoucher(t *testing.T, name string) *Manager {
	t.Helper()
	mgr, err := NewManager(filepath.Join(t.TempDir(), "relay.json"), http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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

func TestClientVoucherIssueVerifyAndRejectTampering(t *testing.T) {
	t.Parallel()
	hostA := newTestRelayManagerForVoucher(t, "MacMini")
	hostB := newTestRelayManagerForVoucher(t, "MacAir")
	hostC := newTestRelayManagerForVoucher(t, "Stranger")

	// Link hostA <-> hostB as same-sovereignty owned nodes.
	if _, err := hostA.UpsertNode(OwnedNode{
		DeviceID: hostB.Identity().DeviceID(),
		SignPub:  B64U(hostB.Identity().PublicBytes()),
		Name:     "MacAir",
	}); err != nil {
		t.Fatalf("hostA UpsertNode: %v", err)
	}
	if _, err := hostB.UpsertNode(OwnedNode{
		DeviceID: hostA.Identity().DeviceID(),
		SignPub:  B64U(hostA.Identity().PublicBytes()),
		Name:     "MacMini",
	}); err != nil {
		t.Fatalf("hostB UpsertNode: %v", err)
	}

	// Pair phone with hostA only.
	phoneKey, err := GenerateIdentityKey()
	if err != nil {
		t.Fatalf("GenerateIdentityKey phone: %v", err)
	}
	phoneID := phoneKey.DeviceID()
	phonePub := B64U(phoneKey.PublicBytes())
	if _, err := hostA.CreatePairing(); err != nil {
		t.Fatalf("CreatePairing hostA: %v", err)
	}
	t1 := BuildHandshakeInitTranscript(hostA.Identity().DeviceID(), phoneID, "eph", "nonce")
	proof := ComputePairProof(hostA.store.ticket.secret, t1)
	if newly, err := hostA.store.AuthenticateClient(phoneID, phonePub, "OnePlus", "mobile", t1, proof); err != nil || !newly {
		t.Fatalf("pair phone with hostA failed: newly=%v err=%v", newly, err)
	}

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

	// Tampered target, client, expiry, or untrusted hostC must be rejected.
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
	newly, err := hostB.store.AuthenticateClientWithVoucher(hostB.Identity().DeviceID(), phoneID, phonePub, "OnePlus", "mobile", &voucher)
	if err != nil || !newly {
		t.Fatalf("hostB AuthenticateClientWithVoucher failed: newly=%v err=%v", newly, err)
	}
	if newly2, err := hostB.store.AuthenticateClient(phoneID, phonePub, "OnePlus", "mobile", t1, nil); err != nil || newly2 {
		t.Fatalf("subsequent voucherless auth failed: newly=%v err=%v", newly2, err)
	}
}

func TestDirectTunnelHandshakeWithClientVoucherEndToEnd(t *testing.T) {
	t.Parallel()
	hostA := newTestRelayManagerForVoucher(t, "MacMini")
	hostB := newTestRelayManagerForVoucher(t, "MacAir")

	if _, err := hostA.UpsertNode(OwnedNode{
		DeviceID: hostB.Identity().DeviceID(),
		SignPub:  B64U(hostB.Identity().PublicBytes()),
		Name:     "MacAir",
	}); err != nil {
		t.Fatalf("hostA UpsertNode: %v", err)
	}
	if _, err := hostB.UpsertNode(OwnedNode{
		DeviceID: hostA.Identity().DeviceID(),
		SignPub:  B64U(hostA.Identity().PublicBytes()),
		Name:     "MacMini",
	}); err != nil {
		t.Fatalf("hostB UpsertNode: %v", err)
	}

	phoneKey, err := GenerateIdentityKey()
	if err != nil {
		t.Fatalf("GenerateIdentityKey phone: %v", err)
	}
	phoneID := phoneKey.DeviceID()
	phonePub := B64U(phoneKey.PublicBytes())
	if _, err := hostA.CreatePairing(); err != nil {
		t.Fatalf("CreatePairing hostA: %v", err)
	}
	t1A := BuildHandshakeInitTranscript(hostA.Identity().DeviceID(), phoneID, "eph", "nonce")
	if _, err := hostA.store.AuthenticateClient(phoneID, phonePub, "OnePlus", "mobile", t1A, ComputePairProof(hostA.store.ticket.secret, t1A)); err != nil {
		t.Fatalf("pair phone with hostA: %v", err)
	}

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
