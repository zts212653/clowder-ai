package relay

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/coder/websocket"
)

func TestDirectLANTunnelEndToEndAndRevocation(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	localMux := http.NewServeMux()
	entered, canceled, release := make(chan struct{}, 2), make(chan struct{}, 2), make(chan struct{})
	slow := func(w http.ResponseWriter, r *http.Request) {
		entered <- struct{}{}
		<-r.Context().Done()
		canceled <- struct{}{}
		select {
		case <-release:
		case <-ctx.Done():
		}
	}
	localMux.HandleFunc("GET /api/v1/events", slow)
	localMux.HandleFunc("GET /api/v1/topics", slow)
	localMux.HandleFunc("GET /api/v1/health", func(w http.ResponseWriter, r *http.Request) {
		if !IsRemoteTunnel(r.Context()) {
			http.Error(w, "missing remote tunnel ctx", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"via":"lan-direct"}`))
	})
	localMux.HandleFunc("POST /api/v1/devices/pair", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"should":"never-run"}`))
	})

	mgr, err := NewManager(filepath.Join(t.TempDir(), "relay.json"), localMux, "test-2.1")
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	lanSrv := httptest.NewServer(http.HandlerFunc(mgr.ServeDirectTunnel))
	defer lanSrv.Close()
	defer mgr.Close()
	wsURL := "ws" + strings.TrimPrefix(lanSrv.URL, "http")

	if _, resp, err := websocket.Dial(ctx, wsURL, nil); err == nil || (resp != nil && resp.StatusCode != http.StatusForbidden) {
		t.Fatalf("expected 403 when remote access disabled, err=%v resp=%v", err, resp)
	}

	// Enable remote access and create a pairing ticket embedding LAN addr.
	on := true
	urlStr := "http://127.0.0.1:1"
	name := "Mac Mini"
	mgr.SetLANAddrsProvider(nil, func() []string { return []string{"192.168.1.9:18991"} })
	if _, err := mgr.UpdateConfig(&on, &urlStr, nil, &name); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	pair, err := mgr.CreatePairing()
	if err != nil {
		t.Fatalf("CreatePairing: %v", err)
	}
	rawFrag := strings.SplitN(pair.URL, "#pair=", 2)[1]
	dec, err := DecodeB64U(rawFrag)
	if err != nil {
		t.Fatalf("decode pair fragment: %v", err)
	}
	var payload PairingPayload
	if err := json.Unmarshal(dec, &payload); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if len(payload.LANAddrs) != 1 || payload.LANAddrs[0] != "192.168.1.9:18991" {
		t.Fatalf("expected embedded LANAddrs in pairing payload, got %+v", payload.LANAddrs)
	}

	// Simulate desktop browser connecting over direct LAN WebSocket and completing E2EE handshake.
	clientIDKey, err := GenerateIdentityKey()
	if err != nil {
		t.Fatalf("client keygen: %v", err)
	}
	clientEph, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("client eph: %v", err)
	}
	clientNonce, _ := RandomBytes(16)
	clientID := clientIDKey.DeviceID()
	t1 := BuildHandshakeInitTranscript(payload.DeviceID, clientID, B64U(clientEph.PublicKey().Bytes()), B64U(clientNonce))
	sig, err := clientIDKey.Sign(t1)
	if err != nil {
		t.Fatalf("sign t1: %v", err)
	}
	secretRaw, _ := DecodeB64U(payload.PairSecret)
	proof := ComputePairProof(secretRaw, t1)
	initRaw, _ := json.Marshal(HandshakeInit{
		ClientID:      clientID,
		ClientSignPub: B64U(clientIDKey.PublicBytes()),
		ClientEphPub:  B64U(clientEph.PublicKey().Bytes()),
		ClientNonce:   B64U(clientNonce),
		ClientName:    "fnos-win11",
		ClientKind:    "desktop",
		PairProof:     B64U(proof),
		Sig:           B64U(sig),
	})

	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial direct LAN tunnel: %v", err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "")

	sessID := "lan_s1"
	reqBytes, _ := json.Marshal(Envelope{Op: "hs_init", DeviceID: payload.DeviceID, SessionID: sessID, Payload: initRaw})
	if err := conn.Write(ctx, websocket.MessageText, reqBytes); err != nil {
		t.Fatalf("write hs_init: %v", err)
	}
	_, respMsg, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("read hs_resp: %v", err)
	}
	var respEnv Envelope
	if err := json.Unmarshal(respMsg, &respEnv); err != nil || respEnv.Op != "hs_resp" {
		t.Fatalf("unexpected hs_resp: %s", string(respMsg))
	}
	var hsResp HandshakeResp
	if err := json.Unmarshal(respEnv.Payload, &hsResp); err != nil || !hsResp.Paired {
		t.Fatalf("unexpected HandshakeResp: %+v", hsResp)
	}
	daemonEphRaw, _ := DecodeB64U(hsResp.DaemonEphPub)
	t2 := BuildHandshakeRespTranscript(payload.DeviceID, clientID, B64U(clientEph.PublicKey().Bytes()), B64U(clientNonce), hsResp.DaemonEphPub, hsResp.DaemonNonce)
	cipherObj, err := DeriveSessionCipher(sessID, clientEph, daemonEphRaw, t2, false)
	if err != nil {
		t.Fatalf("DeriveSessionCipher: %v", err)
	}

	writeFrame := func(tf TunnelFrame) {
		t.Helper()
		pt, _ := json.Marshal(tf)
		seq, ct := cipherObj.Seal(pt)
		wire, _ := json.Marshal(Envelope{Op: "frame", SessionID: sessID, Seq: seq, Ct: base64.StdEncoding.EncodeToString(ct)})
		if err := conn.Write(ctx, websocket.MessageText, wire); err != nil {
			t.Fatalf("write frame: %v", err)
		}
	}
	sendReq := func(method, path string) TunnelFrame {
		t.Helper()
		writeFrame(TunnelFrame{Type: "http_req", ID: "r1", Method: method, Path: path})
		_, raw, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("read frame: %v", err)
		}
		var env Envelope
		if err := json.Unmarshal(raw, &env); err != nil || env.Op != "frame" {
			t.Fatalf("unexpected frame envelope: %s", string(raw))
		}
		ctBytes, _ := base64.StdEncoding.DecodeString(env.Ct)
		decPt, err := cipherObj.Open(env.Seq, ctBytes)
		if err != nil {
			t.Fatalf("open frame: %v", err)
		}
		var tf TunnelFrame
		if err := json.Unmarshal(decPt, &tf); err != nil {
			t.Fatalf("unmarshal tunnel frame: %v", err)
		}
		return tf
	}

	// 1) Allowed route works end-to-end with WithRemoteTunnel(ctx).
	okRes := sendReq("GET", "/api/v1/health")
	if okRes.Status != http.StatusOK {
		t.Fatalf("expected 200 for /api/v1/health, got %+v", okRes)
	}

	// 2) Local-only route MUST still be blocked with 403 over direct LAN tunnel.
	blockedRes := sendReq("POST", "/api/v1/devices/pair")
	if blockedRes.Status != http.StatusForbidden {
		t.Fatalf("expected 403 for local-only route over direct LAN tunnel, got %+v", blockedRes)
	}

	// Upgrade an existing desktop grant, then remove the node during HTTP and SSE.
	peer, _ := GenerateIdentityKey()
	if _, err := mgr.CreatePairing(); err != nil {
		t.Fatal(err)
	}
	transcript := BuildNodePairTranscript(payload.DeviceID, peer.DeviceID(), "upgrade")
	_, _, err = mgr.AuthenticateNodePair(OwnedNode{DeviceID: peer.DeviceID(), SignPub: B64U(peer.PublicBytes())},
		&PairedClient{ClientID: clientID, SignPub: B64U(clientIDKey.PublicBytes())}, transcript, ComputePairProof(mgr.store.ticket.secret, transcript))
	if err != nil {
		t.Fatal(err)
	}
	writeFrame(TunnelFrame{Type: "http_req", ID: "http", Method: "GET", Path: "/api/v1/topics"})
	writeFrame(TunnelFrame{Type: "sse_open", ID: "events", Path: "/api/v1/events"})
	waitBoth := func(ch <-chan struct{}) {
		t.Helper()
		for range 2 {
			select {
			case <-ch:
			case <-ctx.Done():
				t.Fatal("HTTP/SSE handler did not progress")
			}
		}
	}
	waitBoth(entered)
	if err := mgr.RemoveNode(peer.DeviceID()); err != nil {
		t.Fatal(err)
	}
	waitBoth(canceled)
	closed := make(chan struct{})
	go func() { mgr.Close(); close(closed) }()
	select {
	case <-closed:
		t.Error("Close returned while HTTP/SSE were still running")
	case <-time.After(25 * time.Millisecond):
	}
	close(release)
	select {
	case <-closed:
	case <-ctx.Done():
		t.Fatal("Close stalled after handler exit")
	}
	if st := mgr.Status(); st.ActiveSessions != 0 || len(st.Clients) != 0 {
		t.Fatal("dangling session or grant")
	}
	readCtx, readCancel := context.WithTimeout(ctx, 2*time.Second)
	defer readCancel()
	_, raw, err := conn.Read(readCtx)
	if err == nil {
		var env Envelope
		if json.Unmarshal(raw, &env) != nil || env.Op != "session_close" {
			t.Fatalf("expected session_close or ws close on revoke, got %s", string(raw))
		}
	}
}

