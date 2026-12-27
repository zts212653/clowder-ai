package relay

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

var (
	ErrInvalidRelayURL       = errors.New("invalid relayUrl: must be a valid http(s):// or ws(s):// URL")
	ErrClientNotFound        = errors.New("paired client not found")
	ErrNodeNotFound          = errors.New("owned device node not found")
	ErrRemoteAccessOff       = errors.New("请先启用本机远程互联")
	ErrRemoteDevicesDisabled = errors.New("远程设备功能已被当前宿主插件策略禁用")
	ErrPublicRelayDisabled   = errors.New("公网中继已被当前宿主插件策略禁用")
)

// Policy enforces host-level restrictions on remote device access, built-in public relay usage,
// and an optional plugin-provided default relay URL.
type Policy struct {
	DisableRemoteDevices bool   `json:"disableRemoteDevices"`
	DisablePublicRelay   bool   `json:"disablePublicRelay"`
	DefaultRelayURL      string `json:"defaultRelayUrl,omitempty"`
}

// DefaultOfficialRelayURL is the built-in official Clowder E2EE blind relay.
// Users connect here with zero configuration unless they specify a custom relayUrl.
// May be overridden at build time via -ldflags "-X github.com/meow-club/clowder-ai-air/internal/relay.DefaultOfficialRelayURL=...".
var DefaultOfficialRelayURL = "https://clowder.shrc.babelgo.cn"

const (
	pairingTTL         = 5 * time.Minute
	pairingMaxFailures = 5
)

// DefaultRelayHTTPBase returns the normalized built-in official relay base URL.
func DefaultRelayHTTPBase() string {
	return NormalizeRelayHTTPBase(DefaultOfficialRelayURL)
}

// EffectiveRelayURL resolves the active relay HTTP base URL: customURL when set,
// otherwise the built-in official relay URL.
func EffectiveRelayURL(customURL string) string {
	return effectiveRelayURLWithPolicy(customURL, Policy{})
}

// EffectiveDefaultRelayURL returns the normalized default relay HTTP base URL under policy:
// plugin-provided DefaultRelayURL takes precedence (unless blocked by DisablePublicRelay),
// falling back to the built-in official relay when public relay is allowed.
func EffectiveDefaultRelayURL(p Policy) string {
	official := DefaultRelayHTTPBase()
	if norm := NormalizeRelayHTTPBase(p.DefaultRelayURL); norm != "" {
		if p.DisablePublicRelay && official != "" && norm == official {
			return ""
		}
		return norm
	}
	if p.DisablePublicRelay {
		return ""
	}
	return official
}

func effectiveRelayURLWithPolicy(customURL string, p Policy) string {
	norm := NormalizeRelayHTTPBase(customURL)
	if norm != "" {
		official := DefaultRelayHTTPBase()
		if p.DisablePublicRelay && official != "" && norm == official {
			return EffectiveDefaultRelayURL(p)
		}
		return norm
	}
	return EffectiveDefaultRelayURL(p)
}

func isCustomRelayURLWithPolicy(customURL string, p Policy) bool {
	norm := NormalizeRelayHTTPBase(customURL)
	if norm == "" {
		return false
	}
	official := DefaultRelayHTTPBase()
	if p.DisablePublicRelay && official != "" && norm == official {
		return false
	}
	def := EffectiveDefaultRelayURL(p)
	return def == "" || norm != def
}

// IsCustomRelayURL reports whether customURL points to a non-default user-configured relay.
func IsCustomRelayURL(customURL string) bool {
	return isCustomRelayURLWithPolicy(customURL, Policy{})
}

// PairedClient represents an authorized remote browser/phone or peer desktop identity.
type PairedClient struct {
	NodeID     string `json:"nodeId,omitempty"` // Set only by authenticated node pairing.
	ClientID   string `json:"clientId"`
	Name       string `json:"name"`
	ClientKind string `json:"clientKind,omitempty"` // "" | "mobile" | "desktop"
	SignPub    string `json:"signPub"`
	PairedAt   string `json:"pairedAt"`
	LastSeenAt string `json:"lastSeenAt,omitempty"`
}

