package relay

import (
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"strings"
	"time"
)

// Policy enforces host-level restrictions on remote device access, built-in public relay usage,
// and an optional plugin-provided default relay URL.
type Policy struct {
	DisableRemoteDevices    bool   `json:"disableRemoteDevices"`
	DisablePublicRelay      bool   `json:"disablePublicRelay"`
	DefaultRelayURL         string `json:"defaultRelayUrl,omitempty"`
	PreferDirectFriendTopic bool   `json:"preferDirectFriendTopic,omitempty"`
}

// DefaultOfficialRelayURL is the built-in official Clowder E2EE blind relay.
// Users connect here with zero configuration unless they specify a custom relayUrl.
// May be overridden at build time via -ldflags "-X github.com/meow-club/clowder-ai-air/internal/relay.DefaultOfficialRelayURL=...".
var DefaultOfficialRelayURL = "https://clowder.shrc.babelgo.cn"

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

func isResetCustomRelayRequest(enabled *bool, relayURL *string, token *string, deviceName *string) bool {
	return enabled == nil && deviceName == nil &&
		relayURL != nil && strings.TrimSpace(*relayURL) == "" &&
		(token == nil || strings.TrimSpace(*token) == "")
}

// Policy returns the active host-enforced relay policy.
func (m *Manager) Policy() Policy {
	m.mu.RLock()
	p := m.policy
	m.mu.RUnlock()
	return p
}

// PreviewPolicy computes the effective relay URL and auth token that would become
// active under policy p without mutating state or disk.
func (m *Manager) PreviewPolicy(p Policy) (string, string) {
	cfg, _ := m.store.snapshot()
	customURL := cfg.RelayURL
	token := cfg.Token
	if p.DisableRemoteDevices && NormalizeRelayHTTPBase(p.DefaultRelayURL) != "" && EffectiveDefaultRelayURL(p) != "" {
		customURL = ""
		token = ""
	}
	nextURL := effectiveRelayURLWithPolicy(customURL, p)
	if !isCustomRelayURLWithPolicy(customURL, p) {
		token = ""
	}
	return nextURL, strings.TrimSpace(token)
}

// SetPolicy applies host-enforced restrictions on remote device access and built-in public relay usage.
// In managed mode (remote devices disabled + plugin default relay), any stale persisted custom relayUrl/token
// is automatically cleared back to the plugin default so users are never stranded without a UI tab to edit it.
// It immediately stops or reconciles any active outbound tunnel when the effective target changes.
func (m *Manager) SetPolicy(p Policy) {
	m.mu.Lock()
	prev := m.policy
	m.policy = p
	demand := m.demandPeerRelay || m.demandWebhookRelay
	m.mu.Unlock()

	managedDefault := p.DisableRemoteDevices && NormalizeRelayHTTPBase(p.DefaultRelayURL) != "" && EffectiveDefaultRelayURL(p) != ""
	if prev == p && !managedDefault {
		return
	}

	prevCfg, _ := m.store.snapshot()
	prevURL := effectiveRelayURLWithPolicy(prevCfg.RelayURL, prev)

	migrated := false
	if managedDefault {
		var err error
		migrated, err = m.store.ResetCustomRelay()
		if err != nil {
			log.Printf("[relay] managed default migration failed: %v", err)
		}
	}
	if prev == p && !migrated {
		return
	}

	cfg, _ := m.store.snapshot()
	nextURL := effectiveRelayURLWithPolicy(cfg.RelayURL, p)
	shouldRun := ((!p.DisableRemoteDevices && cfg.Enabled) || demand) && nextURL != ""

	if !shouldRun || prevURL != nextURL || migrated || p.DisableRemoteDevices {
		if p.DisableRemoteDevices {
			m.disableRemoteAccess()
		}
		m.stopLoop()
	}
	if shouldRun {
		m.ensureLoopRunning()
	} else {
		m.mu.Lock()
		m.lastError = ""
		m.connected = false
		m.mu.Unlock()
	}
	m.notifyStatus()
	m.notifyNodesChanged()
}

// EffectiveRelayURL returns the active relay base URL respecting the current host policy.
func (m *Manager) EffectiveRelayURL() string {
	cfg, _ := m.store.snapshot()
	return effectiveRelayURLWithPolicy(cfg.RelayURL, m.Policy())
}

func (m *Manager) validateConfigUpdatePolicy(p Policy, enabled *bool, relayURL *string, token *string, deviceName *string) error {
	resetOnly := isResetCustomRelayRequest(enabled, relayURL, token, deviceName)
	if p.DisableRemoteDevices && !resetOnly {
		return ErrRemoteDevicesDisabled
	}
	if p.DisablePublicRelay {
		if relayURL != nil {
			trimmed := strings.TrimSpace(*relayURL)
			if trimmed != "" {
				norm := NormalizeRelayHTTPBase(trimmed)
				if norm != "" && DefaultRelayHTTPBase() != "" && norm == DefaultRelayHTTPBase() {
					return ErrPublicRelayDisabled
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
			return ErrPublicRelayDisabled
		}
	}
	return nil
}

// PreviewConfig validates a pending relay configuration change and returns the resulting
// effective relay base URL and auth token without persisting or altering active connections.
func (m *Manager) PreviewConfig(enabled *bool, relayURL *string, token *string, deviceName *string) (string, string, error) {
	p := m.Policy()
	if err := m.validateConfigUpdatePolicy(p, enabled, relayURL, token, deviceName); err != nil {
		return "", "", err
	}
	next, err := m.store.PreviewConfigWithPolicy(p, enabled, relayURL, token, deviceName)
	if err != nil {
		return "", "", err
	}
	effURL := effectiveRelayURLWithPolicy(next.RelayURL, p)
	authToken := ""
	if isCustomRelayURLWithPolicy(next.RelayURL, p) {
		authToken = strings.TrimSpace(next.Token)
	}
	return effURL, authToken, nil
}

// ProbeRelayHealth checks whether baseURL responds as a healthy Clowder relay hub
// on GET /relay/health (HTTP 200 JSON with status=="ok" and mode=="relay").
func ProbeRelayHealth(ctx context.Context, baseURL string, timeout time.Duration) bool {
	norm := NormalizeRelayHTTPBase(baseURL)
	if norm == "" {
		return false
	}
	if timeout <= 0 {
		timeout = 2500 * time.Millisecond
	}
	pctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(pctx, http.MethodGet, norm+"/relay/health", nil)
	if err != nil {
		return false
	}
	resp, err := NewDirectFirstHTTPClient(timeout).Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if CheckRelayInterception(http.MethodGet, "/relay/health", resp, body) != nil || resp.StatusCode != http.StatusOK {
		return false
	}
	var payload struct {
		Status string `json:"status"`
		Mode   string `json:"mode"`
	}
	return json.Unmarshal(body, &payload) == nil && payload.Status == "ok" && payload.Mode == "relay"
}
