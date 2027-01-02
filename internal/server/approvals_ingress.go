package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	ActionIngressCreate = "ingress.create"
	ActionIngressUpdate = "ingress.update"
	ActionIngressDelete = "ingress.delete"
)

type ingressCreatePayload struct {
	ID                  string          `json:"id"`
	Name                string          `json:"name,omitempty"`
	DefaultProjectID    string          `json:"defaultProjectId,omitempty"`
	DefaultTopicID      string          `json:"defaultTopicId,omitempty"`
	DefaultTargets      []string        `json:"defaultTargets,omitempty"`
	DefaultMode         store.EventMode `json:"defaultMode,omitempty"`
	MaxWakesPerHour     *int            `json:"maxWakesPerHour,omitempty"`
	Enabled             *bool           `json:"enabled,omitempty"`
	RelayEnabled        bool            `json:"relayEnabled,omitempty"`
	WakePattern         string          `json:"wakePattern,omitempty"`
	WakeCooldownSec     int             `json:"wakeCooldownSec,omitempty"`
	WakeCheckCmd        string          `json:"wakeCheckCmd,omitempty"`
	WakeCheckTimeoutSec *int            `json:"wakeCheckTimeoutSec,omitempty"`
	WakeFallbackMode    store.EventMode `json:"wakeFallbackMode,omitempty"`
}

type ingressUpdatePayload struct {
	SourceID         string `json:"sourceId"`
	RotateRelayToken bool   `json:"rotateRelayToken,omitempty"`
	ingressSourcePatch
}

type ingressDeletePayload struct {
	SourceID string `json:"sourceId"`
}

func ingressApprovalHasCheckCmd(actionType, payloadJSON string) bool {
	switch actionType {
	case ActionIngressCreate:
		var p ingressCreatePayload
		return json.Unmarshal([]byte(payloadJSON), &p) == nil && strings.TrimSpace(p.WakeCheckCmd) != ""
	case ActionIngressUpdate:
		var p ingressUpdatePayload
		return json.Unmarshal([]byte(payloadJSON), &p) == nil && p.WakeCheckCmd != nil && strings.TrimSpace(*p.WakeCheckCmd) != ""
	}
	return false
}

func describeEventModeLabel(m store.EventMode) string {
	switch m {
	case store.EventModeRecord:
		return "仅留痕（0 Token）"
	case store.EventModeNotify:
		return "直接喊我（0 Token）"
	default:
		return "唤醒猫处理"
	}
}

func ingressApprovalURLNote(url string) string {
	if url == "" {
		return ""
	}
	return fmt.Sprintf("，公网地址：%s（完整地址请到设置 → 外部事件复制）", relay.RedactWebhookURL(url))
}

type ingressCreateApprovalHandler struct{ server *Server }

func (h *ingressCreateApprovalHandler) ActionType() string  { return ActionIngressCreate }
func (h *ingressCreateApprovalHandler) ActionLabel() string { return "外部事件源" }
func (h *ingressCreateApprovalHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeAlways
}

func (h *ingressCreateApprovalHandler) buildCandidate(p *ingressCreatePayload) store.IngressSourceSecret {
	maxWakes := store.DefaultMaxWakesPerHour
	if p.MaxWakesPerHour != nil {
		maxWakes = *p.MaxWakesPerHour
	}
	timeoutSec := store.DefaultWakeCheckTimeoutSec
	if p.WakeCheckTimeoutSec != nil {
		timeoutSec = store.NormalizeWakeCheckTimeoutSec(*p.WakeCheckTimeoutSec)
	}
	return store.IngressSourceSecret{
		IngressSource: store.IngressSource{
			ID: p.ID, Name: p.Name, DefaultProjectID: p.DefaultProjectID, DefaultTopicID: p.DefaultTopicID,
			DefaultTargets: p.DefaultTargets, DefaultMode: p.DefaultMode, MaxWakesPerHour: maxWakes,
			Enabled: p.Enabled == nil || *p.Enabled, RelayEnabled: p.RelayEnabled,
			WakePattern: strings.TrimSpace(p.WakePattern), WakeCooldownSec: p.WakeCooldownSec,
			WakeCheckCmd: strings.TrimSpace(p.WakeCheckCmd), WakeCheckTimeoutSec: timeoutSec,
			WakeFallbackMode: p.WakeFallbackMode,
		},
	}
}

