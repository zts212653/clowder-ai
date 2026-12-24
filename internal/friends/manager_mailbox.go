package friends

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

const localQueueRetryInterval = 30 * time.Second

func (m *Manager) enqueueMailboxPacket(ctx context.Context, toDeviceID, kind string, packet []byte) bool {
	if m.relayMgr == nil || len(packet) == 0 {
		return false
	}
	if m.relayMgr.EffectiveRelayURL() == "" {
		return false
	}
	if ctx == nil {
		ctx = context.Background()
	}
	mctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, err := m.relayMgr.EnqueuePeerMailbox(mctx, toDeviceID, kind, json.RawMessage(packet))
	return err == nil
}

func (m *Manager) handleRelayConnected() {
	m.mu.RLock()
	closed := m.closed
	m.mu.RUnlock()
	if closed {
		return
	}
	m.triggerMailboxSync()
	go m.flushLocalOutgoingRequests()
}

func (m *Manager) triggerMailboxSync() {
	m.mailboxMu.Lock()
	if m.mailboxSyncing {
		m.mailboxDirty = true
		m.mailboxMu.Unlock()
		return
	}
	m.mailboxSyncing = true
	m.mailboxDirty = false
	m.mailboxMu.Unlock()

	go m.runMailboxSyncLoop()
}

func (m *Manager) runMailboxSyncLoop() {
	for {
		m.syncRelayMailboxOnce()
		m.mailboxMu.Lock()
		if !m.mailboxDirty {
			m.mailboxSyncing = false
			m.mailboxMu.Unlock()
			return
		}
		m.mailboxDirty = false
		m.mailboxMu.Unlock()
	}
}

func (m *Manager) syncRelayMailboxOnce() {
	m.mu.RLock()
	closed := m.closed
	m.mu.RUnlock()
	if closed || m.relayMgr == nil || m.relayMgr.EffectiveRelayURL() == "" {
		return
	}
	id, err := m.identity()
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	items, err := m.relayMgr.FetchPeerMailbox(ctx)
	if err != nil || len(items) == 0 {
		return
	}

	ackIDs := make([]string, 0, len(items))
	for _, item := range items {
		m.mu.RLock()
		isClosed := m.closed
		m.mu.RUnlock()
		if isClosed {
			break
		}
		if m.processMailboxItem(ctx, id, item) {
			ackIDs = append(ackIDs, item.ID)
		}
	}
	if len(ackIDs) > 0 {
		ackCtx, ackCancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = m.relayMgr.AckPeerMailbox(ackCtx, ackIDs)
		ackCancel()
	}
}

// processMailboxItem processes one E2EE friend handshake packet from the relay mailbox.
// It returns true when the item should be acknowledged and removed from the relay mailbox
// (both on successful consumption and on permanent rejection/poison packets).
func (m *Manager) processMailboxItem(ctx context.Context, id *relay.IdentityKey, item relay.PeerMailboxItem) bool {
	raw := []byte(item.Payload)
	switch item.Kind {
	case KindFriendRequest:
		_, autoAccepted, fromPub, err := m.handleFriendRequestCore(ctx, id, raw, ViaRelay, true)
		if err != nil {
			return !isTransientMailboxError(err)
		}
		if autoAccepted && len(fromPub) == 65 {
			go m.deliverAcceptNotificationAsync(item.FromDeviceID, fromPub)
		}
		return true
	case KindFriendAccept:
		_, err := m.handleFriendAcceptCore(id, item.FromDeviceID, raw, ViaRelay, true)
		if err != nil {
			return !isTransientMailboxError(err)
		}
		return true
	case KindFriendReject:
		_, err := m.handleFriendRejectCore(id, item.FromDeviceID, raw, true)
		if err != nil {
			return !isTransientMailboxError(err)
		}
		return true
	case KindFriendCancel:
		_, err := m.handleFriendCancelCore(id, item.FromDeviceID, raw, true)
		if err != nil {
			return !isTransientMailboxError(err)
		}
		return true
	default:
		// Unsupported kind should not stay stuck forever.
		return true
	}
}

