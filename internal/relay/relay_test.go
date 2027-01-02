package relay

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"testing/fstest"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestCryptoIdentityAndSessionCipher(t *testing.T) {
	t.Parallel()
	id, err := GenerateIdentityKey()
	if err != nil {
		t.Fatalf("gen identity: %v", err)
	}
	restored, err := ParseIdentityPrivateKey(id.PrivateBytes())
	if err != nil {
		t.Fatalf("restore identity: %v", err)
	}
	if restored.DeviceID() != id.DeviceID() {
		t.Fatalf("device id mismatch: %s vs %s", restored.DeviceID(), id.DeviceID())
	}

	msg := []byte("hello-e2ee")
	sig, err := id.Sign(msg)
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	if !VerifyRawSignature(restored.PublicBytes(), msg, sig) {
		t.Fatalf("expected valid signature")
	}
	if VerifyRawSignature(restored.PublicBytes(), []byte("tampered"), sig) {
		t.Fatalf("expected tampered message to fail signature verification")
	}

	ephC, _ := ecdh.P256().GenerateKey(rand.Reader)
	ephD, _ := ecdh.P256().GenerateKey(rand.Reader)
	t2 := []byte("transcript-v1")

	cCipher, err := DeriveSessionCipher("sess-1", ephC, ephD.PublicKey().Bytes(), t2, false)
	if err != nil {
		t.Fatalf("client cipher: %v", err)
	}
	dCipher, err := DeriveSessionCipher("sess-1", ephD, ephC.PublicKey().Bytes(), t2, true)
	if err != nil {
		t.Fatalf("daemon cipher: %v", err)
	}

	seq, ct := cCipher.Seal([]byte("secret-payload"))
	pt, err := dCipher.Open(seq, ct)
	if err != nil || string(pt) != "secret-payload" {
		t.Fatalf("open failed: pt=%q err=%v", string(pt), err)
	}

	// Replay same seq must fail.
	if _, err := dCipher.Open(seq, ct); err == nil {
		t.Fatalf("expected replayed sequence to be rejected")
	}

	// Tampered ciphertext must fail.
	seq2, ct2 := dCipher.Seal([]byte("reply-payload"))
	ct2[0] ^= 0xFF
	if _, err := cCipher.Open(seq2, ct2); err == nil {
		t.Fatalf("expected tampered ciphertext to fail")
	}
}

// testPhoneClient simulates the browser Web Crypto E2EE client in Go for end-to-end verification.
type testPhoneClient struct {
	id   *IdentityKey
	name string
}

func newTestPhoneClient(t *testing.T, name string) *testPhoneClient {
	t.Helper()
	id, err := GenerateIdentityKey()
	if err != nil {
		t.Fatalf("gen phone key: %v", err)
	}
	return &testPhoneClient{id: id, name: name}
}

func (p *testPhoneClient) handshake(
	t *testing.T,
	ctx context.Context,
	conn *websocket.Conn,
	sessionID string,
	deviceID string,
	daemonSignPub []byte,
	pairSecret []byte,
) (*SessionCipher, HandshakeResp, error) {
	t.Helper()
	eph, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, HandshakeResp{}, err
	}
	nonce, _ := RandomBytes(16)
	ephB64 := B64U(eph.PublicKey().Bytes())
	nonceB64 := B64U(nonce)
	clientID := p.id.DeviceID()
	t1 := BuildHandshakeInitTranscript(deviceID, clientID, ephB64, nonceB64)
	sig, err := p.id.Sign(t1)
	if err != nil {
		return nil, HandshakeResp{}, err
	}

	initMsg := HandshakeInit{
		ClientID:      clientID,
		ClientSignPub: B64U(p.id.PublicBytes()),
		ClientEphPub:  ephB64,
		ClientNonce:   nonceB64,
		ClientName:    p.name,
		Sig:           B64U(sig),
	}
	if len(pairSecret) > 0 {
		initMsg.PairProof = B64U(ComputePairProof(pairSecret, t1))
	}
	rawInit, _ := json.Marshal(initMsg)

	var wmu = &syncMutexStub{}
	_ = wmu
	rawEnv, _ := json.Marshal(Envelope{
		Op:        "hs_init",
		DeviceID:  deviceID,
		SessionID: sessionID,
		Payload:   rawInit,
	})
	if err := conn.Write(ctx, websocket.MessageText, rawEnv); err != nil {
		return nil, HandshakeResp{}, err
	}

	env, err := readEnvelope(ctx, conn)
	if err != nil {
		return nil, HandshakeResp{}, err
	}
	if env.Op == "error" {
		return nil, HandshakeResp{}, fmt.Errorf("%s", env.Error)
	}
	if env.Op != "hs_resp" {
		return nil, HandshakeResp{}, fmt.Errorf("unexpected op %q", env.Op)
	}
	var resp HandshakeResp
	if err := json.Unmarshal(env.Payload, &resp); err != nil {
		return nil, HandshakeResp{}, err
	}
	t2 := BuildHandshakeRespTranscript(deviceID, clientID, ephB64, nonceB64, resp.DaemonEphPub, resp.DaemonNonce)
	respSig, err := DecodeB64U(resp.Sig)
	if err != nil {
		return nil, HandshakeResp{}, err
	}
	if !VerifyRawSignature(daemonSignPub, t2, respSig) {
		return nil, HandshakeResp{}, fmt.Errorf("daemon signature verification failed")
	}
	daemonEphRaw, err := DecodeB64U(resp.DaemonEphPub)
	if err != nil {
		return nil, HandshakeResp{}, err
	}
	sc, err := DeriveSessionCipher(sessionID, eph, daemonEphRaw, t2, false)
	if err != nil {
		return nil, HandshakeResp{}, err
	}
	return sc, resp, nil
}

type syncMutexStub struct{}

