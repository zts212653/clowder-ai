package relay

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// Hub is the stateless blind relay server deployed on Tencent Cloud (`clowder relay`).
// It serves the embedded PWA static assets and blindly routes E2EE envelopes between
// authenticated Clowder daemons and phone PWA clients.
type Hub struct {
	token        string
	webFS        fs.FS
	version      string
	startedAt    time.Time
	offlineGrace time.Duration

	mu                  sync.RWMutex
	daemons             map[string]*hubDaemon
	clients             map[*hubClient]struct{}
	sessions            map[string]*hubSession // sessionId -> route
	offlineTimers       map[string]*time.Timer
	invites             *blindInviteStore
	mailbox             *peerMailboxStore
	rooms               *RoomStore
	telemetry           *TelemetryStore
	telemetryLimit      *rateCounterLimiter
	telemetryAdminToken string
	telemetryAuthLimit  *rateCounterLimiter
	community           *CommunityStore
	communityLimit      *rateCounterLimiter

	roomCreateIPLimit    *rateCounterLimiter
	roomCreateDevLimit   *rateCounterLimiter
	roomMsgDevLimit      *rateCounterLimiter
	fileUploadCountLimit *rateCounterLimiter
	fileUploadBytesLimit *rateCounterLimiter
	conns                *connLimiter

	roomReplayMu sync.Mutex
	roomReplays  map[string]time.Time
}

type hubDaemon struct {
	deviceID    string
	signPub     string
	deviceName  string
	protoVer    int
	connectedAt time.Time
	conn        *websocket.Conn
	writeMu     sync.Mutex // used only during initial challenge/register handshake before writer starts
	writer      *wsWritePump
	watchMu     sync.Mutex
	watched     map[string]struct{}
	reasonMu    sync.Mutex
	closeReason string
	cancel      context.CancelFunc
}

func (d *hubDaemon) setCloseReason(reason string) {
	if reason == "" {
		return
	}
	d.reasonMu.Lock()
	if d.closeReason == "" {
		d.closeReason = reason
	}
	d.reasonMu.Unlock()
}

func (d *hubDaemon) getCloseReason(fallback string) string {
	d.reasonMu.Lock()
	r := d.closeReason
	d.reasonMu.Unlock()
	if r != "" {
		return r
	}
	return fallback
}

func (d *hubDaemon) enqueue(env Envelope) bool {
	return d.writer.enqueue(env)
}

type hubClient struct {
	connectedAt time.Time
	conn        *websocket.Conn
	writer      *wsWritePump
	mu          sync.Mutex
	watched     map[string]struct{}
	reasonMu    sync.Mutex
	closeReason string
	cancel      context.CancelFunc
}

func (c *hubClient) setCloseReason(reason string) {
	if reason == "" {
		return
	}
	c.reasonMu.Lock()
	if c.closeReason == "" {
		c.closeReason = reason
	}
	c.reasonMu.Unlock()
}

func (c *hubClient) getCloseReason(fallback string) string {
	c.reasonMu.Lock()
	r := c.closeReason
	c.reasonMu.Unlock()
	if r != "" {
		return r
	}
	return fallback
}

func (c *hubClient) enqueue(env Envelope) bool {
	return c.writer.enqueue(env)
}

type hubSession struct {
	sessionID string
	deviceID  string
	client    *hubClient
}

