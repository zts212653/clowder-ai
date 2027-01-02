package friends

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// Manager coordinates friend identity, LAN direct thin listener, blind relay fallback,
// reachability probing, and synchronous message exchange.
type Manager struct {
	store           *fileStore
	relayMgr        *relay.Manager
	agentsFn        AgentProvider
	onMessage       IncomingHandler
	onDeviceMessage DeviceIncomingHandler

	lifeMu sync.Mutex
	bg     bgGroup

	mu                 sync.RWMutex
	lanSrv             *lanServer
	lanPort            int
	lanErr             string
	lanGen             uint64
	reservedPorts      map[int]struct{}
	live               map[string]LivePeerState
	deviceCats         map[string][]FriendCat
	outgoingProbing    map[string]struct{}
	localRetryStop     chan struct{}
	onUpdatedFn        func(SnapshotView)
	onDevicesUpdatedFn func(OwnedNodesSnapshot)
	hasGroupsFn        func() bool
	onGroupLANFileFn   func(ctx context.Context, senderDeviceID, groupID string, ref PeerFileRef, stream *lanBundleStream) error
	isBlockedFn        func(deviceID string) bool
	onBlockSyncFn      func(deviceID string, blocked bool)
	isPlazaClosedFn    func() bool

	mailboxMu      sync.Mutex
	mailboxSyncing bool
	mailboxDirty   bool

	dedupMu               sync.Mutex
	recentReplies         map[string]dedupEntry
	inFlight              map[string]*dedupFlight
	rateMu                sync.Mutex
	msgRateByPeer         map[string][]time.Time
	msgRateLimit          int
	msgRateWindow         time.Duration
	newThreadRateByPeer   map[string][]time.Time
	newThreadRateLimit    int
	newThreadRateWindow   time.Duration
	sendOfflineRetryDelay time.Duration
	relayConnectWait      time.Duration

	dataDir        string
	attachmentsDir string
	visualsDir     string
}

// NewManager initializes the friends manager backed by <dataDir>/friends.json.
func NewManager(configPath string, relayMgr *relay.Manager, agentsFn AgentProvider) (*Manager, error) {
	fs, err := newFileStore(configPath)
	if err != nil {
		return nil, err
	}
	baseDir := ""
	if strings.TrimSpace(configPath) != "" {
		baseDir = filepath.Dir(filepath.Clean(configPath))
	}
	m := &Manager{
		store:               fs,
		relayMgr:            relayMgr,
		agentsFn:            agentsFn,
		live:                make(map[string]LivePeerState),
		deviceCats:          make(map[string][]FriendCat),
		outgoingProbing:     make(map[string]struct{}),
		recentReplies:       make(map[string]dedupEntry),
		inFlight:            make(map[string]*dedupFlight),
		msgRateByPeer:       make(map[string][]time.Time),
		msgRateLimit:        defaultFriendMsgRateLimit,
		msgRateWindow:       defaultFriendMsgRateWindow,
		newThreadRateByPeer: make(map[string][]time.Time),
		newThreadRateLimit:  defaultNewThreadRateLimit,
		newThreadRateWindow: defaultNewThreadRateWindow,
		dataDir:             baseDir,
	}
	m.bindRelay()
	return m, nil
}

// SetIncomingHandler wires the engine handler invoked when a friend message arrives.
func (m *Manager) SetIncomingHandler(fn IncomingHandler) {
	m.mu.Lock()
	m.onMessage = fn
	m.mu.Unlock()
}

// SetGroupLANFileHandler registers the Cat Groups receiver for direct LAN group file pushes.
func (m *Manager) SetGroupLANFileHandler(fn func(ctx context.Context, senderDeviceID, groupID string, ref PeerFileRef, stream *lanBundleStream) error) {
	m.mu.Lock()
	m.onGroupLANFileFn = fn
	m.mu.Unlock()
}

// SetUpdatedObserver registers a callback fired whenever friend state or online status changes.
func (m *Manager) SetUpdatedObserver(fn func(SnapshotView)) {
	m.mu.Lock()
	m.onUpdatedFn = fn
	m.mu.Unlock()
}

