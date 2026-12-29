package relay

import (
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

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

func (cs *configStore) isOwnedNodeClientLocked(clientID string) bool {
	return slices.ContainsFunc(cs.cfg.Nodes, func(n OwnedNode) bool { return n.DeviceID == clientID })
}

// isAuthorizedOwnedNode reports whether (clientID, signPub) cryptographically matches a
// mutually-paired same-sovereignty computer (Nodes[] or a desktop client explicitly bound
// to a live NodeID during AuthenticateNodePair). Phone/browser clients never satisfy this.
func (cfg Config) isAuthorizedOwnedNode(clientID, signPub string) bool {
	if slices.ContainsFunc(cfg.Nodes, func(n OwnedNode) bool {
		return n.DeviceID == clientID && n.SignPub == signPub
	}) {
		return true
	}
	return slices.ContainsFunc(cfg.Clients, func(c PairedClient) bool {
		return c.ClientID == clientID && c.SignPub == signPub && c.NodeID != "" &&
			slices.ContainsFunc(cfg.Nodes, func(n OwnedNode) bool { return n.DeviceID == c.NodeID })
	})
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

	if err := cs.verifyPairingTicketLocked(transcript, pairProof, errors.New("pairing code not active")); err != nil {
		return OwnedNode{}, false, err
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
