package relay

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func dialDirectTestSession(
	t *testing.T,
	ctx context.Context,
	wsURL string,
	deviceID string,
	clientKey *IdentityKey,
	clientKind string,
	pairSecret []byte,
) (*websocket.Conn, *SessionCipher, HandshakeResp, string) {
	t.Helper()
	clientEph, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("client eph: %v", err)
	}
	clientNonce, _ := RandomBytes(16)
	clientID := clientKey.DeviceID()
	ephB64, nonceB64 := B64U(clientEph.PublicKey().Bytes()), B64U(clientNonce)
	t1 := BuildHandshakeInitTranscript(deviceID, clientID, ephB64, nonceB64)
	sig, err := clientKey.Sign(t1)
	if err != nil {
		t.Fatalf("sign t1: %v", err)
	}
	initMsg := HandshakeInit{
		ClientID:      clientID,
		ClientSignPub: B64U(clientKey.PublicBytes()),
		ClientEphPub:  ephB64,
		ClientNonce:   nonceB64,
		ClientName:    "test-peer",
		ClientKind:    clientKind,
		Sig:           B64U(sig),
	}
	if len(pairSecret) > 0 {
		initMsg.PairProof = B64U(ComputePairProof(pairSecret, t1))
	}
	initRaw, _ := json.Marshal(initMsg)
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial direct ws: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close(websocket.StatusNormalClosure, "") })

	sessID := "ws_sess_" + clientID[:8]
	envRaw, _ := json.Marshal(Envelope{Op: "hs_init", DeviceID: deviceID, SessionID: sessID, Payload: initRaw})
	if err := conn.Write(ctx, websocket.MessageText, envRaw); err != nil {
		t.Fatalf("write hs_init: %v", err)
	}
	_, respBytes, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("read hs_resp: %v", err)
	}
	var respEnv Envelope
	if err := json.Unmarshal(respBytes, &respEnv); err != nil || respEnv.Op != "hs_resp" {
		t.Fatalf("unexpected handshake resp: %s", string(respBytes))
	}
	var hsResp HandshakeResp
	if err := json.Unmarshal(respEnv.Payload, &hsResp); err != nil {
		t.Fatalf("unmarshal hs_resp: %v", err)
	}
	t2 := BuildHandshakeRespTranscript(deviceID, clientID, ephB64, nonceB64, hsResp.DaemonEphPub, hsResp.DaemonNonce)
	daemonEphRaw, _ := DecodeB64U(hsResp.DaemonEphPub)
	cipher, err := DeriveSessionCipher(sessID, clientEph, daemonEphRaw, t2, false)
	if err != nil {
		t.Fatalf("derive cipher: %v", err)
	}
	return conn, cipher, hsResp, sessID
}

