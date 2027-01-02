package friends

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// DirectChatPeerWithMembers resolves whether g is a 1:1 direct friend conversation given members,
// returning the pinned remote peer device ID.
func (m *GroupManager) DirectChatPeerWithMembers(g store.CatGroup, members []store.CatGroupMember) (string, bool) {
	return store.ResolveDirectChatPeer(g, members, m.myDeviceID())
}

// DirectChatPeer resolves whether g is a 1:1 direct friend conversation, returning its pinned peer device ID.
func (m *GroupManager) DirectChatPeer(ctx context.Context, g store.CatGroup) (string, bool) {
	return m.DirectChatPeerWithMembers(g, m.resolvedMembers(ctx, g))
}

// IsDirectChatWithMembers reports whether g is a 1:1 direct friend conversation given its current members.
func (m *GroupManager) IsDirectChatWithMembers(g store.CatGroup, members []store.CatGroupMember) bool {
	_, ok := m.DirectChatPeerWithMembers(g, members)
	return ok
}

// IsDirectChat reports whether g is a 1:1 direct friend conversation.
func (m *GroupManager) IsDirectChat(ctx context.Context, g store.CatGroup) bool {
	_, ok := m.DirectChatPeer(ctx, g)
	return ok
}

// reconcileDirectRoomState permanently demotes a 1:1 direct room to multi-person mode if a legacy peer
// ever added a third device, and solidifies/tightens legacy pre-migration rows on roster sync.
func (m *GroupManager) reconcileDirectRoomState(ctx context.Context, groupID string, roster []store.CatGroupMember, myID string) {
	g, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return
	}
	mode := strings.TrimSpace(g.DirectPeerID)
	peerID, isDirect := store.ResolveDirectChatPeer(g, roster, myID)
	needSave := false
	if mode != "" && mode != store.CatGroupModeMulti && !isDirect {
		g.DirectPeerID = store.CatGroupModeMulti
		needSave = true
	} else if mode == "" {
		if isDirect && peerID != "" {
			g.DirectPeerID = peerID
			if g.WakePolicy == store.GroupWakeAll {
				g.WakePolicy = store.GroupWakeConfirm
			}
			needSave = true
		} else if len(roster) > 2 || !store.IsDefaultDirectRoomName(g.Name) {
			g.DirectPeerID = store.CatGroupModeMulti
			needSave = true
		}
	} else if isDirect && g.WakePolicy == store.GroupWakeAll {
		g.WakePolicy = store.GroupWakeConfirm
		needSave = true
	}
	if needSave {
		_, _ = m.store.UpsertCatGroup(ctx, g)
	}
}

// UpdateGroupSettings updates group name, local exposed cats in this group, or local wake policy.
func (m *GroupManager) UpdateGroupSettings(ctx context.Context, groupID string, name *string, myCatIDs *[]string, wakePolicy *store.CatGroupWakePolicy) (GroupView, error) {
	g, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return GroupView{}, err
	}
	peerID, isDirect := m.DirectChatPeer(ctx, g)
	if isDirect && g.DirectPeerID == "" && peerID != "" {
		g.DirectPeerID = peerID
	}
	if isDirect && g.WakePolicy == store.GroupWakeAll {
		g.WakePolicy = store.GroupWakeConfirm
	}
	myName, myAvatar, _ := m.localProfile(ctx)
	renamed := false
	catsChanged := false
	if name != nil {
		nextName := cleanGroupName(*name)
		if nextName != g.Name {
			if isDirect {
				return GroupView{}, ErrDirectChatNoRename
			}
			g.Name = nextName
			renamed = true
		}
	}
	if myCatIDs != nil {
		g.MyCatIDs = append([]string(nil), (*myCatIDs)...)
		catsChanged = true
	}
	if wakePolicy != nil {
		switch *wakePolicy {
		case store.GroupWakeAll:
			if isDirect {
				return GroupView{}, ErrDirectChatInvalidWakePolicy
			}
			g.WakePolicy = *wakePolicy
		case store.GroupWakeFriends, store.GroupWakeConfirm:
			g.WakePolicy = *wakePolicy
		default:
			return GroupView{}, fmt.Errorf("无效的群唤醒策略 %q", *wakePolicy)
		}
	}
	updated, err := m.store.UpsertCatGroup(ctx, g)
	if err != nil {
		return GroupView{}, err
	}
	myCats := m.filterMyCats(ctx, updated.MyCatIDs)
	_ = m.store.UpsertCatGroupMember(ctx, store.CatGroupMember{
		GroupID:       updated.ID,
		DeviceID:      m.myDeviceID(),
		DisplayName:   myName,
		Avatar:        myAvatar,
		ReplaceAvatar: true,
		Cats:          myCats,
		ReplaceCats:   true,
		Online:        true,
	})
	if renamed {
		renameFn := m.renameTopicHook()
		if renameFn != nil && updated.TopicID != "" {
			_ = renameFn(ctx, updated.TopicID, updated.Name)
		}
		_, _ = m.sendWireMessage(ctx, updated, WireMessage{
			Version:      1,
			Kind:         "rename",
			SenderName:   myName,
			SenderAvatar: myAvatar,
			GroupName:    updated.Name,
			SenderCats:   myCats,
			Text:         fmt.Sprintf("%s 将群名修改为「%s」", myName, updated.Name),
		})
	}
	if catsChanged {
		_, _ = m.sendWireMessage(ctx, updated, WireMessage{
			Version:      1,
			Kind:         "profile",
			SenderName:   myName,
			SenderAvatar: myAvatar,
			SenderCats:   myCats,
		})
	}
	m.notifyUpdated(ctx)
	for _, v := range m.Snapshot(ctx).Groups {
		if v.ID == updated.ID {
			return v, nil
		}
	}
	return GroupView{ID: updated.ID, Name: updated.Name}, nil
}

