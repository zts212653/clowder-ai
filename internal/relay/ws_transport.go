package relay

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const (
	wsReadLimit       = 24 << 20 // 24 MiB hard cap (keeps margin above daemon frame budget)
	wsMaxSendEnvelope = 15 << 20 // 15 MiB safe cap so older 16 MiB hubs never drop the whole tunnel
	// Keep in sync with web/src/lib/fileRef.ts (REMOTE_TUNNEL_MAX_VIDEO_BYTES).
	MaxTunnelRawMediaBytes = 8 << 20 // 8 MiB conservative raw payload budget before JSON + double base64 framing
	wsWriteTimeout         = 30 * time.Second
	wsPingInterval         = 20 * time.Second
	wsPingTimeout          = 15 * time.Second
	wsPingMaxMisses        = 2
	wsSendQueueSize        = 128
	registerTimeout        = 10 * time.Second
	defaultOfflineGrace    = 4 * time.Second
)

type wsWritePump struct {
	conn   *websocket.Conn
	ctx    context.Context
	cancel context.CancelFunc
	sendCh chan []byte
	onDrop func(reason string)
}

func newWSWritePump(ctx context.Context, conn *websocket.Conn, cancel context.CancelFunc, queueSize int, onDrop func(reason string)) *wsWritePump {
	if queueSize <= 0 {
		queueSize = wsSendQueueSize
	}
	p := &wsWritePump{
		conn:   conn,
		ctx:    ctx,
		cancel: cancel,
		sendCh: make(chan []byte, queueSize),
		onDrop: onDrop,
	}
	go p.run()
	return p
}

func (p *wsWritePump) run() {
	for {
		select {
		case <-p.ctx.Done():
			return
		case raw := <-p.sendCh:
			wctx, cancel := context.WithTimeout(p.ctx, wsWriteTimeout)
			err := p.conn.Write(wctx, websocket.MessageText, raw)
			cancel()
			if err != nil {
				if p.ctx.Err() == nil && p.onDrop != nil {
					p.onDrop(formatWriteCloseReason(err))
				}
				p.cancel()
				return
			}
		}
	}
}

func formatReadCloseReason(err error) string {
	return formatTransportCloseReason("read", err)
}

func formatWriteCloseReason(err error) string {
	return formatTransportCloseReason("write", err)
}

// formatTransportCloseReason maps transport/websocket errors to a fixed safe enum so raw
// net.OpError strings (which embed peer IP:port) can never leak into relay logs.
func formatTransportCloseReason(dir string, err error) string {
	if err == nil {
		return "closed"
	}
	if status := websocket.CloseStatus(err); status != -1 {
		return "ws_close:" + status.String()
	}
	switch {
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
		return dir + "_eof"
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.Is(err, context.DeadlineExceeded):
		return dir + "_timeout"
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return dir + "_net_timeout"
	}
	var opErr *net.OpError
	if errors.As(err, &opErr) {
		return dir + "_net_error"
	}
	return dir + "_error"
}

func (p *wsWritePump) enqueue(env Envelope) bool {
	if p == nil || p.ctx.Err() != nil {
		return false
	}
	raw, err := json.Marshal(env)
	if err != nil {
		return false
	}
	select {
	case <-p.ctx.Done():
		return false
	case p.sendCh <- raw:
		return true
	default:
		if p.onDrop != nil {
			p.onDrop("write_queue_full")
		}
		p.cancel()
		return false
	}
}

func writeEnvelope(ctx context.Context, conn *websocket.Conn, mu *sync.Mutex, env Envelope) error {
	raw, err := json.Marshal(env)
	if err != nil {
		return err
	}
	mu.Lock()
	defer mu.Unlock()
	wctx, cancel := context.WithTimeout(ctx, wsWriteTimeout)
	defer cancel()
	return conn.Write(wctx, websocket.MessageText, raw)
}

func readEnvelope(ctx context.Context, conn *websocket.Conn) (Envelope, error) {
	_, raw, err := conn.Read(ctx)
	if err != nil {
		return Envelope{}, err
	}
	var env Envelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return Envelope{}, err
	}
	return env, nil
}

