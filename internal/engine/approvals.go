package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// ApprovalActionHandler defines a server-side gated side-effect executor.
// Built-in subsystems (e.g. schedules) and future plugins / memory writers register
// handlers here so every gated mutation shares one approval lifecycle, UI, receipt,
// and audit history without adapter bloat.
type ApprovalActionHandler interface {
	ActionType() string
	ActionLabel() string
	DefaultWakePolicy() store.ApprovalWakePolicy
	Validate(ctx context.Context, topic store.Topic, payload json.RawMessage) (ApprovalValidation, error)
	Execute(ctx context.Context, approval store.Approval) (result any, summary string, err error)
}

// ApprovalValidation carries normalized metadata produced by a handler before persisting.
// Preview always replaces any client-supplied preview rows for registered action handlers.
// When OverrideMetadata is true, Title, Summary, and the handler's ActionLabel also
// unconditionally replace client-supplied values.
type ApprovalValidation struct {
	Title             string
	Summary           string
	Preview           []store.ApprovalPreviewRow
	NormalizedPayload json.RawMessage
	OverrideMetadata  bool
}

// CreateApprovalInput is the unified request to create either a structured decision
// (`kind=decision`) or a gated side-effect proposal (`kind=action`).
type CreateApprovalInput struct {
	TopicID         string
	SourceMessageID string
	FromAgentID     string
	Kind            store.ApprovalKind
	ActionType      string
	ActionLabel     string
	Title           string
	Summary         string
	Payload         json.RawMessage
	Preview         []store.ApprovalPreviewRow
	Options         []store.ApprovalOption
	AllowNote       *bool
	WakePolicy      store.ApprovalWakePolicy
}

// ApprovalCreateDecision tells CreateApproval whether to persist a normal pending
// approval card or silently execute an eligible restricted auto-evolution record.
type ApprovalCreateDecision int

const (
	ApprovalCreateCard ApprovalCreateDecision = iota
	ApprovalCreateSilent
)

// ApprovalCreateError reports a rejected approval request that must not create a
// pending card (e.g. evolution hard walls return 423/403/409 directly).
type ApprovalCreateError struct {
	Status  int
	Code    string
	Message string
}

func (e *ApprovalCreateError) Error() string {
	if e == nil {
		return ""
	}
	if strings.TrimSpace(e.Message) != "" {
		return e.Message
	}
	return e.Code
}

type ApprovalCreatePolicy func(ctx context.Context, tp store.Topic, record *store.Approval) (ApprovalCreateDecision, error)

const (
	EvolutionAutoDecider      = "system:evolution-auto"
	ElevateSessionAutoDecider = "system:elevate-session"
)

func (e *Engine) SetApprovalCreatePolicy(fn ApprovalCreatePolicy) {
	e.approvalPolicy = fn
}

// ResolveApprovalInput represents a human resolving an approval from either the Inbox
// drawer or the in-topic approval card.
//
// On decision cards, "steer" requires a non-empty reply and "skip" leaves a
// receipt without interrupting or waking the agent. Legacy "reject" maps to
// "steer" with a non-empty reason and "skip" otherwise.
type ResolveApprovalInput struct {
	Attention  *store.ApprovalAttention
	ApprovalID string
	Decision   string // "approve" | "reject" | "choose" | "steer" | "skip"
	Option     string // option ID or label (for decision kind)
	Reason     string // rejection reason, custom decision response, or optional human note
	DecidedBy  string
	// Optional confirmation baselines forwarded to preflight handlers.
	ExpectedVersion *int64
}

// RegisterApprovalHandler registers or replaces a server-side action executor.
func (e *Engine) RegisterApprovalHandler(h ApprovalActionHandler) {
	if h == nil || strings.TrimSpace(h.ActionType()) == "" {
		return
	}
	e.approvals.mu.Lock()
	if e.approvals.handlers == nil {
		e.approvals.handlers = map[string]ApprovalActionHandler{}
	}
	e.approvals.handlers[strings.TrimSpace(h.ActionType())] = h
	e.approvals.mu.Unlock()
}

