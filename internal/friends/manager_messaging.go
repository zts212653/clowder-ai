package friends

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

// SendMessage synchronously delivers a text and/or file message to a friend's cat (LAN first when enabled,
// relay fallback). Every response must pass strict E2EE signature + ReqID + Accepted verification.
func (m *Manager) SendMessage(ctx context.Context, req SendRequest) (SendResult, error) {
	id, err := m.identity()
	if err != nil {
		return SendResult{}, err
	}
	text := strings.TrimSpace(req.Text)
	filePaths := cleanFilePaths(req.FilePaths)
	if text == "" && len(filePaths) == 0 {
		return SendResult{}, errors.New("消息内容和附件不能同时为空")
	}
	if len(filePaths) > MaxFriendFilesPerMessage {
		return SendResult{}, ErrTooManyFriendFiles
	}
	f, err := m.resolveSendFriend(req)
	if err != nil {
		return SendResult{}, err
	}
	myCats, _ := m.ExposedCatsForFriend(ctx, f.DeviceID)
	if len(f.ExposedCatIDs) > 0 && len(myCats) == 0 {
		return SendResult{}, ErrNoExposedCat
	}
	peerPubRaw, err := relay.DecodeB64U(f.SignPub)
	if err != nil {
		return SendResult{}, err
	}

	threadID, hop, origin, err := m.resolveOutgoingThread(f.DeviceID, req)
	if err != nil {
		return SendResult{}, err
	}

	sendFailure := func(err error) (SendResult, error) {
		if errors.Is(err, ErrFriendOffline) {
			m.recordLiveState(f.DeviceID, ViaOffline, 0, "", false)
			m.notifyUpdated()
			return SendResult{
				Delivered:      false,
				Offline:        true,
				FriendDeviceID: f.DeviceID,
				FriendName:     f.Name,
				TargetCat:      strings.TrimSpace(req.TargetCat),
				ThreadID:       threadID,
				Via:            ViaOffline,
				Error:          fmt.Sprintf("%s 当前离线，消息未送达", f.Name),
			}, ErrFriendOffline
		}
		return SendResult{}, err
	}
	if len(filePaths) > 0 {
		req.FilePaths = filePaths
		return m.sendMessageWithFiles(ctx, id, f, peerPubRaw, myCats, req, text, threadID, hop, origin, sendFailure)
	}

	reqID, err := newReqID("fm_")
	if err != nil {
		return SendResult{}, err
	}
	packet, err := m.sealOutgoingMessagePacket(reqID, myCats, id, f.DeviceID, peerPubRaw, req, text, nil, threadID, hop)
	if err != nil {
		return SendResult{}, err
	}
	var verifiedAck messageAckPayload
	verifyResp := makeMessageAckVerifier(id, peerPubRaw, reqID, &verifiedAck)

	lanAddrs := candidateLANAddrs(f)
	_, via, latency, activeAddr, err := m.dispatchPacket(ctx, f.DeviceID, lanAddrs, packet, true, verifyResp)
	if err != nil && errors.Is(err, ErrFriendOffline) && m.canRetryRelayDelivery() {
		if serr := sleepWithContext(ctx, m.sendRetryDelay()); serr != nil {
			return SendResult{}, serr
		}
		_, via, latency, activeAddr, err = m.dispatchPacket(ctx, f.DeviceID, lanAddrs, packet, true, verifyResp)
	}
	if err != nil {
		return sendFailure(err)
	}

	return m.finalizeOutgoingSend(f, req, threadID, hop, origin, verifiedAck, via, latency, activeAddr), nil
}

