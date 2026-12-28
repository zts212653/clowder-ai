package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// ErrApprovalProposerDeleted is returned when approving or choosing on a pending
// approval whose proposing agent no longer exists.
var ErrApprovalProposerDeleted = errors.New("发起该审批的成员已删除，无法批准执行")

// ErrApprovalTopicArchived is returned when approving or choosing on a pending
// approval whose topic is archived.
var ErrApprovalTopicArchived = errors.New("所属话题已归档，无法批准执行")

// ResolveApproval atomically settles a pending approval, runs its registered server-side
// executor (if approved), writes a concise structured receipt back to the origin topic,
// and delivers it via live Steer or agent wake according to wakePolicy.
func (e *Engine) ResolveApproval(ctx context.Context, in ResolveApprovalInput) (store.Approval, error) {
	id := strings.TrimSpace(in.ApprovalID)
	if id == "" {
		return store.Approval{}, errors.New("approvalId 不能为空")
	}
	if err := store.CheckMaxRunes("option", in.Option, store.MaxTitleRunes); err != nil {
		return store.Approval{}, err
	}
	if err := store.CheckMaxRunes("reason", in.Reason, store.MaxSummaryRunes); err != nil {
		return store.Approval{}, err
	}
	if err := store.CheckMaxRunes("decidedBy", in.DecidedBy, store.MaxTitleRunes); err != nil {
		return store.Approval{}, err
	}
	cur, err := e.store.GetApproval(ctx, id)
	if err != nil {
		return store.Approval{}, err
	}
	if cur.Status == store.ApprovalDeferred {
		return store.Approval{}, errors.New("拍板卡将在本轮回复完成后发布，请稍候")
	}
	if store.IsReopenableEvolutionApproval(cur) {
		// Approved-but-failed evolution card (e.g. legacy v2.1.2 cards, or a version conflict
		// during execution). The human must explicitly reopen it (ReopenFailedApproval) and
		// re-confirm against the latest target; returning 200 with the stale card would look
		// like success. Other action types keep the legacy behaviour below.
		return cur, &ApprovalPreflightError{
			Code:    ApprovalExecFailedNeedsReopenCode,
			Message: "该审批上次未能写入（起草基线已过期），请先查看最新差异并重新确认",
		}
	}
	if cur.Status != store.ApprovalPending {
		return cur, nil
	}

	nextStatus, chosenOption, reason, decidedBy, err := parseApprovalResolution(cur, in)
	if err != nil {
		return store.Approval{}, err
	}

	if nextStatus == store.ApprovalApproved {
		if tp, tErr := e.store.GetTopic(ctx, cur.TopicID); errors.Is(tErr, store.ErrNotFound) {
			return store.Approval{}, store.ErrNotFound
		} else if tErr != nil {
			return store.Approval{}, tErr
		} else if tp.Archived {
			if canceled, cChanged, cErr := e.store.CancelApprovalCAS(ctx, id, store.ApprovalArchivedTopicCancelReason); cErr == nil && cChanged {
				e.publishApprovalUpdated(canceled)
			}
			return store.Approval{}, ErrApprovalTopicArchived
		}
		if proposerID := strings.TrimSpace(cur.AgentID); proposerID != "" {
			if _, gErr := e.store.GetAgent(ctx, proposerID); errors.Is(gErr, store.ErrNotFound) {
				if canceled, cChanged, cErr := e.store.CancelApprovalCAS(ctx, id, store.ApprovalDeletedAgentCancelReason); cErr == nil && cChanged {
					e.publishApprovalUpdated(canceled)
					e.reconcileTopicAfterApprovalChange(ctx, canceled.TopicID)
				}
				return store.Approval{}, fmt.Errorf("%w: %s", ErrApprovalProposerDeleted, proposerID)
			} else if gErr != nil {
				return store.Approval{}, gErr
			}
		}
	}
	if nextStatus == store.ApprovalApproved && cur.Kind == store.ApprovalKindAction {
		if handler, ok := e.lookupApprovalHandler(cur.ActionType); ok {
			if preflight, ok := handler.(ApprovalPreflightHandler); ok {
				if err := preflight.Preflight(ctx, cur, ApprovalPreflightRequest{
					ExpectedVersion: in.ExpectedVersion,
				}); err != nil {
					return store.Approval{}, err
				}
			}
		}
	}

	attention := ""
	if a := in.Attention; a != nil && a.VisibleMS != nil {
		if pending, err := e.store.CountOtherPendingApprovals(ctx, id); err == nil {
			ms := max(int64(0), min(*a.VisibleMS, 86_400_000))
			sample := store.ApprovalAttention{VisibleMS: &ms, ActiveTopics: len(e.ActiveTopicIDs()), PendingApprovals: pending}
			var payload struct{ WorkRefs []json.RawMessage }
			if cur.Kind == store.ApprovalKindDecision && json.Unmarshal([]byte(cur.PayloadJSON), &payload) == nil && len(payload.WorkRefs) > 0 {
				sample.WorkOpened = a.WorkOpened
			}
			raw, _ := json.Marshal(sample)
			attention = string(raw)
		}
	}
	settled, changed, err := e.store.ResolveApprovalCAS(ctx, id, nextStatus, chosenOption, reason, decidedBy, attention)
	if err != nil {
		return store.Approval{}, err
	}
	if !changed {
		// Another request won the CAS race; return canonical settled state without double execution.
		return settled, nil
	}

	// Execute registered server-side side effect ONLY after CAS approval succeeds.
	settled, execErr := e.executeApprovedAction(withApprovalResolveOptions(ctx, in), settled)
	if execErr != nil {
		var pre *ApprovalPreflightError
		if errors.As(execErr, &pre) && store.IsReopenableEvolutionApproval(settled) {
			// Version conflict raced the write: the card is recorded as approved+failed (reopenable)
			// but must NOT produce a receipt or wake the proposer. Answer a structured 409 and let
			// live clients refresh the failed state.
			e.publishApprovalUpdated(settled)
			e.reconcileTopicAfterApprovalChange(context.WithoutCancel(ctx), settled.TopicID)
			applog.Warn("engine", "approval.exec_conflict", "id", settled.ID, "topic", applog.ShortID(settled.TopicID), "code", pre.Code)
			return settled, pre
		}
		e.publishApprovalUpdated(settled)
		return store.Approval{}, execErr
	}

	persistCtx := context.WithoutCancel(ctx)
	e.publishApprovalUpdated(settled)
	e.reconcileTopicAfterApprovalChange(persistCtx, settled.TopicID)
	e.publishApprovalReceipt(persistCtx, settled, decidedBy)

	applog.Info("engine", "approval.resolved",
		"id", settled.ID,
		"topic", applog.ShortID(settled.TopicID),
		"status", string(settled.Status),
		"exec", string(settled.ExecStatus),
	)
	return settled, nil
}

