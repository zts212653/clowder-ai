package friends

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// GetCard returns this host's permanent Friend ID (XXXX-XXXX-XXXX-XXXX) and permanent
// self-contained offline card (clowder-card://...), with QR SVGs for sharing.
// Opening or exporting the host's card activates cross-machine networking on demand so
// the returned offline card embeds the live LAN listener address and the relay stays ready.
func (m *Manager) GetCard(ctx context.Context) (FriendCard, error) {
	id, err := m.identity()
	if err != nil {
		return FriendCard{}, err
	}
	if err := m.Activate(); err != nil {
		return FriendCard{}, err
	}
	st := m.store.snapshot()
	cats, _ := m.LocalExposedCats(ctx)
	lanAddrs := m.localLANAddrs()
	relayURL := m.relayMgr.EffectiveRelayURL()

	devID := id.DeviceID()
	friendID := FormatFriendID(devID)
	cardCode, err := EncodePermanentCard(CardPayload{
		DeviceID: devID,
		SignPub:  relay.B64U(id.PublicBytes()),
		Name:     st.Profile.DisplayName,
		RelayURL: relayURL,
		LANAddrs: lanAddrs,
	})
	if err != nil {
		return FriendCard{}, err
	}

	mode := "id"
	primaryCode := friendID
	if relayURL == "" {
		mode = "card"
		primaryCode = cardCode
	}

	qrSVG, qrHasCenter, _ := relay.RenderRoundedQRSVG(primaryCode, mode == "id")
	cardQRSVG := qrSVG
	if mode == "id" {
		cardQRSVG, _, _ = relay.RenderRoundedQRSVG(cardCode, false)
	}
	if lanAddrs == nil {
		lanAddrs = []string{}
	}
	if cats == nil {
		cats = []FriendCat{}
	}

	m.reconcileRelayDemand()

	return FriendCard{
		FriendID:       friendID,
		DeviceID:       devID,
		Fingerprint:    relay.FormatFingerprint(devID),
		CardCode:       cardCode,
		Mode:           mode,
		QRSVG:          qrSVG,
		QRHasCenter:    qrHasCenter,
		CardQRSVG:      cardQRSVG,
		DisplayName:    st.Profile.DisplayName,
		Avatar:         st.Profile.Avatar,
		LANAddrs:       lanAddrs,
		RelayURL:       relayURL,
		ExposedCats:    cats,
		AcceptRequests: st.Profile.AcceptsRequests(),
	}, nil
}

func newReqID(prefix string) (string, error) {
	b, err := relay.RandomBytes(12)
	if err != nil {
		return "", err
	}
	return prefix + relay.B64U(b), nil
}