func (m *Manager) resolveOutgoingThread(friendDeviceID string, req SendRequest) (threadID string, hop int, origin bool, err error) {
	threadID = strings.TrimSpace(req.ThreadID)
	if threadID != "" && !IsSafeIdentifier(threadID) {
		return "", 0, false, errors.New("无效的 threadId")
	}
	origin = !req.IsFriendTopic
	if threadID != "" {
		if existing, found := m.store.findThread(threadID); found && existing.FriendDeviceID == friendDeviceID {
			origin = existing.Origin
		}
	} else if !req.DirectHuman && req.IsFriendTopic && req.LocalTopicID != "" {
		if existing, found := m.store.findLatestThreadForTopic(req.LocalTopicID, friendDeviceID); found && !existing.Origin {
			threadID = existing.ThreadID
			origin = false
		}
	}
	if threadID == "" {
		threadID, err = newReqID("ft_")
		if err != nil {
			return "", 0, false, err
		}
	}
	if req.DirectHuman {
		origin = false
	}
	// Friend chats no longer enforce a per-thread hop counter; keep wire hop=1 for older peers.
	return threadID, 1, origin, nil
}

func makeMessageAckVerifier(id *relay.IdentityKey, peerPubRaw []byte, reqID string, out *messageAckPayload) func([]byte) error {
	return func(respRaw []byte) error {
		opened, oerr := OpenPacket(id, respRaw, peerPubRaw)
		if oerr != nil || opened.Kind != KindReply {
			return ErrInvalidReply
		}
		var ack messageAckPayload
		if err := json.Unmarshal(opened.Plaintext, &ack); err != nil || ack.ReqID != reqID || !ack.Accepted {
			return ErrInvalidReply
		}
		*out = ack
		return nil
	}
}

func (m *Manager) sealOutgoingMessagePacket(
	reqID string,
	myCats []FriendCat,
	id *relay.IdentityKey,
	friendDeviceID string,
	peerPubRaw []byte,
	req SendRequest,
	text string,
	files []PeerFileRef,
	threadID string,
	hop int,
) ([]byte, error) {
	st := m.store.snapshot()
	fromCat := ""
	if !req.DirectHuman {
		fromCat = resolveSenderCatName(req.LocalCatName, req.LocalAgentID, myCats)
	}
	payloadBytes, err := json.Marshal(messagePayload{
		ReqID:          reqID,
		ThreadID:       threadID,
		Hop:            hop,
		FromCatName:    sanitizeDisplayLabel(fromCat, 48),
		FromHuman:      req.DirectHuman,
		ToCatName:      sanitizeDisplayLabel(req.TargetCat, 48),
		Text:           text,
		Files:          files,
		SenderName:     st.Profile.DisplayName,
		SenderAvatar:   st.Profile.Avatar,
		SenderLANAddrs: m.localLANAddrs(),
		SenderCats:     myCats,
	})
	if err != nil {
		return nil, err
	}
	// Text-only peers must reject the whole message rather than acknowledge
	// a JSON payload whose unknown files field they silently ignore.
	kind := KindMessage
	if len(files) > 0 {
		kind = KindFileMessage
	}
	return SealPacket(id, friendDeviceID, peerPubRaw, kind, payloadBytes)
}

func (m *Manager) finalizeOutgoingSend(
	f Friend,
	req SendRequest,
	threadID string,
	hop int,
	origin bool,
	verifiedAck messageAckPayload,
	via TransportVia,
	latency time.Duration,
	activeAddr string,
) SendResult {
	targetCat := sanitizeDisplayLabel(verifiedAck.TargetCat, 48)
	if targetCat == "" {
		targetCat = strings.TrimSpace(req.TargetCat)
	}
	if targetCat == "" && len(f.Cats) > 0 {
		targetCat = f.Cats[0].Name
	}
	_ = m.store.syncPeerInfo(f.DeviceID, "", verifiedAck.Avatar, verifiedAck.LANAddrs, sanitizeFriendCats(verifiedAck.Cats), true)

	if req.LocalTopicID != "" {
		_ = m.store.saveThread(ThreadRoute{
			ThreadID:       threadID,
			FriendDeviceID: f.DeviceID,
			LocalTopicID:   req.LocalTopicID,
			LocalAgentID:   req.LocalAgentID,
			FriendCatName:  targetCat,
			Origin:         origin,
			DirectHuman:    req.DirectHuman,
			LastHop:        hop,
		})
	}

	m.recordLiveState(f.DeviceID, via, latency, activeAddr, via == ViaRelay)
	m.notifyUpdated()

	return SendResult{
		Delivered:      true,
		FriendDeviceID: f.DeviceID,
		FriendName:     f.Name,
		TargetCat:      targetCat,
		ThreadID:       threadID,
		Via:            via,
		LatencyMS:      latency.Milliseconds(),
	}
}

