package server

import (
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (s *Server) registerBuiltinApprovalHandlers() {
	if s.engine == nil {
		return
	}
	s.engine.RegisterApprovalHandler(providerImport{s})
	s.engine.RegisterApprovalHandler(friendSendHandler{s})
	s.engine.RegisterApprovalHandler(friendWakeHandler{s})
	s.engine.RegisterApprovalHandler(groupWakeHandler{s})
	s.engine.RegisterApprovalHandler(groupSendHandler{s})
	s.engine.RegisterApprovalHandler(&agentDeleteApprovalHandler{server: s})
	s.engine.RegisterApprovalHandler(&scheduleCreateApprovalHandler{server: s})
	s.engine.RegisterApprovalHandler(&scheduleUpdateApprovalHandler{server: s})
	s.engine.RegisterApprovalHandler(&scheduleDeleteApprovalHandler{server: s})
	s.engine.RegisterApprovalHandler(socialPublishProfileHandler{s})
	s.engine.RegisterApprovalHandler(socialCreatePostHandler{s})
	s.engine.RegisterApprovalHandler(socialCreateCommentHandler{s})
	s.engine.RegisterApprovalHandler(socialToggleLikeHandler{s})
	s.engine.RegisterApprovalHandler(socialKnockHandler{s})
	s.engine.RegisterApprovalHandler(&evolutionApplyHandler{server: s})
	s.engine.SetApprovalCreatePolicy(s.decideEvolutionApprovalCreate)
	s.engine.RegisterApprovalHandler(&feedbackDraftApprovalHandler{})
	s.engine.RegisterApprovalHandler(&windowsElevateApprovalHandler{server: s})
}

// --- HTTP Handlers ---

type createApprovalRequest struct {
	TopicID         string                     `json:"topicId"`
	SourceMessageID string                     `json:"sourceMessageId"`
	FromAgentID     string                     `json:"fromAgentId"`
	Kind            store.ApprovalKind         `json:"kind"`
	ActionType      string                     `json:"actionType"`
	ActionLabel     string                     `json:"actionLabel"`
	Title           string                     `json:"title"`
	Summary         string                     `json:"summary"`
	Payload         json.RawMessage            `json:"payload"`
	Preview         []store.ApprovalPreviewRow `json:"preview"`
	Options         []store.ApprovalOption     `json:"options"`
	AllowNote       *bool                      `json:"allowNote"`
	WakePolicy      store.ApprovalWakePolicy   `json:"wakePolicy"`
}

type resolveApprovalRequest struct {
	Attention       *store.ApprovalAttention `json:"attention,omitempty"`
	Decision        string                   `json:"decision"` // "approve" | "reject" | "choose" | "steer" | "skip"
	Option          string                   `json:"option"`
	Reason          string                   `json:"reason"`
	DecidedBy       string                   `json:"decidedBy"`
	ExpectedVersion *int64                   `json:"expectedVersion,omitempty"`
}

type cancelApprovalRequest struct {
	Reason string `json:"reason"`
}

func (s *Server) handleGetInbox(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	pending, err := s.store.ListApprovals(ctx, store.ApprovalFilter{Status: "pending", Limit: 200})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	handled, err := s.store.ListApprovals(ctx, store.ApprovalFilter{Status: "handled", Limit: 100})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	// Approved-but-failed evolution cards are not terminal for the human: surface them in the
	// pending list so the inbox badge counts them and the user has an entry point to review
	// the latest diff and re-confirm (see handleReopenApproval). They are queried independently
	// of the recent-history LIMIT so older cards are never lost.
	reopenable, err := s.store.ListReopenableEvolutionApprovals(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	pending, handled = splitReopenableApprovals(pending, handled, reopenable)
	attention, err := s.store.ListAttentionTopics(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	clipApprovalsForRead(pending)
	clipApprovalsForRead(handled)
	sanitizeApprovalsForRead(pending)
	sanitizeApprovalsForRead(handled)
	clipTopicsForRead(attention)
	writeJSON(w, http.StatusOK, map[string]any{
		"pendingApprovals": pending,
		"handledApprovals": handled,
		"attentionTopics":  attention,
	})
}

func (s *Server) handleListApprovals(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit := 200
	if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
		if v, err := strconv.Atoi(raw); err == nil && v > 0 && v <= 500 {
			limit = v
		}
	}
	list, err := s.store.ListApprovals(r.Context(), store.ApprovalFilter{
		TopicID: strings.TrimSpace(q.Get("topicId")),
		Status:  strings.TrimSpace(q.Get("status")),
		Kind:    store.ApprovalKind(strings.TrimSpace(q.Get("kind"))),
		Limit:   limit,
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	clipApprovalsForRead(list)
	sanitizeApprovalsForRead(list)
	writeJSON(w, http.StatusOK, map[string]any{"approvals": list})
}

func (s *Server) handleCreateApproval(w http.ResponseWriter, r *http.Request) {
	var body createApprovalRequest
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if act := strings.TrimSpace(body.ActionType); act == groupWakeAction || act == friendWakeAction {
		writeErr(w, http.StatusForbidden, errors.New("外部 @ 唤醒审批卡由服务端接收管线自动生成，不允许外部提交"))
		return
	}
	created, err := s.engine.CreateApproval(r.Context(), engine.CreateApprovalInput{
		TopicID:         body.TopicID,
		SourceMessageID: body.SourceMessageID,
		FromAgentID:     body.FromAgentID,
		Kind:            body.Kind,
		ActionType:      body.ActionType,
		ActionLabel:     body.ActionLabel,
		Title:           body.Title,
		Summary:         body.Summary,
		Payload:         body.Payload,
		Preview:         body.Preview,
		Options:         body.Options,
		AllowNote:       body.AllowNote,
		WakePolicy:      body.WakePolicy,
	})
	if err != nil {
		var reject *engine.ApprovalCreateError
		if errors.As(err, &reject) {
			writeErrWithFields(w, reject.Status, errors.New(reject.Message), map[string]any{"code": reject.Code})
			return
		}
		var pre *engine.ApprovalPreflightError
		if errors.As(err, &pre) {
			writeApprovalPreflightError(w, pre, false)
			return
		}
		if errors.Is(err, store.ErrApprovalPendingDuplicate) {
			writeErr(w, http.StatusConflict, errors.New("当前话题已有一张待处理的问题反馈确认卡"))
			return
		}
		if errors.Is(err, store.ErrApprovalTopicRejected) {
			writeErr(w, http.StatusConflict, errors.New("当前话题已跳过问题反馈，不再重复弹出"))
			return
		}
		writeErrOrNotFound(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusCreated, engine.SanitizeApprovalForPublic(created))
}

func (s *Server) handleResolveApproval(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var body resolveApprovalRequest
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if s.guardApprovalResolve(w, r, id, body.Decision) {
		return
	}
	settled, err := s.engine.ResolveApproval(r.Context(), engine.ResolveApprovalInput{
		Attention:       body.Attention,
		ApprovalID:      id,
		Decision:        body.Decision,
		Option:          body.Option,
		Reason:          body.Reason,
		DecidedBy:       body.DecidedBy,
		ExpectedVersion: body.ExpectedVersion,
	})
	if err != nil {
		var pre *engine.ApprovalPreflightError
		if errors.As(err, &pre) {
			// A card that is already approved+failed (legacy, or it just raced during execution and
			// was recorded as failed) must be reopened before re-confirming; a pending card only
			// needs the latest diff shown.
			reopenable := pre.Code == engine.ApprovalExecFailedNeedsReopenCode || store.IsReopenableEvolutionApproval(settled)
			writeApprovalPreflightErrorWithReopenable(w, pre, true, reopenable)
			return
		}
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, errors.New("审批单不存在"))
			return
		}
		if errors.Is(err, engine.ErrApprovalProposerDeleted) || errors.Is(err, engine.ErrApprovalTopicArchived) {
			writeErr(w, http.StatusConflict, err)
			return
		}
		writeErrOrNotFound(w, http.StatusBadRequest, err)
		return
	}
	if settled.ActionType == socialPublishProfileAction && settled.Status == store.ApprovalRejected && s.remoteState.social != nil {
		if err := s.remoteState.social.MarkProfileDismissed(time.Now().UTC()); err != nil {
			log.Printf("warn: mark social profile dismissed failed: %v", err)
		}
	}
	writeJSON(w, http.StatusOK, engine.SanitizeApprovalForPublic(settled))
}

func (s *Server) guardApprovalResolve(w http.ResponseWriter, r *http.Request, id, decision string) bool {
	approval, err := s.store.GetApproval(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, errors.New("审批单不存在"))
			return true
		}
		writeErr(w, http.StatusInternalServerError, err)
		return true
	}
	switch approval.ActionType {
	case engine.ActionEvolutionApply:
		if s.rejectAgentOrCLIRequest(w, r, "进化提案仅限人类界面审批，Agent/CLI 不能自行操作") {
			return true
		}
		if payload, pErr := parseEvolutionPayload(approval.PayloadJSON); pErr == nil &&
			payload.Delete && relay.IsRestrictedRemoteTunnel(r.Context()) &&
			!strings.EqualFold(strings.TrimSpace(decision), "reject") {
			writeErr(w, http.StatusForbidden, errors.New("永久删除活记忆仅限本机桌面端批准，手机远程端可查看详情或拒绝"))
			return true
		}
		return false
	case store.ActionFeedbackDraft:
		if !isOwnerControlRequest(r) {
			writeErr(w, http.StatusForbidden, errors.New("feedback endpoint is only available on localhost"))
			return true
		}
		return s.rejectNonHumanRequest(w, r, "问题反馈确认仅限本机人类操作，Agent/CLI 不能自行批准")
	case store.ActionWindowsElevate:
		if isAgentOrCLIRequest(r) {
			writeErr(w, http.StatusForbidden, errors.New("Windows 管理员提权审批仅限人类操作，Agent/CLI 不能自行处理"))
			return true
		}
		isReject := strings.EqualFold(strings.TrimSpace(decision), "reject")
		if !isReject && (relay.IsRemoteTunnel(r.Context()) || !isLoopbackRequest(r)) {
			writeErr(w, http.StatusForbidden, errors.New("Windows 管理员提权仅限本机桌面端批准（需确认系统 UAC），远程端可查看或拒绝"))
			return true
		}
		return false
	case friendSendAction, friendWakeAction, groupWakeAction, groupSendAction:
		if isAgentOrCLIRequest(r) {
			writeErr(w, http.StatusForbidden, errors.New("外发与唤醒审批仅限本人确认，Agent/CLI 不能自行结算"))
			return true
		}
		return false
	default:
		return false
	}
}

func sanitizeApprovalsForRead(list []store.Approval) {
	for i := range list {
		list[i] = engine.SanitizeApprovalForPublic(list[i])
	}
}

// splitReopenableApprovals surfaces approved+failed evolution cards in the pending list and
// removes them from the handled list, preserving order. `reopenable` is the authoritative,
// LIMIT-free set from the store; `handled` may also contain such cards (recent history) and is
// filtered so a card never appears twice. The store is unchanged (cards still carry
// status=approved, execStatus=failed); the UI renders them as "needs re-confirm" and uses the
// reopen endpoint before re-approving.
func splitReopenableApprovals(pending, handled, reopenable []store.Approval) (outPending, outHandled []store.Approval) {
	outHandled = make([]store.Approval, 0, len(handled))
	for _, a := range handled {
		if store.IsReopenableEvolutionApproval(a) {
			continue
		}
		outHandled = append(outHandled, a)
	}
	if len(reopenable) == 0 {
		return pending, outHandled
	}
	seen := make(map[string]struct{}, len(pending)+len(reopenable))
	for _, a := range pending {
		seen[a.ID] = struct{}{}
	}
	outPending = make([]store.Approval, 0, len(pending)+len(reopenable))
	outPending = append(outPending, pending...)
	for _, a := range reopenable {
		if _, dup := seen[a.ID]; dup {
			continue
		}
		seen[a.ID] = struct{}{}
		outPending = append(outPending, a)
	}
	return outPending, outHandled
}

// handleReopenApproval moves an approved-but-execution-failed action approval back to pending
// so the human can review the latest target state and re-confirm. Human-only (local or paired
// remote); agents and CLI clients must not reopen approvals. When the target has moved on, the
// current conflict is reported in the response body as `conflict` so the UI can show the
// latest diff immediately.
func (s *Server) handleReopenApproval(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	// Human-only (local desktop or paired remote); mirrors the evolution.apply resolve guard.
	// Reopening never applies anything: the card goes back to pending and re-approval still
	// goes through preflight + expectedVersion, including the local-only delete restriction.
	if s.rejectAgentOrCLIRequest(w, r, "重新确认执行失败的审批仅限人类操作，Agent/CLI 不能自行处理") {
		return
	}
	reopened, err := s.engine.ReopenFailedApproval(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, errors.New("审批单不存在"))
			return
		}
		if errors.Is(err, engine.ErrApprovalProposerDeleted) || errors.Is(err, engine.ErrApprovalTopicArchived) ||
			errors.Is(err, engine.ErrApprovalNotReopenable) {
			writeErr(w, http.StatusConflict, err)
			return
		}
		writeErrOrNotFound(w, http.StatusBadRequest, err)
		return
	}
	resp := map[string]any{"approval": engine.SanitizeApprovalForPublic(reopened), "conflict": nil}
	if reopened.Status == store.ApprovalPending {
		if pErr := s.engine.ApprovalPreflightForReopen(r.Context(), reopened.ID, nil); pErr != nil {
			var pre *engine.ApprovalPreflightError
			if errors.As(pErr, &pre) {
				resp["conflict"] = map[string]any{
					"code": pre.Code, "message": pre.Message, "targetType": pre.TargetType, "targetId": pre.TargetID, "field": pre.Field,
					"expectedVersion": pre.ExpectedVersion, "currentVersion": pre.CurrentVersion, "currentContent": pre.CurrentContent,
				}
			}
		}
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleCancelApproval(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var body cancelApprovalRequest
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	settled, err := s.engine.CancelApproval(r.Context(), id, body.Reason)
	if err != nil {
		writeErrOrNotFoundMsg(w, http.StatusBadRequest, err, "审批单不存在")
		return
	}
	writeJSON(w, http.StatusOK, engine.SanitizeApprovalForPublic(settled))
}
