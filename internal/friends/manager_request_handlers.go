package friends

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (m *Manager) acquireOutgoingProbe(deviceID string) (func(), bool) {
	m.mu.Lock()
	if m.bg.isClosed() {
		m.mu.Unlock()
		return nil, false
	}
	if _, busy := m.outgoingProbing[deviceID]; busy {
		m.mu.Unlock()
		return nil, false
	}
	m.outgoingProbing[deviceID] = struct{}{}
	m.mu.Unlock()
	return func() {
		m.mu.Lock()
		delete(m.outgoingProbing, deviceID)
		m.mu.Unlock()
	}, true
}

// probeOutgoingRequest checks whether a peer who received our outgoing request has already
// approved us while we were offline. If so, their signed ping reply promotes them to Friends.
func (m *Manager) probeOutgoingRequest(parentCtx context.Context, deviceID string) {
	if parentCtx.Err() != nil {
		return
	}
	release, ok := m.acquireOutgoingProbe(deviceID)
	if !ok {
		return
	}
	defer release()

	req, ok := m.store.getOutgoingRequest(deviceID)
	if !ok || strings.TrimSpace(req.SignPub) == "" {
		return
	}
	id, err := m.identity()
	if err != nil {
		return
	}
	peerPubRaw, err := relay.DecodeB64U(req.SignPub)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(parentCtx, 6*time.Second)
	defer cancel()
	rep, via, latency, activeAddr, err := m.sendPingPacket(ctx, id, req.DeviceID, peerPubRaw, req.LANAddrs)
	if err != nil {
		return
	}

	curReq, stillPending := m.store.getOutgoingRequest(deviceID)
	if !stillPending {
		return
	}
	displayName := sanitizeDisplayLabel(curReq.Alias, 48)
	if displayName == "" {
		displayName = sanitizeDisplayLabel(rep.Name, 48)
	}
	if displayName == "" {
		displayName = sanitizeDisplayLabel(curReq.Name, 48)
	}
	if displayName == "" {
		displayName = "猫咖好友"
	}
	friend := Friend{
		DeviceID:   curReq.DeviceID,
		SignPub:    curReq.SignPub,
		Name:       displayName,
		Avatar:     store.SanitizeUserAvatarLenient(rep.Avatar),
		DeviceName: sanitizeDisplayLabel(rep.DeviceName, 64),
		RelayURL:   curReq.RelayURL,
		LANAddrs:   cleanAddrList(append(append([]string(nil), rep.LANAddrs...), curReq.LANAddrs...)),
		Cats:       sanitizeFriendCats(rep.Cats),
		AddedAt:    time.Now().UTC().Format(time.RFC3339),
	}
	if err := m.store.upsertFriend(friend); err != nil {
		return
	}
	_, _, _ = m.store.removeOutgoingRequest(curReq.DeviceID)
	m.recordLiveState(curReq.DeviceID, via, latency, activeAddr, via == ViaRelay)
	m.reconcileRelayDemand()
	m.notifyUpdated()
}

func (m *Manager) handleCardLookup(id *relay.IdentityKey, raw []byte) ([]byte, error) {
	req, _, err := OpenCardLookup(id, raw, KindCardLookup, "", "")
	if err != nil {
		return nil, err
	}
	if m.IsBlocked(req.FromDeviceID) {
		return nil, ErrUnauthorizedPeer
	}
	st := m.store.snapshot()
	_, isFriend := m.store.getFriend(req.FromDeviceID)
	_, hasOutgoing := m.store.getOutgoingRequest(req.FromDeviceID)
	if !isFriend && !hasOutgoing && !st.Profile.AcceptsRequests() {
		return nil, ErrRequestsDisabled
	}
	return SealCardLookup(id, req.FromDeviceID, KindCardReply, req.Nonce)
}