func (m *Manager) dispatchPacket(
	ctx context.Context,
	targetDeviceID string,
	lanAddrs []string,
	rawPacket []byte,
	waitForRelay bool,
	verifyResp func([]byte) error,
) ([]byte, TransportVia, time.Duration, string, error) {
	st := m.store.snapshot()
	var lanProtocolErr error
	if st.Profile.LANEnabled && len(lanAddrs) > 0 {
		filtered := filterLANAddrsExcluding(lanAddrs, m.localLANAddrs())
		if len(filtered) > 0 {
			resp, dur, addr, err := tryLANAddrs(ctx, filtered, rawPacket, verifyResp)
			if err == nil {
				return resp, ViaLAN, dur, addr, nil
			}
			var httpErr *lanHTTPError
			if errors.As(err, &httpErr) && httpErr.isClowder {
				if httpErr.status == http.StatusTooManyRequests {
					return nil, ViaLAN, dur, addr, err
				}
				if httpErr.status == http.StatusForbidden || httpErr.status == http.StatusBadRequest {
					lanProtocolErr = err
				}
			}
		}
	}

	return m.dispatchViaRelay(ctx, targetDeviceID, rawPacket, waitForRelay, lanProtocolErr, verifyResp)
}

func (m *Manager) dispatchViaRelay(
	ctx context.Context,
	targetDeviceID string,
	rawPacket []byte,
	waitForRelay bool,
	lanProtocolErr error,
	verifyResp func([]byte) error,
) ([]byte, TransportVia, time.Duration, string, error) {
	if m.relayMgr == nil {
		if lanProtocolErr != nil {
			return nil, ViaLAN, 0, "", lanProtocolErr
		}
		return nil, ViaOffline, 0, "", ErrFriendOffline
	}
	if waitForRelay && !m.relayMgr.Status().Connected && m.relayMgr.EffectiveRelayURL() != "" {
		waitDeadline := time.Now().Add(relayConnectWaitTimeout)
		for time.Now().Before(waitDeadline) {
			if m.relayMgr.Status().Connected {
				break
			}
			if serr := sleepWithContext(ctx, 60*time.Millisecond); serr != nil {
				return nil, ViaOffline, 0, "", serr
			}
		}
	}

	start := time.Now()
	timeout := 10 * time.Second
	if relay.IsPeerFileMessage(rawPacket) {
		timeout = relay.PeerFileDeliveryTimeout + 5*time.Second
	}
	rctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	resp, err := m.relayMgr.SendPeer(rctx, targetDeviceID, json.RawMessage(rawPacket))
	dur := time.Since(start)
	if err != nil {
		if errors.Is(err, relay.ErrPeerOffline) || errors.Is(err, relay.ErrRelayDisconnected) {
			if lanProtocolErr != nil {
				return nil, ViaLAN, 0, "", lanProtocolErr
			}
			return nil, ViaOffline, 0, "", ErrFriendOffline
		}
		return nil, ViaRelay, dur, "", err
	}
	if verifyResp != nil {
		if verr := verifyResp([]byte(resp)); verr != nil {
			return nil, ViaRelay, dur, "", verr
		}
	}
	return []byte(resp), ViaRelay, dur, "", nil
}

func (m *Manager) handleLANPacket(ctx context.Context, raw []byte) ([]byte, int, error) {
	resp, err := m.handleIncomingPacket(ctx, raw, ViaLAN)
	if err != nil {
		status := http.StatusForbidden
		switch {
		case errors.Is(err, ErrRateLimited):
			status = http.StatusTooManyRequests
		case errors.Is(err, relay.ErrRoomFileTooLarge):
			status = http.StatusRequestEntityTooLarge
		}
		return nil, status, err
	}
	return resp, http.StatusOK, nil
}