func (cs *configStore) isOwnedNodeClientLocked(clientID string) bool {
	return slices.ContainsFunc(cs.cfg.Nodes, func(n OwnedNode) bool { return n.DeviceID == clientID })
}

// OwnedNode represents another computer belonging to the same user (same-sovereignty host).
// Stored in relay.json alongside paired clients — physically isolated from external friends.json.
type OwnedNode struct {
	DeviceID       string   `json:"deviceId"`
	SignPub        string   `json:"signPub"`
	Name           string   `json:"name"`
	RelayURL       string   `json:"relayUrl,omitempty"`
	LANAddrs       []string `json:"lanAddrs,omitempty"`
	ManualLANAddrs []string `json:"manualLanAddrs,omitempty"`
	AddedAt        string   `json:"addedAt"`
	LastSeenAt     string   `json:"lastSeenAt,omitempty"`
}

// Config is persisted at <dataDir>/relay.json (0600) — zero SQLite schema changes.
type Config struct {
	Enabled        bool             `json:"enabled"`
	RelayURL       string           `json:"relayUrl"`
	Token          string           `json:"token,omitempty"`
	DeviceName     string           `json:"deviceName"`
	IdentityD      string           `json:"identityD"` // b64u 32-byte ECDSA P-256 private scalar
	Clients        []PairedClient   `json:"clients,omitempty"`
	Nodes          []OwnedNode      `json:"nodes,omitempty"`
	RevokedClients map[string]int64 `json:"revokedClients,omitempty"`
}

// ActivePairing describes an ephemeral one-time QR pairing session.
type ActivePairing struct {
	URL         string `json:"url"`
	QRSVG       string `json:"qrSvg"`
	ExpiresAt   string `json:"expiresAt"`
	DeviceID    string `json:"deviceId"`
	DeviceName  string `json:"deviceName"`
	Fingerprint string `json:"fingerprint"`
}

// StatusView is the safe public snapshot returned to the UI and CLI (never leaks private scalar or raw token).
type StatusView struct {
	Enabled             bool           `json:"enabled"`
	RemoteDisabled      bool           `json:"remoteDisabled,omitempty"`
	PublicRelayDisabled bool           `json:"publicRelayDisabled,omitempty"`
	Connected           bool           `json:"connected"`
	LastError           string         `json:"lastError,omitempty"`
	RelayURL            string         `json:"relayUrl"`
	DefaultRelayURL     string         `json:"defaultRelayUrl"`
	CustomRelayURL      string         `json:"customRelayUrl"`
	UsingCustom         bool           `json:"usingCustom"`
	HasToken            bool           `json:"hasToken"`
	DeviceID            string         `json:"deviceId"`
	Fingerprint         string         `json:"fingerprint"`
	DeviceName          string         `json:"deviceName"`
	ActiveSessions      int            `json:"activeSessions"`
	Clients             []PairedClient `json:"clients"`
	Nodes               []OwnedNode    `json:"nodes,omitempty"`
}

// DefaultConfigPathForDB returns <dbDir>/relay.json alongside clowder.db.
func DefaultConfigPathForDB(dbPath string) string {
	abs, err := filepath.Abs(dbPath)
	if err != nil {
		abs = dbPath
	}
	return filepath.Join(filepath.Dir(abs), "relay.json")
}

type pairingTicket struct {
	secret    []byte
	expiresAt time.Time
	failures  int
}

type configStore struct {
	mu           sync.RWMutex
	path         string
	cfg          Config
	identity     *IdentityKey
	ticket       *pairingTicket
	usedVouchers map[string]int64
	closed       bool
}

func newConfigStore(path string) (*configStore, error) {
	cs := &configStore{path: path}
	if err := cs.loadOrInit(); err != nil {
		return nil, err
	}
	return cs, nil
}

func defaultDeviceName() string {
	host, err := os.Hostname()
	if err != nil || strings.TrimSpace(host) == "" {
		return "我的电脑"
	}
	host = strings.TrimSuffix(host, ".local")
	return strings.TrimSpace(host)
}

