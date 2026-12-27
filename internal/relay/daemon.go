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

type remoteTunnelCtxKey struct{}

// IsRemoteTunnel reports whether an HTTP request arrived via an authenticated E2EE relay tunnel.
func IsRemoteTunnel(ctx context.Context) bool {
	v, _ := ctx.Value(remoteTunnelCtxKey{}).(bool)
	return v
}

// WithRemoteTunnel marks ctx as originating from an authenticated relay tunnel.
func WithRemoteTunnel(ctx context.Context) context.Context {
	return context.WithValue(ctx, remoteTunnelCtxKey{}, true)
}

var (
	// ErrRelayDisconnected indicates the local daemon is not currently connected to the relay.
	ErrRelayDisconnected = errors.New("relay not connected")
	// ErrPeerOffline indicates the target peer daemon is not currently online on the relay.
	ErrPeerOffline = errors.New("peer device offline")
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
	running            bool
	connected          bool
	lastError          string
	demandPeerRelay    bool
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
	extraPeerStatusFns []PeerStatusHandler
	onRoomEventFn      RoomEventHandler
	onRoomConnFn       func()
	peerWatchExtra     map[string][]string
}

type daemonSession struct {
	sessionID string
	clientID  string
	cipher    *SessionCipher
	mu        sync.Mutex
	sseCancel map[string]context.CancelFunc
	closed    bool
}

func (s *daemonSession) closeAllSSE() {
	s.mu.Lock()
	s.closed = true
	cancels := s.sseCancel
	s.sseCancel = nil
	s.mu.Unlock()
	for _, fn := range cancels {
		fn()
	}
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

// Policy returns the active host-enforced relay policy.
func (m *Manager) Policy() Policy {
	m.mu.RLock()
	p := m.policy
	m.mu.RUnlock()
	return p
}

// SetPolicy applies host-enforced restrictions on remote device access and built-in public relay usage.
// It immediately stops or reconciles any active outbound tunnel when the effective target changes.
func (m *Manager) SetPolicy(p Policy) {
	m.mu.Lock()
	prev := m.policy
	m.policy = p
	demand := m.demandPeerRelay
	wasRunning := m.running
	m.mu.Unlock()

	if prev == p {
		return
	}

	cfg, _ := m.store.snapshot()
	prevURL := effectiveRelayURLWithPolicy(cfg.RelayURL, prev)
	nextURL := effectiveRelayURLWithPolicy(cfg.RelayURL, p)
	shouldRun := ((!p.DisableRemoteDevices && cfg.Enabled) || demand) && nextURL != ""

	if !shouldRun || prevURL != nextURL || p.DisableRemoteDevices {
		m.stopLoop()
	}
	if shouldRun {
		m.ensureLoopRunning()
	} else if wasRunning || prev != p {
		m.mu.Lock()
		m.lastError = ""
		m.connected = false
		m.mu.Unlock()
	}
	m.notifyStatus()
}

// EffectiveRelayURL returns the active relay base URL respecting the current host policy.
func (m *Manager) EffectiveRelayURL() string {
	cfg, _ := m.store.snapshot()
	return effectiveRelayURLWithPolicy(cfg.RelayURL, m.Policy())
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
	m.mu.Unlock()

	if prev == active {
		return
	}
	cfg, _ := m.store.snapshot()
	p := m.Policy()
	shouldRun := ((!p.DisableRemoteDevices && cfg.Enabled) || active) && effectiveRelayURLWithPolicy(cfg.RelayURL, p) != ""
	if shouldRun {
		m.ensureLoopRunning()
	} else {
		m.stopLoop()
	}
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
	demand := m.demandPeerRelay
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
	m.mu.Unlock()
	m.stopLoop()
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
	}
}