func (m *Manager) handleRelayPacket(ctx context.Context, fromDeviceID string, payload json.RawMessage) (json.RawMessage, error) {
	resp, err := m.handleIncomingPacket(ctx, []byte(payload), ViaRelay)
	if err != nil {
		return nil, err
	}
	return json.RawMessage(resp), nil
}

func (m *Manager) handleRelayPeerStatus(deviceID string, online bool, deviceName string) {
	m.mu.Lock()
	cur := m.live[deviceID]
	cur.RelayOnline = online
	if !online && cur.Status == ViaRelay {
		cur.Status = ViaOffline
		cur.LatencyMS = 0
	} else if online && (cur.Status == "" || cur.Status == ViaOffline) {
		cur.Status = ViaRelay
	}
	cur.CheckedAt = time.Now().UTC().Format(time.RFC3339)
	m.live[deviceID] = cur
	m.mu.Unlock()

	if clean := sanitizeDisplayLabel(deviceName, 64); clean != "" {
		_ = m.store.syncPeerInfo(deviceID, clean, "", nil, nil, false)
	}
	if online {
		if req, pending := m.store.getOutgoingRequest(deviceID); pending {
			if EffectiveRequestDelivery(req.Delivery) == RequestDeliveryLocal {
				go m.flushOneOutgoingRequest(deviceID)
			} else {
				go m.probeOutgoingRequest(deviceID)
			}
		}
	}
	m.notifyUpdated()
}

func (m *Manager) recordLiveState(deviceID string, via TransportVia, latency time.Duration, activeAddr string, relayOnline bool) {
	m.mu.Lock()
	cur := m.live[deviceID]
	cur.Status = via
	cur.LatencyMS = latency.Milliseconds()
	cur.ActiveAddr = activeAddr
	if relayOnline {
		cur.RelayOnline = true
	} else if via == ViaOffline {
		cur.RelayOnline = false
	}
	cur.CheckedAt = time.Now().UTC().Format(time.RFC3339)
	m.live[deviceID] = cur
	m.mu.Unlock()
}

// Only successful deliveries can be shared. A concurrent retry can have a
// complete body (or relay references) even if the first stream was truncated.
func (m *Manager) runDeduped(ctx context.Context, key string, fn func() ([]byte, error)) ([]byte, error) {
	m.dedupMu.Lock()
	for {
		if ent, ok := m.recentReplies[key]; ok && time.Now().Before(ent.expiresAt) {
			m.dedupMu.Unlock()
			return ent.reply, nil
		}
		fl := m.inFlight[key]
		if fl == nil {
			break
		}
		m.dedupMu.Unlock()
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-fl.done:
			if fl.reply != nil {
				return fl.reply, nil
			}
		}
		m.dedupMu.Lock()
	}
	fl := &dedupFlight{done: make(chan struct{})}
	m.inFlight[key] = fl
	m.dedupMu.Unlock()

	reply, err := fn()

	m.dedupMu.Lock()
	delete(m.inFlight, key)
	if err == nil {
		fl.reply = reply
		if len(m.recentReplies) >= dedupCacheMaxItems {
			cutoff := time.Now()
			for k, v := range m.recentReplies {
				if cutoff.After(v.expiresAt) {
					delete(m.recentReplies, k)
				}
			}
			for k := range m.recentReplies {
				if len(m.recentReplies) < dedupCacheMaxItems {
					break
				}
				delete(m.recentReplies, k)
			}
		}
		m.recentReplies[key] = dedupEntry{reply: reply, expiresAt: time.Now().Add(dedupCacheTTL)}
	}
	close(fl.done)
	m.dedupMu.Unlock()
	return reply, err
}