func (m *Manager) handleFriendRequest(ctx context.Context, id *relay.IdentityKey, raw []byte, via TransportVia) ([]byte, error) {
	resp, _, _, err := m.handleFriendRequestCore(ctx, id, raw, via, false)
	return resp, err
}

func (m *Manager) handleFriendRequestCore(ctx context.Context, id *relay.IdentityKey, raw []byte, via TransportVia, fromMailbox bool) ([]byte, bool, []byte, error) {
	var (
		opened *OpenedPacket
		err    error
	)
	if fromMailbox {
		opened, err = OpenMailboxPacket(id, raw, nil)
	} else {
		opened, err = OpenPacket(id, raw, nil)
	}
	if err != nil {
		return nil, false, nil, err
	}
	if m.IsBlocked(opened.FromDeviceID) {
		return nil, false, nil, ErrUnauthorizedPeer
	}
	var req friendRequestPayload
	if err := json.Unmarshal(opened.Plaintext, &req); err != nil {
		return nil, false, nil, errors.New("invalid friend request payload")
	}
	reqSource := NormalizeFriendSource(req.Source)
	reqSourceLabel := sanitizeDisplayLabel(req.SourceLabel, 48)

	senderName := sanitizeDisplayLabel(req.Name, 48)
	if senderName == "" {
		senderName = sanitizeDisplayLabel(req.DeviceName, 48)
	}
	if senderName == "" {
		senderName = "猫咖好友"
	}
	relayURL := relay.NormalizeRelayHTTPBase(req.RelayURL)
	if relayURL == "" && m.relayMgr != nil {
		relayURL = m.relayMgr.EffectiveRelayURL()
	}

	st := m.store.snapshot()
	myCats, _ := m.LocalExposedCats(ctx)

	// Case 1: Already a trusted friend (verify exact public key match) -> auto-accept & refresh info.
	if existing, ok := m.store.getFriend(opened.FromDeviceID); ok {
		if existing.SignPub != relay.B64U(opened.FromSignPub) {
			return nil, false, nil, ErrUnauthorizedPeer
		}
		_ = m.store.syncPeerInfo(existing.DeviceID, sanitizeDisplayLabel(req.DeviceName, 64), req.Avatar, req.LANAddrs, sanitizeFriendCats(req.Cats), false)
		if !fromMailbox {
			m.recordLiveState(existing.DeviceID, via, 0, "", via == ViaRelay)
		}
		m.notifyUpdated()
		if fromMailbox {
			return nil, true, opened.FromSignPub, nil
		}
		resp, serr := m.sealFriendRequestResp(id, existing.DeviceID, opened.FromSignPub, req.ReqID, "accepted", st.Profile.DisplayName, st.Profile.Avatar, myCats)
		return resp, true, opened.FromSignPub, serr
	}

	// Case 2: Mutual request (we previously sent an outgoing request to this peer) -> auto-accept!
	if outReq, ok := m.store.getOutgoingRequest(opened.FromDeviceID); ok {
		if strings.TrimSpace(outReq.SignPub) != "" && outReq.SignPub != relay.B64U(opened.FromSignPub) {
			return nil, false, nil, ErrUnauthorizedPeer
		}
		displayName := sanitizeDisplayLabel(outReq.Alias, 48)
		if displayName == "" {
			displayName = senderName
		}
		friend := Friend{
			DeviceID:    opened.FromDeviceID,
			SignPub:     relay.B64U(opened.FromSignPub),
			Name:        displayName,
			Avatar:      store.SanitizeUserAvatarLenient(req.Avatar),
			DeviceName:  sanitizeDisplayLabel(req.DeviceName, 64),
			RelayURL:    relayURL,
			LANAddrs:    cleanAddrList(append(append([]string(nil), req.LANAddrs...), outReq.LANAddrs...)),
			Cats:        sanitizeFriendCats(req.Cats),
			AddedAt:     time.Now().UTC().Format(time.RFC3339),
			Source:      reqSource,
			SourceLabel: reqSourceLabel,
			SourceNote:  sanitizeDisplayLabel(req.Note, 120),
		}
		if friend.Source == "" {
			friend.Source = NormalizeFriendSource(outReq.Source)
		}
		if friend.SourceLabel == "" {
			friend.SourceLabel = sanitizeDisplayLabel(outReq.SourceLabel, 48)
		}
		if err := m.store.upsertFriend(friend); err != nil {
			return nil, false, nil, err
		}
		_, _, _ = m.store.removeOutgoingRequest(friend.DeviceID)
		_, _, _ = m.store.removeIncomingRequest(friend.DeviceID)
		if !fromMailbox {
			m.recordLiveState(friend.DeviceID, via, 0, "", via == ViaRelay)
		}
		m.reconcileRelayDemand()
		m.reconcileLocalRetryLoop()
		m.notifyUpdated()
		if fromMailbox {
			return nil, true, opened.FromSignPub, nil
		}
		resp, serr := m.sealFriendRequestResp(id, friend.DeviceID, opened.FromSignPub, req.ReqID, "accepted", st.Profile.DisplayName, st.Profile.Avatar, myCats)
		return resp, true, opened.FromSignPub, serr
	}

	// Case 3: New request from stranger -> enforce AcceptRequests and plaza gateMode=closed switches.
	if !st.Profile.AcceptsRequests() {
		return nil, false, nil, ErrRequestsDisabled
	}
	if reqSource == FriendSourcePlaza && m.isPlazaClosed() {
		return nil, false, nil, ErrRequestsDisabled
	}

	incoming := FriendRequest{
		ReqID:       strings.TrimSpace(req.ReqID),
		DeviceID:    opened.FromDeviceID,
		SignPub:     relay.B64U(opened.FromSignPub),
		Name:        senderName,
		Avatar:      store.SanitizeUserAvatarLenient(req.Avatar),
		DeviceName:  sanitizeDisplayLabel(req.DeviceName, 64),
		Note:        sanitizeDisplayLabel(req.Note, 120),
		Source:      reqSource,
		SourceLabel: reqSourceLabel,
		RelayURL:    relayURL,
		LANAddrs:    cleanAddrList(req.LANAddrs),
		Cats:        sanitizeFriendCats(req.Cats),
		RequestedAt: time.Now().UTC().Format(time.RFC3339),
	}
	if err := m.store.upsertIncomingRequest(incoming); err != nil {
		return nil, false, nil, err
	}
	m.reconcileRelayDemand()
	m.notifyUpdated()

	if fromMailbox {
		return nil, false, opened.FromSignPub, nil
	}

	// When pending, only share display name & avatar (do not expose LAN addrs or cats before approval).
	respBytes, err := json.Marshal(friendRequestRespPayload{
		ReqID:  req.ReqID,
		Status: "pending",
		Name:   st.Profile.DisplayName,
		Avatar: st.Profile.Avatar,
	})
	if err != nil {
		return nil, false, nil, err
	}
	resp, serr := SealPacket(id, opened.FromDeviceID, opened.FromSignPub, KindReply, respBytes)
	return resp, false, opened.FromSignPub, serr
}