// SetReservedPorts registers local TCP ports owned by this Clowder instance
// (such as the main HTTP service port) that the LAN direct listener must never bind.
func (m *Manager) SetReservedPorts(ports ...int) {
	m.mu.Lock()
	next := make(map[int]struct{}, len(ports))
	for _, p := range ports {
		if p > 0 && p <= 65535 {
			next[p] = struct{}{}
		}
	}
	m.reservedPorts = next
	conflictActive := !m.bg.isClosed() && m.lanSrv != nil && m.isReservedPortLocked(m.lanPort)
	m.mu.Unlock()
	if conflictActive {
		m.reconcileLANListener()
	}
}

func (m *Manager) isReservedPortLocked(port int) bool {
	if port <= 0 || len(m.reservedPorts) == 0 {
		return false
	}
	_, ok := m.reservedPorts[port]
	return ok
}

func (m *Manager) isReservedPort(port int) bool {
	m.mu.RLock()
	reserved := m.isReservedPortLocked(port)
	m.mu.RUnlock()
	return reserved
}

func (m *Manager) notifyUpdated() {
	if m.isClosed() {
		return
	}
	m.mu.RLock()
	fn := m.onUpdatedFn
	m.mu.RUnlock()
	if fn != nil {
		fn(m.Snapshot(context.Background()))
	}
}

// HandleAgentDeleted clears deletedID from local exposed/default friend-cat settings.
func (m *Manager) HandleAgentDeleted(deletedID string) {
	deletedID = strings.TrimSpace(deletedID)
	if deletedID == "" || m.store == nil {
		return
	}
	changed := false
	m.store.mu.Lock()
	if m.store.closed {
		m.store.mu.Unlock()
		return
	}
	p := m.store.state.Profile
	if strings.TrimSpace(p.DefaultCatID) == deletedID {
		p.DefaultCatID = ""
		changed = true
	}
	if len(p.ExposedCatIDs) > 0 {
		next := make([]string, 0, len(p.ExposedCatIDs))
		for _, id := range p.ExposedCatIDs {
			if strings.TrimSpace(id) == deletedID {
				changed = true
				continue
			}
			next = append(next, id)
		}
		if changed {
			p.ExposedCatIDs = next
		}
	}
	if changed {
		m.store.state.Profile = p
		_ = m.store.saveLocked()
	}
	m.store.mu.Unlock()
	if changed {
		m.notifyUpdated()
	}
}

func (m *Manager) identity() (*relay.IdentityKey, error) {
	if m.relayMgr == nil {
		return nil, ErrRelayNotReady
	}
	id := m.relayMgr.Identity()
	if id == nil {
		return nil, ErrRelayNotReady
	}
	return id, nil
}

func (m *Manager) reconcileLANListener() {
	m.reconcileLANListenerWithForce(false)
}

func (m *Manager) reconcileLANListenerWithForce(forceForPairing bool) {
	st := m.store.snapshot()
	active := m.isActivated(st) || (m.relayMgr != nil && m.relayMgr.CheckRemoteAccess() == nil &&
		(forceForPairing || m.relayMgr.HasActivePairing() || len(m.relayMgr.ListNodes()) > 0))
	m.mu.Lock()
	if m.bg.isClosed() {
		m.mu.Unlock()
		return
	}
	curSrv := m.lanSrv
	curPort := m.lanPort
	wantEnabled := active && st.Profile.LANEnabled
	wantPort := st.Profile.LANPort
	if wantPort < 0 || wantPort > 65535 {
		wantPort = DefaultLANPort
	}
	reservedConflict := wantPort > 0 && m.isReservedPortLocked(wantPort)
	curReserved := curSrv != nil && m.isReservedPortLocked(curPort)
	if wantEnabled && curSrv != nil && !curReserved {
		if wantPort == 0 || curPort == wantPort {
			m.lanErr = ""
			m.mu.Unlock()
			return
		}
		if reservedConflict {
			if m.lanErr == "" {
				m.lanErr = fmt.Sprintf("直连端口 %d 与当前主服务端口冲突，已自动改用端口 %d，请更换端口或设为 0", wantPort, curPort)
			}
			m.mu.Unlock()
			return
		}
	}
	m.lanGen++
	gen := m.lanGen
	m.lanSrv = nil
	m.lanPort = 0
	m.lanErr = ""
	m.mu.Unlock()

	if curSrv != nil {
		curSrv.Close()
	}
	if !wantEnabled {
		return
	}

	if reservedConflict {
		srv, err := m.startLANListener(0)
		if err != nil {
			m.installLANServer(gen, nil, fmt.Sprintf("直连端口 %d 与当前主服务端口冲突，且自动分配端口失败: %v", wantPort, err))
			return
		}
		warn := fmt.Sprintf("直连端口 %d 与当前主服务端口冲突，已自动改用端口 %d，请更换端口或设为 0", wantPort, srv.port)
		m.installLANServer(gen, srv, warn)
		return
	}

	srv, err := m.startLANListener(wantPort)
	if err == nil {
		m.installLANServer(gen, srv, "")
		return
	}
	if wantPort == 0 {
		m.installLANServer(gen, nil, err.Error())
		return
	}

	m.mu.Lock()
	if m.lanGen == gen && !m.bg.isClosed() {
		m.lanErr = err.Error()
	}
	m.mu.Unlock()

	m.bg.goRun(func(ctx context.Context) {
		m.retryFixedLANPort(ctx, gen, wantPort)
	})
}