func (m *Manager) handleIncomingPacket(ctx context.Context, raw []byte, via TransportVia) ([]byte, error) {
	id, err := m.identity()
	if err != nil {
		return nil, err
	}

	var peek struct {
		Kind         string `json:"kind"`
		FromDeviceID string `json:"fromDeviceId"`
	}
	if err := json.Unmarshal(raw, &peek); err != nil {
		return nil, errors.New("invalid packet")
	}

	switch peek.Kind {
	case KindCardLookup:
		return m.handleCardLookup(id, raw)
	case KindFriendRequest:
		return m.handleFriendRequest(ctx, id, raw, via)
	case KindFriendAccept:
		return m.handleFriendAccept(id, peek.FromDeviceID, raw, via)
	case KindFriendReject:
		return m.handleFriendReject(id, peek.FromDeviceID, raw)
	case KindFriendCancel:
		return m.handleFriendCancel(id, peek.FromDeviceID, raw)
	}

	friend, ok := m.store.getFriend(peek.FromDeviceID)
	var expectedPub []byte
	var opened *OpenedPacket
	if !ok {
		// If peer previously received our outgoing friend request and accepted while we were offline,
		// a valid signed Ping/Message from their pinned public key proves approval — promote seamlessly.
		outReq, hasOut := m.store.getOutgoingRequest(peek.FromDeviceID)
		if !hasOut {
			return nil, ErrUnauthorizedPeer
		}
		pub, perr := relay.DecodeB64U(outReq.SignPub)
		if perr != nil {
			return nil, ErrUnauthorizedPeer
		}
		op, oerr := OpenPacket(id, raw, pub)
		if oerr != nil {
			return nil, oerr
		}
		displayName := sanitizeDisplayLabel(outReq.Alias, 48)
		if displayName == "" {
			displayName = sanitizeDisplayLabel(outReq.Name, 48)
		}
		if displayName == "" {
			displayName = "猫咖好友"
		}
		friend = Friend{
			DeviceID:   outReq.DeviceID,
			SignPub:    outReq.SignPub,
			Name:       displayName,
			DeviceName: outReq.DeviceName,
			RelayURL:   outReq.RelayURL,
			LANAddrs:   outReq.LANAddrs,
			AddedAt:    time.Now().UTC().Format(time.RFC3339),
		}
		if err := m.store.upsertFriend(friend); err != nil {
			return nil, err
		}
		_, _, _ = m.store.removeOutgoingRequest(outReq.DeviceID)
		m.reconcileRelayDemand()
		expectedPub = pub
		opened = op
	} else {
		var perr error
		expectedPub, perr = relay.DecodeB64U(friend.SignPub)
		if perr != nil {
			return nil, ErrUnauthorizedPeer
		}
		var oerr error
		opened, oerr = OpenPacket(id, raw, expectedPub)
		if oerr != nil {
			return nil, oerr
		}
	}

	switch opened.Kind {
	case KindPing:
		var req pingPayload
		if err := json.Unmarshal(opened.Plaintext, &req); err != nil {
			return nil, errors.New("invalid ping payload")
		}
		_ = m.store.syncPeerInfo(friend.DeviceID, sanitizeDisplayLabel(req.DeviceName, 64), req.Avatar, req.LANAddrs, sanitizeFriendCats(req.Cats), false)
		m.recordLiveState(friend.DeviceID, via, 0, "", via == ViaRelay)
		m.notifyUpdated()
		st := m.store.snapshot()
		myCats, _ := m.ExposedCatsForFriend(ctx, friend.DeviceID)
		repBytes, err := json.Marshal(pingPayload{
			ReqID:      req.ReqID,
			Name:       st.Profile.DisplayName,
			Avatar:     st.Profile.Avatar,
			DeviceName: m.relayMgr.Status().DeviceName,
			LANAddrs:   m.localLANAddrs(),
			Cats:       myCats,
		})
		if err != nil {
			return nil, err
		}
		return SealPacket(id, friend.DeviceID, expectedPub, KindReply, repBytes)

	case KindMessage, KindFileMessage:
		var req messagePayload
		if err := json.Unmarshal(opened.Plaintext, &req); err != nil {
			return nil, errors.New("invalid message payload")
		}
		if (opened.Kind == KindFileMessage) != (len(req.Files) > 0) {
			return nil, errors.New("inconsistent friend message type")
		}
		if req.ThreadID != "" && !IsSafeIdentifier(req.ThreadID) {
			return nil, errors.New("invalid threadId")
		}
		if req.ReqID != "" && !IsSafeIdentifier(req.ReqID) {
			return nil, errors.New("invalid reqId")
		}
		// Validate the delivery path even on a cache hit, before returning a signed Ack.
		req.Files, err = sanitizeIncomingPeerFiles(req.Files)
		if err != nil {
			return nil, err
		}
		if err := bindIncomingLANBundleStream(ctx, req.Files, via); err != nil {
			return nil, err
		}
		dedupKey := ""
		if req.ReqID != "" {
			dedupKey = friend.DeviceID + ":" + req.ReqID
		} else {
			sum := sha256.Sum256(raw)
			dedupKey = friend.DeviceID + ":raw:" + hex.EncodeToString(sum[:])
		}
		return m.runDeduped(ctx, dedupKey, func() ([]byte, error) {
			return m.processIncomingMessage(ctx, id, friend, expectedPub, req, via)
		})

	default:
		return nil, fmt.Errorf("unsupported packet kind %q", opened.Kind)
	}
}