// LeaveGroup removes this device from the hub room and cleans up local metadata/topic.
// For multi-person groups where this device is (or may be) the current owner, hub failures
// fail closed so ownership handover is never orphaned by deleting local state prematurely.
func (m *GroupManager) LeaveGroup(ctx context.Context, groupID string) (dissolved bool, err error) {
	g, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return false, err
	}
	isDirect := m.IsDirectChat(ctx, g)
	myID := m.myDeviceID()
	myName, _, _ := m.localProfile(ctx)
	leaveText := fmt.Sprintf("%s 退出了群聊", myName)
	if isDirect {
		leaveText = fmt.Sprintf("%s 退出了这段好友对话", myName)
	}
	_, _ = m.sendWireMessage(ctx, g, WireMessage{
		Version:    1,
		Kind:       "system",
		SenderName: myName,
		Text:       leaveText,
	})
	var res struct {
		Dissolved bool `json:"dissolved"`
	}
	hubErr := m.doHubJSON(ctx, g.HubURL, http.MethodDelete, "/relay/rooms/"+url.PathEscape(g.ID)+"/members/me", nil, &res)
	if hubErr != nil && !errors.Is(hubErr, relay.ErrRoomForbidden) && !errors.Is(hubErr, relay.ErrRoomNotFound) {
		ownerID := strings.TrimSpace(g.OwnerDeviceID)
		if !isDirect && (ownerID == "" || ownerID == myID) {
			return false, fmt.Errorf("%w: %v", ErrGroupOwnerLeaveHubFailed, hubErr)
		}
	}

	topicID := g.TopicID
	m.clearWorkingGroup(g.ID)
	// Drain any sync that read the pre-leave roster before deleting local state.
	m.syncMu.Lock()
	err = m.store.DeleteCatGroup(ctx, g.ID)
	m.syncMu.Unlock()
	if err != nil {
		return res.Dissolved, err
	}
	delTopic := m.deleteTopicHook()
	if delTopic != nil && topicID != "" {
		_ = delTopic(ctx, topicID)
	}
	m.reconcileRelayWatch(ctx)
	m.notifyUpdated(ctx)
	return res.Dissolved, nil
}