func (m *Manager) resolveCardTarget(ctx context.Context, id *relay.IdentityKey, rawInput string) (CardPayload, bool, error) {
	s := strings.TrimSpace(rawInput)
	if s == "" {
		return CardPayload{}, false, errors.New("请输入好友猫咖号或离线名片码")
	}
	kind, extracted, ok := ExtractFriendInput(s)
	if !ok {
		return CardPayload{}, false, errors.New("未能识别猫咖号或名片码（支持 XXXX-XXXX-XXXX-XXXX 或 clowder-card://…）")
	}
	if kind == FriendInputCard {
		card, err := ParsePermanentCard(extracted)
		return card, err == nil, err
	}

	targetDeviceID, _, ok := NormalizeFriendID(extracted)
	if !ok {
		return CardPayload{}, false, errors.New("猫咖号格式无效")
	}
	if targetDeviceID == id.DeviceID() {
		return CardPayload{}, false, ErrSelfFriend
	}
	if m.relayMgr == nil {
		return CardPayload{}, false, ErrRelayNotReady
	}
	effRelayURL := m.relayMgr.EffectiveRelayURL()
	if effRelayURL == "" && m.relayMgr.Policy().DisablePublicRelay {
		return CardPayload{}, false, errors.New("当前环境已禁用公网中继，无法通过猫咖号解析对方身份，请改用离线名片码（clowder-card://…）")
	}

	// If we already know this peer's verified public key (existing friend or pending request),
	// reuse it directly without an extra lookup round trip.
	if f, exists := m.store.getFriend(targetDeviceID); exists && strings.TrimSpace(f.SignPub) != "" {
		return CardPayload{
			DeviceID: f.DeviceID,
			SignPub:  f.SignPub,
			Name:     f.Name,
			RelayURL: f.RelayURL,
			LANAddrs: candidateLANAddrs(f),
		}, true, nil
	}
	if req, exists := m.store.getIncomingRequest(targetDeviceID); exists && strings.TrimSpace(req.SignPub) != "" {
		return CardPayload{
			DeviceID: req.DeviceID,
			SignPub:  req.SignPub,
			Name:     req.Name,
			RelayURL: req.RelayURL,
			LANAddrs: req.LANAddrs,
		}, true, nil
	}
	if req, exists := m.store.getOutgoingRequest(targetDeviceID); exists && strings.TrimSpace(req.SignPub) != "" {
		return CardPayload{
			DeviceID: req.DeviceID,
			SignPub:  req.SignPub,
			Name:     req.Name,
			RelayURL: req.RelayURL,
			LANAddrs: req.LANAddrs,
		}, true, nil
	}

	card, err := m.lookupPeerCardViaRelay(ctx, id, targetDeviceID)
	if err == nil {
		return card, true, nil
	}
	if !errors.Is(err, ErrFriendOffline) {
		return CardPayload{}, false, err
	}

	// Peer is currently offline: query the relay's self-certifying public key directory
	// (still locally verifying sha256(signPub)[:8] == targetDeviceID) so we can seal an
	// E2EE friend request into the relay mailbox without waiting for simultaneous online presence.
	if effRelayURL != "" {
		if entry, lerr := m.relayMgr.LookupPeerKey(ctx, targetDeviceID); lerr == nil {
			return CardPayload{
				DeviceID: targetDeviceID,
				SignPub:  entry.SignPub,
				Name:     sanitizeDisplayLabel(entry.DeviceName, 48),
				RelayURL: effRelayURL,
			}, true, nil
		}
	}

	// Peer has never connected to this relay (or relay is legacy/unreachable): fall back to
	// a local outgoing queue entry that automatically delivers once the peer comes online.
	return CardPayload{
		DeviceID: targetDeviceID,
		RelayURL: effRelayURL,
	}, false, nil
}

func (m *Manager) lookupPeerCardViaRelay(ctx context.Context, id *relay.IdentityKey, targetDeviceID string) (CardPayload, error) {
	nonceBytes, err := relay.RandomBytes(16)
	if err != nil {
		return CardPayload{}, err
	}
	nonce := relay.B64U(nonceBytes)
	reqPacket, err := SealCardLookup(id, targetDeviceID, KindCardLookup, nonce)
	if err != nil {
		return CardPayload{}, err
	}

	m.relayMgr.SetDemandPeerRelay(true)
	var peerPubRaw []byte
	verifyReply := func(respRaw []byte) error {
		_, pub, oerr := OpenCardLookup(id, respRaw, KindCardReply, targetDeviceID, nonce)
		if oerr != nil {
			return oerr
		}
		peerPubRaw = pub
		return nil
	}
	_, _, _, _, err = m.dispatchPacket(ctx, targetDeviceID, nil, reqPacket, true, verifyReply)
	if err != nil {
		return CardPayload{}, err
	}
	return CardPayload{
		DeviceID: targetDeviceID,
		SignPub:  relay.B64U(peerPubRaw),
		RelayURL: m.relayMgr.EffectiveRelayURL(),
	}, nil
}