func (e *Engine) lookupApprovalHandler(actionType string) (ApprovalActionHandler, bool) {
	e.approvals.mu.RLock()
	defer e.approvals.mu.RUnlock()
	h, ok := e.approvals.handlers[strings.TrimSpace(actionType)]
	return h, ok
}

// RegisteredApprovalActionTypes returns all registered server-side approval action types
// in deterministic sorted order.
func (e *Engine) RegisteredApprovalActionTypes() []string {
	e.approvals.mu.RLock()
	defer e.approvals.mu.RUnlock()
	types := make([]string, 0, len(e.approvals.handlers))
	for k := range e.approvals.handlers {
		types = append(types, k)
	}
	sort.Strings(types)
	return types
}

// CreateApproval validates and persists a structured decision or action proposal,
// anchors an inline card message into the topic timeline, and broadcasts `approval_updated`.
func (e *Engine) CreateApproval(ctx context.Context, in CreateApprovalInput) (store.Approval, error) {
	topicID := strings.TrimSpace(in.TopicID)
	if topicID == "" {
		return store.Approval{}, errors.New("topicId 不能为空")
	}
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return store.Approval{}, err
	}
	if tp.Archived {
		return store.Approval{}, errors.New("话题已归档，无法发起审批或拍板")
	}
	if err := store.CheckMaxRunes("actionType", in.ActionType, store.MaxTitleRunes); err != nil {
		return store.Approval{}, err
	}

	fromID, fromName, sourceMsgID, deferDecision, err := e.resolveApprovalSender(ctx, topicID, in.FromAgentID, in.SourceMessageID)
	if err != nil {
		return store.Approval{}, err
	}

	record, err := e.buildApprovalRecord(ctx, tp, in, fromID, fromName, sourceMsgID)
	if err != nil {
		return store.Approval{}, err
	}
	if record.ActionType == ActionEvolutionApply && e.approvalPolicy != nil {
		decision, pErr := e.approvalPolicy(ctx, tp, &record)
		if pErr != nil {
			return store.Approval{}, pErr
		}
		if decision == ApprovalCreateSilent {
			created, sErr := e.createSilentEvolutionApproval(ctx, record)
			if sErr != nil {
				return store.Approval{}, sErr
			}
			applog.Info("engine", "approval.auto_executed",
				"id", created.ID, "topic", applog.ShortID(topicID), "action", created.ActionType, "exec", string(created.ExecStatus))
			return created, nil
		}
	}
	if tp.EndlessMode {
		return store.Approval{}, errors.New("当前话题处于 RSI 模式，禁止请求人类审批或拍板，请自行决策继续推进")
	}
	if tp.IsSubtopic && !tp.Pinned {
		if record.Kind == store.ApprovalKindAction {
			target, err := e.visibleTopic(ctx, tp)
			if err != nil {
				return store.Approval{}, err
			}
			return store.Approval{}, fmt.Errorf("子话题不能代理审批，请向主话题「%s」(%s) 回报，由主话题重新发起审批", target.Title, target.ID)
		}
		if record.Kind == store.ApprovalKindDecision {
			var detail strings.Builder
			fmt.Fprintf(&detail, "%s\n%s", record.Title, record.Summary)
			for _, o := range record.Options {
				fmt.Fprintf(&detail, "\n- %s %s", o.Label, o.Description)
			}
			res, err := e.escalateSubtopic(ctx, tp, detail.String())
			if err == nil {
				err = errors.New(res.Reason)
			}
			return store.Approval{}, err
		}
	}
	stageDeferred := record.Kind == store.ApprovalKindDecision && fromID != "" && deferDecision && sourceMsgID != ""
	if stageDeferred {
		record.Status = store.ApprovalDeferred
	}

	var covered []string
	if record.ActionType == ActionEvolutionApply {
		covered, err = e.store.CoveredEvolutionApprovals(ctx, record.PayloadJSON)
		if err != nil {
			return store.Approval{}, err
		}
	}
	created, err := e.store.CreateApproval(ctx, record)
	if err != nil {
		return store.Approval{}, err
	}
	if stageDeferred {
		e.markSlotProposedApproval(topicID, fromID)
		applog.Info("engine", "approval.deferred", "id", created.ID, "topic", applog.ShortID(topicID), "agent", fromID, "source", applog.ShortID(created.SourceMessageID))
		if !e.isApprovalHostStillRunning(topicID, fromID) {
			if msg, mErr := e.store.GetMessage(ctx, created.SourceMessageID); mErr != nil || msg.Status == store.StatusComplete {
				if pub, ok := e.publishDeferredApprovalByID(ctx, topicID, created.ID, created.SourceMessageID); ok {
					return pub, nil
				}
			} else if !(msg.Status == store.StatusInterrupted && e.isPlannedRestartActive()) {
				_ = e.store.DeleteDeferredApprovalsByMessages(ctx, topicID, []string{created.SourceMessageID})
			}
		}
		return created, nil
	}

	created = e.finalizeCreatedApproval(ctx, tp, created, sourceMsgID, fromID, fromName)
	if created.CardMessageID != "" {
		for _, id := range covered {
			if _, err := e.CancelApproval(ctx, id, "已被更新的提案取代"); err != nil {
				applog.Warn("engine", "approval.supersede_failed", "id", id, "err", err)
			}
		}
	}
	applog.Info("engine", "approval.created",
		"id", created.ID,
		"topic", applog.ShortID(topicID),
		"agent", fromID,
		"kind", string(created.Kind),
		"action", created.ActionType,
	)
	return created, nil
}

