package relay

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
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

func TestServeDirectStreamLargeUploadDownloadAndReplayGuard(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// 12 MiB payload (> MaxTunnelRawMediaBytes 8 MiB) echoed back via direct stream.
	const payloadSize = 12 << 20
	var gotDirect, gotRelayOnly, gotRemote bool
	localMux := http.NewServeMux()
	localMux.HandleFunc("GET /api/v1/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	localMux.HandleFunc("POST /api/v1/attachments", func(w http.ResponseWriter, r *http.Request) {
		gotRemote = IsRemoteTunnel(r.Context())
		gotDirect = IsDirectTunnel(r.Context())
		gotRelayOnly = IsRelayOnlyTunnel(r.Context())
		w.Header().Set("Content-Type", "application/octet-stream")
		w.WriteHeader(http.StatusCreated)
		_, _ = io.Copy(w, r.Body)
	})

	mgr, err := NewManager(filepath.Join(t.TempDir(), "relay.json"), localMux, "test-stream")
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()
	on := true
	urlStr := "https://relay.example.com"
	name := "Host"
	if _, err := mgr.UpdateConfig(&on, &urlStr, nil, &name); err != nil {
		t.Fatal(err)
	}
	pair, err := mgr.CreatePairing()
	if err != nil {
		t.Fatal(err)
	}
	rawFrag := strings.SplitN(pair.URL, "#pair=", 2)[1]
	dec, err := DecodeB64U(rawFrag)
	if err != nil {
		t.Fatal(err)
	}
	var payload PairingPayload
	if err := json.Unmarshal(dec, &payload); err != nil {
		t.Fatal(err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /friends/v1/tunnel", mgr.ServeDirectTunnel)
	mux.HandleFunc("GET /friends/v1/tunnel/stream", mgr.ServeDirectTunnel)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	// Handshake on main direct LAN tunnel.
	wsBase := "ws" + strings.TrimPrefix(srv.URL, "http")
	ctrlConn, _, err := websocket.Dial(ctx, wsBase+"/friends/v1/tunnel", nil)
	if err != nil {
		t.Fatalf("dial tunnel: %v", err)
	}
	defer ctrlConn.CloseNow()

	clientKey, _ := GenerateIdentityKey()
	clientEph, _ := ecdh.P256().GenerateKey(rand.Reader)
	clientEphB64 := B64U(clientEph.PublicKey().Bytes())
	clientNonceRaw, _ := RandomBytes(16)
	clientNonceB64 := B64U(clientNonceRaw)
	clientID := clientKey.DeviceID()
	t1 := BuildHandshakeInitTranscript(payload.DeviceID, clientID, clientEphB64, clientNonceB64)
	sig, _ := clientKey.Sign(t1)
	pairSecret, _ := DecodeB64U(payload.PairSecret)
	hsPayload, _ := json.Marshal(HandshakeInit{
		ClientID: clientID, ClientSignPub: B64U(clientKey.PublicBytes()),
		ClientEphPub: clientEphB64, ClientNonce: clientNonceB64,
		ClientName: "Phone", ClientKind: "mobile",
		Sig: B64U(sig), PairProof: B64U(ComputePairProof(pairSecret, t1)),
	})
	sessID := "s-stream-1"
	if err := writeEnvelope(ctx, ctrlConn, &sync.Mutex{}, Envelope{
		Op: "hs_init", DeviceID: payload.DeviceID, SessionID: sessID, Payload: hsPayload,
	}); err != nil {
		t.Fatal(err)
	}
	respEnv, err := readEnvelope(ctx, ctrlConn)
	if err != nil || respEnv.Op != "hs_resp" {
		t.Fatalf("expected hs_resp, got %+v err=%v", respEnv, err)
	}
	var hsResp HandshakeResp
	_ = json.Unmarshal(respEnv.Payload, &hsResp)
	t2 := BuildHandshakeRespTranscript(payload.DeviceID, clientID, clientEphB64, clientNonceB64, hsResp.DaemonEphPub, hsResp.DaemonNonce)
	daemonEphRaw, _ := DecodeB64U(hsResp.DaemonEphPub)
	sessCipher, err := DeriveSessionCipher(sessID, clientEph, daemonEphRaw, t2, false)
	if err != nil {
		t.Fatal(err)
	}

	runStream := func(streamID, method, path string, body []byte) (int, []byte, error) {
		sc, err := sessCipher.DeriveStreamCipher(streamID)
		if err != nil {
			return 0, nil, err
		}
		conn, _, err := websocket.Dial(ctx, wsBase+"/friends/v1/tunnel/stream", nil)
		if err != nil {
			return 0, nil, err
		}
		defer conn.CloseNow()
		conn.SetReadLimit(directStreamReadLimit)

		metaRaw, _ := json.Marshal(streamRequestMeta{Method: method, Path: path, HasBody: len(body) > 0})
		openFrame := sc.SealBinaryFrame(streamFlagMeta, metaRaw)
		openText, _ := json.Marshal(streamOpenEnvelope{
			SessionID: sessID, StreamID: streamID,
			Ct: base64.StdEncoding.EncodeToString(openFrame[9:]),
		})
		if err := conn.Write(ctx, websocket.MessageText, openText); err != nil {
			return 0, nil, err
		}

		// Concurrently stream request body while reading echoed response to avoid pipe deadlock.
		sendErrCh := make(chan error, 1)
		go func() {
			if len(body) == 0 {
				sendErrCh <- nil
				return
			}
			for off := 0; off < len(body); off += directStreamChunkBytes {
				end := min(off+directStreamChunkBytes, len(body))
				frame := sc.SealBinaryFrame(streamFlagData, body[off:end])
				if werr := conn.Write(ctx, websocket.MessageBinary, frame); werr != nil {
					sendErrCh <- werr
					return
				}
			}
			sendErrCh <- conn.Write(ctx, websocket.MessageBinary, sc.SealBinaryFrame(streamFlagEOF, nil))
		}()

		mt, headFrame, err := conn.Read(ctx)
		if err != nil {
			return 0, nil, err
		}
		if mt != websocket.MessageBinary {
			return 0, nil, errors.New("expected binary head frame")
		}
		flag, headPlain, err := sc.OpenBinaryFrame(headFrame)
		if err != nil || flag != streamFlagMeta {
			return 0, nil, errors.New("invalid response header frame")
		}
		var resMeta streamResponseMeta
		if err := json.Unmarshal(headPlain, &resMeta); err != nil {
			return 0, nil, err
		}
		var out bytes.Buffer
		for {
			mt, raw, rerr := conn.Read(ctx)
			if rerr != nil {
				return 0, nil, rerr
			}
			if mt != websocket.MessageBinary {
				return 0, nil, errors.New("expected binary data frame")
			}
			fl, pt, derr := sc.OpenBinaryFrame(raw)
			if derr != nil {
				return 0, nil, derr
			}
			if len(pt) > 0 {
				out.Write(pt)
			}
			if fl == streamFlagEOF {
				break
			}
		}
		if serr := <-sendErrCh; serr != nil {
			return 0, nil, serr
		}
		return resMeta.Status, out.Bytes(), nil
	}

	// 1) 12 MiB full-duplex streaming upload + download over direct LAN stream.
	big := bytes.Repeat([]byte("0123456789abcdef"), payloadSize/16)
	st, echoed, err := runStream("1-big_12m", http.MethodPost, "/api/v1/attachments", big)
	if err != nil || st != http.StatusCreated || !bytes.Equal(echoed, big) {
		t.Fatalf("12 MiB direct stream failed: status=%d len=%d err=%v", st, len(echoed), err)
	}
	if !gotRemote || !gotDirect || gotRelayOnly {
		t.Fatalf("unexpected tunnel ctx flags: remote=%v direct=%v relayOnly=%v", gotRemote, gotDirect, gotRelayOnly)
	}

	// 2) Unauthenticated garbage open envelopes must NOT advance or poison the replay window.
	badConn, _, err := websocket.Dial(ctx, wsBase+"/friends/v1/tunnel/stream", nil)
	if err != nil {
		t.Fatalf("dial bad stream: %v", err)
	}
	badOpen, _ := json.Marshal(streamOpenEnvelope{
		SessionID: sessID, StreamID: "999999-poison",
		Ct: base64.StdEncoding.EncodeToString([]byte("forged-ciphertext-payload-bytes!")),
	})
	_ = badConn.Write(ctx, websocket.MessageText, badOpen)
	_, _, _ = badConn.Read(ctx)
	_ = badConn.CloseNow()

	// 3) Replaying the same streamId must fail closed.
	if _, _, err := runStream("1-big_12m", http.MethodGet, "/api/v1/health", nil); err == nil {
		t.Fatal("expected replayed streamId to be rejected")
	}

	// 4) Out-of-order concurrent streams within the sliding window succeed (also proves #2 didn't poison maxSeq).
	if st5, _, err := runStream("5-ooo_five", http.MethodGet, "/api/v1/health", nil); err != nil || st5 != http.StatusOK {
		t.Fatalf("expected seq 5 to succeed, got status=%d err=%v", st5, err)
	}
	if st4, _, err := runStream("4-ooo_four", http.MethodGet, "/api/v1/health", nil); err != nil || st4 != http.StatusOK {
		t.Fatalf("expected out-of-order seq 4 to succeed, got status=%d err=%v", st4, err)
	}

	// 5) Advancing past the sliding window permanently rejects older sequences (no eviction-based replay).
	if stHi, _, err := runStream("5000-jump_hi", http.MethodGet, "/api/v1/health", nil); err != nil || stHi != http.StatusOK {
		t.Fatalf("expected seq 5000 to succeed, got status=%d err=%v", stHi, err)
	}
	if _, _, err := runStream("3-below_window", http.MethodGet, "/api/v1/health", nil); err == nil {
		t.Fatal("expected seq below sliding window to be permanently rejected")
	}

	// 6) Blocked local-only route still returns 403 over direct stream.
	stForbidden, _, err := runStream("5001-blocked_route", http.MethodPost, "/api/v1/devices/pair", nil)
	if err != nil || stForbidden != http.StatusForbidden {
		t.Fatalf("expected 403 for blocked route over direct stream, got status=%d err=%v", stForbidden, err)
	}
}
