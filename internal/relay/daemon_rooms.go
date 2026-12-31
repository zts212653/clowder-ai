package relay

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/coder/websocket"
)

// AddPeerStatusObserver appends an additional observer for peer online/offline updates.
func (m *Manager) AddPeerStatusObserver(fn PeerStatusHandler) {
	if fn == nil {
		return
	}
	m.mu.Lock()
	m.extraPeerStatusFns = append(m.extraPeerStatusFns, fn)
	m.mu.Unlock()
}

// SetRoomEventHandler registers callbacks for encrypted room push events and WS reconnect syncs.
func (m *Manager) SetRoomEventHandler(onEvent RoomEventHandler, onConnected func()) {
	m.mu.Lock()
	m.onRoomEventFn = onEvent
	m.onRoomConnFn = onConnected
	connected := m.connected
	m.mu.Unlock()
	if connected && onConnected != nil {
		go onConnected()
	}
}

// SetPeerMailboxHandler registers callbacks invoked when an offline friend handshake packet
// arrives on the relay mailbox or when the daemon establishes/re-establishes its relay connection.
func (m *Manager) SetPeerMailboxHandler(onNotify func(), onConnected func()) {
	m.mu.Lock()
	m.onPeerMailboxFn = onNotify
	m.onPeerConnFn = onConnected
	connected := m.connected
	m.mu.Unlock()
	if connected && onConnected != nil {
		go onConnected()
	}
}

// SetWebhookHandler registers callbacks invoked when a public webhook arrives on the relay
// or when the daemon establishes/re-establishes its relay connection.
func (m *Manager) SetWebhookHandler(onNotify func(), onConnected func()) {
	m.mu.Lock()
	m.onWebhookNotifyFn = onNotify
	m.onWebhookConnFn = onConnected
	connected := m.connected
	m.mu.Unlock()
	if connected && onConnected != nil {
		go onConnected()
	}
}

// SetDemandWebhookRelay requests that the outbound relay connection stay active for public
// webhook notifications even when phone remote access and Cat Friends are turned off.
func (m *Manager) SetDemandWebhookRelay(active bool) {
	m.mu.Lock()
	prev := m.demandWebhookRelay
	m.demandWebhookRelay = active
	demandAny := m.demandPeerRelay || m.demandWebhookRelay
	m.mu.Unlock()

	if prev == active {
		return
	}
	m.reconcileOutboundLoop(demandAny)
}

func (m *Manager) reconcileOutboundLoop(demandAny bool) {
	cfg, _ := m.store.snapshot()
	p := m.Policy()
	shouldRun := ((!p.DisableRemoteDevices && cfg.Enabled) || demandAny) && effectiveRelayURLWithPolicy(cfg.RelayURL, p) != ""
	if shouldRun {
		m.ensureLoopRunning()
	} else {
		m.stopLoop()
	}
}

// RelayAuthToken returns the configured optional bearer token for the active custom relay.
func (m *Manager) RelayAuthToken() string {
	cfg, _ := m.store.snapshot()
	if !isCustomRelayURLWithPolicy(cfg.RelayURL, m.Policy()) {
		return ""
	}
	return strings.TrimSpace(cfg.Token)
}

// WatchExtraPeers registers an additional namespace of peer device IDs to watch alongside friends.
func (m *Manager) WatchExtraPeers(namespace string, deviceIDs []string) {
	namespace = strings.TrimSpace(namespace)
	if namespace == "" {
		return
	}
	m.mu.Lock()
	if m.peerWatchExtra == nil {
		m.peerWatchExtra = make(map[string][]string)
	}
	m.peerWatchExtra[namespace] = append([]string(nil), deviceIDs...)
	merged := m.mergedWatchedPeersLocked()
	conn := m.activeConn
	m.mu.Unlock()
	if conn != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = writeEnvelope(ctx, conn, &m.writeMu, Envelope{Op: "peer_watch", DeviceIDs: merged})
		cancel()
	}
}

func (m *Manager) mergedWatchedPeersLocked() []string {
	seen := make(map[string]struct{}, len(m.watchedPeers))
	out := make([]string, 0, len(m.watchedPeers))
	add := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" {
			return
		}
		if _, dup := seen[id]; dup {
			return
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	for _, id := range m.watchedPeers {
		add(id)
	}
	for _, ids := range m.peerWatchExtra {
		for _, id := range ids {
			add(id)
		}
	}
	return out
}

func (m *Manager) dispatchRoomEvent(op string, payload json.RawMessage) {
	m.mu.RLock()
	fn := m.onRoomEventFn
	m.mu.RUnlock()
	if fn != nil {
		go fn(op, payload)
	}
}

func (m *Manager) resolvePeerWaiter(reqID string, rep peerReply) {
	if reqID == "" {
		return
	}
	m.mu.Lock()
	ch := m.peerWaiters[reqID]
	delete(m.peerWaiters, reqID)
	m.mu.Unlock()
	if ch != nil {
		select {
		case ch <- rep:
		default:
		}
	}
}

// Peer file delivery waits for the recipient to fetch and persist the batch.
// Only the outer packet kind is visible here. Text and handshake deadlines stay short.
const PeerFileMessageKind = "file_message"
const DirectFileChatMessageKind = "direct_file_chat"
const DeviceFileMessageKind = "device_file_message"
const GroupFileMessageKind = "group_file_push"
const PeerFileDeliveryTimeout = 90 * time.Second

func IsPeerFileMessage(raw []byte) bool {
	var envelope struct {
		Kind string `json:"kind"`
	}
	if json.Unmarshal(raw, &envelope) != nil {
		return false
	}
	return envelope.Kind == PeerFileMessageKind ||
		envelope.Kind == DirectFileChatMessageKind ||
		envelope.Kind == DeviceFileMessageKind ||
		envelope.Kind == GroupFileMessageKind
}

func (m *Manager) handlePeerRecv(ctx context.Context, conn *websocket.Conn, env Envelope) {
	m.mu.RLock()
	fn := m.onPeerRecvFn
	m.mu.RUnlock()
	if fn == nil {
		_ = writeEnvelope(ctx, conn, &m.writeMu, Envelope{
			Op:        "peer_err",
			DeviceID:  env.FromDeviceID,
			SessionID: env.SessionID,
			Error:     "friends_unavailable",
		})
		return
	}
	timeout := 12 * time.Second
	if IsPeerFileMessage(env.Payload) {
		timeout = PeerFileDeliveryTimeout
	}
	hctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	ackPayload, err := fn(hctx, env.FromDeviceID, env.Payload)
	if err != nil {
		_ = writeEnvelope(ctx, conn, &m.writeMu, Envelope{
			Op:        "peer_err",
			DeviceID:  env.FromDeviceID,
			SessionID: env.SessionID,
			Error:     err.Error(),
		})
		return
	}
	_ = writeEnvelope(ctx, conn, &m.writeMu, Envelope{
		Op:        "peer_ack",
		DeviceID:  env.FromDeviceID,
		SessionID: env.SessionID,
		Payload:   ackPayload,
	})
}
