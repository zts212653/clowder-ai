package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const agentDeleteAction = "agent.delete"

type agentDeletePayload struct {
	AgentIDs []string `json:"agentIds"`
	Reason   string   `json:"reason,omitempty"`
}

type agentDeleteApprovalHandler struct {
	server *Server
}

func (h *agentDeleteApprovalHandler) ActionType() string  { return agentDeleteAction }
func (h *agentDeleteApprovalHandler) ActionLabel() string { return "删除成员" }
func (h *agentDeleteApprovalHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeOnReject
}

func (h *agentDeleteApprovalHandler) Validate(ctx context.Context, _ store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	var p agentDeletePayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return engine.ApprovalValidation{}, fmt.Errorf("删除成员提案参数无效: %w", err)
	}
	seen := make(map[string]bool, len(p.AgentIDs))
	deduped := make([]string, 0, len(p.AgentIDs))
	for _, id := range p.AgentIDs {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		deduped = append(deduped, id)
	}
	if len(deduped) == 0 {
		return engine.ApprovalValidation{}, errors.New("必须提供至少一个待删除成员 ID")
	}
	if len(deduped) > 20 {
		return engine.ApprovalValidation{}, errors.New("单次最多提议删除 20 位成员")
	}
	p.AgentIDs = deduped
	p.Reason = strings.TrimSpace(p.Reason)
	if err := store.CheckMaxRunes("reason", p.Reason, store.MaxSummaryRunes); err != nil {
		return engine.ApprovalValidation{}, err
	}

	allAgents, err := h.server.store.ListAgents(ctx)
	if err != nil {
		return engine.ApprovalValidation{}, err
	}
	style, _ := h.server.store.GetUIStyle(ctx)
	loc := h.server.store.GetResolvedLocale(ctx)
	resolved := store.ResolveAgentsForStyleAndLocale(allAgents, style, loc)
	byID := make(map[string]store.Agent, len(resolved))
	for _, a := range resolved {
		byID[a.ID] = a
	}

	targets := make([]store.Agent, 0, len(p.AgentIDs))
	labels := make([]string, 0, len(p.AgentIDs))
	for _, id := range p.AgentIDs {
		a, ok := byID[id]
		if !ok {
			return engine.ApprovalValidation{}, fmt.Errorf("未找到成员 %q", id)
		}
		targets = append(targets, a)
		label := strings.TrimSpace(a.DisplayName)
		if label == "" {
			label = a.Name
		}
		labels = append(labels, label)
	}

	preview := make([]store.ApprovalPreviewRow, 0, len(targets)+2)
	for i, a := range targets {
		var combo strings.Builder
		combo.WriteString(a.Adapter)
		if a.Model != "" {
			combo.WriteString(" / ")
			combo.WriteString(a.Model)
		}
		if a.ReasoningEffort != "" {
			combo.WriteString(" (")
			combo.WriteString(a.ReasoningEffort)
			combo.WriteByte(')')
		}
		preview = append(preview, store.ApprovalPreviewRow{
			Label: "待删成员",
			Value: fmt.Sprintf("%s (%s) · %s", labels[i], a.ID, combo.String()),
		})
	}
	if p.Reason != "" {
		preview = append(preview, store.ApprovalPreviewRow{
			Label: "删除原因",
			Value: p.Reason,
		})
	}
	preview = append(preview, store.ApprovalPreviewRow{
		Label: "副作用范围",
		Value: "批准后永久移除所选成员并清理其画像、待办审批及定时任务引用，不可撤销",
	})

	title := fmt.Sprintf("删除成员「%s」", labels[0])
	if len(labels) > 1 {
		joined := strings.Join(labels, "、")
		if len([]rune(joined)) > 40 {
			joined = string([]rune(joined)[:40]) + "…"
		}
		title = fmt.Sprintf("删除 %d 位成员（%s）", len(labels), joined)
	}
	summary := p.Reason
	if summary == "" {
		summary = fmt.Sprintf("批准后将永久移除 %d 位成员（%s）", len(targets), strings.Join(p.AgentIDs, ", "))
	}

	norm, err := json.Marshal(p)
	if err != nil {
		return engine.ApprovalValidation{}, err
	}
	return engine.ApprovalValidation{
		Title:             title,
		Summary:           summary,
		Preview:           preview,
		NormalizedPayload: norm,
		OverrideMetadata:  true,
	}, nil
}

func (h *agentDeleteApprovalHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	var p agentDeletePayload
	if err := json.Unmarshal([]byte(a.PayloadJSON), &p); err != nil {
		return nil, "", err
	}
	deleted := make([]string, 0, len(p.AgentIDs))
	for _, id := range p.AgentIDs {
		if err := h.server.deleteAgentCascade(ctx, id); err != nil {
			return nil, "", fmt.Errorf("删除成员 %s 失败: %w", id, err)
		}
		deleted = append(deleted, id)
	}
	return map[string]any{"deleted": true, "agentIds": deleted}, fmt.Sprintf("已删除成员：%s", strings.Join(deleted, ", ")), nil
}
