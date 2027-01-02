package relay

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

type daemonSession struct {
	sessionID     string
	clientID      string
	cipher        *SessionCipher
	conn          *websocket.Conn
	writeMu       *sync.Mutex
	isDirect      bool
	isOwnedNode   bool
	mu            sync.Mutex
	sseCancel     map[string]context.CancelFunc
	wsConns       map[string]*tunnelWSConn
	streamCancels map[string]context.CancelFunc
	maxStreamSeq  uint64
	seenStreamSeq map[uint64]struct{}
	closed        bool
}

func (s *daemonSession) closeAllSSE() {
	s.mu.Lock()
	s.closed = true
	cancels := s.sseCancel
	s.sseCancel = nil
	wsConns := s.wsConns
	s.wsConns = nil
	streamCancels := s.streamCancels
	s.streamCancels = nil
	s.seenStreamSeq = nil
	s.mu.Unlock()
	for _, fn := range cancels {
		fn()
	}
	for _, wc := range wsConns {
		wc.closeLocal()
	}
	for _, fn := range streamCancels {
		fn()
	}
}

func (s *daemonSession) registerSSE(id string, cancel context.CancelFunc) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return false
	}
	if prev := s.sseCancel[id]; prev != nil {
		prev()
	}
	s.sseCancel[id] = cancel
	return true
}

func (s *daemonSession) unregisterSSE(id string) {
	s.mu.Lock()
	if s.sseCancel != nil {
		delete(s.sseCancel, id)
	}
	s.mu.Unlock()
}

func (s *daemonSession) cancelSSE(id string) {
	s.mu.Lock()
	cancel := s.sseCancel[id]
	delete(s.sseCancel, id)
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (s *daemonSession) registerWS(id string, wc *tunnelWSConn) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return false
	}
	if s.wsConns == nil {
		s.wsConns = make(map[string]*tunnelWSConn)
	}
	if prev := s.wsConns[id]; prev != nil {
		prev.closeLocal()
	}
	s.wsConns[id] = wc
	return true
}

func (s *daemonSession) unregisterWS(id string, wc *tunnelWSConn) {
	s.mu.Lock()
	if s.wsConns != nil && s.wsConns[id] == wc {
		delete(s.wsConns, id)
	}
	s.mu.Unlock()
}

func (s *daemonSession) getWS(id string) *tunnelWSConn {
	s.mu.Lock()
	wc := s.wsConns[id]
	s.mu.Unlock()
	return wc
}

func (s *daemonSession) takeWS(id string) *tunnelWSConn {
	s.mu.Lock()
	wc := s.wsConns[id]
	if wc != nil {
		delete(s.wsConns, id)
	}
	s.mu.Unlock()
	return wc
}

func (s *daemonSession) openDirectStream(streamID string, streamSeq uint64, cancel context.CancelFunc) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return "session_closed", false
	}
	if s.maxStreamSeq > maxUsedStreamsPerSess && streamSeq <= s.maxStreamSeq-maxUsedStreamsPerSess {
		return "replayed_stream", false
	}
	if s.seenStreamSeq == nil {
		s.seenStreamSeq = make(map[uint64]struct{})
	}
	if _, dup := s.seenStreamSeq[streamSeq]; dup {
		return "replayed_stream", false
	}
	s.seenStreamSeq[streamSeq] = struct{}{}
	if streamSeq > s.maxStreamSeq {
		s.maxStreamSeq = streamSeq
		if s.maxStreamSeq > maxUsedStreamsPerSess && len(s.seenStreamSeq) > maxUsedStreamsPerSess {
			cutoff := s.maxStreamSeq - maxUsedStreamsPerSess
			for oldSeq := range s.seenStreamSeq {
				if oldSeq <= cutoff {
					delete(s.seenStreamSeq, oldSeq)
				}
			}
		}
	}
	if s.streamCancels == nil {
		s.streamCancels = make(map[string]context.CancelFunc)
	}
	s.streamCancels[streamID] = cancel
	return "", true
}

func (s *daemonSession) unregisterDirectStream(streamID string) {
	s.mu.Lock()
	delete(s.streamCancels, streamID)
	s.mu.Unlock()
}