// RemoveMember lets the current group owner remove another member from a multi-person group.
// Direct 1:1 friend chats reject kick operations in favor of LeaveGroup.
func (m *GroupManager) RemoveMember(ctx context.Context, groupID, targetDeviceID string) (GroupSnapshotView, error) {
	groupID = strings.TrimSpace(groupID)
	targetDeviceID = strings.TrimSpace(targetDeviceID)
	if !IsSafeGroupIdentifier(groupID) {
		return GroupSnapshotView{}, ErrInvalidGroupIdentifier
	}
	if targetDeviceID == "" {
		return GroupSnapshotView{}, ErrGroupMemberNotFound
	}
	g, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return GroupSnapshotView{}, err
	}
	if m.IsDirectChat(ctx, g) {
		return GroupSnapshotView{}, ErrDirectChatNoKick
	}
	if targetDeviceID == m.myDeviceID() {
		return GroupSnapshotView{}, ErrGroupCannotKickSelf
	}
	// Resolve the target's self-broadcast public display name (never local friend alias).
	targetLabel := groupMemberPublicLabel(m.resolvedMembers(ctx, g), targetDeviceID)

	var resp struct {
		Removed       string                   `json:"removed"`
		OwnerDeviceID string                   `json:"ownerDeviceId"`
		Members       []relay.RoomMemberRecord `json:"members"`
	}
	reqPath := "/relay/rooms/" + url.PathEscape(g.ID) + "/members/" + url.PathEscape(targetDeviceID)
	if err := m.doHubJSON(ctx, g.HubURL, http.MethodDelete, reqPath, nil, &resp); err != nil {
		return GroupSnapshotView{}, mapOwnerActionHubErr(err)
	}

	m.applySyncedRosterAndOwner(ctx, g.ID, resp.Members, resp.OwnerDeviceID)

	if fresh, ferr := m.store.GetCatGroup(ctx, g.ID); ferr == nil {
		myName, myAvatar, _ := m.localProfile(ctx)
		_, _ = m.sendWireMessage(ctx, fresh, WireMessage{
			Version:      1,
			Kind:         "system",
			SenderName:   myName,
			SenderAvatar: myAvatar,
			SenderCats:   m.filterMyCats(ctx, fresh.MyCatIDs),
			Text:         fmt.Sprintf("%s 将 %s 移出了群聊", myName, targetLabel),
		})
	}
	m.reconcileRelayWatch(ctx)
	m.notifyUpdated(ctx)
	return m.Snapshot(ctx), nil
}

// TransferOwner lets the current group owner transfer ownership to another member in the group.
func (m *GroupManager) TransferOwner(ctx context.Context, groupID, targetDeviceID string) (GroupSnapshotView, error) {
	groupID = strings.TrimSpace(groupID)
	targetDeviceID = strings.TrimSpace(targetDeviceID)
	if !IsSafeGroupIdentifier(groupID) {
		return GroupSnapshotView{}, ErrInvalidGroupIdentifier
	}
	if targetDeviceID == "" {
		return GroupSnapshotView{}, ErrGroupMemberNotFound
	}
	g, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return GroupSnapshotView{}, err
	}
	if m.IsDirectChat(ctx, g) {
		return GroupSnapshotView{}, ErrDirectChatNoTransferOwner
	}
	targetLabel := groupMemberPublicLabel(m.resolvedMembers(ctx, g), targetDeviceID)

	var resp struct {
		OwnerDeviceID string                   `json:"ownerDeviceId"`
		Members       []relay.RoomMemberRecord `json:"members"`
	}
	reqPath := "/relay/rooms/" + url.PathEscape(g.ID) + "/owner"
	if err := m.doHubJSON(ctx, g.HubURL, http.MethodPost, reqPath, map[string]string{"deviceId": targetDeviceID}, &resp); err != nil {
		return GroupSnapshotView{}, mapOwnerActionHubErr(err)
	}

	m.applySyncedRosterAndOwner(ctx, g.ID, resp.Members, resp.OwnerDeviceID)

	if fresh, ferr := m.store.GetCatGroup(ctx, g.ID); ferr == nil && targetDeviceID != m.myDeviceID() {
		myName, myAvatar, _ := m.localProfile(ctx)
		_, _ = m.sendWireMessage(ctx, fresh, WireMessage{
			Version:      1,
			Kind:         "system",
			SenderName:   myName,
			SenderAvatar: myAvatar,
			SenderCats:   m.filterMyCats(ctx, fresh.MyCatIDs),
			Text:         fmt.Sprintf("%s 已将群主转让给 %s", myName, targetLabel),
		})
	}
	m.notifyUpdated(ctx)
	return m.Snapshot(ctx), nil
}

type detachedGroup struct {
	groupID string
	topicID string
}

func (m *GroupManager) applySyncedRosterAndOwner(ctx context.Context, groupID string, members []relay.RoomMemberRecord, ownerDeviceID string) {
	m.syncMu.Lock()
	defer m.syncMu.Unlock()
	if len(members) > 0 {
		_ = m.reconcileRoster(ctx, groupID, members)
	}
	if ownerID := strings.TrimSpace(ownerDeviceID); ownerID != "" {
		_ = m.store.UpdateCatGroupOwner(ctx, groupID, ownerID)
	}
}

