package relay

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"
)

const (
	streamFlagData byte = 0x00
	streamFlagEOF  byte = 0x01
	streamFlagMeta byte = 0x02

	directStreamChunkBytes  = 256 << 10 // 256 KiB plaintext per binary WS frame
	directStreamReadLimit   = 512 << 10 // 512 KiB hard per-frame ceiling (plenty for 256 KiB + header/tag)
	directStreamIdleTimeout = 60 * time.Second
	maxUsedStreamsPerSess   = 4096
)

type streamOpenEnvelope struct {
	SessionID string `json:"sessionId"`
	StreamID  string `json:"streamId"`
	Ct        string `json:"ct"`
}

type streamRequestMeta struct {
	Method  string            `json:"method"`
	Path    string            `json:"path"`
	Headers map[string]string `json:"headers,omitempty"`
	HasBody bool              `json:"hasBody,omitempty"`
}

type streamResponseMeta struct {
	Status  int               `json:"status"`
	Headers map[string]string `json:"headers,omitempty"`
}

// parseDirectStreamID validates "<positive-seq>-<nonce>" and returns its monotonic sequence
// number for sliding-window replay protection (preventing eviction-based replays).
func parseDirectStreamID(id string) (uint64, bool) {
	if len(id) < 6 || len(id) > 64 {
		return 0, false
	}
	seqPart, noncePart, ok := strings.Cut(id, "-")
	if !ok || len(seqPart) == 0 || len(noncePart) < 4 {
		return 0, false
	}
	seq, err := strconv.ParseUint(seqPart, 10, 64)
	if err != nil || seq == 0 {
		return 0, false
	}
	for i := 0; i < len(noncePart); i++ {
		c := noncePart[i]
		valid := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_'
		if !valid {
			return 0, false
		}
	}
	return seq, true
}

// ServeDirectStream accepts a dedicated per-request E2EE binary WebSocket stream on the
// isolated LAN thin listener (GET /friends/v1/tunnel/stream). It derives independent
// directional AES-256-GCM keys from an already-authenticated direct LAN SessionCipher and
// streams arbitrary-size HTTP request and response bodies in 256 KiB binary chunks with
// constant memory, zero base64 overhead, and zero blocking of the main control/SSE tunnel.
func (m *Manager) ServeDirectStream(w http.ResponseWriter, r *http.Request) {
	if m == nil {
		http.Error(w, "relay manager unavailable", http.StatusServiceUnavailable)
		return
	}
	if err := m.CheckRemoteAccess(); err != nil {
		http.Error(w, err.Error(), http.StatusForbidden)
		return
	}

	rc := http.NewResponseController(w)
	_ = rc.SetReadDeadline(time.Time{})
	_ = rc.SetWriteDeadline(time.Time{})

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true,
	})
	if err != nil {
		return
	}
	conn.SetReadLimit(directStreamReadLimit)

	ctx, cancel := context.WithCancel(r.Context())
	m.mu.Lock()
	if m.checkRemoteAccessLocked() != nil {
		m.mu.Unlock()
		cancel()
		_ = conn.CloseNow()
		return
	}
	m.direct[conn] = cancel
	m.directWG.Add(1)
	m.mu.Unlock()
	defer func() {
		cancel()
		m.mu.Lock()
		delete(m.direct, conn)
		m.mu.Unlock()
		_ = conn.CloseNow()
		m.directWG.Done()
	}()

	sess, sc, meta, localHandler, cleanupStream, ok := m.authenticateDirectStream(ctx, conn, cancel)
	if !ok {
		return
	}
	defer cleanupStream()

	method := strings.ToUpper(strings.TrimSpace(meta.Method))
	if method == "" {
		method = http.MethodGet
	}
	sw := &streamHTTPResponseWriter{
		ctx:    ctx,
		conn:   conn,
		cipher: sc,
		header: make(http.Header),
	}
	if localHandler == nil {
		sw.writeJSONError(http.StatusServiceUnavailable, "local handler unavailable")
		return
	}
	if !strings.HasPrefix(meta.Path, "/") || strings.HasPrefix(meta.Path, "//") || strings.ContainsAny(meta.Path, "\r\n\x00") {
		sw.writeJSONError(http.StatusBadRequest, "invalid request path")
		return
	}
	if !isAllowedTunnelRequest(sess.isOwnedNode, method, meta.Path) {
		sw.writeJSONError(http.StatusForbidden, "endpoint blocked over remote tunnel")
		return
	}

	var bodyReader io.Reader
	var pr *io.PipeReader
	var bodyDone chan struct{}
	if meta.HasBody {
		pr, bodyDone = pipeDirectStreamBody(ctx, conn, sc)
		bodyReader = pr
	}

	reqCtx := WithDirectTunnel(WithRemoteClientID(WithRemoteTunnel(ctx), sess.clientID))
	if sess.isOwnedNode {
		reqCtx = WithOwnedNodeTunnel(reqCtx)
	}
	req, err := http.NewRequestWithContext(reqCtx, method, "http://127.0.0.1"+meta.Path, bodyReader)
	if err != nil {
		if pr != nil {
			_ = pr.Close()
		}
		sw.writeJSONError(http.StatusBadRequest, err.Error())
		if bodyDone != nil {
			cancel()
			<-bodyDone
		}
		return
	}
	req.Host = "127.0.0.1"
	req.RemoteAddr = "127.0.0.1:0"
	for k, v := range meta.Headers {
		lk := strings.ToLower(k)
		if lk == "origin" || lk == "host" || lk == "referer" || lk == "x-clowder-accept-gzip" {
			continue
		}
		req.Header.Set(k, v)
	}

	localHandler.ServeHTTP(sw, req)
	if pr != nil {
		_ = pr.Close()
	}
	sw.finish()
	if bodyDone != nil {
		select {
		case <-bodyDone:
		default:
			cancel()
			<-bodyDone
		}
	}
	_ = conn.Close(websocket.StatusNormalClosure, "done")
}