const (
	relayMinBackoff        = 500 * time.Millisecond
	relayMaxBackoff        = 2 * time.Minute
	relayDisconnectLogWait = 5 * time.Minute
)

type reconnectPolicy struct {
	backoff    time.Duration
	lastLogAt  time.Time
	suppressed int
}

func (p *reconnectPolicy) reset() { *p = reconnectPolicy{} }

func (p *reconnectPolicy) nextDelay() time.Duration {
	if p.backoff <= 0 {
		p.backoff = relayMinBackoff
	}
	wait := jitterDuration(p.backoff)
	p.backoff = min(p.backoff*2, relayMaxBackoff)
	return wait
}

func (p *reconnectPolicy) shouldLogDisconnect(now time.Time) (bool, int) {
	if p.lastLogAt.IsZero() || now.Sub(p.lastLogAt) >= relayDisconnectLogWait {
		suppressed := p.suppressed
		p.lastLogAt, p.suppressed = now, 0
		return true, suppressed
	}
	p.suppressed++
	return false, 0
}

func (m *Manager) runSingleConn(parentCtx context.Context, cfg Config, effURL string, isCustom bool, id *IdentityKey) (bool, error) {
	wsURL := BuildDaemonWSURL(effURL)
	if wsURL == "" {
		return false, ErrInvalidRelayURL
	}
	ctx, cancel := context.WithCancel(parentCtx)
	var work sync.WaitGroup
	defer work.Wait()
	defer cancel()

	conn, err := m.dialAndRegisterRelay(ctx, cfg, wsURL, isCustom, id)
	if err != nil {
		return false, err
	}
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	connectedAt := time.Now()
	watched := m.activateRelayConn(conn, cancel)
	log.Printf("relay: connected to %s as %s (%s)", effURL, cfg.DeviceName, id.DeviceID())
	if len(watched) > 0 {
		_ = writeEnvelope(ctx, conn, &m.writeMu, Envelope{Op: "peer_watch", DeviceIDs: watched})
	}
	startPingLoop(ctx, conn, cancel, func() {
		log.Printf("relay: ping timeout after %d consecutive misses (uptime %s), reconnecting", wsPingMaxMisses, time.Since(connectedAt).Round(time.Second))
	})
	defer m.deactivateRelayConn(conn)

	for {
		env, err := readEnvelope(ctx, conn)
		if err != nil {
			return true, err
		}
		m.dispatchRelayEnvelope(ctx, conn, cfg, id, env, &work)
	}
}

func (m *Manager) sendSessionError(ctx context.Context, conn *websocket.Conn, sessionID, msg string) {
	_ = writeEnvelope(ctx, conn, &m.writeMu, Envelope{
		Op:        "error",
		SessionID: sessionID,
		Error:     msg,
	})
}

type remoteTunnelCtxKey struct{}
type directTunnelCtxKey struct{}
type remoteClientIDCtxKey struct{}

// IsRemoteTunnel reports whether an HTTP request arrived via an authenticated E2EE tunnel
// (either blind relay or direct LAN). Security/permission boundaries always consult this.
func IsRemoteTunnel(ctx context.Context) bool {
	v, _ := ctx.Value(remoteTunnelCtxKey{}).(bool)
	return v
}

// WithRemoteTunnel marks ctx as originating from an authenticated E2EE tunnel.
func WithRemoteTunnel(ctx context.Context) context.Context {
	return context.WithValue(ctx, remoteTunnelCtxKey{}, true)
}

// IsDirectTunnel reports whether an HTTP request arrived via a direct LAN E2EE tunnel
// (not relayed through a public hub).
func IsDirectTunnel(ctx context.Context) bool {
	v, _ := ctx.Value(directTunnelCtxKey{}).(bool)
	return v
}

// WithDirectTunnel marks ctx as originating from a direct LAN E2EE tunnel.
func WithDirectTunnel(ctx context.Context) context.Context {
	return context.WithValue(ctx, directTunnelCtxKey{}, true)
}