func TestEndToEndPairingTunnelSSEAndRevocation(t *testing.T) {
	t.Parallel()
	const relayToken = "top-secret-relay-access-token"
	hub := NewHub(relayToken, nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	// Local Clowder HTTP/SSE mock handler
	localMux := http.NewServeMux()
	localMux.HandleFunc("GET /api/v1/topics", func(w http.ResponseWriter, r *http.Request) {
		if !IsRemoteTunnel(r.Context()) {
			t.Errorf("expected IsRemoteTunnel=true")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[{"id":"t1","title":"秘密研发计划"}]`))
	})
	localMux.HandleFunc("GET /api/v1/events", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)
		_, _ = fmt.Fprint(w, "event: hello\ndata: {\"ok\":true}\n\n")
		flusher.Flush()
		_, _ = fmt.Fprint(w, "event: message_delta\ndata: {\"text\":\"hi\"}\n\n")
		flusher.Flush()
		<-r.Context().Done()
	})
	localMux.HandleFunc("POST /api/v1/local/handover", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"should":"never-be-reachable"}`))
	})

	cfgPath := filepath.Join(t.TempDir(), "relay.json")
	mgr, err := NewManager(cfgPath, localMux, "test-1.0")
	if err != nil {
		t.Fatalf("new manager: %v", err)
	}
	defer mgr.Close()

	enabled := true
	urlStr := hubSrv.URL
	tok := relayToken
	devName := "Mac Mini 测试机"
	if _, err := mgr.UpdateConfig(&enabled, &urlStr, &tok, &devName); err != nil {
		t.Fatalf("update config: %v", err)
	}

	// Wait until daemon connects to hub.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if mgr.Status().Connected && hub.OnlineDeviceCount() == 1 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !mgr.Status().Connected {
		t.Fatalf("daemon did not connect: %+v", mgr.Status())
	}

	// Verify missing token is rejected by hub.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	clientWSNoTok := strings.Replace(hubSrv.URL, "http://", "ws://", 1) + "/relay/client"
	if _, resp, err := websocket.Dial(ctx, clientWSNoTok, nil); err == nil {
		t.Fatalf("expected missing token to fail")
	} else if resp != nil && resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for missing token, got %d", resp.StatusCode)
	}

	// Create one-time QR pairing ticket.
	pair, err := mgr.CreatePairing()
	if err != nil {
		t.Fatalf("create pairing: %v", err)
	}
	if !strings.Contains(pair.URL, "#pair=") || !strings.Contains(pair.QRSVG, "<svg") {
		t.Fatalf("unexpected pairing output: url=%q", pair.URL)
	}
	frag := strings.SplitN(pair.URL, "#pair=", 2)[1]
	rawPair, err := DecodeB64U(frag)
	if err != nil {
		t.Fatalf("decode pair fragment: %v", err)
	}
	var payload PairingPayload
	if err := json.Unmarshal(rawPair, &payload); err != nil {
		t.Fatalf("unmarshal pair payload: %v", err)
	}
	daemonSignPub, _ := DecodeB64U(payload.SignPub)
	pairSecret, _ := DecodeB64U(payload.PairSecret)

	// Connect phone client with valid token.
	clientWS := clientWSNoTok + "?token=" + payload.Token
	conn, _, err := websocket.Dial(ctx, clientWS, nil)
	if err != nil {
		t.Fatalf("dial client ws: %v", err)
	}
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	phone := newTestPhoneClient(t, "Pixel 9 Chrome")

	// Wrong pairSecret must fail.
	if _, _, err := phone.handshake(t, ctx, conn, "sess-bad", payload.DeviceID, daemonSignPub, []byte("wrong-secret")); err == nil {
		t.Fatalf("expected wrong pairSecret to fail")
	}

	// Valid QR pairSecret succeeds and binds phone permanently.
	sc, resp, err := phone.handshake(t, ctx, conn, "sess-1", payload.DeviceID, daemonSignPub, pairSecret)
	if err != nil {
		t.Fatalf("pairing handshake failed: %v", err)
	}
	if !resp.Paired || resp.DeviceName != devName {
		t.Fatalf("unexpected handshake resp: %+v", resp)
	}

	// Paired phone can be renamed with whitespace trimmed; blank names are rejected.
	if err := mgr.RenameClient(phone.id.DeviceID(), "   "); err == nil {
		t.Fatalf("expected blank rename to fail")
	}
	if err := mgr.RenameClient(phone.id.DeviceID(), "  我的主力手机  "); err != nil {
		t.Fatalf("rename paired client failed: %v", err)
	}
	if got := mgr.Status().Clients; len(got) != 1 || got[0].Name != "我的主力手机" {
		t.Fatalf("expected renamed client in status, got %+v", got)
	}

	// Send encrypted HTTP GET /api/v1/topics.
	sendReq := func(tf TunnelFrame) TunnelFrame {
		t.Helper()
		pt, _ := json.Marshal(tf)
		seq, ct := sc.Seal(pt)
		raw, _ := json.Marshal(Envelope{
			Op:        "frame",
			DeviceID:  payload.DeviceID,
			SessionID: "sess-1",
			Seq:       seq,
			Ct:        base64.StdEncoding.EncodeToString(ct),
		})
		if err := conn.Write(ctx, websocket.MessageText, raw); err != nil {
			t.Fatalf("write frame: %v", err)
		}
		env, err := readEnvelope(ctx, conn)
		if err != nil {
			t.Fatalf("read frame: %v", err)
		}
		ctBytes, _ := base64.StdEncoding.DecodeString(env.Ct)
		dec, err := sc.Open(env.Seq, ctBytes)
		if err != nil {
			t.Fatalf("decrypt resp: %v", err)
		}
		var out TunnelFrame
		if err := json.Unmarshal(dec, &out); err != nil {
			t.Fatalf("unmarshal tunnel frame: %v", err)
		}
		return out
	}

	res := sendReq(TunnelFrame{Type: "http_req", ID: "r1", Method: "GET", Path: "/api/v1/topics"})
	if res.Status != 200 {
		t.Fatalf("expected 200, got %d", res.Status)
	}
	body, _ := base64.StdEncoding.DecodeString(res.BodyB64)
	if !strings.Contains(string(body), "秘密研发计划") {
		t.Fatalf("unexpected body: %s", string(body))
	}

	// Blocked local-only endpoint MUST return 403 over tunnel.
	blocked := sendReq(TunnelFrame{Type: "http_req", ID: "r2", Method: "POST", Path: "/api/v1/local/handover"})
	if blocked.Status != http.StatusForbidden {
		t.Fatalf("expected 403 for blocked local endpoint, got %d", blocked.Status)
	}
	// Streaming SSE over E2EE tunnel.
	sseOpenPt, _ := json.Marshal(TunnelFrame{Type: "sse_open", ID: "sse1", Path: "/api/v1/events"})
	sseSeq, sseCt := sc.Seal(sseOpenPt)
	sseRaw, _ := json.Marshal(Envelope{Op: "frame", DeviceID: payload.DeviceID, SessionID: "sess-1", Seq: sseSeq, Ct: base64.StdEncoding.EncodeToString(sseCt)})
	if err := conn.Write(ctx, websocket.MessageText, sseRaw); err != nil {
		t.Fatalf("write sse_open: %v", err)
	}
	var gotSSE strings.Builder
	for gotSSE.Len() < 40 {
		env, err := readEnvelope(ctx, conn)
		if err != nil {
			t.Fatalf("read sse chunk: %v", err)
		}
		ctBytes, _ := base64.StdEncoding.DecodeString(env.Ct)
		dec, err := sc.Open(env.Seq, ctBytes)
		if err != nil {
			t.Fatalf("decrypt sse chunk: %v", err)
		}
		var tf TunnelFrame
		_ = json.Unmarshal(dec, &tf)
		if tf.Type == "sse_chunk" {
			gotSSE.WriteString(tf.Chunk)
		}
	}
	if !strings.Contains(gotSSE.String(), "event: hello") || !strings.Contains(gotSSE.String(), "event: message_delta") {
		t.Fatalf("unexpected SSE stream: %q", gotSSE.String())
	}

	// Reconnect WITHOUT pairSecret using persisted client public key.
	_, resp2, err := phone.handshake(t, ctx, conn, "sess-2", payload.DeviceID, daemonSignPub, nil)
	if err != nil {
		t.Fatalf("returning paired client handshake failed: %v", err)
	}
	if resp2.Paired {
		t.Fatalf("expected returning client Paired=false")
	}

	// Revoke phone -> live sessions dropped and future handshakes rejected.
	if err := mgr.RevokeClient(phone.id.DeviceID()); err != nil {
		t.Fatalf("revoke client: %v", err)
	}
	// Drain session_close messages, then verify reconnect fails.
	conn2, _, err := websocket.Dial(ctx, clientWS, nil)
	if err != nil {
		t.Fatalf("dial conn2: %v", err)
	}
	defer func() { _ = conn2.Close(websocket.StatusNormalClosure, "") }()
	if _, _, err := phone.handshake(t, ctx, conn2, "sess-3", payload.DeviceID, daemonSignPub, nil); err == nil {
		t.Fatalf("expected revoked client to be rejected")
	}
}

func TestArtifactsRemotePath(t *testing.T) {
	t.Parallel()
	for _, p := range []string{"/api/v1/artifacts/mcp", "/api/v1/artifacts%2fmcp", "/api/v1/%61rtifacts/mcp"} {
		if isAllowedRemotePath(http.MethodPost, p) || isAllowedRemotePath(http.MethodPut, p) {
			t.Errorf("allowed %s", p)
		}
	}
	if !isAllowedRemotePath(http.MethodGet, "/api/v1/works") {
		t.Error("works must remain readable")
	}
}

