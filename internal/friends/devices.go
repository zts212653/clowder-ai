package friends

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

var (
	ErrDeviceOffline    = errors.New("目标设备当前离线")
	ErrAmbiguousDevice  = errors.New("多个我的设备名称匹配，请使用更精确的名称或设备 ID")
	ErrCannotPairSelf   = errors.New("不能配对本机自己，请粘贴另一台电脑的配对链接")
	ErrInvalidPairInput = errors.New("无效的配对链接或配对码")
)

const deviceThreadPrefix = "device:"

func deviceThreadPeerID(deviceID string) string {
	return deviceThreadPrefix + strings.TrimSpace(deviceID)
}

// OwnedNodeView is the safe public view of a same-sovereignty peer computer.
type OwnedNodeView struct {
	DeviceID       string       `json:"deviceId"`
	Fingerprint    string       `json:"fingerprint"`
	SignPub        string       `json:"signPub"`
	Name           string       `json:"name"`
	RelayURL       string       `json:"relayUrl,omitempty"`
	LANAddrs       []string     `json:"lanAddrs"`
	ManualLANAddrs []string     `json:"manualLanAddrs"`
	AddedAt        string       `json:"addedAt"`
	LastSeenAt     string       `json:"lastSeenAt,omitempty"`
	Status         TransportVia `json:"status"`
	LatencyMS      int64        `json:"latencyMs,omitempty"`
	ActiveAddr     string       `json:"activeAddr,omitempty"`
	Cats           []FriendCat  `json:"cats"`
	Via            TransportVia `json:"via,omitempty"`
}

// OwnedNodesSnapshot summarizes this host and all linked same-sovereignty computers.
type OwnedNodesSnapshot struct {
	Enabled         bool            `json:"enabled"`
	RemoteDisabled  bool            `json:"remoteDisabled,omitempty"`
	LocalDeviceID   string          `json:"localDeviceId"`
	LocalDeviceName string          `json:"localDeviceName"`
	Fingerprint     string          `json:"fingerprint"`
	EffectivePort   int             `json:"effectivePort"`
	DetectedLAN     []string        `json:"detectedLan"`
	LANListening    bool            `json:"lanListening"`
	RelayURL        string          `json:"relayUrl"`
	RelayConnected  bool            `json:"relayConnected"`
	Nodes           []OwnedNodeView `json:"nodes"`
}

// DeviceIncomingMessage describes an authenticated same-sovereignty message arriving from another of the user's computers.
type DeviceIncomingMessage struct {
	Node          relay.OwnedNode
	FromCatName   string
	TargetCatID   string
	TargetCatName string
	Text          string
	Files         []PeerFileRef
	ThreadID      string
	Via           TransportVia
	MatchedRoute  *ThreadRoute
}

// DeviceIncomingHandler handles an incoming owned-device message inside the engine.
type DeviceIncomingHandler func(ctx context.Context, msg DeviceIncomingMessage) (IncomingResult, error)

// DeviceSendRequest specifies an outbound same-sovereignty cross-device dispatch.
type DeviceSendRequest struct {
	DeviceQuery   string
	DeviceID      string
	TargetCat     string
	Text          string
	FilePaths     []string
	FileNames     []string
	ThreadID      string
	LocalTopicID  string
	LocalAgentID  string
	LocalCatName  string
	IsDeviceTopic bool
}

// DeviceSendResult reports delivery status, transport (lan/relay/offline), latency, and thread ID.
type DeviceSendResult struct {
	Delivered  bool         `json:"delivered"`
	Offline    bool         `json:"offline,omitempty"`
	DeviceID   string       `json:"deviceId"`
	DeviceName string       `json:"deviceName"`
	TargetCat  string       `json:"targetCat,omitempty"`
	ThreadID   string       `json:"threadId"`
	Via        TransportVia `json:"via"`
	LatencyMS  int64        `json:"latencyMs,omitempty"`
	Files      []SentFile   `json:"files,omitempty"`
	Error      string       `json:"error,omitempty"`
}

