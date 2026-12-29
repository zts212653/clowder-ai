package friends

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// BroadcastLocalProfileAsync schedules BroadcastLocalProfile inside the GroupManager lifecycle
// so Close/SetDraining cancels and drains in-flight profile writes before returning.
func (m *GroupManager) BroadcastLocalProfileAsync() {
	m.bg.goRun(func(bgCtx context.Context) {
		ctx, cancel := context.WithTimeout(bgCtx, 10*time.Second)
		defer cancel()
		m.broadcastLocalProfile(ctx)
	})
}

// BroadcastLocalProfile updates this host's member row across all joined groups and
// broadcasts a lightweight "profile" frame so peers immediately see name/avatar changes.
func (m *GroupManager) BroadcastLocalProfile(ctx context.Context) {
	bctx, done, ok := m.bg.enterCtx(ctx)
	if !ok {
		return
	}
	defer done()
	m.broadcastLocalProfile(bctx)
}

func (m *GroupManager) broadcastLocalProfile(ctx context.Context) {
	if ctx.Err() != nil || m.bg.isClosed() {
		return
	}
	groups, err := m.store.ListCatGroups(ctx)
	if err != nil || len(groups) == 0 {
		return
	}
	myID := m.myDeviceID()
	myName, myAvatar, _ := m.localProfile(ctx)
	for _, g := range groups {
		if ctx.Err() != nil || m.bg.isClosed() {
			return
		}
		myCats := m.filterMyCats(ctx, g.MyCatIDs)
		if ctx.Err() != nil || m.bg.isClosed() {
			return
		}
		if myID != "" {
			_ = m.store.UpsertCatGroupMember(ctx, store.CatGroupMember{
				GroupID:       g.ID,
				DeviceID:      myID,
				DisplayName:   myName,
				Avatar:        myAvatar,
				ReplaceAvatar: true,
				Cats:          myCats,
				ReplaceCats:   true,
				Online:        true,
			})
		}
		_, _ = m.sendWireMessage(ctx, g, WireMessage{
			Version:      1,
			Kind:         "profile",
			SenderName:   myName,
			SenderAvatar: myAvatar,
			SenderCats:   myCats,
		})
	}
	m.notifyUpdated(ctx)
}

// SyncAll discovers offline invites via /relay/rooms/mine and pulls missed messages for every joined group.
func (m *GroupManager) SyncAll(ctx context.Context) error {
	_, err := m.syncRooms(ctx, "", false)
	return err
}

// SyncRoomsStrict performs a fail-closed hub sync of room memberships and pending invites,
// returning the authoritative member device IDs per active room directly from the hub.
// Unlike SyncAll (used for best-effort background reconnect), hub failures are returned
// immediately and callers evaluate membership directly from hub truth instead of stale local DB rows.
func (m *GroupManager) SyncRoomsStrict(ctx context.Context) (map[string][]string, error) {
	return m.syncRooms(ctx, "", true)
}