func (m *Manager) sealFriendRequestResp(id *relay.IdentityKey, toDeviceID string, toPub []byte, reqID, status, displayName, avatar string, cats []FriendCat) ([]byte, error) {
	respBytes, err := json.Marshal(friendRequestRespPayload{
		ReqID:      reqID,
		Status:     status,
		Name:       displayName,
		Avatar:     avatar,
		DeviceName: m.relayMgr.Status().DeviceName,
		RelayURL:   m.relayMgr.EffectiveRelayURL(),
		LANAddrs:   m.localLANAddrs(),
		Cats:       cats,
	})
	if err != nil {
		return nil, err
	}
	return SealPacket(id, toDeviceID, toPub, KindReply, respBytes)
}

func (m *Manager) handleFriendAccept(id *relay.IdentityKey, fromDeviceID string, raw []byte, via TransportVia) ([]byte, error) {
	return m.handleFriendAcceptCore(id, fromDeviceID, raw, via, false)
}

func (m *Manager) handleFriendAcceptCore(id *relay.IdentityKey, fromDeviceID string, raw []byte, via TransportVia, fromMailbox bool) ([]byte, error) {
	outReq, hasOut := m.store.getOutgoingRequest(fromDeviceID)
	existingFriend, hasFriend := m.store.getFriend(fromDeviceID)
	if !hasOut && !hasFriend {
		return nil, ErrUnauthorizedPeer
	}
	expectedPubB64 := outReq.SignPub
	if !hasOut {
		expectedPubB64 = existingFriend.SignPub
	}
	var expectedPub []byte
	if strings.TrimSpace(expectedPubB64) != "" {
		dec, err := relay.DecodeB64U(expectedPubB64)
		if err != nil {
			return nil, ErrUnauthorizedPeer
		}
		expectedPub = dec
	} else if !hasOut {
		return nil, ErrUnauthorizedPeer
	}
	var (
		opened *OpenedPacket
		err    error
	)
	if fromMailbox {
		opened, err = OpenMailboxPacket(id, raw, expectedPub)
	} else {
		opened, err = OpenPacket(id, raw, expectedPub)
	}
	if err != nil {
		return nil, err
	}
	var payload friendAcceptPayload
	if err := json.Unmarshal(opened.Plaintext, &payload); err != nil {
		return nil, errors.New("invalid friend accept payload")
	}
	if len(expectedPub) == 0 {
		expectedPub = opened.FromSignPub
		expectedPubB64 = relay.B64U(opened.FromSignPub)
	}

	if hasOut {
		displayName := sanitizeDisplayLabel(outReq.Alias, 48)
		if displayName == "" {
			displayName = sanitizeDisplayLabel(payload.Name, 48)
		}
		if displayName == "" {
			displayName = sanitizeDisplayLabel(outReq.Name, 48)
		}
		if displayName == "" {
			displayName = "猫咖好友"
		}
		relayURL := relay.NormalizeRelayHTTPBase(payload.RelayURL)
		if relayURL == "" {
			relayURL = outReq.RelayURL
		}
		if relayURL == "" && m.relayMgr != nil {
			relayURL = m.relayMgr.EffectiveRelayURL()
		}
		friend := Friend{
			DeviceID:   outReq.DeviceID,
			SignPub:    expectedPubB64,
			Name:       displayName,
			Avatar:     store.SanitizeUserAvatarLenient(payload.Avatar),
			DeviceName: sanitizeDisplayLabel(payload.DeviceName, 64),
			RelayURL:   relayURL,
			LANAddrs:   cleanAddrList(append(append([]string(nil), payload.LANAddrs...), outReq.LANAddrs...)),
			Cats:       sanitizeFriendCats(payload.Cats),
			AddedAt:    time.Now().UTC().Format(time.RFC3339),
		}
		if err := m.store.upsertFriend(friend); err != nil {
			return nil, err
		}
		_, _, _ = m.store.removeOutgoingRequest(outReq.DeviceID)
		_, _, _ = m.store.removeIncomingRequest(outReq.DeviceID)
		if !fromMailbox {
			m.recordLiveState(friend.DeviceID, via, 0, "", via == ViaRelay)
		}
		m.reconcileRelayDemand()
		m.reconcileLocalRetryLoop()
		m.notifyUpdated()
	} else {
		_ = m.store.syncPeerInfo(existingFriend.DeviceID, sanitizeDisplayLabel(payload.DeviceName, 64), payload.Avatar, payload.LANAddrs, sanitizeFriendCats(payload.Cats), false)
		if !fromMailbox {
			m.recordLiveState(existingFriend.DeviceID, via, 0, "", via == ViaRelay)
		}
		m.notifyUpdated()
	}

	if fromMailbox {
		return nil, nil
	}
	ackBytes, err := json.Marshal(friendAcceptAckPayload{
		ReqID:    payload.ReqID,
		Accepted: true,
	})
	if err != nil {
		return nil, err
	}
	return SealPacket(id, fromDeviceID, expectedPub, KindReply, ackBytes)
}