func (h *ingressCreateApprovalHandler) Validate(ctx context.Context, topic store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	var p ingressCreatePayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return engine.ApprovalValidation{}, fmt.Errorf("事件源提案参数格式无效: %w", err)
	}
	id, err := store.NormalizeIngressSourceID(p.ID)
	if err != nil {
		return engine.ApprovalValidation{}, err
	}
	p.ID = id
	if _, err := h.server.store.GetIngressSource(ctx, id); err == nil {
		return engine.ApprovalValidation{}, fmt.Errorf("外部事件源 %q 已存在", id)
	} else if !errors.Is(err, store.ErrNotFound) {
		return engine.ApprovalValidation{}, err
	}
	if p.Name = strings.TrimSpace(p.Name); p.Name == "" {
		p.Name = id
	}
	if p.DefaultMode, err = store.NormalizeEventMode(p.DefaultMode); err != nil {
		return engine.ApprovalValidation{}, err
	}
	if p.WakeFallbackMode, err = store.NormalizeWakeFallbackMode(p.WakeFallbackMode); err != nil {
		return engine.ApprovalValidation{}, err
	}
	p.WakePattern = strings.TrimSpace(p.WakePattern)
	p.WakeCheckCmd = strings.TrimSpace(p.WakeCheckCmd)
	if p.DefaultProjectID == "" && len(topic.Projects) > 0 {
		p.DefaultProjectID = topic.Projects[0].ID
	}
	if p.DefaultTopicID, err = h.server.resolveOptionalTopicIDErr(ctx, p.DefaultTopicID); err != nil {
		return engine.ApprovalValidation{}, err
	}
	cand := h.buildCandidate(&p)
	p.MaxWakesPerHour = &cand.MaxWakesPerHour
	p.WakeCheckTimeoutSec = &cand.WakeCheckTimeoutSec
	p.Enabled = &cand.Enabled
	if _, err := h.server.validateIngressSourceConfig(ctx, cand.IngressSource); err != nil {
		return engine.ApprovalValidation{}, err
	}

	relayLabel := "关闭（仅本机 /api/v1/ingest）"
	if p.RelayEnabled {
		relayLabel = "开启（中继零明文加密暂存最新 100 条，超限丢弃最老条并附概览）"
	}
	preview := []store.ApprovalPreviewRow{
		{Label: "收件口 ID", Value: p.ID, Mono: true},
		{Label: "处理方式", Value: describeEventModeLabel(p.DefaultMode)},
		{Label: "公网 Webhook", Value: relayLabel},
	}
	if p.DefaultMode == store.EventModeWake {
		if p.WakePattern != "" {
			preview = append(preview, store.ApprovalPreviewRow{Label: "唤醒匹配", Value: p.WakePattern, Mono: true})
		}
		if p.WakeCooldownSec > 0 {
			preview = append(preview, store.ApprovalPreviewRow{Label: "唤醒冷却", Value: fmt.Sprintf("%d 秒", p.WakeCooldownSec)})
		}
		if p.WakeCheckCmd != "" {
			preview = append(preview,
				store.ApprovalPreviewRow{Label: "本机检查脚本", Value: p.WakeCheckCmd, Mono: true},
				store.ApprovalPreviewRow{Label: "脚本门禁", Value: fmt.Sprintf("超时 %ds · 退出码 0 唤醒 / 1 跳过 / 异常降级（严留本机批准）", cand.WakeCheckTimeoutSec)},
			)
		}
		if p.WakePattern != "" || p.WakeCooldownSec > 0 || p.WakeCheckCmd != "" {
			preview = append(preview, store.ApprovalPreviewRow{Label: "未命中降级", Value: describeEventModeLabel(p.WakeFallbackMode)})
		}
	}
	preview = append(preview, store.ApprovalPreviewRow{Label: "副作用范围", Value: "批准后创建本地外部事件源并同步中继公网路由（若开启）"})

	norm, _ := json.Marshal(p)
	summary := fmt.Sprintf("模式：%s", describeEventModeLabel(p.DefaultMode))
	if p.RelayEnabled {
		summary += " · 开启中继公网地址"
	}
	return engine.ApprovalValidation{
		Title: fmt.Sprintf("新建外部事件源「%s」", p.Name), Summary: summary,
		Preview: preview, NormalizedPayload: norm, OverrideMetadata: true,
	}, nil
}