// AddByInput sends a signed E2EE friend request to a peer identified by permanent Friend ID
// or permanent offline card. If the peer already requested us (or already has us as a friend),
// friendship is established immediately. If the peer is currently offline, the request is sealed
// into the relay's E2EE offline mailbox (when the peer's self-certifying public key is known) or
// queued locally to auto-deliver when the peer comes online.
func (m *Manager) AddByInput(ctx context.Context, rawInput, alias, note string) (AddFriendResult, error) {
	return m.AddByInputWithOptions(ctx, rawInput, alias, note, AddFriendOptions{})
}

// AddByInputWithOptions sends a signed E2EE friend request with optional origin metadata (such as plaza knocks).
func (m *Manager) AddByInputWithOptions(ctx context.Context, rawInput, alias, note string, opts AddFriendOptions) (AddFriendResult, error) {
	id, err := m.identity()
	if err != nil {
		return AddFriendResult{}, err
	}
	if kind, extracted, ok := ExtractFriendInput(strings.TrimSpace(rawInput)); ok {
		validTarget := false
		if kind == FriendInputID {
			if targetDevID, _, normOK := NormalizeFriendID(extracted); normOK && targetDevID != id.DeviceID() {
				validTarget = true
			}
		} else if kind == FriendInputCard {
			if parsed, perr := ParsePermanentCard(extracted); perr == nil && parsed.DeviceID != id.DeviceID() {
				validTarget = true
			}
		}
		if validTarget {
			if err := m.Activate(); err != nil {
				return AddFriendResult{}, err
			}
		}
	}
	card, hasPubKey, err := m.resolveCardTarget(ctx, id, rawInput)
	if err != nil {
		m.reconcileRelayDemand()
		return AddFriendResult{}, err
	}
	if card.DeviceID == id.DeviceID() {
		return AddFriendResult{}, ErrSelfFriend
	}

	cleanNote := sanitizeDisplayLabel(note, 120)
	cleanAlias := sanitizeDisplayLabel(alias, 48)
	cleanSource := NormalizeFriendSource(opts.Source)
	cleanSourceLabel := sanitizeDisplayLabel(opts.SourceLabel, 48)
	reqOpts := AddFriendOptions{Source: cleanSource, SourceLabel: cleanSourceLabel}

	// Mutual add shortcut: if this peer already sent us an incoming request, accept it immediately.
	// If the peer had already withdrawn that request while offline, AcceptRequest cleans up the stale
	// incoming record and returns ErrRequestCancelled, so fall through to send a fresh request.
	if _, hasIncoming := m.store.getIncomingRequest(card.DeviceID); hasIncoming {
		fv, _, aerr := m.AcceptRequest(ctx, card.DeviceID, alias)
		if aerr == nil {
			via := fv.Status
			if via == "" || via == ViaOffline {
				via = ViaRelay
			}
			return AddFriendResult{Status: "accepted", Friend: &fv, Via: via}, nil
		}
		if !errors.Is(aerr, ErrRequestCancelled) {
			return AddFriendResult{}, aerr
		}
	}

	if !hasPubKey {
		displayName := sanitizeDisplayLabel(card.Name, 48)
		if displayName == "" {
			displayName = FormatFriendID(card.DeviceID)
		}
		outReq := FriendRequest{
			DeviceID:    card.DeviceID,
			Name:        displayName,
			Alias:       cleanAlias,
			Note:        cleanNote,
			Source:      cleanSource,
			SourceLabel: cleanSourceLabel,
			RelayURL:    card.RelayURL,
			LANAddrs:    cleanAddrList(card.LANAddrs),
			Delivery:    RequestDeliveryLocal,
			RequestedAt: time.Now().UTC().Format(time.RFC3339),
		}
		if err := m.store.upsertOutgoingRequest(outReq); err != nil {
			return AddFriendResult{}, err
		}
		m.reconcileRelayDemand()
		m.reconcileLocalRetryLoop()
		m.notifyUpdated()
		rv := buildRequestView(outReq, true)
		return AddFriendResult{Status: "queued", Request: &rv, Via: ViaOffline}, nil
	}

	peerPubRaw, err := relay.DecodeB64U(card.SignPub)
	if err != nil {
		return AddFriendResult{}, err
	}

	m.relayMgr.SetDemandPeerRelay(true)
	reqID, resp, packet, via, latency, activeAddr, err := m.sendFriendRequestPacket(ctx, id, card, peerPubRaw, cleanNote, reqOpts)
	if err != nil {
		if errors.Is(err, ErrFriendOffline) {
			displayName := sanitizeDisplayLabel(card.Name, 48)
			if displayName == "" {
				displayName = FormatFriendID(card.DeviceID)
			}
			delivery := RequestDeliveryLocal
			resultVia := ViaOffline
			if m.enqueueMailboxPacket(ctx, card.DeviceID, KindFriendRequest, packet) {
				delivery = RequestDeliveryMailbox
				resultVia = ViaRelay
			}
			outReq := FriendRequest{
				ReqID:       reqID,
				DeviceID:    card.DeviceID,
				SignPub:     card.SignPub,
				Name:        displayName,
				Alias:       cleanAlias,
				Note:        cleanNote,
				Source:      cleanSource,
				SourceLabel: cleanSourceLabel,
				RelayURL:    card.RelayURL,
				LANAddrs:    cleanAddrList(card.LANAddrs),
				Delivery:    delivery,
				RequestedAt: time.Now().UTC().Format(time.RFC3339),
			}
			if err := m.store.upsertOutgoingRequest(outReq); err != nil {
				return AddFriendResult{}, err
			}
			m.reconcileRelayDemand()
			m.reconcileLocalRetryLoop()
			m.notifyUpdated()
			rv := buildRequestView(outReq, true)
			return AddFriendResult{Status: "queued", Request: &rv, Via: resultVia}, nil
		}
		m.reconcileRelayDemand()
		return AddFriendResult{}, err
	}

	if resp.Status == "accepted" {
		existing, wasFriend := m.store.getFriend(card.DeviceID)
		friend := buildFriendFromCardResp(card, resp, cleanAlias, m.relayMgr.EffectiveRelayURL())
		friend.Source = cleanSource
		friend.SourceLabel = cleanSourceLabel
		friend.SourceNote = cleanNote
		if err := m.store.upsertFriend(friend); err != nil {
			return AddFriendResult{}, err
		}
		if wasFriend && cleanAlias != "" && cleanAlias != existing.Name {
			if _, _, err := m.store.updateFriendMeta(card.DeviceID, &cleanAlias, nil, nil, nil, nil, nil, nil); err != nil {
				return AddFriendResult{}, err
			}
			friend.Name = cleanAlias
		} else if wasFriend && strings.TrimSpace(existing.Name) != "" {
			friend.Name = existing.Name
		}
		_, _, _ = m.store.removeOutgoingRequest(card.DeviceID)
		_, _, _ = m.store.removeIncomingRequest(card.DeviceID)
		m.recordLiveState(card.DeviceID, via, latency, activeAddr, via == ViaRelay)
		m.reconcileRelayDemand()
		m.reconcileLocalRetryLoop()
		m.notifyUpdated()

		snap := m.Snapshot(ctx)
		for i := range snap.Friends {
			if snap.Friends[i].DeviceID == card.DeviceID {
				fv := snap.Friends[i]
				return AddFriendResult{Status: "accepted", Friend: &fv, Via: via}, nil
			}
		}
		fv := FriendView{DeviceID: card.DeviceID, FriendID: FormatFriendID(card.DeviceID), Name: friend.Name, Status: via}
		return AddFriendResult{Status: "accepted", Friend: &fv, Via: via}, nil
	}

	displayName := sanitizeDisplayLabel(resp.Name, 48)
	if displayName == "" {
		displayName = sanitizeDisplayLabel(card.Name, 48)
	}
	if displayName == "" {
		displayName = FormatFriendID(card.DeviceID)
	}
	outReq := FriendRequest{
		ReqID:       reqID,
		DeviceID:    card.DeviceID,
		SignPub:     card.SignPub,
		Name:        displayName,
		DeviceName:  sanitizeDisplayLabel(resp.DeviceName, 64),
		Alias:       cleanAlias,
		Note:        cleanNote,
		Source:      cleanSource,
		SourceLabel: cleanSourceLabel,
		RelayURL:    card.RelayURL,
		LANAddrs:    cleanAddrList(card.LANAddrs),
		Delivery:    RequestDeliveryDelivered,
		RequestedAt: time.Now().UTC().Format(time.RFC3339),
	}
	if err := m.store.upsertOutgoingRequest(outReq); err != nil {
		return AddFriendResult{}, err
	}
	m.reconcileRelayDemand()
	m.reconcileLocalRetryLoop()
	m.notifyUpdated()

	rv := buildRequestView(outReq, true)
	return AddFriendResult{Status: "pending", Request: &rv, Via: via}, nil
}