// IsRelayOnlyTunnel reports whether an HTTP request is traversing a public/blind relay tunnel
// subject to relay frame-size and bandwidth caps (false for localhost and direct LAN tunnels).
func IsRelayOnlyTunnel(ctx context.Context) bool {
	return IsRemoteTunnel(ctx) && !IsDirectTunnel(ctx)
}

// RemoteClientID returns the authenticated E2EE client ID attached to a tunneled HTTP request context.
func RemoteClientID(ctx context.Context) string {
	v, _ := ctx.Value(remoteClientIDCtxKey{}).(string)
	return v
}

// WithRemoteClientID attaches the authenticated E2EE tunnel client ID to ctx.
func WithRemoteClientID(ctx context.Context, clientID string) context.Context {
	return context.WithValue(ctx, remoteClientIDCtxKey{}, strings.TrimSpace(clientID))
}

var errFrameTooLarge = errors.New("encrypted relay frame exceeds safe limit")

type tunnelSSEWriter struct {
	header    http.Header
	code      int
	sendChunk func(string) error
	onErr     func()
}

func (m *Manager) handleHandshakeInitOn(ctx context.Context, conn *websocket.Conn, writeMu *sync.Mutex, isDirect bool, id *IdentityKey, env Envelope) {
	if env.SessionID == "" || len(env.Payload) == 0 {
		return
	}
	if ctx.Err() != nil || m.CheckRemoteAccess() != nil {
		m.sendSessionErrorWithMu(ctx, conn, writeMu, env.SessionID, "remote_devices_disabled")
		return
	}
	initMsg, t1, errMsg := verifyHandshakeInit(id.DeviceID(), env.Payload)
	if errMsg != "" {
		m.sendSessionErrorWithMu(ctx, conn, writeMu, env.SessionID, errMsg)
		return
	}

	var pairProof []byte
	if initMsg.PairProof != "" {
		pairProof, _ = DecodeB64U(initMsg.PairProof)
	}
	newlyPaired, authErr := m.store.AuthenticateClient(initMsg.ClientID, initMsg.ClientSignPub, initMsg.ClientName, initMsg.ClientKind, t1, pairProof)
	if authErr != nil && initMsg.Voucher != nil && authErr.Error() == "client not paired" {
		newlyPaired, authErr = m.store.AuthenticateClientWithVoucher(
			id.DeviceID(), initMsg.ClientID, initMsg.ClientSignPub, initMsg.ClientName, initMsg.ClientKind, initMsg.Voucher,
		)
	}
	if authErr != nil {
		m.sendSessionErrorWithMu(ctx, conn, writeMu, env.SessionID, authErr.Error())
		return
	}

	preCfg, _ := m.store.snapshot()
	isOwnedNode := preCfg.isAuthorizedOwnedNode(initMsg.ClientID, initMsg.ClientSignPub)
	respRaw, cipherObj, errMsg := m.buildHandshakeResponse(id, env.SessionID, initMsg, newlyPaired, isOwnedNode)
	if errMsg != "" {
		m.sendSessionErrorWithMu(ctx, conn, writeMu, env.SessionID, errMsg)
		return
	}

	sess := &daemonSession{
		sessionID:   env.SessionID,
		clientID:    initMsg.ClientID,
		cipher:      cipherObj,
		conn:        conn,
		writeMu:     writeMu,
		isDirect:    isDirect,
		isOwnedNode: isOwnedNode,
		sseCancel:   make(map[string]context.CancelFunc),
		wsConns:     make(map[string]*tunnelWSConn),
	}
	if errCode := m.attachHandshakeSession(ctx, conn, sess, initMsg.ClientSignPub, isDirect); errCode != "" {
		m.sendSessionErrorWithMu(ctx, conn, writeMu, env.SessionID, errCode)
		return
	}

	if err := writeEnvelope(ctx, conn, writeMu, Envelope{
		Op:        "hs_resp",
		DeviceID:  id.DeviceID(),
		SessionID: env.SessionID,
		Payload:   respRaw,
	}); err != nil {
		m.closeSession(conn, env.SessionID)
		return
	}

	if newlyPaired {
		m.notifyNewlyPairedClient(initMsg.ClientID)
	}
	m.notifyStatus()
}