func (m *GroupManager) syncRooms(ctx context.Context, onlyRoom string, strict bool) (map[string][]string, error) {
	m.syncMu.Lock()
	var detached []detachedGroup

	hub := m.defaultHubURL()
	if strict {
		validated, err := m.validateHubURL(hub)
		if err != nil {
			m.syncMu.Unlock()
			return nil, err
		}
		hub = validated
	}
	activeRoomMembers := make(map[string][]string)
	if hub != "" {
		var mine struct {
			Rooms []relay.RoomSummary `json:"rooms"`
		}
		err := m.doHubJSON(ctx, hub, http.MethodGet, "/relay/rooms/mine", nil, &mine)
		if err != nil {
			if strict {
				m.syncMu.Unlock()
				return nil, err
			}
		} else {
			for _, rm := range mine.Rooms {
				if onlyRoom != "" && rm.RoomID != onlyRoom {
					continue
				}
				if strings.TrimSpace(rm.SealedInvite) != "" {
					_ = m.acceptSealedInvite(ctx, rm.SealedInvite)
				}
				if IsSafeGroupIdentifier(rm.RoomID) {
					memberIDs := make([]string, 0, len(rm.Members))
					for _, mem := range rm.Members {
						if id := strings.TrimSpace(mem.DeviceID); id != "" {
							memberIDs = append(memberIDs, id)
						}
					}
					activeRoomMembers[rm.RoomID] = memberIDs
					if _, gerr := m.store.GetCatGroup(ctx, rm.RoomID); gerr == nil {
						if ownerID := strings.TrimSpace(rm.OwnerDeviceID); ownerID != "" {
							_ = m.store.UpdateCatGroupOwner(ctx, rm.RoomID, ownerID)
						}
						if len(rm.Members) > 0 {
							_ = m.reconcileRoster(ctx, rm.RoomID, rm.Members)
						}
					}
				}
			}
		}
	}

	groups, err := m.store.ListCatGroups(ctx)
	if err != nil {
		m.syncMu.Unlock()
		return nil, err
	}
	for _, g := range groups {
		if onlyRoom != "" && g.ID != onlyRoom {
			continue
		}
		if strict {
			if _, alive := activeRoomMembers[g.ID]; !alive {
				continue
			}
		}
		if item, isDetached, _ := m.syncGroupLocked(ctx, g.ID); isDetached {
			detached = append(detached, item)
		}
	}
	m.syncMu.Unlock()

	m.cleanupDetachedGroups(ctx, detached)
	postCtx := ctx
	if len(detached) > 0 && ctx.Err() != nil {
		var cancel context.CancelFunc
		postCtx, cancel = context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
	}
	m.reconcileRelayWatch(postCtx)
	m.notifyUpdated(postCtx)
	return activeRoomMembers, nil
}

