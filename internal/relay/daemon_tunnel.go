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
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"

	"github.com/coder/websocket"
)

var errFrameTooLarge = errors.New("encrypted relay frame exceeds safe limit")

type tunnelSSEWriter struct {
	header    http.Header
	code      int
	sendChunk func(string) error
	onErr     func()
}

func (m *Manager) handleHandshakeInit(ctx context.Context, conn *websocket.Conn, cfg Config, id *IdentityKey, env Envelope) {
	if env.SessionID == "" || len(env.Payload) == 0 {
		return
	}
	if m.Policy().DisableRemoteDevices {
		m.sendSessionError(ctx, conn, env.SessionID, "remote_devices_disabled")
		return
	}
	initMsg, t1, errMsg := verifyHandshakeInit(id.DeviceID(), env.Payload)
	if errMsg != "" {
		m.sendSessionError(ctx, conn, env.SessionID, errMsg)
		return
	}

	var pairProof []byte
	if initMsg.PairProof != "" {
		pairProof, _ = DecodeB64U(initMsg.PairProof)
	}
	newlyPaired, authErr := m.store.AuthenticateClient(initMsg.ClientID, initMsg.ClientSignPub, initMsg.ClientName, t1, pairProof)
	if authErr != nil {
		m.sendSessionError(ctx, conn, env.SessionID, authErr.Error())
		return
	}

	respRaw, cipherObj, errMsg := m.buildHandshakeResponse(id, env.SessionID, initMsg, newlyPaired)
	if errMsg != "" {
		m.sendSessionError(ctx, conn, env.SessionID, errMsg)
		return
	}

	sess := &daemonSession{
		sessionID: env.SessionID,
		clientID:  initMsg.ClientID,
		cipher:    cipherObj,
		sseCancel: make(map[string]context.CancelFunc),
	}
	m.mu.Lock()
	if prev := m.sessions[env.SessionID]; prev != nil {
		prev.closeAllSSE()
	}
	m.sessions[env.SessionID] = sess
	m.mu.Unlock()

	if err := writeEnvelope(ctx, conn, &m.writeMu, Envelope{
		Op:        "hs_resp",
		DeviceID:  id.DeviceID(),
		SessionID: env.SessionID,
		Payload:   respRaw,
	}); err != nil {
		m.closeSession(env.SessionID)
		return
	}

	if newlyPaired {
		m.notifyNewlyPairedClient(initMsg.ClientID)
	}
	m.notifyStatus()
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

func (m *Manager) buildHandshakeResponse(id *IdentityKey, sessionID string, initMsg HandshakeInit, newlyPaired bool) ([]byte, *SessionCipher, string) {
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
		Sig:           B64U(respSig),
	})
	return respRaw, cipherObj, ""
}