func TestAuthenticateNodePairSingleUseAndClientPreAuth(t *testing.T) {
	t.Parallel()
	mgr, err := NewManager(filepath.Join(t.TempDir(), "relay.json"), http.NotFoundHandler(), "test-2.1")
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer mgr.Close()

	on := true
	urlStr := "http://127.0.0.1:1"
	if _, err := mgr.UpdateConfig(&on, &urlStr, nil, nil); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	pair, err := mgr.CreatePairing()
	if err != nil {
		t.Fatalf("CreatePairing: %v", err)
	}
	rawFrag := strings.SplitN(pair.URL, "#pair=", 2)[1]
	dec, _ := DecodeB64U(rawFrag)
	var payload PairingPayload
	_ = json.Unmarshal(dec, &payload)
	secretRaw, _ := DecodeB64U(payload.PairSecret)

	peerIDKey, _ := GenerateIdentityKey()
	desktopClientKey, _ := GenerateIdentityKey()
	transcript := BuildNodePairTranscript(payload.DeviceID, peerIDKey.DeviceID(), "np_test1")
	proof := ComputePairProof(secretRaw, transcript)

	saved, clientPaired, err := mgr.AuthenticateNodePair(
		OwnedNode{
			DeviceID: peerIDKey.DeviceID(),
			SignPub:  B64U(peerIDKey.PublicBytes()),
			Name:     "fnos-win11",
			LANAddrs: []string{"192.168.1.50:18991"},
		},
		&PairedClient{
			ClientID:   desktopClientKey.DeviceID(),
			SignPub:    B64U(desktopClientKey.PublicBytes()),
			Name:       "fnos-win11",
			ClientKind: "desktop",
		},
		transcript,
		proof,
	)
	if err != nil || !clientPaired || saved.DeviceID != peerIDKey.DeviceID() {
		t.Fatalf("AuthenticateNodePair failed: saved=%+v paired=%v err=%v", saved, clientPaired, err)
	}
	if _, ok := mgr.GetNode(peerIDKey.DeviceID()); !ok {
		t.Fatalf("expected peer node stored in relay.json")
	}
	// Replaying the same ticket must fail because the ticket is single-use.
	if _, _, err := mgr.AuthenticateNodePair(saved, nil, transcript, proof); err == nil {
		t.Fatalf("expected ticket replay to fail")
	}
	if err := mgr.RevokeClient(desktopClientKey.DeviceID()); err != nil {
		t.Fatal(err)
	}
	if _, ok := mgr.GetNode(saved.DeviceID); ok {
		t.Error("revoked desktop can still dispatch device messages")
	}
}

