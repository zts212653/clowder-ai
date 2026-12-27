package friends

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// SendDeviceMessage delivers a same-sovereignty text and/or encrypted-file message to another of the user's computers.
func (m *Manager) SendDeviceMessage(ctx context.Context, req DeviceSendRequest) (DeviceSendResult, error) {
	if err := m.checkDeviceAccess(); err != nil {
		return DeviceSendResult{}, err
	}
	id, err := m.identity()
	if err != nil {
		return DeviceSendResult{}, err
	}
	text := strings.TrimSpace(req.Text)
	filePaths := cleanFilePaths(req.FilePaths)
	if text == "" && len(filePaths) == 0 {
		return DeviceSendResult{}, errors.New("消息内容和附件不能同时为空")
	}
	if len(filePaths) > MaxFriendFilesPerMessage {
		return DeviceSendResult{}, ErrTooManyFriendFiles
	}
	node, err := m.resolveSendDevice(req)
	if err != nil {
		return DeviceSendResult{}, err
	}
	peerPubRaw, err := relay.DecodeB64U(node.SignPub)
	if err != nil {
		return DeviceSendResult{}, err
	}
	myCats, _ := m.LocalAllCats(ctx)
	threadID, origin, err := m.resolveDeviceOutgoingThread(node.DeviceID, req)
	if err != nil {
		return DeviceSendResult{}, err
	}

	sendFailure := func(ferr error) (DeviceSendResult, error) {
		if errors.Is(ferr, ErrFriendOffline) || errors.Is(ferr, ErrDeviceOffline) {
			m.recordLiveState(node.DeviceID, ViaOffline, 0, "", false)
			m.notifyDevicesUpdated()
			return DeviceSendResult{
				Delivered:  false,
				Offline:    true,
				DeviceID:   node.DeviceID,
				DeviceName: node.Name,
				TargetCat:  strings.TrimSpace(req.TargetCat),
				ThreadID:   threadID,
				Via:        ViaOffline,
				Error:      fmt.Sprintf("%s 当前离线，消息未送达", node.Name),
			}, ErrDeviceOffline
		}
		return DeviceSendResult{}, ferr
	}

	reqID, err := newReqID("dm_")
	if err != nil {
		return DeviceSendResult{}, err
	}
	var verifiedAck messageAckPayload
	verifyResp := makeMessageAckVerifier(id, peerPubRaw, reqID, &verifiedAck)

	if len(filePaths) > 0 {
		delivered, ferr := m.deliverEncryptedPeerFiles(
			ctx, id, node.DeviceID, candidateNodeLANAddrs(node),
			filePaths, req.FileNames, nil,
			func(refs []PeerFileRef) ([]byte, error) {
				return m.sealOutgoingDevicePacket(reqID, myCats, id, node.DeviceID, peerPubRaw, req, text, refs, threadID)
			},
			verifyResp,
		)
		if ferr != nil {
			return sendFailure(ferr)
		}
		res := m.finalizeOutgoingDeviceSend(node, req, threadID, origin, verifiedAck, delivered.via, delivered.latency, delivered.activeAddr)
		res.Files = delivered.files
		return res, nil
	}

	packet, err := m.sealOutgoingDevicePacket(reqID, myCats, id, node.DeviceID, peerPubRaw, req, text, nil, threadID)
	if err != nil {
		return DeviceSendResult{}, err
	}
	lanAddrs := candidateNodeLANAddrs(node)
	_, via, latency, activeAddr, err := m.dispatchPacket(ctx, node.DeviceID, lanAddrs, packet, true, verifyResp)
	if err != nil && errors.Is(err, ErrFriendOffline) && m.canRetryRelayDelivery() {
		if serr := sleepWithContext(ctx, m.sendRetryDelay()); serr != nil {
			return DeviceSendResult{}, serr
		}
		_, via, latency, activeAddr, err = m.dispatchPacket(ctx, node.DeviceID, lanAddrs, packet, true, verifyResp)
	}
	if err != nil {
		return sendFailure(err)
	}
	return m.finalizeOutgoingDeviceSend(node, req, threadID, origin, verifiedAck, via, latency, activeAddr), nil
}

func (m *Manager) resolveSendDevice(req DeviceSendRequest) (relay.OwnedNode, error) {
	if id := strings.TrimSpace(req.DeviceID); id != "" {
		if n, ok := m.relayMgr.GetNode(id); ok {
			return n, nil
		}
		return relay.OwnedNode{}, fmt.Errorf("%w: %s", relay.ErrNodeNotFound, id)
	}
	n, err := m.ResolveOwnedNode(req.DeviceQuery)
	if err != nil {
		if errors.Is(err, relay.ErrNodeNotFound) {
			return relay.OwnedNode{}, fmt.Errorf("%w: %s", relay.ErrNodeNotFound, req.DeviceQuery)
		}
		return relay.OwnedNode{}, err
	}
	return n, nil
}