func (m *Manager) sendFriendRequestPacket(
	ctx context.Context,
	id *relay.IdentityKey,
	card CardPayload,
	peerPubRaw []byte,
	note string,
	opts AddFriendOptions,
) (string, friendRequestRespPayload, []byte, TransportVia, time.Duration, string, error) {
	reqID, err := newReqID("fr_")
	if err != nil {
		return "", friendRequestRespPayload{}, nil, ViaOffline, 0, "", err
	}
	st := m.store.snapshot()
	myCats, _ := m.LocalExposedCats(ctx)
	reqBody, err := json.Marshal(friendRequestPayload{
		ReqID:       reqID,
		Name:        st.Profile.DisplayName,
		Avatar:      st.Profile.Avatar,
		DeviceName:  m.relayMgr.Status().DeviceName,
		Note:        note,
		Source:      NormalizeFriendSource(opts.Source),
		SourceLabel: sanitizeDisplayLabel(opts.SourceLabel, 48),
		RelayURL:    m.relayMgr.EffectiveRelayURL(),
		LANAddrs:    m.localLANAddrs(),
		Cats:        myCats,
	})
	if err != nil {
		return "", friendRequestRespPayload{}, nil, ViaOffline, 0, "", err
	}
	packet, err := SealPacket(id, card.DeviceID, peerPubRaw, KindFriendRequest, reqBody)
	if err != nil {
		return "", friendRequestRespPayload{}, nil, ViaOffline, 0, "", err
	}

	var verifiedResp friendRequestRespPayload
	verifyResp := func(respRaw []byte) error {
		opened, oerr := OpenPacket(id, respRaw, peerPubRaw)
		if oerr != nil || opened.Kind != KindReply {
			return ErrInvalidReply
		}
		var r friendRequestRespPayload
		if err := json.Unmarshal(opened.Plaintext, &r); err != nil || r.ReqID != reqID {
			return ErrInvalidReply
		}
		if r.Status != "pending" && r.Status != "accepted" {
			return ErrInvalidReply
		}
		verifiedResp = r
		return nil
	}

	_, via, latency, activeAddr, err := m.dispatchPacket(ctx, card.DeviceID, card.LANAddrs, packet, true, verifyResp)
	return reqID, verifiedResp, packet, via, latency, activeAddr, err
}