// NewHub creates a stateless blind relay hub. webFS may be nil in headless tests.
func NewHub(token string, webFS fs.FS, version string) *Hub {
	return &Hub{
		token:                strings.TrimSpace(token),
		webFS:                webFS,
		version:              version,
		startedAt:            time.Now(),
		offlineGrace:         defaultOfflineGrace,
		daemons:              make(map[string]*hubDaemon),
		clients:              make(map[*hubClient]struct{}),
		sessions:             make(map[string]*hubSession),
		offlineTimers:        make(map[string]*time.Timer),
		invites:              newBlindInviteStore(),
		mailbox:              newPeerMailboxStore(),
		roomReplays:          make(map[string]time.Time),
		telemetryLimit:       newRateCounterLimiter(telemetryRateMaxPerIP, telemetryRateWindow),
		telemetryAuthLimit:   newRateCounterLimiter(telemetryAuthRateMaxPerIP, telemetryAuthRateWindow),
		communityLimit:       newRateCounterLimiter(communityWriteRateMax, communityWriteRateWindow),
		roomCreateIPLimit:    newRateCounterLimiter(DefaultRoomCreateMaxPerIPHour, time.Hour),
		roomCreateDevLimit:   newRateCounterLimiter(DefaultRoomCreateMaxPerDevHour, time.Hour),
		roomMsgDevLimit:      newRateCounterLimiter(DefaultRoomMsgMaxPerDevMin, time.Minute),
		fileUploadCountLimit: newRateCounterLimiter(DefaultFileUploadMaxPerIPMin, time.Minute),
		fileUploadBytesLimit: newRateCounterLimiter(DefaultFileUploadBytesPerIPDay, 24*time.Hour),
		conns:                &connLimiter{perIP: make(map[string]int), maxPerIP: DefaultMaxConnsPerIP, maxTotal: maxRelayConns},
	}
}

// RoomRateLimitOptions overrides default in-memory room & file anti-abuse limits.
type RoomRateLimitOptions struct {
	CreatePerIPHour  int64
	CreatePerDevHour int64
	MsgPerDevMin     int64
	UploadPerIPMin   int64
	UploadBytesPerIP int64
}

// SetRoomRateLimits configures anti-abuse rate limits for room creation, messages, and file uploads.
func (h *Hub) SetRoomRateLimits(opt RoomRateLimitOptions) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if opt.CreatePerIPHour > 0 {
		h.roomCreateIPLimit = newRateCounterLimiter(opt.CreatePerIPHour, time.Hour)
	}
	if opt.CreatePerDevHour > 0 {
		h.roomCreateDevLimit = newRateCounterLimiter(opt.CreatePerDevHour, time.Hour)
	}
	if opt.MsgPerDevMin > 0 {
		h.roomMsgDevLimit = newRateCounterLimiter(opt.MsgPerDevMin, time.Minute)
	}
	if opt.UploadPerIPMin > 0 {
		h.fileUploadCountLimit = newRateCounterLimiter(opt.UploadPerIPMin, time.Minute)
	}
	if opt.UploadBytesPerIP < 0 {
		h.fileUploadBytesLimit = nil
	} else if opt.UploadBytesPerIP > 0 {
		h.fileUploadBytesLimit = newRateCounterLimiter(opt.UploadBytesPerIP, 24*time.Hour)
	}
}

// SetOfflineGrace configures the delay before broadcasting device offline status so brief
// reconnects or hot restarts do not flap connected phones and friends.
func (h *Hub) SetOfflineGrace(d time.Duration) {
	h.mu.Lock()
	h.offlineGrace = d
	h.mu.Unlock()
}

// EnableRooms opens and attaches the ownerless E2EE group room store onto this hub.
func (h *Hub) EnableRooms(dir string, opts ...RoomStoreOptions) error {
	rs, err := OpenRoomStore(dir, opts...)
	if err != nil {
		return err
	}
	h.mu.Lock()
	old := h.rooms
	h.rooms = rs
	h.mu.Unlock()
	if h.invites != nil {
		h.invites.attachDB(rs.db)
	}
	if h.mailbox != nil {
		h.mailbox.attachDB(rs.db)
	}
	if old != nil {
		_ = old.Close()
	}
	return nil
}

// Close sends StatusGoingAway to active WebSockets, stops pending timers, and closes attached stores.
func (h *Hub) Close() {
	h.mu.Lock()
	for id, t := range h.offlineTimers {
		t.Stop()
		delete(h.offlineTimers, id)
	}
	daemons := make([]*hubDaemon, 0, len(h.daemons))
	for id, d := range h.daemons {
		daemons = append(daemons, d)
		delete(h.daemons, id)
	}
	clients := make([]*hubClient, 0, len(h.clients))
	for c := range h.clients {
		clients = append(clients, c)
		delete(h.clients, c)
	}
	clear(h.sessions)
	rs := h.rooms
	h.rooms = nil
	h.mu.Unlock()

	if len(clients)+len(daemons) > 0 {
		var wg sync.WaitGroup
		closeConn := func(conn *websocket.Conn, cancel context.CancelFunc) {
			defer wg.Done()
			if conn != nil {
				_ = conn.Close(websocket.StatusGoingAway, "relay_restarting")
			}
			if cancel != nil {
				cancel()
			}
		}
		for _, c := range clients {
			c.setCloseReason("relay_restarting")
			wg.Add(1)
			go closeConn(c.conn, c.cancel)
		}
		for _, d := range daemons {
			d.setCloseReason("relay_restarting")
			wg.Add(1)
			go closeConn(d.conn, d.cancel)
		}
		done := make(chan struct{})
		go func() {
			wg.Wait()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(800 * time.Millisecond):
		}
	}
	if h.invites != nil {
		h.invites.attachDB(nil)
	}
	if h.mailbox != nil {
		h.mailbox.attachDB(nil)
	}
	if rs != nil {
		_ = rs.Close()
	}
	h.closeTelemetry()
	h.closeCommunity()
}

