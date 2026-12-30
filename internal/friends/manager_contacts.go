package friends

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

// FriendFieldsPatch selectively updates a friend's local metadata, privacy policy, and mute state.
type FriendFieldsPatch struct {
	Name            *string
	ManualLANAddrs  *[]string
	ReplyPolicy     *string
	ShareNote       *string
	ExposedCatIDs   *[]string
	Muted           *bool
	IncomingCatWake *string
}

// UpdateFriendFields validates and updates a friend's local metadata and privacy
// policy in one atomic write and one update broadcast.
func (m *Manager) UpdateFriendFields(ctx context.Context, deviceID string, name *string, manualLANAddrs *[]string, replyPolicy, shareNote *string, exposedCatIDs *[]string) (SnapshotView, error) {
	return m.UpdateFriend(ctx, deviceID, FriendFieldsPatch{
		Name:           name,
		ManualLANAddrs: manualLANAddrs,
		ReplyPolicy:    replyPolicy,
		ShareNote:      shareNote,
		ExposedCatIDs:  exposedCatIDs,
	})
}

// UpdateFriend validates and applies patch atomically in a single write and broadcast.
func (m *Manager) UpdateFriend(ctx context.Context, deviceID string, patch FriendFieldsPatch) (SnapshotView, error) {
	name, manualLANAddrs, replyPolicy, shareNote, exposedCatIDs, muted, incomingCatWake :=
		patch.Name, patch.ManualLANAddrs, patch.ReplyPolicy, patch.ShareNote, patch.ExposedCatIDs, patch.Muted, patch.IncomingCatWake
	cleanID := strings.TrimSpace(deviceID)
	if _, ok := m.store.getFriend(cleanID); !ok {
		return SnapshotView{}, ErrFriendNotFound
	}

	var cleanName *string
	if name != nil {
		v := sanitizeDisplayLabel(*name, 48)
		cleanName = &v
	}

	if replyPolicy != nil && *replyPolicy != ReplyPolicyAuto && *replyPolicy != ReplyPolicyAskBeforeSend {
		return SnapshotView{}, fmt.Errorf("invalid replyPolicy %q", *replyPolicy)
	}
	if incomingCatWake != nil && *incomingCatWake != IncomingCatWakeAuto && *incomingCatWake != IncomingCatWakeManual {
		return SnapshotView{}, fmt.Errorf("invalid incomingCatWake %q", *incomingCatWake)
	}
	var nextNote *string
	if shareNote != nil {
		v, err := NormalizeShareNote(*shareNote)
		if err != nil {
			return SnapshotView{}, err
		}
		nextNote = &v
	}

	var nextExposed *[]string
	if exposedCatIDs != nil {
		global, _ := m.LocalExposedCats(ctx)
		allowed := make(map[string]bool, len(global))
		for _, c := range global {
			allowed[c.ID] = true
		}
		clean := make([]string, 0, len(*exposedCatIDs))
		seen := make(map[string]bool, len(*exposedCatIDs))
		for _, raw := range *exposedCatIDs {
			id := strings.TrimSpace(raw)
			if id == "" {
				continue
			}
			if !allowed[id] {
				return SnapshotView{}, fmt.Errorf("开放猫 %q 不在全局开放名单中", id)
			}
			if seen[id] {
				continue
			}
			seen[id] = true
			clean = append(clean, id)
		}
		if len(clean) == 0 {
			clean = nil // empty override inherits the global exposed list
		}
		nextExposed = &clean
	}

	_, ok, err := m.store.updateFriendMeta(cleanID, cleanName, manualLANAddrs, replyPolicy, nextNote, nextExposed, muted, incomingCatWake)
	if err != nil {
		return SnapshotView{}, err
	}
	if !ok {
		return SnapshotView{}, ErrFriendNotFound
	}
	snap := m.Snapshot(ctx)
	m.notifyUpdated()
	return snap, nil
}

