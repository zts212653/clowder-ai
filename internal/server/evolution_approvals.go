package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

var evolutionProfileFields = map[string]string{"summary": "分工摘要", "strengths": "擅长", "cautions": "注意", "personality": "性格", "moments": "相处片段"}

type evolutionEvidence struct {
	TopicID   string `json:"topicId,omitempty"`
	MessageID string `json:"messageId,omitempty"`
}
type evolutionPayload struct {
	Fields      []string            `json:"fields,omitempty"`
	Changes     map[string]*string  `json:"changes,omitempty"`
	Bases       map[string]string   `json:"bases,omitempty"`
	TargetType  string              `json:"targetType"`
	TargetID    string              `json:"targetId"`
	Field       string              `json:"field,omitempty"`
	BaseVersion int64               `json:"baseVersion"`
	BaseText    string              `json:"baseText,omitempty"`
	AfterText   string              `json:"afterText"`
	Sources     []string            `json:"sources,omitempty"`
	Delete      bool                `json:"delete,omitempty"`
	Evidence    []evolutionEvidence `json:"evidence,omitempty"`
}
type evolutionExecResult struct {
	TargetType            string `json:"targetType"`
	TargetID              string `json:"targetId"`
	Field                 string `json:"field,omitempty"`
	BeforeSnapshotVersion int64  `json:"beforeSnapshotVersion"`
	AfterVersion          int64  `json:"afterVersion"`
	BeforeEmpty           bool   `json:"beforeEmpty,omitempty"`
	Deleted               bool   `json:"deleted,omitempty"`
	Undone                bool   `json:"undone,omitempty"`
	UndoVersion           int64  `json:"undoVersion,omitempty"`
}
type evolutionTargetState struct {
	Profile        store.AgentProfile
	Version        int64
	Text, Label    string
	Display        string
	Sources        []string
	MaxChars       int
	Locked, Pinned bool
}
type evolutionApplyHandler struct{ server *Server }

func (h *evolutionApplyHandler) ActionType() string  { return engine.ActionEvolutionApply }
func (h *evolutionApplyHandler) ActionLabel() string { return "进化建议" }
func (h *evolutionApplyHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeOnReject
}
func (h *evolutionApplyHandler) Validate(ctx context.Context, topic store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	_ = topic
	payload, state, err := h.server.normalizeEvolutionPayload(ctx, raw)
	if err != nil {
		return engine.ApprovalValidation{}, err
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return engine.ApprovalValidation{}, err
	}
	title, summary := "更新活记忆："+state.Display, fmt.Sprintf("起草基线 v%d，当前 %d 字 → 提案 %d 字", payload.BaseVersion, utf8.RuneCountInString(state.Text), utf8.RuneCountInString(payload.AfterText))
	if payload.TargetType == "profile" {
		title = "更新成员画像：" + state.Label
		if len(payload.Changes) > 0 {
			var labels []string
			for _, k := range payload.Fields {
				labels = append(labels, evolutionProfileFields[k])
			}
			summary = fmt.Sprintf("v%d · %d 项 · %s", payload.BaseVersion, len(labels), strings.Join(labels, "、"))
		}
	}
	if payload.Delete {
		title = "删除活记忆：" + state.Display
		summary = fmt.Sprintf("永久删除该活记忆（当前 %d 字）", utf8.RuneCountInString(state.Text))
	}
	title, _ = store.ClipRunes(title, store.MaxTitleRunes)
	if payload.Delete {
		return engine.ApprovalValidation{Title: title, Summary: summary, OverrideMetadata: true,
			Preview:           []store.ApprovalPreviewRow{{Label: "目标", Value: state.Label}, {Label: "变更", Value: "永久删除该活记忆", Tone: "risk"}},
			NormalizedPayload: encoded}, nil
	}
	preview := []store.ApprovalPreviewRow{
		{Label: "目标", Value: state.Label},
		{Label: "变更", Value: fmt.Sprintf("草案 v%d → 更新为 %d 字", payload.BaseVersion, utf8.RuneCountInString(payload.AfterText))},
	}
	if len(payload.Changes) > 0 {
		preview[1].Value = summary
	}
	if state.Locked {
		preview = append(preview, store.ApprovalPreviewRow{Label: "保护状态", Value: "目标已锁定，需本人授权修改"})
	} else if state.Pinned {
		preview = append(preview, store.ApprovalPreviewRow{Label: "保护状态", Value: "目标已固定（或已有分工），需本人授权修改"})
	}
	return engine.ApprovalValidation{Title: title, Summary: summary, Preview: preview, NormalizedPayload: encoded, OverrideMetadata: true}, nil
}
func (h *evolutionApplyHandler) Preflight(ctx context.Context, approval store.Approval, req engine.ApprovalPreflightRequest) error {
	payload, err := parseEvolutionPayload(approval.PayloadJSON)
	if err != nil {
		return err
	}
	expected := payload.BaseVersion
	if req.ExpectedVersion != nil {
		expected = *req.ExpectedVersion
	}
	state, err := h.server.readEvolutionTarget(ctx, payload.TargetType, payload.TargetID, payload.Field)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return evolutionPreflightError("evolution_target_missing", "提案目标已不存在", payload, expected, evolutionTargetState{})
		}
		return err
	}
	if payload.TargetType == "profile" {
		expected = payload.profileVersion(state, expected)
		if state.Version == expected && payload.matchesProfile(state.Profile) {
			return evolutionPreflightError("evolution_no_change", "当前内容已符合提案建议，无需重复应用", payload, expected, state)
		}
	}
	if state.Version != expected {
		return evolutionPreflightError(payload.TargetType+"_version_conflict",
			fmt.Sprintf("起草基线已过期（期望 v%d，当前 v%d），请基于最新正文重新确认", expected, state.Version), payload, expected, state)
	}
	if payload.TargetType == "memory" && !payload.Delete && state.Text == payload.AfterText {
		return evolutionPreflightError("evolution_no_change", "当前内容已符合提案建议，无需重复应用", payload, expected, state)
	}
	return nil
}