// UpdateConfig persists relay settings and reconciles the outbound connection immediately.
func (m *Manager) UpdateConfig(enabled *bool, relayURL *string, token *string, deviceName *string) (StatusView, error) {
	p := m.Policy()
	if p.DisableRemoteDevices {
		return StatusView{}, ErrRemoteDevicesDisabled
	}
	if p.DisablePublicRelay {
		if relayURL != nil {
			trimmed := strings.TrimSpace(*relayURL)
			if trimmed != "" {
				norm := NormalizeRelayHTTPBase(trimmed)
				if norm != "" && DefaultRelayHTTPBase() != "" && norm == DefaultRelayHTTPBase() {
					return StatusView{}, ErrPublicRelayDisabled
				}
			}
		}
		curCfg, _ := m.store.snapshot()
		candidateURL := curCfg.RelayURL
		if relayURL != nil {
			candidateURL = *relayURL
		}
		willEnable := curCfg.Enabled
		if enabled != nil {
			willEnable = *enabled
		}
		if willEnable && effectiveRelayURLWithPolicy(candidateURL, p) == "" {
			return StatusView{}, ErrPublicRelayDisabled
		}
	}
	cfg, err := m.store.UpdateConfigWithPolicy(p, enabled, relayURL, token, deviceName)
	if err != nil {
		return StatusView{}, err
	}
	m.stopLoop()
	m.mu.RLock()
	demand := m.demandPeerRelay
	p = m.policy
	m.mu.RUnlock()
	if ((!p.DisableRemoteDevices && cfg.Enabled) || demand) && effectiveRelayURLWithPolicy(cfg.RelayURL, p) != "" {
		m.ensureLoopRunning()
	} else {
		m.mu.Lock()
		m.lastError = ""
		m.connected = false
		m.mu.Unlock()
		m.notifyStatus()
	}
	return m.Status(), nil
}

// CreatePairing generates a 5-minute single-use QR pairing code.
func (m *Manager) CreatePairing() (ActivePairing, error) {
	return m.store.CreatePairingWithPolicy(m.Policy())
}

// RevokeClient revokes a paired phone and immediately drops any live E2EE sessions from it.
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
	conn := m.activeConn
	m.mu.Unlock()

	for _, sess := range toDrop {
		sess.closeAllSSE()
		if conn != nil {
			_ = writeEnvelope(context.Background(), conn, &m.writeMu, Envelope{
				Op:        "session_close",
				SessionID: sess.sessionID,
				Error:     "client_revoked",
			})
		}
	}
	m.notifyStatus()
	return nil
}

// RenameClient renames a paired phone.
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
	sessions := m.sessions
	m.sessions = make(map[string]*daemonSession)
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
	for _, s := range sessions {
		s.closeAllSSE()
	}
	if loopDone != nil {
		<-loopDone
	}
}

func (m *Manager) connectLoop(ctx context.Context) {
	const (
		minBackoff = 500 * time.Millisecond
		maxBackoff = 15 * time.Second
	)
	backoff := minBackoff
	for {
		if ctx.Err() != nil {
			return
		}
		cfg, id := m.store.snapshot()
		m.mu.RLock()
		demand := m.demandPeerRelay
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
			// Reset backoff after any healthy registered session so transient drops recover immediately.
			backoff = minBackoff
		}
		wait := jitterDuration(backoff)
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
			if goingAway {
				log.Printf("relay: server restarting, reconnecting in %s", wait.Round(10*time.Millisecond))
			} else {
				log.Printf("relay: disconnected (%v), retrying in %s", err, wait.Round(10*time.Millisecond))
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
		backoff *= 2
		if backoff > maxBackoff {
			backoff = maxBackoff
		}
	}
}

func (m *Manager) runSingleConn(parentCtx context.Context, cfg Config, effURL string, isCustom bool, id *IdentityKey) (bool, error) {
	wsURL := BuildDaemonWSURL(effURL)
	if wsURL == "" {
		return false, ErrInvalidRelayURL
	}
	ctx, cancel := context.WithCancel(parentCtx)
	defer cancel()

	conn, err := m.dialAndRegisterRelay(ctx, cfg, wsURL, isCustom, id)
	if err != nil {
		return false, err
	}
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	connectedAt := time.Now()
	watched := m.activateRelayConn(conn, cancel)
	log.Printf("relay: connected to %s as %s (%s)", effURL, cfg.DeviceName, id.DeviceID())
	if len(watched) > 0 {
		_ = writeEnvelope(ctx, conn, &m.writeMu, Envelope{Op: "peer_watch", DeviceIDs: watched})
	}
	startPingLoop(ctx, conn, cancel, func() {
		log.Printf("relay: ping timeout after %d consecutive misses (uptime %s), reconnecting", wsPingMaxMisses, time.Since(connectedAt).Round(time.Second))
	})
	defer m.deactivateRelayConn(conn)

	for {
		env, err := readEnvelope(ctx, conn)
		if err != nil {
			return true, err
		}
		m.dispatchRelayEnvelope(ctx, conn, cfg, id, env)
	}
}