// ErrApprovalNotReopenable is returned when the approval is not an approved-but-failed
// evolution card, or when its target can no longer be re-confirmed (missing / already matches).
var ErrApprovalNotReopenable = errors.New("该审批不可重新确认")

// ReopenFailedApproval moves an approved-but-failed evolution approval back to pending so the
// human can review the latest target state and re-confirm. Only evolution.apply cards qualify
// (see store.IsReopenableEvolutionApproval); their failure is always a recoverable version
// conflict and re-applying is idempotent. Other action types may have side effects that must
// not be re-run. The target's version protection is not relaxed: re-approval goes through the
// normal Preflight + expectedVersion path.
func (e *Engine) ReopenFailedApproval(ctx context.Context, approvalID string) (store.Approval, error) {
	id := strings.TrimSpace(approvalID)
	if id == "" {
		return store.Approval{}, errors.New("approvalId 不能为空")
	}
	cur, err := e.store.GetApproval(ctx, id)
	if err != nil {
		return store.Approval{}, err
	}
	if err := e.CheckApprovalReopen(ctx, cur); err != nil {
		return store.Approval{}, err
	}
	reopened, changed, err := e.store.ReopenFailedApprovalCAS(ctx, id)
	if err != nil {
		return store.Approval{}, err
	}
	if !changed {
		return reopened, nil
	}
	e.publishApprovalUpdated(reopened)
	e.reconcileTopicAfterApprovalChange(context.WithoutCancel(ctx), reopened.TopicID)
	applog.Info("engine", "approval.reopened", "id", reopened.ID, "topic", applog.ShortID(reopened.TopicID), "action", reopened.ActionType)
	return reopened, nil
}

