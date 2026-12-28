package friends

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func findExposedCatByID(exposed []FriendCat, agentID string) (FriendCat, bool) {
	aid := strings.TrimSpace(agentID)
	if aid == "" {
		return FriendCat{}, false
	}
	for _, c := range exposed {
		if strings.TrimSpace(c.ID) == aid {
			return c, true
		}
	}
	return FriendCat{}, false
}

func incomingPacketDedupKey(friendDeviceID, namespace, reqID string, raw []byte) string {
	if reqID != "" {
		if namespace != "" {
			return friendDeviceID + ":" + namespace + ":" + reqID
		}
		return friendDeviceID + ":" + reqID
	}
	sum := sha256.Sum256(raw)
	if namespace != "" {
		return friendDeviceID + ":" + namespace + ":raw:" + hex.EncodeToString(sum[:])
	}
	return friendDeviceID + ":raw:" + hex.EncodeToString(sum[:])
}

func (m *Manager) prepareIncomingFriendPayload(friend Friend, req messagePayload) (Friend, error) {
	if !m.allowIncomingFriendMessage(friend.DeviceID, time.Now()) {
		return friend, ErrRateLimited
	}
	if strings.TrimSpace(req.Text) == "" && len(req.Files) == 0 {
		return friend, errors.New("empty incoming message")
	}
	_ = m.store.syncPeerInfo(friend.DeviceID, "", req.SenderAvatar, req.SenderLANAddrs, sanitizeFriendCats(req.SenderCats), true)
	if refreshed, exists := m.store.getFriend(friend.DeviceID); exists {
		friend = refreshed
	}
	return friend, nil
}

func (m *Manager) sealIncomingMessageAck(
	ctx context.Context,
	id *relay.IdentityKey,
	friend Friend,
	expectedPub []byte,
	reqID, targetCatName string,
	via TransportVia,
) ([]byte, error) {
	m.recordLiveState(friend.DeviceID, via, 0, "", via == ViaRelay)
	m.notifyUpdated()

	st := m.store.snapshot()
	myCats, _ := m.ExposedCatsForFriend(ctx, friend.DeviceID)
	ackBytes, err := json.Marshal(messageAckPayload{
		ReqID:     reqID,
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

// sanitizeDirectWireQuote prepares a structured quote for 1:1 P2P direct chat transmission:
// strips local MessageID, clears Seq/GroupMsgID (direct chat has no shared room sequence), and
// clears SenderName for peer-authored quotes so local friend remarks never cross the wire.
func sanitizeDirectWireQuote(raw *store.MessageQuote, myDeviceID string) *store.MessageQuote {
	q := store.StripLocalQuoteID(raw)
	if q == nil {
		return nil
	}
	q.Seq = 0
	q.GroupMsgID = ""
	myID := strings.TrimSpace(myDeviceID)
	if myID == "" || strings.TrimSpace(q.SenderDeviceID) != myID {
		q.SenderName = ""
	}
	return store.SanitizeMessageQuote(q)
}

func sanitizeIncomingDirectQuote(raw *store.MessageQuote) *store.MessageQuote {
	q := store.StripLocalQuoteID(raw)
	if q == nil {
		return nil
	}
	q.Seq = 0
	q.GroupMsgID = ""
	return store.SanitizeMessageQuote(q)
}

func (m *Manager) processIncomingDirectChat(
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

	m.mu.RLock()
	handler := m.onMessage
	m.mu.RUnlock()
	if handler == nil && len(req.Files) > 0 {
		return nil, errors.New("friend file receiver unavailable")
	}

	var res IncomingResult
	if handler != nil {
		var herr error
		res, herr = handler(ctx, IncomingMessage{
			Friend:      friend,
			DirectChat:  true,
			FromHuman:   req.FromHuman,
			FromCatID:   strings.TrimSpace(req.FromCatID),
			FromCatName: sanitizeDisplayLabel(req.FromCatName, 48),
			CatColor:    sanitizeDisplayLabel(req.CatColor, 24),
			CatAdapter:  sanitizeDisplayLabel(req.CatAdapter, 32),
			ReplyTo:     sanitizeDisplayLabel(req.ReplyTo, 48),
			Quote:       sanitizeIncomingDirectQuote(req.Quote),
			Mentions:    req.Mentions,
			Text:        req.Text,
			Files:       req.Files,
			Via:         via,
		})
		if herr != nil {
			return nil, herr
		}
	}
	if _, _, err := m.finishIncomingDelivery(ctx, res, ""); err != nil {
		return nil, err
	}
	return m.sealIncomingMessageAck(ctx, id, friend, expectedPub, req.ReqID, "", via)
}
