package friends

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// SendHumanMessage encrypts and appends a human message (with optional already-uploaded files) to the room.
// Optional allowedMembers binds the hub append to that roster so concurrent room joins fail closed with relay.ErrRoomMembersChanged.
func (m *GroupManager) SendHumanMessage(ctx context.Context, groupID, text string, files []GroupFileRef, allowedMembers ...string) (relay.RoomMessageRecord, WireMessage, error) {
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
	wire := WireMessage{
		Version:    1,
		Kind:       "chat",
		SenderKind: "human",
		SenderName: myName,
		Text:       text,
		Mentions:   ParseGroupMentions(text, members),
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
		Mentions:   ParseGroupMentions(text, members),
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