func (m *Manager) retryFixedLANPort(ctx context.Context, gen uint64, wantPort int) {
	deadline := time.Now().Add(lanRebindWindow)
	var lastErr error
	for time.Now().Before(deadline) {
		if sleepWithContext(ctx, lanRebindInterval) != nil {
			return
		}
		m.mu.RLock()
		stale := m.bg.isClosed() || m.lanGen != gen
		reserved := m.isReservedPortLocked(wantPort)
		m.mu.RUnlock()
		if stale {
			return
		}
		if reserved {
			break
		}
		srv, err := m.startLANListener(wantPort)
		if err == nil {
			m.installLANServer(gen, srv, "")
			m.notifyUpdated()
			return
		}
		lastErr = err
	}

	if ctx.Err() != nil {
		return
	}

	m.mu.RLock()
	stale := m.bg.isClosed() || m.lanGen != gen
	reserved := m.isReservedPortLocked(wantPort)
	m.mu.RUnlock()
	if stale {
		return
	}
	srv, err := m.startLANListener(0)
	if err != nil {
		errText := err.Error()
		if lastErr != nil {
			errText = lastErr.Error()
		}
		m.installLANServer(gen, nil, errText)
	} else {
		var warn string
		if reserved {
			warn = fmt.Sprintf("直连端口 %d 与当前主服务端口冲突，已自动改用端口 %d，请更换端口或设为 0", wantPort, srv.port)
		} else {
			warn = fmt.Sprintf("直连端口 %d 已被占用，已自动改用端口 %d", wantPort, srv.port)
		}
		m.installLANServer(gen, srv, warn)
	}
	m.notifyUpdated()
}

func (m *Manager) installLANServer(gen uint64, srv *lanServer, errText string) {
	m.mu.Lock()
	if m.bg.isClosed() || m.lanGen != gen {
		m.mu.Unlock()
		if srv != nil {
			srv.Close()
		}
		return
	}
	if srv != nil {
		m.lanSrv = srv
		m.lanPort = srv.port
		m.lanErr = errText
		host := srv.host
		if host == "" {
			host = "0.0.0.0"
		}
		if errText != "" {
			log.Printf("friends: LAN direct thin listener ready on %s:%d (%s)", host, srv.port, errText)
		} else {
			log.Printf("friends: LAN direct thin listener ready on %s:%d", host, srv.port)
		}
	} else {
		m.lanErr = errText
		log.Printf("friends: failed to start LAN listener: %s", errText)
	}
	m.mu.Unlock()
}

