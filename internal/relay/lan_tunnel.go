package relay

import (
	"context"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// SetLANAddrsProvider registers callbacks used during CreatePairing to ensure the local LAN
// thin listener is running and embed reachable LAN addresses in the pairing payload.
func (m *Manager) SetLANAddrsProvider(prepareFn func(), addrsFn func() []string) {
	m.mu.Lock()
	m.prepareLANFn = prepareFn
	m.lanAddrsFn = addrsFn
	m.mu.Unlock()
}

// SetNodesObserver registers a callback fired whenever same-sovereignty owned nodes change.
func (m *Manager) SetNodesObserver(fn func()) {
	m.mu.Lock()
	m.onNodesChangedFn = fn
	m.mu.Unlock()
}

func (m *Manager) notifyNodesChanged() {
	m.mu.RLock()
	fn := m.onNodesChangedFn
	m.mu.RUnlock()
	if fn != nil {
		fn()
	}
}

// HasActivePairing reports whether an unexpired pairing ticket is currently open.
func (m *Manager) HasActivePairing() bool {
	return m.store.HasActivePairing()
}

// ListNodes returns all same-sovereignty owned host nodes persisted in relay.json.
func (m *Manager) ListNodes() []OwnedNode {
	return m.store.ListNodes()
}

// GetNode returns a same-sovereignty owned host node by exact deviceId.
func (m *Manager) GetNode(deviceID string) (OwnedNode, bool) {
	return m.store.GetNode(deviceID)
}

// UpsertNode persists or updates a same-sovereignty owned host node and notifies observers.
func (m *Manager) UpsertNode(node OwnedNode) (OwnedNode, error) {
	saved, err := m.store.UpsertNode(node)
	if err != nil {
		return OwnedNode{}, err
	}
	m.notifyStatus()
	m.notifyNodesChanged()
	return saved, nil
}

// UpdateNode renames an owned node or updates its manual LAN addresses.
func (m *Manager) UpdateNode(deviceID string, name *string, manualLANAddrs *[]string) (OwnedNode, error) {
	saved, err := m.store.UpdateNode(deviceID, name, manualLANAddrs)
	if err != nil {
		return OwnedNode{}, err
	}
	m.notifyStatus()
	m.notifyNodesChanged()
	return saved, nil
}

// RemoveNode removes an owned host node and immediately notifies observers.
func (m *Manager) RemoveNode(deviceID string) error {
	if err := m.store.RemoveNode(deviceID); err != nil {
		return err
	}
	m.notifyStatus()
	m.notifyNodesChanged()
	return nil
}

// AuthenticateNodePair validates a bidirectional pairing proof against the active 5-minute ticket,
// persisting both the peer OwnedNode and optional desktop browser PairedClient atomically.
func (m *Manager) AuthenticateNodePair(node OwnedNode, client *PairedClient, transcript, pairProof []byte) (OwnedNode, bool, error) {
	if m.Policy().DisableRemoteDevices {
		return OwnedNode{}, false, ErrRemoteDevicesDisabled
	}
	saved, clientPaired, err := m.store.AuthenticateNodePair(node, client, transcript, pairProof)
	if err != nil {
		return OwnedNode{}, false, err
	}
	if clientPaired && client != nil {
		m.notifyNewlyPairedClient(client.ClientID)
	}
	m.notifyStatus()
	m.notifyNodesChanged()
	return saved, clientPaired, nil
}

func (m *Manager) closeAllDirectSessions(reason string) {
	m.mu.Lock()
	var directSessions []*daemonSession
	for sid, s := range m.sessions {
		if s.isDirect {
			directSessions = append(directSessions, s)
			delete(m.sessions, sid)
		}
	}
	m.mu.Unlock()
	for _, s := range directSessions {
		s.closeAllSSE()
		if s.conn != nil {
			_ = s.conn.CloseNow()
		}
	}
}

// RevokeClient revokes a paired phone or desktop client and immediately drops any live E2EE sessions from it.
func (m *Manager) RevokeClient(clientID string) error {
	if m.Policy().DisableRemoteDevices {
		return ErrRemoteDevicesDisabled
	}
	if err := m.store.RevokeClient(clientID); err != nil {
		return err
	}
	var toDrop []*daemonSession
	m.mu.Lock()
	for sid, sess := range m.sessions {
		if sess.clientID == clientID {
			toDrop = append(toDrop, sess)
			delete(m.sessions, sid)
		}
	}
	relayConn := m.activeConn
	m.mu.Unlock()

	for _, sess := range toDrop {
		sess.closeAllSSE()
		conn := sess.conn
		wmu := sess.writeMu
		if conn == nil {
			conn = relayConn
		}
		if wmu == nil {
			wmu = &m.writeMu
		}
		if conn != nil {
			_ = writeEnvelope(context.Background(), conn, wmu, Envelope{
				Op:        "session_close",
				SessionID: sess.sessionID,
				Error:     "client_revoked",
			})
			if sess.isDirect {
				_ = conn.CloseNow()
			}
		}
	}
	m.notifyStatus()
	return nil
}

// RenameClient renames a paired phone or desktop client.
func (m *Manager) RenameClient(clientID, name string) error {
	if m.Policy().DisableRemoteDevices {
		return ErrRemoteDevicesDisabled
	}
	if err := m.store.RenameClient(clientID, name); err != nil {
		return err
	}
	m.notifyStatus()
	return nil
}

// ServeDirectTunnel accepts an authenticated E2EE WebSocket tunnel directly over the
// isolated LAN thin listener (0.0.0.0:18991/friends/v1/tunnel), reusing the exact same
// ECDSA P-256 handshake, AES-256-GCM SessionCipher, and remote route allowlist as the
// outbound blind relay tunnel without ever exposing 127.0.0.1:3030 directly.
func (m *Manager) ServeDirectTunnel(w http.ResponseWriter, r *http.Request) {
	if m == nil {
		http.Error(w, "relay manager unavailable", http.StatusServiceUnavailable)
		return
	}
	if m.Policy().DisableRemoteDevices {
		http.Error(w, "remote_devices_disabled", http.StatusForbidden)
		return
	}
	cfg, id := m.store.snapshot()
	if !cfg.Enabled {
		http.Error(w, "remote access disabled", http.StatusForbidden)
		return
	}

	// Clear the LAN thin HTTP server's short Read/Write deadlines before WebSocket hijack.
	rc := http.NewResponseController(w)
	_ = rc.SetReadDeadline(time.Time{})
	_ = rc.SetWriteDeadline(time.Time{})

	// Cross-origin browsers (e.g. desktop UI at http://127.0.0.1:3030) connect to
	// ws://<lan-ip>:18991/friends/v1/tunnel; authentication is enforced cryptographically
	// by ECDSA P-256 hs_init signatures pinned in relay.json Clients[], never by Origin.
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true,
	})
	if err != nil {
		return
	}
	conn.SetReadLimit(wsReadLimit)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	var writeMu sync.Mutex
	var connSessMu sync.Mutex
	connSessions := make(map[string]struct{})
	defer func() {
		connSessMu.Lock()
		ids := make([]string, 0, len(connSessions))
		for sid := range connSessions {
			ids = append(ids, sid)
		}
		connSessMu.Unlock()
		for _, sid := range ids {
			m.closeSession(sid)
		}
	}()

	for {
		env, err := readEnvelope(ctx, conn)
		if err != nil {
			return
		}
		switch env.Op {
		case "hs_init":
			if m.handleHandshakeInitOn(ctx, conn, &writeMu, true, id, env) {
				connSessMu.Lock()
				connSessions[env.SessionID] = struct{}{}
				connSessMu.Unlock()
			}
		case "frame":
			m.handleEncryptedFrame(ctx, conn, env)
		case "session_close":
			connSessMu.Lock()
			_, owned := connSessions[env.SessionID]
			if owned {
				delete(connSessions, env.SessionID)
			}
			connSessMu.Unlock()
			if owned {
				m.closeSession(env.SessionID)
			}
		}
	}
}