func (cs *configStore) loadOrInit() error {
	cs.mu.Lock()
	defer cs.mu.Unlock()

	data, err := os.ReadFile(cs.path)
	if err == nil && len(data) > 0 {
		var cfg Config
		if err := json.Unmarshal(data, &cfg); err == nil && strings.TrimSpace(cfg.IdentityD) != "" {
			rawD, decErr := DecodeB64U(cfg.IdentityD)
			if decErr == nil {
				id, keyErr := ParseIdentityPrivateKey(rawD)
				if keyErr == nil {
					if strings.TrimSpace(cfg.DeviceName) == "" {
						cfg.DeviceName = defaultDeviceName()
					}
					cs.cfg = cfg
					cs.identity = id
					return nil
				}
			}
		}
	}

	id, err := GenerateIdentityKey()
	if err != nil {
		return err
	}
	next := Config{
		Enabled:    false,
		DeviceName: defaultDeviceName(),
		IdentityD:  B64U(id.PrivateBytes()),
		Clients:    []PairedClient{},
	}
	if err := cs.commitLocked(next); err != nil {
		return err
	}
	cs.identity = id
	return nil
}

func cloneConfig(cfg Config) Config {
	cp := cfg
	if cfg.Clients != nil {
		cp.Clients = make([]PairedClient, len(cfg.Clients))
		copy(cp.Clients, cfg.Clients)
	}
	if cfg.Nodes != nil {
		cp.Nodes = make([]OwnedNode, len(cfg.Nodes))
		for i, n := range cfg.Nodes {
			nc := n
			if n.LANAddrs != nil {
				nc.LANAddrs = append([]string(nil), n.LANAddrs...)
			}
			if n.ManualLANAddrs != nil {
				nc.ManualLANAddrs = append([]string(nil), n.ManualLANAddrs...)
			}
			cp.Nodes[i] = nc
		}
	}
	cp.RevokedClients = cloneInt64Map(cfg.RevokedClients)
	return cp
}

// commitLocked persists next to disk (when a path is configured) and only updates
// in-memory cs.cfg after persistence succeeds so failed writes never pollute memory.
func (cs *configStore) commitLocked(next Config) error {
	if cs.closed {
		return os.ErrClosed
	}
	if cs.path != "" {
		raw, err := json.MarshalIndent(next, "", "  ")
		if err != nil {
			return err
		}
		if err := procutil.WriteFileAtomic(cs.path, raw, 0o600); err != nil {
			return err
		}
	}
	cs.cfg = next
	return nil
}

func (cs *configStore) snapshot() (Config, *IdentityKey) {
	cs.mu.RLock()
	defer cs.mu.RUnlock()
	return cloneConfig(cs.cfg), cs.identity
}

// UpdateConfig updates enabled/relayUrl/token/deviceName. Passing token=nil preserves the existing token.
func (cs *configStore) UpdateConfig(enabled *bool, relayURL *string, token *string, deviceName *string) (Config, error) {
	return cs.UpdateConfigWithPolicy(Policy{}, enabled, relayURL, token, deviceName)
}

// UpdateConfigWithPolicy updates relay config respecting the active host policy default relay URL.
func (cs *configStore) UpdateConfigWithPolicy(p Policy, enabled *bool, relayURL *string, token *string, deviceName *string) (Config, error) {
	cs.mu.Lock()
	defer cs.mu.Unlock()

	next := cloneConfig(cs.cfg)
	if relayURL != nil {
		trimmed := strings.TrimSpace(*relayURL)
		if trimmed == "" {
			next.RelayURL = ""
			if token == nil {
				next.Token = ""
			}
		} else {
			norm := NormalizeRelayHTTPBase(trimmed)
			if norm == "" {
				return Config{}, ErrInvalidRelayURL
			}
			if def := EffectiveDefaultRelayURL(p); def != "" && norm == def {
				next.RelayURL = ""
				if token == nil {
					next.Token = ""
				}
			} else {
				next.RelayURL = norm
			}
		}
	}
	if token != nil {
		next.Token = strings.TrimSpace(*token)
	}
	if deviceName != nil {
		name := strings.TrimSpace(*deviceName)
		if err := store.CheckMaxRunes("deviceName", name, store.MaxTitleRunes); err != nil {
			return Config{}, err
		}
		if name == "" {
			name = defaultDeviceName()
		}
		next.DeviceName = name
	}
	if enabled != nil {
		if *enabled && effectiveRelayURLWithPolicy(next.RelayURL, p) == "" {
			return Config{}, fmt.Errorf("请先填写中继服务器地址")
		}
		next.Enabled = *enabled
	}
	if err := cs.commitLocked(next); err != nil {
		return Config{}, err
	}
	return cloneConfig(cs.cfg), nil
}

