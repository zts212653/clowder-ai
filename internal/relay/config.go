package relay

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

var (
	ErrInvalidRelayURL       = errors.New("invalid relayUrl: must be a valid http(s):// or ws(s):// URL")
	ErrClientNotFound        = errors.New("paired client not found")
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
	ClientID   string `json:"clientId"`
	Name       string `json:"name"`
	ClientKind string `json:"clientKind,omitempty"` // "" | "mobile" | "desktop"
	SignPub    string `json:"signPub"`
	PairedAt   string `json:"pairedAt"`
	LastSeenAt string `json:"lastSeenAt,omitempty"`
}

func normalizeClientKind(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "desktop":
		return "desktop"
	case "mobile":
		return "mobile"
	default:
		return ""
	}
}

// Config is persisted at <dataDir>/relay.json (0600) — zero SQLite schema changes.
type Config struct {
	Enabled    bool           `json:"enabled"`
	RelayURL   string         `json:"relayUrl"`
	Token      string         `json:"token,omitempty"`
	DeviceName string         `json:"deviceName"`
	IdentityD  string         `json:"identityD"` // b64u 32-byte ECDSA P-256 private scalar
	Clients    []PairedClient `json:"clients,omitempty"`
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
	mu       sync.RWMutex
	path     string
	cfg      Config
	identity *IdentityKey
	ticket   *pairingTicket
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
	return cp
}

// commitLocked persists next to disk (when a path is configured) and only updates
// in-memory cs.cfg after persistence succeeds so failed writes never pollute memory.
func (cs *configStore) commitLocked(next Config) error {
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
	cs.mu.Lock()
	defer cs.mu.Unlock()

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
	cs.ticket = &pairingTicket{
		secret:    secret,
		expiresAt: exp,
	}
	devID := cs.identity.DeviceID()
	pairToken := ""
	if isCustomRelayURLWithPolicy(cs.cfg.RelayURL, p) {
		pairToken = cs.cfg.Token
	}
	payload := PairingPayload{
		Version:    1,
		Relay:      effURL,
		Token:      pairToken,
		DeviceID:   devID,
		DeviceName: cs.cfg.DeviceName,
		SignPub:    B64U(cs.identity.PublicBytes()),
		PairSecret: B64U(secret),
	}
	pairURL, err := BuildPairingURL(payload)
	if err != nil {
		return ActivePairing{}, err
	}
	svg, err := RenderQRSVG(pairURL)
	if err != nil {
		return ActivePairing{}, fmt.Errorf("render pairing qr: %w", err)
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

// AuthenticateClient checks whether a client is already paired or holds a valid one-time pairProof.
// Returns (newlyPaired, error).
func (cs *configStore) AuthenticateClient(clientID, signPubB64, clientName, clientKind string, transcript, pairProof []byte) (bool, error) {
	cs.mu.Lock()
	defer cs.mu.Unlock()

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

	// Not paired yet — require active pairing ticket and valid HMAC proof.
	if cs.ticket == nil {
		return false, errors.New("client not paired")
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
	if err := cs.commitLocked(next); err != nil {
		return false, err
	}
	cs.ticket = nil
	return true, nil
}

// RevokeClient removes a paired client by ID.
func (cs *configStore) RevokeClient(clientID string) error {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	idx := -1
	for i, c := range cs.cfg.Clients {
		if c.ClientID == clientID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return ErrClientNotFound
	}
	next := cloneConfig(cs.cfg)
	next.Clients = append(next.Clients[:idx], next.Clients[idx+1:]...)
	return cs.commitLocked(next)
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