type nodePairPayload struct {
	ReqID         string      `json:"reqId"`
	DeviceName    string      `json:"deviceName"`
	RelayURL      string      `json:"relayUrl,omitempty"`
	LANAddrs      []string    `json:"lanAddrs,omitempty"`
	PairProof     string      `json:"pairProof"`
	ClientID      string      `json:"clientId,omitempty"`
	ClientSignPub string      `json:"clientSignPub,omitempty"`
	ClientName    string      `json:"clientName,omitempty"`
	Cats          []FriendCat `json:"cats,omitempty"`
}

type nodePairAckPayload struct {
	ReqID        string      `json:"reqId"`
	Accepted     bool        `json:"accepted"`
	DeviceName   string      `json:"deviceName"`
	RelayURL     string      `json:"relayUrl,omitempty"`
	LANAddrs     []string    `json:"lanAddrs,omitempty"`
	Cats         []FriendCat `json:"cats,omitempty"`
	ClientPaired bool        `json:"clientPaired,omitempty"`
}

// SetDeviceIncomingHandler wires the engine handler invoked when a same-sovereignty owned-device message arrives.
func (m *Manager) SetDeviceIncomingHandler(fn DeviceIncomingHandler) {
	m.devicesMu.Lock()
	m.onDeviceMessage = fn
	m.devicesMu.Unlock()
}

func (m *Manager) deviceMessageHandler() DeviceIncomingHandler {
	m.devicesMu.RLock()
	defer m.devicesMu.RUnlock()
	return m.onDeviceMessage
}

// SetDevicesUpdatedObserver registers a callback fired whenever owned devices or their reachability change.
func (m *Manager) SetDevicesUpdatedObserver(fn func(OwnedNodesSnapshot)) {
	m.devicesMu.Lock()
	m.onDevicesUpdatedFn = fn
	m.devicesMu.Unlock()
}

func (m *Manager) notifyDevicesUpdated() {
	if m.isClosed() {
		return
	}
	m.devicesMu.RLock()
	fn := m.onDevicesUpdatedFn
	m.devicesMu.RUnlock()
	if fn != nil {
		fn(m.ListOwnedNodes(context.Background()))
	}
}

func (m *Manager) handleOwnedNodesChanged() {
	if m.isClosed() {
		return
	}
	m.reconcileLANListener()
	m.reconcileRelayDemand()
	m.notifyDevicesUpdated()
}

func (m *Manager) checkDeviceAccess() error {
	if m.relayMgr == nil {
		return ErrRelayNotReady
	}
	if m.isClosed() {
		return ErrManagerClosed
	}
	return m.relayMgr.CheckRemoteAccess()
}

func (m *Manager) ensureLANReadyForPairing() {
	if m.isClosed() {
		return
	}
	m.reconcileLANListenerWithForce(true)
}

func (m *Manager) startLANListener(port int) (*lanServer, error) {
	var onTunnel http.HandlerFunc
	if m.relayMgr != nil {
		onTunnel = func(w http.ResponseWriter, r *http.Request) {
			ctx, done, ok := m.bg.enterCtx(r.Context())
			if !ok {
				http.Error(w, ErrManagerClosed.Error(), http.StatusServiceUnavailable)
				return
			}
			defer done()
			m.relayMgr.ServeDirectTunnel(w, r.WithContext(ctx))
		}
	}
	return startLANServerWithTunnel(port, m.handleLANPacket, onTunnel)
}

// ParsePairingInput extracts a PairingPayload from a `#pair=<b64u>` URL or raw base64url JSON.
func ParsePairingInput(raw string) (*relay.PairingPayload, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, ErrInvalidPairInput
	}
	encoded := s
	if idx := strings.Index(s, "pair="); idx >= 0 {
		encoded = s[idx+len("pair="):]
		if amp := strings.IndexAny(encoded, "& \t\r\n"); amp >= 0 {
			encoded = encoded[:amp]
		}
	}
	dec, err := relay.DecodeB64U(encoded)
	if err != nil {
		return nil, ErrInvalidPairInput
	}
	var p relay.PairingPayload
	if err := json.Unmarshal(dec, &p); err != nil {
		return nil, ErrInvalidPairInput
	}
	p.DeviceID = strings.TrimSpace(p.DeviceID)
	p.SignPub = strings.TrimSpace(p.SignPub)
	p.PairSecret = strings.TrimSpace(p.PairSecret)
	p.Relay = relay.NormalizeRelayHTTPBase(p.Relay)
	if p.Version != 1 || p.DeviceID == "" || p.SignPub == "" || p.PairSecret == "" {
		return nil, ErrInvalidPairInput
	}
	pubRaw, err := relay.DecodeB64U(p.SignPub)
	if err != nil || len(pubRaw) != 65 || relay.KeyIDFromPublicBytes(pubRaw) != p.DeviceID {
		return nil, ErrInvalidPairInput
	}
	return &p, nil
}