func (m *Manager) processIncomingMessage(
	ctx context.Context,
	id *relay.IdentityKey,
	friend Friend,
	expectedPub []byte,
	req messagePayload,
	via TransportVia,
) ([]byte, error) {
	if !m.allowIncomingFriendMessage(friend.DeviceID, time.Now()) {
		return nil, ErrRateLimited
	}
	if strings.TrimSpace(req.Text) == "" && len(req.Files) == 0 {
		return nil, errors.New("empty incoming message")
	}
	_ = m.store.syncPeerInfo(friend.DeviceID, "", req.SenderAvatar, req.SenderLANAddrs, sanitizeFriendCats(req.SenderCats), true)
	if refreshed, exists := m.store.getFriend(friend.DeviceID); exists {
		friend = refreshed
	}

	var matched *ThreadRoute
	if req.ThreadID != "" {
		if tr, found := m.store.findThread(req.ThreadID); found && tr.FriendDeviceID == friend.DeviceID {
			cp := tr
			matched = &cp
		}
	}
	effectiveHop := req.Hop
	if effectiveHop < 1 {
		effectiveHop = 1
	}
	targetCatID, targetCatName, terr := m.resolveTargetCatForFriend(ctx, friend, req.ToCatName, matched)
	if terr != nil {
		return nil, terr
	}

	m.mu.RLock()
	handler := m.onMessage
	m.mu.RUnlock()

	fromCatClean := sanitizeDisplayLabel(req.FromCatName, 48)
	matchedDirectHuman := matched != nil && matched.DirectHuman
	var res IncomingResult
	if handler == nil && len(req.Files) > 0 {
		return nil, errors.New("friend file receiver unavailable")
	}
	if handler != nil {
		var herr error
		res, herr = handler(ctx, IncomingMessage{
			Friend:             friend,
			FromCatName:        fromCatClean,
			FromHuman:          req.FromHuman,
			TargetCatID:        targetCatID,
			TargetCatName:      targetCatName,
			Text:               req.Text,
			Files:              req.Files,
			ThreadID:           req.ThreadID,
			Hop:                effectiveHop,
			Via:                via,
			MatchedRoute:       matched,
			MatchedDirectHuman: matchedDirectHuman,
		})
		if herr != nil {
			return nil, herr
		}
	}
	if stream := lanBundleStreamFromContext(ctx); stream != nil {
		if err := stream.verifyComplete(); err != nil {
			return nil, err
		}
	}

	localTopicID := res.LocalTopicID
	localAgentID := res.LocalAgentID
	if localAgentID == "" {
		localAgentID = targetCatID
	}
	if res.TargetCat != "" {
		if exposed, _ := m.ExposedCatsForFriend(ctx, friend.DeviceID); len(exposed) > 0 {
			for _, c := range exposed {
				if strings.EqualFold(c.Name, res.TargetCat) || strings.EqualFold(c.ID, res.TargetCat) {
					targetCatName = c.Name
					break
				}
			}
		} else {
			targetCatName = res.TargetCat
		}
	}
	if req.ThreadID != "" && localTopicID != "" {
		origin := false
		if matched != nil {
			origin = matched.Origin
		}
		_ = m.store.saveThread(ThreadRoute{
			ThreadID:       req.ThreadID,
			FriendDeviceID: friend.DeviceID,
			LocalTopicID:   localTopicID,
			LocalAgentID:   localAgentID,
			FriendCatName:  fromCatClean,
			Origin:         origin,
			DirectHuman:    matchedDirectHuman,
			LastHop:        effectiveHop,
		})
	}

	m.recordLiveState(friend.DeviceID, via, 0, "", via == ViaRelay)
	m.notifyUpdated()

	st := m.store.snapshot()
	myCats, _ := m.ExposedCatsForFriend(ctx, friend.DeviceID)
	ackBytes, err := json.Marshal(messageAckPayload{
		ReqID:     req.ReqID,
		Accepted:  true,
		TargetCat: targetCatName,
		Avatar:    st.Profile.Avatar,
		LANAddrs:  m.localLANAddrs(),
		Cats:      myCats,
	})
	if err != nil {
		return nil, err
	}
	return SealPacket(id, friend.DeviceID, expectedPub, KindReply, ackBytes)
}