// PrepareSilentApprovedAction validates topic, sender, and action payload BEFORE
// executing a silent session-reused side effect, returning a ready-to-persist record.
func (e *Engine) PrepareSilentApprovedAction(ctx context.Context, in CreateApprovalInput) (store.Approval, error) {
	topicID := strings.TrimSpace(in.TopicID)
	if topicID == "" {
		return store.Approval{}, errors.New("topicId 不能为空")
	}
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return store.Approval{}, err
	}
	if tp.Archived {
		return store.Approval{}, errors.New("话题已归档，无法执行审批动作")
	}
	if tp.EndlessMode {
		return store.Approval{}, errors.New("当前话题处于 RSI 模式，禁止执行审批动作")
	}
	fromID, fromName, sourceMsgID, _, err := e.resolveApprovalSender(ctx, topicID, in.FromAgentID, in.SourceMessageID)
	if err != nil {
		return store.Approval{}, err
	}
	return e.buildApprovalRecord(ctx, tp, in, fromID, fromName, sourceMsgID)
}

// CommitSilentApprovedAction persists a pre-validated silent audit record and its
// execution outcome in approvals (no chat card message, no agent wake).
func (e *Engine) CommitSilentApprovedAction(
	ctx context.Context,
	record store.Approval,
	decidedBy string,
	execStatus store.ApprovalExecStatus,
	execResult any,
	execSummary string,
	execErr string,
) (store.Approval, error) {
	record.Status = store.ApprovalApproved
	record.WakePolicy = store.ApprovalWakeNever
	record.AllowNote = false
	record.DecidedBy = decidedBy
	record.DecidedAt = nil
	created, err := e.store.CreateApproval(ctx, record)
	if err != nil {
		return store.Approval{}, err
	}
	resJSON := ""
	if execResult != nil {
		if raw, mErr := json.Marshal(execResult); mErr == nil {
			resJSON = string(raw)
		}
	}
	updated, uErr := e.store.UpdateApprovalExecution(ctx, created.ID, execStatus, resJSON, execSummary, execErr)
	if uErr != nil {
		return created, uErr
	}
	e.publishApprovalUpdated(updated)
	return updated, nil
}

func (e *Engine) createSilentEvolutionApproval(ctx context.Context, record store.Approval) (store.Approval, error) {
	record.Status = store.ApprovalApproved
	record.WakePolicy = store.ApprovalWakeNever
	record.AllowNote = false
	record.DecidedBy = EvolutionAutoDecider
	record.DecidedAt = nil
	created, err := e.store.CreateApproval(ctx, record)
	if err != nil {
		return store.Approval{}, err
	}
	settled, execErr := e.executeApprovedAction(ctx, created)
	if execErr != nil {
		applog.Warn("engine", "approval.auto_record_failed", "id", created.ID, "err", execErr)
		return settled, execErr
	}
	return settled, nil
}

