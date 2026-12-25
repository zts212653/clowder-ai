package friends

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func sanitizeGroupCats(cats []store.CatGroupCat) []store.CatGroupCat {
	return sanitizeGroupCatsWithBudget(cats, true)
}

func sanitizeGroupCatsWithBudget(cats []store.CatGroupCat, enforceTotal bool) []store.CatGroupCat {
	if len(cats) == 0 {
		return []store.CatGroupCat{}
	}
	out := make([]store.CatGroupCat, 0, len(cats))
	usedBytes := 0
	for _, c := range cats {
		name := sanitizeDisplayLabel(c.Name, 48)
		if name == "" {
			continue
		}
		avatar := sanitizeFriendCatAvatar(c.Avatar)
		if enforceTotal {
			avatar = applyCatAvatarBudget(avatar, &usedBytes)
		}
		out = append(out, store.CatGroupCat{
			ID:      strings.TrimSpace(c.ID),
			Name:    name,
			Color:   sanitizeDisplayLabel(c.Color, 24),
			Avatar:  avatar,
			Adapter: sanitizeDisplayLabel(c.Adapter, 32),
			Model:   sanitizeDisplayLabel(c.Model, 64),
		})
	}
	return out
}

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
	_, err := m.syncAll(ctx, false)
	return err
}

// SyncRoomsStrict performs a fail-closed hub sync of room memberships and pending invites,
// returning the authoritative member device IDs per active room directly from the hub.
// Unlike SyncAll (used for best-effort background reconnect), hub failures are returned
// immediately and callers evaluate membership directly from hub truth instead of stale local DB rows.
func (m *GroupManager) SyncRoomsStrict(ctx context.Context) (map[string][]string, error) {
	return m.syncAll(ctx, true)
}

func (m *GroupManager) syncAll(ctx context.Context, strict bool) (map[string][]string, error) {
	m.syncMu.Lock()
	defer m.syncMu.Unlock()

	hub := m.defaultHubURL()
	if strict {
		validated, err := m.validateHubURL(hub)
		if err != nil {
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
				return nil, err
			}
		} else {
			for _, rm := range mine.Rooms {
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
					if len(rm.Members) > 0 {
						if _, gerr := m.store.GetCatGroup(ctx, rm.RoomID); gerr == nil {
							m.reconcileRoster(ctx, rm.RoomID, rm.Members)
						}
					}
				}
			}
		}
	}

	groups, err := m.store.ListCatGroups(ctx)
	if err != nil {
		return nil, err
	}
	for _, g := range groups {
		if strict {
			if _, alive := activeRoomMembers[g.ID]; !alive {
				continue
			}
		}
		_ = m.syncGroupLocked(ctx, g.ID)
	}
	m.reconcileRelayWatch(ctx)
	m.notifyUpdated(ctx)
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
	existing, gerr := m.store.GetCatGroup(ctx, inv.RoomID)
	topicID := ""
	myCatIDs := []string{}
	wakePolicy := store.GroupWakeFriends
	if gerr == nil {
		topicID = existing.TopicID
		myCatIDs = existing.MyCatIDs
		wakePolicy = existing.WakePolicy
	} else if exposedIDs, hasPolicy := m.friendExposedCats(ctx, fromDeviceID); hasPolicy {
		myCatIDs = exposedIDs
	} else {
		_, _, allCats := m.localProfile(ctx)
		if len(allCats) > 0 {
			myCatIDs = []string{allCats[0].ID}
		}
	}
	if topicID == "" {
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
	}
	g, err := m.store.UpsertCatGroup(ctx, store.CatGroup{
		ID:         inv.RoomID,
		TopicID:    topicID,
		HubURL:     hubURL,
		Name:       cleanGroupName(inv.Name),
		RoomKeyB64: inv.RoomKeyB64,
		Epoch:      inv.Epoch,
		MyCatIDs:   myCatIDs,
		WakePolicy: wakePolicy,
	})
	if err != nil {
		return err
	}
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
	_ = m.doHubJSON(ctx, g.HubURL, http.MethodPost, "/relay/rooms/"+url.PathEscape(g.ID)+"/invite/ack", map[string]any{}, nil)
	// Broadcast our display name, avatar & exposed cats into the group so existing members see them immediately.
	if gerr != nil {
		_, _ = m.sendWireMessage(ctx, g, WireMessage{
			Version:      1,
			Kind:         "profile",
			SenderName:   myName,
			SenderAvatar: myAvatar,
			SenderCats:   myCats,
		})
	}
	return nil
}

var errMalformedGroupRecord = errors.New("malformed group record")

func (m *GroupManager) syncGroupLocked(ctx context.Context, groupID string) error {
	if !IsSafeGroupIdentifier(groupID) {
		return ErrInvalidGroupIdentifier
	}
	g, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return err
	}
	if !IsSafeGroupIdentifier(g.ID) {
		return ErrInvalidGroupIdentifier
	}
	pageLimit := syncPageLimit
	for {
		var resp struct {
			Messages []relay.RoomMessageRecord `json:"messages"`
			Members  []relay.RoomMemberRecord  `json:"members"`
		}
		reqPath := fmt.Sprintf("/relay/rooms/%s/messages?afterSeq=%d&limit=%d", url.PathEscape(g.ID), g.LastSyncedSeq, pageLimit)
		if err := m.doHubJSON(ctx, g.HubURL, http.MethodGet, reqPath, nil, &resp); err != nil {
			if errors.Is(err, errHubResponseTooLarge) && pageLimit > 1 {
				pageLimit /= 2
				continue
			}
			return err
		}
		if len(resp.Members) > 0 {
			m.reconcileRoster(ctx, g.ID, resp.Members)
		}
		if len(resp.Messages) == 0 {
			return nil
		}
		prevSeq := g.LastSyncedSeq
		for _, rec := range resp.Messages {
			if err := m.processIncomingRecordState(ctx, &g, rec); err != nil {
				if errors.Is(err, errMalformedGroupRecord) {
					// Poison/corrupt ciphertext or JSON can never recover on retry:
					// advance past this single record so subsequent messages are not permanently blocked.
					if uerr := m.store.UpdateCatGroupSyncSeq(ctx, g.ID, rec.Seq); uerr != nil {
						return uerr
					}
					if rec.Seq > g.LastSyncedSeq {
						g.LastSyncedSeq = rec.Seq
					}
					continue
				}
				// Transient local persistence failure: keep LastSyncedSeq before this record
				// so the next sync replays and persists it without losing messages.
				return err
			}
		}
		if len(resp.Messages) < pageLimit || g.LastSyncedSeq <= prevSeq {
			return nil
		}
	}
}