func (m *Manager) reconcileRelayDemand() {
	if m.relayMgr == nil {
		return
	}
	bgCtx, done, ok := m.bg.enter()
	if !ok {
		return
	}
	defer done()

	st := m.store.snapshot()
	hasGroups := m.hasGroups()
	var ownedNodes []relay.OwnedNode
	if m.relayMgr.CheckRemoteAccess() == nil {
		ownedNodes = m.relayMgr.ListNodes()
	}
	if bgCtx.Err() != nil || m.bg.isClosed() {
		return
	}
	needRelay := hasGroups || (st.IsActivated() && (len(st.Friends) > 0 || st.Profile.AcceptsRequests() || len(st.IncomingRequests) > 0 || len(st.OutgoingRequests) > 0))
	m.relayMgr.SetDemandPeerRelay(needRelay)

	seen := make(map[string]struct{}, len(st.Friends)+len(st.OutgoingRequests)+len(ownedNodes))
	ids := make([]string, 0, len(st.Friends)+len(st.OutgoingRequests)+len(ownedNodes))
	for _, f := range st.Friends {
		if _, dup := seen[f.DeviceID]; !dup {
			seen[f.DeviceID] = struct{}{}
			ids = append(ids, f.DeviceID)
		}
	}
	for _, r := range st.OutgoingRequests {
		if _, dup := seen[r.DeviceID]; !dup {
			seen[r.DeviceID] = struct{}{}
			ids = append(ids, r.DeviceID)
		}
	}
	for _, n := range ownedNodes {
		if _, dup := seen[n.DeviceID]; !dup {
			seen[n.DeviceID] = struct{}{}
			ids = append(ids, n.DeviceID)
		}
	}
	m.relayMgr.WatchPeers(ids)
}

func (m *Manager) localLANAddrs() []string {
	st := m.store.snapshot()
	if !st.Profile.LANEnabled {
		return nil
	}
	m.mu.RLock()
	port := m.lanPort
	m.mu.RUnlock()
	var addrs []string
	if port > 0 {
		addrs = append(addrs, DetectLocalLANAddrs(port)...)
	}
	addrs = append(addrs, st.Profile.ExtraLANAddrs...)
	return cleanAddrList(addrs)
}

// LocalExposedCats resolves the local cats visible to friends (always including the default reception cat).
func (m *Manager) LocalExposedCats(ctx context.Context) ([]FriendCat, string) {
	cats, defID := m.localExposedCats(ctx, nil)
	capFriendCatAvatarBudget(cats)
	return cats, defID
}

func (m *Manager) localExposedCats(ctx context.Context, callable map[string]bool) ([]FriendCat, string) {
	st := m.store.snapshot()
	var agents []store.Agent
	if m.agentsFn != nil {
		if list, err := m.agentsFn(ctx); err == nil {
			agents = list
		}
	}
	if len(agents) == 0 {
		return nil, st.Profile.DefaultCatID
	}

	defaultID := strings.TrimSpace(st.Profile.DefaultCatID)
	var defaultAgent *store.Agent
	for i := range agents {
		if agents[i].ID == defaultID {
			defaultAgent = &agents[i]
			break
		}
	}
	if defaultAgent == nil {
		for i := range agents {
			if agents[i].IsCallable() {
				defaultAgent = &agents[i]
				break
			}
		}
	}
	if defaultAgent == nil {
		defaultAgent = &agents[0]
	}
	defaultID = defaultAgent.ID

	exposedSet := map[string]bool{defaultID: true}
	for _, cid := range st.Profile.ExposedCatIDs {
		cid = strings.TrimSpace(cid)
		if cid != "" {
			exposedSet[cid] = true
		}
	}

	out := make([]FriendCat, 0, len(exposedSet))
	addCat := func(a store.Agent, isDef bool) {
		if callable != nil {
			callable[a.ID] = a.IsCallable()
		}
		name := strings.TrimSpace(a.DisplayName)
		if name == "" {
			name = strings.TrimSpace(a.Name)
		}
		if name == "" {
			name = a.ID
		}
		role := strings.TrimSpace(a.Profile.Summary)
		if role == "" && isDef {
			role = "默认接待"
		}
		out = append(out, FriendCat{
			ID:        a.ID,
			Name:      name,
			Role:      role,
			Color:     a.Color,
			Avatar:    sanitizeFriendCatAvatar(a.Avatar),
			Adapter:   a.Adapter,
			IsDefault: isDef,
		})
	}
	addCat(*defaultAgent, true)
	for _, a := range agents {
		if a.ID == defaultID || !exposedSet[a.ID] {
			continue
		}
		addCat(a, false)
	}
	return out, defaultID
}

// ExposedCatsForFriend resolves the local cats visible to a specific friend.
// An empty override inherits the global exposed list; a non-empty override is
// intersected with it and never falls back to the global list when the
// intersection is empty. The chosen default cat is always first in the result.
func (m *Manager) ExposedCatsForFriend(ctx context.Context, deviceID string) ([]FriendCat, string) {
	return m.exposedCatsForFriend(ctx, deviceID, make(map[string]bool))
}

