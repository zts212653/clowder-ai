package friends

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"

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
		m.mu.RLock()
		renameFn := m.renameTopicFn
		m.mu.RUnlock()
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
func (m *GroupManager) LeaveGroup(ctx context.Context, groupID string) (dissolved bool, err error) {
	g, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return false, err
	}
	myName, _, _ := m.localProfile(ctx)
	leaveText := fmt.Sprintf("%s 退出了群聊", myName)
	if m.IsDirectChat(ctx, g) {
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
	_ = m.doHubJSON(ctx, g.HubURL, http.MethodDelete, "/relay/rooms/"+url.PathEscape(g.ID)+"/members/me", nil, &res)

	topicID := g.TopicID
	m.clearWorkingGroup(g.ID)
	// Drain any sync that read the pre-leave roster before deleting local state.
	m.syncMu.Lock()
	err = m.store.DeleteCatGroup(ctx, g.ID)
	m.syncMu.Unlock()
	if err != nil {
		return res.Dissolved, err
	}
	m.mu.RLock()
	delTopic := m.deleteTopicFn
	m.mu.RUnlock()
	if delTopic != nil && topicID != "" {
		_ = delTopic(ctx, topicID)
	}
	m.reconcileRelayWatch(ctx)
	m.notifyUpdated(ctx)
	return res.Dissolved, nil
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
