package relay

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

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

const (
	pairingTTL          = 5 * time.Minute
	pairingMaxFailures  = 5
	pairingSecretBytes  = 16 // 128-bit single-use HMAC secret (5m TTL, 5-try lockout)
	maxPairingLANAddrs  = 2  // cap embedded LAN hints so multi-NIC hosts keep QR compact
	maxPairingNameBytes = 18 // UTF-8 byte cap in QR payload; full name is sent in HandshakeResp
)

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

func computeUpdatedConfig(cur Config, p Policy, enabled *bool, relayURL *string, token *string, deviceName *string) (Config, error) {
	next := cloneConfig(cur)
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
	return next, nil
}

// PreviewConfigWithPolicy validates and computes the resulting relay config without persisting it.
func (cs *configStore) PreviewConfigWithPolicy(p Policy, enabled *bool, relayURL *string, token *string, deviceName *string) (Config, error) {
	cs.mu.RLock()
	defer cs.mu.RUnlock()
	return computeUpdatedConfig(cs.cfg, p, enabled, relayURL, token, deviceName)
}

// UpdateConfigWithPolicy updates relay config respecting the active host policy default relay URL.
func (cs *configStore) UpdateConfigWithPolicy(p Policy, enabled *bool, relayURL *string, token *string, deviceName *string) (Config, error) {
	cs.mu.Lock()
	defer cs.mu.Unlock()

	next, err := computeUpdatedConfig(cs.cfg, p, enabled, relayURL, token, deviceName)
	if err != nil {
		return Config{}, err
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

func pairingLANAddrPriority(addr string) int {
	ap, err := netip.ParseAddrPort(addr)
	if err != nil || !ap.Addr().Is4() {
		return 4
	}
	b := ap.Addr().As4()
	switch {
	case b[0] == 192 && b[1] == 168:
		return 0
	case b[0] == 10:
		return 1
	case b[0] == 100 && b[1] >= 64 && b[1] <= 127:
		return 2 // Tailscale / CGNAT mesh beats Docker/WSL 172.16-31 bridges
	case b[0] == 172 && b[1] >= 16 && b[1] <= 31:
		return 3
	default:
		return 4
	}
}

// selectPairingLANAddrs deduplicates, prioritizes real LAN / Tailscale subnets over
// virtual bridges (172.16-31.*), and caps embedded hints to keep QR density low.
func selectPairingLANAddrs(raw []string, limit int) []string {
	if len(raw) == 0 || limit <= 0 {
		return nil
	}
	out := make([]string, 0, len(raw))
	for _, s := range raw {
		if a := strings.TrimSpace(s); a != "" && !slices.Contains(out, a) {
			out = append(out, a)
		}
	}
	slices.SortStableFunc(out, func(a, b string) int {
		return pairingLANAddrPriority(a) - pairingLANAddrPriority(b)
	})
	if len(out) > limit {
		out = out[:limit]
	}
	return out
}

func truncateUTF8(s string, maxBytes int) string {
	s = strings.TrimSpace(s)
	if maxBytes <= 0 || len(s) <= maxBytes {
		return s
	}
	end := 0
	for i, r := range s {
		if n := i + utf8.RuneLen(r); n <= maxBytes {
			end = n
		} else {
			break
		}
	}
	return s[:end]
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
	secret, err := RandomBytes(pairingSecretBytes)
	if err != nil {
		return ActivePairing{}, err
	}
	exp := time.Now().Add(pairingTTL)
	devID := cs.identity.DeviceID()
	pairToken := ""
	if isCustomRelayURLWithPolicy(cs.cfg.RelayURL, p) {
		pairToken = cs.cfg.Token
	}
	cleanLAN := selectPairingLANAddrs(lanAddrs, maxPairingLANAddrs)
	payload := PairingPayload{
		Version:    1,
		Relay:      effURL,
		Token:      pairToken,
		DeviceID:   devID,
		DeviceName: truncateUTF8(cs.cfg.DeviceName, maxPairingNameBytes),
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

// verifyPairingTicketLocked validates the active one-time pairing ticket, enforces TTL and
// brute-force failure limits, and leaves consumption (cs.ticket = nil) to the caller after commit.
func (cs *configStore) verifyPairingTicketLocked(transcript, pairProof []byte, missingErr error) error {
	if cs.ticket == nil {
		return missingErr
	}
	if time.Now().After(cs.ticket.expiresAt) {
		cs.ticket = nil
		return errors.New("pairing code expired")
	}
	if !VerifyPairProof(cs.ticket.secret, transcript, pairProof) {
		cs.ticket.failures++
		if cs.ticket.failures >= pairingMaxFailures {
			cs.ticket = nil
		}
		return errors.New("invalid pairing proof")
	}
	return nil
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
	if err := cs.verifyPairingTicketLocked(transcript, pairProof, cs.unpairedAuthErrorLocked(clientID)); err != nil {
		return false, err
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

func (cs *configStore) setClosed(closed bool) {
	cs.mu.Lock()
	cs.closed = closed
	cs.mu.Unlock()
}

func (cs *configStore) isEnabled() bool {
	cs.mu.RLock()
	enabled := cs.cfg.Enabled
	cs.mu.RUnlock()
	return enabled
}

func (cs *configStore) clearTicket() {
	cs.mu.Lock()
	cs.ticket = nil
	cs.mu.Unlock()
}

// ResetCustomRelay clears any persisted custom relayUrl and token back to the policy default.
// Returns changed=false with zero disk writes when already on default.
func (cs *configStore) ResetCustomRelay() (bool, error) {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	if cs.cfg.RelayURL == "" && cs.cfg.Token == "" {
		return false, nil
	}
	next := cloneConfig(cs.cfg)
	next.RelayURL = ""
	next.Token = ""
	if err := cs.commitLocked(next); err != nil {
		return false, err
	}
	return true, nil
}