func startPingLoop(ctx context.Context, conn *websocket.Conn, cancel context.CancelFunc, onTimeout func()) {
	go runPingLoop(ctx, conn.Ping, cancel, wsPingInterval, wsPingTimeout, wsPingMaxMisses, onTimeout)
}

func runPingLoop(
	ctx context.Context,
	pingFn func(context.Context) error,
	cancel context.CancelFunc,
	interval, timeout time.Duration,
	maxMisses int,
	onTimeout func(),
) {
	if maxMisses < 1 {
		maxMisses = 1
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	misses := 0
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			pctx, pcancel := context.WithTimeout(ctx, timeout)
			err := pingFn(pctx)
			pcancel()
			if err == nil {
				misses = 0
				continue
			}
			if ctx.Err() != nil {
				return
			}
			if errors.Is(err, context.DeadlineExceeded) {
				misses++
				if misses < maxMisses {
					continue
				}
				if onTimeout != nil {
					onTimeout()
				}
			}
			cancel()
			return
		}
	}
}

const (
	relayDirectDialTimeout = 2500 * time.Millisecond
)

type directFirstTransport struct {
	direct    *http.Transport
	proxied   *http.Transport
	proxyFunc func(*http.Request) (*url.URL, error)
}

func newDirectFirstTransport(proxyFunc func(*http.Request) (*url.URL, error)) *directFirstTransport {
	if proxyFunc == nil {
		proxyFunc = http.ProxyFromEnvironment
	}
	var direct, proxied *http.Transport
	if base, ok := http.DefaultTransport.(*http.Transport); ok {
		direct = base.Clone()
		proxied = base.Clone()
	} else {
		direct = &http.Transport{}
		proxied = &http.Transport{}
	}
	direct.Proxy = nil
	direct.DialContext = (&net.Dialer{
		Timeout:   relayDirectDialTimeout,
		KeepAlive: 30 * time.Second,
	}).DialContext
	proxied.Proxy = proxyFunc
	return &directFirstTransport{
		direct:    direct,
		proxied:   proxied,
		proxyFunc: proxyFunc,
	}
}

func (t *directFirstTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	proxyURL, err := t.proxyFunc(req)
	if err != nil || proxyURL == nil {
		return t.direct.RoundTrip(req)
	}
	// Non-replayable streaming bodies probe direct TCP reachability first so the stream is never partially consumed.
	if req.Body != nil && req.GetBody == nil {
		if t.canDialDirect(req.Context(), req.URL) {
			return t.direct.RoundTrip(req)
		}
		return t.proxied.RoundTrip(req)
	}
	resp, derr := t.direct.RoundTrip(req.Clone(req.Context()))
	if derr == nil || req.Context().Err() != nil {
		return resp, derr
	}
	retryReq := req.Clone(req.Context())
	if req.Body != nil {
		body, gerr := req.GetBody()
		if gerr != nil {
			return nil, derr
		}
		retryReq.Body = body
	}
	return t.proxied.RoundTrip(retryReq)
}

func (t *directFirstTransport) canDialDirect(ctx context.Context, u *url.URL) bool {
	if u == nil || u.Host == "" {
		return false
	}
	addr := u.Host
	if _, _, err := net.SplitHostPort(addr); err != nil {
		port := "80"
		if strings.EqualFold(u.Scheme, "https") {
			port = "443"
		}
		addr = net.JoinHostPort(u.Hostname(), port)
	}
	conn, err := t.direct.DialContext(ctx, "tcp", addr)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

var defaultRelayHTTPTransport = newDirectFirstTransport(nil)

// NewDirectFirstHTTPClient returns an HTTP client for trusted relay endpoints that prefers a direct
// connection when an environment proxy is configured (preventing corporate proxy interception on
// intranet relays) and falls back to the environment proxy if direct egress fails.
func NewDirectFirstHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout:       timeout,
		Transport:     defaultRelayHTTPTransport,
		CheckRedirect: NoRelayRedirect,
	}
}