func (m *Manager) sendSessionErrorWithMu(ctx context.Context, conn *websocket.Conn, writeMu *sync.Mutex, sessionID, msg string) {
	if writeMu == nil {
		writeMu = &m.writeMu
	}
	_ = writeEnvelope(ctx, conn, writeMu, Envelope{
		Op:        "error",
		SessionID: sessionID,
		Error:     msg,
	})
}

func verifyHandshakeInit(devID string, payload json.RawMessage) (HandshakeInit, []byte, string) {
	var initMsg HandshakeInit
	if err := json.Unmarshal(payload, &initMsg); err != nil {
		return HandshakeInit{}, nil, "invalid handshake payload"
	}
	clientPubRaw, err := DecodeB64U(initMsg.ClientSignPub)
	if err != nil {
		return HandshakeInit{}, nil, "invalid client public key"
	}
	if initMsg.ClientID == "" || initMsg.ClientID != KeyIDFromPublicBytes(clientPubRaw) {
		return HandshakeInit{}, nil, "client id mismatch"
	}
	sigRaw, err := DecodeB64U(initMsg.Sig)
	if err != nil {
		return HandshakeInit{}, nil, "invalid client signature"
	}
	t1 := BuildHandshakeInitTranscript(devID, initMsg.ClientID, initMsg.ClientEphPub, initMsg.ClientNonce)
	if !VerifyRawSignature(clientPubRaw, t1, sigRaw) {
		return HandshakeInit{}, nil, "client signature verification failed"
	}
	return initMsg, t1, ""
}

func (m *Manager) buildHandshakeResponse(id *IdentityKey, sessionID string, initMsg HandshakeInit, newlyPaired, isOwnedNode bool) ([]byte, *SessionCipher, string) {
	clientEphRaw, err := DecodeB64U(initMsg.ClientEphPub)
	if err != nil {
		return nil, nil, "invalid ephemeral key"
	}
	daemonEph, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, nil, "ephemeral keygen failed"
	}
	daemonNonce, err := RandomBytes(16)
	if err != nil {
		return nil, nil, "nonce gen failed"
	}
	devID := id.DeviceID()
	daemonEphB64 := B64U(daemonEph.PublicKey().Bytes())
	daemonNonceB64 := B64U(daemonNonce)
	t2 := BuildHandshakeRespTranscript(devID, initMsg.ClientID, initMsg.ClientEphPub, initMsg.ClientNonce, daemonEphB64, daemonNonceB64)
	respSig, err := id.Sign(t2)
	if err != nil {
		return nil, nil, "sign resp failed"
	}
	cipherObj, err := DeriveSessionCipher(sessionID, daemonEph, clientEphRaw, t2, true)
	if err != nil {
		return nil, nil, "derive session key failed"
	}
	curCfg, _ := m.store.snapshot()
	respRaw, _ := json.Marshal(HandshakeResp{
		DeviceID:      devID,
		DeviceName:    curCfg.DeviceName,
		DaemonVersion: m.version,
		DaemonEphPub:  daemonEphB64,
		DaemonNonce:   daemonNonceB64,
		Paired:        newlyPaired,
		FullControl:   isOwnedNode,
		Sig:           B64U(respSig),
	})
	return respRaw, cipherObj, ""
}

func (m *Manager) notifyNewlyPairedClient(clientID string) {
	onPaired := m.pairedCallback()
	if onPaired == nil {
		return
	}
	curCfg, _ := m.store.snapshot()
	for _, c := range curCfg.Clients {
		if c.ClientID == clientID {
			onPaired(c)
			break
		}
	}
}