func (m *Manager) handleFriendReject(id *relay.IdentityKey, fromDeviceID string, raw []byte) ([]byte, error) {
	return m.handleFriendRejectCore(id, fromDeviceID, raw, false)
}

func (m *Manager) handleFriendRejectCore(id *relay.IdentityKey, fromDeviceID string, raw []byte, fromMailbox bool) ([]byte, error) {
	outReq, hasOut := m.store.getOutgoingRequest(fromDeviceID)
	if !hasOut {
		return nil, ErrUnauthorizedPeer
	}
	expectedPub, err := relay.DecodeB64U(outReq.SignPub)
	if err != nil || len(expectedPub) != 65 {
		return nil, ErrUnauthorizedPeer
	}
	var opened *OpenedPacket
	if fromMailbox {
		opened, err = OpenMailboxPacket(id, raw, expectedPub)
	} else {
		opened, err = OpenPacket(id, raw, expectedPub)
	}
	if err != nil {
		return nil, err
	}
	var payload friendRejectPayload
	if err := json.Unmarshal(opened.Plaintext, &payload); err != nil {
		return nil, errors.New("invalid friend reject payload")
	}
	_, removed, err := m.store.removeOutgoingRequestIfReqID(outReq.DeviceID, payload.TargetReqID)
	if err != nil {
		return nil, err
	}
	if removed {
		m.reconcileRelayDemand()
		m.reconcileLocalRetryLoop()
		m.notifyUpdated()
	}

	if fromMailbox {
		return nil, nil
	}
	ackBytes, err := json.Marshal(friendAcceptAckPayload{
		ReqID:    payload.ReqID,
		Accepted: removed,
	})
	if err != nil {
		return nil, err
	}
	return SealPacket(id, fromDeviceID, expectedPub, KindReply, ackBytes)
}

