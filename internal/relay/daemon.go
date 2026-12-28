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
type directTunnelCtxKey struct{}
type remoteClientIDCtxKey struct{}

// IsRemoteTunnel reports whether an HTTP request arrived via an authenticated E2EE tunnel
// (either blind relay or direct LAN). Security/permission boundaries always consult this.
func IsRemoteTunnel(ctx context.Context) bool {
	v, _ := ctx.Value(remoteTunnelCtxKey{}).(bool)
	return v
}

// WithRemoteTunnel marks ctx as originating from an authenticated E2EE tunnel.
func WithRemoteTunnel(ctx context.Context) context.Context {
	return context.WithValue(ctx, remoteTunnelCtxKey{}, true)
}

// IsDirectTunnel reports whether an HTTP request arrived via a direct LAN E2EE tunnel
// (not relayed through a public hub).
func IsDirectTunnel(ctx context.Context) bool {
	v, _ := ctx.Value(directTunnelCtxKey{}).(bool)
	return v
}

// WithDirectTunnel marks ctx as originating from a direct LAN E2EE tunnel.
func WithDirectTunnel(ctx context.Context) context.Context {
	return context.WithValue(ctx, directTunnelCtxKey{}, true)
}

// IsRelayOnlyTunnel reports whether an HTTP request is traversing a public/blind relay tunnel
// subject to relay frame-size and bandwidth caps (false for localhost and direct LAN tunnels).
func IsRelayOnlyTunnel(ctx context.Context) bool {
	return IsRemoteTunnel(ctx) && !IsDirectTunnel(ctx)
}

// RemoteClientID returns the authenticated E2EE client ID attached to a tunneled HTTP request context.
func RemoteClientID(ctx context.Context) string {
	v, _ := ctx.Value(remoteClientIDCtxKey{}).(string)
	return v
}

// WithRemoteClientID attaches the authenticated E2EE tunnel client ID to ctx.
func WithRemoteClientID(ctx context.Context, clientID string) context.Context {
	return context.WithValue(ctx, remoteClientIDCtxKey{}, strings.TrimSpace(clientID))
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
	direct             map[*websocket.Conn]context.CancelFunc
	directWG           sync.WaitGroup
	pairingTimer       *time.Timer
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
	prepareLANFn       func()
	lanAddrsFn         func() []string
	onNodesChangedFn   func()
	wsHandler          TunnelWSHandler
}

type daemonSession struct {
	sessionID     string
	clientID      string
	cipher        *SessionCipher
	conn          *websocket.Conn
	writeMu       *sync.Mutex
	isDirect      bool
	isOwnedNode   bool
	mu            sync.Mutex
	sseCancel     map[string]context.CancelFunc
	wsConns       map[string]*tunnelWSConn
	streamCancels map[string]context.CancelFunc
	maxStreamSeq  uint64
	seenStreamSeq map[uint64]struct{}
	closed        bool
}

func (s *daemonSession) closeAllSSE() {
	s.mu.Lock()
	s.closed = true
	cancels := s.sseCancel
	s.sseCancel = nil
	wsConns := s.wsConns
	s.wsConns = nil
	streamCancels := s.streamCancels
	s.streamCancels = nil
	s.seenStreamSeq = nil
	s.mu.Unlock()
	for _, fn := range cancels {
		fn()
	}
	for _, wc := range wsConns {
		wc.closeLocal()
	}
	for _, fn := range streamCancels {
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
	m.store.mu.Lock()
	m.store.closed = false
	m.store.mu.Unlock()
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
	m.store.mu.Lock()
	m.store.closed = true
	m.store.mu.Unlock()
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
	resetOnly := isResetCustomRelayRequest(enabled, relayURL, token, deviceName)
	if p.DisableRemoteDevices && !resetOnly {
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
		willEnable := !p.DisableRemoteDevices && curCfg.Enabled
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
	if !cfg.Enabled {
		m.disableRemoteAccess()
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

const (
	relayMinBackoff        = 500 * time.Millisecond
	relayMaxBackoff        = 2 * time.Minute
	relayDisconnectLogWait = 5 * time.Minute
)

type reconnectPolicy struct {
	backoff    time.Duration
	lastLogAt  time.Time
	suppressed int
}

func (p *reconnectPolicy) reset() { *p = reconnectPolicy{} }

func (p *reconnectPolicy) nextDelay() time.Duration {
	if p.backoff <= 0 {
		p.backoff = relayMinBackoff
	}
	wait := jitterDuration(p.backoff)
	p.backoff = min(p.backoff*2, relayMaxBackoff)
	return wait
}

func (p *reconnectPolicy) shouldLogDisconnect(now time.Time) (bool, int) {
	if p.lastLogAt.IsZero() || now.Sub(p.lastLogAt) >= relayDisconnectLogWait {
		suppressed := p.suppressed
		p.lastLogAt, p.suppressed = now, 0
		return true, suppressed
	}
	p.suppressed++
	return false, 0
}

func (m *Manager) connectLoop(ctx context.Context) {
	var rp reconnectPolicy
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

func (m *Manager) runSingleConn(parentCtx context.Context, cfg Config, effURL string, isCustom bool, id *IdentityKey) (bool, error) {
	wsURL := BuildDaemonWSURL(effURL)
	if wsURL == "" {
		return false, ErrInvalidRelayURL
	}
	ctx, cancel := context.WithCancel(parentCtx)
	var work sync.WaitGroup
	defer work.Wait()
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
		m.dispatchRelayEnvelope(ctx, conn, cfg, id, env, &work)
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

func (m *Manager) sendSessionError(ctx context.Context, conn *websocket.Conn, sessionID, msg string) {
	_ = writeEnvelope(ctx, conn, &m.writeMu, Envelope{
		Op:        "error",
		SessionID: sessionID,
		Error:     msg,
	})
}