func newRelayDialClient(useProxy bool) *http.Client {
	tr := &http.Transport{
		DialContext: (&net.Dialer{
			Timeout:   10 * time.Second,
			KeepAlive: 15 * time.Second,
		}).DialContext,
		TLSHandshakeTimeout: 8 * time.Second,
		ForceAttemptHTTP2:   false,
		DisableKeepAlives:   true,
	}
	if useProxy {
		tr.Proxy = http.ProxyFromEnvironment
	}
	return &http.Client{Transport: tr, CheckRedirect: NoRelayRedirect}
}

func hasEnvProxyForURL(rawWSURL string) bool {
	u, err := url.Parse(rawWSURL)
	if err != nil {
		return false
	}
	switch strings.ToLower(u.Scheme) {
	case "wss":
		u.Scheme = "https"
	case "ws":
		u.Scheme = "http"
	}
	req := &http.Request{URL: u}
	proxyURL, err := http.ProxyFromEnvironment(req)
	return err == nil && proxyURL != nil
}

func jitterDuration(base time.Duration) time.Duration {
	if base <= 0 {
		return base
	}
	var b [2]byte
	if _, err := rand.Read(b[:]); err != nil {
		return base
	}
	frac := float64(binary.LittleEndian.Uint16(b[:])) / 65535.0
	return time.Duration(float64(base) * (0.75 + frac*0.5))
}

func dialRelayWebSocket(ctx context.Context, cfg Config, wsURL string, isCustom bool) (*websocket.Conn, error) {
	baseHeaders := http.Header{}
	if isCustom && cfg.Token != "" {
		baseHeaders.Set("Authorization", "Bearer "+cfg.Token)
	}
	dialWith := func(useProxy bool, timeout time.Duration) (*websocket.Conn, error) {
		opts := &websocket.DialOptions{
			HTTPClient: newRelayDialClient(useProxy),
			HTTPHeader: baseHeaders,
		}
		dctx, dcancel := context.WithTimeout(ctx, timeout)
		conn, resp, err := websocket.Dial(dctx, wsURL, opts)
		dcancel()
		if err != nil && resp != nil {
			var sample []byte
			if resp.Body != nil {
				sample, _ = io.ReadAll(io.LimitReader(resp.Body, 1024))
				_ = resp.Body.Close()
			}
			if ierr := CheckRelayInterception(http.MethodGet, "/relay/daemon", resp, sample); ierr != nil {
				return nil, ierr
			}
		}
		return conn, err
	}
	// Prefer a direct TCP connection when an environment proxy is configured so long-lived
	// WebSocket tunnels are not periodically reset by proxy node switches (or blocked for
	// intranet relays), falling back seamlessly to the environment proxy if direct egress fails.
	if hasEnvProxyForURL(wsURL) {
		if conn, err := dialWith(false, relayDirectDialTimeout); err == nil {
			return conn, nil
		}
		return dialWith(true, 10*time.Second)
	}
	return dialWith(true, 12*time.Second)
}

// FamilyAvatarWebPFallback maps legacy /avatars/family/<id>.png paths to their .webp asset when present.
func FamilyAvatarWebPFallback(sub fs.FS, reqPath string) (string, bool) {
	if !strings.HasPrefix(reqPath, "avatars/family/") || !strings.HasSuffix(reqPath, ".png") {
		return "", false
	}
	candidate := strings.TrimSuffix(reqPath, ".png") + ".webp"
	info, err := fs.Stat(sub, candidate)
	if err != nil || info.IsDir() {
		return "", false
	}
	return candidate, true
}

func (h *Hub) staticWebHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		clean := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
		if clean == "" || clean == "." {
			clean = "index.html"
		}
		f, err := h.webFS.Open(clean)
		if err != nil {
			if ServePrecompressedAsset(w, r, h.webFS, clean) {
				return
			}
			if fallback, ok := FamilyAvatarWebPFallback(h.webFS, clean); ok {
				if fb, ferr := h.webFS.Open(fallback); ferr == nil {
					clean, f, err = fallback, fb, nil
				}
			}
		}
		if err != nil {
			// SPA fallback to index.html for client-side routes without file extension.
			if !strings.Contains(path.Base(clean), ".") {
				clean = "index.html"
				f, err = h.webFS.Open(clean)
			}
			if err != nil {
				http.NotFound(w, r)
				return
			}
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil || info.IsDir() {
			if clean != "index.html" {
				if idx, ierr := h.webFS.Open("index.html"); ierr == nil {
					defer idx.Close()
					serveEmbeddedFile(w, r, "index.html", idx)
					return
				}
			}
			http.NotFound(w, r)
			return
		}
		serveEmbeddedFile(w, r, clean, f)
	})
}