// CreatePairing generates a single-use 5-minute pairing ticket + QR SVG.
func (cs *configStore) CreatePairing() (ActivePairing, error) {
	return cs.CreatePairingWithPolicy(Policy{})
}

// CreatePairingWithPolicy generates a pairing ticket respecting host-enforced relay policy.
func (cs *configStore) CreatePairingWithPolicy(p Policy) (ActivePairing, error) {
	return cs.CreatePairingWithPolicyAndLAN(p, nil)
}

// CreatePairingWithPolicyAndLAN generates a pairing ticket embedding optional local LAN addresses
// for instant 1ms same-network pairing and direct E2EE tunneling.
func (cs *configStore) CreatePairingWithPolicyAndLAN(p Policy, lanAddrs []string) (ActivePairing, error) {
	cs.mu.Lock()
	defer cs.mu.Unlock()

	if cs.closed {
		return ActivePairing{}, os.ErrClosed
	}
	if p.DisableRemoteDevices {
		return ActivePairing{}, ErrRemoteDevicesDisabled
	}
	effURL := effectiveRelayURLWithPolicy(cs.cfg.RelayURL, p)
	if effURL == "" {
		if p.DisablePublicRelay {
			return ActivePairing{}, ErrPublicRelayDisabled
		}
		return ActivePairing{}, fmt.Errorf("请先配置中继服务器地址")
	}
	secret, err := RandomBytes(32)
	if err != nil {
		return ActivePairing{}, err
	}
	exp := time.Now().Add(pairingTTL)
	devID := cs.identity.DeviceID()
	pairToken := ""
	if isCustomRelayURLWithPolicy(cs.cfg.RelayURL, p) {
		pairToken = cs.cfg.Token
	}
	var cleanLAN []string
	if len(lanAddrs) > 0 {
		cleanLAN = append([]string(nil), lanAddrs...)
	}
	payload := PairingPayload{
		Version:    1,
		Relay:      effURL,
		Token:      pairToken,
		DeviceID:   devID,
		DeviceName: cs.cfg.DeviceName,
		SignPub:    B64U(cs.identity.PublicBytes()),
		PairSecret: B64U(secret),
		LANAddrs:   cleanLAN,
	}
	pairURL, err := BuildPairingURL(payload)
	if err != nil {
		return ActivePairing{}, err
	}
	svg, err := RenderQRSVG(pairURL)
	if err != nil {
		return ActivePairing{}, fmt.Errorf("render pairing qr: %w", err)
	}
	cs.ticket = &pairingTicket{
		secret:    secret,
		expiresAt: exp,
	}
	return ActivePairing{
		URL:         pairURL,
		QRSVG:       svg,
		ExpiresAt:   exp.UTC().Format(time.RFC3339),
		DeviceID:    devID,
		DeviceName:  cs.cfg.DeviceName,
		Fingerprint: FormatFingerprint(devID),
	}, nil
}

// HasActivePairing reports whether an unexpired one-time pairing ticket is currently active.
func (cs *configStore) HasActivePairing() bool {
	cs.mu.RLock()
	defer cs.mu.RUnlock()
	return cs.ticket != nil && time.Now().Before(cs.ticket.expiresAt)
}

// isAuthorizedClient reports whether (clientID, signPub) matches a paired browser/phone client
// or a paired same-sovereignty OwnedNode (used by peer desktop UIs without browser-side key storage).
func (cfg Config) isAuthorizedClient(clientID, signPub string) bool {
	return slices.ContainsFunc(cfg.Clients, func(c PairedClient) bool {
		return c.ClientID == clientID && c.SignPub == signPub
	}) || slices.ContainsFunc(cfg.Nodes, func(n OwnedNode) bool {
		return n.DeviceID == clientID && n.SignPub == signPub
	})
}