// HasOwnedNodes reports whether at least one same-sovereignty owned computer is paired.
func (m *Manager) HasOwnedNodes() bool {
	return m != nil && m.checkDeviceAccess() == nil && len(m.relayMgr.ListNodes()) > 0
}

// LocalAllCats returns all local cats (callable first) for same-sovereignty owned-device dispatch,
// without applying external friend exposure filters.
func (m *Manager) LocalAllCats(ctx context.Context) ([]FriendCat, string) {
	var agents []store.Agent
	if m.agentsFn != nil {
		if list, err := m.agentsFn(ctx); err == nil {
			agents = list
		}
	}
	if len(agents) == 0 {
		return nil, ""
	}
	out := make([]FriendCat, 0, len(agents))
	defaultID := ""
	appendAgent := func(a store.Agent) {
		isDef := defaultID == "" && a.IsCallable()
		if isDef {
			defaultID = a.ID
		}
		name := strings.TrimSpace(a.DisplayName)
		if name == "" {
			name = strings.TrimSpace(a.Name)
		}
		if name == "" {
			name = a.ID
		}
		out = append(out, FriendCat{
			ID:        a.ID,
			Name:      name,
			Role:      strings.TrimSpace(a.Profile.Summary),
			Color:     a.Color,
			Avatar:    sanitizeFriendCatAvatar(a.Avatar),
			Adapter:   a.Adapter,
			IsDefault: isDef,
		})
	}
	for _, a := range agents {
		if a.IsCallable() {
			appendAgent(a)
		}
	}
	for _, a := range agents {
		if !a.IsCallable() {
			appendAgent(a)
		}
	}
	if defaultID == "" && len(out) > 0 {
		out[0].IsDefault = true
		defaultID = out[0].ID
	}
	capFriendCatAvatarBudget(out)
	return out, defaultID
}

// ResolveOwnedNode resolves a same-sovereignty owned node by exact deviceId, exact name,
// unique deviceId prefix, or unique name match (strictly searching relay.json Nodes[], never friends.json).
func (m *Manager) ResolveOwnedNode(query string) (relay.OwnedNode, error) {
	if m == nil || m.relayMgr == nil {
		return relay.OwnedNode{}, ErrRelayNotReady
	}
	q := strings.TrimSpace(query)
	if q == "" {
		return relay.OwnedNode{}, relay.ErrNodeNotFound
	}
	nodes := m.relayMgr.ListNodes()
	for _, n := range nodes {
		if strings.EqualFold(n.DeviceID, q) {
			return n, nil
		}
	}
	var exactName []relay.OwnedNode
	for _, n := range nodes {
		if strings.EqualFold(strings.TrimSpace(n.Name), q) {
			exactName = append(exactName, n)
		}
	}
	if len(exactName) == 1 {
		return exactName[0], nil
	}
	if len(exactName) > 1 {
		return relay.OwnedNode{}, ErrAmbiguousDevice
	}
	lq := strings.ToLower(q)
	var prefixMatches []relay.OwnedNode
	for _, n := range nodes {
		if strings.HasPrefix(strings.ToLower(n.DeviceID), lq) || strings.Contains(strings.ToLower(n.Name), lq) {
			prefixMatches = append(prefixMatches, n)
		}
	}
	if len(prefixMatches) == 1 {
		return prefixMatches[0], nil
	}
	if len(prefixMatches) > 1 {
		return relay.OwnedNode{}, ErrAmbiguousDevice
	}
	return relay.OwnedNode{}, relay.ErrNodeNotFound
}