// ReopenBlockReason reports why an approved-but-failed evolution card cannot be re-confirmed:
// the target is gone, or the draft content is already in place regardless of version. Only a
// genuine version conflict (target moved on, draft not applied) is reopenable.
func (h *evolutionApplyHandler) ReopenBlockReason(ctx context.Context, approval store.Approval) (string, error) {
	payload, err := parseEvolutionPayload(approval.PayloadJSON)
	if err != nil {
		return "", err
	}
	state, err := h.server.readEvolutionTarget(ctx, payload.TargetType, payload.TargetID, payload.Field)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return "提案目标已不存在，无需重新确认", nil
		}
		return "", err
	}
	if payload.Delete {
		return "", nil
	}
	alreadyApplied := payload.TargetType == "memory" && state.Text == payload.AfterText
	if payload.TargetType == "profile" {
		alreadyApplied = payload.matchesProfile(state.Profile)
	}
	if alreadyApplied {
		return "当前内容已符合提案建议，无需重新确认", nil
	}
	return "", nil
}
func (h *evolutionApplyHandler) Execute(ctx context.Context, approval store.Approval) (any, string, error) {
	payload, err := parseEvolutionPayload(approval.PayloadJSON)
	if err != nil {
		return nil, "", err
	}
	opts := engine.ResolveOptionsFromContext(ctx)
	expected := payload.BaseVersion
	if opts.ExpectedVersion != nil {
		expected = *opts.ExpectedVersion
	}
	state, err := h.server.readEvolutionTarget(ctx, payload.TargetType, payload.TargetID, payload.Field)
	if err != nil {
		return nil, "", err
	}

	if payload.Delete {
		mgr, err := h.server.companionMgr()
		if err != nil {
			return nil, "", err
		}
		if err := mgr.DeleteMemoryChecked(ctx, payload.TargetID, &expected, false); err != nil {
			// A version conflict here (memory edited between preflight and delete) must take the
			// same structured 409 path as updates, never an opaque failure or a success receipt.
			if errors.Is(err, companion.ErrMemoryVersionConflict) {
				return nil, "", h.executionConflict(ctx, payload, expected)
			}
			return nil, "", err
		}
		return &evolutionExecResult{TargetType: "memory", TargetID: payload.TargetID, Deleted: true}, "已永久删除活记忆 " + payload.TargetID, nil
	}
	result := &evolutionExecResult{TargetType: payload.TargetType, TargetID: payload.TargetID, Field: payload.Field, BeforeSnapshotVersion: state.Version, BeforeEmpty: state.Text == ""}
	kind := "成员画像"
	if payload.TargetType == "memory" {
		kind = "活记忆"
	}
	if payload.TargetType == "profile" {
		auto := approval.DecidedBy == engine.EvolutionAutoDecider
		if !auto {
			expected = payload.profileVersion(state, expected)
		}
		result.BeforeEmpty = !state.Profile.HasContent() && len(state.Sources) == 0
		patch := store.AgentProfilePatch{ExpectedVersion: &expected, ByAgent: auto}
		if len(payload.Sources) > 0 {
			sources := normalizeStringList(append(state.Sources, payload.Sources...))
			patch.Sources = &sources
		}
		for k, v := range payload.profileChanges() {
			if !setProfilePatchField(&patch, k, v) {
				return nil, "", fmt.Errorf("不支持的画像字段 %q", k)
			}
		}
		updated, uErr := h.server.store.UpdateAgentProfile(ctx, payload.TargetID, patch)
		result.AfterVersion, err = updated.Profile.Version, uErr
		if err == nil && approval.DecidedBy == engine.EvolutionAutoDecider {
			if mgr := h.server.loadedCompanionMgr(); mgr != nil {
				mgr.RecordAgentProfileUpdated(payload.TargetID)
			}
		}
	} else {
		exp, val := expected, payload.AfterText
		in := companion.UpdateMemoryInput{Content: &val, ExpectedVersion: &exp, ByAgent: approval.DecidedBy == engine.EvolutionAutoDecider}
		if len(payload.Sources) > 0 {
			in.Sources = &payload.Sources
		}
		if mgr, mErr := h.server.companionMgr(); mErr != nil {
			err = mErr
		} else if updated, uErr := mgr.UpdateMemory(ctx, payload.TargetID, in); uErr != nil {
			err = uErr
		} else {
			result.AfterVersion = updated.Version
		}
	}
	if err != nil {
		// A version conflict here means the target changed between preflight and write. Report
		// it as a structured preflight error: ResolveApproval records the card as approved+failed
		// (reopenable) but answers 409 and skips the receipt/wake, so the UI can offer
		// re-confirmation. When the latest state cannot be read back, do not present the stale
		// preflight state as "latest" — flag the conflict as refresh-required instead.
		if errors.Is(err, store.ErrAgentProfileConflict) || errors.Is(err, companion.ErrMemoryVersionConflict) {
			return nil, "", h.executionConflict(ctx, payload, expected)
		}
		return nil, "", err
	}
	return result, fmt.Sprintf("已更新%s（%s）至 v%d", kind, payload.TargetID, result.AfterVersion), nil
}