// SetFriendMuted updates only a friend's muted preference if it differs from the current state.
// Returns changed=true when a write & broadcast occurred.
func (m *Manager) SetFriendMuted(ctx context.Context, deviceID string, muted bool) (bool, error) {
	cleanID := strings.TrimSpace(deviceID)
	existing, ok := m.store.getFriend(cleanID)
	if !ok || existing.Muted == muted {
		return false, nil
	}
	if _, found, err := m.store.updateFriendMeta(cleanID, nil, nil, nil, nil, nil, &muted, nil); err != nil || !found {
		return false, err
	}
	m.notifyUpdated()
	return true, nil
}

// RemoveFriend removes a friend locally, immediately invalidating their public key for future packets.
func (m *Manager) RemoveFriend(ctx context.Context, deviceID string) (SnapshotView, error) {
	removed, err := m.store.removeFriend(deviceID)
	if err != nil {
		return SnapshotView{}, err
	}
	if !removed {
		return SnapshotView{}, ErrFriendNotFound
	}
	m.mu.Lock()
	delete(m.live, deviceID)
	m.mu.Unlock()
	m.reconcileRelayDemand()
	snap := m.Snapshot(ctx)
	m.notifyUpdated()
	return snap, nil
}

// Probe actively checks the best reachable route (LAN direct first when enabled, blind relay fallback)
// and refreshes the friend's exposed cats and LAN addresses.
func (m *Manager) Probe(ctx context.Context, query string) (FriendView, error) {
	id, err := m.identity()
	if err != nil {
		return FriendView{}, err
	}
	f, err := m.store.findFriendErr(query)
	if err != nil {
		return FriendView{}, err
	}
	peerPubRaw, err := relay.DecodeB64U(f.SignPub)
	if err != nil {
		return FriendView{}, err
	}
	m.clearLANCooldown(f.DeviceID)
	verifiedRep, via, latency, activeAddr, err := m.sendPingPacket(ctx, id, f.DeviceID, peerPubRaw, candidateLANAddrs(f))
	if err != nil {
		if errors.Is(err, ErrFriendOffline) {
			m.recordLiveState(f.DeviceID, ViaOffline, 0, "", false)
			m.notifyUpdated()
			snap := m.Snapshot(ctx)
			for _, fv := range snap.Friends {
				if fv.DeviceID == f.DeviceID {
					return fv, nil
				}
			}
		}
		return FriendView{}, err
	}

	_ = m.store.syncPeerInfo(f.DeviceID, sanitizeDisplayLabel(verifiedRep.DeviceName, 64), verifiedRep.Avatar, verifiedRep.LANAddrs, sanitizeFriendCats(verifiedRep.Cats), false)
	m.recordLiveState(f.DeviceID, via, latency, activeAddr, via == ViaRelay)
	m.notifyUpdated()

	snap := m.Snapshot(ctx)
	for _, fv := range snap.Friends {
		if fv.DeviceID == f.DeviceID {
			return fv, nil
		}
	}
	return FriendView{}, ErrFriendNotFound
}

func (m *Manager) sendPingPacket(ctx context.Context, id *relay.IdentityKey, targetDeviceID string, peerPubRaw []byte, lanAddrs []string) (pingPayload, TransportVia, time.Duration, string, error) {
	reqID, err := newReqID("pg_")
	if err != nil {
		return pingPayload{}, ViaOffline, 0, "", err
	}
	st := m.store.snapshot()
	myCats, _ := m.ExposedCatsForFriend(ctx, targetDeviceID)
	body, err := json.Marshal(pingPayload{
		ReqID:      reqID,
		Name:       st.Profile.DisplayName,
		Avatar:     st.Profile.Avatar,
		DeviceName: m.relayMgr.Status().DeviceName,
		LANAddrs:   m.localLANAddrs(),
		Cats:       myCats,
	})
	if err != nil {
		return pingPayload{}, ViaOffline, 0, "", err
	}
	packet, err := SealPacket(id, targetDeviceID, peerPubRaw, KindPing, body)
	if err != nil {
		return pingPayload{}, ViaOffline, 0, "", err
	}

	var verifiedRep pingPayload
	verifyResp := func(respRaw []byte) error {
		opened, oerr := OpenPacket(id, respRaw, peerPubRaw)
		if oerr != nil || opened.Kind != KindReply {
			return ErrInvalidReply
		}
		var rep pingPayload
		if err := json.Unmarshal(opened.Plaintext, &rep); err != nil || rep.ReqID != reqID {
			return ErrInvalidReply
		}
		verifiedRep = rep
		return nil
	}

	_, via, latency, activeAddr, err := m.dispatchPacket(ctx, targetDeviceID, lanAddrs, packet, false, verifyResp)
	return verifiedRep, via, latency, activeAddr, err
}

