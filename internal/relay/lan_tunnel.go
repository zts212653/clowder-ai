package relay

import (
	"context"
	"errors"
	"net/http"
	"os"
	"strings"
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

// CreatePairing generates a 5-minute single-use QR pairing code, embedding reachable LAN
// addresses when available so same-LAN computers can pair and switch screens at 1ms latency.
func (m *Manager) CreatePairing() (ActivePairing, error) {
	if err := m.CheckRemoteAccess(); err != nil {
		return ActivePairing{}, err
	}
	m.mu.RLock()
	prepareLAN := m.prepareLANFn
	lanAddrsFn := m.lanAddrsFn
	m.mu.RUnlock()
	if prepareLAN != nil {
		prepareLAN()
	}
	var lanAddrs []string
	if lanAddrsFn != nil {
		lanAddrs = lanAddrsFn()
	}
	m.mu.Lock()
	defer m.notifyNodesChanged()
	defer m.mu.Unlock()
	if err := m.checkRemoteAccessLocked(); err != nil {
		return ActivePairing{}, err
	}
	pair, err := m.store.CreatePairingWithPolicyAndLAN(m.policy, lanAddrs)
	if err == nil {
		if m.pairingTimer != nil {
			m.pairingTimer.Stop()
		}
		m.pairingTimer = time.AfterFunc(pairingTTL, m.notifyNodesChanged)
	}
	return pair, err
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
	saved, err := m.store.UpdateNode(deviceID, name, manualLANAddrs, nil)
	if err != nil {
		return OwnedNode{}, err
	}
	m.notifyStatus()
	m.notifyNodesChanged()
	return saved, nil
}

// RefreshNode only updates a still-trusted peer. A late reply must never recreate it.
func (m *Manager) RefreshNode(node OwnedNode) {
	if _, err := m.store.UpdateNode(node.DeviceID, nil, nil, &node); err == nil {
		m.notifyStatus()
	}
}

func (m *Manager) RemoveNode(deviceID string) error {
	return m.revoke(strings.TrimSpace(deviceID), "")
}

// SignDesktopHandshakeInit signs an outbound E2EE hs_init transcript using this daemon's
// persistent relay.json identity so desktop WebViews never store CryptoKeys in IndexedDB.
func (m *Manager) SignDesktopHandshakeInit(targetDeviceID, clientEphPub, clientNonce string) (clientID, clientSignPub, sigB64 string, err error) {
	if err := m.CheckRemoteAccess(); err != nil {
		return "", "", "", err
	}
	id := m.Identity()
	if id == nil {
		return "", "", "", errors.New("relay identity unavailable")
	}
	target := strings.TrimSpace(targetDeviceID)
	ephPub := strings.TrimSpace(clientEphPub)
	nonce := strings.TrimSpace(clientNonce)
	if target == "" || target == id.DeviceID() {
		return "", "", "", errors.New("invalid target deviceId")
	}
	ephRaw, err := DecodeB64U(ephPub)
	if err != nil {
		return "", "", "", errors.New("invalid clientEphPub")
	}
	if _, err := ParsePublicKeyRaw(ephRaw); err != nil {
		return "", "", "", errors.New("invalid clientEphPub")
	}
	nonceRaw, err := DecodeB64U(nonce)
	if err != nil || len(nonceRaw) != 16 {
		return "", "", "", errors.New("invalid clientNonce")
	}
	clientID = id.DeviceID()
	t1 := BuildHandshakeInitTranscript(target, clientID, ephPub, nonce)
	sig, err := id.Sign(t1)
	if err != nil {
		return "", "", "", err
	}
	return clientID, B64U(id.PublicBytes()), B64U(sig), nil
}

// CheckRemoteAccess gates owned devices independently of shared friend/group transports.
func (m *Manager) CheckRemoteAccess() error {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.checkRemoteAccessLocked()
}

func (m *Manager) registerDirectConn(conn *websocket.Conn, cancel context.CancelFunc) bool {
	m.mu.Lock()
	if m.checkRemoteAccessLocked() != nil {
		m.mu.Unlock()
		return false
	}
	m.direct[conn] = cancel
	m.directWG.Add(1)
	m.mu.Unlock()
	return true
}

func (m *Manager) unregisterDirectConn(conn *websocket.Conn, closeSessions bool) bool {
	m.mu.Lock()
	delete(m.direct, conn)
	changed := false
	if closeSessions {
		before := len(m.sessions)
		for sid, s := range m.sessions {
			if s.conn == conn {
				delete(m.sessions, sid)
				s.closeAllSSE()
			}
		}
		changed = len(m.sessions) != before
	}
	m.mu.Unlock()
	return changed
}

func (m *Manager) directSessionAndHandler(sid string) (*daemonSession, http.Handler) {
	m.mu.RLock()
	sess := m.sessions[sid]
	h := m.localHandler
	m.mu.RUnlock()
	return sess, h
}

func (m *Manager) checkRemoteAccessLocked() error {
	if m.closed {
		return os.ErrClosed
	}
	if m.policy.DisableRemoteDevices {
		return ErrRemoteDevicesDisabled
	}
	if !m.store.isEnabled() {
		return ErrRemoteAccessOff
	}
	return nil
}

// AuthenticateNodePair validates a bidirectional pairing proof against the active 5-minute ticket,
// persisting both the peer OwnedNode and optional desktop browser PairedClient atomically.
func (m *Manager) AuthenticateNodePair(node OwnedNode, client *PairedClient, transcript, pairProof []byte) (OwnedNode, bool, error) {
	if err := m.CheckRemoteAccess(); err != nil {
		return OwnedNode{}, false, err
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

func (m *Manager) disableRemoteAccess() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.pairingTimer != nil {
		m.pairingTimer.Stop()
	}
	m.store.clearTicket()
	for _, cancel := range m.direct {
		cancel()
	}
}

// RevokeClient revokes a paired phone or desktop client and immediately drops any live E2EE sessions from it.
func (m *Manager) RevokeClient(clientID string) error {
	if m.Policy().DisableRemoteDevices {
		return ErrRemoteDevicesDisabled
	}
	if clientID == "" {
		return ErrClientNotFound
	}
	return m.revoke("", clientID)
}

func (m *Manager) revoke(nodeID, clientID string) error {
	revoked, err := m.store.revoke(nodeID, clientID)
	if err != nil {
		return err
	}
	var toDrop []*daemonSession
	m.mu.Lock()
	for sid, sess := range m.sessions {
		if revoked[sess.clientID] {
			toDrop = append(toDrop, sess)
			delete(m.sessions, sid)
		}
	}
	m.mu.Unlock()
	for _, sess := range toDrop {
		sess.closeAllSSE()
		if sess.isDirect && sess.conn != nil {
			_ = sess.conn.CloseNow()
		} else if sess.conn != nil {
			_ = writeEnvelope(context.Background(), sess.conn, sess.writeMu, Envelope{Op: "session_close", SessionID: sess.sessionID, Error: "client_revoked"})
		}
	}
	m.notifyNodesChanged()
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

// ServeDirectTunnel accepts an authenticated E2EE WebSocket tunnel (or its sibling binary
// streaming data channel at .../tunnel/stream) directly over the isolated LAN thin listener
// (0.0.0.0:18991/friends/v1/tunnel), reusing the exact same ECDSA P-256 handshake,
// AES-256-GCM SessionCipher, and remote route allowlist without exposing 127.0.0.1:3030.
func (m *Manager) ServeDirectTunnel(w http.ResponseWriter, r *http.Request) {
	if strings.HasSuffix(r.URL.Path, "/stream") {
		m.ServeDirectStream(w, r)
		return
	}
	if m == nil {
		http.Error(w, "relay manager unavailable", http.StatusServiceUnavailable)
		return
	}
	if err := m.CheckRemoteAccess(); err != nil {
		http.Error(w, err.Error(), http.StatusForbidden)
		return
	}
	id := m.Identity()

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
	ctx, cancel := context.WithCancel(r.Context())
	if !m.registerDirectConn(conn, cancel) {
		cancel()
		_ = conn.CloseNow()
		return
	}
	defer m.directWG.Done()
	var work sync.WaitGroup
	defer work.Wait()
	defer conn.CloseNow()
	defer func() {
		cancel()
		if m.unregisterDirectConn(conn, true) {
			m.notifyStatus()
		}
	}()

	var writeMu sync.Mutex
	for {
		env, err := readEnvelope(ctx, conn)
		if err != nil {
			return
		}
		switch env.Op {
		case "hs_init":
			m.handleHandshakeInitOn(ctx, conn, &writeMu, true, id, env)
		case "frame":
			m.handleEncryptedFrame(ctx, conn, env, &work)
		case "session_close":
			m.closeSession(conn, env.SessionID)
		}
	}
}