func TestRemotePathGuardBlocksMemoryMCPAndDreams(t *testing.T) {
	t.Parallel()
	for _, p := range []string{
		"/api/v1/memory/mcp", "/api/v1/memory/dreams", "/api/v1/memory/unknown",
		"/api/v1/memory", "/api/v1/%6demory/mcp", "/api/v1/memory%2fmcp",
	} {
		if isAllowedRemotePath(http.MethodGet, p) || isAllowedRemotePath(http.MethodPost, p) || isAllowedRemotePath(http.MethodPut, p) {
			t.Errorf("remote relay must block %s", p)
		}
	}
	if !isAllowedRemotePath(http.MethodGet, "/api/v1/memory/status") || !isAllowedRemotePath(http.MethodGet, "/api/v1/memory/items") {
		t.Error("remote mobile UI memory status and items must be allowed")
	}
}

func TestQREncoderVariousLengths(t *testing.T) {
	t.Parallel()
	cases := []string{
		"https://clowder.babelgo.cn/#pair=abc",
		strings.Repeat("A", 140),                                             // Version >= 7 (includes version info bits)
		"https://clowder.babelgo.cn/#pair=" + strings.Repeat("aB3_-9Xy", 50), // ~433 bytes (Version 14)
	}
	for _, tc := range cases {
		svg, err := RenderQRSVG(tc)
		if err != nil {
			t.Fatalf("RenderQRSVG(%d bytes): %v", len(tc), err)
		}
		if !strings.HasPrefix(svg, "<svg ") || !strings.Contains(svg, "<path ") {
			t.Fatalf("invalid svg output")
		}
		if strings.Contains(svg, "crispEdges") {
			t.Fatalf("RenderQRSVG must not emit crispEdges (corrupts fractional WebKit scaling)")
		}
		if !strings.Contains(svg, "h7v1h-7z") {
			t.Fatalf("expected horizontal run-merged SVG path (finder top edge h7v1h-7z)")
		}
		txt, err := RenderQRUnicode(tc)
		if err != nil || len(txt) < 20 {
			t.Fatalf("RenderQRUnicode failed: %v", err)
		}
	}
}

func TestCreatePairingCompactMultiNICAndPrioritizesLANOverBridges(t *testing.T) {
	t.Parallel()
	cfgPath := filepath.Join(t.TempDir(), "relay.json")
	mgr, err := NewManager(cfgPath, http.NotFoundHandler(), "test-1.0")
	if err != nil {
		t.Fatalf("new manager: %v", err)
	}
	defer mgr.Close()

	enabled := true
	longName := "我的超长主力开发机名称-Windows11-Workstation-2026"
	if _, err := mgr.UpdateConfig(&enabled, nil, nil, &longName); err != nil {
		t.Fatalf("update config: %v", err)
	}
	mgr.SetLANAddrsProvider(nil, func() []string {
		return []string{
			"172.17.0.1:18991",    // Docker bridge
			"172.24.80.1:18991",   // WSL2 bridge
			"192.168.3.53:18991",  // primary LAN
			"100.93.97.106:18991", // Tailscale mesh
			"192.168.3.53:18991",  // duplicate
			"172.28.144.1:18991",  // Hyper-V bridge
		}
	})

	pair, err := mgr.CreatePairing()
	if err != nil {
		t.Fatalf("CreatePairing: %v", err)
	}
	if len(pair.URL) > 458 {
		t.Fatalf("pairing URL too long for QR v14 budget: %d bytes (%s)", len(pair.URL), pair.URL)
	}
	if strings.Contains(pair.QRSVG, "crispEdges") {
		t.Fatalf("pairing QR SVG must not contain crispEdges")
	}

	frag := strings.SplitN(pair.URL, "#pair=", 2)[1]
	raw, err := DecodeB64U(frag)
	if err != nil {
		t.Fatalf("decode fragment: %v", err)
	}
	var payload PairingPayload
	if err := json.Unmarshal(raw, &payload); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	wantLAN := []string{"192.168.3.53:18991", "100.93.97.106:18991"}
	if !reflect.DeepEqual(payload.LANAddrs, wantLAN) {
		t.Fatalf("expected prioritized capped LANAddrs %v, got %v", wantLAN, payload.LANAddrs)
	}
	if len(payload.DeviceName) > maxPairingNameBytes || !utf8.ValidString(payload.DeviceName) {
		t.Fatalf("expected valid UTF-8 payload deviceName <= %d bytes, got %q (%d bytes)", maxPairingNameBytes, payload.DeviceName, len(payload.DeviceName))
	}
	secretRaw, err := DecodeB64U(payload.PairSecret)
	if err != nil || len(secretRaw) != pairingSecretBytes {
		t.Fatalf("expected %d-byte pairSecret, got len=%d err=%v", pairingSecretBytes, len(secretRaw), err)
	}
	// Verify the compact secret still completes AuthenticateClient cleanly.
	phone := newTestPhoneClient(t, "Phone")
	t1 := BuildHandshakeInitTranscript(payload.DeviceID, phone.id.DeviceID(), "eph", "nonce")
	proof := ComputePairProof(secretRaw, t1)
	newlyPaired, err := mgr.store.AuthenticateClient(phone.id.DeviceID(), B64U(phone.id.PublicBytes()), "V2463A", "mobile", t1, proof)
	if err != nil || !newlyPaired {
		t.Fatalf("AuthenticateClient with compact pairSecret failed: newlyPaired=%v err=%v", newlyPaired, err)
	}
}