func (m *Manager) notifyNewlyPairedClient(clientID string) {
	m.mu.RLock()
	onPaired := m.onPairedFn
	m.mu.RUnlock()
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
	// Hold m.writeMu across Seal + WebSocket write so monotonic cipher seqs strictly
	// match wire order even when HTTP and SSE goroutines send concurrently.
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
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

func (m *Manager) handleEncryptedFrame(ctx context.Context, conn *websocket.Conn, env Envelope) {
	m.mu.RLock()
	sess := m.sessions[env.SessionID]
	m.mu.RUnlock()
	if sess == nil {
		return
	}
	ct, err := base64.StdEncoding.DecodeString(env.Ct)
	if err != nil {
		m.closeSession(env.SessionID)
		return
	}
	pt, err := sess.cipher.Open(env.Seq, ct)
	if err != nil {
		log.Printf("relay: session %s closed: decrypt frame seq=%d failed: %v", env.SessionID, env.Seq, err)
		// Replay or tampered ciphertext — terminate session immediately.
		m.closeSession(env.SessionID)
		_ = writeEnvelope(ctx, conn, &m.writeMu, Envelope{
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
		go func() {
			_ = m.sendEncryptedFrame(ctx, conn, sess, TunnelFrame{Type: "pong", ID: tf.ID})
		}()
	case "http_req":
		go m.dispatchHTTP(ctx, conn, sess, tf)
	case "sse_open":
		go m.dispatchSSE(ctx, conn, sess, tf)
	case "sse_close":
		sess.mu.Lock()
		cancel := sess.sseCancel[tf.ID]
		delete(sess.sseCancel, tf.ID)
		sess.mu.Unlock()
		if cancel != nil {
			cancel()
		}
	}
}

// IsAllowedRemoteRequest restricts tunneled requests strictly to the allowlisted
// Clowder mobile/remote UI API endpoints and HTTP methods.
// Both the relay tunnel daemon and the HTTP server middleware enforce this single source of truth.
func IsAllowedRemoteRequest(method, rawPath string) bool {
	method = strings.ToUpper(strings.TrimSpace(method))
	segs, ok := parseRemoteTunnelPathSegments(rawPath)
	if !ok || len(segs) == 0 {
		return false
	}

	// Member avatar assets (read-only).
	if segs[0] == "avatars" {
		return method == http.MethodGet && len(segs) >= 2
	}

	if len(segs) < 3 || segs[0] != "api" || segs[1] != "v1" {
		return false
	}
	return matchRemoteAPIV1Route(method, segs[2:])
}

// isAllowedRemotePath is the package-internal alias used by tunnel dispatchers and tests.
func isAllowedRemotePath(method, rawPath string) bool {
	return IsAllowedRemoteRequest(method, rawPath)
}

// IsAllowedRemoteSSEPath restricts tunneled SSE subscriptions strictly to the
// global and per-topic event streams.
func IsAllowedRemoteSSEPath(rawPath string) bool {
	segs, ok := parseRemoteTunnelPathSegments(rawPath)
	if !ok || len(segs) < 3 || segs[0] != "api" || segs[1] != "v1" {
		return false
	}
	rest := segs[2:]
	if len(rest) == 1 && rest[0] == "events" {
		return true
	}
	return len(rest) == 3 && rest[0] == "topics" && !isReservedTopicSegment(rest[1]) && rest[2] == "events"
}

func isAllowedRemoteSSEPath(rawPath string) bool {
	return IsAllowedRemoteSSEPath(rawPath)
}

func parseRemoteTunnelPathSegments(rawPath string) ([]string, bool) {
	if rawPath == "" || rawPath[0] != '/' || strings.ContainsAny(rawPath, "\\\x00\r\n") {
		return nil, false
	}
	p := rawPath
	if idx := strings.IndexAny(p, "?#"); idx >= 0 {
		p = p[:idx]
	}
	if p == "" || p[0] != '/' || strings.HasPrefix(p, "//") || strings.Contains(p, "//") {
		return nil, false
	}
	if len(p) > 1 && strings.HasSuffix(p, "/") {
		return nil, false
	}
	rawSegs := strings.Split(p[1:], "/")
	segs := make([]string, 0, len(rawSegs))
	for _, rawSeg := range rawSegs {
		if rawSeg == "" || rawSeg == "." || rawSeg == ".." {
			return nil, false
		}
		decoded, err := url.PathUnescape(rawSeg)
		if err != nil || decoded == "" || decoded == "." || decoded == ".." {
			return nil, false
		}
		if strings.ContainsAny(decoded, "/\\\x00\r\n") {
			return nil, false
		}
		segs = append(segs, decoded)
	}
	return segs, true
}

func matchRemoteAPIV1Route(method string, rest []string) bool {
	switch rest[0] {
	case "health", "events", "ui-style", "agents", "harnesses", "projects", "inbox", "search":
		return method == http.MethodGet && len(rest) == 1
	case "user-profile":
		return (method == http.MethodGet || method == http.MethodPut) && len(rest) == 1
	case "relay":
		return method == http.MethodGet && len(rest) == 2 && rest[1] == "status"
	case "approvals":
		return matchRemoteApprovalRoute(method, rest)
	case "friends":
		return matchRemoteFriendRoute(method, rest)
	case "attachments":
		return matchRemoteAttachmentRoute(method, rest)
	case "works":
		return matchRemoteWorkRoute(method, rest)
	case "topics":
		return matchRemoteTopicRoute(method, rest)
	default:
		return false
	}
}

func matchRemoteApprovalRoute(method string, rest []string) bool {
	switch len(rest) {
	case 1:
		return method == http.MethodGet
	case 3:
		switch rest[2] {
		case "evolution":
			return method == http.MethodGet
		case "resolve", "cancel", "undo":
			return method == http.MethodPost
		default:
			return false
		}
	default:
		return false
	}
}

func matchRemoteFriendRoute(method string, rest []string) bool {
	switch len(rest) {
	case 1:
		return method == http.MethodGet
	case 2:
		switch rest[1] {
		case "profile":
			return method == http.MethodPatch
		case "add", "send", "probe":
			return false
		}
		return method == http.MethodPatch
	case 3:
		switch rest[1] {
		case "profile", "add", "send", "probe":
			return false
		}
		return rest[2] == "topic" && method == http.MethodPost
	default:
		return false
	}
}

func matchRemoteAttachmentRoute(method string, rest []string) bool {
	switch len(rest) {
	case 1:
		return method == http.MethodPost
	case 2:
		return method == http.MethodGet || method == http.MethodDelete
	default:
		return false
	}
}

func matchRemoteWorkRoute(method string, rest []string) bool {
	switch len(rest) {
	case 1:
		return method == http.MethodGet || method == http.MethodPost
	case 2:
		return method == http.MethodGet || method == http.MethodPatch || method == http.MethodDelete
	case 5:
		// Only raw preview and cover metadata are allowed remotely.
		return method == http.MethodGet && rest[2] == "versions" && (rest[4] == "raw" || rest[4] == "cover")
	default:
		return false
	}
}

func isReservedTopicSegment(seg string) bool {
	switch seg {
	case "auto-pin", "auto-archive", "reorder", "unarchive-batch", "read-batch":
		return true
	default:
		return false
	}
}

func matchRemoteTopicRoute(method string, rest []string) bool {
	if len(rest) == 1 {
		return method == http.MethodGet || method == http.MethodPost
	}
	if len(rest) == 2 && rest[1] == "read-batch" {
		return method == http.MethodPost
	}
	if isReservedTopicSegment(rest[1]) {
		return false
	}
	sub := rest[2:]
	switch len(sub) {
	case 0:
		return method == http.MethodGet || method == http.MethodPatch
	case 1:
		switch sub[0] {
		case "events", "relations", "file":
			return method == http.MethodGet
		case "messages":
			return method == http.MethodGet || method == http.MethodPost
		case "read", "unread", "dismiss", "cancel", "retry":
			return method == http.MethodPost
		case "queue":
			return method == http.MethodGet || method == http.MethodDelete
		default:
			return false
		}
	case 2:
		switch sub[0] {
		case "visuals", "attachments":
			return method == http.MethodGet
		case "routing":
			return method == http.MethodPost && sub[1] == "preview"
		case "queue":
			if sub[1] == "order" || sub[1] == "pause" {
				return method == http.MethodPatch
			}
			return method == http.MethodDelete
		default:
			return false
		}
	case 3:
		if sub[0] == "messages" && sub[2] == "steps" {
			return method == http.MethodGet
		}
		if sub[0] == "queue" && sub[2] == "dispatch" {
			return method == http.MethodPost
		}
		return false
	default:
		return false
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
	if !isAllowedRemotePath(method, tf.Path) {
		_ = m.sendEncryptedFrame(ctx, conn, sess, TunnelFrame{
			Type: "http_res", ID: tf.ID, Status: http.StatusForbidden,
			Headers: map[string]string{"Content-Type": "application/json"},
			BodyB64: base64.StdEncoding.EncodeToString([]byte(`{"error":"endpoint blocked over remote tunnel"}`)),
		})
		return
	}
	req, acceptGzip, errMsg := buildTunnelHTTPRequest(ctx, method, tf)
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

func buildTunnelHTTPRequest(ctx context.Context, method string, tf TunnelFrame) (*http.Request, bool, string) {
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
	req, err := http.NewRequestWithContext(WithRemoteTunnel(ctx), method, "http://127.0.0.1"+tf.Path, body)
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
	for _, k := range []string{"Content-Type", "Cache-Control", "ETag"} {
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
	sseCtx, sseCancel := context.WithCancel(WithRemoteTunnel(ctx))
	sess.mu.Lock()
	if sess.closed {
		sess.mu.Unlock()
		sseCancel()
		return
	}
	if prev := sess.sseCancel[tf.ID]; prev != nil {
		prev()
	}
	sess.sseCancel[tf.ID] = sseCancel
	sess.mu.Unlock()

	defer func() {
		sseCancel()
		sess.mu.Lock()
		if sess.sseCancel != nil {
			delete(sess.sseCancel, tf.ID)
		}
		sess.mu.Unlock()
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
