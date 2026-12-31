package relay

import (
	"context"
	"errors"
	"io"
	"log"
	"net/http"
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