// ListOwnedNodes returns this host's identity/LAN info and all linked same-sovereignty owned computers.
func (m *Manager) ListOwnedNodes(ctx context.Context) OwnedNodesSnapshot {
	lanPort, lanListening, _ := m.lanListenerStatus()
	liveCopy := m.liveStateSnapshot()
	catsCopy := m.deviceCatsSnapshot()

	var rv relay.StatusView
	if m.relayMgr != nil {
		rv = m.relayMgr.Status()
	}
	detected := m.localLANAddrs()
	if detected == nil {
		detected = []string{}
	}
	views := make([]OwnedNodeView, 0, len(rv.Nodes))
	for _, n := range rv.Nodes {
		views = append(views, buildOwnedNodeView(n, liveCopy[n.DeviceID], catsCopy[n.DeviceID]))
	}
	return OwnedNodesSnapshot{
		LocalDeviceID:   rv.DeviceID,
		RemoteDisabled:  rv.RemoteDisabled,
		Enabled:         rv.Enabled,
		LocalDeviceName: rv.DeviceName,
		Fingerprint:     rv.Fingerprint,
		EffectivePort:   lanPort,
		DetectedLAN:     detected,
		LANListening:    lanListening,
		RelayURL:        rv.RelayURL,
		RelayConnected:  rv.Connected,
		Nodes:           views,
	}
}

func buildOwnedNodeView(n relay.OwnedNode, ls LivePeerState, cats []FriendCat) OwnedNodeView {
	status := ls.Status
	if status == "" {
		if ls.RelayOnline {
			status = ViaRelay
		} else {
			status = ViaOffline
		}
	}
	lanAddrs := n.LANAddrs
	if lanAddrs == nil {
		lanAddrs = []string{}
	}
	manualAddrs := n.ManualLANAddrs
	if manualAddrs == nil {
		manualAddrs = []string{}
	}
	if cats == nil {
		cats = []FriendCat{}
	}
	return OwnedNodeView{
		DeviceID:       n.DeviceID,
		Fingerprint:    relay.FormatFingerprint(n.DeviceID),
		SignPub:        n.SignPub,
		Name:           n.Name,
		RelayURL:       n.RelayURL,
		LANAddrs:       lanAddrs,
		ManualLANAddrs: manualAddrs,
		AddedAt:        n.AddedAt,
		LastSeenAt:     n.LastSeenAt,
		Status:         status,
		LatencyMS:      ls.LatencyMS,
		ActiveAddr:     ls.ActiveAddr,
		Cats:           cats,
		Via:            status,
	}
}

