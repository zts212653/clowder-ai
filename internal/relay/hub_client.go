package relay

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/coder/websocket"
)

type hubClient struct {
	closeReasonState
	connectedAt time.Time
	conn        *websocket.Conn
	writer      *wsWritePump
	watched     map[string]struct{} // guarded by Hub.mu
	cancel      context.CancelFunc
}

func (c *hubClient) enqueue(env Envelope) bool {
	return c.writer.enqueue(env)
}

func (h *Hub) handleClientWS(w http.ResponseWriter, r *http.Request) {
	if !h.checkAccessToken(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true, // Protected by E2EE public-key handshake + optional relay token
	})
	if err != nil {
		return
	}
	conn.SetReadLimit(wsReadLimit)

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	client := &hubClient{
		connectedAt: time.Now(),
		conn:        conn,
		watched:     make(map[string]struct{}),
		cancel:      cancel,
	}
	client.writer = newWSWritePump(ctx, conn, cancel, wsSendQueueSize, client.setCloseReason)
	h.mu.Lock()
	h.clients[client] = struct{}{}
	h.mu.Unlock()

	var readErr error
	defer func() {
		h.unregisterClient(client, readErr)
	}()

	startPingLoop(ctx, conn, cancel, func() {
		client.setCloseReason("ping_timeout")
	})

	for {
		env, err := readEnvelope(ctx, conn)
		if err != nil {
			readErr = err
			return
		}
		h.dispatchClientEnvelope(client, env)
	}
}

func (h *Hub) dispatchClientEnvelope(client *hubClient, env Envelope) {
	switch env.Op {
	case "watch":
		h.handleClientWatch(client, env.DeviceIDs)
	case "hs_init":
		if env.DeviceID == "" || env.SessionID == "" {
			return
		}
		h.mu.Lock()
		d := h.daemons[env.DeviceID]
		if d != nil {
			h.sessions[env.SessionID] = &hubSession{sessionID: env.SessionID, deviceID: env.DeviceID, client: client}
		}
		h.mu.Unlock()
		if d == nil {
			_ = client.enqueue(Envelope{
				Op: "error", DeviceID: env.DeviceID, SessionID: env.SessionID, Error: "device_offline",
			})
			return
		}
		if !d.enqueue(env) {
			h.mu.Lock()
			if cur, ok := h.sessions[env.SessionID]; ok && cur.client == client {
				delete(h.sessions, env.SessionID)
			}
			h.mu.Unlock()
			_ = client.enqueue(Envelope{
				Op: "error", DeviceID: env.DeviceID, SessionID: env.SessionID, Error: "device_offline",
			})
		}
	case "frame":
		if env.SessionID == "" {
			return
		}
		h.mu.RLock()
		sess := h.sessions[env.SessionID]
		var d *hubDaemon
		if sess != nil && sess.client == client {
			d = h.daemons[sess.deviceID]
		}
		h.mu.RUnlock()
		if d == nil || !d.enqueue(env) {
			_ = client.enqueue(Envelope{
				Op: "session_close", DeviceID: env.DeviceID, SessionID: env.SessionID, Error: "device_offline",
			})
		}
	case "session_close":
		if env.SessionID == "" {
			return
		}
		var d *hubDaemon
		h.mu.Lock()
		if sess, ok := h.sessions[env.SessionID]; ok && sess.client == client {
			d = h.daemons[sess.deviceID]
			delete(h.sessions, env.SessionID)
		}
		h.mu.Unlock()
		if d != nil {
			_ = d.enqueue(env)
		}
	}
}

func (h *Hub) handleClientWatch(client *hubClient, deviceIDs []string) {
	next, ordered := dedupeWatchIDs(deviceIDs, "")

	h.mu.Lock()
	if _, ok := h.clients[client]; !ok {
		h.mu.Unlock()
		return
	}
	replaceWatchers(h.clientWatchers, client, client.watched, next)
	client.watched = next
	// Send immediate snapshot for every watched device.
	snaps := h.watchSnapshotsLocked("device_status", ordered)
	h.mu.Unlock()

	for _, env := range snaps {
		if !client.enqueue(env) {
			return
		}
	}
}

func (h *Hub) unregisterClient(client *hubClient, readErr error) {
	var toNotify []struct {
		daemon *hubDaemon
		sid    string
	}
	h.mu.Lock()
	replaceWatchers(h.clientWatchers, client, client.watched, nil)
	client.watched = nil
	delete(h.clients, client)
	for sid, sess := range h.sessions {
		if sess.client == client {
			if d := h.daemons[sess.deviceID]; d != nil {
				toNotify = append(toNotify, struct {
					daemon *hubDaemon
					sid    string
				}{daemon: d, sid: sid})
			}
			delete(h.sessions, sid)
		}
	}
	h.mu.Unlock()

	if reason := client.getCloseReason(""); reason != "" {
		log.Printf("relay hub: client dropped uptime=%s reason=%s",
			time.Since(client.connectedAt).Round(time.Second), reason)
	} else if readErr != nil && websocket.CloseStatus(readErr) == -1 && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, context.Canceled) {
		log.Printf("relay hub: client closed uptime=%s reason=%s",
			time.Since(client.connectedAt).Round(time.Second), formatReadCloseReason(readErr))
	}

	for _, item := range toNotify {
		_ = item.daemon.enqueue(Envelope{
			Op:        "session_close",
			DeviceID:  item.daemon.deviceID,
			SessionID: item.sid,
			Error:     "client_disconnected",
		})
	}
}

// ErrSessionClosed indicates a tunnel session ended cleanly or was evicted.
var ErrSessionClosed = errors.New("relay session closed")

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

func replaceWatchers[W comparable](index map[string]map[W]struct{}, watcher W, oldWatched, nextWatched map[string]struct{}) {
	for id := range oldWatched {
		if _, keep := nextWatched[id]; keep {
			continue
		}
		if set := index[id]; set != nil {
			delete(set, watcher)
			if len(set) == 0 {
				delete(index, id)
			}
		}
	}
	for id := range nextWatched {
		if _, had := oldWatched[id]; had {
			continue
		}
		set := index[id]
		if set == nil {
			set = make(map[W]struct{})
			index[id] = set
		}
		set[watcher] = struct{}{}
	}
}

func dedupeWatchIDs(deviceIDs []string, selfID string) (map[string]struct{}, []string) {
	next := make(map[string]struct{}, len(deviceIDs))
	ordered := make([]string, 0, len(deviceIDs))
	for _, raw := range deviceIDs {
		id := strings.TrimSpace(raw)
		if id == "" || id == selfID {
			continue
		}
		if _, dup := next[id]; dup {
			continue
		}
		next[id] = struct{}{}
		ordered = append(ordered, id)
	}
	return next, ordered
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