func isTransientMailboxError(err error) bool {
	if err == nil {
		return false
	}
	// Deterministic protocol/policy/decode rejections must be ACKed so poison packets never loop.
	switch {
	case errors.Is(err, ErrUnauthorizedPeer),
		errors.Is(err, ErrInvalidSignature),
		errors.Is(err, ErrPacketExpired),
		errors.Is(err, ErrRequestsDisabled),
		errors.Is(err, ErrInvalidReply):
		return false
	}
	// Keep item queued if local incoming queue is temporarily full or disk write failed.
	return strings.Contains(err.Error(), "已满")
}

func (m *Manager) deliverAcceptNotificationAsync(targetDeviceID string, peerPubRaw []byte) {
	m.mu.RLock()
	closed := m.closed
	m.mu.RUnlock()
	if closed {
		return
	}
	id, err := m.identity()
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()

	_, packet, err := m.sealFriendAcceptPacket(ctx, id, targetDeviceID, peerPubRaw)
	if err != nil {
		return
	}
	var lanAddrs []string
	if f, ok := m.store.getFriend(targetDeviceID); ok {
		lanAddrs = candidateLANAddrs(f)
	}
	_, _, _, _, derr := m.dispatchPacket(ctx, targetDeviceID, lanAddrs, packet, false, nil)
	if derr != nil && !isPeerRejectedAccept(derr) {
		_ = m.enqueueMailboxPacket(ctx, targetDeviceID, KindFriendAccept, packet)
	}
}

func (m *Manager) flushLocalOutgoingRequests() {
	st := m.store.snapshot()
	for _, r := range st.OutgoingRequests {
		if EffectiveRequestDelivery(r.Delivery) == RequestDeliveryLocal {
			m.flushOneOutgoingRequest(r.DeviceID)
		}
	}
	m.reconcileLocalRetryLoop()
}

// flushOneOutgoingRequest tries to promote a locally queued outgoing friend request
// either to direct real-time delivery (if peer is online) or to the relay E2EE mailbox
// (once the peer's verified public key is known).
func (m *Manager) flushOneOutgoingRequest(deviceID string) {
	release, ok := m.acquireOutgoingProbe(deviceID)
	if !ok {
		return
	}
	defer release()

	req, ok := m.store.getOutgoingRequest(deviceID)
	if !ok || EffectiveRequestDelivery(req.Delivery) != RequestDeliveryLocal {
		return
	}
	id, err := m.identity()
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	signPub := strings.TrimSpace(req.SignPub)
	peerName := req.Name
	peerDeviceName := req.DeviceName
	if signPub == "" {
		card, hasPub, rerr := m.lookupPeerKeyForQueue(ctx, id, req.DeviceID)
		if rerr != nil {
			if errors.Is(rerr, ErrRequestsDisabled) {
				_, _, _ = m.store.removeOutgoingRequest(req.DeviceID)
				m.reconcileRelayDemand()
				m.reconcileLocalRetryLoop()
				m.notifyUpdated()
			}
			return
		}
		if !hasPub {
			return
		}
		signPub = card.SignPub
		if strings.TrimSpace(card.Name) != "" && (peerName == "" || peerName == FormatFriendID(req.DeviceID)) {
			peerName = card.Name
		}
		if strings.TrimSpace(card.RelayURL) != "" && req.RelayURL == "" {
			req.RelayURL = card.RelayURL
		}
		req.SignPub = signPub
		req.Name = peerName
	}

	peerPubRaw, err := relay.DecodeB64U(signPub)
	if err != nil || len(peerPubRaw) != 65 || relay.KeyIDFromPublicBytes(peerPubRaw) != req.DeviceID {
		return
	}

	card := CardPayload{
		DeviceID: req.DeviceID,
		SignPub:  signPub,
		Name:     peerName,
		RelayURL: req.RelayURL,
		LANAddrs: req.LANAddrs,
	}
	reqID, resp, packet, via, latency, activeAddr, err := m.sendFriendRequestPacket(ctx, id, card, peerPubRaw, req.Note)
	if err == nil {
		// Re-check that the user did not cancel while in flight.
		curReq, stillPending := m.store.getOutgoingRequest(deviceID)
		if !stillPending {
			return
		}
		if resp.Status == "accepted" {
			friend := buildFriendFromCardResp(card, resp, curReq.Alias, m.relayMgr.EffectiveRelayURL())
			if err := m.store.upsertFriend(friend); err != nil {
				return
			}
			_, _, _ = m.store.removeOutgoingRequest(curReq.DeviceID)
			_, _, _ = m.store.removeIncomingRequest(curReq.DeviceID)
			m.recordLiveState(curReq.DeviceID, via, latency, activeAddr, via == ViaRelay)
			m.reconcileRelayDemand()
			m.reconcileLocalRetryLoop()
			m.notifyUpdated()
			return
		}
		displayName := sanitizeDisplayLabel(resp.Name, 48)
		if displayName == "" {
			displayName = curReq.Name
		}
		if displayName == "" {
			displayName = FormatFriendID(curReq.DeviceID)
		}
		curReq.ReqID = reqID
		curReq.SignPub = signPub
		curReq.Name = displayName
		if dn := sanitizeDisplayLabel(resp.DeviceName, 64); dn != "" {
			curReq.DeviceName = dn
		} else if peerDeviceName != "" {
			curReq.DeviceName = peerDeviceName
		}
		curReq.Delivery = RequestDeliveryDelivered
		if err := m.store.upsertOutgoingRequest(curReq); err == nil {
			m.reconcileLocalRetryLoop()
			m.notifyUpdated()
		}
		return
	}

	if errors.Is(err, ErrRequestsDisabled) {
		_, _, _ = m.store.removeOutgoingRequest(deviceID)
		m.reconcileRelayDemand()
		m.reconcileLocalRetryLoop()
		m.notifyUpdated()
		return
	}

	if errors.Is(err, ErrFriendOffline) {
		curReq, stillPending := m.store.getOutgoingRequest(deviceID)
		if !stillPending {
			return
		}
		curReq.SignPub = signPub
		if peerName != "" && (curReq.Name == "" || curReq.Name == FormatFriendID(curReq.DeviceID)) {
			curReq.Name = peerName
		}
		if m.enqueueMailboxPacket(ctx, curReq.DeviceID, KindFriendRequest, packet) {
			curReq.ReqID = reqID
			curReq.Delivery = RequestDeliveryMailbox
			if err := m.store.upsertOutgoingRequest(curReq); err == nil {
				m.reconcileLocalRetryLoop()
				m.notifyUpdated()
			}
		} else if curReq.SignPub != req.SignPub {
			_ = m.store.upsertOutgoingRequest(curReq)
		}
	}
}