func (m *GroupManager) acceptSealedInvite(ctx context.Context, sealedB64 string) error {
	if m.relayMgr == nil || m.relayMgr.Identity() == nil {
		return errors.New("missing identity")
	}
	fromDeviceID, err := PeekInviteSender(sealedB64)
	if err != nil {
		return err
	}
	if !m.IsFriend(fromDeviceID) {
		return ErrUnauthorizedPeer
	}
	friendPubB64, ok := m.friendSignPub(fromDeviceID)
	if !ok {
		return ErrUnauthorizedPeer
	}
	expectedPub, err := relay.DecodeB64U(friendPubB64)
	if err != nil || len(expectedPub) != 65 || relay.KeyIDFromPublicBytes(expectedPub) != fromDeviceID {
		return ErrUnauthorizedPeer
	}
	openedFrom, plain, err := OpenInviteFromPeer(m.relayMgr.Identity(), sealedB64, expectedPub)
	if err != nil {
		return err
	}
	if openedFrom != fromDeviceID {
		return ErrUnauthorizedPeer
	}
	var inv InvitePayload
	if err := json.Unmarshal(plain, &inv); err != nil {
		return err
	}
	inv.RoomID = strings.TrimSpace(inv.RoomID)
	if !IsSafeGroupIdentifier(inv.RoomID) || strings.TrimSpace(inv.RoomKeyB64) == "" {
		return errors.New("invalid invite payload")
	}
	hubURL, err := m.validateHubURL(inv.HubURL)
	if err != nil {
		return err
	}
	ack := func() {
		_ = m.doHubJSON(ctx, hubURL, http.MethodPost, "/relay/rooms/"+url.PathEscape(inv.RoomID)+"/invite/ack", map[string]any{}, nil)
	}
	// A lost invite ACK must not replay old name and profile hints over newer messages.
	if _, err := m.store.GetCatGroup(ctx, inv.RoomID); err == nil {
		ack()
		return nil
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	myCatIDs := []string{}
	if exposedIDs, hasPolicy := m.friendExposedCats(ctx, fromDeviceID); hasPolicy {
		myCatIDs = exposedIDs
	} else {
		_, _, allCats := m.localProfile(ctx)
		if len(allCats) > 0 {
			myCatIDs = []string{allCats[0].ID}
		}
	}
	topicID := ""
	m.mu.RLock()
	ensureTopic := m.ensureTopicFn
	m.mu.RUnlock()
	if ensureTopic != nil {
		tp, err := ensureTopic(ctx, inv.RoomID, cleanGroupName(inv.Name))
		if err != nil {
			return err
		}
		topicID = tp.ID
	}
	directPeerID := store.CatGroupModeMulti
	switch strings.ToLower(strings.TrimSpace(inv.RoomKind)) {
	case "direct":
		directPeerID = strings.TrimSpace(fromDeviceID)
	case "group":
		directPeerID = store.CatGroupModeMulti
	default:
		// Legacy peer invite without roomKind: only recognize default direct-chat titles with <=2 members.
		if store.IsDefaultDirectRoomName(inv.Name) && len(inv.Members) <= 2 {
			directPeerID = strings.TrimSpace(fromDeviceID)
		}
	}
	g, err := m.store.UpsertCatGroup(ctx, store.CatGroup{
		ID:           inv.RoomID,
		TopicID:      topicID,
		HubURL:       hubURL,
		Name:         cleanGroupName(inv.Name),
		RoomKeyB64:   inv.RoomKeyB64,
		Epoch:        inv.Epoch,
		MyCatIDs:     myCatIDs,
		WakePolicy:   store.GroupWakeConfirm,
		DirectPeerID: directPeerID,
	})
	if err != nil {
		return err
	}
	m.applyInitialDirectMute(ctx, directPeerID, topicID)
	for _, hint := range inv.Members {
		_ = m.store.UpsertCatGroupMember(ctx, store.CatGroupMember{
			GroupID:     g.ID,
			DeviceID:    hint.DeviceID,
			SignPub:     hint.SignPub,
			DisplayName: hint.DisplayName,
			Avatar:      store.SanitizeUserAvatarLenient(hint.Avatar),
			Cats:        sanitizeGroupCats(hint.Cats),
		})
	}
	myName, myAvatar, _ := m.localProfile(ctx)
	myCats := m.filterMyCats(ctx, g.MyCatIDs)
	_ = m.store.UpsertCatGroupMember(ctx, store.CatGroupMember{
		GroupID:       g.ID,
		DeviceID:      m.myDeviceID(),
		SignPub:       relay.B64U(m.relayMgr.Identity().PublicBytes()),
		DisplayName:   myName,
		Avatar:        myAvatar,
		ReplaceAvatar: true,
		Cats:          myCats,
		ReplaceCats:   true,
		Online:        true,
	})
	ack()
	// Broadcast our display name, avatar & exposed cats into the group so existing members see them immediately.
	_, _ = m.sendWireMessage(ctx, g, WireMessage{
		Version:      1,
		Kind:         "profile",
		SenderName:   myName,
		SenderAvatar: myAvatar,
		SenderCats:   myCats,
	})
	return nil
}

var errMalformedGroupRecord = errors.New("malformed group record")

func (m *GroupManager) syncGroupLocked(ctx context.Context, groupID string) (detachedGroup, bool, error) {
	if !IsSafeGroupIdentifier(groupID) {
		return detachedGroup{}, false, ErrInvalidGroupIdentifier
	}
	g, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return detachedGroup{}, false, err
	}
	if !IsSafeGroupIdentifier(g.ID) {
		return detachedGroup{}, false, ErrInvalidGroupIdentifier
	}
	pageLimit := syncPageLimit
	for {
		var resp struct {
			OwnerDeviceID string                    `json:"ownerDeviceId"`
			Messages      []relay.RoomMessageRecord `json:"messages"`
			Members       []relay.RoomMemberRecord  `json:"members"`
		}
		reqPath := fmt.Sprintf("/relay/rooms/%s/messages?afterSeq=%d&limit=%d", url.PathEscape(g.ID), g.LastSyncedSeq, pageLimit)
		if err := m.doHubJSON(ctx, g.HubURL, http.MethodGet, reqPath, nil, &resp); err != nil {
			if errors.Is(err, errHubResponseTooLarge) && pageLimit > 1 {
				pageLimit /= 2
				continue
			}
			// Only authoritative 403 ErrRoomForbidden (room exists, this device is no longer a member)
			// triggers local cleanup. Never delete local history on 404 ErrRoomNotFound (e.g. relay DB migration).
			if errors.Is(err, relay.ErrRoomForbidden) {
				return detachedGroup{groupID: g.ID, topicID: g.TopicID}, true, nil
			}
			return detachedGroup{}, false, err
		}
		if ownerID := strings.TrimSpace(resp.OwnerDeviceID); ownerID != "" && ownerID != g.OwnerDeviceID {
			if uerr := m.store.UpdateCatGroupOwner(ctx, g.ID, ownerID); uerr == nil {
				g.OwnerDeviceID = ownerID
			}
		}
		if len(resp.Members) > 0 {
			if err := m.reconcileRoster(ctx, g.ID, resp.Members); err != nil {
				return detachedGroup{}, false, err
			}
			if fresh, ferr := m.store.GetCatGroup(ctx, g.ID); ferr == nil {
				g = fresh
			}
		}
		prevSeq := g.LastSyncedSeq
		for _, rec := range resp.Messages {
			if err := m.processIncomingRecordState(ctx, &g, rec, resp.Members); err != nil {
				if errors.Is(err, errMalformedGroupRecord) {
					// Poison/corrupt ciphertext or JSON can never recover on retry:
					// advance past this single record so subsequent messages are not permanently blocked.
					if uerr := m.store.UpdateCatGroupSyncSeq(ctx, g.ID, rec.Seq); uerr != nil {
						return detachedGroup{}, false, uerr
					}
					if rec.Seq > g.LastSyncedSeq {
						g.LastSyncedSeq = rec.Seq
					}
					continue
				}
				// Transient local persistence failure: keep LastSyncedSeq before this record
				// so the next sync replays and persists it without losing messages.
				return detachedGroup{}, false, err
			}
		}
		if len(resp.Messages) < pageLimit || g.LastSyncedSeq <= prevSeq {
			if g.LastSyncedSeq > prevSeq {
				m.ackGroupSyncSeq(ctx, g.HubURL, g.ID, g.LastSyncedSeq)
			}
			return detachedGroup{}, false, nil
		}
	}
}