// AuthenticateClient checks whether a client is already paired or holds a valid one-time pairProof.
// Returns (newlyPaired, error).
func (cs *configStore) AuthenticateClient(clientID, signPubB64, clientName, clientKind string, transcript, pairProof []byte) (bool, error) {
	cs.mu.Lock()
	defer cs.mu.Unlock()

	if cs.closed {
		return false, os.ErrClosed
	}
	kind := normalizeClientKind(clientKind)
	now := time.Now().UTC().Format(time.RFC3339)
	for i := range cs.cfg.Clients {
		if cs.cfg.Clients[i].ClientID == clientID {
			if cs.cfg.Clients[i].SignPub != signPubB64 {
				return false, errors.New("client public key mismatch")
			}
			next := cloneConfig(cs.cfg)
			next.Clients[i].LastSeenAt = now
			if strings.TrimSpace(clientName) != "" && next.Clients[i].Name == "" {
				next.Clients[i].Name = strings.TrimSpace(clientName)
			}
			if kind != "" && next.Clients[i].ClientKind == "" {
				next.Clients[i].ClientKind = kind
			}
			_ = cs.commitLocked(next)
			return false, nil
		}
	}
	for i := range cs.cfg.Nodes {
		if cs.cfg.Nodes[i].DeviceID == clientID {
			if cs.cfg.Nodes[i].SignPub != signPubB64 {
				return false, errors.New("client public key mismatch")
			}
			next := cloneConfig(cs.cfg)
			next.Nodes[i].LastSeenAt = now
			_ = cs.commitLocked(next)
			return false, nil
		}
	}

	// Not paired yet — require active pairing ticket and valid HMAC proof.
	if cs.ticket == nil {
		return false, cs.unpairedAuthErrorLocked(clientID)
	}
	if time.Now().After(cs.ticket.expiresAt) {
		cs.ticket = nil
		return false, errors.New("pairing code expired")
	}
	if !VerifyPairProof(cs.ticket.secret, transcript, pairProof) {
		cs.ticket.failures++
		if cs.ticket.failures >= pairingMaxFailures {
			cs.ticket = nil
		}
		return false, errors.New("invalid pairing proof")
	}

	// Persist newly paired client before mutating in-memory state or consuming the one-time ticket.
	name := strings.TrimSpace(clientName)
	if name == "" {
		if kind == "desktop" {
			name = "桌面端"
		} else {
			name = "手机浏览器"
		}
	}
	next := cloneConfig(cs.cfg)
	next.Clients = append(next.Clients, PairedClient{
		ClientID:   clientID,
		Name:       name,
		ClientKind: kind,
		SignPub:    signPubB64,
		PairedAt:   now,
		LastSeenAt: now,
	})
	clearRevokedClients(&next, clientID)
	if err := cs.commitLocked(next); err != nil {
		return false, err
	}
	cs.ticket = nil
	return true, nil
}

// Revoke a computer and every browser paired through it in one disk write.
// Standalone browser pairings have no node ID and remain independent.
func (cs *configStore) revoke(nodeID, clientID string) (map[string]bool, error) {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	next := cloneConfig(cs.cfg)
	if clientID != "" {
		i := slices.IndexFunc(next.Clients, func(c PairedClient) bool { return c.ClientID == clientID })
		if i < 0 {
			return nil, ErrClientNotFound
		}
		nodeID = next.Clients[i].NodeID
	}
	if nodeID != "" {
		next.Nodes = slices.DeleteFunc(next.Nodes, func(n OwnedNode) bool { return n.DeviceID == nodeID })
	}
	if clientID == "" && len(next.Nodes) == len(cs.cfg.Nodes) {
		return nil, ErrNodeNotFound
	}
	removed := map[string]bool{}
	if nodeID != "" {
		removed[nodeID] = true
	}
	next.Clients = slices.DeleteFunc(next.Clients, func(c PairedClient) bool {
		if (clientID != "" && c.ClientID == clientID) || (nodeID != "" && (c.NodeID == nodeID || c.ClientID == nodeID)) {
			removed[c.ClientID] = true
			return true
		}
		return false
	})
	recordRevokedClients(&next, removed, time.Now().UTC().Unix())
	return removed, cs.commitLocked(next)
}