// CheckApprovalReopen checks the original unredacted card before offering or executing a reopen.
func (e *Engine) CheckApprovalReopen(ctx context.Context, cur store.Approval) error {
	if !store.IsReopenableEvolutionApproval(cur) {
		return fmt.Errorf("%w：仅执行失败的成员画像/活记忆提案可重新确认", ErrApprovalNotReopenable)
	}
	if tp, tErr := e.store.GetTopic(ctx, cur.TopicID); errors.Is(tErr, store.ErrNotFound) {
		return store.ErrNotFound
	} else if tErr != nil {
		return tErr
	} else if tp.Archived {
		return ErrApprovalTopicArchived
	}
	if proposerID := strings.TrimSpace(cur.AgentID); proposerID != "" {
		if _, gErr := e.store.GetAgent(ctx, proposerID); errors.Is(gErr, store.ErrNotFound) {
			return fmt.Errorf("%w: %s", ErrApprovalProposerDeleted, proposerID)
		} else if gErr != nil {
			return gErr
		}
	}
	// Exclude records that can no longer be handled: a target that no longer exists, or a
	// draft whose content is already applied. These are not version conflicts; reopening them
	// would only produce another failure.
	if handler, ok := e.lookupApprovalHandler(cur.ActionType); ok {
		if elig, ok := handler.(ApprovalReopenEligibilityHandler); ok {
			reason, rErr := elig.ReopenBlockReason(ctx, cur)
			if rErr != nil {
				return rErr
			}
			if reason != "" {
				return fmt.Errorf("%w：%s", ErrApprovalNotReopenable, reason)
			}
		}
	}
	return nil
}

// ApprovalPreflightForReopen runs the action handler's preflight against the current target
// state and reports the conflict (if any) without changing the approval. Used by the reopen
// endpoint so the UI can immediately show the latest diff.
func (e *Engine) ApprovalPreflightForReopen(ctx context.Context, approvalID string, expectedVersion *int64) error {
	cur, err := e.store.GetApproval(ctx, strings.TrimSpace(approvalID))
	if err != nil {
		return err
	}
	return e.preflightApproval(ctx, cur, expectedVersion)
}

func (e *Engine) preflightApproval(ctx context.Context, cur store.Approval, expectedVersion *int64) error {
	if cur.Kind != store.ApprovalKindAction {
		return nil
	}
	handler, ok := e.lookupApprovalHandler(cur.ActionType)
	if !ok {
		return nil
	}
	preflight, ok := handler.(ApprovalPreflightHandler)
	if !ok {
		return nil
	}
	return preflight.Preflight(ctx, cur, ApprovalPreflightRequest{ExpectedVersion: expectedVersion})
}