func buildFriendFromCardResp(card CardPayload, resp friendRequestRespPayload, alias, fallbackRelayURL string) Friend {
	displayName := sanitizeDisplayLabel(alias, 48)
	if displayName == "" {
		displayName = sanitizeDisplayLabel(resp.Name, 48)
	}
	if displayName == "" {
		displayName = sanitizeDisplayLabel(card.Name, 48)
	}
	if displayName == "" {
		displayName = "猫咖好友"
	}
	lanAddrs := cleanAddrList(append(append([]string(nil), resp.LANAddrs...), card.LANAddrs...))
	relayURL := relay.NormalizeRelayHTTPBase(resp.RelayURL)
	if relayURL == "" {
		relayURL = card.RelayURL
	}
	if relayURL == "" {
		relayURL = fallbackRelayURL
	}
	return Friend{
		DeviceID:   card.DeviceID,
		SignPub:    card.SignPub,
		Name:       displayName,
		Avatar:     store.SanitizeUserAvatarLenient(resp.Avatar),
		DeviceName: sanitizeDisplayLabel(resp.DeviceName, 64),
		RelayURL:   relayURL,
		LANAddrs:   lanAddrs,
		Cats:       sanitizeFriendCats(resp.Cats),
		AddedAt:    time.Now().UTC().Format(time.RFC3339),
	}
}