func (m *Manager) resolveDeviceOutgoingThread(deviceID string, req DeviceSendRequest) (string, bool, error) {
	threadID := strings.TrimSpace(req.ThreadID)
	if threadID != "" && !IsSafeIdentifier(threadID) {
		return "", false, errors.New("无效的 threadId")
	}
	peerKey := deviceThreadPeerID(deviceID)
	origin := !req.IsDeviceTopic
	if threadID != "" {
		if existing, found := m.store.findThread(threadID); found && existing.FriendDeviceID == peerKey {
			origin = existing.Origin
		}
	} else if req.IsDeviceTopic && req.LocalTopicID != "" {
		if existing, found := m.store.findLatestThreadForTopic(req.LocalTopicID, peerKey); found && !existing.Origin {
			threadID = existing.ThreadID
			origin = false
		}
	}
	if threadID == "" {
		var err error
		threadID, err = newReqID("dt_")
		if err != nil {
			return "", false, err
		}
	}
	return threadID, origin, nil
}

func (m *Manager) sealOutgoingDevicePacket(
	reqID string,
	myCats []FriendCat,
	id *relay.IdentityKey,
	targetDeviceID string,
	peerPubRaw []byte,
	req DeviceSendRequest,
	text string,
	files []PeerFileRef,
	threadID string,
) ([]byte, error) {
	fromCat := resolveSenderCatName(req.LocalCatName, req.LocalAgentID, myCats)
	payloadBytes, err := json.Marshal(messagePayload{
		ReqID:          reqID,
		ThreadID:       threadID,
		Hop:            1,
		FromCatName:    sanitizeDisplayLabel(fromCat, 48),
		ToCatName:      sanitizeDisplayLabel(req.TargetCat, 48),
		Text:           text,
		Files:          files,
		SenderName:     m.relayMgr.Status().DeviceName,
		SenderLANAddrs: m.localLANAddrs(),
		SenderCats:     myCats,
	})
	if err != nil {
		return nil, err
	}
	kind := KindDeviceMessage
	if len(files) > 0 {
		kind = KindDeviceFileMessage
	}
	return SealPacket(id, targetDeviceID, peerPubRaw, kind, payloadBytes)
}

func (m *Manager) finalizeOutgoingDeviceSend(
	node relay.OwnedNode,
	req DeviceSendRequest,
	threadID string,
	origin bool,
	verifiedAck messageAckPayload,
	via TransportVia,
	latency time.Duration,
	activeAddr string,
) DeviceSendResult {
	targetCat := sanitizeDisplayLabel(verifiedAck.TargetCat, 48)
	if targetCat == "" {
		targetCat = strings.TrimSpace(req.TargetCat)
	}
	m.syncOwnedNodeMetadata(node, "", verifiedAck.LANAddrs, verifiedAck.Cats)

	if req.LocalTopicID != "" {
		_ = m.store.saveThread(ThreadRoute{
			ThreadID:       threadID,
			FriendDeviceID: deviceThreadPeerID(node.DeviceID),
			LocalTopicID:   req.LocalTopicID,
			LocalAgentID:   req.LocalAgentID,
			FriendCatName:  targetCat,
			Origin:         origin,
		})
	}
	m.recordLiveState(node.DeviceID, via, latency, activeAddr, via == ViaRelay)
	m.notifyDevicesUpdated()

	return DeviceSendResult{
		Delivered:  true,
		DeviceID:   node.DeviceID,
		DeviceName: node.Name,
		TargetCat:  targetCat,
		ThreadID:   threadID,
		Via:        via,
		LatencyMS:  latency.Milliseconds(),
	}
}

func (m *Manager) handleIncomingDevicePacket(ctx context.Context, id *relay.IdentityKey, fromDeviceID string, raw []byte, via TransportVia) ([]byte, error) {
	if err := m.checkDeviceAccess(); err != nil {
		return nil, err
	}
	// Strict trust-domain isolation: ONLY relay.json Nodes[] are accepted here, never friends.json.
	node, ok := m.relayMgr.GetNode(fromDeviceID)
	if !ok {
		return nil, ErrUnauthorizedPeer
	}
	expectedPub, err := relay.DecodeB64U(node.SignPub)
	if err != nil {
		return nil, ErrUnauthorizedPeer
	}
	opened, err := OpenPacket(id, raw, expectedPub)
	if err != nil {
		return nil, err
	}

	switch opened.Kind {
	case KindDevicePing:
		var req pingPayload
		if err := json.Unmarshal(opened.Plaintext, &req); err != nil {
			return nil, errors.New("invalid device_ping payload")
		}
		m.syncOwnedNodeMetadata(node, sanitizeDisplayLabel(req.DeviceName, 64), req.LANAddrs, req.Cats)
		m.recordLiveState(node.DeviceID, via, 0, "", via == ViaRelay)
		m.notifyDevicesUpdated()
		myCats, _ := m.LocalAllCats(ctx)
		repBytes, err := json.Marshal(pingPayload{
			ReqID:      req.ReqID,
			DeviceName: m.relayMgr.Status().DeviceName,
			LANAddrs:   m.localLANAddrs(),
			Cats:       myCats,
		})
		if err != nil {
			return nil, err
		}
		return SealPacket(id, node.DeviceID, expectedPub, KindReply, repBytes)

	case KindDeviceMessage, KindDeviceFileMessage:
		req, derr := decodeAndBindIncomingMessage(ctx, opened, KindDeviceFileMessage, via)
		if derr != nil {
			return nil, derr
		}
		dedupKey := "dev:" + node.DeviceID + ":"
		if req.ReqID != "" {
			dedupKey += req.ReqID
		} else {
			sum := sha256.Sum256(raw)
			dedupKey += "raw:" + hex.EncodeToString(sum[:])
		}
		return m.runDeduped(ctx, dedupKey, func() ([]byte, error) {
			return m.processIncomingDeviceMessage(ctx, id, node, expectedPub, req, via)
		})

	default:
		return nil, fmt.Errorf("unsupported device packet kind %q", opened.Kind)
	}
}

