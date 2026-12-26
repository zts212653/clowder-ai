package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	groupWakeAction = "group.wake"
	groupSendAction = "group.send"
)

type groupWakePayload struct {
	GroupID        string   `json:"groupId"`
	MessageID      string   `json:"messageId"`
	WakeAgentIDs   []string `json:"wakeAgentIds"`
	SenderName     string   `json:"senderName,omitempty"`
	SenderDeviceID string   `json:"senderDeviceId,omitempty"`
}

type groupWakeHandler struct{ s *Server }

func (groupWakeHandler) ActionType() string  { return groupWakeAction }
func (groupWakeHandler) ActionLabel() string { return "允许群内 @ 唤醒本机猫" }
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
	p.SenderName = strings.TrimSpace(p.SenderName)
	p.SenderDeviceID = strings.TrimSpace(p.SenderDeviceID)
	if p.GroupID == "" || p.MessageID == "" {
		return result, errors.New("缺少群聊或触发消息标识")
	}
	g, err := h.s.store.GetCatGroup(ctx, p.GroupID)
	if err != nil {
		return result, errors.New("未找到对应的猫猫群")
	}
	srcMsg, err := h.s.store.GetMessage(ctx, p.MessageID)
	if err != nil {
		return result, errors.New("触发消息已不存在")
	}
	if tp.ID != "" && srcMsg.TopicID != tp.ID {
		return result, errors.New("触发消息不属于当前群聊话题")
	}
	agents, err := h.s.listResolvedAgents(ctx)
	if err != nil {
		return result, err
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
	validIDs := make([]string, 0, len(p.WakeAgentIDs))
	targetNames := make([]string, 0, len(p.WakeAgentIDs))
	seen := make(map[string]struct{}, len(p.WakeAgentIDs))
	for _, rawID := range p.WakeAgentIDs {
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
	if len(validIDs) == 0 {
		return result, errors.New("没有可唤醒的本机群内猫")
	}
	p.WakeAgentIDs = validIDs

	sender := p.SenderName
	if sender == "" {
		sender = strings.TrimSpace(srcMsg.SenderName)
	}
	if sender == "" {
		sender = "群友"
	}
	p.SenderName = sender
	catList := strings.Join(targetNames, "、")

	result.Title = fmt.Sprintf("允许「%s」在群内 @ 唤醒 %s", sender, catList)
	result.Summary = "当前群设为「每次先提示再运行」，批准后将唤醒所选本机猫并将回复发回该群。"
	result.OverrideMetadata = true
	preview := []store.ApprovalPreviewRow{
		{Label: "目标群聊", Value: g.Name},
		{Label: "发起成员", Value: sender},
		{Label: "唤醒本机猫", Value: catList},
	}
	if body := strings.TrimSpace(srcMsg.Content); body != "" {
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
			preview = append(preview, store.ApprovalPreviewRow{Label: "附带文件", Value: strings.Join(names, "、"), Mono: true})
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
	srcMsg, err := h.s.store.GetMessage(ctx, p.MessageID)
	if err != nil {
		return nil, "", errors.New("触发消息已不存在")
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
	h.s.engine.WakeGroupLocalCats(ctx, tp.ID, g.Name, srcMsg, p.WakeAgentIDs)
	return map[string]any{"groupId": g.ID, "woken": p.WakeAgentIDs}, "已批准并唤醒本机猫回复", nil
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
func (groupSendHandler) ActionLabel() string { return "发送猫猫群消息" }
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
			// Preserve explicit work/display filename in preview when provided.
			if idx := strings.LastIndex(fileLabels[i], " ("); idx > 0 {
				fileLabels[i] = name + fileLabels[i][idx:]
			}
		}
	}

	switch {
	case len(fileLabels) > 0 && p.Text == "":
		result.Title = fmt.Sprintf("发送 %d 个附件到猫猫群「%s」", len(fileLabels), g.Name)
	case len(fileLabels) > 0:
		result.Title = fmt.Sprintf("发送消息及 %d 个附件到猫猫群「%s」", len(fileLabels), g.Name)
	default:
		result.Title = fmt.Sprintf("发送消息到猫猫群「%s」", g.Name)
	}
	result.OverrideMetadata = true
	preview := []store.ApprovalPreviewRow{
		{Label: "目标群聊", Value: g.Name},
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
			digestHex, _, herr := hashApprovalFile(realPath)
			if herr != nil {
				return nil, "", herr
			}
			if !strings.EqualFold(digestHex, p.FileSHA256[i]) {
				return nil, "", errors.New("待发附件内容已变更，请重新提交审批")
			}
			name := ""
			if i < len(p.FileNames) {
				name = strings.TrimSpace(p.FileNames[i])
			}
			staged = append(staged, stagedWorkShareFile{Path: realPath, Name: name})
		}
	}
	seq, _, serr := h.s.sendStagedFilesToGroupWithOpts(ctx, g, p.Text, staged, a.AgentID, true)
	if serr != nil {
		return nil, "", serr
	}
	return map[string]any{"ok": true, "seq": seq, "groupId": g.ID, "files": len(staged)}, "群消息已发送", nil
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
		return
	}
	allow := false
	_, _ = s.engine.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID:         topicID,
		SourceMessageID: msgID,
		Kind:            store.ApprovalKindAction,
		ActionType:      groupWakeAction,
		Payload:         payload,
		AllowNote:       &allow,
	})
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
	writeJSON(w, http.StatusAccepted, map[string]any{
		"status":     "pending_approval",
		"approvalId": a.ID,
		"delivered":  false,
	})
}