func isPeerRejectedAccept(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, ErrUnauthorizedPeer) {
		return true
	}
	var httpErr *lanHTTPError
	if errors.As(err, &httpErr) {
		return httpErr.isClowder && httpErr.status == http.StatusForbidden &&
			strings.EqualFold(strings.TrimSpace(httpErr.msg), ErrUnauthorizedPeer.Error())
	}
	return strings.EqualFold(strings.TrimSpace(err.Error()), ErrUnauthorizedPeer.Error())
}

// AcceptRequest approves a pending incoming friend request, promotes the peer to Friends,
// and pushes a signed E2EE acceptance notification. If the peer is online and explicitly
// rejects the accept packet (e.g. because they already cancelled the request), no one-way
// friend record is created and the stale incoming request is removed.
func (m *Manager) AcceptRequest(ctx context.Context, query, alias string) (FriendView, bool, error) {
	id, err := m.identity()
	if err != nil {
		return FriendView{}, false, err
	}
	req, err := m.store.findIncomingRequest(query)
	if err != nil {
		return FriendView{}, false, err
	}
	_ = m.Activate()
	peerPubRaw, err := relay.DecodeB64U(req.SignPub)
	if err != nil {
		return FriendView{}, false, err
	}

	displayName := sanitizeDisplayLabel(alias, 48)
	if displayName == "" {
		displayName = sanitizeDisplayLabel(req.Name, 48)
	}
	if displayName == "" {
		displayName = "猫咖好友"
	}
	relayURL := relay.NormalizeRelayHTTPBase(req.RelayURL)
	if relayURL == "" && m.relayMgr != nil {
		relayURL = m.relayMgr.EffectiveRelayURL()
	}

	incomingWake := IncomingCatWakeAuto
	if NormalizeFriendSource(req.Source) == FriendSourcePlaza {
		incomingWake = IncomingCatWakeManual
	}
	friend := Friend{
		DeviceID:        req.DeviceID,
		SignPub:         req.SignPub,
		Name:            displayName,
		Avatar:          store.SanitizeUserAvatarLenient(req.Avatar),
		DeviceName:      sanitizeDisplayLabel(req.DeviceName, 64),
		RelayURL:        relayURL,
		LANAddrs:        cleanAddrList(req.LANAddrs),
		Cats:            sanitizeFriendCats(req.Cats),
		AddedAt:         time.Now().UTC().Format(time.RFC3339),
		IncomingCatWake: incomingWake,
		Source:          NormalizeFriendSource(req.Source),
		SourceLabel:     sanitizeDisplayLabel(req.SourceLabel, 48),
		SourceNote:      sanitizeDisplayLabel(req.Note, 120),
	}

	// Notify the requester before persisting locally so an online rejection (cancelled request)
	// prevents creating an unwanted one-way friend, while offline peers still allow offline accept.
	synced := false
	var syncVia TransportVia
	var syncLatency time.Duration
	var syncAddr string
	if reqID, packet, serr := m.sealFriendAcceptPacket(ctx, id, req.DeviceID, peerPubRaw); serr == nil {
		verifyAck := func(respRaw []byte) error {
			opened, oerr := OpenPacket(id, respRaw, peerPubRaw)
			if oerr != nil || opened.Kind != KindReply {
				return ErrInvalidReply
			}
			var ack friendAcceptAckPayload
			if err := json.Unmarshal(opened.Plaintext, &ack); err != nil || ack.ReqID != reqID || !ack.Accepted {
				return ErrInvalidReply
			}
			return nil
		}
		_, via, latency, activeAddr, derr := m.dispatchPacket(ctx, req.DeviceID, req.LANAddrs, packet, false, verifyAck)
		if derr == nil {
			synced = true
			syncVia = via
			syncLatency = latency
			syncAddr = activeAddr
		} else if isPeerRejectedAccept(derr) {
			_, _, _ = m.store.removeIncomingRequest(req.DeviceID)
			m.reconcileRelayDemand()
			m.notifyUpdated()
			return FriendView{}, false, ErrRequestCancelled
		} else {
			// Peer is offline: also deposit the E2EE accept packet into the relay mailbox
			// so they receive it as soon as they reconnect even if we go offline later.
			_ = m.enqueueMailboxPacket(ctx, req.DeviceID, KindFriendAccept, packet)
		}
	}

	// Guard against a concurrent KindFriendCancel arriving while our accept packet was in flight
	// and the peer appeared offline.
	if !synced {
		_, stillPending := m.store.getIncomingRequest(req.DeviceID)
		_, alreadyFriend := m.store.getFriend(req.DeviceID)
		if !stillPending && !alreadyFriend {
			return FriendView{}, false, ErrRequestCancelled
		}
	}

	existing, wasFriend := m.store.getFriend(req.DeviceID)
	cleanAlias := sanitizeDisplayLabel(alias, 48)
	if err := m.store.upsertFriend(friend); err != nil {
		return FriendView{}, false, err
	}
	if wasFriend && cleanAlias != "" && cleanAlias != existing.Name {
		if _, _, err := m.store.updateFriendMeta(req.DeviceID, &cleanAlias, nil, nil, nil, nil, nil, nil); err != nil {
			return FriendView{}, false, err
		}
		friend.Name = cleanAlias
	} else if wasFriend && strings.TrimSpace(existing.Name) != "" {
		friend.Name = existing.Name
	}
	_, _, _ = m.store.removeIncomingRequest(req.DeviceID)
	_, _, _ = m.store.removeOutgoingRequest(req.DeviceID)
	m.reconcileRelayDemand()
	if synced {
		m.recordLiveState(req.DeviceID, syncVia, syncLatency, syncAddr, syncVia == ViaRelay)
	}

	m.notifyUpdated()
	snap := m.Snapshot(ctx)
	for _, fv := range snap.Friends {
		if fv.DeviceID == req.DeviceID {
			return fv, synced, nil
		}
	}
	return FriendView{DeviceID: req.DeviceID, FriendID: FormatFriendID(req.DeviceID), Name: friend.Name, Status: ViaOffline}, synced, nil
}