func (m *Manager) processIncomingDeviceMessage(
	ctx context.Context,
	id *relay.IdentityKey,
	node relay.OwnedNode,
	expectedPub []byte,
	req messagePayload,
	via TransportVia,
) ([]byte, error) {
	if strings.TrimSpace(req.Text) == "" && len(req.Files) == 0 {
		return nil, errors.New("empty incoming device message")
	}
	m.syncOwnedNodeMetadata(node, "", req.SenderLANAddrs, req.SenderCats)

	peerKey := deviceThreadPeerID(node.DeviceID)
	var matched *ThreadRoute
	if req.ThreadID != "" {
		if tr, found := m.store.findThread(req.ThreadID); found && tr.FriendDeviceID == peerKey {
			cp := tr
			matched = &cp
		}
	}
	targetCatID, targetCatName := m.resolveTargetCatForDevice(ctx, req.ToCatName, matched)
	if targetCatID == "" {
		return nil, errors.New("本机没有可调用的猫猫成员")
	}

	m.mu.RLock()
	handler := m.onDeviceMessage
	m.mu.RUnlock()
	if handler == nil && len(req.Files) > 0 {
		return nil, errors.New("device file receiver unavailable")
	}

	fromCatClean := sanitizeDisplayLabel(req.FromCatName, 48)
	var res IncomingResult
	if err := m.checkDeviceAccess(); err != nil {
		return nil, err
	}
	refreshed, exists := m.relayMgr.GetNode(node.DeviceID)
	if !exists || refreshed.SignPub != node.SignPub {
		return nil, ErrUnauthorizedPeer
	}
	if handler != nil {
		var herr error
		res, herr = handler(ctx, DeviceIncomingMessage{
			Node:          refreshed,
			FromCatName:   fromCatClean,
			TargetCatID:   targetCatID,
			TargetCatName: targetCatName,
			Text:          req.Text,
			Files:         req.Files,
			ThreadID:      req.ThreadID,
			Via:           via,
			MatchedRoute:  matched,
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
		targetCatName = res.TargetCat
	}
	m.saveIncomingThreadRoute(req.ThreadID, peerKey, localTopicID, localAgentID, fromCatClean, matched, false)

	m.recordLiveState(node.DeviceID, via, 0, "", via == ViaRelay)
	m.notifyDevicesUpdated()

	myCats, _ := m.LocalAllCats(ctx)
	ackBytes, err := json.Marshal(messageAckPayload{
		ReqID:     req.ReqID,
		Accepted:  true,
		TargetCat: targetCatName,
		LANAddrs:  m.localLANAddrs(),
		Cats:      myCats,
	})
	if err != nil {
		return nil, err
	}
	return SealPacket(id, node.DeviceID, expectedPub, KindReply, ackBytes)
}

func (m *Manager) resolveTargetCatForDevice(ctx context.Context, requestedCat string, matched *ThreadRoute) (string, string) {
	var agents []store.Agent
	if m.agentsFn != nil {
		if list, err := m.agentsFn(ctx); err == nil {
			agents = list
		}
	}
	callable := make([]store.Agent, 0, len(agents))
	for _, a := range agents {
		if a.IsCallable() {
			callable = append(callable, a)
		}
	}
	if len(callable) == 0 {
		return "", ""
	}
	displayName := func(a store.Agent) string {
		if s := strings.TrimSpace(a.DisplayName); s != "" {
			return s
		}
		if s := strings.TrimSpace(a.Name); s != "" {
			return s
		}
		return a.ID
	}
	want := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(requestedCat), "@"))
	if want != "" {
		for _, a := range callable {
			if strings.EqualFold(a.ID, want) || strings.EqualFold(a.DisplayName, want) || strings.EqualFold(a.Name, want) {
				return a.ID, displayName(a)
			}
		}
	}
	if matched != nil && strings.TrimSpace(matched.LocalAgentID) != "" {
		for _, a := range callable {
			if a.ID == matched.LocalAgentID {
				return a.ID, displayName(a)
			}
		}
	}
	return callable[0].ID, displayName(callable[0])
}
