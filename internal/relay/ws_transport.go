package relay

import (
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
					p.onDrop("write_err:" + err.Error())
				}
				p.cancel()
				return
			}
		}
	}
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

func clientIPFromRequest(r *http.Request) string {
	if r == nil {
		return ""
	}
	if xri := strings.TrimSpace(r.Header.Get("X-Real-IP")); xri != "" {
		return xri
	}
	if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
		if first, _, ok := strings.Cut(xff, ","); ok {
			if ip := strings.TrimSpace(first); ip != "" {
				return ip
			}
		} else {
			return xff
		}
	}
	host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr))
	if err == nil && host != "" {
		return host
	}
	return strings.TrimSpace(r.RemoteAddr)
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
	return &http.Client{Transport: tr}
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

func dialRelayWebSocket(ctx context.Context, cfg Config, wsURL string) (*websocket.Conn, error) {
	baseHeaders := http.Header{}
	if IsCustomRelayURL(cfg.RelayURL) && cfg.Token != "" {
		baseHeaders.Set("Authorization", "Bearer "+cfg.Token)
	}
	dialWith := func(useProxy bool, timeout time.Duration) (*websocket.Conn, error) {
		opts := &websocket.DialOptions{
			HTTPClient: newRelayDialClient(useProxy),
			HTTPHeader: baseHeaders,
		}
		dctx, dcancel := context.WithTimeout(ctx, timeout)
		conn, _, err := websocket.Dial(dctx, wsURL, opts)
		dcancel()
		return conn, err
	}
	// For the built-in official relay, prefer a direct TCP connection when an environment proxy
	// is configured so long-lived WebSocket tunnels are not periodically reset by proxy node switches,
	// falling back seamlessly to the environment proxy if direct egress is blocked.
	if !IsCustomRelayURL(cfg.RelayURL) && hasEnvProxyForURL(wsURL) {
		if conn, err := dialWith(false, 6*time.Second); err == nil {
			return conn, nil
		}
		return dialWith(true, 10*time.Second)
	}
	return dialWith(true, 12*time.Second)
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
	if ct := mime.TypeByExtension(path.Ext(name)); ct != "" {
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