func (h *ingressCreateApprovalHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	var p ingressCreatePayload
	if err := json.Unmarshal([]byte(a.PayloadJSON), &p); err != nil {
		return nil, "", fmt.Errorf("解析提案参数失败: %w", err)
	}
	created, _, _, err := h.server.createIngressSourceWithRelay(ctx, h.buildCandidate(&p))
	if err != nil {
		return nil, "", err
	}
	summary := fmt.Sprintf("已创建外部事件源「%s」（ID: %s，模式：%s）%s",
		created.Name, created.ID, describeEventModeLabel(created.DefaultMode), ingressApprovalURLNote(created.RelayWebhookURL))
	return created, summary, nil
}

type ingressUpdateApprovalHandler struct{ server *Server }

func (h *ingressUpdateApprovalHandler) ActionType() string  { return ActionIngressUpdate }
func (h *ingressUpdateApprovalHandler) ActionLabel() string { return "外部事件源" }
func (h *ingressUpdateApprovalHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeAlways
}

func (h *ingressUpdateApprovalHandler) Validate(ctx context.Context, _ store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	var p ingressUpdatePayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return engine.ApprovalValidation{}, fmt.Errorf("更新事件源参数无效: %w", err)
	}
	p.SourceID = strings.ToLower(strings.TrimSpace(p.SourceID))
	if p.SourceID == "" {
		return engine.ApprovalValidation{}, errors.New("必须提供 sourceId")
	}
	cur, err := h.server.store.GetIngressSource(ctx, p.SourceID)
	if err != nil {
		return engine.ApprovalValidation{}, fmt.Errorf("未找到外部事件源 %q: %w", p.SourceID, err)
	}
	if p.DefaultTopicID != nil {
		resolved, rErr := h.server.resolveOptionalTopicIDErr(ctx, *p.DefaultTopicID)
		if rErr != nil {
			return engine.ApprovalValidation{}, rErr
		}
		p.DefaultTopicID = &resolved
	}
	next, _, _, err := h.server.applyIngressSourcePatch(ctx, cur, p.ingressSourcePatch)
	if err != nil {
		return engine.ApprovalValidation{}, err
	}

	preview := []store.ApprovalPreviewRow{{Label: "目标事件源", Value: fmt.Sprintf("%s (%s)", cur.Name, cur.ID)}}
	if next.Name != cur.Name {
		preview = append(preview, store.ApprovalPreviewRow{Label: "名称变更", Value: fmt.Sprintf("%s → %s", cur.Name, next.Name)})
	}
	if next.DefaultMode != cur.DefaultMode {
		preview = append(preview, store.ApprovalPreviewRow{Label: "处理方式", Value: fmt.Sprintf("%s → %s", describeEventModeLabel(cur.DefaultMode), describeEventModeLabel(next.DefaultMode))})
	}
	if next.Enabled != cur.Enabled {
		preview = append(preview, store.ApprovalPreviewRow{Label: "启停状态", Value: map[bool]string{true: "停用 → 启用", false: "启用 → 停用"}[next.Enabled]})
	}
	if next.RelayEnabled != cur.RelayEnabled {
		preview = append(preview, store.ApprovalPreviewRow{Label: "公网 Webhook", Value: map[bool]string{true: "关闭 → 开启", false: "开启 → 关闭（将撤销公网路由并清空暂存）"}[next.RelayEnabled]})
	}
	if p.RotateRelayToken {
		preview = append(preview, store.ApprovalPreviewRow{Label: "公网地址轮换", Value: "生成新公网 URL，旧地址立即作废"})
	}
	if next.WakePattern != cur.WakePattern {
		val := next.WakePattern
		if val == "" {
			val = "清除关键词/正则匹配"
		}
		preview = append(preview, store.ApprovalPreviewRow{Label: "唤醒匹配", Value: val, Mono: next.WakePattern != ""})
	}
	if next.WakeCooldownSec != cur.WakeCooldownSec {
		preview = append(preview, store.ApprovalPreviewRow{Label: "唤醒冷却", Value: fmt.Sprintf("%ds → %ds", cur.WakeCooldownSec, next.WakeCooldownSec)})
	}
	if next.WakeCheckCmd != cur.WakeCheckCmd {
		val := next.WakeCheckCmd
		if val == "" {
			val = "移除检查脚本"
		}
		preview = append(preview, store.ApprovalPreviewRow{Label: "本机检查脚本", Value: val, Mono: next.WakeCheckCmd != ""})
	}
	if next.WakeFallbackMode != cur.WakeFallbackMode {
		preview = append(preview, store.ApprovalPreviewRow{Label: "未命中降级", Value: fmt.Sprintf("%s → %s", describeEventModeLabel(cur.WakeFallbackMode), describeEventModeLabel(next.WakeFallbackMode))})
	}

	norm, _ := json.Marshal(p)
	return engine.ApprovalValidation{
		Title: fmt.Sprintf("修改外部事件源「%s」", cur.Name), Summary: fmt.Sprintf("更新外部事件源 %s 的公网地址或唤醒规则", cur.ID),
		Preview: preview, NormalizedPayload: norm, OverrideMetadata: true,
	}, nil
}