func (m *GroupManager) ackGroupSyncSeq(ctx context.Context, hubURL, groupID string, seq int64) {
	if seq <= 0 || !IsSafeGroupIdentifier(groupID) {
		return
	}
	ackCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_ = m.doHubJSON(ackCtx, hubURL, http.MethodPost, "/relay/rooms/"+url.PathEscape(groupID)+"/ack", map[string]any{"seq": seq}, nil)
}

func (m *GroupManager) lookupGroupSenderPub(ctx context.Context, groupID, deviceID string) ([]byte, bool) {
	deviceID = strings.TrimSpace(deviceID)
	if deviceID == "" {
		return nil, false
	}
	if m.relayMgr != nil && m.relayMgr.Identity() != nil && m.relayMgr.Identity().DeviceID() == deviceID {
		return m.relayMgr.Identity().PublicBytes(), true
	}
	if members, err := m.store.ListCatGroupMembers(ctx, groupID); err == nil {
		for _, mem := range members {
			if strings.TrimSpace(mem.DeviceID) == deviceID && strings.TrimSpace(mem.SignPub) != "" {
				if raw, derr := relay.DecodeB64U(strings.TrimSpace(mem.SignPub)); derr == nil && len(raw) == 65 {
					return raw, true
				}
			}
		}
	}
	m.mu.RLock()
	friendPubFn := m.friendSignPubFn
	m.mu.RUnlock()
	if friendPubFn != nil {
		if pubB64, ok := friendPubFn(deviceID); ok && strings.TrimSpace(pubB64) != "" {
			if raw, derr := relay.DecodeB64U(strings.TrimSpace(pubB64)); derr == nil && len(raw) == 65 {
				return raw, true
			}
		}
	}
	return nil, false
}

func (m *GroupManager) reconcileRoster(ctx context.Context, groupID string, members []relay.RoomMemberRecord) error {
	myID := m.myDeviceID()
	roster := make([]store.CatGroupMember, 0, len(members))
	for _, rm := range members {
		t, _ := time.Parse(time.RFC3339, rm.JoinedAt)
		roster = append(roster, store.CatGroupMember{
			GroupID:  groupID,
			DeviceID: rm.DeviceID,
			SignPub:  rm.SignPub,
			Online:   rm.DeviceID == myID,
			JoinedAt: t,
		})
	}
	if err := m.store.ReplaceCatGroupMembers(ctx, groupID, roster); err != nil {
		return err
	}
	m.reconcileDirectRoomState(ctx, groupID, roster, myID)
	m.clearWorkingRemovedMembers(groupID, members)
	return nil
}