func (m *GroupManager) addGroupMember(ctx context.Context, groupID string, target InviteTarget, myName string) (store.CatGroup, bool, error) {
	if strings.TrimSpace(target.DeviceID) == "" || strings.TrimSpace(target.SignPub) == "" {
		return store.CatGroup{}, false, errors.New("缺少好友设备公钥信息")
	}
	// Read hints under the same lock as the join. Otherwise sync can ACK and
	// prune newer profiles before the invitee is on the relay's recipient list.
	m.syncMu.Lock()
	defer m.syncMu.Unlock()

	g, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return g, false, err
	}
	members := m.resolvedMembers(ctx, g)
	hints := make([]InviteMemberHint, 0, len(members)+1)
	for _, mem := range members {
		hints = append(hints, InviteMemberHint{
			DeviceID:    mem.DeviceID,
			SignPub:     mem.SignPub,
			DisplayName: mem.DisplayName,
			Avatar:      mem.Avatar,
			Cats:        mem.Cats,
		})
	}
	roomKind := "group"
	if pid := strings.TrimSpace(g.DirectPeerID); pid != "" && pid != store.CatGroupModeMulti {
		roomKind = "direct"
	}
	inviteBytes, err := json.Marshal(InvitePayload{
		RoomID:      g.ID,
		HubURL:      g.HubURL,
		Name:        g.Name,
		RoomKeyB64:  g.RoomKeyB64,
		Epoch:       g.Epoch,
		RoomKind:    roomKind,
		InviterName: myName,
		Members:     hints,
	})
	if err != nil {
		return g, false, err
	}
	sealed, err := SealInviteForPeer(m.relayMgr.Identity(), target.DeviceID, target.SignPub, inviteBytes)
	if err != nil {
		return g, false, err
	}
	var resp struct {
		Added bool `json:"added"`
	}
	err = m.doHubJSON(ctx, g.HubURL, http.MethodPost, "/relay/rooms/"+url.PathEscape(g.ID)+"/members", map[string]any{
		"deviceId":     target.DeviceID,
		"signPub":      target.SignPub,
		"sealedInvite": sealed,
	}, &resp)
	if err == nil && resp.Added {
		_ = m.store.UpsertCatGroupMember(ctx, store.CatGroupMember{
			GroupID:     g.ID,
			DeviceID:    target.DeviceID,
			SignPub:     target.SignPub,
			DisplayName: target.DisplayName,
			Avatar:      store.SanitizeUserAvatarLenient(target.Avatar),
			Cats:        sanitizeGroupCats(target.Cats),
		})
	}
	return g, resp.Added, err
}

// cleanupDetachedGroups removes local topics/attachments and group rows for rooms where the hub
// authoritatively confirmed ErrRoomForbidden. It uses a detached timeout context so an expired
// multi-group sync ctx never aborts cleanup, and deletes the topic before the group row so any
// transient local failure stays recoverable on the next sync.
func (m *GroupManager) cleanupDetachedGroups(ctx context.Context, detached []detachedGroup) {
	if len(detached) == 0 {
		return
	}
	cleanCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()

	delTopic := m.deleteTopicHook()

	for _, item := range detached {
		if delTopic != nil && strings.TrimSpace(item.topicID) != "" {
			if err := delTopic(cleanCtx, item.topicID); err != nil {
				continue
			}
		}
		m.clearWorkingGroup(item.groupID)
		m.syncMu.Lock()
		_ = m.store.DeleteCatGroup(cleanCtx, item.groupID)
		m.syncMu.Unlock()
	}
}

func groupMemberPublicLabel(members []store.CatGroupMember, deviceID string) string {
	for _, mem := range members {
		if strings.TrimSpace(mem.DeviceID) == deviceID {
			if name := strings.TrimSpace(mem.DisplayName); name != "" {
				return name
			}
			break
		}
	}
	if len(deviceID) > 8 {
		return deviceID[:8]
	}
	return deviceID
}