// PairOwnedNode performs one-step bidirectional pairing using a `#pair=` link from another of the user's computers.
func (m *Manager) PairOwnedNode(ctx context.Context, rawInput, clientID, clientSignPub, clientName string) (OwnedNodeView, error) {
	if err := m.checkDeviceAccess(); err != nil {
		return OwnedNodeView{}, err
	}
	id, err := m.identity()
	if err != nil {
		return OwnedNodeView{}, err
	}

	parsed, err := ParsePairingInput(rawInput)
	if err != nil {
		return OwnedNodeView{}, err
	}
	if parsed.DeviceID == id.DeviceID() {
		return OwnedNodeView{}, ErrCannotPairSelf
	}
	peerPubRaw, err := relay.DecodeB64U(parsed.SignPub)
	if err != nil {
		return OwnedNodeView{}, ErrInvalidPairInput
	}
	pairSecret, err := relay.DecodeB64U(parsed.PairSecret)
	if err != nil || len(pairSecret) == 0 {
		return OwnedNodeView{}, ErrInvalidPairInput
	}

	m.ensureLANReadyForPairing()
	defer m.reconcileLANListener()

	reqID, err := newReqID("np_")
	if err != nil {
		return OwnedNodeView{}, err
	}
	proof := relay.ComputePairProof(pairSecret, relay.BuildNodePairTranscript(parsed.DeviceID, id.DeviceID(), reqID))

	rv := m.relayMgr.Status()
	myCats, _ := m.LocalAllCats(ctx)
	payloadBytes, err := json.Marshal(nodePairPayload{
		ReqID:         reqID,
		DeviceName:    sanitizeDisplayLabel(rv.DeviceName, 64),
		RelayURL:      rv.RelayURL,
		LANAddrs:      m.localLANAddrs(),
		PairProof:     relay.B64U(proof),
		ClientID:      strings.TrimSpace(clientID),
		ClientSignPub: strings.TrimSpace(clientSignPub),
		ClientName:    sanitizeDisplayLabel(clientName, 64),
		Cats:          myCats,
	})
	if err != nil {
		return OwnedNodeView{}, err
	}
	packet, err := SealPacket(id, parsed.DeviceID, peerPubRaw, KindNodePair, payloadBytes)
	if err != nil {
		return OwnedNodeView{}, err
	}

	var ack nodePairAckPayload
	verifyResp := func(respRaw []byte) error {
		opened, oerr := OpenPacket(id, respRaw, peerPubRaw)
		if oerr != nil || opened.Kind != KindReply {
			return ErrInvalidReply
		}
		if err := json.Unmarshal(opened.Plaintext, &ack); err != nil || ack.ReqID != reqID || !ack.Accepted {
			return ErrInvalidReply
		}
		return nil
	}

	lanCandidates := candidateLANAddrsFor(nil, parsed.LANAddrs)
	_, via, latency, activeAddr, err := m.dispatchPacket(ctx, parsed.DeviceID, lanCandidates, packet, true, verifyResp)
	if err != nil {
		if errors.Is(err, ErrFriendOffline) {
			return OwnedNodeView{}, ErrDeviceOffline
		}
		return OwnedNodeView{}, err
	}

	nodeName := sanitizeDisplayLabel(ack.DeviceName, 64)
	if nodeName == "" {
		nodeName = sanitizeDisplayLabel(parsed.DeviceName, 64)
	}
	relayURL := relay.NormalizeRelayHTTPBase(ack.RelayURL)
	if relayURL == "" {
		relayURL = parsed.Relay
	}
	lanAddrs := filterLANAddrsExcluding(cleanAddrList(append(parsed.LANAddrs, ack.LANAddrs...)), m.localLANAddrs())
	if err := m.checkDeviceAccess(); err != nil {
		return OwnedNodeView{}, err
	}
	saved, err := m.relayMgr.UpsertNode(relay.OwnedNode{
		DeviceID:   parsed.DeviceID,
		SignPub:    parsed.SignPub,
		Name:       nodeName,
		RelayURL:   relayURL,
		LANAddrs:   lanAddrs,
		LastSeenAt: time.Now().UTC().Format(time.RFC3339),
	})
	if err != nil {
		return OwnedNodeView{}, err
	}

	cats := sanitizeFriendCats(ack.Cats)
	m.setDeviceCats(saved.DeviceID, cats)
	m.recordLiveState(saved.DeviceID, via, latency, activeAddr, via == ViaRelay)
	m.notifyDevicesUpdated()

	return buildOwnedNodeView(saved, m.liveStateFor(saved.DeviceID), cats), nil
}