func (m *Manager) authenticateDirectStream(
	ctx context.Context,
	conn *websocket.Conn,
	cancel context.CancelFunc,
) (*daemonSession, *StreamCipher, streamRequestMeta, http.Handler, func(), bool) {
	openCtx, openCancel := context.WithTimeout(ctx, registerTimeout)
	msgType, openRaw, err := conn.Read(openCtx)
	openCancel()
	if err != nil || msgType != websocket.MessageText {
		return nil, nil, streamRequestMeta{}, nil, nil, false
	}
	var openEnv streamOpenEnvelope
	if err := json.Unmarshal(openRaw, &openEnv); err != nil {
		return nil, nil, streamRequestMeta{}, nil, nil, false
	}
	sid := strings.TrimSpace(openEnv.SessionID)
	streamID := strings.TrimSpace(openEnv.StreamID)
	streamSeq, validID := parseDirectStreamID(streamID)
	if sid == "" || !validID || openEnv.Ct == "" {
		return nil, nil, streamRequestMeta{}, nil, nil, false
	}

	m.mu.RLock()
	sess := m.sessions[sid]
	localHandler := m.localHandler
	m.mu.RUnlock()
	if sess == nil || !sess.isDirect || sess.cipher == nil {
		_ = conn.Close(websocket.StatusPolicyViolation, "unauthorized_stream")
		return nil, nil, streamRequestMeta{}, nil, nil, false
	}

	// Authenticate the open envelope BEFORE mutating any session replay state so
	// unauthenticated LAN packets can never poison or evict the replay window.
	sc, err := sess.cipher.DeriveStreamCipher(streamID)
	if err != nil {
		return nil, nil, streamRequestMeta{}, nil, nil, false
	}
	openCt, err := base64.StdEncoding.DecodeString(openEnv.Ct)
	if err != nil {
		return nil, nil, streamRequestMeta{}, nil, nil, false
	}
	metaPlain, err := sc.OpenCiphertext(streamFlagMeta, 1, openCt)
	if err != nil {
		_ = conn.Close(websocket.StatusPolicyViolation, "decrypt_failed")
		return nil, nil, streamRequestMeta{}, nil, nil, false
	}
	var meta streamRequestMeta
	if err := json.Unmarshal(metaPlain, &meta); err != nil {
		return nil, nil, streamRequestMeta{}, nil, nil, false
	}

	sess.mu.Lock()
	if sess.closed {
		sess.mu.Unlock()
		_ = conn.Close(websocket.StatusPolicyViolation, "session_closed")
		return nil, nil, streamRequestMeta{}, nil, nil, false
	}
	if sess.maxStreamSeq > maxUsedStreamsPerSess && streamSeq <= sess.maxStreamSeq-maxUsedStreamsPerSess {
		sess.mu.Unlock()
		_ = conn.Close(websocket.StatusPolicyViolation, "replayed_stream")
		return nil, nil, streamRequestMeta{}, nil, nil, false
	}
	if sess.seenStreamSeq == nil {
		sess.seenStreamSeq = make(map[uint64]struct{})
	}
	if _, dup := sess.seenStreamSeq[streamSeq]; dup {
		sess.mu.Unlock()
		_ = conn.Close(websocket.StatusPolicyViolation, "replayed_stream")
		return nil, nil, streamRequestMeta{}, nil, nil, false
	}
	sess.seenStreamSeq[streamSeq] = struct{}{}
	if streamSeq > sess.maxStreamSeq {
		sess.maxStreamSeq = streamSeq
		if sess.maxStreamSeq > maxUsedStreamsPerSess && len(sess.seenStreamSeq) > maxUsedStreamsPerSess {
			cutoff := sess.maxStreamSeq - maxUsedStreamsPerSess
			for oldSeq := range sess.seenStreamSeq {
				if oldSeq <= cutoff {
					delete(sess.seenStreamSeq, oldSeq)
				}
			}
		}
	}
	if sess.streamCancels == nil {
		sess.streamCancels = make(map[string]context.CancelFunc)
	}
	sess.streamCancels[streamID] = cancel
	sess.mu.Unlock()
	cleanup := func() {
		sess.mu.Lock()
		delete(sess.streamCancels, streamID)
		sess.mu.Unlock()
	}
	return sess, sc, meta, localHandler, cleanup, true
}