func classifyHubError(statusCode int, raw []byte, err error) error {
	if errors.Is(err, relay.ErrRelayInvalidResponse) {
		return err
	}
	msg := strings.TrimSpace(string(raw))
	switch statusCode {
	case http.StatusConflict:
		if strings.Contains(msg, relay.ErrRoomMembersChanged.Error()) {
			return fmt.Errorf("%w: %s", relay.ErrRoomMembersChanged, msg)
		}
	case http.StatusForbidden:
		if strings.Contains(msg, relay.ErrRoomOwnerOnly.Error()) {
			return fmt.Errorf("%w: %s", relay.ErrRoomOwnerOnly, msg)
		}
		if strings.Contains(msg, relay.ErrRoomForbidden.Error()) {
			return fmt.Errorf("%w: %s", relay.ErrRoomForbidden, msg)
		}
	case http.StatusNotFound:
		if strings.Contains(msg, relay.ErrRoomNotFound.Error()) {
			return fmt.Errorf("%w: %s", relay.ErrRoomNotFound, msg)
		}
		if strings.Contains(msg, relay.ErrRoomMemberNotFound.Error()) {
			return fmt.Errorf("%w: %s", relay.ErrRoomMemberNotFound, msg)
		}
		return fmt.Errorf("%w: %v", errHubRouteUnsupported, err)
	case http.StatusMethodNotAllowed:
		return fmt.Errorf("%w: %v", errHubRouteUnsupported, err)
	case http.StatusBadRequest:
		if strings.Contains(msg, relay.ErrRoomCannotRemoveSelf.Error()) {
			return fmt.Errorf("%w: %s", relay.ErrRoomCannotRemoveSelf, msg)
		}
	}
	return err
}

func mapOwnerActionHubErr(err error) error {
	switch {
	case errors.Is(err, relay.ErrRoomOwnerOnly):
		return ErrGroupOwnerOnly
	case errors.Is(err, relay.ErrRoomMemberNotFound):
		return ErrGroupMemberNotFound
	case errors.Is(err, relay.ErrRoomCannotRemoveSelf):
		return ErrGroupCannotKickSelf
	case errors.Is(err, errHubRouteUnsupported):
		return ErrHubOwnerUnsupported
	default:
		return err
	}
}

// SendHumanMessage encrypts and appends a human message (with optional already-uploaded files) to the room.
// Optional allowedMembers binds the hub append to that roster so concurrent room joins fail closed with relay.ErrRoomMembersChanged.
func (m *GroupManager) SendHumanMessage(ctx context.Context, groupID, text string, files []GroupFileRef, allowedMembers ...string) (relay.RoomMessageRecord, WireMessage, error) {
	return m.SendHumanMessageWithQuote(ctx, groupID, text, files, nil, allowedMembers...)
}

// SendHumanMessageWithQuote encrypts and appends a human message with an optional structured quote.
func (m *GroupManager) SendHumanMessageWithQuote(ctx context.Context, groupID, text string, files []GroupFileRef, quote *store.MessageQuote, allowedMembers ...string) (relay.RoomMessageRecord, WireMessage, error) {
	g, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return relay.RoomMessageRecord{}, WireMessage{}, err
	}
	text = strings.TrimSpace(text)
	if text == "" && len(files) == 0 {
		return relay.RoomMessageRecord{}, WireMessage{}, errors.New("消息内容不能为空")
	}
	myName, _, _ := m.localProfile(ctx)
	members := m.resolvedMembers(ctx, g)
	isDirect := m.IsDirectChatWithMembers(g, members)
	wire := WireMessage{
		Version:    1,
		Kind:       "chat",
		SenderKind: "human",
		SenderName: myName,
		Quote:      store.StripLocalQuoteID(quote),
		Text:       text,
		Mentions:   ParseGroupMentionsForRoom(text, members, isDirect),
		Files:      files,
	}
	rec, err := m.sendWireMessage(ctx, g, wire, allowedMembers...)
	if err != nil {
		return relay.RoomMessageRecord{}, WireMessage{}, err
	}
	if len(files) > 0 && g.TopicID != "" {
		m.saveFileRefs(g.TopicID, files)
	}
	return rec, wire, nil
}

