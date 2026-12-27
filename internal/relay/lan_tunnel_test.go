package relay

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestDirectLANTunnelEndToEndAndRevocation(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	localMux := http.NewServeMux()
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

	sendReq := func(method, path string) TunnelFrame {
		t.Helper()
		pt, _ := json.Marshal(TunnelFrame{Type: "http_req", ID: "r1", Method: method, Path: path})
		seq, ct := cipherObj.Seal(pt)
		wire, _ := json.Marshal(Envelope{Op: "frame", SessionID: sessID, Seq: seq, Ct: base64.StdEncoding.EncodeToString(ct)})
		if err := conn.Write(ctx, websocket.MessageText, wire); err != nil {
			t.Fatalf("write frame: %v", err)
		}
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

	// 3) Revoking client immediately closes the live direct LAN session.
	if err := mgr.RevokeClient(clientID); err != nil {
		t.Fatalf("RevokeClient: %v", err)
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
}