// ProbeOwnedNode checks live LAN/relay reachability and refreshes remote cats & LAN addresses.
func (m *Manager) ProbeOwnedNode(ctx context.Context, query string) (OwnedNodeView, error) {
	if err := m.checkDeviceAccess(); err != nil {
		return OwnedNodeView{}, err
	}
	id, err := m.identity()
	if err != nil {
		return OwnedNodeView{}, err
	}
	node, err := m.ResolveOwnedNode(query)
	if err != nil {
		return OwnedNodeView{}, err
	}
	peerPubRaw, err := relay.DecodeB64U(node.SignPub)
	if err != nil {
		return OwnedNodeView{}, err
	}
	reqID, err := newReqID("dp_")
	if err != nil {
		return OwnedNodeView{}, err
	}
	myCats, _ := m.LocalAllCats(ctx)
	reqBytes, err := json.Marshal(pingPayload{
		ReqID:      reqID,
		DeviceName: m.relayMgr.Status().DeviceName,
		LANAddrs:   m.localLANAddrs(),
		Cats:       myCats,
	})
	if err != nil {
		return OwnedNodeView{}, err
	}
	packet, err := SealPacket(id, node.DeviceID, peerPubRaw, KindDevicePing, reqBytes)
	if err != nil {
		return OwnedNodeView{}, err
	}
	var rep pingPayload
	verifyResp := func(respRaw []byte) error {
		opened, oerr := OpenPacket(id, respRaw, peerPubRaw)
		if oerr != nil || opened.Kind != KindReply {
			return ErrInvalidReply
		}
		if err := json.Unmarshal(opened.Plaintext, &rep); err != nil || rep.ReqID != reqID {
			return ErrInvalidReply
		}
		return nil
	}

	m.clearLANCooldown(node.DeviceID)
	_, via, latency, activeAddr, err := m.dispatchPacket(ctx, node.DeviceID, candidateNodeLANAddrs(node), packet, true, verifyResp)
	if err != nil {
		if errors.Is(err, ErrFriendOffline) {
			m.recordLiveState(node.DeviceID, ViaOffline, 0, "", false)
			m.notifyDevicesUpdated()
			return buildOwnedNodeView(node, m.liveStateFor(node.DeviceID), m.deviceCatsFor(node.DeviceID)), nil
		}
		return OwnedNodeView{}, err
	}

	m.syncOwnedNodeMetadata(node, sanitizeDisplayLabel(rep.DeviceName, 64), rep.LANAddrs, rep.Cats)
	m.recordLiveState(node.DeviceID, via, latency, activeAddr, via == ViaRelay)
	m.notifyDevicesUpdated()
	updated, _ := m.relayMgr.GetNode(node.DeviceID)
	if updated.DeviceID == "" {
		updated = node
	}
	return buildOwnedNodeView(updated, m.liveStateFor(node.DeviceID), m.deviceCatsFor(node.DeviceID)), nil
}

// UpdateOwnedNode renames a linked computer or updates its manual LAN addresses.
func (m *Manager) UpdateOwnedNode(deviceID string, name *string, manualLANAddrs *[]string) (OwnedNodeView, error) {
	if m == nil || m.relayMgr == nil {
		return OwnedNodeView{}, ErrRelayNotReady
	}
	var cleanedManual *[]string
	if manualLANAddrs != nil {
		clean := cleanAddrList(*manualLANAddrs)
		cleanedManual = &clean
	}
	saved, err := m.relayMgr.UpdateNode(deviceID, name, cleanedManual)
	if err != nil {
		return OwnedNodeView{}, err
	}
	return buildOwnedNodeView(saved, m.liveStateFor(saved.DeviceID), m.deviceCatsFor(saved.DeviceID)), nil
}

// RemoveOwnedNode removes an owned host node from relay.json and clears cached state.
func (m *Manager) RemoveOwnedNode(deviceID string) error {
	if m == nil || m.relayMgr == nil {
		return ErrRelayNotReady
	}
	node, err := m.ResolveOwnedNode(deviceID)
	if err != nil {
		return err
	}
	if err := m.relayMgr.RemoveNode(node.DeviceID); err != nil {
		return err
	}
	m.devicesMu.Lock()
	delete(m.deviceCats, node.DeviceID)
	m.devicesMu.Unlock()
	m.clearLiveState(node.DeviceID)
	return nil
}