func parseApprovalResolution(cur store.Approval, in ResolveApprovalInput) (store.ApprovalStatus, string, string, string, error) {
	decision := strings.ToLower(strings.TrimSpace(in.Decision))
	reason := strings.TrimSpace(in.Reason)
	decidedBy := strings.TrimSpace(in.DecidedBy)
	if decidedBy == "" {
		decidedBy = "用户"
	}
	if decidedBy == EvolutionAutoDecider || decidedBy == ElevateSessionAutoDecider {
		return "", "", "", "", errors.New("decidedBy 不能使用系统保留身份")
	}

	switch decision {
	case "approve", "choose":
		chosenOption := ""
		if cur.Kind == store.ApprovalKindDecision {
			opt, err := resolveApprovalDecisionOption(cur.Options, strings.TrimSpace(in.Option))
			if err != nil {
				return "", "", "", "", err
			}
			chosenOption = opt
		}
		return store.ApprovalApproved, chosenOption, reason, decidedBy, nil
	case "reject", "steer", "skip":
		if cur.Kind == store.ApprovalKindDecision {
			if decision == "skip" || (decision == "reject" && reason == "") {
				return store.ApprovalSkipped, "", "", decidedBy, nil
			}
			if reason == "" {
				return "", "", "", "", errors.New("回复不能为空")
			}
			return store.ApprovalSteered, "", reason, decidedBy, nil
		}
		if decision == "reject" {
			return store.ApprovalRejected, "", reason, decidedBy, nil
		}
	}
	return "", "", "", "", fmt.Errorf("当前审批不支持决议类型 %q", in.Decision)
}

func resolveApprovalDecisionOption(options []store.ApprovalOption, optInput string) (string, error) {
	if len(options) == 0 {
		return optInput, nil
	}
	if optInput == "" {
		return "", errors.New("请选择一个选项")
	}
	for _, o := range options {
		if o.ID == optInput || o.Label == optInput {
			return o.Label, nil
		}
	}
	return "", fmt.Errorf("未知选项 %q", optInput)
}

func (e *Engine) executeApprovedAction(ctx context.Context, settled store.Approval) (store.Approval, error) {
	if settled.Status != store.ApprovalApproved || settled.Kind != store.ApprovalKindAction {
		return settled, nil
	}
	persistCtx := context.WithoutCancel(ctx)
	handler, ok := e.lookupApprovalHandler(settled.ActionType)
	if !ok {
		errMsg := i18n.Pick(
			e.resolvedLocale(persistCtx),
			fmt.Sprintf("未注册的 actionType %q，服务端未执行", settled.ActionType),
			fmt.Sprintf("unregistered actionType %q; not executed on server", settled.ActionType),
		)
		updated, uErr := e.store.UpdateApprovalExecution(persistCtx, settled.ID, store.ApprovalExecFailed, "", "", errMsg)
		if uErr != nil {
			applog.Warn("engine", "approval.exec_record_failed", "id", settled.ID, "action", settled.ActionType, "err", uErr)
			settled.ExecStatus = store.ApprovalExecFailed
			settled.ExecError = errMsg
			return settled, fmt.Errorf("记录执行结果失败: %w", uErr)
		}
		applog.Warn("engine", "approval.exec_failed", "id", settled.ID, "action", settled.ActionType, "err", errMsg)
		return updated, nil
	}
	resVal, execSummary, execErr := handler.Execute(ctx, settled)
	resJSON := ""
	if resVal != nil {
		if raw, mErr := json.Marshal(resVal); mErr == nil {
			resJSON = string(raw)
		}
	}
	if execErr != nil {
		// A structured preflight error from Execute means a recoverable target/version conflict
		// raced the write. Record it with its machine-readable code and surface it to the caller
		// (instead of the usual (updated, nil)) so ResolveApproval can answer 409 and skip the
		// receipt/wake. Ordinary failures keep the legacy contract: recorded, not surfaced.
		errCode := ""
		var pre *ApprovalPreflightError
		if errors.As(execErr, &pre) && strings.HasSuffix(pre.Code, "_version_conflict") {
			errCode = store.ExecErrorCodeVersionConflict
		}
		updated, uErr := e.store.UpdateApprovalExecutionWithCode(persistCtx, settled.ID, store.ApprovalExecFailed, resJSON, execSummary, execErr.Error(), errCode)
		if uErr != nil {
			applog.Warn("engine", "approval.exec_record_failed", "id", settled.ID, "action", settled.ActionType, "err", uErr)
			settled.ExecStatus = store.ApprovalExecFailed
			settled.ExecResultJSON = resJSON
			settled.ExecSummary = execSummary
			settled.ExecError = execErr.Error()
			return settled, fmt.Errorf("记录执行结果失败: %w", uErr)
		}
		applog.Warn("engine", "approval.exec_failed", "id", settled.ID, "action", settled.ActionType, "err", execErr, "code", errCode)
		if errCode != "" {
			return updated, pre
		}
		return updated, nil
	}
	updated, uErr := e.store.UpdateApprovalExecution(persistCtx, settled.ID, store.ApprovalExecSucceeded, resJSON, execSummary, "")
	if uErr != nil {
		applog.Warn("engine", "approval.exec_record_failed", "id", settled.ID, "action", settled.ActionType, "err", uErr)
		settled.ExecStatus = store.ApprovalExecFailed
		settled.ExecError = "执行结果写账失败"
		return settled, fmt.Errorf("记录执行结果失败: %w", uErr)
	}
	applog.Info("engine", "approval.exec_succeeded", "id", settled.ID, "action", settled.ActionType)
	return updated, nil
}