// RejectRequest declines and removes a pending incoming friend request and best-effort notifies the requester.
func (m *Manager) RejectRequest(ctx context.Context, query string) (SnapshotView, error) {
	req, err := m.store.findIncomingRequest(query)
	if err != nil {
		return SnapshotView{}, err
	}
	if _, _, err := m.store.removeIncomingRequest(req.DeviceID); err != nil {
		return SnapshotView{}, err
	}
	m.reconcileRelayDemand()

	// Best-effort notify peer asynchronously so their pending UI clears if online.
	if id, err := m.identity(); err == nil {
		if peerPubRaw, perr := relay.DecodeB64U(req.SignPub); perr == nil {
			if reqID, rerr := newReqID("fj_"); rerr == nil {
				if body, merr := json.Marshal(friendRejectPayload{
					ReqID:       reqID,
					TargetReqID: strings.TrimSpace(req.ReqID),
				}); merr == nil {
					if packet, serr := SealPacket(id, req.DeviceID, peerPubRaw, KindFriendReject, body); serr == nil {
						targetID, pkt, lanAddrs := req.DeviceID, packet, append([]string(nil), req.LANAddrs...)
						m.bg.goRun(func(bgCtx context.Context) {
							nctx, cancel := context.WithTimeout(bgCtx, 4*time.Second)
							defer cancel()
							if _, _, _, _, derr := m.dispatchPacket(nctx, targetID, lanAddrs, pkt, false, nil); derr != nil && bgCtx.Err() == nil {
								_ = m.enqueueMailboxPacket(nctx, targetID, KindFriendReject, pkt)
							}
						})
					}
				}
			}
		}
	}

	snap := m.Snapshot(ctx)
	m.notifyUpdated()
	return snap, nil
}

