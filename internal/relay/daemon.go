package relay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

var (
	// ErrRelayDisconnected indicates the local daemon is not currently connected to the relay.
	ErrRelayDisconnected = errors.New("relay not connected")
	// ErrPeerOffline indicates the target peer daemon is not currently online on the relay.
	ErrPeerOffline     = errors.New("peer device offline")
	ErrPeerRateLimited = errors.New("peer rate limit exceeded")
)

type peerReply struct {
	payload json.RawMessage
	errText string
}

// PeerRecvHandler handles an incoming opaque E2EE packet forwarded from another daemon.
type PeerRecvHandler func(ctx context.Context, fromDeviceID string, payload json.RawMessage) (json.RawMessage, error)

// PeerStatusHandler observes real-time online/offline updates for watched peer device IDs.
type PeerStatusHandler func(deviceID string, online bool, deviceName string)

// RoomEventHandler observes real-time encrypted room push events delivered over the relay WS.
type RoomEventHandler func(op string, payload json.RawMessage)

// Manager runs inside the local Clowder daemon, maintaining the outbound E2EE tunnel
// to the official (or custom self-hosted) relay and handling pairing & remote dispatch.
type Manager struct {
	store        *configStore
	localHandler http.Handler
	version      string

	mu                 sync.RWMutex
	policy             Policy
	closed             bool
	direct             map[*websocket.Conn]context.CancelFunc
	directWG           sync.WaitGroup
	pairingTimer       *time.Timer
	running            bool
	connected          bool
	lastError          string
	demandPeerRelay    bool
	demandWebhookRelay bool
	loopCancel         context.CancelFunc
	loopDone           chan struct{}
	connCancel         context.CancelFunc
	writeMu            sync.Mutex
	activeConn         *websocket.Conn
	sessions           map[string]*daemonSession
	peerWaiters        map[string]chan peerReply
	watchedPeers       []string
	onPairedFn         func(client PairedClient)
	onStatusFn         func(StatusView)
	onPeerRecvFn       PeerRecvHandler
	onPeerStatusFn     PeerStatusHandler
	onPeerMailboxFn    func()
	onPeerConnFn       func()
	onWebhookNotifyFn  func()
	onWebhookConnFn    func()
	extraPeerStatusFns []PeerStatusHandler
	onRoomEventFn      RoomEventHandler
	onRoomConnFn       func()
	peerWatchExtra     map[string][]string
	prepareLANFn       func()
	lanAddrsFn         func() []string
	onNodesChangedFn   func()
	wsHandler          TunnelWSHandler
}

// NewManager initializes the daemon relay manager backed by <dataDir>/relay.json.
func NewManager(configPath string, localHandler http.Handler, version string) (*Manager, error) {
	cs, err := newConfigStore(configPath)
	if err != nil {
		return nil, err
	}
	return &Manager{
		store:        cs,
		localHandler: localHandler,
		version:      version,
		direct:       make(map[*websocket.Conn]context.CancelFunc),
		sessions:     make(map[string]*daemonSession),
		peerWaiters:  make(map[string]chan peerReply),
	}, nil
}

// SetStatusObserver sets an optional callback invoked whenever connection or pairing state changes.
func (m *Manager) SetStatusObserver(fn func(StatusView)) {
	m.mu.Lock()
	m.onStatusFn = fn
	m.mu.Unlock()
}

// SetPairedObserver sets an optional callback invoked when a new phone finishes QR pairing.
func (m *Manager) SetPairedObserver(fn func(PairedClient)) {
	m.mu.Lock()
	m.onPairedFn = fn
	m.mu.Unlock()
}

// Identity returns the persistent ECDSA P-256 device identity keypair.
func (m *Manager) Identity() *IdentityKey {
	_, id := m.store.snapshot()
	return id
}

// SetPeerHandlers registers callbacks for daemon-to-daemon E2EE peer messages and online status updates.
func (m *Manager) SetPeerHandlers(onRecv PeerRecvHandler, onStatus PeerStatusHandler) {
	m.mu.Lock()
	m.onPeerRecvFn = onRecv
	m.onPeerStatusFn = onStatus
	m.mu.Unlock()
}