// executionConflict builds the structured conflict for a write that raced a newer target
// version. It never reuses the preflight-time state: if the current target cannot be read, the
// conflict carries no version/content and asks the client to refresh.
func (h *evolutionApplyHandler) executionConflict(ctx context.Context, payload evolutionPayload, expected int64) *engine.ApprovalPreflightError {
	code := payload.TargetType + "_version_conflict"
	fresh, err := h.server.readEvolutionTarget(context.WithoutCancel(ctx), payload.TargetType, payload.TargetID, payload.Field)
	if err != nil {
		return &engine.ApprovalPreflightError{Code: code, TargetType: payload.TargetType, TargetID: payload.TargetID, Field: payload.Field,
			ExpectedVersion: expected, RefreshRequired: true,
			Message: "起草基线已过期，且暂时读不到最新内容，请刷新后重新确认"}
	}
	return evolutionPreflightError(code,
		fmt.Sprintf("起草基线已过期（期望 v%d，当前 v%d），请基于最新正文重新确认", expected, fresh.Version), payload, expected, fresh)
}
func parseEvolutionPayload(raw string) (evolutionPayload, error) {
	var p evolutionPayload
	if err := json.Unmarshal([]byte(strings.TrimSpace(raw)), &p); err != nil {
		return evolutionPayload{}, errors.New("进化提案载荷格式无效")
	}
	return p, nil
}
func (s *Server) normalizeEvolutionPayload(ctx context.Context, raw json.RawMessage) (evolutionPayload, evolutionTargetState, error) {
	var probe map[string]json.RawMessage
	if err := json.Unmarshal(raw, &probe); err != nil || probe == nil {
		return evolutionPayload{}, evolutionTargetState{}, errors.New("进化提案载荷格式无效")
	}

	var in evolutionPayload
	if err := json.Unmarshal(raw, &in); err != nil {
		return evolutionPayload{}, evolutionTargetState{}, errors.New("进化提案载荷格式无效")
	}
	in.TargetType, in.TargetID, in.Field = strings.ToLower(strings.TrimSpace(in.TargetType)), strings.TrimSpace(in.TargetID), strings.ToLower(strings.TrimSpace(in.Field))
	if in.TargetType != "profile" && in.TargetType != "memory" {
		return evolutionPayload{}, evolutionTargetState{}, fmt.Errorf("不支持的 targetType %q（仅支持 profile / memory）", in.TargetType)
	}
	if in.TargetID == "" {
		return evolutionPayload{}, evolutionTargetState{}, errors.New("targetId 不能为空")
	}
	if in.Changes != nil {
		if in.TargetType != "profile" || len(in.Changes) == 0 || in.Field != "" || in.Delete || probe["afterText"] != nil {
			return evolutionPayload{}, evolutionTargetState{}, errors.New("画像 changes 与单字段或删除操作不可混用")
		}
	} else if in.TargetType == "profile" && in.Field == "" {
		return evolutionPayload{}, evolutionTargetState{}, errors.New("缺少画像字段")
	}
	state, err := s.readEvolutionTarget(ctx, in.TargetType, in.TargetID, in.Field)
	if err != nil {
		if errors.Is(err, errCompanionNotConfigured) {
			return evolutionPayload{}, evolutionTargetState{}, evolutionReject(http.StatusInternalServerError, "companion_unconfigured", err.Error())
		}
		return evolutionPayload{}, evolutionTargetState{}, err
	}
	if _, ok := probe["baseVersion"]; !ok {
		return evolutionPayload{}, evolutionTargetState{}, errors.New("baseVersion 不能为空")
	}
	if in.BaseVersion != state.Version {
		return evolutionPayload{}, evolutionTargetState{}, evolutionPreflightError(in.TargetType+"_version_conflict",
			fmt.Sprintf("起草基线已过期（期望 v%d，当前 v%d），请基于最新正文重新确认", in.BaseVersion, state.Version), in, in.BaseVersion, state)
	}
	evidence, evErr := normalizeEvolutionEvidence(in.Evidence)
	if evErr != nil {
		return evolutionPayload{}, evolutionTargetState{}, evErr
	}

	if in.Delete {
		if in.TargetType != "memory" || in.Field != "" {
			return evolutionPayload{}, evolutionTargetState{}, errors.New("仅支持删除活记忆（targetType=memory）")
		}
		return evolutionPayload{TargetType: "memory", TargetID: in.TargetID, BaseVersion: state.Version, BaseText: state.Text,
			Delete: true, Evidence: evidence}, state, nil
	}
	if in.Changes != nil {
		p := evolutionPayload{
			TargetType: in.TargetType, TargetID: in.TargetID, BaseVersion: state.Version,
			Evidence: evidence, Sources: normalizeStringList(in.Sources), Changes: in.Changes, Bases: map[string]string{},
		}
		for k, v := range p.Changes {
			if v == nil {
				return evolutionPayload{}, state, errors.New("画像内容必须是字符串")
			}
			val, err := store.ValidateProfileFieldValue(k, *v)
			if err != nil {
				return evolutionPayload{}, state, err
			}
			if strings.Contains(val, "<!-- clowder:") {
				return evolutionPayload{}, state, evolutionReject(http.StatusBadRequest, "evolution_marker_escape", "内容包含保留标记，已拒绝")
			}
			old := store.ProfileFieldValue(state.Profile, k)
			if val == old {
				return evolutionPayload{}, state, errors.New("提案内容与当前正文一致，无需修改")
			}
			p.Changes[k], p.Bases[k] = &val, old
			state.Pinned = state.Pinned || state.Profile.ProtectedField(k)
		}
		for _, k := range store.ProfileFieldKeys {
			if p.Changes[k] != nil {
				p.Fields = append(p.Fields, k)
			}
		}
		return p, state, nil
	}
	var afterText string
	rawAfter, hasAfter := probe["afterText"]
	if !hasAfter || strings.TrimSpace(string(rawAfter)) == "null" || json.Unmarshal(rawAfter, &afterText) != nil {
		return evolutionPayload{}, evolutionTargetState{}, errors.New("afterText 必须提供字符串")
	}
	if in.TargetType == "profile" {
		if afterText, err = store.ValidateProfileFieldValue(in.Field, afterText); err != nil {
			return evolutionPayload{}, evolutionTargetState{}, err
		}
	} else {
		if in.Field != "" {
			return evolutionPayload{}, evolutionTargetState{}, errors.New("memory 提案不接受 field")
		}
		afterText = strings.TrimSpace(afterText)
		if limit := max(state.MaxChars, 60); utf8.RuneCountInString(afterText) > limit {
			return evolutionPayload{}, evolutionTargetState{}, fmt.Errorf("活记忆内容超出字数上限（当前 %d 字，上限 %d 字）", utf8.RuneCountInString(afterText), limit)
		}
	}
	if strings.Contains(afterText, "<!-- clowder:") {
		return evolutionPayload{}, evolutionTargetState{}, evolutionReject(http.StatusBadRequest, "evolution_marker_escape", "内容包含保留标记，已拒绝")
	}
	if afterText == state.Text {
		return evolutionPayload{}, evolutionTargetState{}, errors.New("提案内容与当前正文一致，无需修改")
	}
	payload := evolutionPayload{TargetType: in.TargetType, TargetID: in.TargetID, Field: in.Field,
		BaseVersion: state.Version, BaseText: state.Text, AfterText: afterText, Evidence: evidence}
	if len(in.Sources) > 0 {
		payload.Sources = normalizeStringList(append(append([]string{}, state.Sources...), in.Sources...))
	}
	return payload, state, nil
}
func normalizeEvolutionEvidence(in []evolutionEvidence) ([]evolutionEvidence, error) {
	out := make([]evolutionEvidence, 0, len(in))
	for _, ev := range in {
		ev.TopicID, ev.MessageID = strings.TrimSpace(ev.TopicID), strings.TrimSpace(ev.MessageID)
		if ev.TopicID == "" && ev.MessageID == "" {
			return nil, errors.New("evidence 条目需包含 topicId 或 messageId")
		}
		out = append(out, ev)
	}
	return out, nil
}
func normalizeStringList(in []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(in))
	for _, raw := range in {
		id := strings.TrimSpace(raw)
		if id != "" && !seen[id] && len(out) < 20 {
			seen[id] = true
			out = append(out, id)
		}
	}
	return out
}
func evolutionPreflightError(code, msg string, p evolutionPayload, expected int64, state evolutionTargetState) *engine.ApprovalPreflightError {
	return &engine.ApprovalPreflightError{Code: code, Message: msg, TargetType: p.TargetType, TargetID: p.TargetID, Field: p.Field,
		ExpectedVersion: expected, CurrentVersion: state.Version, CurrentContent: state.Text}
}
func (p evolutionPayload) profileChanges() map[string]*string {
	if len(p.Changes) > 0 {
		return p.Changes
	}
	return map[string]*string{p.Field: &p.AfterText}
}
func (p evolutionPayload) matchesProfile(profile store.AgentProfile) bool {
	for k, v := range p.profileChanges() {
		if store.ProfileFieldValue(profile, k) != *v {
			return false
		}
	}
	return true
}
func (p evolutionPayload) profileVersion(state evolutionTargetState, expected int64) int64 {
	if expected != p.BaseVersion || expected == state.Version {
		return expected
	}
	if p.Field != "" {
		if state.Text == p.BaseText {
			return state.Version
		}
		return expected
	}
	if maps.Equal(p.Bases, p.currentFields(state.Profile)) {
		return state.Version
	}
	return expected
}
func (p evolutionPayload) currentFields(profile store.AgentProfile) map[string]string {
	current := map[string]string{}
	for k := range p.Changes {
		current[k] = store.ProfileFieldValue(profile, k)
	}
	return current
}
func setProfilePatchField(patch *store.AgentProfilePatch, field string, val *string) bool {
	switch field {
	case "summary":
		patch.Summary = val
	case "strengths":
		patch.Strengths = val
	case "cautions":
		patch.Cautions = val
	case "personality":
		patch.Personality = val
	case "moments":
		patch.Moments = val
	default:
		return false
	}
	return true
}
func (s *Server) readEvolutionTarget(ctx context.Context, targetType, targetID, field string) (evolutionTargetState, error) {
	if targetType == "profile" {
		if _, ok := evolutionProfileFields[field]; field != "" && !ok {
			return evolutionTargetState{}, fmt.Errorf("%w: 不支持的画像字段 %q", store.ErrAgentProfileBadRequest, field)
		}
		agent, err := s.store.GetAgent(ctx, targetID)
		if err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return evolutionTargetState{}, fmt.Errorf("%w: 成员 %q", store.ErrNotFound, targetID)
			}
			return evolutionTargetState{}, err
		}
		name := strings.TrimSpace(agent.DisplayName)
		if name == "" {
			name = strings.TrimSpace(agent.Name)
		}
		if name == "" {
			name = agent.ID
		}
		text := store.ProfileFieldValue(agent.Profile, field)
		display := name
		if field != "" {
			display += " · " + evolutionProfileFields[field]
		}
		return evolutionTargetState{Profile: agent.Profile, Version: agent.Profile.Version, Text: text, Sources: append([]string{}, agent.Profile.Sources...),
			Label: display, Display: display,
			Locked: !agent.Profile.AutoUpdate,
			Pinned: agent.Profile.ProtectedField(field)}, nil
	}
	if targetType != "memory" {
		return evolutionTargetState{}, fmt.Errorf("不支持的 targetType %q", targetType)
	}
	if field != "" {
		return evolutionTargetState{}, errors.New("memory 提案不接受 field")
	}
	mgr, err := s.companionMgr()
	if err != nil {
		return evolutionTargetState{}, err
	}
	snap, err := mgr.Snapshot(ctx)
	if err != nil {
		return evolutionTargetState{}, err
	}
	for _, mem := range snap.Memories {
		if mem.ID == targetID {
			title, _ := companion.LocalizedMemoryDisplay(mem, s.store.GetResolvedLocale(ctx))
			return evolutionTargetState{Version: mem.Version, Text: mem.Content, Label: "活记忆 · " + title, Display: title,
				Sources:  append([]string{}, mem.Sources...),
				MaxChars: mem.MaxChars, Locked: !mem.AutoUpdate, Pinned: mem.Pinned}, nil
		}
	}
	return evolutionTargetState{}, fmt.Errorf("%w: 活记忆 %q", store.ErrNotFound, targetID)
}
func isAgentOrCLIRequest(r *http.Request) bool {
	return strings.TrimSpace(r.Header.Get("X-Clowder-CLI")) == "1" ||
		strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Clowder-Actor")), "agent") ||
		strings.TrimSpace(r.Header.Get("X-Clowder-Agent-Id")) != "" ||
		strings.TrimSpace(r.Header.Get("X-Clowder-Topic-Id")) != ""
}
func (s *Server) rejectAgentOrCLIRequest(w http.ResponseWriter, r *http.Request, msg string) bool {
	if isAgentOrCLIRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New(msg))
		return true
	}
	return false
}
func (s *Server) rejectNonHumanRequest(w http.ResponseWriter, r *http.Request, msg string) bool {
	if !isOwnerControlRequest(r) || isAgentOrCLIRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New(msg))
		return true
	}
	return false
}
func writeApprovalPreflightError(w http.ResponseWriter, pre *engine.ApprovalPreflightError, includeContent bool) {
	writeApprovalPreflightErrorWithReopenable(w, pre, includeContent, false)
}