func (m *Manager) sendEncryptedFrame(ctx context.Context, conn *websocket.Conn, sess *daemonSession, tf TunnelFrame) error {
	pt, err := json.Marshal(tf)
	if err != nil {
		return err
	}
	// Pre-check size BEFORE advancing cipher seq so oversized payloads never desync seq
	// or trigger StatusMessageTooBig (which would tear down the entire daemon WebSocket).
	// Ciphertext + GCM tag (~28B) base64-encodes to ~4/3 of plaintext plus envelope JSON overhead.
	if (len(pt)+64)*4/3+256 > wsMaxSendEnvelope {
		return errFrameTooLarge
	}
	// Hold the connection write mutex across Seal + WebSocket write so monotonic cipher seqs strictly
	// match wire order even when HTTP and SSE goroutines send concurrently.
	wmu := sess.writeMu
	if wmu == nil {
		wmu = &m.writeMu
	}
	wmu.Lock()
	defer wmu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	seq, ct := sess.cipher.Seal(pt)
	raw, err := json.Marshal(Envelope{
		Op:        "frame",
		SessionID: sess.sessionID,
		Seq:       seq,
		Ct:        base64.StdEncoding.EncodeToString(ct),
	})
	if err != nil {
		return err
	}
	wctx, cancel := context.WithTimeout(ctx, wsWriteTimeout)
	defer cancel()
	return conn.Write(wctx, websocket.MessageText, raw)
}

func (m *Manager) handleEncryptedFrame(ctx context.Context, conn *websocket.Conn, env Envelope, work *sync.WaitGroup) {
	sess := m.sessionFor(env.SessionID)
	if sess == nil || (sess.conn != nil && sess.conn != conn) {
		return
	}
	ct, err := base64.StdEncoding.DecodeString(env.Ct)
	if err != nil {
		m.closeSession(conn, env.SessionID)
		return
	}
	pt, err := sess.cipher.Open(env.Seq, ct)
	if err != nil {
		log.Printf("relay: session %s closed: decrypt frame seq=%d failed: %v", env.SessionID, env.Seq, err)
		// Replay or tampered ciphertext — terminate session immediately.
		wmu := sess.writeMu
		if wmu == nil {
			wmu = &m.writeMu
		}
		m.closeSession(conn, env.SessionID)
		_ = writeEnvelope(ctx, conn, wmu, Envelope{
			Op:        "session_close",
			SessionID: env.SessionID,
			Error:     "decryption_failed",
		})
		return
	}
	var tf TunnelFrame
	if err := json.Unmarshal(pt, &tf); err != nil {
		return
	}

	switch tf.Type {
	case "ping":
		work.Go(func() {
			_ = m.sendEncryptedFrame(ctx, conn, sess, TunnelFrame{Type: "pong", ID: tf.ID})
		})
	case "http_req":
		work.Go(func() { m.dispatchHTTP(ctx, conn, sess, tf) })
	case "sse_open":
		work.Go(func() { m.dispatchSSE(ctx, conn, sess, tf) })
	case "sse_close":
		sess.cancelSSE(tf.ID)
	case "ws_open":
		m.dispatchWS(ctx, conn, sess, tf, work)
	case "ws_msg":
		m.handleWSMsg(sess, tf)
	case "ws_close":
		m.handleWSClose(sess, tf)
	}
}

func (m *Manager) dispatchHTTP(ctx context.Context, conn *websocket.Conn, sess *daemonSession, tf TunnelFrame) {
	if m.localHandler == nil {
		_ = m.sendEncryptedFrame(ctx, conn, sess, TunnelFrame{
			Type: "http_res", ID: tf.ID, Status: http.StatusServiceUnavailable, Error: "local handler unavailable",
		})
		return
	}
	method := strings.ToUpper(strings.TrimSpace(tf.Method))
	if method == "" {
		method = http.MethodGet
	}
	if !isAllowedTunnelRequest(sess.isOwnedNode, method, tf.Path) {
		_ = m.sendEncryptedFrame(ctx, conn, sess, TunnelFrame{
			Type: "http_res", ID: tf.ID, Status: http.StatusForbidden,
			Headers: map[string]string{"Content-Type": "application/json"},
			BodyB64: base64.StdEncoding.EncodeToString([]byte(`{"error":"endpoint blocked over remote tunnel"}`)),
		})
		return
	}
	req, acceptGzip, errMsg := buildTunnelHTTPRequest(ctx, sess.clientID, sess.isDirect, sess.isOwnedNode, method, tf)
	if errMsg != "" {
		_ = m.sendEncryptedFrame(ctx, conn, sess, TunnelFrame{
			Type: "http_res", ID: tf.ID, Status: http.StatusBadRequest, Error: errMsg,
		})
		return
	}

	rec := httptest.NewRecorder()
	m.localHandler.ServeHTTP(rec, req)
	if err := m.sendEncryptedFrame(ctx, conn, sess, encodeTunnelHTTPResponse(tf.ID, rec, acceptGzip)); errors.Is(err, errFrameTooLarge) {
		log.Printf("relay: blocked oversized http_res (%d bytes) for %s %s to protect tunnel", rec.Body.Len(), method, tf.Path)
		_ = m.sendEncryptedFrame(ctx, conn, sess, TunnelFrame{
			Type:    "http_res",
			ID:      tf.ID,
			Status:  http.StatusRequestEntityTooLarge,
			Headers: map[string]string{"Content-Type": "application/json"},
			BodyB64: base64.StdEncoding.EncodeToString([]byte(`{"error":"response too large for remote tunnel"}`)),
		})
	}
}