func (m *Manager) handleIncomingNodePair(ctx context.Context, id *relay.IdentityKey, raw []byte, via TransportVia) ([]byte, error) {
	if err := m.checkDeviceAccess(); err != nil {
		return nil, err
	}
	opened, err := OpenPacket(id, raw, nil)
	if err != nil {
		return nil, err
	}
	if opened.Kind != KindNodePair {
		return nil, ErrInvalidReply
	}
	if opened.FromDeviceID == id.DeviceID() {
		return nil, ErrCannotPairSelf
	}
	var req nodePairPayload
	if err := json.Unmarshal(opened.Plaintext, &req); err != nil {
		return nil, errors.New("invalid node_pair payload")
	}
	if !IsSafeIdentifier(req.ReqID) {
		return nil, errors.New("invalid reqId")
	}
	proofRaw, err := relay.DecodeB64U(req.PairProof)
	if err != nil || len(proofRaw) == 0 {
		return nil, errors.New("missing pairing proof")
	}
	transcript := relay.BuildNodePairTranscript(id.DeviceID(), opened.FromDeviceID, req.ReqID)

	var pairedClient *relay.PairedClient
	if strings.TrimSpace(req.ClientID) != "" && strings.TrimSpace(req.ClientSignPub) != "" {
		pairedClient = &relay.PairedClient{
			ClientID:   strings.TrimSpace(req.ClientID),
			SignPub:    strings.TrimSpace(req.ClientSignPub),
			Name:       sanitizeDisplayLabel(req.ClientName, 64),
			ClientKind: "desktop",
		}
	}
	nodeName := sanitizeDisplayLabel(req.DeviceName, 64)
	if nodeName == "" {
		nodeName = opened.FromDeviceID
	}
	lanAddrs := filterLANAddrsExcluding(cleanAddrList(req.LANAddrs), m.localLANAddrs())
	saved, clientPaired, err := m.relayMgr.AuthenticateNodePair(relay.OwnedNode{
		DeviceID:   opened.FromDeviceID,
		SignPub:    relay.B64U(opened.FromSignPub),
		Name:       nodeName,
		RelayURL:   relay.NormalizeRelayHTTPBase(req.RelayURL),
		LANAddrs:   lanAddrs,
		LastSeenAt: time.Now().UTC().Format(time.RFC3339),
	}, pairedClient, transcript, proofRaw)
	if err != nil {
		return nil, err
	}

	m.setDeviceCats(saved.DeviceID, sanitizeFriendCats(req.Cats))
	m.recordLiveState(saved.DeviceID, via, 0, "", via == ViaRelay)
	m.notifyDevicesUpdated()

	rv := m.relayMgr.Status()
	myCats, _ := m.LocalAllCats(ctx)
	ackBytes, err := json.Marshal(nodePairAckPayload{
		ReqID:        req.ReqID,
		Accepted:     true,
		DeviceName:   rv.DeviceName,
		RelayURL:     rv.RelayURL,
		LANAddrs:     m.localLANAddrs(),
		Cats:         myCats,
		ClientPaired: clientPaired,
	})
	if err != nil {
		return nil, err
	}
	return SealPacket(id, saved.DeviceID, opened.FromSignPub, KindReply, ackBytes)
}

func (m *Manager) deviceCatsFor(deviceID string) []FriendCat {
	m.devicesMu.RLock()
	cats := append([]FriendCat(nil), m.deviceCats[deviceID]...)
	m.devicesMu.RUnlock()
	return cats
}

func (m *Manager) deviceCatsSnapshot() map[string][]FriendCat {
	m.devicesMu.RLock()
	cp := make(map[string][]FriendCat, len(m.deviceCats))
	for k, v := range m.deviceCats {
		cp[k] = append([]FriendCat(nil), v...)
	}
	m.devicesMu.RUnlock()
	return cp
}

func (m *Manager) setDeviceCats(deviceID string, cats []FriendCat) {
	if deviceID == "" {
		return
	}
	m.devicesMu.Lock()
	m.deviceCats[deviceID] = append([]FriendCat(nil), cats...)
	m.devicesMu.Unlock()
}

func (m *Manager) syncOwnedNodeMetadata(node relay.OwnedNode, remoteDeviceName string, remoteLANAddrs []string, remoteCats []FriendCat) {
	if len(remoteCats) > 0 {
		m.setDeviceCats(node.DeviceID, sanitizeFriendCats(remoteCats))
	}
	filteredLAN := filterLANAddrsExcluding(cleanAddrList(remoteLANAddrs), m.localLANAddrs())
	nameChanged := remoteDeviceName != "" && node.Name == node.DeviceID
	lanChanged := len(filteredLAN) > 0 && strings.Join(filteredLAN, ",") != strings.Join(node.LANAddrs, ",")
	if !nameChanged && !lanChanged {
		return
	}
	upd := relay.OwnedNode{DeviceID: node.DeviceID, SignPub: node.SignPub}
	if nameChanged {
		upd.Name = remoteDeviceName
	}
	if lanChanged {
		upd.LANAddrs = filteredLAN
	}
	m.relayMgr.RefreshNode(upd)
}