// FriendsWithPubKeys returns a copy of all locally trusted friends including their P-256 SignPub keys
// (used internally by cat groups to seal E2EE invites for offline or online friends).
func (m *Manager) FriendsWithPubKeys() []Friend {
	st := m.store.snapshot()
	out := make([]Friend, len(st.Friends))
	copy(out, st.Friends)
	return out
}

func buildRequestView(r FriendRequest, outgoing bool) FriendRequestView {
	cats := r.Cats
	if cats == nil {
		cats = []FriendCat{}
	}
	delivery := ""
	if outgoing {
		delivery = EffectiveRequestDelivery(r.Delivery)
	}
	return FriendRequestView{
		DeviceID:    r.DeviceID,
		FriendID:    FormatFriendID(r.DeviceID),
		Fingerprint: relay.FormatFingerprint(r.DeviceID),
		Name:        r.Name,
		Avatar:      r.Avatar,
		DeviceName:  r.DeviceName,
		Alias:       r.Alias,
		Note:        r.Note,
		Source:      r.Source,
		SourceLabel: r.SourceLabel,
		Cats:        cats,
		Delivery:    delivery,
		RequestedAt: r.RequestedAt,
	}
}

func buildRequestViews(list []FriendRequest, outgoing bool) []FriendRequestView {
	out := make([]FriendRequestView, 0, len(list))
	for _, r := range list {
		out = append(out, buildRequestView(r, outgoing))
	}
	return out
}

func buildFriendViews(friends []Friend, liveCopy map[string]LivePeerState) []FriendView {
	friendsView := make([]FriendView, 0, len(friends))
	for _, f := range friends {
		ls := liveCopy[f.DeviceID]
		status := ls.Status
		if status == "" {
			if ls.RelayOnline {
				status = ViaRelay
			} else {
				status = ViaOffline
			}
		}
		lanAddrs := f.LANAddrs
		if lanAddrs == nil {
			lanAddrs = []string{}
		}
		manualAddrs := f.ManualLANAddrs
		if manualAddrs == nil {
			manualAddrs = []string{}
		}
		cats := f.Cats
		if cats == nil {
			cats = []FriendCat{}
		}
		exposedCatIDs := f.ExposedCatIDs
		if exposedCatIDs == nil {
			exposedCatIDs = []string{}
		}
		friendsView = append(friendsView, FriendView{
			DeviceID:        f.DeviceID,
			FriendID:        FormatFriendID(f.DeviceID),
			Fingerprint:     relay.FormatFingerprint(f.DeviceID),
			Name:            f.Name,
			Avatar:          f.Avatar,
			DeviceName:      f.DeviceName,
			RelayURL:        f.RelayURL,
			LANAddrs:        lanAddrs,
			ManualLANAddrs:  manualAddrs,
			Cats:            cats,
			AddedAt:         f.AddedAt,
			LastContactAt:   f.LastContactAt,
			ReplyPolicy:     EffectiveReplyPolicy(f),
			ShareNote:       f.ShareNote,
			ExposedCatIDs:   exposedCatIDs,
			Muted:           f.Muted,
			IncomingCatWake: EffectiveIncomingCatWake(f),
			Source:          f.Source,
			SourceLabel:     f.SourceLabel,
			SourceNote:      f.SourceNote,
			Status:          status,
			LatencyMS:       ls.LatencyMS,
			ActiveAddr:      ls.ActiveAddr,
		})
	}
	return friendsView
}