func (m *Manager) lookupPeerKeyForQueue(ctx context.Context, id *relay.IdentityKey, targetDeviceID string) (CardPayload, bool, error) {
	if card, err := m.lookupPeerCardViaRelay(ctx, id, targetDeviceID); err == nil {
		return card, true, nil
	} else if !errors.Is(err, ErrFriendOffline) {
		return CardPayload{}, false, err
	}
	if m.relayMgr != nil && m.relayMgr.EffectiveRelayURL() != "" {
		entry, err := m.relayMgr.LookupPeerKey(ctx, targetDeviceID)
		if err == nil {
			return CardPayload{
				DeviceID: targetDeviceID,
				SignPub:  entry.SignPub,
				Name:     sanitizeDisplayLabel(entry.DeviceName, 48),
				RelayURL: m.relayMgr.EffectiveRelayURL(),
			}, true, nil
		}
	}
	return CardPayload{DeviceID: targetDeviceID}, false, nil
}

func (m *Manager) hasLocalQueuedRequests() bool {
	st := m.store.snapshot()
	for _, r := range st.OutgoingRequests {
		if EffectiveRequestDelivery(r.Delivery) == RequestDeliveryLocal {
			return true
		}
	}
	return false
}

func (m *Manager) reconcileLocalRetryLoop() {
	need := m.hasLocalQueuedRequests()
	m.mu.Lock()
	if m.closed || !need {
		if m.localRetryStop != nil {
			close(m.localRetryStop)
			m.localRetryStop = nil
		}
		m.mu.Unlock()
		return
	}
	if m.localRetryStop != nil {
		m.mu.Unlock()
		return
	}
	stopCh := make(chan struct{})
	m.localRetryStop = stopCh
	m.mu.Unlock()

	go func(stop <-chan struct{}) {
		ticker := time.NewTicker(localQueueRetryInterval)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ticker.C:
				m.flushLocalOutgoingRequests()
			}
		}
	}(stopCh)
}