func pipeDirectStreamBody(ctx context.Context, conn *websocket.Conn, sc *StreamCipher) (*io.PipeReader, chan struct{}) {
	pr, pw := io.Pipe()
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			rctx, rcancel := context.WithTimeout(ctx, directStreamIdleTimeout)
			mt, frame, rerr := conn.Read(rctx)
			rcancel()
			if rerr != nil {
				_ = pw.CloseWithError(rerr)
				return
			}
			if mt != websocket.MessageBinary {
				_ = pw.CloseWithError(errors.New("expected binary stream frame"))
				return
			}
			flag, pt, derr := sc.OpenBinaryFrame(frame)
			if derr != nil {
				_ = pw.CloseWithError(derr)
				return
			}
			if flag != streamFlagData && flag != streamFlagEOF {
				_ = pw.CloseWithError(errors.New("unexpected stream frame flag"))
				return
			}
			if len(pt) > 0 {
				if _, werr := pw.Write(pt); werr != nil {
					return
				}
			}
			if flag == streamFlagEOF {
				_ = pw.Close()
				return
			}
		}
	}()
	return pr, done
}

type streamHTTPResponseWriter struct {
	ctx        context.Context
	conn       *websocket.Conn
	cipher     *StreamCipher
	header     http.Header
	wroteHead  bool
	writeError error
}

var streamResponseHeaderAllowlist = []string{
	"Content-Type",
	"Content-Disposition",
	"Content-Length",
	"Content-Range",
	"Accept-Ranges",
	"Cache-Control",
	"ETag",
	"X-Clowder-Resized",
	"X-Content-Type-Options",
}

func (w *streamHTTPResponseWriter) Header() http.Header { return w.header }

func (w *streamHTTPResponseWriter) writeFrame(flag byte, pt []byte) error {
	if w.writeError != nil {
		return w.writeError
	}
	frame := w.cipher.SealBinaryFrame(flag, pt)
	wctx, cancel := context.WithTimeout(w.ctx, directStreamIdleTimeout)
	err := w.conn.Write(wctx, websocket.MessageBinary, frame)
	cancel()
	if err != nil {
		w.writeError = err
	}
	return err
}

func (w *streamHTTPResponseWriter) WriteHeader(code int) {
	if w.wroteHead {
		return
	}
	w.wroteHead = true
	if code <= 0 {
		code = http.StatusOK
	}
	hdrs := make(map[string]string)
	for _, k := range streamResponseHeaderAllowlist {
		if v := w.header.Get(k); v != "" {
			hdrs[k] = v
		}
	}
	raw, err := json.Marshal(streamResponseMeta{Status: code, Headers: hdrs})
	if err != nil {
		w.writeError = err
		return
	}
	_ = w.writeFrame(streamFlagMeta, raw)
}

func (w *streamHTTPResponseWriter) Write(p []byte) (int, error) {
	if !w.wroteHead {
		w.WriteHeader(http.StatusOK)
	}
	if w.writeError != nil {
		return 0, w.writeError
	}
	written := 0
	for len(p) > 0 {
		n := len(p)
		if n > directStreamChunkBytes {
			n = directStreamChunkBytes
		}
		if err := w.writeFrame(streamFlagData, p[:n]); err != nil {
			return written, err
		}
		written += n
		p = p[n:]
	}
	return written, nil
}

func (w *streamHTTPResponseWriter) Flush() {}

func (w *streamHTTPResponseWriter) finish() {
	if !w.wroteHead {
		w.WriteHeader(http.StatusOK)
	}
	if w.writeError == nil {
		_ = w.writeFrame(streamFlagEOF, nil)
	}
}

func (w *streamHTTPResponseWriter) writeJSONError(status int, msg string) {
	w.header.Set("Content-Type", "application/json")
	w.WriteHeader(status)
	body, _ := json.Marshal(map[string]string{"error": msg})
	_, _ = w.Write(body)
	w.finish()
}