// SetDemandPeerRelay requests that the outbound relay connection stay active for peer-to-peer
// blind relay even when phone remote access (cfg.Enabled) is turned off.
func (m *Manager) SetDemandPeerRelay(active bool) {
	m.mu.Lock()
	prev := m.demandPeerRelay
	m.demandPeerRelay = active
	demandAny := m.demandPeerRelay || m.demandWebhookRelay
	m.mu.Unlock()

	if prev == active {
		return
	}
	m.reconcileOutboundLoop(demandAny)
}

// WatchPeers updates the set of peer device IDs whose online state should be tracked via the relay.
func (m *Manager) WatchPeers(deviceIDs []string) {
	clean := make([]string, 0, len(deviceIDs))
	seen := make(map[string]struct{}, len(deviceIDs))
	for _, id := range deviceIDs {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		clean = append(clean, id)
	}
	m.mu.Lock()
	m.watchedPeers = clean
	merged := m.mergedWatchedPeersLocked()
	conn := m.activeConn
	m.mu.Unlock()

	if conn != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = writeEnvelope(ctx, conn, &m.writeMu, Envelope{
			Op:        "peer_watch",
			DeviceIDs: merged,
		})
		cancel()
	}
}

// SendPeer synchronously sends an opaque E2EE packet to another online daemon through the blind relay
// and waits for its signed acknowledgement payload or an immediate offline error.
func (m *Manager) SendPeer(ctx context.Context, targetDeviceID string, payload json.RawMessage) (json.RawMessage, error) {
	targetDeviceID = strings.TrimSpace(targetDeviceID)
	if targetDeviceID == "" {
		return nil, errors.New("empty target device id")
	}
	randBytes, err := RandomBytes(12)
	if err != nil {
		return nil, err
	}
	reqID := "pr_" + B64U(randBytes)
	ch := make(chan peerReply, 1)

	m.mu.Lock()
	conn := m.activeConn
	if conn == nil {
		m.mu.Unlock()
		return nil, ErrRelayDisconnected
	}
	m.peerWaiters[reqID] = ch
	m.mu.Unlock()

	defer func() {
		m.mu.Lock()
		delete(m.peerWaiters, reqID)
		m.mu.Unlock()
	}()

	if err := writeEnvelope(ctx, conn, &m.writeMu, Envelope{
		Op:        "peer_send",
		DeviceID:  targetDeviceID,
		SessionID: reqID,
		Payload:   payload,
	}); err != nil {
		return nil, err
	}

	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case rep := <-ch:
		if rep.errText != "" {
			if rep.errText == "device_offline" {
				return nil, ErrPeerOffline
			}
			if rep.errText == "rate_limited" {
				return nil, ErrPeerRateLimited
			}
			return nil, errors.New(rep.errText)
		}
		return rep.payload, nil
	}
}

// Start begins maintaining the outbound relay connection if enabled in relay.json or demanded by friends.
func (m *Manager) Start() {
	cfg, _ := m.store.snapshot()
	m.mu.Lock()
	m.closed = false
	m.store.setClosed(false)
	demand := m.demandPeerRelay || m.demandWebhookRelay
	p := m.policy
	m.mu.Unlock()
	if ((!p.DisableRemoteDevices && cfg.Enabled) || demand) && effectiveRelayURLWithPolicy(cfg.RelayURL, p) != "" {
		m.ensureLoopRunning()
	}
}

// Close stops the relay connection and terminates all active remote sessions (safe for hot handover).
func (m *Manager) Close() {
	m.mu.Lock()
	m.closed = true
	m.store.setClosed(true)
	m.mu.Unlock()
	m.disableRemoteAccess()
	m.stopLoop()
	m.directWG.Wait()
}