// Handler returns the HTTP handler for `clowder relay`.
func (h *Hub) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /relay/health", h.handleHealth)
	mux.HandleFunc("GET /api/v1/health", h.handleHealth)
	mux.HandleFunc("GET /relay/protocol", h.handleProtocolDoc)
	mux.HandleFunc("GET /relay/protocol.md", h.handleProtocolDoc)
	mux.HandleFunc("GET /llms.txt", h.handleProtocolDoc)
	mux.HandleFunc("GET /relay/daemon", h.limitConns(h.handleDaemonWS))
	mux.HandleFunc("GET /relay/client", h.limitConns(h.handleClientWS))
	mux.HandleFunc("PUT /relay/invites/{id}", h.handlePutBlindInvite)
	mux.HandleFunc("GET /relay/invites/{id}", h.handleGetBlindInvite)
	mux.HandleFunc("DELETE /relay/invites/{id}", h.handleDeleteBlindInvite)
	h.registerTelemetryRoutes(mux)
	h.registerPeerMailboxRoutes(mux)
	h.registerRoomRoutes(mux)
	h.registerCommunityRoutes(mux)
	if h.webFS != nil {
		staticHandler := h.staticWebHandler()
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/" && wantsRelayProtocolDoc(r, true) {
				h.handleProtocolDoc(w, r)
				return
			}
			if r.URL.Path == "/" {
				w.Header().Set("Vary", "Accept, User-Agent")
				w.Header().Set("Link", relayProtocolLinkHeader)
			}
			staticHandler.ServeHTTP(w, r)
		})
	} else {
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/" && wantsRelayProtocolDoc(r, false) {
				h.handleProtocolDoc(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Vary", "Accept, User-Agent")
			w.Header().Set("Link", relayProtocolLinkHeader)
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "mode": "relay"})
		})
	}
	return mux
}

// OnlineDeviceCount returns the number of currently connected daemons.
func (h *Hub) OnlineDeviceCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.daemons)
}

func (h *Hub) healthSnapshot() map[string]any {
	h.mu.RLock()
	onlineDevices := len(h.daemons)
	activeClients := len(h.clients)
	activeSessions := len(h.sessions)
	telemetryEnabled := h.telemetry != nil
	communityEnabled := h.community != nil
	rs := h.rooms
	h.mu.RUnlock()

	snap := map[string]any{
		"status":           "ok",
		"mode":             "relay",
		"version":          h.version,
		"onlineDevices":    onlineDevices,
		"activeClients":    activeClients,
		"activeSessions":   activeSessions,
		"uptimeSec":        int64(time.Since(h.startedAt).Seconds()),
		"tokenRequired":    h.token != "",
		"telemetryEnabled": telemetryEnabled,
		"communityEnabled": communityEnabled,
		"protocolUrl":      "/relay/protocol",
	}
	if rs != nil {
		snap["maxFileBytes"] = rs.opts.MaxFileBytes
	}
	return snap
}

func (h *Hub) handleHealth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(h.healthSnapshot())
}

func (h *Hub) checkAccessToken(r *http.Request) bool {
	if h.token == "" {
		return true
	}
	got := ""
	if auth := strings.TrimSpace(r.Header.Get("Authorization")); strings.HasPrefix(strings.ToLower(auth), "bearer ") {
		got = strings.TrimSpace(auth[7:])
	}
	if got == "" {
		got = strings.TrimSpace(r.URL.Query().Get("token"))
	}
	if len(got) != len(h.token) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(h.token)) == 1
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