func serveEmbeddedFile(w http.ResponseWriter, r *http.Request, name string, f fs.File) {
	data, err := io.ReadAll(f)
	if err != nil {
		log.Printf("relay static read %s: %v", name, err)
		http.Error(w, "read error", http.StatusInternalServerError)
		return
	}
	if ct := staticContentType(name); ct != "" {
		w.Header().Set("Content-Type", ct)
	}
	if name == "index.html" || name == "site.webmanifest" {
		w.Header().Set("Cache-Control", "no-cache")
	} else if strings.HasPrefix(name, "assets/") {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	}
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
}

func staticContentType(name string) string {
	switch strings.ToLower(path.Ext(name)) {
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".json":
		return "application/json; charset=utf-8"
	case ".webmanifest":
		return "application/manifest+json"
	}
	return mime.TypeByExtension(path.Ext(name))
}

func appendVaryHeader(h http.Header, token string) {
	for _, existing := range h.Values("Vary") {
		for _, part := range strings.Split(existing, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return
			}
		}
	}
	if cur := strings.TrimSpace(h.Get("Vary")); cur != "" {
		h.Set("Vary", cur+", "+token)
	} else {
		h.Set("Vary", token)
	}
}

// AcceptsGzip reports whether the HTTP request accepts gzip content encoding.
func AcceptsGzip(r *http.Request) bool {
	for _, hdr := range r.Header.Values("Accept-Encoding") {
		for _, part := range strings.Split(hdr, ",") {
			segs := strings.Split(part, ";")
			if !strings.EqualFold(strings.TrimSpace(segs[0]), "gzip") {
				continue
			}
			disabled := false
			for _, param := range segs[1:] {
				kv := strings.SplitN(strings.TrimSpace(param), "=", 2)
				if len(kv) == 2 && strings.EqualFold(strings.TrimSpace(kv[0]), "q") {
					if q, err := strconv.ParseFloat(strings.TrimSpace(kv[1]), 64); err == nil && q <= 0 {
						disabled = true
					}
				}
			}
			if !disabled {
				return true
			}
		}
	}
	return false
}

// ServePrecompressedAsset serves `<reqPath>.gz` from fsys when a precompressed
// static asset is embedded instead of the raw file. Clients advertising gzip
// receive the compressed bytes directly; others receive a transparent stream.
func ServePrecompressedAsset(w http.ResponseWriter, r *http.Request, fsys fs.FS, reqPath string) bool {
	if (r.Method != http.MethodGet && r.Method != http.MethodHead) || !fs.ValidPath(reqPath) {
		return false
	}
	gzPath := reqPath + ".gz"
	f, err := fsys.Open(gzPath)
	if err != nil {
		return false
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.IsDir() {
		return false
	}
	gzBytes, err := io.ReadAll(f)
	if err != nil {
		http.Error(w, "read error", http.StatusInternalServerError)
		return true
	}
	if ct := staticContentType(reqPath); ct != "" {
		w.Header().Set("Content-Type", ct)
	}
	appendVaryHeader(w.Header(), "Accept-Encoding")
	if strings.HasPrefix(reqPath, "assets/") && w.Header().Get("Cache-Control") == "" {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	}
	if AcceptsGzip(r) {
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("Content-Length", strconv.Itoa(len(gzBytes)))
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = w.Write(gzBytes)
		}
		return true
	}
	gr, err := gzip.NewReader(bytes.NewReader(gzBytes))
	if err != nil {
		http.Error(w, "decompress error", http.StatusInternalServerError)
		return true
	}
	plain, err := io.ReadAll(gr)
	_ = gr.Close()
	if err != nil {
		http.Error(w, "decompress error", http.StatusInternalServerError)
		return true
	}
	w.Header().Set("Content-Length", strconv.Itoa(len(plain)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(plain)
	}
	return true
}
