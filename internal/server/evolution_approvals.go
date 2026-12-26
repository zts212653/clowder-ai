package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/memory"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

var (
	errEvolutionMemoryDisabled = errors.New("长期记忆未开启或不可用，无法转存")
	errEvolutionMoveScope      = errors.New("活记忆可见范围无法映射为等价的长期记忆范围")
	evolutionProfileFields     = map[string]string{"summary": "分工摘要", "strengths": "擅长", "cautions": "注意", "personality": "性格", "moments": "相处片段"}
)

type evolutionEvidence struct {
	TopicID   string `json:"topicId,omitempty"`
	MessageID string `json:"messageId,omitempty"`
}
type evolutionMove struct {
	Scope string `json:"scope,omitempty"`
	Kind  string `json:"kind,omitempty"`
	Text  string `json:"text"`
	Owner string `json:"owner,omitempty"`
}
type evolutionPayload struct {
	TargetType  string              `json:"targetType"`
	TargetID    string              `json:"targetId"`
	Field       string              `json:"field,omitempty"`
	BaseVersion int64               `json:"baseVersion"`
	BaseText    string              `json:"baseText,omitempty"`
	AfterText   string              `json:"afterText"`
	Sources     []string            `json:"sources,omitempty"`
	Delete      bool                `json:"delete,omitempty"`
	Evidence    []evolutionEvidence `json:"evidence,omitempty"`
	Move        *evolutionMove      `json:"move,omitempty"`
}
type evolutionExecResult struct {
	TargetType            string `json:"targetType"`
	TargetID              string `json:"targetId"`
	Field                 string `json:"field,omitempty"`
	BeforeSnapshotVersion int64  `json:"beforeSnapshotVersion"`
	AfterVersion          int64  `json:"afterVersion"`
	BeforeEmpty           bool   `json:"beforeEmpty,omitempty"`
	Deleted               bool   `json:"deleted,omitempty"`
	MoveID                string `json:"moveId,omitempty"`
	MoveRetained          bool   `json:"moveRetained,omitempty"`
	Undone                bool   `json:"undone,omitempty"`
	UndoVersion           int64  `json:"undoVersion,omitempty"`
}
type evolutionTargetState struct {
	Version        int64
	Text, Label    string
	Display        string
	VisibleAgents  []string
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
	}
	if payload.Delete {
		title = "删除活记忆：" + state.Display
		summary = fmt.Sprintf("永久删除该活记忆（当前 %d 字）", utf8.RuneCountInString(state.Text))
	}
	title, _ = store.ClipRunes(title, store.MaxTitleRunes)
	if payload.Delete {
		return engine.ApprovalValidation{Title: title, Summary: summary, OverrideMetadata: true,
			Preview:           []store.ApprovalPreviewRow{{Label: "目标", Value: state.Label}, {Label: "变更", Value: "永久删除该活记忆"}},
			NormalizedPayload: encoded}, nil
	}
	preview := []store.ApprovalPreviewRow{
		{Label: "目标", Value: state.Label},
		{Label: "变更", Value: fmt.Sprintf("草案 v%d → 更新为 %d 字", payload.BaseVersion, utf8.RuneCountInString(payload.AfterText))},
	}
	if state.Locked {
		preview = append(preview, store.ApprovalPreviewRow{Label: "保护状态", Value: "目标已锁定，需本人授权修改"})
	} else if state.Pinned {
		preview = append(preview, store.ApprovalPreviewRow{Label: "保护状态", Value: "目标已固定（或已有分工），需本人授权修改"})
	}
	if payload.Move != nil {
		summary += fmt.Sprintf("；含转存长期记忆（%s · %s，%d 字）", payload.Move.Scope, payload.Move.Kind, utf8.RuneCountInString(payload.Move.Text))
		preview = append(preview, store.ApprovalPreviewRow{Label: "转存去向", Value: fmt.Sprintf("长期记忆 · %s · %s（%d 字）", payload.Move.Scope, payload.Move.Kind, utf8.RuneCountInString(payload.Move.Text))})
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
	drift := state.Version != payload.BaseVersion
	if state.Version != expected || (drift && !req.BackupCurrent) {
		return evolutionPreflightError(payload.TargetType+"_version_conflict",
			fmt.Sprintf("起草基线已过期（期望 v%d，当前 v%d），请基于最新正文重新确认", expected, state.Version), payload, expected, state)
	}
	if !payload.Delete && state.Text == payload.AfterText {
		return evolutionPreflightError("evolution_no_change", "当前内容已符合提案建议，无需重复应用", payload, expected, state)
	}
	if payload.Move != nil {
		if _, _, _, err := h.server.evolutionMoveDestination(ctx, payload, state.VisibleAgents); err != nil {
			code := "move_scope_invalid"
			if errors.Is(err, errEvolutionMemoryDisabled) {
				code = "memory_disabled"
			}
			return evolutionPreflightError(code, err.Error(), payload, expected, state)
		}
	}
	return nil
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
	drift := state.Version != payload.BaseVersion
	if state.Version != expected || (drift && !opts.BackupCurrent) {
		return nil, "", fmt.Errorf("目标版本已变化（期望 v%d，当前 v%d）", expected, state.Version)
	}
	if !payload.Delete && state.Text == payload.AfterText {
		return nil, "", errors.New("当前内容已符合提案建议，无需重复应用")
	}
	if payload.Delete {
		if err := h.server.companionMgr().DeleteMemoryChecked(ctx, payload.TargetID, &expected, false); err != nil {
			return nil, "", err
		}
		return &evolutionExecResult{TargetType: "memory", TargetID: payload.TargetID, Deleted: true}, "已永久删除活记忆 " + payload.TargetID, nil
	}
	result := &evolutionExecResult{TargetType: payload.TargetType, TargetID: payload.TargetID, Field: payload.Field, BeforeSnapshotVersion: state.Version, BeforeEmpty: state.Text == ""}
	if payload.Move != nil {
		scope, owner, svc, err := h.server.evolutionMoveDestination(ctx, payload, state.VisibleAgents)
		if err != nil {
			return nil, "", err
		}
		actor := memory.Actor{}
		if scope == memory.ScopeAgent {
			actor.Agent = owner
		}
		saved, err := svc.Save(ctx, actor, memory.Input{Scope: scope, Kind: payload.Move.Kind, Text: payload.Move.Text})
		if err != nil {
			return nil, "", fmt.Errorf("长期记忆转存失败: %w", err)
		}
		result.MoveID = saved.ID
		back, err := svc.GetVisible(ctx, actor, saved.ID)
		if err != nil {
			return result, fmt.Sprintf("已写入长期记忆 %s，但读回校验未通过，原正文未改", saved.ID), fmt.Errorf("长期记忆转存读回失败: %w", err)
		}
		if back.ID != saved.ID || back.Text != payload.Move.Text || back.Scope != scope || back.Owner != owner || back.Kind != payload.Move.Kind {
			return result, fmt.Sprintf("已写入长期记忆 %s，但读回校验未通过，原正文未改", saved.ID), errors.New("长期记忆转存读回校验不一致")
		}
	}
	kind := "成员画像"
	if payload.TargetType == "memory" {
		kind = "活记忆"
	}
	if payload.TargetType == "profile" {
		result.AfterVersion, err = h.server.updateEvolutionProfileField(ctx, payload.TargetID, payload.Field, payload.AfterText, expected, approval.DecidedBy == engine.EvolutionAutoDecider, payload.Sources)
		if err == nil && approval.DecidedBy == engine.EvolutionAutoDecider && h.server.companionMgr() != nil {
			h.server.companionMgr().RecordAgentProfileUpdated(payload.TargetID)
		}
	} else {
		exp, val := expected, payload.AfterText
		in := companion.UpdateMemoryInput{Content: &val, ExpectedVersion: &exp, ByAgent: approval.DecidedBy == engine.EvolutionAutoDecider}
		if len(payload.Sources) > 0 {
			in.Sources = &payload.Sources
		}
		updated, uErr := h.server.companionMgr().UpdateMemory(ctx, payload.TargetID, in)
		if uErr == nil {
			result.AfterVersion = updated.Version
		}
		err = uErr
	}
	if err != nil {
		if result.MoveID != "" {
			return result, fmt.Sprintf("长期记忆已转存（%s），但更新%s正文失败", result.MoveID, kind), err
		}
		return nil, "", err
	}
	summary := fmt.Sprintf("已更新%s（%s）至 v%d", kind, payload.TargetID, result.AfterVersion)
	if result.MoveID != "" {
		summary += "，并转存长期记忆 " + result.MoveID
	}
	return result, summary, nil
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
	if rawSamples, ok := probe["samples"]; ok {
		var samples []json.RawMessage
		if json.Unmarshal(rawSamples, &samples) != nil || len(samples) > 0 {
			return evolutionPayload{}, evolutionTargetState{}, errors.New("固定样张校验暂未启用，请先不要传入 samples")
		}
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
	state, err := s.readEvolutionTarget(ctx, in.TargetType, in.TargetID, in.Field)
	if err != nil {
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
	if in.Move != nil {
		text := strings.TrimSpace(in.Move.Text)
		if text == "" || len(text) > 4096 {
			return evolutionPayload{}, evolutionTargetState{}, errors.New("move.text 需为 1–4096 字节")
		}
		if strings.Contains(text, "<!-- clowder:") {
			return evolutionPayload{}, evolutionTargetState{}, evolutionReject(http.StatusBadRequest, "evolution_marker_escape", "内容包含保留标记，已拒绝")
		}
		kind := strings.ToLower(strings.TrimSpace(in.Move.Kind))
		if kind == "" {
			kind = memory.KindFact
		}
		if !slices.Contains(memory.Kinds, kind) {
			return evolutionPayload{}, evolutionTargetState{}, fmt.Errorf("不支持的长期记忆类型 %q", in.Move.Kind)
		}
		scope, owner, err := resolveEvolutionMoveTarget(in.TargetType, in.TargetID, state.VisibleAgents, in.Move.Scope)
		if err != nil {
			return evolutionPayload{}, evolutionTargetState{}, err
		}
		payload.Move = &evolutionMove{Scope: scope, Kind: kind, Text: text, Owner: owner}
		if _, _, _, err := s.evolutionMoveDestination(ctx, payload, state.VisibleAgents); err != nil && errors.Is(err, errEvolutionMemoryDisabled) {
			return evolutionPayload{}, evolutionTargetState{}, evolutionPreflightError("memory_disabled", err.Error(), payload, state.Version, state)
		}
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
func profileFieldText(p store.AgentProfile, field string) string {
	switch field {
	case "summary":
		return p.Summary
	case "strengths":
		return p.Strengths
	case "cautions":
		return p.Cautions
	case "personality":
		return p.Personality
	case "moments":
		return p.Moments
	}
	return ""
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
		if _, ok := evolutionProfileFields[field]; !ok {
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
		text := profileFieldText(agent.Profile, field)
		display := fmt.Sprintf("%s · %s", name, evolutionProfileFields[field])
		return evolutionTargetState{Version: agent.Profile.Version, Text: text, Sources: append([]string{}, agent.Profile.Sources...),
			Label: display, Display: display,
			Locked: !agent.Profile.AutoUpdate,
			Pinned: slices.Contains(agent.Profile.PinnedFields, field) || (field == "summary" && text != "")}, nil
	}
	if targetType != "memory" {
		return evolutionTargetState{}, fmt.Errorf("不支持的 targetType %q", targetType)
	}
	if field != "" {
		return evolutionTargetState{}, errors.New("memory 提案不接受 field")
	}
	snap, err := s.companionMgr().Snapshot(ctx)
	if err != nil {
		return evolutionTargetState{}, err
	}
	for _, mem := range snap.Memories {
		if mem.ID == targetID {
			title, _ := companion.LocalizedMemoryDisplay(mem, s.store.GetResolvedLocale(ctx))
			return evolutionTargetState{Version: mem.Version, Text: mem.Content, Label: "活记忆 · " + title, Display: title,
				VisibleAgents: append([]string{}, mem.VisibleAgents...), Sources: append([]string{}, mem.Sources...),
				MaxChars: mem.MaxChars, Locked: !mem.AutoUpdate, Pinned: mem.Pinned}, nil
		}
	}
	return evolutionTargetState{}, fmt.Errorf("%w: 活记忆 %q", store.ErrNotFound, targetID)
}
func (s *Server) updateEvolutionProfileField(ctx context.Context, targetID, field, value string, expected int64, byAgent bool, sources []string) (int64, error) {
	exp, val := expected, value
	patch := store.AgentProfilePatch{ExpectedVersion: &exp, ByAgent: byAgent}
	if len(sources) > 0 {
		srcs := append([]string{}, sources...)
		patch.Sources = &srcs
	}
	if !setProfilePatchField(&patch, field, &val) {
		return 0, fmt.Errorf("不支持的画像字段 %q", field)
	}
	updated, err := s.store.UpdateAgentProfile(ctx, targetID, patch)
	if err != nil {
		return 0, err
	}
	return updated.Profile.Version, nil
}
func resolveEvolutionMoveTarget(targetType, targetID string, visible []string, requested string) (scope, owner string, err error) {
	req := strings.ToLower(strings.TrimSpace(requested))
	if req != "" && req != memory.ScopeGlobal && req != memory.ScopeAgent {
		return "", "", fmt.Errorf("转存范围仅支持 global / agent（当前 %q）", requested)
	}
	if targetType == "profile" {
		if req == memory.ScopeGlobal {
			return memory.ScopeGlobal, "", nil
		}
		return memory.ScopeAgent, targetID, nil
	}
	if targetType != "memory" {
		return "", "", fmt.Errorf("不支持的 targetType %q", targetType)
	}
	if slices.Contains(visible, companion.AllAgentsToken) {
		if req == "" || req == memory.ScopeGlobal {
			return memory.ScopeGlobal, "", nil
		}
		return "", "", fmt.Errorf("%w：全员可见的活记忆只能转存为全局长期记忆", errEvolutionMoveScope)
	}
	switch len(visible) {
	case 0:
		return "", "", fmt.Errorf("%w：活记忆未对任何成员可见", errEvolutionMoveScope)
	case 1:
		if req == memory.ScopeGlobal {
			return "", "", fmt.Errorf("%w：受限活记忆不能扩大为全局长期记忆", errEvolutionMoveScope)
		}
		if owner = strings.TrimSpace(visible[0]); owner == "" {
			return "", "", fmt.Errorf("%w：受限活记忆缺少有效成员", errEvolutionMoveScope)
		}
		return memory.ScopeAgent, owner, nil
	default:
		return "", "", fmt.Errorf("%w：多成员受限活记忆无法映射到单一长期记忆范围", errEvolutionMoveScope)
	}
}
func (s *Server) evolutionMoveDestination(ctx context.Context, p evolutionPayload, visible []string) (scope, owner string, svc *memory.Service, err error) {
	if p.Move == nil {
		return "", "", nil, errors.New("缺少 move")
	}
	if svc = s.memoryService(); svc == nil || svc.Store == nil {
		return "", "", nil, errEvolutionMemoryDisabled
	}
	status, err := svc.Status(ctx)
	if err != nil || !status.Config.Enabled {
		return "", "", nil, errEvolutionMemoryDisabled
	}
	if scope, owner, err = resolveEvolutionMoveTarget(p.TargetType, p.TargetID, visible, p.Move.Scope); err != nil {
		return "", "", nil, err
	}
	if scope != p.Move.Scope || owner != p.Move.Owner {
		return "", "", nil, fmt.Errorf("%w：活记忆可见成员已变化，转存去向需重新确认", errEvolutionMoveScope)
	}
	return scope, owner, svc, nil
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
	if relay.IsRemoteTunnel(r.Context()) || isAgentOrCLIRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New(msg))
		return true
	}
	return false
}
func writeApprovalPreflightError(w http.ResponseWriter, pre *engine.ApprovalPreflightError, includeContent bool) {
	fields := map[string]any{
		"code": pre.Code, "targetType": pre.TargetType, "targetId": pre.TargetID, "field": pre.Field,
		"expectedVersion": pre.ExpectedVersion, "currentVersion": pre.CurrentVersion,
	}
	if includeContent {
		fields["currentContent"] = pre.CurrentContent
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
	resp := map[string]any{"approval": approval, "payload": payload, "undoable": false}
	if state, stateErr := s.readEvolutionTarget(r.Context(), payload.TargetType, payload.TargetID, payload.Field); stateErr == nil {
		resp["currentVersion"], resp["currentText"], resp["targetLabel"] = state.Version, state.Text, state.Label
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
	resp["hasMove"] = payload.Move != nil || check.Result.MoveID != ""
	resp["moveRetained"] = check.Result.MoveRetained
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
			newVersion, uErr = s.updateEvolutionProfileField(r.Context(), result.TargetID, result.Field, "", exp, false, nil)
		} else if uErr == nil {
			newVersion = updated.Profile.Version
		}
		err = uErr
	} else {
		snap := result.BeforeSnapshotVersion
		updated, uErr := s.companionMgr().RestoreMemory(r.Context(), result.TargetID, companion.RestoreMemoryInput{SnapshotVersion: &snap, ExpectedVersion: &exp})
		if errors.Is(uErr, companion.ErrMemorySnapshotNotFound) && result.BeforeEmpty {
			empty := ""
			updated, uErr = s.companionMgr().UpdateMemory(r.Context(), result.TargetID, companion.UpdateMemoryInput{Content: &empty, ExpectedVersion: &exp})
		}
		if uErr == nil {
			newVersion = updated.Version
		}
		err = uErr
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
	result.Undone, result.UndoVersion, result.MoveRetained = true, newVersion, result.MoveID != ""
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
	writeJSON(w, http.StatusOK, map[string]any{"approval": engine.SanitizeApprovalForPublic(updatedApproval), "undoVersion": newVersion, "moveRetained": result.MoveRetained})
}