func TestBuiltInOfficialRelayDefaultAndCustomOverride(t *testing.T) {
	if DefaultRelayHTTPBase() != "https://clowder.shrc.babelgo.cn" {
		t.Fatalf("unexpected default official relay url: %q", DefaultRelayHTTPBase())
	}

	origDefault := DefaultOfficialRelayURL
	officialHub := NewHub("", nil, "official-1.0")
	officialSrv := httptest.NewServer(officialHub.Handler())
	defer officialSrv.Close()
	DefaultOfficialRelayURL = officialSrv.URL
	t.Cleanup(func() { DefaultOfficialRelayURL = origDefault })

	customHub := NewHub("secret-tok", nil, "custom-1.0")
	customSrv := httptest.NewServer(customHub.Handler())
	defer customSrv.Close()

	cfgPath := filepath.Join(t.TempDir(), "relay.json")
	mgr, err := NewManager(cfgPath, http.NotFoundHandler(), "test-1.0")
	if err != nil {
		t.Fatalf("new manager: %v", err)
	}
	defer mgr.Close()

	// 1. Default state: disabled, official relay pre-configured, not custom.
	st := mgr.Status()
	if st.Enabled || st.UsingCustom || st.CustomRelayURL != "" || st.RelayURL != officialSrv.URL || st.DefaultRelayURL != officialSrv.URL {
		t.Fatalf("unexpected default status: %+v", st)
	}

	// 2. Enabling without specifying relayUrl immediately connects to the official relay.
	en := true
	st, err = mgr.UpdateConfig(&en, nil, nil, nil)
	if err != nil {
		t.Fatalf("enable with default official relay: %v", err)
	}
	if !st.Enabled || st.UsingCustom || st.RelayURL != officialSrv.URL {
		t.Fatalf("unexpected status after zero-config enable: %+v", st)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if mgr.Status().Connected && officialHub.OnlineDeviceCount() == 1 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !mgr.Status().Connected {
		t.Fatalf("expected daemon to connect to built-in official relay, status=%+v", mgr.Status())
	}

	pair, err := mgr.CreatePairing()
	if err != nil {
		t.Fatalf("create pairing on official relay: %v", err)
	}
	if !strings.HasPrefix(pair.URL, officialSrv.URL+"/#pair=") {
		t.Fatalf("expected pairing URL on official relay, got %q", pair.URL)
	}

	// 3. Switch to custom relay + token.
	customURL := customSrv.URL
	tok := "secret-tok"
	st, err = mgr.UpdateConfig(&en, &customURL, &tok, nil)
	if err != nil {
		t.Fatalf("switch to custom relay: %v", err)
	}
	if !st.UsingCustom || st.CustomRelayURL != customSrv.URL || st.RelayURL != customSrv.URL || !st.HasToken {
		t.Fatalf("unexpected custom relay status: %+v", st)
	}
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if mgr.Status().Connected && customHub.OnlineDeviceCount() == 1 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if customHub.OnlineDeviceCount() != 1 {
		t.Fatalf("expected daemon connected to custom hub")
	}

	// 4. Clearing relayUrl (or entering official URL) reverts to official default and clears stale token.
	empty := ""
	st, err = mgr.UpdateConfig(nil, &empty, nil, nil)
	if err != nil {
		t.Fatalf("reset to official relay: %v", err)
	}
	if st.UsingCustom || st.CustomRelayURL != "" || st.RelayURL != officialSrv.URL || st.HasToken {
		t.Fatalf("expected reset to official default, got %+v", st)
	}

	sameAsOfficial := officialSrv.URL + "/"
	st, err = mgr.UpdateConfig(nil, &sameAsOfficial, nil, nil)
	if err != nil {
		t.Fatalf("set official url explicitly: %v", err)
	}
	if st.UsingCustom || st.CustomRelayURL != "" || st.RelayURL != officialSrv.URL {
		t.Fatalf("explicit official url should normalize to default mode, got %+v", st)
	}
}

func TestRemotePathGuardBlocksEntireStorageNamespace(t *testing.T) {
	t.Parallel()
	for _, p := range []string{
		"/api/v1/storage/clean", "/api/v1/storage/snapshot", "/api/v1/storage/scan", "/api/v1/storage/reveal", "/api/v1/storage/unknown",
		"/api/v1/storage", "/api/v1/%73torage/status", "/api/v1/storage%2fmcp",
	} {
		if isAllowedRemotePath(http.MethodGet, p) || isAllowedRemotePath(http.MethodPost, p) {
			t.Errorf("remote relay must block %s", p)
		}
	}
}

func TestConcurrentHTTPAndSSEFramesPreserveMonotonicOrder(t *testing.T) {
	t.Parallel()
	hub := NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	// Broker simulating topic + global SSE listeners waking up synchronously during POST /messages.
	sseSubs := make([]chan string, 0, 2)
	sseSubCh := make(chan chan string, 4)

	localMux := http.NewServeMux()
	localMux.HandleFunc("GET /api/v1/events", func(w http.ResponseWriter, r *http.Request) {
		flusher := w.(http.Flusher)
		ch := make(chan string, 256)
		sseSubCh <- ch
		_, _ = fmt.Fprint(w, "event: ready\ndata: {}\n\n")
		flusher.Flush()
		for {
			select {
			case <-r.Context().Done():
				return
			case msg := <-ch:
				_, _ = fmt.Fprint(w, msg)
				flusher.Flush()
			}
		}
	})
	localMux.HandleFunc("POST /api/v1/topics/t1/messages", func(w http.ResponseWriter, r *http.Request) {
		// Mirror PostUserMessage: publish multiple immediate SSE events (varying payload sizes)
		// across concurrent SSE goroutines right before writing the HTTP response.
		bigPayload := strings.Repeat("x", 4096)
		for _, ch := range sseSubs {
			ch <- fmt.Sprintf("event: topic_updated\ndata: {\"pad\":%q}\n\n", bigPayload)
			ch <- "event: message_created\ndata: {\"id\":\"m1\"}\n\n"
			ch <- "event: agent_status\ndata: {\"status\":\"working\"}\n\n"
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"message":{"id":"m1"}}`))
	})

	cfgPath := filepath.Join(t.TempDir(), "relay.json")
	mgr, err := NewManager(cfgPath, localMux, "test-1.0")
	if err != nil {
		t.Fatalf("new manager: %v", err)
	}
	defer mgr.Close()

	enabled := true
	urlStr := hubSrv.URL
	devName := "Race Test Host"
	if _, err := mgr.UpdateConfig(&enabled, &urlStr, nil, &devName); err != nil {
		t.Fatalf("update config: %v", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if mgr.Status().Connected && hub.OnlineDeviceCount() == 1 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !mgr.Status().Connected {
		t.Fatalf("daemon did not connect")
	}

	pair, err := mgr.CreatePairing()
	if err != nil {
		t.Fatalf("create pairing: %v", err)
	}
	frag := strings.SplitN(pair.URL, "#pair=", 2)[1]
	rawPair, _ := DecodeB64U(frag)
	var payload PairingPayload
	_ = json.Unmarshal(rawPair, &payload)
	daemonSignPub, _ := DecodeB64U(payload.SignPub)
	pairSecret, _ := DecodeB64U(payload.PairSecret)

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	clientWS := strings.Replace(hubSrv.URL, "http://", "ws://", 1) + "/relay/client"
	conn, _, err := websocket.Dial(ctx, clientWS, nil)
	if err != nil {
		t.Fatalf("dial client ws: %v", err)
	}
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	phone := newTestPhoneClient(t, "Phone")
	sc, _, err := phone.handshake(t, ctx, conn, "sess-race", payload.DeviceID, daemonSignPub, pairSecret)
	if err != nil {
		t.Fatalf("handshake: %v", err)
	}

	sendFrame := func(tf TunnelFrame) {
		t.Helper()
		pt, _ := json.Marshal(tf)
		seq, ct := sc.Seal(pt)
		raw, _ := json.Marshal(Envelope{
			Op: "frame", DeviceID: payload.DeviceID, SessionID: "sess-race",
			Seq: seq, Ct: base64.StdEncoding.EncodeToString(ct),
		})
		if err := conn.Write(ctx, websocket.MessageText, raw); err != nil {
			t.Fatalf("write frame: %v", err)
		}
	}

	// Open 2 concurrent SSE streams (global + topic) like MobileRelayApp does.
	sendFrame(TunnelFrame{Type: "sse_open", ID: "sse-global", Path: "/api/v1/events"})
	sendFrame(TunnelFrame{Type: "sse_open", ID: "sse-topic", Path: "/api/v1/events"})
	for i := 0; i < 2; i++ {
		sseSubs = append(sseSubs, <-sseSubCh)
	}

	readFrame := func() TunnelFrame {
		t.Helper()
		env, err := readEnvelope(ctx, conn)
		if err != nil {
			t.Fatal(err)
		}
		if env.Op != "frame" {
			t.Fatalf("unexpected op=%q err=%q", env.Op, env.Error)
		}
		ctBytes, err := base64.StdEncoding.DecodeString(env.Ct)
		if err != nil {
			t.Fatal(err)
		}
		dec, err := sc.Open(env.Seq, ctBytes)
		if err != nil {
			t.Fatalf("out-of-order / decrypt failure at seq=%d: %v", env.Seq, err)
		}
		var tf TunnelFrame
		if err := json.Unmarshal(dec, &tf); err != nil {
			t.Fatal(err)
		}
		return tf
	}

	drain := func(posts, chunksPerStream int) {
		t.Helper()
		remaining := map[string]int{"sse-global": chunksPerStream, "sse-topic": chunksPerStream}
		for range posts + 2*chunksPerStream {
			tf := readFrame()
			switch tf.Type {
			case "http_res":
				if tf.Status != http.StatusCreated || posts == 0 {
					t.Fatalf("unexpected HTTP response %q status=%d", tf.ID, tf.Status)
				}
				posts--
			case "sse_chunk":
				if remaining[tf.ID] == 0 {
					t.Fatalf("unexpected SSE chunk for %q", tf.ID)
				}
				remaining[tf.ID]--
			default:
				t.Fatalf("unexpected frame type %q", tf.Type)
			}
		}
	}

	drain(0, 1) // One ready event per stream.
	// Keep concurrent HTTP and SSE writes below the send queue limit (70 frames per batch).
	const totalPosts, batchSize = 60, 10
	for start := 0; start < totalPosts; start += batchSize {
		for i := start; i < start+batchSize; i++ {
			sendFrame(TunnelFrame{
				Type:   "http_req",
				ID:     fmt.Sprintf("post-%d", i),
				Method: "POST",
				Path:   "/api/v1/topics/t1/messages",
				Headers: map[string]string{
					"Content-Type": "application/json",
				},
				BodyB64: base64.StdEncoding.EncodeToString([]byte(`{"content":"hello"}`)),
			})
		}

		drain(batchSize, 3*batchSize)
	}

	// Closing a single SSE stream must NOT break the daemon tunnel or subsequent HTTP requests.
	sendFrame(TunnelFrame{Type: "sse_close", ID: "sse-topic"})
	sendFrame(TunnelFrame{
		Type:    "http_req",
		ID:      "post-after-sse-close",
		Method:  "POST",
		Path:    "/api/v1/topics/t1/messages",
		BodyB64: base64.StdEncoding.EncodeToString([]byte(`{"content":"still alive"}`)),
	})
	for {
		tf := readFrame()
		if tf.Type == "http_res" && tf.ID == "post-after-sse-close" {
			break
		}
	}
}

func TestNormalizeRelayHTTPBaseAndUpdateConfigValidation(t *testing.T) {
	t.Parallel()
	validCases := []struct {
		in   string
		want string
	}{
		{"https://relay.example.com", "https://relay.example.com"},
		{"https://relay.example.com/", "https://relay.example.com"},
		{"https://relay.example.com/relay/daemon", "https://relay.example.com"},
		{"wss://relay.example.com:8443/relay/ws", "https://relay.example.com:8443"},
		{"ws://localhost:9000", "http://localhost:9000"},
		{"http://127.0.0.1:8080", "http://127.0.0.1:8080"},
		{"http://[::1]:8080/relay", "http://[::1]:8080"},
		{"relay.example.com", "https://relay.example.com"},
		{"relay.example.com:8443/sub", "https://relay.example.com:8443/sub"},
		{"localhost:8787", "https://localhost:8787"},
		{"127.0.0.1:8787", "https://127.0.0.1:8787"},
	}
	for _, tc := range validCases {
		if got := NormalizeRelayHTTPBase(tc.in); got != tc.want {
			t.Errorf("NormalizeRelayHTTPBase(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	invalidCases := []string{
		"",
		"   ",
		"not-a-url",
		"https://not-a-url",
		"not a url",
		"https://not a url",
		"https://relay.example.com\nfoo",
		"ftp://relay.example.com",
		"javascript:alert(1)",
		"http://",
		"https:///relay",
		"http://127.0.0.1:0",
		"http://127.0.0.1:65536",
		"http://127.0.0.1:abc",
		"http://127.0.0.1:",
		"http://999.999.999.999",
		"https://-bad.example.com",
		"https://relay..example.com",
		"https://bad_host!.example.com",
		"user@relay.example.com",
		"https://user:pass@relay.example.com",
		"foo:8080",
	}
	for _, raw := range invalidCases {
		if got := NormalizeRelayHTTPBase(raw); got != "" {
			t.Errorf("NormalizeRelayHTTPBase(%q) = %q, want empty string", raw, got)
		}
	}

	cfgPath := filepath.Join(t.TempDir(), "relay.json")
	cs, err := newConfigStore(cfgPath)
	if err != nil {
		t.Fatalf("newConfigStore: %v", err)
	}
	bad := "not-a-url"
	if _, err := cs.UpdateConfig(nil, &bad, nil, nil); err == nil {
		t.Fatalf("expected UpdateConfig to reject %q", bad)
	}
	if cfg, _ := cs.snapshot(); cfg.RelayURL != "" {
		t.Fatalf("failed UpdateConfig must not mutate relayUrl, got %q", cfg.RelayURL)
	}

	good := "https://relay.example.com:8443/relay/daemon"
	cfg, err := cs.UpdateConfig(nil, &good, nil, nil)
	if err != nil || cfg.RelayURL != "https://relay.example.com:8443" {
		t.Fatalf("expected valid custom relayUrl to save, got cfg=%+v err=%v", cfg, err)
	}

	empty := ""
	cfg, err = cs.UpdateConfig(nil, &empty, nil, nil)
	if err != nil || cfg.RelayURL != "" {
		t.Fatalf("expected empty relayUrl to reset to default, got cfg=%+v err=%v", cfg, err)
	}
}

func TestIsAllowedRemoteRequestAllowlist(t *testing.T) {
	t.Parallel()
	allowed := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/avatars/cat.png"},
		{http.MethodGet, "/avatars/custom/cat%201.png"},
		{http.MethodGet, "/api/v1/health"},
		{http.MethodGet, "/api/v1/events"},
		{http.MethodGet, "/api/v1/ui-style"},
		{http.MethodPut, "/api/v1/ui-style"},
		{http.MethodGet, "/api/v1/user-profile"},
		{http.MethodPut, "/api/v1/user-profile"},
		{http.MethodGet, "/api/v1/relay/status"},
		{http.MethodGet, "/api/v1/agents"},
		{http.MethodPatch, "/api/v1/agents/a1/profile"},
		{http.MethodGet, "/api/v1/agents/a1/profile/history"},
		{http.MethodPost, "/api/v1/agents/a1/profile/restore"},
		{http.MethodGet, "/api/v1/companion"},
		{http.MethodPatch, "/api/v1/companion/config"},
		{http.MethodPost, "/api/v1/companion/organize"},
		{http.MethodGet, "/api/v1/companion/organize-runs"},
		{http.MethodPost, "/api/v1/companion/memories"},
		{http.MethodPatch, "/api/v1/companion/memories/m1"},
		{http.MethodGet, "/api/v1/companion/memories/m1/history"},
		{http.MethodPost, "/api/v1/companion/memories/m1/restore"},
		{http.MethodPost, "/api/v1/companion/loops"},
		{http.MethodPatch, "/api/v1/companion/loops/l1"},
		{http.MethodDelete, "/api/v1/companion/loops/l1"},
		{http.MethodDelete, "/api/v1/companion/greeting"},
		{http.MethodGet, "/api/v1/schedules"},
		{http.MethodPost, "/api/v1/schedules"},
		{http.MethodPatch, "/api/v1/schedules/s1"},
		{http.MethodDelete, "/api/v1/schedules/s1"},
		{http.MethodPost, "/api/v1/schedules/s1/run"},
		{http.MethodGet, "/api/v1/schedules/s1/runs"},
		{http.MethodPost, "/api/v1/schedules/preview"},
		{http.MethodGet, "/api/v1/memory/status"},
		{http.MethodPut, "/api/v1/memory/config"},
		{http.MethodGet, "/api/v1/memory/items"},
		{http.MethodPost, "/api/v1/memory/items"},
		{http.MethodPut, "/api/v1/memory/items/i1"},
		{http.MethodDelete, "/api/v1/memory/items/i1"},
		{http.MethodPost, "/api/v1/memory/items/i1/archive"},
		{http.MethodPost, "/api/v1/memory/items/i1/restore"},
		{http.MethodGet, "/api/v1/usage/summary"},
		{http.MethodGet, "/api/v1/usage/requests"},
		{http.MethodGet, "/api/v1/usage/heatmap"},
		{http.MethodGet, "/api/v1/usage/quotas"},
		{http.MethodPost, "/api/v1/usage/quotas/refresh"},
		{http.MethodGet, "/api/v1/commons/overview"},
		{http.MethodGet, "/api/v1/commons/tables/lessons/rows"},
		{http.MethodGet, "/api/v1/commons/tables/lessons/row"},
		{http.MethodGet, "/api/v1/groups"},
		{http.MethodPost, "/api/v1/groups"},
		{http.MethodPatch, "/api/v1/groups/g1"},
		{http.MethodPost, "/api/v1/groups/g1/invite"},
		{http.MethodPost, "/api/v1/groups/g1/leave"},
		{http.MethodPost, "/api/v1/groups/sync"},
		{http.MethodPost, "/api/v1/groups/g1/messages"},
		{http.MethodGet, "/api/v1/groups/g1/files/f1"},
		{http.MethodPost, "/api/v1/friends/requests/r1/accept"},
		{http.MethodPost, "/api/v1/friends/requests/r1/reject"},
		{http.MethodPut, "/api/v1/topics/t1/projects"},
		{http.MethodDelete, "/api/v1/topics/t1"},
		{http.MethodPost, "/api/v1/topics/t1/archive-subtree"},
		{http.MethodGet, "/api/v1/topics/auto-pin"},
		{http.MethodPut, "/api/v1/topics/auto-pin"},
		{http.MethodGet, "/api/v1/topics/auto-archive"},
		{http.MethodPut, "/api/v1/topics/auto-archive"},
		{http.MethodGet, "/api/v1/harnesses?refresh=0"},
		{http.MethodGet, "/api/v1/projects"},
		{http.MethodGet, "/api/v1/inbox"},
		{http.MethodGet, "/api/v1/search?q=hello"},
		{http.MethodGet, "/api/v1/approvals?topicId=t1"},
		{http.MethodGet, "/api/v1/approvals/a1/evolution"},
		{http.MethodPost, "/api/v1/approvals/a1/resolve"},
		{http.MethodPost, "/api/v1/approvals/a1/undo"},
		{http.MethodPost, "/api/v1/approvals/a1/cancel"},
		{http.MethodGet, "/api/v1/friends"},
		{http.MethodPatch, "/api/v1/friends/profile"},
		{http.MethodPatch, "/api/v1/friends/f1"},
		{http.MethodPost, "/api/v1/friends/f1/topic"},
		{http.MethodPost, "/api/v1/attachments"},
		{http.MethodGet, "/api/v1/attachments/att-1"},
		{http.MethodDelete, "/api/v1/attachments/att-1?topicId=t1"},
		{http.MethodGet, "/api/v1/works?topicId=t1"},
		{http.MethodPost, "/api/v1/works"},
		{http.MethodGet, "/api/v1/works/w1"},
		{http.MethodPatch, "/api/v1/works/w1"},
		{http.MethodDelete, "/api/v1/works/w1"},
		{http.MethodGet, "/api/v1/works/w1/versions/2/raw?csp=2"},
		{http.MethodGet, "/api/v1/works/w1/versions/2/cover"},
		{http.MethodGet, "/api/v1/plugins/my-cat/assets/avatar.png"},
		{http.MethodGet, "/api/v1/topics"},
		{http.MethodPost, "/api/v1/topics"},
		{http.MethodGet, "/api/v1/topics/t1"},
		{http.MethodPatch, "/api/v1/topics/t1"},
		{http.MethodGet, "/api/v1/topics/t1/events"},
		{http.MethodGet, "/api/v1/topics/t1/messages?limit=30"},
		{http.MethodPost, "/api/v1/topics/t1/messages"},
		{http.MethodGet, "/api/v1/topics/t1/messages/m1/steps"},
		{http.MethodPost, "/api/v1/topics/t1/read"},
		{http.MethodPost, "/api/v1/topics/t1/unread"},
		{http.MethodPost, "/api/v1/topics/t1/dismiss"},
		{http.MethodPost, "/api/v1/topics/t1/cancel"},
		{http.MethodPost, "/api/v1/topics/t1/retry"},
		{http.MethodPost, "/api/v1/topics/t1/routing/preview"},
		{http.MethodGet, "/api/v1/topics/t1/relations"},
		{http.MethodGet, "/api/v1/topics/t1/queue"},
		{http.MethodPatch, "/api/v1/topics/t1/queue/order"},
		{http.MethodPatch, "/api/v1/topics/t1/queue/pause"},
		{http.MethodDelete, "/api/v1/topics/t1/queue"},
		{http.MethodDelete, "/api/v1/topics/t1/queue/q1"},
		{http.MethodPost, "/api/v1/topics/t1/queue/q1/dispatch"},
		{http.MethodGet, "/api/v1/topics/t1/file?path=README.md"},
		{http.MethodGet, "/api/v1/topics/t1/visuals/chart.html"},
		{http.MethodGet, "/api/v1/topics/t1/attachments/att-1"},
	}
	for _, tc := range allowed {
		if !IsAllowedRemoteRequest(tc.method, tc.path) {
			t.Errorf("expected allowed remote request: %s %s", tc.method, tc.path)
		}
	}

	blocked := []struct {
		method string
		path   string
	}{
		// Local filesystem & OS pickers
		{http.MethodPost, "/api/v1/plugins/my-cat/assets/avatar.png"},
		{http.MethodGet, "/api/v1/fs/dirs?path=/"},
		{http.MethodGet, "/api/v1/fs/tree?path=/"},
		{http.MethodPost, "/api/v1/fs/pick"},
		{http.MethodPost, "/api/v1/fs/pick-files"},
		{http.MethodGet, "/api/v1/fs/clipboard-paths"},
		// Library & instruction persistence (CLAUDE.md / AGENTS.md)
		{http.MethodGet, "/api/v1/library"},
		{http.MethodPost, "/api/v1/library/sync"},
		{http.MethodPut, "/api/v1/library/projects/instructions"},
		{http.MethodPut, "/api/v1/library/projects/skills"},
		{http.MethodPost, "/api/v1/library/skills/import"},
		// Topic host actions & workspace mutations
		{http.MethodPost, "/api/v1/topics/t1/file/open"},
		{http.MethodPost, "/api/v1/topics/t1/file/reveal"},
		{http.MethodPost, "/api/v1/topics/t1/file"},
		{http.MethodPost, "/api/v1/topics/t1/fs/create"},
		{http.MethodGet, "/api/v1/topics/t1/fs/search"},
		{http.MethodPut, "/api/v1/topics/t1/fs-watch"},
		{http.MethodGet, "/api/v1/topics/t1/git/status"},
		{http.MethodGet, "/api/v1/topics/t1/git/diff"},
		{http.MethodGet, "/api/v1/topics/t1/worktrees"},
		{http.MethodPost, "/api/v1/topics/t1/worktrees/remove"},
		{http.MethodGet, "/api/v1/topics/t1/files/search"},
		{http.MethodPost, "/api/v1/topics/auto-archive/run"},
		// Works host open
		{http.MethodPost, "/api/v1/works/w1/open"},
		// System, terminals, MCP, accounts, plugins, local, feedback, schedule shell checks, relay config
		{http.MethodGet, "/api/v1/system/runtime"},
		{http.MethodPost, "/api/v1/system/open"},
		{http.MethodPost, "/api/v1/system/restart"},
		{http.MethodGet, "/api/v1/terminals"},
		{http.MethodPost, "/api/v1/terminals"},
		{http.MethodGet, "/api/v1/terminals/term1/ws"},
		{http.MethodPost, "/api/v1/mcp/router"},
		{http.MethodPost, "/api/v1/mcp/router/claude"},
		{http.MethodPost, "/api/v1/browser/mcp"},
		{http.MethodPost, "/api/v1/web-search/mcp"},
		{http.MethodPost, "/api/v1/artifacts/mcp"},
		{http.MethodPost, "/api/v1/memory/mcp"},
		{http.MethodGet, "/api/v1/storage/snapshot"},
		{http.MethodGet, "/api/v1/accounts"},
		{http.MethodGet, "/api/v1/plugins"},
		{http.MethodPost, "/api/v1/schedules/test-check"},
		{http.MethodPost, "/api/v1/schedules/s1/test-check"},
		{http.MethodPost, "/api/v1/schedules/import-paseo"},
		{http.MethodGet, "/api/v1/ingress/sources"},
		{http.MethodPost, "/api/v1/ingest/src1"},
		{http.MethodPost, "/api/v1/local/handover"},
		{http.MethodPost, "/api/v1/local/open-url"},
		{http.MethodGet, "/api/v1/feedback/status"},
		{http.MethodDelete, "/api/v1/companion/memories/m1"},
		{http.MethodPost, "/api/v1/companion/say"},
		// Friend management mutations stay local-only; only the mobile owner-channel
		// friend endpoints above are allowlisted.
		{http.MethodPost, "/api/v1/friends/profile/topic"},
		{http.MethodPost, "/api/v1/friends/add/topic"},
		{http.MethodPost, "/api/v1/friends/send/topic"},
		{http.MethodPost, "/api/v1/friends/probe/topic"},
		{http.MethodPost, "/api/v1/friends/add"},
		{http.MethodPost, "/api/v1/friends/send"},
		{http.MethodPatch, "/api/v1/friends/add"},
		{http.MethodPost, "/api/v1/friends/f1/probe"},
		{http.MethodDelete, "/api/v1/friends/f1"},
		{http.MethodPost, "/api/v1/friends/f1"},
		{http.MethodGet, "/api/v1/friends/send"},
		{http.MethodGet, "/api/v1/friends/profile"},
		{http.MethodPut, "/api/v1/friends/profile"},
		{http.MethodPost, "/api/v1/groups/g1/files/f1/materialize"},
		{http.MethodPut, "/api/v1/relay/config"},
		{http.MethodPost, "/api/v1/relay/pair"},
		{http.MethodDelete, "/api/v1/relay/clients/c1"},
		// Read-only endpoints with mutating methods
		{http.MethodPost, "/api/v1/projects"},
		{http.MethodDelete, "/api/v1/projects/p1"},
		{http.MethodPost, "/api/v1/agents"},
		{http.MethodPatch, "/api/v1/agents/a1"},
		{http.MethodPost, "/api/v1/harnesses/claude/login"},
		{http.MethodPost, "/api/v1/approvals"},
		{http.MethodPost, "/api/v1/approvals/a1/evolution"},
		{http.MethodGet, "/api/v1/approvals/a1/undo"},
		{http.MethodGet, "/api/v1/approvals/a1/resolve"},
		{http.MethodGet, "/api/v1/approvals/a1/cancel"},
		{http.MethodGet, "/api/v1/approvals/a1/feedback-draft"},
		{http.MethodPost, "/api/v1/approvals/a1/feedback-draft"},
		{http.MethodGet, "/api/v1/approvals/a1/unknown"},
		{http.MethodPost, "/api/v1/approvals/a1/unknown"},
		{http.MethodPost, "/api/v1/relay/status"},
		// Traversal / encoded slash / malformed paths
		{http.MethodGet, "/api/v1/topics/t1%2ffile%2fopen"},
		{http.MethodPost, "/api/v1/topics/t1%2ffile%2fopen"},
		{http.MethodGet, "/api/v1/topics/../fs/dirs"},
		{http.MethodGet, "/api/v1/topics/..%2ffs/dirs"},
		{http.MethodGet, "/api/v1/topics/%2e%2e/fs/dirs"},
		{http.MethodGet, "//evil.com/api/v1/topics"},
		{http.MethodGet, "/api/v1//topics"},
		{http.MethodGet, "/api/v1/topics/"},
		{http.MethodGet, `/api/v1/topics/t1\file`},
		{http.MethodGet, "/avatars/../secret.txt"},
		{http.MethodGet, "/avatars/..%2fsecret.txt"},
		{http.MethodGet, "api/v1/topics"},
		{http.MethodGet, "/"},
	}
	for _, tc := range blocked {
		if IsAllowedRemoteRequest(tc.method, tc.path) {
			t.Errorf("expected blocked remote request: %s %s", tc.method, tc.path)
		}
	}

	// SSE paths must only allow global and topic event streams.
	for _, p := range []string{"/api/v1/events", "/api/v1/topics/t1/events", "/api/v1/topics/t1/events?clientId=abc"} {
		if !isAllowedRemoteSSEPath(p) {
			t.Errorf("expected allowed SSE path: %s", p)
		}
	}
	for _, p := range []string{"/api/v1/topics", "/api/v1/fs/dirs", "/api/v1/topics/t1/file", "/api/v1/topics/auto-pin/events"} {
		if isAllowedRemoteSSEPath(p) {
			t.Errorf("expected blocked SSE path: %s", p)
		}
	}
}

func TestConfigStoreUpdateValidationAndSaveFailureNoMemoryPollution(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "relay.json")
	cs, err := newConfigStore(cfgPath)
	if err != nil {
		t.Fatalf("newConfigStore: %v", err)
	}

	initEnabled := true
	initURL := "https://good-relay.example.com"
	initTok := "good-token"
	initName := "Initial Mac"
	if _, err := cs.UpdateConfig(&initEnabled, &initURL, &initTok, &initName); err != nil {
		t.Fatalf("initial UpdateConfig: %v", err)
	}
	wantInitial, _ := cs.snapshot()

	// 1. Valid relayUrl + token paired with overlong deviceName must not mutate memory.
	badURL := "http://127.0.0.1:9"
	badTok := "rejected-token"
	overlongName := strings.Repeat("a", store.MaxTitleRunes+1)
	if _, err := cs.UpdateConfig(nil, &badURL, &badTok, &overlongName); err == nil {
		t.Fatalf("expected error for overlong deviceName")
	}
	if got, _ := cs.snapshot(); !reflect.DeepEqual(got, wantInitial) {
		t.Fatalf("overlong deviceName polluted memory: got %+v, want %+v", got, wantInitial)
	}

	// Subsequent valid update must not flush rejected fields to disk.
	disabled := false
	if _, err := cs.UpdateConfig(&disabled, nil, nil, nil); err != nil {
		t.Fatalf("follow-up UpdateConfig(enabled=false): %v", err)
	}
	reloaded, err := newConfigStore(cfgPath)
	if err != nil {
		t.Fatalf("reload configStore: %v", err)
	}
	reloadedCfg, _ := reloaded.snapshot()
	if reloadedCfg.RelayURL != initURL || reloadedCfg.Token != initTok || reloadedCfg.DeviceName != initName || reloadedCfg.Enabled {
		t.Fatalf("rejected values leaked to disk: %+v", reloadedCfg)
	}

	// 2. enabled=true when effective relayUrl is empty must not mutate relayUrl/token/deviceName.
	origDefault := DefaultOfficialRelayURL
	DefaultOfficialRelayURL = ""
	t.Cleanup(func() { DefaultOfficialRelayURL = origDefault })

	beforeNoURL, _ := cs.snapshot()
	enTrue := true
	emptyURL := ""
	nextTok := "should-not-stick"
	nextName := "Should Not Stick"
	if _, err := cs.UpdateConfig(&enTrue, &emptyURL, &nextTok, &nextName); err == nil {
		t.Fatalf("expected error when enabling with empty effective relayUrl")
	}
	if got, _ := cs.snapshot(); !reflect.DeepEqual(got, beforeNoURL) {
		t.Fatalf("failed enable-without-url polluted memory: got %+v, want %+v", got, beforeNoURL)
	}

	// Restore default URL and pair one client so we can test disk write failures across all mutators.
	DefaultOfficialRelayURL = origDefault
	if _, err := cs.CreatePairing(); err != nil {
		t.Fatalf("CreatePairing: %v", err)
	}
	transcript := []byte("pair-transcript-1")
	proof := ComputePairProof(cs.ticket.secret, transcript)
	newlyPaired, err := cs.AuthenticateClient("client-1", "pub-1", "My Phone", "desktop", transcript, proof)
	if err != nil || !newlyPaired {
		t.Fatalf("AuthenticateClient initial pair: newlyPaired=%v err=%v", newlyPaired, err)
	}
	if snap, _ := cs.snapshot(); len(snap.Clients) != 1 || snap.Clients[0].ClientKind != "desktop" {
		t.Fatalf("expected desktop clientKind to persist, got %+v", snap.Clients)
	}

	// 3. Simulate disk persistence failure by pointing cs.path beneath a regular file (portable across Unix & Windows).
	blocker := filepath.Join(dir, "not-a-dir")
	if err := os.WriteFile(blocker, []byte("x"), 0o600); err != nil {
		t.Fatalf("create blocker file: %v", err)
	}
	origPath := cs.path
	cs.path = filepath.Join(blocker, "relay.json")
	defer func() { cs.path = origPath }()

	beforeDiskFail, _ := cs.snapshot()

	// 3a. UpdateConfig save failure must not mutate memory.
	altURL := "https://unsaved.example.com"
	altTok := "unsaved-tok"
	altName := "Unsaved Mac"
	if _, err := cs.UpdateConfig(&enTrue, &altURL, &altTok, &altName); err == nil {
		t.Fatalf("expected UpdateConfig to fail when save fails")
	}
	if got, _ := cs.snapshot(); !reflect.DeepEqual(got, beforeDiskFail) {
		t.Fatalf("UpdateConfig save failure polluted memory: got %+v, want %+v", got, beforeDiskFail)
	}

	// 3b. AuthenticateClient (new pairing) save failure must not add client to memory or drop ticket.
	if _, err := cs.CreatePairing(); err != nil {
		t.Fatalf("CreatePairing before save failure: %v", err)
	}
	transcript2 := []byte("pair-transcript-2")
	proof2 := ComputePairProof(cs.ticket.secret, transcript2)
	if paired, err := cs.AuthenticateClient("client-2", "pub-2", "Ghost Phone", "unknown-kind", transcript2, proof2); err == nil || paired {
		t.Fatalf("expected AuthenticateClient to fail when save fails, got paired=%v err=%v", paired, err)
	}
	if got, _ := cs.snapshot(); !reflect.DeepEqual(got, beforeDiskFail) {
		t.Fatalf("AuthenticateClient save failure polluted memory: got %+v, want %+v", got, beforeDiskFail)
	}
	if cs.ticket == nil {
		t.Fatalf("AuthenticateClient save failure must not consume pairing ticket")
	}

	// 3c. RenameClient save failure must not mutate client name in memory.
	if err := cs.RenameClient("client-1", "Renamed Unsaved"); err == nil {
		t.Fatalf("expected RenameClient to fail when save fails")
	}
	if got, _ := cs.snapshot(); !reflect.DeepEqual(got, beforeDiskFail) {
		t.Fatalf("RenameClient save failure polluted memory: got %+v, want %+v", got, beforeDiskFail)
	}

	// 3d. RevokeClient save failure must not remove client from memory.
	if _, err := cs.revoke("", "client-1"); err == nil {
		t.Fatalf("expected RevokeClient to fail when save fails")
	}
	if got, _ := cs.snapshot(); !reflect.DeepEqual(got, beforeDiskFail) {
		t.Fatalf("RevokeClient save failure polluted memory: got %+v, want %+v", got, beforeDiskFail)
	}
}

func TestEncodeTunnelHTTPResponseForwardsResizedHeader(t *testing.T) {
	t.Parallel()
	rec := httptest.NewRecorder()
	rec.Header().Set("Content-Type", "image/jpeg")
	rec.Header().Set("X-Clowder-Resized", "1")
	rec.WriteHeader(http.StatusOK)
	_, _ = rec.Write([]byte("jpeg-bytes"))

	frame := encodeTunnelHTTPResponse("req-1", rec, false)
	if frame.Headers["Content-Type"] != "image/jpeg" {
		t.Fatalf("Content-Type = %q, want image/jpeg", frame.Headers["Content-Type"])
	}
	if frame.Headers["X-Clowder-Resized"] != "1" {
		t.Fatalf("X-Clowder-Resized = %q, want 1", frame.Headers["X-Clowder-Resized"])
	}

	plainRec := httptest.NewRecorder()
	plainRec.Header().Set("Content-Type", "image/png")
	plainRec.WriteHeader(http.StatusOK)
	plainFrame := encodeTunnelHTTPResponse("req-2", plainRec, false)
	if _, ok := plainFrame.Headers["X-Clowder-Resized"]; ok {
		t.Fatalf("unexpected X-Clowder-Resized header on non-resized response: %+v", plainFrame.Headers)
	}
}

func TestHubStaticWebFamilyAvatarFallback(t *testing.T) {
	t.Parallel()
	webp := []byte("RIFF\x04\x00\x00\x00WEBP")
	hub := NewHub("", fstest.MapFS{
		"index.html":               {Data: []byte("<html></html>")},
		"avatars/family/opus.webp": {Data: webp},
	}, "test")
	t.Cleanup(hub.Close)
	rec := httptest.NewRecorder()
	hub.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/avatars/family/opus.png", nil))
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "image/webp" || rec.Body.String() != string(webp) {
		t.Fatalf("family png fallback: status=%d ct=%q body=%q", rec.Code, rec.Header().Get("Content-Type"), rec.Body.String())
	}
}

func TestProbeRelayHealth(t *testing.T) {
	t.Parallel()
	hub := NewHub("", nil, "probe-1.0")
	t.Cleanup(hub.Close)
	healthySrv := httptest.NewServer(hub.Handler())
	t.Cleanup(healthySrv.Close)

	captivePortal := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("<html><body>SWG login required</body></html>"))
	}))
	t.Cleanup(captivePortal.Close)

	errSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	t.Cleanup(errSrv.Close)

	closedSrv := httptest.NewServer(http.NewServeMux())
	closedURL := closedSrv.URL
	closedSrv.Close()

	for _, tc := range []struct {
		name string
		url  string
		want bool
	}{
		{name: "healthy hub", url: healthySrv.URL + "/", want: true},
		{name: "html captive portal", url: captivePortal.URL, want: false},
		{name: "503 server", url: errSrv.URL, want: false},
		{name: "closed port", url: closedURL, want: false},
		{name: "empty url", url: "", want: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := ProbeRelayHealth(context.Background(), tc.url, 500*time.Millisecond); got != tc.want {
				t.Fatalf("ProbeRelayHealth(%q) = %v, want %v", tc.url, got, tc.want)
			}
		})
	}
}