// ExposedCatsForConfirmedFriend atomically checks that deviceID is still a trusted friend
// and computes the exact cats visible to that friend from the same friend record, ensuring
// a concurrently removed friend never falls back to the global exposed-cat list.
func (m *Manager) ExposedCatsForConfirmedFriend(ctx context.Context, deviceID string) (Friend, []FriendCat, bool) {
	f, ok := m.store.getFriend(deviceID)
	if !ok {
		return Friend{}, nil, false
	}
	global, _ := m.localExposedCats(ctx, make(map[string]bool))
	allowed := make(map[string]bool, len(f.ExposedCatIDs))
	for _, id := range f.ExposedCatIDs {
		allowed[id] = true
	}
	cats := make([]FriendCat, 0, len(global))
	for _, cat := range global {
		if len(allowed) > 0 && !allowed[cat.ID] {
			continue
		}
		cat.IsDefault = false
		cats = append(cats, cat)
	}
	capFriendCatAvatarBudget(cats)
	return f, cats, true
}

func (m *Manager) exposedCatsForFriend(ctx context.Context, deviceID string, callable map[string]bool) ([]FriendCat, string) {
	global, _ := m.localExposedCats(ctx, callable)
	f, _ := m.store.getFriend(deviceID)
	allowed := make(map[string]bool, len(f.ExposedCatIDs))
	for _, id := range f.ExposedCatIDs {
		allowed[id] = true
	}
	cats := make([]FriendCat, 0, len(global))

	first := -1
	for _, cat := range global {
		if len(allowed) > 0 && !allowed[cat.ID] {
			continue
		}
		cat.IsDefault = false
		if first < 0 && callable[cat.ID] {
			first = len(cats)
		}
		cats = append(cats, cat)
	}
	if first < 0 {
		capFriendCatAvatarBudget(cats)
		return cats, ""
	}
	cats[0], cats[first] = cats[first], cats[0]
	cats[0].IsDefault = true
	capFriendCatAvatarBudget(cats)
	return cats, cats[0].ID
}

// Snapshot returns the safe public view of host profile, LAN/relay status, and friends list.
func (m *Manager) Snapshot(ctx context.Context) SnapshotView {
	st := m.store.snapshot()
	exposed, defID := m.LocalExposedCats(ctx)
	profile := st.Profile
	profile.DefaultCatID = defID
	profile.ExposedCatIDs = make([]string, 0, len(exposed))
	for _, c := range exposed {
		profile.ExposedCatIDs = append(profile.ExposedCatIDs, c.ID)
	}
	if profile.ExtraLANAddrs == nil {
		profile.ExtraLANAddrs = []string{}
	}

	m.mu.RLock()
	lanPort := m.lanPort
	lanListening := m.lanSrv != nil
	lanErr := m.lanErr
	liveCopy := make(map[string]LivePeerState, len(m.live))
	for k, v := range m.live {
		liveCopy[k] = v
	}
	m.mu.RUnlock()

	var devID, fp, relayURL, relayErr string
	var relayConnected, publicRelayDisabled bool
	if m.relayMgr != nil {
		rv := m.relayMgr.Status()
		devID = rv.DeviceID
		fp = rv.Fingerprint
		relayURL = rv.RelayURL
		relayConnected = rv.Connected
		relayErr = rv.LastError
		publicRelayDisabled = rv.PublicRelayDisabled
	}

	friendsView := buildFriendViews(st.Friends, liveCopy)
	incomingView := buildRequestViews(st.IncomingRequests, false)
	outgoingView := buildRequestViews(st.OutgoingRequests, true)
	detected := m.localLANAddrs()
	if detected == nil {
		detected = []string{}
	}

	blocked := st.BlockedDeviceIDs
	if blocked == nil {
		blocked = []string{}
	}
	return SnapshotView{
		Activated:           m.isActivated(st),
		DeviceID:            devID,
		FriendID:            FormatFriendID(devID),
		Fingerprint:         fp,
		Profile:             profile,
		ExposedCats:         exposed,
		EffectivePort:       lanPort,
		DetectedLAN:         detected,
		LANListening:        lanListening,
		LANError:            lanErr,
		RelayURL:            relayURL,
		RelayConnected:      relayConnected,
		RelayError:          relayErr,
		PublicRelayDisabled: publicRelayDisabled,
		Friends:             friendsView,
		IncomingRequests:    incomingView,
		OutgoingRequests:    outgoingView,
		BlockedDeviceIDs:    blocked,
	}
}