func (e *Engine) publishApprovalReceipt(ctx context.Context, settled store.Approval, decidedBy string) {
	// Dual-channel receipt back to origin topic + proposing agent.
	loc := e.resolvedLocale(ctx)
	receiptText := formatApprovalReceiptForLocale(SanitizeApprovalForPublic(settled), loc)
	receiptMsg, msgErr := e.store.CreateMessage(ctx, store.Message{
		TopicID:          settled.TopicID,
		Channel:          store.ChannelPublic,
		SenderType:       store.SenderSystem,
		SenderName:       decidedBy,
		TriggerMessageID: settled.CardMessageID,
		Content:          receiptText,
		Status:           store.StatusComplete,
	})
	if msgErr != nil {
		return
	}
	_, _ = e.store.MarkTopicRead(ctx, settled.TopicID, receiptMsg.Seq)
	if fresh, fErr := e.store.GetTopic(ctx, settled.TopicID); fErr == nil {
		e.publishTopicUpdated(fresh)
	}
	e.broker.Publish(settled.TopicID, SSEEvent{Type: "message_created", Data: receiptMsg})

	if targetAgent := strings.TrimSpace(settled.AgentID); targetAgent != "" {
		e.deliverApprovalReceiptToAgent(settled, receiptMsg, receiptText, targetAgent)
	}
}

// CancelApproval cancels a still-pending approval (e.g. withdrawn by agent or human).
func (e *Engine) CancelApproval(ctx context.Context, approvalID, reason string) (store.Approval, error) {
	id := strings.TrimSpace(approvalID)
	if id == "" {
		return store.Approval{}, errors.New("approvalId 不能为空")
	}
	if err := store.CheckMaxRunes("reason", reason, store.MaxSummaryRunes); err != nil {
		return store.Approval{}, err
	}
	settled, changed, err := e.store.CancelApprovalCAS(ctx, id, reason)
	if err != nil {
		return store.Approval{}, err
	}
	if changed {
		e.publishApprovalUpdated(settled)
		e.reconcileTopicAfterApprovalChange(ctx, settled.TopicID)
	}
	return settled, nil
}

func (e *Engine) publishApprovalUpdated(a store.Approval) {
	public := SanitizeApprovalForPublic(a)
	if public.Reopenable {
		public.Reopenable = e.CheckApprovalReopen(context.Background(), a) == nil
	}
	ev := SSEEvent{Type: "approval_updated", Data: public}
	if a.TopicID != "" {
		e.broker.Publish(a.TopicID, ev)
	}
	e.broker.Publish(GlobalTopicKey, ev)
}

// PublishApprovalUpdated broadcasts a sanitized approval_updated SSE event.
func (e *Engine) PublishApprovalUpdated(a store.Approval) { e.publishApprovalUpdated(a) }

