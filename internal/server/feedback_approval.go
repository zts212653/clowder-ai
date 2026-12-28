package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	feedbackDraftTitleMaxRunes = 200
	feedbackDraftDescMaxRunes  = 4000
)

type feedbackDraftPayload struct {
	Type        string `json:"type"`
	Title       string `json:"title"`
	Description string `json:"description"`
}

type feedbackDraftApprovalHandler struct{}

func (*feedbackDraftApprovalHandler) ActionType() string  { return store.ActionFeedbackDraft }
func (*feedbackDraftApprovalHandler) ActionLabel() string { return "问题反馈" }
func (*feedbackDraftApprovalHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeNever
}

func (*feedbackDraftApprovalHandler) Validate(_ context.Context, _ store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	var in feedbackDraftPayload
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return engine.ApprovalValidation{}, errors.New("反馈草稿内容不能为空")
	}
	if err := json.Unmarshal([]byte(trimmed), &in); err != nil {
		return engine.ApprovalValidation{}, errors.New("反馈草稿格式无效")
	}

	code, err := normalizeFeedbackType(in.Type)
	if err != nil {
		return engine.ApprovalValidation{}, err
	}
	title := redactSingleLineFeedback(in.Title)
	if title == "" {
		return engine.ApprovalValidation{}, errors.New("请填写问题标题")
	}
	if len([]rune(title)) > feedbackDraftTitleMaxRunes {
		title = truncateFeedbackRunes(title, feedbackDraftTitleMaxRunes)
	}
	description := strings.TrimSpace(stripBOM(in.Description))
	if description == "" {
		return engine.ApprovalValidation{}, errors.New("请填写问题描述")
	}
	description = redactFeedbackText(description)
	if len([]rune(description)) > feedbackDraftDescMaxRunes {
		description = truncateFeedbackRunes(description, feedbackDraftDescMaxRunes)
	}

	normalized, err := json.Marshal(feedbackDraftPayload{
		Type:        code,
		Title:       title,
		Description: description,
	})
	if err != nil {
		return engine.ApprovalValidation{}, err
	}

	summary := truncateFeedbackRunes(strings.Join(strings.Fields(description), " "), 140)
	return engine.ApprovalValidation{
		Title:   title,
		Summary: summary,
		Preview: []store.ApprovalPreviewRow{
			{Label: "类型", Value: feedbackTypeLabel(code)},
			{Label: "隐私", Value: "已脱敏本地路径与凭证；点击检查并提交后可在反馈窗口审阅修改"},
		},
		NormalizedPayload: normalized,
		OverrideMetadata:  true,
	}, nil
}

func (*feedbackDraftApprovalHandler) Execute(_ context.Context, _ store.Approval) (any, string, error) {
	return map[string]any{"status": "draft_confirmed"}, "草稿已确认，请在问题反馈窗口审阅后提交", nil
}

func (s *Server) handleGetApprovalFeedbackDraft(w http.ResponseWriter, r *http.Request) {
	if !isOwnerControlRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("feedback endpoint is only available on localhost"))
		return
	}
	if s.rejectNonHumanRequest(w, r, "问题反馈草稿详情仅限本机人类查看") {
		return
	}
	approval, err := s.store.GetApproval(r.Context(), strings.TrimSpace(r.PathValue("id")))
	if err != nil {
		writeErrOrNotFoundMsg(w, http.StatusNotFound, err, "审批单不存在")
		return
	}
	if approval.ActionType != store.ActionFeedbackDraft {
		writeErr(w, http.StatusBadRequest, errors.New("该审批不是问题反馈确认卡"))
		return
	}
	var payload feedbackDraftPayload
	if err := json.Unmarshal([]byte(approval.PayloadJSON), &payload); err != nil {
		writeErr(w, http.StatusInternalServerError, errors.New("反馈草稿内容解析失败"))
		return
	}
	writeJSON(w, http.StatusOK, payload)
}