func (h *Hub) handleDaemonWS(w http.ResponseWriter, r *http.Request) {
	if !h.checkAccessToken(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true, // Daemons connect from native Go clients without browser Origin
	})
	if err != nil {
		return
	}
	conn.SetReadLimit(wsReadLimit)

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	d, ok := h.authenticateDaemonWS(ctx, conn, cancel)
	if !ok {
		return
	}
	d.connectedAt = time.Now()
	d.writer = newWSWritePump(ctx, conn, cancel, wsSendQueueSize, d.setCloseReason)
	if !h.registerDaemon(d) {
		return
	}
	startPingLoop(ctx, conn, cancel, func() {
		d.setCloseReason("ping_timeout")
	})

	var readErr error
	defer func() {
		h.unregisterDaemon(d, readErr)
	}()

	for {
		env, err := readEnvelope(ctx, conn)
		if err != nil {
			readErr = err
			return
		}
		h.dispatchDaemonEnvelope(d, env)
	}
}

func (h *Hub) authenticateDaemonWS(ctx context.Context, conn *websocket.Conn, cancel context.CancelFunc) (*hubDaemon, bool) {
	// Step 1: Challenge daemon to prove ownership of deviceId private key.
	nonceBytes, err := RandomBytes(24)
	if err != nil {
		return nil, false
	}
	nonceB64 := B64U(nonceBytes)
	d := &hubDaemon{conn: conn, watched: make(map[string]struct{}), cancel: cancel}
	if err := writeEnvelope(ctx, conn, &d.writeMu, Envelope{Op: "challenge", Nonce: nonceB64}); err != nil {
		return nil, false
	}

	regCtx, regCancel := context.WithTimeout(ctx, registerTimeout)
	regEnv, err := readEnvelope(regCtx, conn)
	regCancel()
	if err != nil || regEnv.Op != "register" {
		_ = writeEnvelope(ctx, conn, &d.writeMu, Envelope{Op: "error", Error: "expected register"})
		log.Printf("relay hub: daemon auth failed reason=expected_register")
		return nil, false
	}
	pubRaw, err := DecodeB64U(regEnv.SignPub)
	if err != nil {
		_ = writeEnvelope(ctx, conn, &d.writeMu, Envelope{Op: "error", Error: "invalid signPub"})
		return nil, false
	}
	sigRaw, err := DecodeB64U(regEnv.Sig)
	if err != nil {
		_ = writeEnvelope(ctx, conn, &d.writeMu, Envelope{Op: "error", Error: "invalid signature"})
		return nil, false
	}
	expectedID := KeyIDFromPublicBytes(pubRaw)
	if regEnv.DeviceID == "" || regEnv.DeviceID != expectedID {
		_ = writeEnvelope(ctx, conn, &d.writeMu, Envelope{Op: "error", Error: "deviceId mismatch"})
		return nil, false
	}
	if !VerifyRawSignature(pubRaw, BuildRegisterTranscript(expectedID, nonceB64), sigRaw) {
		_ = writeEnvelope(ctx, conn, &d.writeMu, Envelope{Op: "error", Error: "invalid registration signature"})
		log.Printf("relay hub: daemon auth failed device=%s reason=bad_sig", redactLogDeviceID(expectedID))
		return nil, false
	}
	d.deviceID = expectedID
	d.signPub = strings.TrimSpace(regEnv.SignPub)
	d.deviceName = strings.TrimSpace(regEnv.DeviceName)
	d.protoVer = regEnv.ProtoVer
	if d.protoVer < 1 {
		d.protoVer = 1
	}
	return d, true
}

