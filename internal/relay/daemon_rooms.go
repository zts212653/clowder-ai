package relay

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/coder/websocket"
)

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
	fn := m.peerRecvHandler()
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