func (e *Engine) reconcileTopicAfterApprovalChange(ctx context.Context, topicID string) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return
	}
	rem, err := e.store.CountPendingApprovalsByTopic(ctx, topicID)
	if err != nil {
		return
	}
	if rem > 0 {
		return
	}
	if tp.Status == store.TopicError {
		return
	}
	tp.NeedsReplyNote = ""
	if tp.Status == store.TopicNeedsReply {
		if len(e.ActivePublicAgents(topicID)) > 0 {
			tp.Status = store.TopicWorking
		} else {
			tp.Status = store.TopicIdle
			tp.StatusNote = ""
		}
	}
	if updated, uErr := e.store.UpdateTopic(ctx, tp); uErr == nil {
		e.publishTopicUpdated(updated)
	}
}

func (e *Engine) deliverApprovalReceiptToAgent(settled store.Approval, receiptMsg store.Message, receiptText, targetAgent string) {
	if settled.IsSkippedDecision() {
		return
	}
	// Never wake or steer a cat inside a cat-group or P2P 1v1 friend topic for outbound/wake approval receipts:
	// any resulting public reply in a peer-synced topic is automatically broadcast to remote peers.
	if settled.ActionType == "group.send" || settled.ActionType == "group.wake" || settled.ActionType == "friend.send" || settled.ActionType == "friend.wake" {
		if tp, err := e.store.GetTopic(context.Background(), settled.TopicID); err == nil &&
			(store.IsGroupTopicExternalKey(tp.ExternalKey) || store.IsFriendTopicExternalKey(tp.ExternalKey)) {
			return
		}
	}
	// 1. If the proposing agent is actively running a public turn in this topic right now,
	// push via Steer with segment splitting so post-decision output lands below the receipt.
	if ok, _ := e.trySteerPublicActive(settled.TopicID, targetAgent, receiptText, receiptMsg.ID, true); ok {
		return
	}
	// 2. Otherwise wake according to wakePolicy.
	if !approvalShouldWake(settled) {
		return
	}
	// Preserve historical approval attribution and receipt, but skip waking a deleted proposing agent.
	if !e.agentStillExists(targetAgent) {
		return
	}
	loc := e.resolvedLocale(context.Background())
	note := i18n.Pick(loc, "人类已完成审批/拍板，请按回执结果继续处理", "The user has resolved the approval/decision—proceed according to the receipt.")
	if settled.Status == store.ApprovalSteered || settled.Status == store.ApprovalRejected {
		if settled.Kind == store.ApprovalKindDecision {
			note = i18n.Pick(loc, "人类未选预设方案并给出了自定义回复，请按人类意见调整方案", "The user provided a custom response instead of the preset options—revise your plan based on their feedback.")
		} else {
			note = i18n.Pick(loc, "人类拒绝了你的提案，请根据拒绝原因调整方案", "The user rejected your proposal—adjust your plan based on their reason.")
		}
	} else if settled.ExecStatus == store.ApprovalExecFailed {
		note = i18n.Pick(loc, "人类已批准你的提案，但服务端执行失败，请根据回执中的失败原因处理", "The user approved your proposal, but server-side execution failed—check the receipt and handle the error.")
	}
	_ = e.dispatchTargets(settled.TopicID, []string{targetAgent}, ModeExecute, receiptMsg, false, note, "", 0, "")
}

func approvalShouldWake(settled store.Approval) bool {
	if settled.IsSkippedDecision() {
		return false
	}
	switch settled.WakePolicy {
	case store.ApprovalWakeAlways:
		return true
	case store.ApprovalWakeOnReject:
		return settled.Status == store.ApprovalSteered || settled.Status == store.ApprovalRejected || settled.ExecStatus == store.ApprovalExecFailed
	case store.ApprovalWakeNever:
		return false
	default:
		return settled.Kind == store.ApprovalKindDecision
	}
}

func isWakeableApprovalReceipt(ctx context.Context, st *store.Store, m store.Message) bool {
	if m.SenderType != store.SenderSystem || strings.TrimSpace(m.TriggerMessageID) == "" {
		return false
	}
	card, err := st.GetMessage(ctx, m.TriggerMessageID)
	if err != nil || strings.TrimSpace(card.ApprovalID) == "" {
		return false
	}
	apr, err := st.GetApproval(ctx, card.ApprovalID)
	return err == nil && approvalShouldWake(apr)
}