func TestPairingExpiryReconcilesOnlyLatestTicket(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		m, err := NewManager("", nil, "test")
		if err != nil {
			t.Fatal(err)
		}
		defer m.Close()
		on := true
		if _, err := m.store.UpdateConfig(&on, nil, nil, nil); err != nil {
			t.Fatal(err)
		}
		var expired atomic.Int32
		m.SetNodesObserver(func() {
			if !m.HasActivePairing() {
				expired.Add(1)
			}
		})
		for range 2 {
			if _, err := m.CreatePairing(); err != nil {
				t.Fatal(err)
			}
			time.Sleep(pairingTTL - time.Second)
			synctest.Wait()
			if !m.HasActivePairing() || expired.Load() != 0 {
				t.Fatal("premature expiry")
			}
		}
		time.Sleep(time.Second)
		synctest.Wait()
		if m.HasActivePairing() || expired.Load() != 1 {
			t.Fatal("pairing expiry did not reconcile LAN demand")
		}
	})
}

func TestSignDesktopHandshakeInitAndOwnedNodeTunnelAuth(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Host A signs outbound desktop hs_init using its persistent relay.json identity;
	// Host B trusts Host A solely via Nodes[] (no separate PairedClient entry required) and drops the live tunnel on RemoveNode.
	hostA, err := NewManager(filepath.Join(t.TempDir(), "a.json"), http.NotFoundHandler(), "a-1.0")
	if err != nil {
		t.Fatal(err)
	}
	defer hostA.Close()
	hostB, err := NewManager(filepath.Join(t.TempDir(), "b.json"), http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}), "b-1.0")
	if err != nil {
		t.Fatal(err)
	}
	defer hostB.Close()

	// Disabled host must reject local handshake signing.
	eph, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	ephB64 := B64U(eph.PublicKey().Bytes())
	nonce, _ := RandomBytes(16)
	nonceB64 := B64U(nonce)
	if _, _, _, err := hostA.SignDesktopHandshakeInit(hostB.Identity().DeviceID(), ephB64, nonceB64); !errors.Is(err, ErrRemoteAccessOff) {
		t.Fatalf("expected ErrRemoteAccessOff when disabled, got %v", err)
	}

	on := true
	urlStr := "http://127.0.0.1:1"
	if _, err := hostA.UpdateConfig(&on, &urlStr, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := hostB.UpdateConfig(&on, &urlStr, nil, nil); err != nil {
		t.Fatal(err)
	}

	// Self target, malformed eph pubkey, and wrong nonce length must all fail.
	if _, _, _, err := hostA.SignDesktopHandshakeInit(hostA.Identity().DeviceID(), ephB64, nonceB64); err == nil {
		t.Fatal("expected self-target sign rejection")
	}
	if _, _, _, err := hostA.SignDesktopHandshakeInit(hostB.Identity().DeviceID(), "bad-key", nonceB64); err == nil {
		t.Fatal("expected bad eph pubkey rejection")
	}
	if _, _, _, err := hostA.SignDesktopHandshakeInit(hostB.Identity().DeviceID(), ephB64, B64U([]byte("short"))); err == nil {
		t.Fatal("expected short nonce rejection")
	}

	clientID, clientPub, sigB64, err := hostA.SignDesktopHandshakeInit(hostB.Identity().DeviceID(), ephB64, nonceB64)
	if err != nil {
		t.Fatalf("SignDesktopHandshakeInit: %v", err)
	}
	if clientID != hostA.Identity().DeviceID() || clientPub != B64U(hostA.Identity().PublicBytes()) {
		t.Fatalf("unexpected desktop client identity: %s", clientID)
	}

	// Add Host A to Host B's Nodes[] only (no PairedClient entry), then connect over direct LAN tunnel.
	if _, err := hostB.UpsertNode(OwnedNode{DeviceID: clientID, SignPub: clientPub, Name: "Host A"}); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(hostB.ServeDirectTunnel))
	defer srv.Close()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatalf("dial direct tunnel: %v", err)
	}
	defer conn.CloseNow()

	hsPayload, _ := json.Marshal(HandshakeInit{
		ClientID: clientID, ClientSignPub: clientPub, ClientEphPub: ephB64,
		ClientNonce: nonceB64, ClientName: "Host A", ClientKind: "desktop", Sig: sigB64,
	})
	if err := writeEnvelope(ctx, conn, &sync.Mutex{}, Envelope{
		Op: "hs_init", DeviceID: hostB.Identity().DeviceID(), SessionID: "s-node-1", Payload: hsPayload,
	}); err != nil {
		t.Fatal(err)
	}
	respEnv, err := readEnvelope(ctx, conn)
	if err != nil || respEnv.Op != "hs_resp" {
		t.Fatalf("expected hs_resp for OwnedNode desktop client, got env=%+v err=%v", respEnv, err)
	}
	if hostB.Status().ActiveSessions != 1 {
		t.Fatalf("expected 1 active session, got %d", hostB.Status().ActiveSessions)
	}
	// Removing Host A from Nodes[] must immediately tear down its live tunnel session.
	if err := hostB.RemoveNode(clientID); err != nil {
		t.Fatalf("RemoveNode: %v", err)
	}
	if hostB.Status().ActiveSessions != 0 {
		t.Fatalf("expected 0 active sessions after RemoveNode, got %d", hostB.Status().ActiveSessions)
	}
}
