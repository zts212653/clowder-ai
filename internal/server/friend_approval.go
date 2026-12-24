package server

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const friendSendAction = "friend.send"

type friendSendPayload struct {
	FriendDeviceID string   `json:"friendDeviceId"`
	TargetCat      string   `json:"targetCat"`
	Text           string   `json:"text"`
	FileSHA256     []string `json:"fileSHA256,omitempty"`
	FilePaths      []string `json:"filePaths,omitempty"`
	ThreadID       string   `json:"threadId,omitempty"`
}

type friendSendHandler struct{ s *Server }

func (friendSendHandler) ActionType() string  { return friendSendAction }
func (friendSendHandler) ActionLabel() string { return "发送好友消息" }
func (friendSendHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeOnReject
}

func (h friendSendHandler) Validate(ctx context.Context, tp store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	var p friendSendPayload
	var result engine.ApprovalValidation
	if err := json.Unmarshal(raw, &p); err != nil {
		return result, err
	}
	p.Text = strings.TrimSpace(p.Text)
	p.TargetCat = strings.TrimSpace(p.TargetCat)
	p.ThreadID = strings.TrimSpace(p.ThreadID)
	rawFiles := make([]string, 0, len(p.FilePaths))
	for _, fp := range p.FilePaths {
		if trimmed := strings.TrimSpace(fp); trimmed != "" {
			rawFiles = append(rawFiles, trimmed)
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
	if h.s.remoteState.friends == nil {
		return result, errors.New("friends manager unavailable")
	}
	f, ok := h.s.remoteState.friends.GetFriend(p.FriendDeviceID)
	if !ok {
		return result, friends.ErrFriendNotFound
	}
	p.FileSHA256 = nil
	resolvedFiles := make([]string, 0, len(rawFiles))
	fileLabels := make([]string, 0, len(rawFiles))
	for _, fp := range rawFiles {
		realPath, err := h.s.validateAgentFriendUploadPath(ctx, tp.ID, fp)
		if err != nil {
			return result, err
		}
		resolvedFiles = append(resolvedFiles, realPath)
		src, err := os.Open(realPath)
		if err != nil {
			return result, err
		}
		digest := sha256.New()
		size, err := io.Copy(digest, io.LimitReader(src, relay.DefaultMaxRoomFileBytes+1))
		_ = src.Close()
		if err != nil {
			return result, err
		}
		if size > relay.DefaultMaxRoomFileBytes {
			return result, relay.ErrRoomFileTooLarge
		}
		p.FileSHA256 = append(p.FileSHA256, fmt.Sprintf("%x", digest.Sum(nil)))
		label := fmt.Sprintf("%s (%s)", friendAttachmentName(realPath), formatApprovalFileSize(size))
		fileLabels = append(fileLabels, label)
	}
	p.FilePaths = resolvedFiles

	resolvedThreadID, err := h.s.remoteState.friends.ResolveOutgoingThread(friends.SendRequest{
		FriendDeviceID: f.DeviceID,
		ThreadID:       p.ThreadID,
		LocalTopicID:   tp.ID,
		IsFriendTopic:  store.IsFriendTopicExternalKey(tp.ExternalKey),
	})
	if err != nil {
		return result, err
	}
	p.ThreadID = resolvedThreadID
	target := p.TargetCat
	if target == "" {
		target = "默认接待猫"
	}
	switch {
	case len(fileLabels) > 0 && p.Text == "":
		result.Title = fmt.Sprintf("发送 %d 个附件给「%s」", len(fileLabels), f.Name)
	case len(fileLabels) > 0:
		result.Title = fmt.Sprintf("发送消息及 %d 个附件给「%s」", len(fileLabels), f.Name)
	default:
		result.Title = fmt.Sprintf("发送消息给「%s」", f.Name)
	}
	result.OverrideMetadata = true
	preview := []store.ApprovalPreviewRow{
		{Label: "收件人", Value: f.Name + " · " + f.DeviceID},
		{Label: "目标猫", Value: target},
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

func formatApprovalFileSize(n int64) string {
	switch {
	case n < 1024:
		return fmt.Sprintf("%d B", n)
	case n < 1024*1024:
		return fmt.Sprintf("%.1f KB", float64(n)/1024)
	default:
		return fmt.Sprintf("%.1f MB", float64(n)/(1024*1024))
	}
}

func (h friendSendHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	var p friendSendPayload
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
	if h.s.remoteState.friends == nil || p.FriendDeviceID == "" {
		return nil, "", friends.ErrFriendNotFound
	}
	if len(p.FilePaths) > 0 {
		if len(p.FileSHA256) != len(p.FilePaths) {
			return nil, "", errors.New("缺少附件摘要，请重新提交审批")
		}
		revalidated := make([]string, 0, len(p.FilePaths))
		for _, fp := range p.FilePaths {
			realPath, err := h.s.validateAgentFriendUploadPath(ctx, tp.ID, fp)
			if err != nil {
				return nil, "", err
			}
			revalidated = append(revalidated, realPath)
		}
		p.FilePaths = revalidated
	}
	res, err := h.s.sendFriendMessage(ctx, p, tp.ID, a.AgentID, true)
	if err != nil {
		return nil, "", err
	}
	return res, "好友消息已发送", nil
}

func (s *Server) requestFriendApproval(w http.ResponseWriter, r *http.Request, f friends.Friend, p friendSendPayload, topicID, agentID string) {
	s.requestFriendApprovalWithCleanup(w, r, f, p, topicID, agentID, nil)
}

func (s *Server) requestFriendApprovalWithCleanup(w http.ResponseWriter, r *http.Request, f friends.Friend, p friendSendPayload, topicID, agentID string, onFailure func()) {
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
	if topicID == "" {
		_, def := s.remoteState.friends.ExposedCatsForFriend(ctx, f.DeviceID)
		tp, err := s.engine.EnsureFriendTopic(ctx, f.DeviceID, f.Name, def)
		if err != nil {
			failCleanup()
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		topicID = tp.ID
		_ = s.remoteState.friends.BindFriendTopic(f.DeviceID, tp.ID)
	}
	payload, err := json.Marshal(p)
	if err != nil {
		failCleanup()
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	allow := true
	a, err := s.engine.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID: topicID, FromAgentID: agentID, Kind: store.ApprovalKindAction, ActionType: friendSendAction, Payload: payload, AllowNote: &allow,
	})
	if err != nil {
		failCleanup()
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"status": "pending_approval", "approvalId": a.ID, "delivered": false})
}