func (m *Manager) canRetryRelayDelivery() bool {
	return m.relayMgr != nil && m.relayMgr.EffectiveRelayURL() != ""
}

func (m *Manager) sendRetryDelay() time.Duration {
	if m.sendOfflineRetryDelay > 0 {
		return m.sendOfflineRetryDelay
	}
	return defaultSendOfflineRetryDelay
}

func sleepWithContext(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func resolveSenderCatName(requestedName, requestedAgentID string, exposed []FriendCat) string {
	if len(exposed) == 0 {
		return ""
	}
	if aid := strings.TrimSpace(requestedAgentID); aid != "" {
		for _, c := range exposed {
			if c.ID == aid {
				return c.Name
			}
		}
	}
	if name := strings.TrimSpace(requestedName); name != "" {
		for _, c := range exposed {
			if strings.EqualFold(c.Name, name) || strings.EqualFold(c.ID, name) {
				return c.Name
			}
		}
	}
	// Never expose a hidden cat's identity: fall back to the friend's default exposed cat.
	return exposed[0].Name
}

func (m *Manager) resolveTargetCatForFriend(ctx context.Context, friend Friend, requested string, matched *ThreadRoute) (string, string, error) {
	callable := make(map[string]bool)
	exposed, defID := m.exposedCatsForFriend(ctx, friend.DeviceID, callable)
	if len(exposed) == 0 {
		if len(friend.ExposedCatIDs) > 0 {
			return "", "", fmt.Errorf("%w: 当前未向该好友开放任何接待猫，请主人重新选择开放猫", ErrNoExposedCat)
		}
		return "", "", nil
	}
	q := strings.TrimSpace(requested)
	if q != "" {
		for _, c := range exposed {
			if callable[c.ID] && (strings.EqualFold(c.ID, q) || strings.EqualFold(c.Name, q)) {
				return c.ID, c.Name, nil
			}
		}
		// Never silently substitute another cat when the requested cat is not exposed.
		return "", "", fmt.Errorf("%w: %q", ErrTargetCatNotExposed, q)
	}
	// Matched work-topic replies prefer the originating cat when it is still exposed.
	if matched != nil && strings.TrimSpace(matched.LocalAgentID) != "" {
		for _, c := range exposed {
			if c.ID == matched.LocalAgentID && callable[c.ID] {
				return c.ID, c.Name, nil
			}
		}
	}
	if defID != "" {
		return defID, exposed[0].Name, nil
	}
	return "", "", fmt.Errorf("%w: 当前没有可调用的接待猫", ErrNoExposedCat)
}