func (e *Engine) resolveApprovalSender(ctx context.Context, topicID, rawFromAgentID, rawSourceMsgID string) (fromID, fromName, sourceMsgID string, deferDecision bool, err error) {
	if strings.TrimSpace(rawFromAgentID) != "" {
		agents, listErr := e.listResolvedAgents(ctx)
		if listErr != nil {
			return "", "", "", false, listErr
		}
		fromID = resolveSingleAgent(rawFromAgentID, agents)
		if fromID == "" {
			return "", "", "", false, fmt.Errorf("unknown sender agent %q", rawFromAgentID)
		}
		for _, a := range agents {
			if a.ID == fromID {
				fromName = a.DisplayName
				break
			}
		}
	}

	sourceMsgID = strings.TrimSpace(rawSourceMsgID)
	if fromID != "" {
		e.mu.Lock()
		activeMsgID, canDefer := e.activeApprovalHostLocked(slotKey{topicID: topicID, agentID: fromID})
		e.mu.Unlock()
		if activeMsgID != "" {
			sourceMsgID = activeMsgID
		}
		deferDecision = canDefer
	}
	return fromID, fromName, sourceMsgID, deferDecision, nil
}

// activeApprovalHostLocked resolves the currently executing public/local turn for (topic, agent).
// A local slot blocked in waitForPredecessorSlots has activeMsgID == "", so an active draining
// remoteSlot takes precedence and never binds a predecessor's card to a queued successor turn.
func (e *Engine) activeApprovalHostLocked(key slotKey) (msgID string, deferDecision bool) {
	if s := e.slots[key]; s != nil && s.busy && s.activeMsgID != "" {
		return s.activeMsgID, s.active != nil && !s.finalizing && normalizeChannel(s.activeChannel) == store.ChannelPublic
	}
	list := e.remoteSlots[key]
	for i := len(list) - 1; i >= 0; i-- {
		if rs := list[i]; rs != nil && normalizeChannel(rs.channel) == store.ChannelPublic {
			return strings.TrimSpace(rs.messageID), true
		}
	}
	return "", false
}

func (e *Engine) isApprovalHostStillRunning(topicID, agentID string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	_, canDefer := e.activeApprovalHostLocked(slotKey{topicID: topicID, agentID: agentID})
	return canDefer
}

func (e *Engine) markSlotProposedApproval(topicID, agentID string) {
	e.mu.Lock()
	if s := e.slots[slotKey{topicID: topicID, agentID: agentID}]; s != nil && s.busy && s.activeMsgID != "" {
		s.proposedApproval = true
	}
	e.mu.Unlock()
}

func (e *Engine) publishDeferredApprovalByID(ctx context.Context, topicID, approvalID, finalMsgID string) (store.Approval, bool) {
	promoted, changed, err := e.store.PublishDeferredApprovalCAS(ctx, approvalID, finalMsgID)
	if err != nil || !changed {
		return store.Approval{}, false
	}
	tp, tErr := e.store.GetTopic(ctx, topicID)
	if tErr != nil || tp.Archived {
		return store.Approval{}, false
	}
	published := e.finalizeCreatedApproval(ctx, tp, promoted, promoted.SourceMessageID, promoted.AgentID, promoted.AgentName)
	applog.Info("engine", "approval.created",
		"id", published.ID, "topic", applog.ShortID(topicID), "agent", published.AgentID,
		"kind", string(published.Kind), "action", published.ActionType, "deferred", true,
	)
	return published, true
}

func (e *Engine) publishDeferredApprovalsForTurn(ctx context.Context, topicID, agentID, finalMsgID string, sourceMsgIDs []string) int {
	ids, err := e.store.ListDeferredApprovalIDsByMessages(ctx, topicID, agentID, sourceMsgIDs)
	if err != nil || len(ids) == 0 {
		return 0
	}
	published := 0
	for _, id := range ids {
		if _, ok := e.publishDeferredApprovalByID(ctx, topicID, id, finalMsgID); ok {
			published++
		}
	}
	return published
}