// HasFriends reports whether at least one friend is configured (used to gate prompt injection).
func (m *Manager) HasFriends() bool {
	if m == nil {
		return false
	}
	return len(m.store.snapshot().Friends) > 0
}

// ResolveFriend resolves a friend by exact device/friend ID first, then exact name,
// then device ID prefix or device name, returning ErrAmbiguousFriend on multi-match.
func (m *Manager) ResolveFriend(query string) (Friend, error) {
	return m.store.findFriendErr(query)
}

// GetFriend returns a friend by exact device ID.
func (m *Manager) GetFriend(deviceID string) (Friend, bool) {
	return m.store.getFriend(deviceID)
}

func (m *Manager) resolveSendFriend(req SendRequest) (Friend, error) {
	if req.FriendDeviceID != "" {
		f, ok := m.store.getFriend(req.FriendDeviceID)
		if !ok {
			return Friend{}, fmt.Errorf("%w: %s", ErrFriendNotFound, req.FriendDeviceID)
		}
		return f, nil
	}
	f, err := m.store.findFriendErr(req.FriendQuery)
	if err != nil {
		if errors.Is(err, ErrFriendNotFound) {
			return Friend{}, fmt.Errorf("%w: %s", ErrFriendNotFound, req.FriendQuery)
		}
		return Friend{}, err
	}
	return f, nil
}

// ResolveOutgoingThread resolves and validates the threadId that would be used for req
// without mutating thread storage or dispatching network traffic. Callers such as
// ask_before_send approval creation use this to freeze thread routing at submission time.
func (m *Manager) ResolveOutgoingThread(req SendRequest) (string, error) {
	f, err := m.resolveSendFriend(req)
	if err != nil {
		return "", err
	}
	threadID, _, err := m.resolveOutgoingThread(f.DeviceID, req)
	if err != nil {
		return "", err
	}
	return threadID, nil
}

func (m *Manager) handleLANPacket(ctx context.Context, raw []byte) ([]byte, int, error) {
	hctx, done, ok := m.bg.enterCtx(ctx)
	if !ok {
		return nil, http.StatusServiceUnavailable, ErrManagerClosed
	}
	defer done()
	resp, err := m.handleIncomingPacket(hctx, raw, ViaLAN)
	if err != nil {
		status := http.StatusForbidden
		switch {
		case errors.Is(err, ErrManagerClosed):
			status = http.StatusServiceUnavailable
		case errors.Is(err, ErrRateLimited):
			status = http.StatusTooManyRequests
		case errors.Is(err, relay.ErrRoomFileTooLarge):
			status = http.StatusRequestEntityTooLarge
		}
		return nil, status, err
	}
	return resp, http.StatusOK, nil
}

func (m *Manager) handleRelayPacket(ctx context.Context, fromDeviceID string, payload json.RawMessage) (json.RawMessage, error) {
	hctx, done, ok := m.bg.enterCtx(ctx)
	if !ok {
		return nil, ErrManagerClosed
	}
	defer done()

	resp, err := m.handleIncomingPacket(hctx, []byte(payload), ViaRelay)
	if err != nil {
		return nil, err
	}
	return json.RawMessage(resp), nil
}

func (m *Manager) messageHandler() IncomingHandler {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.onMessage
}

func (m *Manager) deviceMessageHandler() DeviceIncomingHandler {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.onDeviceMessage
}

func (m *Manager) clearLiveState(deviceID string) {
	m.mu.Lock()
	delete(m.live, deviceID)
	m.mu.Unlock()
}

func (m *Manager) detachOnClose() *lanServer {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.lanGen++
	srv := m.lanSrv
	m.lanSrv = nil
	m.lanPort = 0
	if m.localRetryStop != nil {
		close(m.localRetryStop)
		m.localRetryStop = nil
	}
	return srv
}