func buildTunnelHTTPRequest(ctx context.Context, clientID string, isDirect, isOwnedNode bool, method string, tf TunnelFrame) (*http.Request, bool, string) {
	var body io.Reader
	if tf.BodyB64 != "" {
		raw, err := base64.StdEncoding.DecodeString(tf.BodyB64)
		if err != nil {
			return nil, false, "invalid base64 body"
		}
		body = bytes.NewReader(raw)
	}
	if !strings.HasPrefix(tf.Path, "/") || strings.HasPrefix(tf.Path, "//") || strings.ContainsAny(tf.Path, "\r\n\x00") {
		return nil, false, "invalid request path"
	}
	reqCtx := WithRemoteClientID(WithRemoteTunnel(ctx), clientID)
	if isDirect {
		reqCtx = WithDirectTunnel(reqCtx)
	}
	if isOwnedNode {
		reqCtx = WithOwnedNodeTunnel(reqCtx)
	}
	req, err := http.NewRequestWithContext(reqCtx, method, "http://127.0.0.1"+tf.Path, body)
	if err != nil {
		return nil, false, err.Error()
	}
	req.Host = "127.0.0.1"
	req.RemoteAddr = "127.0.0.1:0"
	acceptGzip := false
	for k, v := range tf.Headers {
		lk := strings.ToLower(k)
		if lk == "x-clowder-accept-gzip" {
			acceptGzip = strings.TrimSpace(v) == "1"
			continue
		}
		if lk == "origin" || lk == "host" || lk == "referer" {
			continue
		}
		req.Header.Set(k, v)
	}
	return req, acceptGzip, ""
}

func encodeTunnelHTTPResponse(id string, rec *httptest.ResponseRecorder, acceptGzip bool) TunnelFrame {
	respHeaders := make(map[string]string)
	for _, k := range []string{"Content-Type", "Cache-Control", "ETag", "X-Clowder-Resized"} {
		if v := rec.Header().Get(k); v != "" {
			respHeaders[k] = v
		}
	}
	resFrame := TunnelFrame{Type: "http_res", ID: id, Status: rec.Code, Headers: respHeaders}
	if rec.Body.Len() > 0 {
		rawBody := rec.Body.Bytes()
		if acceptGzip && len(rawBody) >= 1024 {
			var gzBuf bytes.Buffer
			if zw, err := gzip.NewWriterLevel(&gzBuf, gzip.BestSpeed); err == nil {
				_, wErr := zw.Write(rawBody)
				cErr := zw.Close()
				if wErr == nil && cErr == nil && gzBuf.Len() < len(rawBody) {
					resFrame.BodyEnc = "gzip"
					rawBody = gzBuf.Bytes()
				}
			}
		}
		resFrame.BodyB64 = base64.StdEncoding.EncodeToString(rawBody)
	}
	return resFrame
}