func (h *Hub) registerDaemon(d *hubDaemon) bool {
	// Register daemon (evict stale connection for same deviceId if any).
	var evicted *hubDaemon
	reconnected := false
	h.mu.Lock()
	if t, ok := h.offlineTimers[d.deviceID]; ok {
		t.Stop()
		delete(h.offlineTimers, d.deviceID)
		reconnected = true
	}
	if old, ok := h.daemons[d.deviceID]; ok && old != d {
		evicted = old
	}
	h.daemons[d.deviceID] = d
	onlineCount := len(h.daemons)
	h.mu.Unlock()

	if evicted != nil {
		evicted.setCloseReason("replaced")
		evicted.cancel()
		_ = evicted.conn.Close(websocket.StatusNormalClosure, "replaced")
	}
	if !d.enqueue(Envelope{Op: "registered", DeviceID: d.deviceID}) {
		h.unregisterDaemon(d, errors.New("register_ack_failed"))
		return false
	}
	if h.mailbox != nil {
		_ = h.mailbox.UpsertPeerKeyWithProto(context.Background(), d.deviceID, d.signPub, d.protoVer)
	}
	if d.protoVer > 1 {
		h.mu.RLock()
		rs := h.rooms
		h.mu.RUnlock()
		if rs != nil {
			rs.UpdateDeviceProtoAcrossRooms(context.Background(), d.deviceID, d.protoVer)
		}
	}
	log.Printf("relay hub: daemon online device=%s replaced=%v reconnected=%v online=%d",
		redactLogDeviceID(d.deviceID), evicted != nil, reconnected, onlineCount)
	h.broadcastDeviceStatus(d.deviceID, true, d.deviceName)
	return true
}

func (h *Hub) dispatchDaemonEnvelope(d *hubDaemon, env Envelope) {
	switch env.Op {
	case "hs_resp", "frame", "session_close", "error":
		h.forwardDaemonSessionEnvelope(d, env)
	case "peer_watch":
		h.handleDaemonPeerWatch(d, env.DeviceIDs)
	case "peer_send":
		h.forwardDaemonPeerSend(d, env)
	case "peer_ack", "peer_err":
		h.forwardDaemonPeerReply(d, env)
	}
}

func (h *Hub) forwardDaemonSessionEnvelope(d *hubDaemon, env Envelope) {
	if env.SessionID == "" {
		return
	}
	h.mu.RLock()
	sess := h.sessions[env.SessionID]
	h.mu.RUnlock()
	if sess == nil || sess.deviceID != d.deviceID {
		return
	}
	env.DeviceID = d.deviceID
	if env.Op == "session_close" {
		h.mu.Lock()
		if cur, ok := h.sessions[env.SessionID]; ok && cur == sess {
			delete(h.sessions, env.SessionID)
		}
		h.mu.Unlock()
	}
	if !sess.client.enqueue(env) {
		h.mu.Lock()
		if cur, ok := h.sessions[env.SessionID]; ok && cur == sess {
			delete(h.sessions, env.SessionID)
		}
		h.mu.Unlock()
	}
}

func (h *Hub) handleDaemonPeerWatch(d *hubDaemon, deviceIDs []string) {
	d.watchMu.Lock()
	d.watched = make(map[string]struct{}, len(deviceIDs))
	for _, id := range deviceIDs {
		id = strings.TrimSpace(id)
		if id != "" && id != d.deviceID {
			d.watched[id] = struct{}{}
		}
	}
	d.watchMu.Unlock()

	for _, id := range deviceIDs {
		id = strings.TrimSpace(id)
		if id == "" || id == d.deviceID {
			continue
		}
		h.mu.RLock()
		target := h.daemons[id]
		h.mu.RUnlock()
		on := target != nil
		name := ""
		if target != nil {
			name = target.deviceName
		}
		if !d.enqueue(Envelope{
			Op: "peer_status", DeviceID: id, DeviceName: name, Online: &on,
		}) {
			return
		}
	}
}

func (h *Hub) forwardDaemonPeerSend(d *hubDaemon, env Envelope) {
	targetID := strings.TrimSpace(env.DeviceID)
	if targetID == "" || env.SessionID == "" {
		return
	}
	h.mu.RLock()
	target := h.daemons[targetID]
	h.mu.RUnlock()
	if target == nil {
		log.Printf("relay hub: peer_send drop reason=target_offline")
		_ = d.enqueue(Envelope{
			Op: "peer_err", DeviceID: targetID, SessionID: env.SessionID, Error: "device_offline",
		})
		return
	}
	if !target.enqueue(Envelope{
		Op: "peer_recv", DeviceID: targetID, FromDeviceID: d.deviceID,
		SessionID: env.SessionID, Payload: env.Payload,
	}) {
		log.Printf("relay hub: peer_send drop reason=target_write_failed")
		_ = d.enqueue(Envelope{
			Op: "peer_err", DeviceID: targetID, SessionID: env.SessionID, Error: "device_offline",
		})
	}
}