// RenameClient updates a paired client's display name.
func (cs *configStore) RenameClient(clientID, name string) error {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return errors.New("设备名称不能为空")
	}
	if err := store.CheckMaxRunes("name", trimmed, store.MaxTitleRunes); err != nil {
		return err
	}
	cs.mu.Lock()
	defer cs.mu.Unlock()
	for i := range cs.cfg.Clients {
		if cs.cfg.Clients[i].ClientID == clientID {
			next := cloneConfig(cs.cfg)
			next.Clients[i].Name = trimmed
			return cs.commitLocked(next)
		}
	}
	return ErrClientNotFound
}

// ListNodes returns a defensive copy of all same-sovereignty owned host nodes.
func (cs *configStore) ListNodes() []OwnedNode {
	cfg, _ := cs.snapshot()
	if cfg.Nodes == nil {
		return []OwnedNode{}
	}
	return cfg.Nodes
}

// GetNode returns an owned node by exact deviceId.
func (cs *configStore) GetNode(deviceID string) (OwnedNode, bool) {
	id := strings.TrimSpace(deviceID)
	if id == "" {
		return OwnedNode{}, false
	}
	cfg, _ := cs.snapshot()
	for _, n := range cfg.Nodes {
		if n.DeviceID == id {
			return n, true
		}
	}
	return OwnedNode{}, false
}

func mergeOwnedNode(existing *OwnedNode, incoming OwnedNode, now string) OwnedNode {
	out := incoming
	out.DeviceID = strings.TrimSpace(incoming.DeviceID)
	out.SignPub = strings.TrimSpace(incoming.SignPub)
	out.Name = strings.TrimSpace(incoming.Name)
	out.RelayURL = NormalizeRelayHTTPBase(incoming.RelayURL)
	if out.LastSeenAt == "" {
		out.LastSeenAt = now
	}
	if existing != nil {
		if out.Name == "" {
			out.Name = existing.Name
		}
		if out.SignPub == "" {
			out.SignPub = existing.SignPub
		}
		if out.RelayURL == "" {
			out.RelayURL = existing.RelayURL
		}
		if len(out.LANAddrs) == 0 && len(existing.LANAddrs) > 0 {
			out.LANAddrs = append([]string(nil), existing.LANAddrs...)
		}
		if len(out.ManualLANAddrs) == 0 && len(existing.ManualLANAddrs) > 0 {
			out.ManualLANAddrs = append([]string(nil), existing.ManualLANAddrs...)
		}
		if existing.AddedAt != "" {
			out.AddedAt = existing.AddedAt
		}
	}
	if out.Name == "" {
		out.Name = out.DeviceID
	}
	if out.AddedAt == "" {
		out.AddedAt = now
	}
	return out
}

func (cfg *Config) upsertNode(node OwnedNode, now string) OwnedNode {
	for i, n := range cfg.Nodes {
		if n.DeviceID == strings.TrimSpace(node.DeviceID) {
			cfg.Nodes[i] = mergeOwnedNode(&n, node, now)
			return cfg.Nodes[i]
		}
	}
	saved := mergeOwnedNode(nil, node, now)
	cfg.Nodes = append(cfg.Nodes, saved)
	return saved
}

// UpsertNode persists a same-sovereignty owned host node in relay.json.
func (cs *configStore) UpsertNode(node OwnedNode) (OwnedNode, error) {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	id := strings.TrimSpace(node.DeviceID)
	if id == "" || strings.TrimSpace(node.SignPub) == "" {
		return OwnedNode{}, errors.New("invalid owned node identity")
	}
	if cs.identity != nil && id == cs.identity.DeviceID() {
		return OwnedNode{}, errors.New("cannot add local host as owned node")
	}
	now := time.Now().UTC().Format(time.RFC3339)
	next := cloneConfig(cs.cfg)
	saved := next.upsertNode(node, now)
	if err := cs.commitLocked(next); err != nil {
		return OwnedNode{}, err
	}
	return saved, nil
}