func (m *GroupManager) processIncomingRecordState(ctx context.Context, g *store.CatGroup, rec relay.RoomMessageRecord, roster []relay.RoomMemberRecord) error {
	plain, err := OpenGroupPayload(g.RoomKeyB64, g.ID, rec.Epoch, rec.Ciphertext)
	if err != nil {
		return fmt.Errorf("%w: %v", errMalformedGroupRecord, err)
	}
	pubLookup := func(devID string) ([]byte, bool) {
		return m.lookupGroupSenderPub(ctx, g.ID, devID)
	}
	senderDeviceID, effectiveCreatedAt, wire, err := OpenGroupWirePayload(
		g.ID, rec.Epoch, rec.MsgID, plain, rec.SenderDeviceID, rec.CreatedAt, pubLookup,
	)
	if err != nil {
		return fmt.Errorf("%w: %v", errMalformedGroupRecord, err)
	}
	// A page can include a departed sender's history. Deliver the message, but
	// never let it re-add the sender. Live WS records carry no roster.
	active := len(roster) == 0 || slices.ContainsFunc(roster, func(r relay.RoomMemberRecord) bool {
		return r.DeviceID == senderDeviceID
	})
	if active && senderDeviceID != "" && (wire.SenderName != "" || wire.SenderAvatar != "" || len(wire.SenderCats) > 0 || wire.Kind == "profile") {
		if err := m.store.UpsertCatGroupMember(ctx, store.CatGroupMember{
			GroupID:       g.ID,
			DeviceID:      senderDeviceID,
			DisplayName:   wire.SenderName,
			Avatar:        store.SanitizeUserAvatarLenient(wire.SenderAvatar),
			ReplaceAvatar: wire.Kind == "profile",
			Cats:          sanitizeGroupCats(wire.SenderCats),
			ReplaceCats:   wire.Kind == "profile",
			Online:        true,
		}); err != nil {
			return err
		}
	}
	if wire.Kind == "rename" {
		if m.IsDirectChat(ctx, *g) {
			if err := m.store.UpdateCatGroupSyncSeq(ctx, g.ID, rec.Seq); err != nil {
				return err
			}
			if rec.Seq > g.LastSyncedSeq {
				g.LastSyncedSeq = rec.Seq
			}
			m.notifyUpdated(ctx)
			return nil
		}
		if strings.TrimSpace(wire.GroupName) != "" {
			nextName := cleanGroupName(wire.GroupName)
			if nextName != g.Name {
				g.Name = nextName
				if _, err := m.store.UpsertCatGroup(ctx, *g); err != nil {
					return err
				}
				m.mu.RLock()
				renameFn := m.renameTopicFn
				m.mu.RUnlock()
				if renameFn != nil && g.TopicID != "" {
					_ = renameFn(ctx, g.TopicID, nextName)
				}
			}
		}
	}

	if wire.Kind == "profile" {
		if err := m.store.UpdateCatGroupSyncSeq(ctx, g.ID, rec.Seq); err != nil {
			return err
		}
		if rec.Seq > g.LastSyncedSeq {
			g.LastSyncedSeq = rec.Seq
		}
		m.notifyUpdated(ctx)
		return nil
	}

	m.mu.RLock()
	ensureTopic := m.ensureTopicFn
	m.mu.RUnlock()
	if ensureTopic != nil {
		tp, terr := ensureTopic(ctx, g.ID, g.Name)
		if terr != nil {
			return terr
		}
		if tp.ID != "" && tp.ID != g.TopicID {
			g.TopicID = tp.ID
		}
	}
	if len(wire.Files) > 0 && g.TopicID != "" {
		m.saveFileRefs(g.TopicID, wire.Files)
	}

	m.mu.RLock()
	onIncoming := m.onIncomingFn
	m.mu.RUnlock()
	if onIncoming != nil {
		members, err := m.store.ListCatGroupMembers(ctx, g.ID)
		if err != nil {
			return err
		}
		if err := onIncoming(ctx, IncomingMessageEvent{
			Group:          *g,
			Members:        members,
			Seq:            rec.Seq,
			MsgID:          rec.MsgID,
			SenderDeviceID: senderDeviceID,
			FromMe:         senderDeviceID == m.myDeviceID(),
			Wire:           wire,
			CreatedAt:      effectiveCreatedAt,
		}); err != nil {
			return err
		}
	}

	if wire.Kind == "chat" && wire.SenderKind == "cat" && strings.TrimSpace(senderDeviceID) != "" {
		isRecent := true
		if ts := strings.TrimSpace(effectiveCreatedAt); ts != "" {
			if createdAt, perr := time.Parse(time.RFC3339, ts); perr == nil && time.Since(createdAt) > m.workingTTLDuration() {
				isRecent = false
			}
		}
		if isRecent {
			m.clearWorkingForCat(g.ID, senderDeviceID, wire.CatID, wire.CatName)
		}
	}

	if err := m.store.UpdateCatGroupSyncSeq(ctx, g.ID, rec.Seq); err != nil {
		return err
	}
	if rec.Seq > g.LastSyncedSeq {
		g.LastSyncedSeq = rec.Seq
	}
	m.notifyUpdated(ctx)
	return nil
}

