package friends

import (
	"context"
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
	if req.DirectChat && !req.DirectHuman {
		if _, ok := findExposedCatByID(myCats, req.LocalAgentID); !ok {
			return SendResult{}, ErrNoExposedCat
		}
	} else if !(req.DirectChat && req.DirectHuman) && len(f.ExposedCatIDs) > 0 && len(myCats) == 0 {
		return SendResult{}, ErrNoExposedCat
	}
	peerPubRaw, err := relay.DecodeB64U(f.SignPub)
	if err != nil {
		return SendResult{}, err
	}

	var threadID string
	var origin bool
	if !req.DirectChat {
		threadID, origin, err = m.resolveOutgoingThread(f.DeviceID, req)
		if err != nil {
			return SendResult{}, err
		}
	}

	sendFailure := func(err error) (SendResult, error) {
		if req.DirectChat && err != nil && strings.Contains(err.Error(), "unsupported packet kind") {
			return SendResult{}, ErrPeerDirectChatUnsupported
		}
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
		return m.sendMessageWithFiles(ctx, id, f, peerPubRaw, myCats, req, text, threadID, origin, sendFailure)
	}

	reqID, err := newReqID("fm_")
	if err != nil {
		return SendResult{}, err
	}
	packet, err := m.sealOutgoingMessagePacket(reqID, myCats, id, f.DeviceID, peerPubRaw, req, text, nil, threadID)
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

	return m.finalizeOutgoingSend(f, req, threadID, origin, verifiedAck, via, latency, activeAddr), nil
}