func (h *ingressUpdateApprovalHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	var p ingressUpdatePayload
	if err := json.Unmarshal([]byte(a.PayloadJSON), &p); err != nil {
		return nil, "", err
	}
	cur, err := h.server.store.GetIngressSource(ctx, p.SourceID)
	if err != nil {
		return nil, "", err
	}
	next, updateHMAC, _, err := h.server.applyIngressSourcePatch(ctx, cur, p.ingressSourcePatch)
	if err != nil {
		return nil, "", err
	}
	updated, _, err := h.server.updateIngressSourceWithRelay(ctx, cur, next, updateHMAC, p.RotateRelayToken)
	if err != nil {
		return nil, "", err
	}
	summary := fmt.Sprintf("已更新外部事件源「%s」%s", updated.Name, ingressApprovalURLNote(updated.RelayWebhookURL))
	return updated, summary, nil
}

type ingressDeleteApprovalHandler struct{ server *Server }

func (h *ingressDeleteApprovalHandler) ActionType() string  { return ActionIngressDelete }
func (h *ingressDeleteApprovalHandler) ActionLabel() string { return "外部事件源" }
func (h *ingressDeleteApprovalHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeOnReject
}

func (h *ingressDeleteApprovalHandler) Validate(ctx context.Context, _ store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	var p ingressDeletePayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return engine.ApprovalValidation{}, fmt.Errorf("删除事件源参数无效: %w", err)
	}
	p.SourceID = strings.ToLower(strings.TrimSpace(p.SourceID))
	if p.SourceID == "" {
		return engine.ApprovalValidation{}, errors.New("必须提供 sourceId")
	}
	cur, err := h.server.store.GetIngressSource(ctx, p.SourceID)
	if err != nil {
		return engine.ApprovalValidation{}, fmt.Errorf("未找到外部事件源 %q: %w", p.SourceID, err)
	}
	norm, _ := json.Marshal(p)
	return engine.ApprovalValidation{
		Title:   fmt.Sprintf("删除外部事件源「%s」", cur.Name),
		Summary: fmt.Sprintf("永久移除外部事件源 %s 并吊销其公网地址", cur.ID),
		Preview: []store.ApprovalPreviewRow{
			{Label: "目标事件源", Value: fmt.Sprintf("%s (%s)", cur.Name, cur.ID)},
			{Label: "副作用范围", Value: "批准后立即删除该收件口并撤销关联的中继公网 Webhook 路由"},
		},
		NormalizedPayload: norm,
		OverrideMetadata:  true,
	}, nil
}

func (h *ingressDeleteApprovalHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	var p ingressDeletePayload
	if err := json.Unmarshal([]byte(a.PayloadJSON), &p); err != nil {
		return nil, "", err
	}
	if err := h.server.deleteIngressSourceWithRelay(ctx, p.SourceID); err != nil {
		return nil, "", err
	}
	return map[string]any{"deleted": true, "sourceId": p.SourceID}, fmt.Sprintf("已删除外部事件源 %s", p.SourceID), nil
}