func (h *Hub) forwardDaemonPeerReply(d *hubDaemon, env Envelope) {
	targetID := strings.TrimSpace(env.DeviceID)
	if targetID == "" || env.SessionID == "" {
		return
	}
	h.mu.RLock()
	target := h.daemons[targetID]
	h.mu.RUnlock()
	if target == nil {
		return
	}
	_ = target.enqueue(Envelope{
		Op: env.Op, DeviceID: targetID, FromDeviceID: d.deviceID,
		SessionID: env.SessionID, Payload: env.Payload, Error: env.Error,
	})
}

func (h *Hub) unregisterDaemon(d *hubDaemon, readErr error) {
	var orphaned []*hubSession
	removed := false
	broadcastNow := false
	onlineCount := 0

	h.mu.Lock()
	if cur, ok := h.daemons[d.deviceID]; ok && cur == d {
		delete(h.daemons, d.deviceID)
		removed = true
		for sid, sess := range h.sessions {
			if sess.deviceID == d.deviceID {
				orphaned = append(orphaned, sess)
				delete(h.sessions, sid)
			}
		}
		if h.offlineGrace <= 0 {
			broadcastNow = true
		} else {
			if prev, ok := h.offlineTimers[d.deviceID]; ok {
				prev.Stop()
			}
			devID := d.deviceID
			devName := d.deviceName
			var timer *time.Timer
			timer = time.AfterFunc(h.offlineGrace, func() {
				h.mu.Lock()
				if curT, ok := h.offlineTimers[devID]; !ok || curT != timer {
					h.mu.Unlock()
					return
				}
				delete(h.offlineTimers, devID)
				stillOffline := h.daemons[devID] == nil
				h.mu.Unlock()
				if stillOffline {
					h.broadcastDeviceStatus(devID, false, devName)
				}
			})
			h.offlineTimers[devID] = timer
		}
	}
	onlineCount = len(h.daemons)
	h.mu.Unlock()

	reason := d.getCloseReason(formatReadCloseReason(readErr))
	uptime := time.Since(d.connectedAt).Round(time.Second)
	if !removed {
		log.Printf("relay hub: daemon closed (superseded) device=%s uptime=%s reason=%s online=%d",
			redactLogDeviceID(d.deviceID), uptime, reason, onlineCount)
		return
	}
	log.Printf("relay hub: daemon offline device=%s uptime=%s reason=%s online=%d",
		redactLogDeviceID(d.deviceID), uptime, reason, onlineCount)

	for _, sess := range orphaned {
		_ = sess.client.enqueue(Envelope{
			Op:        "session_close",
			DeviceID:  d.deviceID,
			SessionID: sess.sessionID,
			Error:     "device_offline",
		})
	}
	if broadcastNow {
		h.broadcastDeviceStatus(d.deviceID, false, d.deviceName)
	}
}

func (h *Hub) broadcastDeviceStatus(deviceID string, online bool, deviceName string) {
	h.mu.RLock()
	clients := make([]*hubClient, 0, len(h.clients))
	for c := range h.clients {
		clients = append(clients, c)
	}
	daemons := make([]*hubDaemon, 0, len(h.daemons))
	for _, dm := range h.daemons {
		if dm.deviceID != deviceID {
			daemons = append(daemons, dm)
		}
	}
	h.mu.RUnlock()

	on := online
	env := Envelope{
		Op:         "device_status",
		DeviceID:   deviceID,
		DeviceName: deviceName,
		Online:     &on,
	}
	for _, c := range clients {
		c.mu.Lock()
		_, watching := c.watched[deviceID]
		c.mu.Unlock()
		if watching {
			_ = c.enqueue(env)
		}
	}

	peerEnv := Envelope{
		Op:         "peer_status",
		DeviceID:   deviceID,
		DeviceName: deviceName,
		Online:     &on,
	}
	for _, dm := range daemons {
		dm.watchMu.Lock()
		_, watching := dm.watched[deviceID]
		dm.watchMu.Unlock()
		if watching {
			_ = dm.enqueue(peerEnv)
		}
	}
}
