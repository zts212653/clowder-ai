package relay

import (
	"errors"
	"os"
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

// AuthenticateClientWithVoucher verifies a short-lived single-use voucher signed by a trusted
// same-sovereignty OwnedNode and persists a never-revoked mobile client into Clients[].
func (cs *configStore) AuthenticateClientWithVoucher(
	myDeviceID, clientID, signPubB64, clientName, clientKind string,
	voucher *ClientVoucher,
) (bool, error) {
	if voucher == nil {
		return false, errors.New("client not paired")
	}
	if strings.TrimSpace(voucher.TargetDeviceID) != strings.TrimSpace(myDeviceID) ||
		strings.TrimSpace(voucher.ClientID) != strings.TrimSpace(clientID) ||
		strings.TrimSpace(voucher.ClientSignPub) != strings.TrimSpace(signPubB64) {
		return false, errors.New("invalid client voucher")
	}
	signedKind := normalizeClientKind(voucher.ClientKind)
	wireKind := normalizeClientKind(clientKind)
	if signedKind == "desktop" || wireKind == "desktop" || (signedKind != "" && wireKind != "" && wireKind != signedKind) {
		return false, errors.New("invalid client voucher")
	}
	issuerID := strings.TrimSpace(voucher.IssuerDeviceID)
	if issuerID == "" || issuerID == strings.TrimSpace(myDeviceID) {
		return false, errors.New("invalid client voucher")
	}
	nowUnix := time.Now().UTC().Unix()
	lifetime := voucher.ExpiresAt - voucher.IssuedAt
	if voucher.IssuedAt <= 0 || lifetime <= 0 || lifetime > int64(clientVoucherMaxLifetime.Seconds()) ||
		nowUnix < voucher.IssuedAt-int64(clientVoucherClockSkew.Seconds()) ||
		nowUnix > voucher.ExpiresAt {
		return false, errors.New("client voucher expired")
	}
	sigRaw, err := DecodeB64U(voucher.Sig)
	if err != nil {
		return false, errors.New("invalid client voucher")
	}

	cs.mu.Lock()
	defer cs.mu.Unlock()
	if cs.closed {
		return false, os.ErrClosed
	}
	if cs.cfg.RevokedClients[clientID] > 0 {
		return false, errors.New("client_revoked")
	}
	if cs.isOwnedNodeClientLocked(clientID) {
		return false, errors.New("invalid client voucher")
	}
	if cs.isVoucherUsedLocked(voucher.Sig, nowUnix) {
		return false, errors.New("client voucher already used")
	}

	// Idempotent check in case another concurrent handshake already paired this client.
	now := time.Now().UTC().Format(time.RFC3339)
	for i := range cs.cfg.Clients {
		if cs.cfg.Clients[i].ClientID == clientID {
			if cs.cfg.Clients[i].SignPub != signPubB64 {
				return false, errors.New("client public key mismatch")
			}
			next := cloneConfig(cs.cfg)
			next.Clients[i].LastSeenAt = now
			_ = cs.commitLocked(next)
			return false, nil
		}
	}

	var issuerNode *OwnedNode
	for i := range cs.cfg.Nodes {
		if cs.cfg.Nodes[i].DeviceID == issuerID {
			n := cs.cfg.Nodes[i]
			issuerNode = &n
			break
		}
	}
	if issuerNode == nil {
		return false, errors.New("client not paired")
	}
	issuerPubRaw, err := DecodeB64U(issuerNode.SignPub)
	if err != nil {
		return false, errors.New("invalid client voucher")
	}
	transcript := BuildClientVoucherTranscript(
		issuerID,
		myDeviceID,
		clientID,
		signPubB64,
		voucher.ClientKind,
		voucher.IssuedAt,
		voucher.ExpiresAt,
	)
	if !VerifyRawSignature(issuerPubRaw, transcript, sigRaw) {
		return false, errors.New("invalid client voucher")
	}

	kind := signedKind
	if kind == "" {
		kind = "mobile"
	}
	name := strings.TrimSpace(clientName)
	if name == "" {
		name = strings.TrimSpace(voucher.ClientName)
	}
	if name == "" {
		name = "手机浏览器"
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
	cs.markVoucherUsedLocked(voucher.Sig, voucher.ExpiresAt)
	return true, nil
}