// CancelRequest withdraws a pending outgoing request (and best-effort notifies the peer),
// or declines a matching incoming request.
func (m *Manager) CancelRequest(ctx context.Context, query string) (SnapshotView, error) {
	req, err := m.store.findOutgoingRequest(query)
	if err == nil {
		if _, _, err := m.store.removeOutgoingRequest(req.DeviceID); err != nil {
			return SnapshotView{}, err
		}
		m.reconcileLocalRetryLoop()
		// Best-effort notify peer asynchronously so their pending incoming request (or relay mailbox entry) clears.
		dispatched := false
		if strings.TrimSpace(req.SignPub) != "" {
			if id, err := m.identity(); err == nil {
				if peerPubRaw, perr := relay.DecodeB64U(req.SignPub); perr == nil {
					if reqID, rerr := newReqID("fc_"); rerr == nil {
						if body, merr := json.Marshal(friendCancelPayload{
							ReqID:       reqID,
							TargetReqID: strings.TrimSpace(req.ReqID),
						}); merr == nil {
							if packet, serr := SealPacket(id, req.DeviceID, peerPubRaw, KindFriendCancel, body); serr == nil {
								targetID, pkt, lanAddrs := req.DeviceID, packet, append([]string(nil), req.LANAddrs...)
								dispatched = m.bg.goRun(func(bgCtx context.Context) {
									defer m.reconcileRelayDemand()
									nctx, cancel := context.WithTimeout(bgCtx, 4*time.Second)
									defer cancel()
									if _, _, _, _, derr := m.dispatchPacket(nctx, targetID, lanAddrs, pkt, false, nil); derr != nil && bgCtx.Err() == nil {
										_ = m.enqueueMailboxPacket(nctx, targetID, KindFriendCancel, pkt)
									}
								})
							}
						}
					}
				}
			}
		}
		if !dispatched {
			m.reconcileRelayDemand()
		}

		snap := m.Snapshot(ctx)
		m.notifyUpdated()
		return snap, nil
	}
	if !errors.Is(err, ErrRequestNotFound) {
		return SnapshotView{}, err
	}
	inReq, err := m.store.findIncomingRequest(query)
	if err != nil {
		return SnapshotView{}, err
	}
	return m.RejectRequest(ctx, inReq.DeviceID)
}

func (m *Manager) sealFriendAcceptPacket(ctx context.Context, id *relay.IdentityKey, targetDeviceID string, peerPubRaw []byte) (string, []byte, error) {
	reqID, err := newReqID("fa_")
	if err != nil {
		return "", nil, err
	}
	st := m.store.snapshot()
	myCats, _ := m.LocalExposedCats(ctx)
	body, err := json.Marshal(friendAcceptPayload{
		ReqID:      reqID,
		Name:       st.Profile.DisplayName,
		Avatar:     st.Profile.Avatar,
		DeviceName: m.relayMgr.Status().DeviceName,
		RelayURL:   m.relayMgr.EffectiveRelayURL(),
		LANAddrs:   m.localLANAddrs(),
		Cats:       myCats,
	})
	if err != nil {
		return "", nil, err
	}
	packet, err := SealPacket(id, targetDeviceID, peerPubRaw, KindFriendAccept, body)
	if err != nil {
		return "", nil, err
	}
	return reqID, packet, nil
}