func (m *GroupManager) reconcileRoster(ctx context.Context, groupID string, members []relay.RoomMemberRecord) {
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
	_ = m.store.ReplaceCatGroupMembers(ctx, groupID, roster)
	m.clearWorkingRemovedMembers(groupID, members)
}

func (m *GroupManager) processIncomingRecordState(ctx context.Context, g *store.CatGroup, rec relay.RoomMessageRecord) error {
	plain, err := OpenGroupPayload(g.RoomKeyB64, g.ID, rec.Epoch, rec.Ciphertext)
	if err != nil {
		return fmt.Errorf("%w: %v", errMalformedGroupRecord, err)
	}
	var wire WireMessage
	if err := json.Unmarshal(plain, &wire); err != nil {
		return fmt.Errorf("%w: %v", errMalformedGroupRecord, err)
	}
	// Update sender profile, avatar & exposed cats from every message.
	if rec.SenderDeviceID != "" && (wire.SenderName != "" || wire.SenderAvatar != "" || len(wire.SenderCats) > 0 || wire.Kind == "profile") {
		if err := m.store.UpsertCatGroupMember(ctx, store.CatGroupMember{
			GroupID:       g.ID,
			DeviceID:      rec.SenderDeviceID,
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
	if wire.Kind == "rename" && strings.TrimSpace(wire.GroupName) != "" {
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
			SenderDeviceID: rec.SenderDeviceID,
			FromMe:         rec.SenderDeviceID == m.myDeviceID(),
			Wire:           wire,
			CreatedAt:      rec.CreatedAt,
		}); err != nil {
			return err
		}
	}

	if wire.Kind == "chat" && wire.SenderKind == "cat" && strings.TrimSpace(rec.SenderDeviceID) != "" {
		isRecent := true
		if ts := strings.TrimSpace(rec.CreatedAt); ts != "" {
			if createdAt, perr := time.Parse(time.RFC3339, ts); perr == nil && time.Since(createdAt) > m.workingTTLDuration() {
				isRecent = false
			}
		}
		if isRecent {
			m.clearWorkingForCat(g.ID, rec.SenderDeviceID, wire.CatID, wire.CatName)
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
		var ev struct {
			RoomID       string `json:"roomId"`
			SealedInvite string `json:"sealedInvite"`
		}
		if json.Unmarshal(payload, &ev) == nil && strings.TrimSpace(ev.SealedInvite) != "" {
			if err := m.acceptSealedInvite(ctx, ev.SealedInvite); err == nil {
				if IsSafeGroupIdentifier(ev.RoomID) {
					m.syncMu.Lock()
					_ = m.syncGroupLocked(ctx, ev.RoomID)
					m.syncMu.Unlock()
				}
				m.reconcileRelayWatch(ctx)
				m.notifyUpdated(ctx)
			}
		}
	case "room_msg":
		var rec relay.RoomMessageRecord
		if json.Unmarshal(payload, &rec) == nil && IsSafeGroupIdentifier(rec.RoomID) {
			m.syncMu.Lock()
			if g, err := m.store.GetCatGroup(ctx, rec.RoomID); err == nil {
				switch {
				case rec.Seq <= g.LastSyncedSeq:
					// Already synced.
				case rec.Seq > g.LastSyncedSeq+1:
					_ = m.syncGroupLocked(ctx, g.ID)
				default:
					if perr := m.processIncomingRecordState(ctx, &g, rec); errors.Is(perr, errMalformedGroupRecord) {
						_ = m.store.UpdateCatGroupSyncSeq(ctx, g.ID, rec.Seq)
					}
				}
			}
			m.syncMu.Unlock()
		}
	case "room_member":
		var ev struct {
			RoomID  string                   `json:"roomId"`
			Members []relay.RoomMemberRecord `json:"members"`
		}
		if json.Unmarshal(payload, &ev) == nil && IsSafeGroupIdentifier(ev.RoomID) && len(ev.Members) > 0 {
			m.reconcileRoster(ctx, ev.RoomID, ev.Members)
			m.reconcileRelayWatch(ctx)
			m.notifyUpdated(ctx)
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
	base := strings.TrimSpace(m.attachmentsDir)
	topicID = strings.TrimSpace(topicID)
	fileID = strings.TrimSpace(fileID)
	if base == "" {
		return "", errors.New("attachments directory unavailable")
	}
	if !IsSafeIdentifier(topicID) || !IsSafeGroupIdentifier(fileID) {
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
	full := filepath.Clean(filepath.Join(topicDir, "gf_"+fileID+"_"+SanitizeFileName(name)))
	if !procutil.HasPathPrefix(full, topicDir) || procutil.SamePath(full, topicDir) || !procutil.HasPathPrefix(full, baseClean) {
		return "", ErrInvalidGroupIdentifier
	}
	return full, nil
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