func (m *GroupManager) handleRelayRoomEvent(op string, payload json.RawMessage) {
	bgCtx, done, ok := m.bg.enter()
	if !ok {
		return
	}
	defer done()
	ctx, cancel := context.WithTimeout(bgCtx, 15*time.Second)
	defer cancel()

	switch op {
	case "room_invite":
		// Push delivery can lag behind a previous sync or even a leave. Accept
		// only the invite still pending on the hub, just as on reconnect.
		var ev struct {
			RoomID string `json:"roomId"`
		}
		if json.Unmarshal(payload, &ev) == nil && IsSafeGroupIdentifier(ev.RoomID) {
			_, _ = m.syncRooms(ctx, ev.RoomID, false)
		}
	case "room_msg":
		var rec relay.RoomMessageRecord
		if json.Unmarshal(payload, &rec) == nil && IsSafeGroupIdentifier(rec.RoomID) {
			var detachedItem detachedGroup
			var detached bool
			m.syncMu.Lock()
			if g, err := m.store.GetCatGroup(ctx, rec.RoomID); err == nil {
				switch {
				case rec.Seq <= g.LastSyncedSeq:
					// Already synced.
				case rec.Seq > g.LastSyncedSeq+1:
					detachedItem, detached, _ = m.syncGroupLocked(ctx, g.ID)
				default:
					if perr := m.processIncomingRecordState(ctx, &g, rec, nil); errors.Is(perr, errMalformedGroupRecord) {
						_ = m.store.UpdateCatGroupSyncSeq(ctx, g.ID, rec.Seq)
						m.ackGroupSyncSeq(ctx, g.HubURL, g.ID, rec.Seq)
					} else if perr == nil {
						m.ackGroupSyncSeq(ctx, g.HubURL, g.ID, g.LastSyncedSeq)
					}
				}
			}
			m.syncMu.Unlock()
			if detached {
				m.cleanupDetachedGroups(ctx, []detachedGroup{detachedItem})
				m.reconcileRelayWatch(ctx)
				m.notifyUpdated(ctx)
			}
		}
	case "room_member":
		var ev struct {
			RoomID string `json:"roomId"`
		}
		if json.Unmarshal(payload, &ev) == nil && IsSafeGroupIdentifier(ev.RoomID) {
			m.syncMu.Lock()
			detachedItem, detached, err := m.syncGroupLocked(ctx, ev.RoomID)
			m.syncMu.Unlock()
			if detached {
				m.cleanupDetachedGroups(ctx, []detachedGroup{detachedItem})
			}
			if err == nil {
				m.reconcileRelayWatch(ctx)
				m.notifyUpdated(ctx)
			}
		}
	case "room_working":
		var ev struct {
			RoomID         string `json:"roomId"`
			SenderDeviceID string `json:"senderDeviceId"`
			Ct             string `json:"ct"`
		}
		if json.Unmarshal(payload, &ev) != nil || !IsSafeGroupIdentifier(ev.RoomID) || ev.Ct == "" {
			return
		}
		g, err := m.store.GetCatGroup(ctx, ev.RoomID)
		if err != nil {
			return
		}
		plain, err := OpenGroupPayload(g.RoomKeyB64, g.ID, g.Epoch, ev.Ct)
		if err != nil {
			return
		}
		var wp WorkingPayload
		if json.Unmarshal(plain, &wp) != nil {
			return
		}
		wp.DeviceID = ev.SenderDeviceID
		m.updateWorking(ev.RoomID, wp)
	}
}