func writeApprovalPreflightErrorWithReopenable(w http.ResponseWriter, pre *engine.ApprovalPreflightError, includeContent, reopenable bool) {
	fields := map[string]any{
		"code": pre.Code, "targetType": pre.TargetType, "targetId": pre.TargetID, "field": pre.Field,
		"expectedVersion": pre.ExpectedVersion,
	}
	if pre.RefreshRequired {
		// Latest state unknown: do not ship a stale version/content as "current".
		fields["refreshRequired"] = true
	} else {
		fields["currentVersion"] = pre.CurrentVersion
		if includeContent {
			fields["currentContent"] = pre.CurrentContent
		}
	}
	if reopenable {
		// The card is approved+failed; the UI must offer an explicit "review latest & re-confirm"
		// (reopen) entry instead of treating the card as a terminal state.
		fields["reopenable"] = true
	}
	writeErrWithFields(w, http.StatusConflict, pre, fields)
}
func (s *Server) handleGetApprovalEvolution(w http.ResponseWriter, r *http.Request) {
	if s.rejectAgentOrCLIRequest(w, r, "进化提案详情仅限人类界面查看，Agent/CLI 不能自行操作") {
		return
	}
	approval, err := s.store.GetApproval(r.Context(), strings.TrimSpace(r.PathValue("id")))
	if err != nil {
		writeErrOrNotFoundMsg(w, http.StatusNotFound, err, "审批单不存在")
		return
	}
	if approval.ActionType != engine.ActionEvolutionApply {
		writeErr(w, http.StatusBadRequest, errors.New("该审批不是进化提案"))
		return
	}
	payload, err := parseEvolutionPayload(approval.PayloadJSON)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	approval.Reopenable = s.canReviewEvolution(r.Context(), approval)
	resp := map[string]any{"approval": approval, "payload": payload, "undoable": false}
	if state, stateErr := s.readEvolutionTarget(r.Context(), payload.TargetType, payload.TargetID, payload.Field); stateErr == nil {
		resp["currentVersion"], resp["targetLabel"] = state.Version, state.Label
		if len(payload.Changes) > 0 {
			resp["currentFields"] = payload.currentFields(state.Profile)
		} else {
			resp["currentText"] = state.Text
		}
		if payload.TargetType == "profile" && payload.profileVersion(state, payload.BaseVersion) != state.Version {
			resp["profileConflict"] = true
		}
	} else if !errors.Is(stateErr, store.ErrNotFound) {
		writeErr(w, http.StatusInternalServerError, stateErr)
		return
	} else {
		resp["targetMissing"] = true
	}
	if strings.TrimSpace(approval.ExecResultJSON) != "" {
		resp["execResult"] = json.RawMessage(approval.ExecResultJSON)
	}
	check, checkErr := s.checkEvolutionUndo(r.Context(), approval)
	if checkErr != nil {
		writeErr(w, http.StatusInternalServerError, checkErr)
		return
	}
	resp["undoable"] = check.Undoable
	if check.Reason != "" {
		resp["undoBlockedReason"] = check.Reason
	}
	resp["evidenceDetails"] = s.evolutionEvidenceDetails(r.Context(), payload)
	writeJSON(w, http.StatusOK, resp)
}
func (s *Server) handleUndoApproval(w http.ResponseWriter, r *http.Request) {
	if s.rejectAgentOrCLIRequest(w, r, "撤回进化提案仅限人类界面操作，Agent/CLI 不能自行操作") {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	approval, err := s.store.GetApproval(r.Context(), id)
	if err != nil {
		writeErrOrNotFoundMsg(w, http.StatusNotFound, err, "审批单不存在")
		return
	}
	check, err := s.checkEvolutionUndo(r.Context(), approval)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	switch check.Reason {
	case "":
	case "approval_not_undoable":
		writeErrWithFields(w, http.StatusConflict, errors.New("仅已批准并成功执行的进化提案可撤回"), map[string]any{"code": "approval_not_undoable"})
		return
	case "delete_not_undoable":
		writeErrWithFields(w, http.StatusConflict, errors.New("永久删除活记忆无法撤回"), map[string]any{"code": "delete_not_undoable"})
		return
	case "already_undone":
		writeErrWithFields(w, http.StatusConflict, errors.New("该进化提案已撤回"), map[string]any{"code": "already_undone"})
		return
	case "auto_rollback_not_latest":
		writeErrWithFields(w, http.StatusConflict, errors.New("仅允许撤回最近一次自动写入"), map[string]any{"code": "auto_rollback_not_latest"})
		return
	case "evolution_target_missing":
		writeErrWithFields(w, http.StatusNotFound, errors.New("提案目标已不存在，无法撤回"), map[string]any{"code": "evolution_target_missing"})
		return
	case "auto_rollback_manual_override", "undo_version_conflict":
		writeErrWithFields(w, http.StatusConflict, errors.New("目标内容已变化，无法撤回"), map[string]any{
			"code": check.Reason, "currentVersion": check.State.Version, "currentContent": check.State.Text,
		})
		return
	case "snapshot_missing":
		writeErrWithFields(w, http.StatusConflict, errors.New("改前快照不存在，无法安全撤回"), map[string]any{"code": "snapshot_missing"})
		return
	}
	if !check.Undoable {
		writeErrWithFields(w, http.StatusConflict, errors.New("仅已批准并成功执行的进化提案可撤回"), map[string]any{"code": "approval_not_undoable"})
		return
	}
	result := check.Result
	exp := result.AfterVersion
	var newVersion int64
	if result.TargetType == "profile" {
		snap := result.BeforeSnapshotVersion
		updated, uErr := s.store.RestoreAgentProfile(r.Context(), result.TargetID, store.ProfileRestoreRequest{SnapshotVersion: &snap, ExpectedVersion: exp, Field: result.Field})
		if errors.Is(uErr, store.ErrNotFound) && result.BeforeEmpty {
			patch := store.AgentProfilePatch{ExpectedVersion: &exp, Clear: result.Field == ""}
			if result.Field != "" {
				setProfilePatchField(&patch, result.Field, new(string))
			}
			updated, uErr = s.store.UpdateAgentProfile(r.Context(), result.TargetID, patch)
			newVersion = updated.Profile.Version
		} else if uErr == nil {
			newVersion = updated.Profile.Version
		}
		err = uErr
	} else {
		if mgr, mErr := s.companionMgr(); mErr != nil {
			err = mErr
		} else {
			snap := result.BeforeSnapshotVersion
			updated, uErr := mgr.RestoreMemory(r.Context(), result.TargetID, companion.RestoreMemoryInput{SnapshotVersion: &snap, ExpectedVersion: &exp})
			if errors.Is(uErr, companion.ErrMemorySnapshotNotFound) && result.BeforeEmpty {
				empty := ""
				updated, uErr = mgr.UpdateMemory(r.Context(), result.TargetID, companion.UpdateMemoryInput{Content: &empty, ExpectedVersion: &exp})
			}
			if uErr == nil {
				newVersion = updated.Version
			}
			err = uErr
		}
	}
	if err != nil {
		if errors.Is(err, store.ErrAgentProfileConflict) || errors.Is(err, companion.ErrMemoryVersionConflict) {
			fields := map[string]any{"code": "undo_version_conflict"}
			if st, sErr := s.readEvolutionTarget(r.Context(), result.TargetType, result.TargetID, result.Field); sErr == nil {
				fields["currentVersion"], fields["currentContent"] = st.Version, st.Text
			}
			writeErrWithFields(w, http.StatusConflict, errors.New("目标内容已变化，无法撤回"), fields)
		} else if errors.Is(err, store.ErrNotFound) || errors.Is(err, companion.ErrMemorySnapshotNotFound) {
			writeErrWithFields(w, http.StatusConflict, errors.New("改前快照不存在，无法安全撤回"), map[string]any{"code": "snapshot_missing"})
		} else {
			writeErr(w, http.StatusInternalServerError, err)
		}
		return
	}
	result.Undone, result.UndoVersion = true, newVersion
	nextResult, err := json.Marshal(result)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	updatedApproval, changed, err := s.store.UpdateApprovalResultCAS(r.Context(), id, approval.ExecResultJSON, string(nextResult))
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if !changed {
		writeErrWithFields(w, http.StatusConflict, errors.New("审批状态已变化，撤回未记录"), map[string]any{"code": "approval_changed"})
		return
	}
	if s.engine != nil {
		s.engine.PublishApprovalUpdated(updatedApproval)
	}
	writeJSON(w, http.StatusOK, map[string]any{"approval": engine.SanitizeApprovalForPublic(updatedApproval), "undoVersion": newVersion})
}