// Status returns the safe public view of relay configuration, connection state, and paired clients.
func (m *Manager) Status() StatusView {
	cfg, id := m.store.snapshot()
	m.mu.RLock()
	p := m.policy
	connected := m.connected
	lastErr := m.lastError
	activeSess := len(m.sessions)
	m.mu.RUnlock()

	devID := id.DeviceID()
	clients := cfg.Clients
	if clients == nil {
		clients = []PairedClient{}
	}
	nodes := cfg.Nodes
	if nodes == nil {
		nodes = []OwnedNode{}
	}
	usingCustom := isCustomRelayURLWithPolicy(cfg.RelayURL, p)
	customURL := ""
	hasToken := false
	if usingCustom {
		customURL = NormalizeRelayHTTPBase(cfg.RelayURL)
		hasToken = cfg.Token != ""
	}
	defaultURL := EffectiveDefaultRelayURL(p)
	return StatusView{
		Enabled:             !p.DisableRemoteDevices && cfg.Enabled,
		RemoteDisabled:      p.DisableRemoteDevices,
		PublicRelayDisabled: p.DisablePublicRelay,
		Connected:           connected,
		LastError:           lastErr,
		RelayURL:            effectiveRelayURLWithPolicy(cfg.RelayURL, p),
		DefaultRelayURL:     defaultURL,
		CustomRelayURL:      customURL,
		UsingCustom:         usingCustom,
		HasToken:            hasToken,
		DeviceID:            devID,
		Fingerprint:         FormatFingerprint(devID),
		DeviceName:          cfg.DeviceName,
		ActiveSessions:      activeSess,
		Clients:             clients,
		Nodes:               nodes,
	}
}

// UpdateConfig persists relay settings and reconciles the outbound connection immediately.
func (m *Manager) UpdateConfig(enabled *bool, relayURL *string, token *string, deviceName *string) (StatusView, error) {
	p := m.Policy()
	if err := m.validateConfigUpdatePolicy(p, enabled, relayURL, token, deviceName); err != nil {
		return StatusView{}, err
	}
	cfg, err := m.store.UpdateConfigWithPolicy(p, enabled, relayURL, token, deviceName)
	if err != nil {
		return StatusView{}, err
	}
	if !cfg.Enabled {
		m.disableRemoteAccess()
	}
	m.stopLoop()
	m.mu.RLock()
	demand := m.demandPeerRelay || m.demandWebhookRelay
	p = m.policy
	m.mu.RUnlock()
	if ((!p.DisableRemoteDevices && cfg.Enabled) || demand) && effectiveRelayURLWithPolicy(cfg.RelayURL, p) != "" {
		m.ensureLoopRunning()
	} else {
		m.mu.Lock()
		m.lastError = ""
		m.connected = false
		m.mu.Unlock()
	}
	m.notifyStatus()
	m.notifyNodesChanged()
	return m.Status(), nil
}

func (m *Manager) notifyStatus() {
	m.mu.RLock()
	fn := m.onStatusFn
	m.mu.RUnlock()
	if fn != nil {
		fn(m.Status())
	}
}

