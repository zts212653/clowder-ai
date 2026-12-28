package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	groupWakeAction = "group.wake"
	groupSendAction = "group.send"

	maxGroupWakePreviewRunes = 1800
)

type groupWakePayload struct {
	GroupID        string   `json:"groupId"`
	MessageID      string   `json:"messageId"`
	WakeAgentIDs   []string `json:"wakeAgentIds"`
	SenderName     string   `json:"senderName,omitempty"`
	SenderDeviceID string   `json:"senderDeviceId,omitempty"`
}

func parseGroupEventTitleFields(rawTitle string) (owner, dev string) {
	for _, part := range strings.Split(rawTitle, "|") {
		k, v, ok := strings.Cut(part, "=")
		if !ok {
			continue
		}
		switch strings.TrimSpace(k) {
		case "owner":
			owner = strings.TrimSpace(v)
		case "dev":
			dev = strings.TrimSpace(v)
		}
	}
	return owner, dev
}

func truncateApprovalPreviewRunes(raw string, maxRunes int) string {
	s := strings.TrimSpace(raw)
	if s == "" || maxRunes <= 0 {
		return s
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	const suffix = "…（全文过长已截断）"
	keep := maxRunes - len([]rune(suffix))
	if keep < 1 {
		keep = 1
	}
	return string(runes[:keep]) + suffix
}

func (s *Server) filterCurrentGroupWakeTargets(ctx context.Context, g store.CatGroup, candidateIDs []string) ([]string, []string, error) {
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
	allowedInGroup := make(map[string]struct{}, len(g.MyCatIDs))
	for _, cid := range g.MyCatIDs {
		allowedInGroup[strings.TrimSpace(cid)] = struct{}{}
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
		if _, inGroup := allowedInGroup[id]; !inGroup {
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

type groupWakeHandler struct{ s *Server }

func (groupWakeHandler) ActionType() string  { return groupWakeAction }
func (groupWakeHandler) ActionLabel() string { return "跨机对话 @ 唤醒本机猫" }
func (groupWakeHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeNever
}

func (h groupWakeHandler) Validate(ctx context.Context, tp store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	var p groupWakePayload
	var result engine.ApprovalValidation
	if err := json.Unmarshal(raw, &p); err != nil {
		return result, err
	}
	p.GroupID = strings.TrimSpace(p.GroupID)
	p.MessageID = strings.TrimSpace(p.MessageID)
	if p.GroupID == "" || p.MessageID == "" {
		return result, errors.New("缺少群聊或触发消息标识")
	}
	g, err := h.s.store.GetCatGroup(ctx, p.GroupID)
	if err != nil {
		return result, errors.New("未找到对应的猫猫群")
	}
	if tp.ID == "" || tp.ExternalKey != store.GroupTopicExternalKey(g.ID) || (g.TopicID != "" && g.TopicID != tp.ID) {
		return result, errors.New("审批话题与目标猫猫群不匹配")
	}
	srcMsg, err := h.s.store.GetMessage(ctx, p.MessageID)
	if err != nil {
		return result, errors.New("触发消息已不存在")
	}
	if srcMsg.TopicID != tp.ID ||
		srcMsg.SenderType != store.SenderEvent ||
		srcMsg.EventMeta == nil ||
		srcMsg.EventMeta.EventType != engine.GroupEventType ||
		strings.TrimSpace(srcMsg.EventMeta.SourceID) != "group:"+g.ID {
		return result, errors.New("触发消息不是该猫猫群的外部来信")
	}
	authorOwner, authorDev := parseGroupEventTitleFields(srcMsg.EventMeta.Title)
	myID := h.s.groupMyDeviceID()
	if authorDev == "" || (myID != "" && authorDev == myID) {
		return result, errors.New("触发消息缺少合法的外部发送者身份")
	}

	// Re-verify explicit @-mentions against the group's authoritative member roster so
	// non-@ messages or fabricated target cats can never be turned into wake cards.
	var members []store.CatGroupMember
	if mgr := h.s.remoteState.groups; mgr != nil {
		members = mgr.ResolvedMembers(ctx, g)
	} else {
		members, _ = h.s.store.ListCatGroupMembers(ctx, g.ID)
	}
	mentions := friends.ParseGroupMentions(srcMsg.Content, members)
	actualMentioned := resolveLocalGroupWakeTargets(friends.IncomingMessageEvent{
		Group:   g,
		Members: members,
		Wire:    friends.WireMessage{Mentions: mentions},
	}, myID)
	if len(actualMentioned) == 0 {
		return result, errors.New("触发消息未显式 @ 本机群内猫")
	}
	mentionedSet := make(map[string]struct{}, len(actualMentioned))
	for _, cid := range actualMentioned {
		mentionedSet[cid] = struct{}{}
	}
	candidates := make([]string, 0, len(p.WakeAgentIDs))
	for _, cid := range p.WakeAgentIDs {
		cid = strings.TrimSpace(cid)
		if _, ok := mentionedSet[cid]; ok {
			candidates = append(candidates, cid)
		}
	}
	if len(candidates) == 0 {
		return result, errors.New("请求唤醒的本机猫与触发消息 @ 目标不符")
	}
	validIDs, targetNames, err := h.s.filterCurrentGroupWakeTargets(ctx, g, candidates)
	if err != nil {
		return result, err
	}
	if len(validIDs) == 0 {
		return result, errors.New("没有可唤醒的本机群内猫")
	}
	p.WakeAgentIDs = validIDs

	// Derive authoritative sender display name from persisted message metadata, never from untrusted payload fields.
	displayLabel, isDirect := h.s.resolveGroupDisplayContext(ctx, g, members)
	sender := authorOwner
	if sender == "" {
		sender = strings.TrimSpace(srcMsg.SenderName)
	}
	if sender == "" {
		if isDirect {
			sender = "好友"
		} else {
			sender = "群友"
		}
	}
	p.SenderName = sender
	p.SenderDeviceID = authorDev
	catList := strings.Join(targetNames, "、")

	effectivePolicy := store.EffectiveGroupWakePolicy(g, isDirect)
	if isDirect {
		result.Title = fmt.Sprintf("允许「%s」在对话中 @ 唤醒 %s", sender, catList)
		if effectivePolicy == store.GroupWakeFriends {
			result.Summary = "发信人不在你的猫咖好友列表中（当前对话设为「允许好友直唤」），批准后将唤醒所选本机猫并将回复发回该对话。"
		} else {
			result.Summary = "当前好友对话设为「每次先提示再运行」，批准后将唤醒所选本机猫并将回复发回该对话。"
		}
	} else {
		result.Title = fmt.Sprintf("允许「%s」在群内 @ 唤醒 %s", sender, catList)
		if effectivePolicy == store.GroupWakeFriends {
			result.Summary = "发信人不在你的猫咖好友列表中（当前群设为「仅好友直唤」），批准后将唤醒所选本机猫并将回复发回该群。"
		} else {
			result.Summary = "当前群设为「每次先提示再运行」，批准后将唤醒所选本机猫并将回复发回该群。"
		}
	}
	result.OverrideMetadata = true
	targetRowLabel := "目标群聊"
	if isDirect {
		targetRowLabel = "好友对话"
	}
	preview := []store.ApprovalPreviewRow{
		{Label: targetRowLabel, Value: displayLabel},
		{Label: "发起成员", Value: sender},
		{Label: "唤醒本机猫", Value: catList},
	}
	if body := truncateApprovalPreviewRunes(srcMsg.Content, maxGroupWakePreviewRunes); body != "" {
		preview = append(preview, store.ApprovalPreviewRow{Label: "触发消息", Value: body, Mono: true})
	}
	if len(srcMsg.Attachments) > 0 {
		names := make([]string, 0, len(srcMsg.Attachments))
		for _, att := range srcMsg.Attachments {
			if n := strings.TrimSpace(att.Name); n != "" {
				names = append(names, n)
			}
		}
		if len(names) > 0 {
			preview = append(preview, store.ApprovalPreviewRow{
				Label: "附带文件",
				Value: truncateApprovalPreviewRunes(strings.Join(names, "、"), maxGroupWakePreviewRunes),
				Mono:  true,
			})
		}
	}
	result.Preview = preview
	result.NormalizedPayload, err = json.Marshal(p)
	return result, err
}

func (h groupWakeHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	var p groupWakePayload
	if err := json.Unmarshal([]byte(a.PayloadJSON), &p); err != nil {
		return nil, "", err
	}
	tp, err := h.s.store.GetTopic(ctx, a.TopicID)
	if err != nil {
		return nil, "", err
	}
	if tp.Archived {
		return nil, "", errors.New("目标群话题已归档")
	}
	g, err := h.s.store.GetCatGroup(ctx, p.GroupID)
	if err != nil {
		return nil, "", errors.New("该猫猫群已退出或不存在")
	}
	if tp.ExternalKey != store.GroupTopicExternalKey(g.ID) || (g.TopicID != "" && g.TopicID != tp.ID) {
		return nil, "", errors.New("审批话题与目标猫猫群不匹配")
	}
	srcMsg, err := h.s.store.GetMessage(ctx, p.MessageID)
	if err != nil {
		return nil, "", errors.New("触发消息已不存在")
	}
	if srcMsg.TopicID != tp.ID {
		return nil, "", errors.New("触发消息不属于当前群聊话题")
	}
	// Re-filter against the group's CURRENT myCatIds and callable agents so cats removed from
	// the group after the card was created can never be woken by a stale approval.
	validWakeIDs, _, err := h.s.filterCurrentGroupWakeTargets(ctx, g, p.WakeAgentIDs)
	if err != nil {
		return nil, "", err
	}
	if len(validWakeIDs) == 0 {
		return nil, "", errors.New("目标猫已移出该猫猫群或不可用，无法唤醒")
	}
	// Decrypt any lazy group attachments so the woken local cats can read them directly.
	if mgr := h.s.remoteState.groups; mgr != nil && len(srcMsg.Attachments) > 0 {
		updated := false
		atts := make([]store.Attachment, len(srcMsg.Attachments))
		copy(atts, srcMsg.Attachments)
		for i, att := range atts {
			if strings.TrimSpace(att.Path) != "" || !friends.IsSafeGroupIdentifier(att.ID) {
				continue
			}
			if dec, derr := mgr.DownloadGroupFile(ctx, g.ID, att.ID); derr == nil {
				atts[i] = dec
				updated = true
			}
		}
		if updated {
			srcMsg.Attachments = atts
			_ = h.s.store.UpdateMessageAttachments(ctx, srcMsg.ID, atts)
		}
	}
	if h.s.engine == nil {
		return nil, "", errors.New("engine unavailable")
	}
	// Owner-approved wake: WakeGroupLocalCats leaves groupAutoWake=false so no auto-allow red badge is shown.
	h.s.engine.WakeGroupLocalCats(ctx, tp.ID, g.Name, srcMsg, validWakeIDs)
	return map[string]any{"groupId": g.ID, "woken": validWakeIDs}, "已批准并唤醒本机猫回复", nil
}

type groupSendPayload struct {
	GroupID    string   `json:"groupId"`
	Text       string   `json:"text"`
	FileSHA256 []string `json:"fileSHA256,omitempty"`
	FilePaths  []string `json:"filePaths,omitempty"`
	FileNames  []string `json:"fileNames,omitempty"`
}

type groupSendHandler struct{ s *Server }

func (groupSendHandler) ActionType() string  { return groupSendAction }
func (groupSendHandler) ActionLabel() string { return "发送跨机对话消息" }
func (groupSendHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeOnReject
}

func (h groupSendHandler) Validate(ctx context.Context, _ store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	var p groupSendPayload
	var result engine.ApprovalValidation
	if err := json.Unmarshal(raw, &p); err != nil {
		return result, err
	}
	p.GroupID = strings.TrimSpace(p.GroupID)
	p.Text = strings.TrimSpace(p.Text)
	rawFiles := make([]string, 0, len(p.FilePaths))
	rawNames := make([]string, 0, len(p.FilePaths))
	for i, fp := range p.FilePaths {
		if trimmed := strings.TrimSpace(fp); trimmed != "" {
			rawFiles = append(rawFiles, trimmed)
			name := ""
			if i < len(p.FileNames) {
				name = strings.TrimSpace(p.FileNames[i])
			}
			rawNames = append(rawNames, name)
		}
	}
	if len(rawFiles) > friends.MaxFriendFilesPerMessage {
		return result, friends.ErrTooManyFriendFiles
	}
	if p.Text == "" && len(rawFiles) == 0 {
		return result, errors.New("消息内容和附件不能同时为空")
	}
	if p.Text != "" {
		if err := store.CheckMaxRunes("text", p.Text, store.MaxSummaryRunes); err != nil {
			return result, err
		}
	}
	g, err := h.s.store.GetCatGroup(ctx, p.GroupID)
	if err != nil {
		return result, errors.New("未找到该猫猫群")
	}
	resolvedFiles, fileHashes, fileLabels, err := h.s.validateAndHashApprovalFiles(rawFiles)
	if err != nil {
		return result, err
	}
	p.FilePaths = resolvedFiles
	p.FileSHA256 = fileHashes
	p.FileNames = rawNames
	for i, name := range rawNames {
		if name != "" {
			if idx := strings.LastIndex(fileLabels[i], " ("); idx > 0 {
				fileLabels[i] = name + fileLabels[i][idx:]
			}
		}
	}

	var members []store.CatGroupMember
	if mgr := h.s.remoteState.groups; mgr != nil {
		members = mgr.ResolvedMembers(ctx, g)
	} else {
		members, _ = h.s.store.ListCatGroupMembers(ctx, g.ID)
	}
	displayLabel, isDirect := h.s.resolveGroupDisplayContext(ctx, g, members)
	targetKindLabel := "猫猫群"
	targetRowLabel := "目标群聊"
	if isDirect {
		targetKindLabel = "好友对话"
		targetRowLabel = "好友对话"
	}
	switch {
	case len(fileLabels) > 0 && p.Text == "":
		result.Title = fmt.Sprintf("发送 %d 个附件到%s「%s」", len(fileLabels), targetKindLabel, displayLabel)
	case len(fileLabels) > 0:
		result.Title = fmt.Sprintf("发送消息及 %d 个附件到%s「%s」", len(fileLabels), targetKindLabel, displayLabel)
	default:
		result.Title = fmt.Sprintf("发送消息到%s「%s」", targetKindLabel, displayLabel)
	}
	result.OverrideMetadata = true
	preview := []store.ApprovalPreviewRow{
		{Label: targetRowLabel, Value: displayLabel},
	}
	if p.Text != "" {
		preview = append(preview, store.ApprovalPreviewRow{Label: "待发正文", Value: p.Text, Mono: true})
	}
	if len(fileLabels) > 0 {
		preview = append(preview, store.ApprovalPreviewRow{Label: "待发附件", Value: strings.Join(fileLabels, "、"), Mono: true})
	}
	result.Preview = preview
	result.NormalizedPayload, err = json.Marshal(p)
	return result, err
}

func (h groupSendHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	var p groupSendPayload
	if err := json.Unmarshal([]byte(a.PayloadJSON), &p); err != nil {
		return nil, "", err
	}
	tp, err := h.s.store.GetTopic(ctx, a.TopicID)
	if err != nil {
		return nil, "", err
	}
	if tp.Archived {
		return nil, "", errors.New("来源话题已归档")
	}
	g, err := h.s.store.GetCatGroup(ctx, p.GroupID)
	if err != nil {
		return nil, "", errors.New("目标猫猫群已退出或不存在")
	}
	staged := make([]stagedWorkShareFile, 0, len(p.FilePaths))
	if len(p.FilePaths) > 0 {
		if len(p.FileSHA256) != len(p.FilePaths) {
			return nil, "", errors.New("缺少附件摘要，请重新提交审批")
		}
		for i, fp := range p.FilePaths {
			realPath, verr := h.s.validateFriendUploadPath(fp)
			if verr != nil {
				return nil, "", verr
			}
			name := ""
			if i < len(p.FileNames) {
				name = strings.TrimSpace(p.FileNames[i])
			}
			// Digest is verified against the exact bytes encrypted into the upload stream inside
			// UploadGroupFileWithSHA256 — no duplicate pre-hash and zero TOCTOU window.
			staged = append(staged, stagedWorkShareFile{
				Path:           realPath,
				Name:           name,
				ApprovedSHA256: p.FileSHA256[i],
			})
		}
	}
	isDirect := h.s.remoteState.groups != nil && h.s.remoteState.groups.IsDirectChat(ctx, g)
	seq, _, serr := h.s.sendStagedFilesToGroupWithOpts(ctx, g, p.Text, staged, a.AgentID, groupSendOpts{approved: true})
	if serr != nil {
		if errors.Is(serr, relay.ErrRoomMembersChanged) {
			return nil, "", errors.New("该对话已拉入新成员，不再是 1 对 1 好友私聊，已取消发送以防泄露")
		}
		return nil, "", serr
	}
	summary := "群消息已发送"
	if isDirect {
		summary = "好友对话消息已发送"
	}
	return map[string]any{"ok": true, "seq": seq, "groupId": g.ID, "files": len(staged), "isDirect": isDirect}, summary, nil
}

func (s *Server) proposeGroupWakeApproval(ctx context.Context, topicID, msgID, groupID, senderName, senderDeviceID string, wakeIDs []string) {
	payload, err := json.Marshal(groupWakePayload{
		GroupID:        groupID,
		MessageID:      msgID,
		WakeAgentIDs:   wakeIDs,
		SenderName:     senderName,
		SenderDeviceID: senderDeviceID,
	})
	if err != nil {
		log.Printf("warn: marshal group.wake approval payload failed (group=%s msg=%s): %v", groupID, msgID, err)
		return
	}
	allow := false
	if _, err := s.engine.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID:         topicID,
		SourceMessageID: msgID,
		Kind:            store.ApprovalKindAction,
		ActionType:      groupWakeAction,
		Payload:         payload,
		AllowNote:       &allow,
	}); err != nil {
		log.Printf("warn: create group.wake approval failed (group=%s msg=%s): %v", groupID, msgID, err)
		if s.store != nil {
			_, _ = s.store.CreateMessage(ctx, store.Message{
				TopicID:    topicID,
				SenderType: store.SenderSystem,
				SenderName: "system",
				Content:    fmt.Sprintf("收到群内 @ 唤醒请求（来自 %s），生成审批卡失败（%v），请在群内手动 @ 本机猫放行。", senderName, err),
				Status:     store.StatusComplete,
			})
		}
	}
}

func (s *Server) requestGroupSendApprovalFromStaged(
	w http.ResponseWriter,
	r *http.Request,
	g store.CatGroup,
	text string,
	stagedFiles []stagedWorkShareFile,
	topicID, agentID string,
	onFailure func(),
) {
	filePaths := make([]string, 0, len(stagedFiles))
	fileNames := make([]string, 0, len(stagedFiles))
	for _, sf := range stagedFiles {
		filePaths = append(filePaths, sf.Path)
		fileNames = append(fileNames, sf.Name)
	}
	s.requestGroupSendApprovalWithCleanup(w, r, g, groupSendPayload{
		GroupID:   g.ID,
		Text:      strings.TrimSpace(text),
		FilePaths: filePaths,
		FileNames: fileNames,
	}, topicID, agentID, onFailure)
}

func (s *Server) requestGroupSendApprovalWithCleanup(
	w http.ResponseWriter,
	r *http.Request,
	g store.CatGroup,
	p groupSendPayload,
	topicID, agentID string,
	onFailure func(),
) {
	failCleanup := func() {
		if onFailure != nil {
			onFailure()
		}
	}
	if s.engine == nil {
		failCleanup()
		writeErr(w, http.StatusServiceUnavailable, errors.New("approval engine unavailable"))
		return
	}
	ctx := r.Context()
	if strings.TrimSpace(topicID) == "" {
		tp, err := s.engine.EnsureGroupTopic(ctx, g.ID, g.Name)
		if err != nil {
			failCleanup()
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		topicID = tp.ID
	}
	payload, err := json.Marshal(p)
	if err != nil {
		failCleanup()
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	allow := true
	a, err := s.engine.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID:     topicID,
		FromAgentID: agentID,
		Kind:        store.ApprovalKindAction,
		ActionType:  groupSendAction,
		Payload:     payload,
		AllowNote:   &allow,
	})
	if err != nil {
		failCleanup()
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	isDirect := s.remoteState.groups != nil && s.remoteState.groups.IsDirectChat(ctx, g)
	writeJSON(w, http.StatusAccepted, map[string]any{
		"status":     "pending_approval",
		"approvalId": a.ID,
		"delivered":  false,
		"isDirect":   isDirect,
	})
}

// resolveGroupDisplayContext determines whether g is a 1:1 direct friend conversation and
// returns its human-friendly local display label (peer friend remark / display name for 1:1,
// room name for multi-person cat groups).
func (s *Server) resolveGroupDisplayContext(ctx context.Context, g store.CatGroup, members []store.CatGroupMember) (string, bool) {
	myID := strings.TrimSpace(s.groupMyDeviceID())
	peerID, isDirect := store.ResolveDirectChatPeer(g, members, myID)
	if !isDirect {
		return g.Name, false
	}
	fm := s.friendsManager()
	if peerID != "" {
		if fm != nil {
			if f, ok := fm.GetFriend(peerID); ok && strings.TrimSpace(f.Name) != "" {
				return strings.TrimSpace(f.Name), true
			}
		}
		for _, m := range members {
			if strings.TrimSpace(m.DeviceID) != peerID {
				continue
			}
			pub := strings.TrimSpace(m.DisplayName)
			if pub != "" && pub != "我的猫咖" && pub != "My Clowder" {
				return pub, true
			}
		}
		if len(peerID) >= 8 {
			return peerID[:8], true
		}
		return peerID, true
	}
	return g.Name, true
}

func friendToInviteTarget(f friends.Friend) friends.InviteTarget {
	cats := make([]store.CatGroupCat, 0, len(f.Cats))
	for _, c := range f.Cats {
		cats = append(cats, store.CatGroupCat{
			ID:      c.ID,
			Name:    c.Name,
			Color:   c.Color,
			Avatar:  c.Avatar,
			Adapter: c.Adapter,
		})
	}
	// Never propagate local-only friend alias (f.Name) into remote group invites or system notices;
	// the invited peer publishes its own public DisplayName via profile sync upon joining.
	return friends.InviteTarget{
		DeviceID: f.DeviceID,
		SignPub:  f.SignPub,
		Avatar:   f.Avatar,
		Cats:     cats,
	}
}

func (s *Server) resolveFriendInviteTargets(ctx context.Context, queries []string) []friends.InviteTarget {
	fm := s.friendsManager()
	if fm == nil || len(queries) == 0 {
		return nil
	}
	allFriends := fm.FriendsWithPubKeys()
	out := make([]friends.InviteTarget, 0, len(queries))
	seen := make(map[string]struct{})
	for _, q := range queries {
		q = strings.TrimSpace(q)
		if q == "" {
			continue
		}
		var matched *friends.Friend
		// Always resolve exact DeviceID first so a friend whose local alias matches another
		// friend's DeviceID can never hijack the invite target.
		for i := range allFriends {
			if allFriends[i].DeviceID == q {
				matched = &allFriends[i]
				break
			}
		}
		if matched == nil {
			for i := range allFriends {
				if strings.EqualFold(allFriends[i].Name, q) {
					matched = &allFriends[i]
					break
				}
			}
		}
		if matched == nil {
			continue
		}
		if _, dup := seen[matched.DeviceID]; dup {
			continue
		}
		seen[matched.DeviceID] = struct{}{}
		out = append(out, friendToInviteTarget(*matched))
	}
	return out
}