func TestOwnedNodeAuthorizationAndTunnelWS(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/storage/snapshot", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]bool{
			"owned":      IsOwnedNodeTunnel(r.Context()),
			"restricted": IsRestrictedRemoteTunnel(r.Context()),
		})
	})

	mgr, err := NewManager(filepath.Join(t.TempDir(), "relay.json"), mux, "test-2.2")
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer mgr.Close()

	var wsCalls atomic.Int32
	mgr.SetTunnelWSHandler(func(ctx context.Context, path string, conn TunnelWSConn) {
		wsCalls.Add(1)
		if !IsOwnedNodeTunnel(ctx) {
			conn.Close("not owned")
			return
		}
		for {
			bin, data, err := conn.Read(ctx)
			if err != nil {
				return
			}
			if bin {
				_ = conn.Write(ctx, true, append([]byte("bin:"), data...))
			} else {
				_ = conn.Write(ctx, false, append([]byte("txt:"), data...))
			}
		}
	})

	on, urlStr, name := true, "http://127.0.0.1:1", "MacMini"
	if _, err := mgr.UpdateConfig(&on, &urlStr, nil, &name); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	lanSrv := httptest.NewServer(http.HandlerFunc(mgr.ServeDirectTunnel))
	defer lanSrv.Close()
	wsURL := "ws" + strings.TrimPrefix(lanSrv.URL, "http")

	// Register one mutually-paired owned node directly in Nodes[].
	ownedKey, err := GenerateIdentityKey()
	if err != nil {
		t.Fatalf("owned key: %v", err)
	}
	if _, err := mgr.store.UpsertNode(OwnedNode{
		DeviceID: ownedKey.DeviceID(),
		Name:     "MacBook Air",
		SignPub:  B64U(ownedKey.PublicBytes()),
		RelayURL: urlStr,
		AddedAt:  time.Now().UTC().Format(time.RFC3339),
	}); err != nil {
		t.Fatalf("UpsertNode: %v", err)
	}

	// Pair a phone/mobile client that spoofs ClientKind: "desktop".
	pair, err := mgr.CreatePairing()
	if err != nil {
		t.Fatalf("CreatePairing: %v", err)
	}
	rawPair, _ := DecodeB64U(strings.SplitN(pair.URL, "#pair=", 2)[1])
	var payload PairingPayload
	_ = json.Unmarshal(rawPair, &payload)
	pairSecret, _ := DecodeB64U(payload.PairSecret)

	phoneKey, err := GenerateIdentityKey()
	if err != nil {
		t.Fatalf("phone key: %v", err)
	}

	sendFrame := func(conn *websocket.Conn, cipher *SessionCipher, sessID string, tf TunnelFrame) {
		t.Helper()
		pt, _ := json.Marshal(tf)
		seq, ct := cipher.Seal(pt)
		wire, _ := json.Marshal(Envelope{
			Op: "frame", DeviceID: payload.DeviceID, SessionID: sessID, Seq: seq,
			Ct: base64.StdEncoding.EncodeToString(ct),
		})
		if err := conn.Write(ctx, websocket.MessageText, wire); err != nil {
			t.Fatalf("write frame: %v", err)
		}
	}
	readFrame := func(conn *websocket.Conn, cipher *SessionCipher) TunnelFrame {
		t.Helper()
		_, raw, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("read frame: %v", err)
		}
		var env Envelope
		if err := json.Unmarshal(raw, &env); err != nil {
			t.Fatalf("unmarshal env: %v", err)
		}
		ctBytes, _ := base64.StdEncoding.DecodeString(env.Ct)
		dec, err := cipher.Open(env.Seq, ctBytes)
		if err != nil {
			t.Fatalf("decrypt frame: %v", err)
		}
		var tf TunnelFrame
		if err := json.Unmarshal(dec, &tf); err != nil {
			t.Fatalf("unmarshal tf: %v", err)
		}
		return tf
	}

	// 1. Spoofed desktop phone client MUST NOT receive fullControl or access owned-node routes / WS.
	phoneConn, phoneCipher, phoneResp, phoneSess := dialDirectTestSession(t, ctx, wsURL, payload.DeviceID, phoneKey, "desktop", pairSecret)
	if phoneResp.FullControl {
		t.Fatal("paired mobile/client key must never receive fullControl even when sending clientKind=desktop")
	}
	sendFrame(phoneConn, phoneCipher, phoneSess, TunnelFrame{Type: "http_req", ID: "p1", Method: http.MethodGet, Path: "/api/v1/storage/snapshot"})
	if res := readFrame(phoneConn, phoneCipher); res.Status != http.StatusForbidden {
		t.Fatalf("phone accessing owned-node route got status %d, want 403", res.Status)
	}
	sendFrame(phoneConn, phoneCipher, phoneSess, TunnelFrame{Type: "ws_open", ID: "pws1", Path: "/api/v1/terminals/t1/ws"})
	if res := readFrame(phoneConn, phoneCipher); res.Type != "ws_close" || res.Error == "" {
		t.Fatalf("expected phone ws_open rejection, got %+v", res)
	}
	if wsCalls.Load() != 0 {
		t.Fatalf("ws handler should not run for phone client, calls=%d", wsCalls.Load())
	}

	// 2. Cryptographically paired OwnedNode receives fullControl, can hit owned routes, and multiplex terminal WS.
	ownedConn, ownedCipher, ownedResp, ownedSess := dialDirectTestSession(t, ctx, wsURL, payload.DeviceID, ownedKey, "desktop", nil)
	if !ownedResp.FullControl {
		t.Fatal("cryptographically paired owned node must receive fullControl=true")
	}
	sendFrame(ownedConn, ownedCipher, ownedSess, TunnelFrame{Type: "http_req", ID: "o1", Method: http.MethodGet, Path: "/api/v1/storage/snapshot"})
	res := readFrame(ownedConn, ownedCipher)
	if res.Status != http.StatusOK {
		t.Fatalf("owned node storage route got %d, want 200", res.Status)
	}
	body, _ := base64.StdEncoding.DecodeString(res.BodyB64)
	var flags map[string]bool
	_ = json.Unmarshal(body, &flags)
	if !flags["owned"] || flags["restricted"] {
		t.Fatalf("unexpected owned ctx flags: %+v", flags)
	}

	// Disallowed WS path is still rejected for owned node.
	sendFrame(ownedConn, ownedCipher, ownedSess, TunnelFrame{Type: "ws_open", ID: "badws", Path: "/api/v1/browser/ws"})
	if bad := readFrame(ownedConn, ownedCipher); bad.Type != "ws_close" || bad.Error == "" {
		t.Fatalf("expected disallowed ws_open rejection, got %+v", bad)
	}

	// Terminal WS path succeeds with text + binary echo and clean close.
	sendFrame(ownedConn, ownedCipher, ownedSess, TunnelFrame{Type: "ws_open", ID: "term1", Path: "/api/v1/terminals/t1/ws"})
	sendFrame(ownedConn, ownedCipher, ownedSess, TunnelFrame{Type: "ws_msg", ID: "term1", Binary: true, BodyB64: base64.StdEncoding.EncodeToString([]byte("ls\n"))})
	binOut := readFrame(ownedConn, ownedCipher)
	binDecoded, _ := base64.StdEncoding.DecodeString(binOut.BodyB64)
	if binOut.Type != "ws_msg" || !binOut.Binary || string(binDecoded) != "bin:ls\n" {
		t.Fatalf("unexpected binary ws echo: %+v (%q)", binOut, string(binDecoded))
	}

	sendFrame(ownedConn, ownedCipher, ownedSess, TunnelFrame{Type: "ws_msg", ID: "term1", Binary: false, BodyB64: base64.StdEncoding.EncodeToString([]byte(`{"type":"resize","cols":100,"rows":30}`))})
	txtOut := readFrame(ownedConn, ownedCipher)
	txtDecoded, _ := base64.StdEncoding.DecodeString(txtOut.BodyB64)
	if txtOut.Type != "ws_msg" || txtOut.Binary || !strings.HasPrefix(string(txtDecoded), "txt:") {
		t.Fatalf("unexpected text ws echo: %+v (%q)", txtOut, string(txtDecoded))
	}

	sendFrame(ownedConn, ownedCipher, ownedSess, TunnelFrame{Type: "ws_close", ID: "term1"})
	if wsCalls.Load() != 1 {
		t.Fatalf("expected exactly 1 terminal ws handler call, got %d", wsCalls.Load())
	}
	_ = io.EOF
}