// SendCatMessage encrypts and sends ONLY a cat's final dialogue text (never local tool traces) to the room.
// Optional allowedMembers binds the hub append to that roster so concurrent room joins fail closed with relay.ErrRoomMembersChanged.
func (m *GroupManager) SendCatMessage(ctx context.Context, groupID, catID, catName, catColor, catAdapter, replyTo, text string, files []GroupFileRef, allowedMembers ...string) (relay.RoomMessageRecord, WireMessage, error) {
	g, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return relay.RoomMessageRecord{}, WireMessage{}, err
	}
	text = strings.TrimSpace(text)
	if text == "" && len(files) == 0 {
		return relay.RoomMessageRecord{}, WireMessage{}, nil
	}
	myName, _, _ := m.localProfile(ctx)
	members := m.resolvedMembers(ctx, g)
	isDirect := m.IsDirectChatWithMembers(g, members)
	wire := WireMessage{
		Version:    1,
		Kind:       "chat",
		SenderKind: "cat",
		SenderName: myName,
		CatID:      strings.TrimSpace(catID),
		CatName:    strings.TrimSpace(catName),
		CatColor:   strings.TrimSpace(catColor),
		CatAdapter: strings.TrimSpace(catAdapter),
		ReplyTo:    strings.TrimSpace(replyTo),
		Text:       text,
		Mentions:   ParseGroupMentionsForRoom(text, members, isDirect),
		Files:      files,
	}
	rec, err := m.sendWireMessage(ctx, g, wire, allowedMembers...)
	if err != nil {
		return relay.RoomMessageRecord{}, WireMessage{}, err
	}
	if len(files) > 0 && g.TopicID != "" {
		m.saveFileRefs(g.TopicID, files)
	}
	return rec, wire, nil
}

// BroadcastWorking sends a transient (non-persisted) "cat working / stopped" status to online room peers.
func (m *GroupManager) BroadcastWorking(ctx context.Context, groupID, catID, catName string, working bool) {
	g, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return
	}
	myName, _, _ := m.localProfile(ctx)
	payload := WorkingPayload{
		DeviceID:  m.myDeviceID(),
		OwnerName: myName,
		CatID:     strings.TrimSpace(catID),
		CatName:   strings.TrimSpace(catName),
		Working:   working,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	ct, err := SealGroupPayload(g.RoomKeyB64, g.ID, g.Epoch, raw)
	if err != nil {
		return
	}
	if !IsSafeGroupIdentifier(g.ID) {
		return
	}
	_ = m.doHubJSON(ctx, g.HubURL, http.MethodPost, "/relay/rooms/"+url.PathEscape(g.ID)+"/working", map[string]string{"ct": ct}, nil)
}

func (m *GroupManager) sendWireMessage(ctx context.Context, g store.CatGroup, wire WireMessage, allowedMembers ...string) (relay.RoomMessageRecord, error) {
	if !IsSafeGroupIdentifier(g.ID) {
		return relay.RoomMessageRecord{}, ErrInvalidGroupIdentifier
	}
	if m.relayMgr == nil || m.relayMgr.Identity() == nil {
		return relay.RoomMessageRecord{}, errors.New("relay identity unavailable")
	}
	randBytes, err := relay.RandomBytes(10)
	if err != nil {
		return relay.RoomMessageRecord{}, err
	}
	msgID := "gm_" + relay.B64U(randBytes)
	signedPlain, err := SignGroupWireMessage(m.relayMgr.Identity(), g.ID, g.Epoch, msgID, wire)
	if err != nil {
		return relay.RoomMessageRecord{}, err
	}
	ct, err := SealGroupPayload(g.RoomKeyB64, g.ID, g.Epoch, signedPlain)
	if err != nil {
		return relay.RoomMessageRecord{}, err
	}
	body := map[string]any{
		"msgId":      msgID,
		"epoch":      g.Epoch,
		"ct":         ct,
		"hideSender": true,
	}
	if len(allowedMembers) > 0 {
		body["allowedMembers"] = allowedMembers
	}
	var rec relay.RoomMessageRecord
	if err := m.doHubJSON(ctx, g.HubURL, http.MethodPost, "/relay/rooms/"+url.PathEscape(g.ID)+"/messages", body, &rec); err != nil {
		return relay.RoomMessageRecord{}, err
	}
	// Populate local authenticated sender for immediate caller use (relay stores empty sender_device_id when all members are v2).
	if rec.SenderDeviceID == "" {
		rec.SenderDeviceID = m.myDeviceID()
	}
	// Only advance last_synced_seq when this message is strictly contiguous with our local cursor
	// so sending a message before catching up never skips earlier missed messages.
	if cur, cerr := m.store.GetCatGroup(ctx, g.ID); cerr == nil && rec.Seq == cur.LastSyncedSeq+1 {
		_ = m.store.UpdateCatGroupSyncSeq(ctx, g.ID, rec.Seq)
	}
	return rec, nil
}