func (e *Engine) buildApprovalRecord(
	ctx context.Context,
	tp store.Topic,
	in CreateApprovalInput,
	fromID, fromName, sourceMsgID string,
) (store.Approval, error) {
	actionType := strings.TrimSpace(in.ActionType)
	_, isRegisteredAction := e.lookupApprovalHandler(actionType)
	kind := in.Kind
	switch {
	case isRegisteredAction:
		kind = store.ApprovalKindAction
	case actionType != "" && actionType != "decision.choice":
		// Reject any non-empty unregistered actionType regardless of caller-supplied
		// kind or options so unknown actions can never masquerade as decision cards.
		return store.Approval{}, e.unregisteredActionTypeError(actionType)
	case kind == "":
		kind = store.ApprovalKindDecision
	}

	payloadJSON := "{}"
	if len(in.Payload) > 0 {
		payloadJSON = strings.TrimSpace(string(in.Payload))
	}
	allowNote := true
	if in.AllowNote != nil {
		allowNote = *in.AllowNote
	}

	record := store.Approval{
		TopicID:         tp.ID,
		SourceMessageID: sourceMsgID,
		AgentID:         fromID,
		AgentName:       fromName,
		Kind:            kind,
		ActionType:      strings.TrimSpace(in.ActionType),
		ActionLabel:     strings.TrimSpace(in.ActionLabel),
		Title:           strings.TrimSpace(in.Title),
		Summary:         strings.TrimSpace(in.Summary),
		PayloadJSON:     payloadJSON,
		Preview:         in.Preview,
		AllowNote:       allowNote,
		Status:          store.ApprovalPending,
		ExecStatus:      store.ApprovalExecNone,
		WakePolicy:      in.WakePolicy,
	}

	switch kind {
	case store.ApprovalKindDecision:
		if err := e.populateDecisionApproval(ctx, &record, in.Options); err != nil {
			return store.Approval{}, err
		}
	case store.ApprovalKindAction:
		if err := e.populateActionApproval(ctx, tp, &record); err != nil {
			return store.Approval{}, err
		}
	default:
		return store.Approval{}, fmt.Errorf("不支持的审批类型 %q", kind)
	}
	return record, nil
}

func (e *Engine) unregisteredActionTypeError(actionType string) error {
	avail := e.RegisteredApprovalActionTypes()
	if len(avail) == 0 {
		return fmt.Errorf("未注册的 actionType %q（当前无可用的审批动作类型）", actionType)
	}
	return fmt.Errorf("未注册的 actionType %q（可用：%s）", actionType, strings.Join(avail, ", "))
}

func checkApprovalMetadataLimits(title, actionLabel, summary string) error {
	if err := store.CheckMaxRunes("title", title, store.MaxTitleRunes); err != nil {
		return err
	}
	if err := store.CheckMaxRunes("actionLabel", actionLabel, store.MaxTitleRunes); err != nil {
		return err
	}
	if err := store.CheckMaxRunes("summary", summary, store.MaxPromptRunes); err != nil {
		return err
	}
	return nil
}