func (m *Manager) handleFriendCancel(id *relay.IdentityKey, fromDeviceID string, raw []byte) ([]byte, error) {
	return m.handleFriendCancelCore(id, fromDeviceID, raw, false)
}

func (m *Manager) handleFriendCancelCore(id *relay.IdentityKey, fromDeviceID string, raw []byte, fromMailbox bool) ([]byte, error) {
	inReq, hasIn := m.store.getIncomingRequest(fromDeviceID)
	if !hasIn {
		return nil, ErrUnauthorizedPeer
	}
	expectedPub, err := relay.DecodeB64U(inReq.SignPub)
	if err != nil || len(expectedPub) != 65 {
		return nil, ErrUnauthorizedPeer
	}
	var opened *OpenedPacket
	if fromMailbox {
		opened, err = OpenMailboxPacket(id, raw, expectedPub)
	} else {
		opened, err = OpenPacket(id, raw, expectedPub)
	}
	if err != nil {
		return nil, err
	}
	var payload friendCancelPayload
	if err := json.Unmarshal(opened.Plaintext, &payload); err != nil {
		return nil, errors.New("invalid friend cancel payload")
	}
	_, removed, err := m.store.removeIncomingRequestIfReqID(inReq.DeviceID, payload.TargetReqID)
	if err != nil {
		return nil, err
	}
	if removed {
		m.reconcileRelayDemand()
		m.notifyUpdated()
	}

	if fromMailbox {
		return nil, nil
	}
	ackBytes, err := json.Marshal(friendAcceptAckPayload{
		ReqID:    payload.ReqID,
		Accepted: removed,
	})
	if err != nil {
		return nil, err
	}
	return SealPacket(id, fromDeviceID, expectedPub, KindReply, ackBytes)
}