// localFilePath returns the sandboxed local attachment file path for a downloaded group file.
func (m *GroupManager) localFilePath(topicID, fileID, name string) (string, error) {
	return GroupFileLocalPath(m.attachmentsDir, topicID, fileID, name)
}

func (m *GroupManager) fileIndexPath(topicID string) (string, error) {
	base := strings.TrimSpace(m.attachmentsDir)
	topicID = strings.TrimSpace(topicID)
	if base == "" || !IsSafeIdentifier(topicID) {
		return "", ErrInvalidGroupIdentifier
	}
	baseAbs, err := filepath.Abs(base)
	if err != nil {
		return "", err
	}
	baseClean := filepath.Clean(baseAbs)
	topicDir := filepath.Clean(filepath.Join(baseClean, topicID))
	if !procutil.HasPathPrefix(topicDir, baseClean) || procutil.SamePath(topicDir, baseClean) {
		return "", ErrInvalidGroupIdentifier
	}
	return filepath.Join(topicDir, ".group_files.json"), nil
}

func (m *GroupManager) saveFileRefs(topicID string, refs []GroupFileRef) {
	if strings.TrimSpace(m.attachmentsDir) == "" || len(refs) == 0 {
		return
	}
	idxPath, err := m.fileIndexPath(topicID)
	if err != nil {
		return
	}
	m.fileIndexMu.Lock()
	defer m.fileIndexMu.Unlock()
	if m.bg.isClosed() {
		return
	}

	_ = os.MkdirAll(filepath.Dir(idxPath), 0o700)
	index := make(map[string]GroupFileRef)
	if raw, err := os.ReadFile(idxPath); err == nil {
		_ = json.Unmarshal(raw, &index)
	}
	changed := false
	for _, r := range refs {
		fid := strings.TrimSpace(r.FileID)
		if !IsSafeGroupIdentifier(fid) {
			continue
		}
		r.FileID = fid
		index[fid] = r
		changed = true
	}
	if !changed {
		return
	}
	if b, err := json.Marshal(index); err == nil {
		_ = os.WriteFile(idxPath, b, 0o600)
	}
}

func (m *GroupManager) lookupFileRef(topicID, fileID string) (GroupFileRef, bool) {
	fid := strings.TrimSpace(fileID)
	if strings.TrimSpace(m.attachmentsDir) == "" || !IsSafeGroupIdentifier(fid) {
		return GroupFileRef{}, false
	}
	idxPath, err := m.fileIndexPath(topicID)
	if err != nil {
		return GroupFileRef{}, false
	}
	m.fileIndexMu.Lock()
	defer m.fileIndexMu.Unlock()
	raw, err := os.ReadFile(idxPath)
	if err != nil {
		return GroupFileRef{}, false
	}
	index := make(map[string]GroupFileRef)
	if err := json.Unmarshal(raw, &index); err != nil {
		return GroupFileRef{}, false
	}
	ref, ok := index[fid]
	if !ok || !IsSafeGroupIdentifier(ref.FileID) {
		return GroupFileRef{}, false
	}
	ref.FileID = strings.TrimSpace(ref.FileID)
	return ref, true
}

func (m *GroupManager) reconcileRelayWatch(ctx context.Context) {
	if m.relayMgr == nil || !m.HasHub() || ctx.Err() != nil || m.bg.isClosed() {
		return
	}
	groups, err := m.store.ListCatGroups(ctx)
	if err != nil {
		return
	}
	myID := m.myDeviceID()
	peerIDs := make([]string, 0)
	for _, g := range groups {
		members, err := m.store.ListCatGroupMembers(ctx, g.ID)
		if err != nil {
			continue
		}
		for _, mem := range members {
			if mem.DeviceID != "" && mem.DeviceID != myID {
				peerIDs = append(peerIDs, mem.DeviceID)
			}
		}
	}
	if ctx.Err() != nil || m.bg.isClosed() {
		return
	}
	if len(groups) > 0 {
		m.relayMgr.SetDemandPeerRelay(true)
		m.mu.RLock()
		onAct := m.onActivatedFn
		m.mu.RUnlock()
		if onAct != nil {
			onAct()
		}
	}
	m.relayMgr.WatchExtraPeers("groups", peerIDs)
}