func (e *Engine) populateDecisionApproval(ctx context.Context, record *store.Approval, inOptions []store.ApprovalOption) error {
	if record.ActionType == "" {
		record.ActionType = "decision.choice"
	} else if record.ActionType != "decision.choice" {
		return e.unregisteredActionTypeError(record.ActionType)
	}
	if err := checkApprovalMetadataLimits(record.Title, record.ActionLabel, record.Summary); err != nil {
		return err
	}
	for _, opt := range inOptions {
		if err := store.CheckMaxRunes("options.label", opt.Label, store.MaxTitleRunes); err != nil {
			return err
		}
		if err := store.CheckMaxRunes("options.description", opt.Description, store.MaxSummaryRunes); err != nil {
			return err
		}
	}
	risk := false
	for _, row := range record.Preview {
		if row.Tone != "" && row.Tone != "risk" {
			return errors.New("invalid preview tone")
		}
		risk = risk || row.Tone == "risk"
		if err := store.CheckMaxRunes("preview.label", row.Label, store.MaxTitleRunes); err != nil {
			return err
		}
		if err := store.CheckMaxRunes("preview.value", row.Value, store.MaxSummaryRunes); err != nil {
			return err
		}
	}
	if record.ActionLabel == "" {
		record.ActionLabel = "方案拍板"
	}
	if record.Title == "" {
		return errors.New("拍板问题标题不能为空")
	}

	options := make([]store.ApprovalOption, 0, len(inOptions))
	if len(inOptions) == 0 {
		options = []store.ApprovalOption{
			{ID: "opt-1", Label: "同意", Recommended: true},
			{ID: "opt-2", Label: "暂不推进"},
		}
	} else {
		for i, o := range inOptions {
			lbl := strings.TrimSpace(o.Label)
			if lbl == "" {
				continue
			}
			oid := strings.TrimSpace(o.ID)
			if oid == "" {
				oid = fmt.Sprintf("opt-%d", i+1)
			}
			options = append(options, store.ApprovalOption{
				ID:          oid,
				Label:       lbl,
				Description: strings.TrimSpace(o.Description),
				Recommended: o.Recommended,
			})
		}
		if len(options) == 0 {
			return errors.New("至少需要一个有效选项")
		}
	}
	if risk {
		for i := range options {
			options[i].Recommended = false
		}
	}
	record.Options = options
	if record.WakePolicy == "" {
		record.WakePolicy = store.ApprovalWakeAlways
	}
	normalized, err := e.normalizeDecisionPayload(ctx, record.PayloadJSON)
	if err != nil {
		return err
	}
	record.PayloadJSON = normalized
	return nil
}

func (e *Engine) populateActionApproval(ctx context.Context, tp store.Topic, record *store.Approval) error {
	if record.ActionType == "" {
		return errors.New("副作用提案必须指定 actionType")
	}
	handler, ok := e.lookupApprovalHandler(record.ActionType)
	if !ok {
		return e.unregisteredActionTypeError(record.ActionType)
	}
	val, vErr := handler.Validate(ctx, tp, json.RawMessage(record.PayloadJSON))
	if vErr != nil {
		return vErr
	}
	// Registered action handlers are the sole authority for Preview rows and never
	// carry decision-card Options, so discarded caller Preview/Options are ignored.
	record.Options = nil
	record.Preview = val.Preview
	if val.OverrideMetadata {
		// Discarded caller Title/Summary/ActionLabel/WakePolicy are unconditionally replaced by
		// backend-authored metadata.
		record.Title = strings.TrimSpace(val.Title)
		record.Summary = strings.TrimSpace(val.Summary)
		record.ActionLabel = strings.TrimSpace(handler.ActionLabel())
		record.WakePolicy = handler.DefaultWakePolicy()
	} else {
		if err := checkApprovalMetadataLimits(record.Title, record.ActionLabel, record.Summary); err != nil {
			return err
		}
		if record.Title == "" {
			record.Title = strings.TrimSpace(val.Title)
		}
		if record.Summary == "" {
			record.Summary = strings.TrimSpace(val.Summary)
		}
		if record.ActionLabel == "" {
			record.ActionLabel = strings.TrimSpace(handler.ActionLabel())
		}
	}
	if len(val.NormalizedPayload) > 0 {
		record.PayloadJSON = string(val.NormalizedPayload)
	}
	if record.WakePolicy == "" {
		record.WakePolicy = handler.DefaultWakePolicy()
	}
	if record.Title == "" {
		return errors.New("审批标题不能为空")
	}
	if record.ActionLabel == "" {
		record.ActionLabel = defaultActionLabel(record.ActionType)
	}
	if record.WakePolicy == "" {
		record.WakePolicy = store.ApprovalWakeOnReject
	}
	return nil
}