// UpdateNode renames an owned node and/or updates its user-configured manual LAN addresses.
func (cs *configStore) UpdateNode(deviceID string, name *string, manualLANAddrs *[]string, metadata *OwnedNode) (OwnedNode, error) {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	id := strings.TrimSpace(deviceID)
	idx := -1
	for i := range cs.cfg.Nodes {
		if cs.cfg.Nodes[i].DeviceID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		return OwnedNode{}, ErrNodeNotFound
	}
	next := cloneConfig(cs.cfg)
	if name != nil {
		trimmed := strings.TrimSpace(*name)
		if trimmed == "" {
			return OwnedNode{}, errors.New("设备名称不能为空")
		}
		if err := store.CheckMaxRunes("name", trimmed, store.MaxTitleRunes); err != nil {
			return OwnedNode{}, err
		}
		next.Nodes[idx].Name = trimmed
	}
	if manualLANAddrs != nil {
		next.Nodes[idx].ManualLANAddrs = append([]string(nil), (*manualLANAddrs)...)
	}
	if metadata != nil {
		n := &next.Nodes[idx]
		if n.SignPub != metadata.SignPub {
			return OwnedNode{}, ErrNodeNotFound
		}
		if n.Name == id && metadata.Name != "" {
			n.Name = metadata.Name
		}
		if len(metadata.LANAddrs) > 0 {
			n.LANAddrs = metadata.LANAddrs
		}
		n.LastSeenAt = time.Now().UTC().Format(time.RFC3339)
	}
	if err := cs.commitLocked(next); err != nil {
		return OwnedNode{}, err
	}
	return next.Nodes[idx], nil
}

// AuthenticateNodePair verifies the one-time 5-minute pairing ticket against transcript/pairProof,
// atomically records the initiator as a same-sovereignty OwnedNode AND (when supplied) authorizes
// the initiator's desktop browser client for instant remote screen switching, and consumes the ticket.
func (cs *configStore) AuthenticateNodePair(node OwnedNode, client *PairedClient, transcript, pairProof []byte) (OwnedNode, bool, error) {
	cs.mu.Lock()
	defer cs.mu.Unlock()

	if cs.ticket == nil {
		return OwnedNode{}, false, errors.New("pairing code not active")
	}
	if time.Now().After(cs.ticket.expiresAt) {
		cs.ticket = nil
		return OwnedNode{}, false, errors.New("pairing code expired")
	}
	if !VerifyPairProof(cs.ticket.secret, transcript, pairProof) {
		cs.ticket.failures++
		if cs.ticket.failures >= pairingMaxFailures {
			cs.ticket = nil
		}
		return OwnedNode{}, false, errors.New("invalid pairing proof")
	}

	id := strings.TrimSpace(node.DeviceID)
	if id == "" || strings.TrimSpace(node.SignPub) == "" {
		return OwnedNode{}, false, errors.New("invalid owned node identity")
	}
	if cs.identity != nil && id == cs.identity.DeviceID() {
		return OwnedNode{}, false, errors.New("cannot pair host with itself")
	}

	now := time.Now().UTC().Format(time.RFC3339)
	next := cloneConfig(cs.cfg)
	saved := next.upsertNode(node, now)
	clientPaired := false
	if client != nil {
		pub, err := DecodeB64U(client.SignPub)
		if err != nil || len(pub) != 65 || KeyIDFromPublicBytes(pub) != client.ClientID {
			return OwnedNode{}, false, errors.New("invalid desktop identity")
		}
		i := slices.IndexFunc(next.Clients, func(c PairedClient) bool { return c.ClientID == client.ClientID })
		if i < 0 {
			i = len(next.Clients)
			next.Clients = append(next.Clients, PairedClient{ClientID: client.ClientID, SignPub: client.SignPub, PairedAt: now})
			clientPaired = true
		}
		c := &next.Clients[i]
		if c.SignPub != client.SignPub || c.NodeID != "" && c.NodeID != id {
			return OwnedNode{}, false, errors.New("desktop identity already bound")
		}
		c.NodeID, c.ClientKind, c.LastSeenAt = id, "desktop", now
		c.Name = strings.TrimSpace(client.Name)
		if c.Name == "" {
			c.Name = saved.Name
		}
		clearRevokedClients(&next, client.ClientID)
	}
	clearRevokedClients(&next, id)

	if err := cs.commitLocked(next); err != nil {
		return OwnedNode{}, false, err
	}
	cs.ticket = nil
	return saved, clientPaired, nil
}