func (m *Manager) ensureLoopRunning() {
	m.mu.Lock()
	if m.running || m.closed {
		m.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	m.running = true
	m.loopCancel = cancel
	m.loopDone = done
	m.mu.Unlock()

	go func() {
		defer close(done)
		m.connectLoop(ctx)
	}()
}

func (m *Manager) stopLoop() {
	m.mu.Lock()
	loopCancel := m.loopCancel
	loopDone := m.loopDone
	connCancel := m.connCancel
	conn := m.activeConn
	m.running = false
	m.connected = false
	m.loopCancel = nil
	m.loopDone = nil
	m.connCancel = nil
	m.activeConn = nil
	var relaySessions []*daemonSession
	for sid, s := range m.sessions {
		if !s.isDirect {
			relaySessions = append(relaySessions, s)
			delete(m.sessions, sid)
		}
	}
	m.mu.Unlock()

	if loopCancel != nil {
		loopCancel()
	}
	if connCancel != nil {
		connCancel()
	}
	if conn != nil {
		_ = conn.Close(websocket.StatusNormalClosure, "shutdown")
	}
	for _, s := range relaySessions {
		s.closeAllSSE()
	}
	if loopDone != nil {
		<-loopDone
	}
}

func (m *Manager) connectLoop(ctx context.Context) {
	var rp reconnectPolicy
	for {
		if ctx.Err() != nil {
			return
		}
		cfg, id := m.store.snapshot()
		m.mu.RLock()
		demand := m.demandPeerRelay || m.demandWebhookRelay
		p := m.policy
		m.mu.RUnlock()
		effURL := effectiveRelayURLWithPolicy(cfg.RelayURL, p)
		if ((p.DisableRemoteDevices || !cfg.Enabled) && !demand) || effURL == "" {
			return
		}
		wasConnected, err := m.runSingleConn(ctx, cfg, effURL, isCustomRelayURLWithPolicy(cfg.RelayURL, p), id)
		if ctx.Err() != nil {
			return
		}
		if wasConnected {
			// Reset backoff and disconnect log throttle after any healthy registered session.
			rp.reset()
		}
		wait := rp.nextDelay()
		if err != nil {
			goingAway := websocket.CloseStatus(err) == websocket.StatusGoingAway
			m.mu.Lock()
			m.connected = false
			if goingAway {
				m.lastError = ""
			} else {
				m.lastError = err.Error()
			}
			m.mu.Unlock()
			m.notifyStatus()
			if ok, suppressed := rp.shouldLogDisconnect(time.Now()); ok {
				suffix := ""
				if suppressed > 0 {
					suffix = fmt.Sprintf(" (suppressed %d similar logs)", suppressed)
				}
				if goingAway {
					log.Printf("relay: server restarting, reconnecting in %s%s", wait.Round(10*time.Millisecond), suffix)
				} else {
					log.Printf("relay: disconnected (%v), retrying in %s%s", err, wait.Round(10*time.Millisecond), suffix)
				}
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

func (m *Manager) activateRelayConn(conn *websocket.Conn, cancel context.CancelFunc) []string {
	m.mu.Lock()
	m.activeConn = conn
	m.connCancel = cancel
	m.connected = true
	m.lastError = ""
	watched := m.mergedWatchedPeersLocked()
	onRoomConn := m.onRoomConnFn
	onPeerConn := m.onPeerConnFn
	onWebhookConn := m.onWebhookConnFn
	m.mu.Unlock()
	m.notifyStatus()
	if onRoomConn != nil {
		go onRoomConn()
	}
	if onPeerConn != nil {
		go onPeerConn()
	}
	if onWebhookConn != nil {
		go onWebhookConn()
	}
	return watched
}

func (m *Manager) deactivateRelayConn(conn *websocket.Conn) {
	m.mu.Lock()
	if m.activeConn == conn {
		m.activeConn = nil
		m.connCancel = nil
	}
	m.connected = false
	var relaySessions []*daemonSession
	for sid, s := range m.sessions {
		if !s.isDirect {
			relaySessions = append(relaySessions, s)
			delete(m.sessions, sid)
		}
	}
	waiters := m.peerWaiters
	m.peerWaiters = make(map[string]chan peerReply)
	onStatus := m.onPeerStatusFn
	extraStatus := append([]PeerStatusHandler(nil), m.extraPeerStatusFns...)
	watchedCopy := m.mergedWatchedPeersLocked()
	m.mu.Unlock()

	for _, s := range relaySessions {
		s.closeAllSSE()
	}
	for _, ch := range waiters {
		select {
		case ch <- peerReply{errText: ErrRelayDisconnected.Error()}:
		default:
		}
	}
	for _, pid := range watchedCopy {
		if onStatus != nil {
			onStatus(pid, false, "")
		}
		for _, fn := range extraStatus {
			fn(pid, false, "")
		}
	}
	m.notifyStatus()
}

func (m *Manager) dispatchRelayEnvelope(ctx context.Context, conn *websocket.Conn, cfg Config, id *IdentityKey, env Envelope, work *sync.WaitGroup) {
	switch env.Op {
	case "hs_init":
		if !cfg.Enabled {
			go m.sendSessionError(ctx, conn, env.SessionID, "remote access disabled")
			return
		}
		work.Go(func() { m.handleHandshakeInitOn(ctx, conn, &m.writeMu, false, id, env) })
	case "frame":
		m.handleEncryptedFrame(ctx, conn, env, work)
	case "session_close":
		m.closeSession(conn, env.SessionID)
	case "peer_status":
		m.mu.RLock()
		fn := m.onPeerStatusFn
		extra := append([]PeerStatusHandler(nil), m.extraPeerStatusFns...)
		m.mu.RUnlock()
		if env.DeviceID != "" && env.Online != nil {
			if fn != nil {
				fn(env.DeviceID, *env.Online, env.DeviceName)
			}
			for _, efn := range extra {
				efn(env.DeviceID, *env.Online, env.DeviceName)
			}
		}
	case "peer_ack":
		m.resolvePeerWaiter(env.SessionID, peerReply{payload: env.Payload})
	case "peer_err":
		errTxt := strings.TrimSpace(env.Error)
		if errTxt == "" {
			errTxt = "peer error"
		}
		m.resolvePeerWaiter(env.SessionID, peerReply{errText: errTxt})
	case "peer_recv":
		go m.handlePeerRecv(ctx, conn, env)
	case "peer_mailbox_notify":
		m.mu.RLock()
		fn := m.onPeerMailboxFn
		m.mu.RUnlock()
		if fn != nil {
			go fn()
		}
	case "webhook_notify":
		m.mu.RLock()
		fn := m.onWebhookNotifyFn
		m.mu.RUnlock()
		if fn != nil {
			go fn()
		}
	case "room_msg", "room_invite", "room_member", "room_working":
		m.dispatchRoomEvent(env.Op, env.Payload)
	}
}

func (m *Manager) closeSession(conn *websocket.Conn, sessionID string) {
	if sessionID == "" {
		return
	}
	m.mu.Lock()
	sess := m.sessions[sessionID]
	if sess == nil || sess.conn != conn {
		m.mu.Unlock()
		return
	}
	delete(m.sessions, sessionID)
	m.mu.Unlock()
	sess.closeAllSSE()
	m.notifyStatus()
}

func (m *Manager) SetTunnelWSHandler(fn TunnelWSHandler) {
	m.mu.Lock()
	m.wsHandler = fn
	m.mu.Unlock()
}

func (m *Manager) tunnelWSHandler() TunnelWSHandler {
	m.mu.RLock()
	fn := m.wsHandler
	m.mu.RUnlock()
	return fn
}

// Policy returns the active host-enforced relay policy.
func (m *Manager) Policy() Policy {
	m.mu.RLock()
	p := m.policy
	m.mu.RUnlock()
	return p
}

func (m *Manager) swapPolicy(p Policy) (prev Policy, demand bool) {
	m.mu.Lock()
	prev = m.policy
	m.policy = p
	demand = m.demandPeerRelay || m.demandWebhookRelay
	m.mu.Unlock()
	return prev, demand
}

func (m *Manager) clearDisconnectedState() {
	m.mu.Lock()
	m.lastError = ""
	m.connected = false
	m.mu.Unlock()
}

func (m *Manager) sessionFor(sid string) *daemonSession {
	m.mu.RLock()
	sess := m.sessions[sid]
	m.mu.RUnlock()
	return sess
}

func (m *Manager) pairedCallback() func(PairedClient) {
	m.mu.RLock()
	fn := m.onPairedFn
	m.mu.RUnlock()
	return fn
}

func (m *Manager) attachHandshakeSession(ctx context.Context, conn *websocket.Conn, sess *daemonSession, clientSignPub string, isDirect bool) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	cfg, _ := m.store.snapshot()
	if ctx.Err() != nil || m.closed || m.policy.DisableRemoteDevices || !cfg.Enabled || (!isDirect && m.activeConn != conn) ||
		!cfg.isAuthorizedClient(sess.clientID, clientSignPub) ||
		(sess.isOwnedNode && !cfg.isAuthorizedOwnedNode(sess.clientID, clientSignPub)) {
		return "remote_devices_disabled"
	}
	if prev := m.sessions[sess.sessionID]; prev != nil {
		if prev.conn != conn {
			return "session_id_conflict"
		}
		prev.closeAllSSE()
	}
	m.sessions[sess.sessionID] = sess
	return ""
}

// AddPeerStatusObserver appends an additional observer for peer online/offline updates.
func (m *Manager) AddPeerStatusObserver(fn PeerStatusHandler) {
	if fn == nil {
		return
	}
	m.mu.Lock()
	m.extraPeerStatusFns = append(m.extraPeerStatusFns, fn)
	m.mu.Unlock()
}

// SetRoomEventHandler registers callbacks for encrypted room push events and WS reconnect syncs.
func (m *Manager) SetRoomEventHandler(onEvent RoomEventHandler, onConnected func()) {
	m.mu.Lock()
	m.onRoomEventFn = onEvent
	m.onRoomConnFn = onConnected
	connected := m.connected
	m.mu.Unlock()
	if connected && onConnected != nil {
		go onConnected()
	}
}

// SetPeerMailboxHandler registers callbacks invoked when an offline friend handshake packet
// arrives on the relay mailbox or when the daemon establishes/re-establishes its relay connection.
func (m *Manager) SetPeerMailboxHandler(onNotify func(), onConnected func()) {
	m.mu.Lock()
	m.onPeerMailboxFn = onNotify
	m.onPeerConnFn = onConnected
	connected := m.connected
	m.mu.Unlock()
	if connected && onConnected != nil {
		go onConnected()
	}
}

// SetWebhookHandler registers callbacks invoked when a public webhook arrives on the relay
// or when the daemon establishes/re-establishes its relay connection.
func (m *Manager) SetWebhookHandler(onNotify func(), onConnected func()) {
	m.mu.Lock()
	m.onWebhookNotifyFn = onNotify
	m.onWebhookConnFn = onConnected
	connected := m.connected
	m.mu.Unlock()
	if connected && onConnected != nil {
		go onConnected()
	}
}

// SetDemandWebhookRelay requests that the outbound relay connection stay active for public
// webhook notifications even when phone remote access and Cat Friends are turned off.
func (m *Manager) SetDemandWebhookRelay(active bool) {
	m.mu.Lock()
	prev := m.demandWebhookRelay
	m.demandWebhookRelay = active
	demandAny := m.demandPeerRelay || m.demandWebhookRelay
	m.mu.Unlock()

	if prev == active {
		return
	}
	m.reconcileOutboundLoop(demandAny)
}

// WatchExtraPeers registers an additional namespace of peer device IDs to watch alongside friends.
func (m *Manager) WatchExtraPeers(namespace string, deviceIDs []string) {
	namespace = strings.TrimSpace(namespace)
	if namespace == "" {
		return
	}
	m.mu.Lock()
	if m.peerWatchExtra == nil {
		m.peerWatchExtra = make(map[string][]string)
	}
	m.peerWatchExtra[namespace] = append([]string(nil), deviceIDs...)
	merged := m.mergedWatchedPeersLocked()
	conn := m.activeConn
	m.mu.Unlock()
	if conn != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = writeEnvelope(ctx, conn, &m.writeMu, Envelope{Op: "peer_watch", DeviceIDs: merged})
		cancel()
	}
}

func (m *Manager) mergedWatchedPeersLocked() []string {
	seen := make(map[string]struct{}, len(m.watchedPeers))
	out := make([]string, 0, len(m.watchedPeers))
	add := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" {
			return
		}
		if _, dup := seen[id]; dup {
			return
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	for _, id := range m.watchedPeers {
		add(id)
	}
	for _, ids := range m.peerWatchExtra {
		for _, id := range ids {
			add(id)
		}
	}
	return out
}

func (m *Manager) dispatchRoomEvent(op string, payload json.RawMessage) {
	m.mu.RLock()
	fn := m.onRoomEventFn
	m.mu.RUnlock()
	if fn != nil {
		go fn(op, payload)
	}
}

func (m *Manager) peerRecvHandler() PeerRecvHandler {
	m.mu.RLock()
	fn := m.onPeerRecvFn
	m.mu.RUnlock()
	return fn
}

func (m *Manager) resolvePeerWaiter(reqID string, rep peerReply) {
	if reqID == "" {
		return
	}
	m.mu.Lock()
	ch := m.peerWaiters[reqID]
	delete(m.peerWaiters, reqID)
	m.mu.Unlock()
	if ch != nil {
		select {
		case ch <- rep:
		default:
		}
	}
}