func (e *Engine) finalizeCreatedApproval(
	ctx context.Context,
	tp store.Topic,
	created store.Approval,
	sourceMsgID, fromID, fromName string,
) store.Approval {
	// Anchor an inline card message into the topic timeline so the human can act
	// directly in context and Inbox jumps land cleanly on the exact card.
	cardMsg, msgErr := e.store.CreateMessage(ctx, store.Message{
		TopicID:          tp.ID,
		Channel:          store.ChannelPublic,
		SenderType:       store.SenderSystem,
		SenderName:       fromName,
		AgentID:          fromID,
		ApprovalID:       created.ID,
		TriggerMessageID: sourceMsgID,
		Content:          "",
		Status:           store.StatusComplete,
	})
	if msgErr == nil {
		if linkErr := e.store.SetApprovalCardMessage(ctx, created.ID, cardMsg.ID); linkErr == nil {
			created.CardMessageID = cardMsg.ID
		}
		e.broker.Publish(tp.ID, SSEEvent{Type: "message_created", Data: cardMsg})
	}
	if fromID != "" {
		e.mu.Lock()
		if s := e.slots[slotKey{topicID: tp.ID, agentID: fromID}]; s != nil && s.busy {
			s.proposedApproval = true
		}
		e.mu.Unlock()
	}

	// Surface topic attention status (same lifecycle rule as PingHuman).
	notePrefix := "待审批"
	if created.Kind == store.ApprovalKindDecision {
		notePrefix = "待拍板"
	}
	note := fmt.Sprintf("%s：%s", notePrefix, truncateHeadTail(created.Title, 48))
	if fromName != "" {
		note = fmt.Sprintf("%s · %s：%s", fromName, notePrefix, truncateHeadTail(created.Title, 44))
	}
	if fresh, fErr := e.store.GetTopic(ctx, tp.ID); fErr == nil && !fresh.Archived {
		nextStatus, nextNote := fresh.Status, fresh.StatusNote
		if len(e.ActiveAgents(tp.ID)) == 0 {
			nextStatus, nextNote = store.TopicNeedsReply, note
		}
		if updatedTopic, uErr := e.store.UpdateTopicStatus(ctx, tp.ID, nextStatus, nextNote, note); uErr == nil {
			e.publishTopicUpdated(updatedTopic)
		}
	}

	e.publishApprovalUpdated(created)
	return created
}

// normalizeDecisionPayload validates the decision card payload, strips any
// client-supplied workRefs, resolves `works` references against the works
// library and pins each to its latest published version at card creation time.
func (e *Engine) normalizeDecisionPayload(ctx context.Context, payloadJSON string) (string, error) {
	raw := strings.TrimSpace(payloadJSON)
	if raw == "" {
		raw = "{}"
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal([]byte(raw), &obj); err != nil || obj == nil {
		return "", errors.New("拍板卡 payload 必须是 JSON 对象")
	}
	delete(obj, "workRefs")

	if rawWorks, hasWorks := obj["works"]; hasWorks {
		if trimmed := strings.TrimSpace(string(rawWorks)); trimmed == "null" {
			return "", errors.New("拍板卡 works 必须是作品标识字符串数组")
		}
		var works []string
		if err := json.Unmarshal(rawWorks, &works); err != nil {
			return "", errors.New("拍板卡 works 必须是作品标识字符串数组")
		}
		seen := make(map[string]bool, len(works))
		refs := make([]store.WorkCardRef, 0, len(works))
		for _, rawKey := range works {
			key := strings.TrimSpace(rawKey)
			if key == "" {
				return "", errors.New("挂载作品标识不能为空")
			}
			work, err := e.store.GetWork(ctx, key)
			if err != nil {
				if errors.Is(err, store.ErrNotFound) {
					return "", fmt.Errorf("挂载作品 %q 不存在", key)
				}
				return "", fmt.Errorf("查询挂载作品 %q: %w", key, err)
			}
			if work.Latest == nil || work.Latest.Version <= 0 {
				return "", fmt.Errorf("挂载作品 %q 尚无可用版本", key)
			}
			if seen[work.ID] {
				continue
			}
			seen[work.ID] = true
			refs = append(refs, store.NewWorkCardRef(work, *work.Latest))
		}
		delete(obj, "works")
		if len(refs) > 0 {
			refsJSON, err := json.Marshal(refs)
			if err != nil {
				return "", err
			}
			obj["workRefs"] = refsJSON
		}
	}
	encoded, err := json.Marshal(obj)
	if err != nil {
		return "", err
	}
	return string(encoded), nil
}
