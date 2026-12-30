package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const friendWakeAction = "friend.wake"

type friendWakePayload struct {
	FriendDeviceID string   `json:"friendDeviceId"`
	MessageID      string   `json:"messageId"`
	WakeAgentIDs   []string `json:"wakeAgentIds"`
	SenderName     string   `json:"senderName,omitempty"`
}

func friendCatsToGroupCats(cats []friends.FriendCat) ([]store.CatGroupCat, []string) {
	out := make([]store.CatGroupCat, 0, len(cats))
	ids := make([]string, 0, len(cats))
	for _, c := range cats {
		cid := strings.TrimSpace(c.ID)
		if cid != "" {
			ids = append(ids, cid)
		}
		out = append(out, store.CatGroupCat{
			ID:      cid,
			Name:    strings.TrimSpace(c.Name),
			Color:   strings.TrimSpace(c.Color),
			Avatar:  strings.TrimSpace(c.Avatar),
			Adapter: strings.TrimSpace(c.Adapter),
		})
	}
	return out, ids
}

func (s *Server) buildDirectFriendVirtualMembers(ctx context.Context, f friends.Friend) (members []store.CatGroupMember, myAllowedIDs []string, myCats []store.CatGroupCat) {
	myID := strings.TrimSpace(s.groupMyDeviceID())
	prof := s.resolveUserProfile(ctx)
	myName := strings.TrimSpace(prof.Name)
	if myName == "" {
		myName = "我的猫咖"
	}
	if fm := s.friendsManager(); fm != nil {
		exposed, _ := fm.ExposedCatsForFriend(ctx, f.DeviceID)
		myCats, myAllowedIDs = friendCatsToGroupCats(exposed)
	}
	peerCats, _ := friendCatsToGroupCats(f.Cats)
	members = []store.CatGroupMember{
		{
			DeviceID:    myID,
			DisplayName: myName,
			Avatar:      prof.Avatar,
			Cats:        myCats,
			Online:      true,
		},
		{
			DeviceID:    strings.TrimSpace(f.DeviceID),
			DisplayName: strings.TrimSpace(f.Name),
			Avatar:      f.Avatar,
			Cats:        peerCats,
		},
	}
	return members, myAllowedIDs, myCats
}

func resolveMentionedLocalCatIDs(
	mentions []friends.GroupMention,
	myDeviceID string,
	myAllowedIDs []string,
	myCats []store.CatGroupCat,
	verifyText string,
) []string {
	if myDeviceID == "" || len(myAllowedIDs) == 0 || len(mentions) == 0 {
		return nil
	}
	allowed := make(map[string]struct{}, len(myAllowedIDs))
	for _, id := range myAllowedIDs {
		allowed[strings.TrimSpace(id)] = struct{}{}
	}
	catNameByID := make(map[string]string, len(myCats))
	for _, c := range myCats {
		catNameByID[strings.TrimSpace(c.ID)] = strings.TrimSpace(c.Name)
	}
	out := make([]string, 0)
	seen := make(map[string]struct{})
	for _, mn := range mentions {
		kind := strings.ToLower(strings.TrimSpace(mn.Kind))
		if kind == friends.GroupMentionKindHuman || kind == friends.GroupMentionKindAll {
			continue
		}
		if strings.TrimSpace(mn.DeviceID) != myDeviceID {
			continue
		}
		cid := strings.TrimSpace(mn.CatID)
		if cid == "" {
			for _, c := range myCats {
				if strings.EqualFold(strings.TrimSpace(c.Name), strings.TrimSpace(mn.CatName)) {
					cid = strings.TrimSpace(c.ID)
					break
				}
			}
		}
		if cid == "" {
			continue
		}
		if _, ok := allowed[cid]; !ok {
			continue
		}
		if verifyText != "" {
			cname := catNameByID[cid]
			if cname == "" {
				cname = strings.TrimSpace(mn.CatName)
			}
			if !friends.TextHasExplicitCatMention(verifyText, cname) {
				continue
			}
		}
		if _, dup := seen[cid]; dup {
			continue
		}
		seen[cid] = struct{}{}
		out = append(out, cid)
	}
	return out
}