func (m *Manager) dispatchSSE(ctx context.Context, conn *websocket.Conn, sess *daemonSession, tf TunnelFrame) {
	if m.localHandler == nil || !isAllowedRemoteSSEPath(tf.Path) {
		_ = m.sendEncryptedFrame(ctx, conn, sess, TunnelFrame{Type: "sse_close", ID: tf.ID, Error: "forbidden"})
		return
	}
	baseCtx := WithRemoteClientID(WithRemoteTunnel(ctx), sess.clientID)
	if sess.isDirect {
		baseCtx = WithDirectTunnel(baseCtx)
	}
	if sess.isOwnedNode {
		baseCtx = WithOwnedNodeTunnel(baseCtx)
	}
	sseCtx, sseCancel := context.WithCancel(baseCtx)
	if !sess.registerSSE(tf.ID, sseCancel) {
		sseCancel()
		return
	}

	defer func() {
		sseCancel()
		sess.unregisterSSE(tf.ID)
		_ = m.sendEncryptedFrame(ctx, conn, sess, TunnelFrame{Type: "sse_close", ID: tf.ID})
	}()

	req, err := http.NewRequestWithContext(sseCtx, http.MethodGet, "http://127.0.0.1"+tf.Path, nil)
	if err != nil {
		return
	}
	req.Host = "127.0.0.1"
	req.RemoteAddr = "127.0.0.1:0"
	req.Header.Set("Accept", "text/event-stream")

	w := &tunnelSSEWriter{
		header: make(http.Header),
		sendChunk: func(chunk string) error {
			if err := sseCtx.Err(); err != nil {
				return err
			}
			// Use the tunnel connection ctx (not per-stream sseCtx) for conn.Write so
			// canceling one SSE stream never aborts a shared WebSocket write.
			return m.sendEncryptedFrame(ctx, conn, sess, TunnelFrame{Type: "sse_chunk", ID: tf.ID, Chunk: chunk})
		},
		onErr: sseCancel,
	}
	m.localHandler.ServeHTTP(w, req)
}

func (w *tunnelSSEWriter) Header() http.Header { return w.header }
func (w *tunnelSSEWriter) WriteHeader(code int) {
	if w.code == 0 {
		w.code = code
	}
}
func (w *tunnelSSEWriter) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if err := w.sendChunk(string(p)); err != nil {
		if w.onErr != nil {
			w.onErr()
		}
		return 0, err
	}
	return len(p), nil
}
func (w *tunnelSSEWriter) Flush() {}

func (m *Manager) dialAndRegisterRelay(ctx context.Context, cfg Config, wsURL string, isCustom bool, id *IdentityKey) (*websocket.Conn, error) {
	conn, err := dialRelayWebSocket(ctx, cfg, wsURL, isCustom)
	if err != nil {
		return nil, fmt.Errorf("连接中继失败: %w", err)
	}
	conn.SetReadLimit(wsReadLimit)

	// Step 1: Receive challenge and sign deviceId registration.
	chCtx, chCancel := context.WithTimeout(ctx, registerTimeout)
	chEnv, err := readEnvelope(chCtx, conn)
	chCancel()
	if err != nil || chEnv.Op != "challenge" || chEnv.Nonce == "" {
		_ = conn.Close(websocket.StatusNormalClosure, "")
		return nil, fmt.Errorf("中继握手异常")
	}

	devID := id.DeviceID()
	sig, err := id.Sign(BuildRegisterTranscript(devID, chEnv.Nonce))
	if err != nil {
		_ = conn.Close(websocket.StatusNormalClosure, "")
		return nil, err
	}
	if err := writeEnvelope(ctx, conn, &m.writeMu, Envelope{
		Op: "register", DeviceID: devID, DeviceName: cfg.DeviceName,
		SignPub: B64U(id.PublicBytes()), Sig: B64U(sig), ProtoVer: RelayProtoVersion,
	}); err != nil {
		_ = conn.Close(websocket.StatusNormalClosure, "")
		return nil, err
	}

	ackCtx, ackCancel := context.WithTimeout(ctx, registerTimeout)
	ackEnv, err := readEnvelope(ackCtx, conn)
	ackCancel()
	if err != nil {
		_ = conn.Close(websocket.StatusNormalClosure, "")
		return nil, err
	}
	if ackEnv.Op != "registered" {
		_ = conn.Close(websocket.StatusNormalClosure, "")
		if ackEnv.Error != "" {
			return nil, errors.New(ackEnv.Error)
		}
		return nil, errors.New("中继拒绝注册")
	}
	return conn, nil
}
