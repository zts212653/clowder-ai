package relay

import (
	"errors"
	"slices"
	"strings"
	"time"
)

const (
	clientVoucherTTL           = 60 * time.Second
	clientVoucherMaxLifetime   = 5 * time.Minute
	clientVoucherClockSkew     = 30 * time.Second
	maxPersistedRevokedClients = 256
)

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

func cloneInt64Map(src map[string]int64) map[string]int64 {
	if len(src) == 0 {
		return nil
	}
	dst := make(map[string]int64, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}

func recordRevokedClients(cfg *Config, ids map[string]bool, nowUnix int64) {
	if len(ids) == 0 {
		return
	}
	if cfg.RevokedClients == nil {
		cfg.RevokedClients = make(map[string]int64, len(ids))
	}
	for id := range ids {
		if id = strings.TrimSpace(id); id != "" {
			cfg.RevokedClients[id] = nowUnix
		}
	}
	for len(cfg.RevokedClients) > maxPersistedRevokedClients {
		var oldestKey string
		var oldestTS int64
		for k, ts := range cfg.RevokedClients {
			if oldestKey == "" || ts < oldestTS || (ts == oldestTS && k < oldestKey) {
				oldestKey, oldestTS = k, ts
			}
		}
		delete(cfg.RevokedClients, oldestKey)
	}
}

func clearRevokedClients(cfg *Config, ids ...string) {
	if len(cfg.RevokedClients) == 0 {
		return
	}
	for _, id := range ids {
		if id = strings.TrimSpace(id); id != "" {
			delete(cfg.RevokedClients, id)
		}
	}
	if len(cfg.RevokedClients) == 0 {
		cfg.RevokedClients = nil
	}
}

func (cs *configStore) unpairedAuthErrorLocked(clientID string) error {
	if cs.cfg.RevokedClients[clientID] > 0 {
		return errors.New("client_revoked")
	}
	return errors.New("client not paired")
}

func (cs *configStore) isVoucherUsedLocked(sig string, nowUnix int64) bool {
	for k, exp := range cs.usedVouchers {
		if exp < nowUnix {
			delete(cs.usedVouchers, k)
		}
	}
	_, used := cs.usedVouchers[sig]
	return used
}

func (cs *configStore) markVoucherUsedLocked(sig string, expiresAt int64) {
	if cs.usedVouchers == nil {
		cs.usedVouchers = map[string]int64{}
	}
	cs.usedVouchers[sig] = expiresAt
}

// IssueClientVoucher signs a short-lived same-sovereignty introduction allowing a
// standalone already-paired mobile client (never a peer desktop node) to pair
// seamlessly with another owned computer in this daemon's Nodes[].
func (m *Manager) IssueClientVoucher(targetDeviceID, callerClientID string) (ClientVoucher, error) {
	if err := m.CheckRemoteAccess(); err != nil {
		return ClientVoucher{}, err
	}
	id := m.Identity()
	if id == nil {
		return ClientVoucher{}, errors.New("relay identity unavailable")
	}
	targetID := strings.TrimSpace(targetDeviceID)
	callerID := strings.TrimSpace(callerClientID)
	if targetID == "" || targetID == id.DeviceID() {
		return ClientVoucher{}, ErrNodeNotFound
	}
	if callerID == "" {
		return ClientVoucher{}, ErrClientNotFound
	}

	cfg, _ := m.store.snapshot()
	if !slices.ContainsFunc(cfg.Nodes, func(n OwnedNode) bool { return n.DeviceID == targetID }) {
		return ClientVoucher{}, ErrNodeNotFound
	}
	if slices.ContainsFunc(cfg.Nodes, func(n OwnedNode) bool { return n.DeviceID == callerID }) {
		return ClientVoucher{}, ErrClientNotFound
	}
	var caller *PairedClient
	for i := range cfg.Clients {
		if cfg.Clients[i].ClientID == callerID {
			c := cfg.Clients[i]
			caller = &c
			break
		}
	}
	if caller == nil || strings.TrimSpace(caller.SignPub) == "" ||
		strings.TrimSpace(caller.NodeID) != "" || normalizeClientKind(caller.ClientKind) == "desktop" {
		return ClientVoucher{}, ErrClientNotFound
	}

	now := time.Now().UTC()
	issuedAt := now.Unix()
	expiresAt := now.Add(clientVoucherTTL).Unix()
	kind := normalizeClientKind(caller.ClientKind)
	transcript := BuildClientVoucherTranscript(
		id.DeviceID(),
		targetID,
		caller.ClientID,
		caller.SignPub,
		kind,
		issuedAt,
		expiresAt,
	)
	sig, err := id.Sign(transcript)
	if err != nil {
		return ClientVoucher{}, err
	}
	return ClientVoucher{
		IssuerDeviceID: id.DeviceID(),
		TargetDeviceID: targetID,
		ClientID:       caller.ClientID,
		ClientSignPub:  caller.SignPub,
		ClientName:     caller.Name,
		ClientKind:     kind,
		IssuedAt:       issuedAt,
		ExpiresAt:      expiresAt,
		Sig:            B64U(sig),
	}, nil
}