func formatApprovalReceipt(a store.Approval) string {
	return formatApprovalReceiptForLocale(a, i18n.LocaleZhCN)
}

func formatApprovalReceiptForLocale(a store.Approval, loc i18n.Locale) string {
	if i18n.IsEnglish(loc) {
		var parts []string
		if a.Kind == store.ApprovalKindDecision {
			if a.Status == store.ApprovalApproved {
				parts = append(parts, fmt.Sprintf("[Decision Receipt] Selected \"%s\" (for \"%s\")", a.ChosenOption, a.Title))
				if a.DecisionReason != "" {
					parts = append(parts, "Note: "+a.DecisionReason)
				}
				return strings.Join(parts, " · ")
			}
			if !a.IsSkippedDecision() {
				return fmt.Sprintf("[Decision Receipt] Custom response (for \"%s\"): %s", a.Title, strings.TrimSpace(a.DecisionReason))
			}
			return fmt.Sprintf("[Decision Receipt] Skipped \"%s\"", a.Title)
		}

		if a.Status == store.ApprovalApproved {
			parts = append(parts, fmt.Sprintf("[Approval Receipt] Approved \"%s\" (%s)", a.Title, a.ActionType))
			switch a.ExecStatus {
			case store.ApprovalExecSucceeded:
				if a.ExecSummary != "" {
					parts = append(parts, "Result: "+a.ExecSummary)
				} else {
					parts = append(parts, "Executed on server")
				}
			case store.ApprovalExecFailed:
				if a.ExecError != "" {
					parts = append(parts, "Execution failed: "+a.ExecError)
				} else {
					parts = append(parts, "Execution failed")
				}
			}
		} else {
			parts = append(parts, fmt.Sprintf("[Approval Receipt] Rejected \"%s\" (%s)", a.Title, a.ActionType))
			if a.DecisionReason != "" {
				parts = append(parts, "Reason: "+a.DecisionReason)
			}
		}
		return strings.Join(parts, " · ")
	}

	var parts []string
	if a.Kind == store.ApprovalKindDecision {
		if a.Status == store.ApprovalApproved {
			parts = append(parts, fmt.Sprintf("【拍板回执】已选定「%s」（针对「%s」）", a.ChosenOption, a.Title))
			if a.DecisionReason != "" {
				parts = append(parts, "附言："+a.DecisionReason)
			}
			return strings.Join(parts, " · ")
		}
		if !a.IsSkippedDecision() {
			return fmt.Sprintf("【拍板回执】自定义回复（针对「%s」）：%s", a.Title, strings.TrimSpace(a.DecisionReason))
		}
		return fmt.Sprintf("【拍板回执】已跳过「%s」", a.Title)
	}

	if a.Status == store.ApprovalApproved {
		parts = append(parts, fmt.Sprintf("【审批回执】已批准「%s」（%s）", a.Title, a.ActionType))
		switch a.ExecStatus {
		case store.ApprovalExecSucceeded:
			if a.ExecSummary != "" {
				parts = append(parts, "执行结果："+a.ExecSummary)
			} else {
				parts = append(parts, "服务端已执行完成")
			}
		case store.ApprovalExecFailed:
			if a.ExecError != "" {
				parts = append(parts, "执行失败："+a.ExecError)
			} else {
				parts = append(parts, "执行失败")
			}
		}
	} else {
		parts = append(parts, fmt.Sprintf("【审批回执】已拒绝「%s」（%s）", a.Title, a.ActionType))
		if a.DecisionReason != "" {
			parts = append(parts, "原因："+a.DecisionReason)
		}
	}
	return strings.Join(parts, " · ")
}

func defaultActionLabel(actionType string) string {
	switch {
	case strings.HasPrefix(actionType, "schedule."):
		return "定时任务"
	case strings.HasPrefix(actionType, "memory."):
		return "长期记忆"
	case strings.HasPrefix(actionType, "plugin."):
		return "插件动作"
	default:
		return "系统审批"
	}
}