func (s *Server) previewFriendDirectRouting(ctx context.Context, tp store.Topic, content string) engine.RoutingDecision {
	dec := engine.RoutingDecision{
		TargetAgentIDs: []string{},
		Mode:           engine.ModeIdeate,
		Explicit:       false,
		Layer:          "friend_direct_mention",
		Reason:         "好友对话未显式 @ 猫（普通发言不唤醒）",
	}
	fm := s.friendsManager()
	if fm == nil || strings.TrimSpace(content) == "" {
		return dec
	}
	peerID := store.FriendDeviceIDFromExternalKey(tp.ExternalKey)
	f, ok := fm.GetFriend(peerID)
	if !ok {
		return dec
	}
	members, myAllowed, myCats := s.buildDirectFriendVirtualMembers(ctx, f)
	mentions := friends.ParseGroupMentionsForRoom(content, members, true)
	localTargets := resolveMentionedLocalCatIDs(mentions, s.groupMyDeviceID(), myAllowed, myCats, "")
	if len(localTargets) > 0 {
		dec.TargetAgentIDs = localTargets
		dec.Explicit = true
		dec.Reason = "好友对话显式点名"
	}
	return dec
}

func (s *Server) handlePostFriendDirectMessage(
	w http.ResponseWriter,
	r *http.Request,
	tp store.Topic,
	senderName, content string,
	attachments []store.Attachment,
	quote *store.MessageQuote,
) {
	fm := s.friendsManager()
	if fm == nil || s.engine == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	peerID := store.FriendDeviceIDFromExternalKey(tp.ExternalKey)
	f, ok := fm.GetFriend(peerID)
	if !ok {
		writeErr(w, http.StatusNotFound, friends.ErrFriendNotFound)
		return
	}
	if strings.TrimSpace(content) == "" && len(attachments) == 0 {
		writeErr(w, http.StatusBadRequest, errors.New("消息内容和附件不能同时为空"))
		return
	}
	if len(attachments) > friends.MaxFriendFilesPerMessage {
		writeErr(w, http.StatusBadRequest, friends.ErrTooManyFriendFiles)
		return
	}

	members, myAllowed, myCats := s.buildDirectFriendVirtualMembers(r.Context(), f)
	mentions := friends.ParseGroupMentionsForRoom(content, members, true)
	localTargets := resolveMentionedLocalCatIDs(mentions, s.groupMyDeviceID(), myAllowed, myCats, "")

	filePaths := make([]string, 0, len(attachments))
	fileNames := make([]string, 0, len(attachments))
	for _, att := range attachments {
		if fp := strings.TrimSpace(att.Path); fp != "" {
			filePaths = append(filePaths, fp)
			fileNames = append(fileNames, strings.TrimSpace(att.Name))
		}
	}

	sendRes, sendErr := fm.SendMessage(r.Context(), friends.SendRequest{
		FriendDeviceID: f.DeviceID,
		Text:           strings.TrimSpace(content),
		FilePaths:      filePaths,
		FileNames:      fileNames,
		Quote:          store.StripLocalQuoteID(quote),
		Mentions:       mentions,
		DirectChat:     true,
		DirectHuman:    true,
		IsFriendTopic:  true,
		LocalTopicID:   tp.ID,
	})
	offline := false
	errText := ""
	if sendErr != nil {
		if errors.Is(sendErr, friends.ErrFriendOffline) {
			offline = true
			errText = sendRes.Error
		} else if errors.Is(sendErr, friends.ErrPeerDirectChatUnsupported) {
			writeErr(w, http.StatusBadRequest, sendErr)
			return
		} else {
			writeErr(w, groupSendHTTPStatus(sendErr), sendErr)
			return
		}
	}

	if strings.TrimSpace(senderName) == "" {
		senderName = s.resolveUserProfile(r.Context()).Name
	}
	res, err := s.engine.PostFriendDirectHumanMessage(r.Context(), engine.FriendDirectHumanPostInput{
		TopicID:             tp.ID,
		SenderName:          senderName,
		Content:             content,
		Attachments:         attachments,
		Quote:               quote,
		FriendDeviceID:      f.DeviceID,
		FriendName:          f.Name,
		Via:                 string(sendRes.Via),
		LatencyMS:           sendRes.LatencyMS,
		Offline:             offline,
		ErrorText:           errText,
		LocalTargetAgentIDs: localTargets,
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

func (s *Server) handleIncomingFriendDirectMessage(ctx context.Context, mgr *friends.Manager, msg friends.IncomingMessage) (friends.IncomingResult, error) {
	if s.engine == nil {
		return friends.IncomingResult{}, nil
	}
	myID := strings.TrimSpace(s.groupMyDeviceID())
	members, myAllowed, myCats := s.buildDirectFriendVirtualMembers(ctx, msg.Friend)

	// Union verified wire mentions (tolerating peer's local remark for us) with local text mentions,
	// strictly intersected with cats exposed to this friend AND verified against visible text.
	verifiedWire := resolveMentionedLocalCatIDs(msg.Mentions, myID, myAllowed, myCats, msg.Text)
	parsedLocal := resolveMentionedLocalCatIDs(friends.ParseGroupMentionsForRoom(msg.Text, members, true), myID, myAllowed, myCats, "")
	wakeIDs := make([]string, 0, len(verifiedWire)+len(parsedLocal))
	seen := make(map[string]struct{}, len(verifiedWire)+len(parsedLocal))
	for _, id := range append(verifiedWire, parsedLocal...) {
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		wakeIDs = append(wakeIDs, id)
	}

	allowedWake := wakeIDs
	needConfirm := false
	if len(wakeIDs) > 0 && (friends.EffectiveReplyPolicy(msg.Friend) != friends.ReplyPolicyAuto || !friends.ShouldAutoWakeCat(msg.Friend)) {
		allowedWake = nil
		needConfirm = !msg.Friend.Muted
	}

	var prepareAtts func(topicID string) ([]store.Attachment, error)
	var prepared []store.Attachment
	if len(msg.Files) > 0 {
		prepareAtts = func(topicID string) ([]store.Attachment, error) {
			var err error
			prepared, err = s.materializeIncomingFriendAttachments(ctx, mgr, msg.Friend.DeviceID, topicID, msg.Files)
			return prepared, err
		}
	}

	out, err := s.engine.DeliverFriendDirectIncoming(ctx, engine.FriendDirectIncomingDelivery{
		FriendDeviceID:     msg.Friend.DeviceID,
		FriendName:         msg.Friend.Name,
		SelfDeviceID:       myID,
		SelfName:           strings.TrimSpace(s.resolveUserProfile(ctx).Name),
		FromHuman:          msg.FromHuman,
		FromCatName:        msg.FromCatName,
		CatColor:           msg.CatColor,
		CatAdapter:         msg.CatAdapter,
		ReplyTo:            msg.ReplyTo,
		Quote:              msg.Quote,
		Via:                string(msg.Via),
		Text:               msg.Text,
		PrepareAttachments: prepareAtts,
		AutoAuth:           len(allowedWake) > 0,
		WakeLocalAgentIDs:  allowedWake,
	})
	if err != nil {
		removeFriendAttachments(prepared)
		return friends.IncomingResult{}, err
	}
	if needConfirm && out.MessageID != "" && len(wakeIDs) > 0 {
		s.proposeFriendWakeApproval(ctx, out.TopicID, out.MessageID, msg.Friend.DeviceID, msg.Friend.Name, wakeIDs)
	}
	return friends.IncomingResult{
		LocalTopicID: out.TopicID,
	}, nil
}

func (s *Server) resolveFriendDirectPrompt(topicID string, loc i18n.Locale) string {
	if s.store == nil {
		return ""
	}
	ctx := context.Background()
	tp, err := s.store.GetTopic(ctx, topicID)
	if err != nil || !store.IsFriendTopicExternalKey(tp.ExternalKey) {
		return ""
	}
	fm := s.friendsManager()
	if fm == nil {
		return ""
	}
	peerID := store.FriendDeviceIDFromExternalKey(tp.ExternalKey)
	f, ok := fm.GetFriend(peerID)
	if !ok {
		return ""
	}
	members, _, _ := s.buildDirectFriendVirtualMembers(ctx, f)
	return engine.BuildGroupSystemPrompt(f.Name, members, true, loc)
}

func (s *Server) handleFriendDirectCatReply(ctx context.Context, topicID string, agent store.Agent, replyTo string, msg store.Message) {
	fm := s.friendsManager()
	if fm == nil || s.store == nil || s.engine == nil {
		return
	}
	sendCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	tp, err := s.store.GetTopic(sendCtx, topicID)
	if err != nil || !store.IsFriendTopicExternalKey(tp.ExternalKey) {
		return
	}
	peerID := store.FriendDeviceIDFromExternalKey(tp.ExternalKey)
	f, ok := fm.GetFriend(peerID)
	if !ok {
		return
	}
	text := strings.TrimSpace(msg.Content)
	if text == "" {
		return
	}
	catName := strings.TrimSpace(agent.DisplayName)
	if catName == "" {
		catName = strings.TrimSpace(agent.Name)
	}
	members, myAllowed, myCats := s.buildDirectFriendVirtualMembers(sendCtx, f)
	agentExposed := false
	for _, allowedID := range myAllowed {
		if allowedID == agent.ID {
			agentExposed = true
			break
		}
	}
	if !agentExposed {
		s.engine.PublishFriendDirectNotice(topicID, fmt.Sprintf("%s 当前已不再向 %s 开放，本条回复未同步给对方", catName, f.Name))
		return
	}
	mentions := friends.ParseGroupMentionsForRoom(text, members, true)

	_, sendErr := fm.SendMessage(sendCtx, friends.SendRequest{
		FriendDeviceID: f.DeviceID,
		Text:           text,
		LocalTopicID:   topicID,
		LocalAgentID:   agent.ID,
		LocalCatName:   catName,
		CatColor:       agent.Color,
		CatAdapter:     agent.Adapter,
		ReplyTo:        strings.TrimSpace(replyTo),
		Mentions:       mentions,
		DirectChat:     true,
		DirectHuman:    false,
		IsFriendTopic:  true,
	})
	if sendErr != nil {
		if errors.Is(sendErr, friends.ErrNoExposedCat) {
			s.engine.PublishFriendDirectNotice(topicID, fmt.Sprintf("%s 当前已不再向 %s 开放，本条回复未同步给对方", catName, f.Name))
		} else if errors.Is(sendErr, friends.ErrFriendOffline) {
			s.engine.PublishFriendDirectNotice(topicID, fmt.Sprintf("%s 当前离线，%s 的本条回复未同步给对方", f.Name, catName))
		} else {
			s.engine.PublishFriendDirectNotice(topicID, fmt.Sprintf("同步 %s 的回复给 %s 失败：%v", catName, f.Name, sendErr))
		}
		return
	}

	// Same-host multi-cat relay when our local cat @-mentions another local exposed cat.
	localTargets := resolveMentionedLocalCatIDs(mentions, s.groupMyDeviceID(), myAllowed, myCats, "")
	relayTargets := make([]string, 0, len(localTargets))
	for _, tid := range localTargets {
		if tid != agent.ID {
			relayTargets = append(relayTargets, tid)
		}
	}
	if len(relayTargets) > 0 {
		if msg.EventMeta != nil && msg.EventMeta.TopicKey == "auth=auto" {
			s.engine.WakeGroupLocalCatsAuto(sendCtx, topicID, f.Name, msg, relayTargets)
		} else {
			s.engine.WakeGroupLocalCats(sendCtx, topicID, f.Name, msg, relayTargets)
		}
	}
}

func (s *Server) filterCurrentFriendWakeTargets(ctx context.Context, peerDeviceID string, candidateIDs []string) ([]string, []string, error) {
	fm := s.friendsManager()
	if fm == nil {
		return nil, nil, errors.New("friends manager unavailable")
	}
	exposed, _ := fm.ExposedCatsForFriend(ctx, peerDeviceID)
	allowed := make(map[string]struct{}, len(exposed))
	for _, c := range exposed {
		allowed[strings.TrimSpace(c.ID)] = struct{}{}
	}
	agents, err := s.listResolvedAgents(ctx)
	if err != nil {
		return nil, nil, err
	}
	byID := make(map[string]store.Agent, len(agents))
	for _, a := range agents {
		if a.IsCallable() {
			byID[a.ID] = a
		}
	}
	validIDs := make([]string, 0, len(candidateIDs))
	targetNames := make([]string, 0, len(candidateIDs))
	seen := make(map[string]struct{}, len(candidateIDs))
	for _, rawID := range candidateIDs {
		id := strings.TrimSpace(rawID)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		if _, ok := allowed[id]; !ok {
			continue
		}
		ag, ok := byID[id]
		if !ok {
			continue
		}
		seen[id] = struct{}{}
		validIDs = append(validIDs, id)
		name := strings.TrimSpace(ag.DisplayName)
		if name == "" {
			name = ag.Name
		}
		targetNames = append(targetNames, name)
	}
	return validIDs, targetNames, nil
}

type friendWakeHandler struct{ s *Server }

func (friendWakeHandler) ActionType() string  { return friendWakeAction }
func (friendWakeHandler) ActionLabel() string { return "好友对话 @ 唤醒本机猫" }
func (friendWakeHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeNever
}

func (h friendWakeHandler) Validate(ctx context.Context, tp store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	var p friendWakePayload
	var result engine.ApprovalValidation
	if err := json.Unmarshal(raw, &p); err != nil {
		return result, err
	}
	p.FriendDeviceID = strings.TrimSpace(p.FriendDeviceID)
	p.MessageID = strings.TrimSpace(p.MessageID)
	if p.FriendDeviceID == "" || p.MessageID == "" {
		return result, errors.New("缺少好友或触发消息标识")
	}
	fm := h.s.friendsManager()
	if fm == nil {
		return result, errors.New("friends manager unavailable")
	}
	f, ok := fm.GetFriend(p.FriendDeviceID)
	if !ok {
		return result, friends.ErrFriendNotFound
	}
	if tp.ID == "" || tp.ExternalKey != store.FriendTopicExternalKey(f.DeviceID) {
		return result, errors.New("审批话题与目标好友不匹配")
	}
	srcMsg, err := h.s.store.GetMessage(ctx, p.MessageID)
	if err != nil {
		return result, errors.New("触发消息已不存在")
	}
	if srcMsg.TopicID != tp.ID ||
		srcMsg.SenderType != store.SenderEvent ||
		srcMsg.EventMeta == nil ||
		srcMsg.EventMeta.EventType != engine.FriendDirectEventType ||
		strings.TrimSpace(srcMsg.EventMeta.SourceID) != "friend:"+f.DeviceID {
		return result, errors.New("触发消息不是该好友对话的外部来信")
	}

	validIDs, targetNames, err := h.s.filterCurrentFriendWakeTargets(ctx, f.DeviceID, p.WakeAgentIDs)
	if err != nil {
		return result, err
	}
	verifiedIDs := make([]string, 0, len(validIDs))
	verifiedNames := make([]string, 0, len(targetNames))
	for i, id := range validIDs {
		if friends.TextHasExplicitCatMention(srcMsg.Content, targetNames[i]) {
			verifiedIDs = append(verifiedIDs, id)
			verifiedNames = append(verifiedNames, targetNames[i])
		}
	}
	if len(verifiedIDs) == 0 {
		return result, errors.New("触发消息未显式 @ 当前开放的本机猫")
	}
	p.WakeAgentIDs = verifiedIDs
	p.SenderName = f.Name

	result.Title = fmt.Sprintf("%s 在好友对话中 @ 了 %s", f.Name, strings.Join(verifiedNames, "、"))
	result.OverrideMetadata = true
	preview := []store.ApprovalPreviewRow{
		{Label: "好友", Value: f.Name},
		{Label: "待唤醒本机猫", Value: strings.Join(verifiedNames, "、")},
	}
	if text := truncateApprovalPreviewRunes(srcMsg.Content, maxGroupWakePreviewRunes); text != "" {
		preview = append(preview, store.ApprovalPreviewRow{Label: "触发消息", Value: text, Mono: true})
	}
	result.Preview = preview
	result.NormalizedPayload, err = json.Marshal(p)
	return result, err
}

func (h friendWakeHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	var p friendWakePayload
	if err := json.Unmarshal([]byte(a.PayloadJSON), &p); err != nil {
		return nil, "", err
	}
	fm := h.s.friendsManager()
	if fm == nil || h.s.engine == nil {
		return nil, "", errors.New("friends manager unavailable")
	}
	f, ok := fm.GetFriend(p.FriendDeviceID)
	if !ok {
		return nil, "", friends.ErrFriendNotFound
	}
	srcMsg, err := h.s.store.GetMessage(ctx, p.MessageID)
	if err != nil {
		return nil, "", errors.New("触发消息已不存在")
	}
	validIDs, targetNames, err := h.s.filterCurrentFriendWakeTargets(ctx, f.DeviceID, p.WakeAgentIDs)
	if err != nil {
		return nil, "", err
	}
	if len(validIDs) == 0 {
		return nil, "", errors.New("目标本机猫当前未向该好友开放或不可调用")
	}
	h.s.engine.WakeGroupLocalCats(ctx, a.TopicID, f.Name, srcMsg, validIDs)
	return map[string]any{"ok": true, "woken": validIDs}, fmt.Sprintf("已唤醒 %s 回复 %s", strings.Join(targetNames, "、"), f.Name), nil
}

func (s *Server) proposeFriendWakeApproval(ctx context.Context, topicID, msgID, friendDeviceID, friendName string, wakeIDs []string) {
	payload, err := json.Marshal(friendWakePayload{
		FriendDeviceID: friendDeviceID,
		MessageID:      msgID,
		WakeAgentIDs:   wakeIDs,
		SenderName:     friendName,
	})
	if err != nil {
		log.Printf("warn: marshal friend.wake approval payload failed (friend=%s msg=%s): %v", friendDeviceID, msgID, err)
		return
	}
	allow := false
	if _, err := s.engine.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID:         topicID,
		SourceMessageID: msgID,
		Kind:            store.ApprovalKindAction,
		ActionType:      friendWakeAction,
		Payload:         payload,
		AllowNote:       &allow,
	}); err != nil {
		log.Printf("warn: create friend.wake approval failed (friend=%s msg=%s): %v", friendDeviceID, msgID, err)
		if s.store != nil {
			_, _ = s.store.CreateMessage(ctx, store.Message{
				TopicID:    topicID,
				SenderType: store.SenderSystem,
				SenderName: "system",
				Content:    fmt.Sprintf("收到好友对话 @ 唤醒请求（来自 %s），生成审批卡失败（%v），请在对话中手动 @ 本机猫放行。", friendName, err),
				Status:     store.StatusComplete,
			})
		}
	}
}

// ensureDirectFriendGroupTopic unifies 1-on-1 friend conversations onto the standard Cat Group
// room model (a normal 2-person cat group). It performs a fail-closed hub sync before checking
// existing memberships so an expanded 3+ person group is never mistaken for a 2-person chat,
// builds the invite directly from the exact friend record without exposing local aliases, and
// honors per-friend exposed-cat privacy boundaries strictly.
func (s *Server) ensureDirectFriendGroupTopic(ctx context.Context, f friends.Friend) (store.Topic, int, error) {
	s.remoteState.directGroupMu.Lock()
	defer s.remoteState.directGroupMu.Unlock()

	if fm := s.friendsManager(); fm != nil {
		if fresh, ok := fm.GetFriend(f.DeviceID); ok {
			f = fresh
		}
	}
	myID := strings.TrimSpace(s.groupMyDeviceID())
	peerID := strings.TrimSpace(f.DeviceID)
	if myID == "" || peerID == "" {
		return store.Topic{}, http.StatusServiceUnavailable, errors.New("relay identity unavailable")
	}
	if strings.TrimSpace(f.SignPub) == "" {
		return store.Topic{}, http.StatusBadRequest, errors.New("缺少好友设备公钥信息，无法创建群聊")
	}

	syncCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	activeRoomMembers, err := s.remoteState.groups.SyncRoomsStrict(syncCtx)
	cancel()
	if err != nil {
		return store.Topic{}, http.StatusBadGateway, err
	}

	fm := s.friendsManager()
	if fm == nil {
		return store.Topic{}, http.StatusServiceUnavailable, errors.New("friends manager unavailable")
	}
	confirmedFriend, myCats, ok := fm.ExposedCatsForConfirmedFriend(ctx, peerID)
	if !ok {
		return store.Topic{}, http.StatusNotFound, friends.ErrFriendNotFound
	}
	if strings.TrimSpace(confirmedFriend.SignPub) == "" {
		return store.Topic{}, http.StatusBadRequest, errors.New("缺少好友设备公钥信息，无法创建群聊")
	}

	if g, ok := s.findExistingDirectFriendGroup(ctx, myID, peerID, activeRoomMembers); ok {
		needSave := false
		if strings.TrimSpace(g.DirectPeerID) == "" {
			g.DirectPeerID = peerID
			needSave = true
		}
		if g.WakePolicy == store.GroupWakeAll {
			g.WakePolicy = store.GroupWakeConfirm
			needSave = true
		}
		if needSave && s.store != nil {
			if upgraded, uerr := s.store.UpsertCatGroup(ctx, g); uerr == nil {
				g = upgraded
				s.remoteState.groups.NotifyUpdated(ctx)
			}
		}
		tp, err := s.engine.EnsureGroupTopic(ctx, g.ID, g.Name)
		if err != nil {
			return store.Topic{}, http.StatusInternalServerError, err
		}
		return tp, http.StatusOK, nil
	}

	myCatIDs := make([]string, 0, len(myCats))
	for _, c := range myCats {
		if cid := strings.TrimSpace(c.ID); cid != "" {
			myCatIDs = append(myCatIDs, cid)
		}
	}

	groupName := s.defaultDirectFriendGroupName(ctx)
	created, err := s.remoteState.groups.CreateDirectChat(ctx, groupName, myCatIDs, friendToInviteTarget(confirmedFriend), "")
	if err != nil {
		return store.Topic{}, http.StatusBadGateway, err
	}
	tp, err := s.engine.EnsureGroupTopic(ctx, created.ID, created.Name)
	if err != nil {
		return store.Topic{}, http.StatusInternalServerError, err
	}
	return tp, http.StatusOK, nil
}

func (s *Server) findExistingDirectFriendGroup(ctx context.Context, myID, peerID string, activeRoomMembers map[string][]string) (store.CatGroup, bool) {
	if s.store == nil {
		return store.CatGroup{}, false
	}
	groups, err := s.store.ListCatGroups(ctx)
	if err != nil {
		return store.CatGroup{}, false
	}
	for _, g := range groups {
		mode := strings.TrimSpace(g.DirectPeerID)
		if mode == store.CatGroupModeMulti || (mode != "" && mode != peerID) {
			continue
		}
		if mode == "" && !store.IsDefaultDirectRoomName(g.Name) {
			continue
		}
		memberIDs, alive := activeRoomMembers[g.ID]
		if alive && isExactDirectPairMembers(memberIDs, myID, peerID) {
			return g, true
		}
	}
	return store.CatGroup{}, false
}

func isExactDirectPairMembers(memberIDs []string, myID, peerID string) bool {
	seen := make(map[string]struct{}, len(memberIDs))
	for _, id := range memberIDs {
		if trimmed := strings.TrimSpace(id); trimmed != "" {
			seen[trimmed] = struct{}{}
		}
	}
	if len(seen) != 2 {
		return false
	}
	_, hasMe := seen[myID]
	_, hasPeer := seen[peerID]
	return hasMe && hasPeer
}

func (s *Server) defaultDirectFriendGroupName(ctx context.Context) string {
	return store.DefaultDirectRoomName(s.resolveUserProfile(ctx).Name, friends.MaxGroupNameRunes)
}