func (m *Manager) resolveOutgoingThread(friendDeviceID string, req SendRequest) (threadID string, origin bool, err error) {
	threadID = strings.TrimSpace(req.ThreadID)
	if threadID != "" && !IsSafeIdentifier(threadID) {
		return "", false, errors.New("无效的 threadId")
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
			return "", false, err
		}
	}
	if req.DirectHuman {
		origin = false
	}
	return threadID, origin, nil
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
) ([]byte, error) {
	st := m.store.snapshot()
	fromCat := ""
	fromCatID := ""
	if !req.DirectHuman {
		if req.DirectChat {
			cat, ok := findExposedCatByID(myCats, req.LocalAgentID)
			if !ok {
				return nil, ErrNoExposedCat
			}
			fromCat = cat.Name
			fromCatID = cat.ID
		} else {
			fromCat = resolveSenderCatName(req.LocalCatName, req.LocalAgentID, myCats)
			fromCatID = strings.TrimSpace(req.LocalAgentID)
		}
	}
	payloadBytes, err := json.Marshal(messagePayload{
		ReqID:          reqID,
		ThreadID:       threadID,
		Hop:            1, // Keep wire hop=1 for compatibility with older peers.
		FromCatID:      fromCatID,
		FromCatName:    sanitizeDisplayLabel(fromCat, 48),
		CatColor:       sanitizeDisplayLabel(req.CatColor, 24),
		CatAdapter:     sanitizeDisplayLabel(req.CatAdapter, 32),
		ReplyTo:        sanitizeDisplayLabel(req.ReplyTo, 48),
		Quote:          sanitizeDirectWireQuote(req.Quote, id.DeviceID()),
		Mentions:       req.Mentions,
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
	// Distinct packet kinds ensure legacy peers fail closed instead of silently ignoring
	// unknown direct-chat or file fields (e.g. accidentally waking their cat on human chat).
	var kind string
	if req.DirectChat {
		kind = KindDirectChat
		if len(files) > 0 {
			kind = KindDirectFileChat
		}
	} else {
		kind = KindMessage
		if len(files) > 0 {
			kind = KindFileMessage
		}
	}
	return SealPacket(id, friendDeviceID, peerPubRaw, kind, payloadBytes)
}

func (m *Manager) finalizeOutgoingSend(
	f Friend,
	req SendRequest,
	threadID string,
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

	if !req.DirectChat && req.LocalTopicID != "" && threadID != "" {
		_ = m.store.saveThread(ThreadRoute{
			ThreadID:       threadID,
			FriendDeviceID: f.DeviceID,
			LocalTopicID:   req.LocalTopicID,
			LocalAgentID:   req.LocalAgentID,
			FriendCatName:  targetCat,
			Origin:         origin,
			DirectHuman:    req.DirectHuman,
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
	var lanCandidates []string
	var lanSig string
	lanFailed, skippedLAN := false, false
	if st.Profile.LANEnabled && len(lanAddrs) > 0 {
		localAddrs := m.localLANAddrs()
		filtered := filterLANAddrsExcluding(lanAddrs, localAddrs)
		if len(filtered) > 0 {
			lanCandidates = filtered
			hasRelay := m.relayMgr != nil && m.relayMgr.EffectiveRelayURL() != ""
			lanSig = lanCooldownSig(filtered, localAddrs)
			if hasRelay && m.relayMgr.Status().Connected && m.shouldSkipLANCooldown(targetDeviceID, lanSig, time.Now()) {
				skippedLAN = true
			} else {
				resp, dur, addr, err := tryLANAddrs(ctx, filtered, rawPacket, verifyResp)
				if err == nil {
					m.clearLANCooldown(targetDeviceID)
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
				lanFailed = hasRelay && ctx.Err() == nil
			}
		}
	}

	resp, via, dur, addr, err := m.dispatchViaRelay(ctx, targetDeviceID, rawPacket, waitForRelay, lanProtocolErr, verifyResp)
	if err == nil && via == ViaRelay && lanFailed && lanSig != "" {
		m.recordLANCooldown(targetDeviceID, lanSig, time.Now())
	} else if err != nil && skippedLAN && ctx.Err() == nil {
		m.clearLANCooldown(targetDeviceID)
		if lresp, ldur, laddr, lerr := tryLANAddrs(ctx, lanCandidates, rawPacket, verifyResp); lerr == nil {
			return lresp, ViaLAN, ldur, laddr, nil
		}
	} else if errors.Is(err, ErrFriendOffline) {
		m.clearLANCooldown(targetDeviceID)
	}
	return resp, via, dur, addr, err
}

func (m *Manager) dispatchViaRelay(
	ctx context.Context,
	targetDeviceID string,
	rawPacket []byte,
	waitForRelay bool,
	lanProtocolErr error,
	verifyResp func([]byte) error,
) ([]byte, TransportVia, time.Duration, string, error) {
	if m.relayMgr == nil || m.relayMgr.EffectiveRelayURL() == "" {
		// LAN-only mode (no relay configured): preserve offline semantics after LAN fails.
		if lanProtocolErr != nil {
			return nil, ViaLAN, 0, "", lanProtocolErr
		}
		return nil, ViaOffline, 0, "", ErrFriendOffline
	}
	if waitForRelay && !m.relayMgr.Status().Connected {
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
		if errors.Is(err, relay.ErrPeerOffline) {
			if lanProtocolErr != nil {
				return nil, ViaLAN, 0, "", lanProtocolErr
			}
			return nil, ViaOffline, 0, "", ErrFriendOffline
		}
		if errors.Is(err, relay.ErrRelayDisconnected) {
			if lanProtocolErr != nil {
				return nil, ViaLAN, 0, "", lanProtocolErr
			}
			return nil, ViaOffline, 0, "", m.relayDisconnectedErr()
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
	hctx, done, ok := m.bg.enterCtx(ctx)
	if !ok {
		return nil, http.StatusServiceUnavailable, ErrManagerClosed
	}
	defer done()
	resp, err := m.handleIncomingPacket(hctx, raw, ViaLAN)
	if err != nil {
		status := http.StatusForbidden
		switch {
		case errors.Is(err, ErrManagerClosed):
			status = http.StatusServiceUnavailable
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
	hctx, done, ok := m.bg.enterCtx(ctx)
	if !ok {
		return nil, ErrManagerClosed
	}
	defer done()

	resp, err := m.handleIncomingPacket(hctx, []byte(payload), ViaRelay)
	if err != nil {
		return nil, err
	}
	return json.RawMessage(resp), nil
}

func (m *Manager) handleRelayPeerStatus(deviceID string, online bool, deviceName string) {
	_, done, ok := m.bg.enter()
	if !ok {
		return
	}
	defer done()

	m.mu.Lock()
	if m.bg.isClosed() {
		m.mu.Unlock()
		return
	}
	cur := m.live[deviceID]
	cur.RelayOnline = online
	if !online {
		cur.lanFailSig = ""
		cur.lanFailUntil = time.Time{}
	}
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
				m.bg.goRun(func(ctx context.Context) { m.flushOneOutgoingRequest(ctx, deviceID) })
			} else {
				m.bg.goRun(func(ctx context.Context) { m.probeOutgoingRequest(ctx, deviceID) })
			}
		}
	}
	m.notifyUpdated()
	if m.relayMgr != nil {
		if _, isNode := m.relayMgr.GetNode(deviceID); isNode {
			m.notifyDevicesUpdated()
		}
	}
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

func decodeAndBindIncomingMessage(ctx context.Context, opened *OpenedPacket, fileKind string, via TransportVia) (messagePayload, error) {
	var req messagePayload
	if err := json.Unmarshal(opened.Plaintext, &req); err != nil {
		return messagePayload{}, errors.New("invalid message payload")
	}
	if (opened.Kind == fileKind) != (len(req.Files) > 0) {
		return messagePayload{}, errors.New("inconsistent message type")
	}
	if req.ThreadID != "" && !IsSafeIdentifier(req.ThreadID) {
		return messagePayload{}, errors.New("invalid threadId")
	}
	if req.ReqID != "" && !IsSafeIdentifier(req.ReqID) {
		return messagePayload{}, errors.New("invalid reqId")
	}
	var err error
	req.Files, err = sanitizeIncomingPeerFiles(req.Files)
	if err != nil {
		return messagePayload{}, err
	}
	if err := bindIncomingLANBundleStream(ctx, req.Files, via); err != nil {
		return messagePayload{}, err
	}
	return req, nil
}

func (m *Manager) finishIncomingDelivery(ctx context.Context, res IncomingResult, fallbackAgentID string) (string, string, error) {
	if m.isClosed() {
		return "", "", ErrManagerClosed
	}
	if stream := lanBundleStreamFromContext(ctx); stream != nil {
		if err := stream.verifyComplete(); err != nil {
			return "", "", err
		}
	}
	agentID := res.LocalAgentID
	if agentID == "" {
		agentID = fallbackAgentID
	}
	return res.LocalTopicID, agentID, nil
}

func (m *Manager) saveIncomingThreadRoute(threadID, peerKey, localTopicID, localAgentID, fromCat string, matched *ThreadRoute, matchedDirectHuman bool) {
	if threadID == "" || localTopicID == "" {
		return
	}
	origin := false
	if matched != nil {
		origin = matched.Origin
	}
	_ = m.store.saveThread(ThreadRoute{
		ThreadID:       threadID,
		FriendDeviceID: peerKey,
		LocalTopicID:   localTopicID,
		LocalAgentID:   localAgentID,
		FriendCatName:  fromCat,
		Origin:         origin,
		DirectHuman:    matchedDirectHuman,
	})
}

func (m *Manager) handleIncomingPacket(ctx context.Context, raw []byte, via TransportVia) ([]byte, error) {
	if m.isClosed() {
		return nil, ErrManagerClosed
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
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
	case KindNodePair:
		return m.handleIncomingNodePair(ctx, id, raw, via)
	case KindDevicePing, KindDeviceMessage, KindDeviceFileMessage:
		return m.handleIncomingDevicePacket(ctx, id, peek.FromDeviceID, raw, via)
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
		req, derr := decodeAndBindIncomingMessage(ctx, opened, KindFileMessage, via)
		if derr != nil {
			return nil, derr
		}
		dedupKey := incomingPacketDedupKey(friend.DeviceID, "", req.ReqID, raw)
		return m.runDeduped(ctx, dedupKey, func() ([]byte, error) {
			return m.processIncomingMessage(ctx, id, friend, expectedPub, req, via)
		})

	case KindDirectChat, KindDirectFileChat:
		req, derr := decodeAndBindIncomingMessage(ctx, opened, KindDirectFileChat, via)
		if derr != nil {
			return nil, derr
		}
		dedupKey := incomingPacketDedupKey(friend.DeviceID, "dc", req.ReqID, raw)
		return m.runDeduped(ctx, dedupKey, func() ([]byte, error) {
			return m.processIncomingDirectChat(ctx, id, friend, expectedPub, req, via)
		})

	case KindGroupFilePush:
		return m.handleIncomingGroupFilePush(ctx, id, friend, expectedPub, opened, via)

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
	friend, err := m.prepareIncomingFriendPayload(friend, req)
	if err != nil {
		return nil, err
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
	localTopicID, localAgentID, err := m.finishIncomingDelivery(ctx, res, targetCatID)
	if err != nil {
		return nil, err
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
	m.saveIncomingThreadRoute(req.ThreadID, friend.DeviceID, localTopicID, localAgentID, fromCatClean, matched, matchedDirectHuman)
	return m.sealIncomingMessageAck(ctx, id, friend, expectedPub, req.ReqID, targetCatName, via)
}