func (m *Manager) dialAndRegisterRelay(ctx context.Context, cfg Config, wsURL string, isCustom bool, id *IdentityKey) (*websocket.Conn, error) {
	conn, err := dialRelayWebSocket(ctx, cfg, wsURL, isCustom)
	if err != nil {
		return nil, fmt.Errorf("连接中继失败: %w", err)
	}
	conn.SetReadLimit(wsReadLimit)

	// Step 1: Receive challenge and sign deviceId registration.
	chCtx, chCancel := context.WithTimeout(ctx, registerTimeout)
	chEnv, err := readEnvelope(chCtx, conn)
	chCancel()
	if err != nil || chEnv.Op != "challenge" || chEnv.Nonce == "" {
		_ = conn.Close(websocket.StatusNormalClosure, "")
		return nil, fmt.Errorf("中继握手异常")
	}

	devID := id.DeviceID()
	sig, err := id.Sign(BuildRegisterTranscript(devID, chEnv.Nonce))
	if err != nil {
		_ = conn.Close(websocket.StatusNormalClosure, "")
		return nil, err
	}
	if err := writeEnvelope(ctx, conn, &m.writeMu, Envelope{
		Op: "register", DeviceID: devID, DeviceName: cfg.DeviceName,
		SignPub: B64U(id.PublicBytes()), Sig: B64U(sig), ProtoVer: RelayProtoVersion,
	}); err != nil {
		_ = conn.Close(websocket.StatusNormalClosure, "")
		return nil, err
	}

	ackCtx, ackCancel := context.WithTimeout(ctx, registerTimeout)
	ackEnv, err := readEnvelope(ackCtx, conn)
	ackCancel()
	if err != nil {
		_ = conn.Close(websocket.StatusNormalClosure, "")
		return nil, err
	}
	if ackEnv.Op != "registered" {
		_ = conn.Close(websocket.StatusNormalClosure, "")
		if ackEnv.Error != "" {
			return nil, errors.New(ackEnv.Error)
		}
		return nil, errors.New("中继拒绝注册")
	}
	return conn, nil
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
	m.mu.Unlock()
	m.notifyStatus()
	if onRoomConn != nil {
		go onRoomConn()
	}
	if onPeerConn != nil {
		go onPeerConn()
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
	sessions := m.sessions
	m.sessions = make(map[string]*daemonSession)
	waiters := m.peerWaiters
	m.peerWaiters = make(map[string]chan peerReply)
	onStatus := m.onPeerStatusFn
	extraStatus := append([]PeerStatusHandler(nil), m.extraPeerStatusFns...)
	watchedCopy := m.mergedWatchedPeersLocked()
	m.mu.Unlock()

	for _, s := range sessions {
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

func (m *Manager) dispatchRelayEnvelope(ctx context.Context, conn *websocket.Conn, cfg Config, id *IdentityKey, env Envelope) {
	switch env.Op {
	case "hs_init":
		if !cfg.Enabled {
			go m.sendSessionError(ctx, conn, env.SessionID, "remote access disabled")
			return
		}
		go m.handleHandshakeInit(ctx, conn, cfg, id, env)
	case "frame":
		m.handleEncryptedFrame(ctx, conn, env)
	case "session_close":
		m.closeSession(env.SessionID)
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
	case "room_msg", "room_invite", "room_member", "room_working":
		m.dispatchRoomEvent(env.Op, env.Payload)
	}
}

func (m *Manager) closeSession(sessionID string) {
	if sessionID == "" {
		return
	}
	m.mu.Lock()
	sess := m.sessions[sessionID]
	delete(m.sessions, sessionID)
	m.mu.Unlock()
	if sess != nil {
		sess.closeAllSSE()
		m.notifyStatus()
	}
}

func (m *Manager) sendSessionError(ctx context.Context, conn *websocket.Conn, sessionID, msg string) {
	_ = writeEnvelope(ctx, conn, &m.writeMu, Envelope{
		Op:        "error",
		SessionID: sessionID,
		Error:     msg,
	})
}
