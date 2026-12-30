package runtime

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
)

type codexTokenCounts struct {
	InputTokens           int `json:"inputTokens"`
	CachedInputTokens     int `json:"cachedInputTokens"`
	CacheWriteInputTokens int `json:"cacheWriteInputTokens"`
	OutputTokens          int `json:"outputTokens"`
	ReasoningOutputTokens int `json:"reasoningOutputTokens"`
}

func (c codexTokenCounts) nonzero() bool { return c != (codexTokenCounts{}) }

type codexAppServerParser struct {
	isResume bool
	// Only the notification reader mutates these per-run counters.
	hasBaseline bool
	prevTotal   codexTokenCounts
	turnUsage   Event
	// Only the scope is shared between the handshake and the notification reader.
	mu           sync.RWMutex
	rootThreadID string
	rootTurnID   string

	emittedAgentMsg     bool
	streamedItems       map[string]bool
	emittedToolIDs      map[string]bool
	activeCompactItemID string
	compactedByItem     bool
	reroutedModel       string
	lastModel           string
	lastEffort          string
}

func (p *codexAppServerParser) SetRootThread(threadID string) {
	p.mu.Lock()
	p.rootThreadID = strings.TrimSpace(threadID)
	p.mu.Unlock()
}

func (p *codexAppServerParser) SetRootTurn(turnID string) {
	p.mu.Lock()
	p.rootTurnID = strings.TrimSpace(turnID)
	p.mu.Unlock()
}

func (p *codexAppServerParser) rootScope() (threadID, turnID string) {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.rootThreadID, p.rootTurnID
}

func extractCodexNotificationScope(params json.RawMessage) (threadID, turnID string) {
	var v struct {
		ThreadID      string `json:"threadId"`
		ThreadIDSnake string `json:"thread_id"`
		TurnID        string `json:"turnId"`
		TurnIDSnake   string `json:"turn_id"`
		Turn          struct {
			ID string `json:"id"`
		} `json:"turn"`
	}
	if json.Unmarshal(params, &v) != nil {
		return "", ""
	}
	return firstNonEmptyStr(v.ThreadID, v.ThreadIDSnake), firstNonEmptyStr(v.TurnID, v.TurnIDSnake, v.Turn.ID)
}

// HandleNotification maps one Codex app-server v2 notification into normalized Events.
// Returns true when `turn/completed` is observed.
func (p *codexAppServerParser) HandleNotification(method string, params json.RawMessage, emit func(Event)) bool {
	rootThreadID, rootTurnID := p.rootScope()
	if method != "thread/started" {
		// Scope by the envelope, not by the child referenced inside a collaboration item.
		tid, turnID := extractCodexNotificationScope(params)
		if rootThreadID != "" && tid != "" && tid != rootThreadID {
			return false
		}
		if rootTurnID != "" && turnID != "" && turnID != rootTurnID {
			return false
		}
	}
	if p.streamedItems == nil {
		p.streamedItems = map[string]bool{}
	}
	if p.emittedToolIDs == nil {
		p.emittedToolIDs = map[string]bool{}
	}

	switch method {
	case "thread/started":
		p.handleThreadStarted(params, rootThreadID, emit)
	case "model/rerouted":
		p.handleModelRerouted(params, emit)
	case "thread/settings/updated":
		p.handleThreadSettingsUpdated(params, emit)
	case "item/agentMessage/delta":
		p.handleAgentMessageDelta(params, emit)
	case "item/reasoning/textDelta", "item/reasoning/summaryTextDelta":
		p.handleReasoningDelta(params, emit)
	case "item/started":
		p.handleItemStarted(params, emit)
	case "item/commandExecution/outputDelta", "item/command_execution/output_delta",
		"item/fileChange/outputDelta", "item/file_change/output_delta",
		"item/mcpToolCall/progress", "item/mcp_tool_call/progress":
		p.handleItemProgress(method, params, emit)
	case "item/completed":
		p.handleItemCompleted(params, emit)
	case "thread/compacted":
		p.handleThreadCompacted(emit)
	case "thread/tokenUsage/updated":
		p.handleTokenUsageUpdated(params, rootTurnID, emit)
	case "error":
		p.handleErrorNotification(params, emit)
	case "turn/completed":
		p.handleTurnCompleted(params, emit)
		return true
	}

	return false
}

func (p *codexAppServerParser) handleThreadStarted(params json.RawMessage, rootThreadID string, emit func(Event)) {
	var v struct {
		Thread struct {
			ID             string `json:"id"`
			ParentThreadID string `json:"parentThreadId"`
		} `json:"thread"`
	}
	if json.Unmarshal(params, &v) != nil || strings.TrimSpace(v.Thread.ParentThreadID) != "" {
		return
	}
	tid := strings.TrimSpace(v.Thread.ID)
	if tid == "" || (rootThreadID != "" && tid != rootThreadID) {
		return
	}
	if rootThreadID == "" {
		p.SetRootThread(tid)
	}
	emit(Event{Kind: EventSessionInit, SessionID: tid})
}

func (p *codexAppServerParser) handleModelRerouted(params json.RawMessage, emit func(Event)) {
	var v struct {
		FromModel string `json:"fromModel"`
		ToModel   string `json:"toModel"`
	}
	if json.Unmarshal(params, &v) != nil {
		return
	}
	toModel := strings.TrimSpace(v.ToModel)
	if toModel == "" {
		return
	}
	p.reroutedModel = toModel
	p.lastModel = toModel
	emit(Event{
		Kind:      EventModelUpdate,
		Model:     toModel,
		FromModel: strings.TrimSpace(v.FromModel),
	})
}

func (p *codexAppServerParser) handleThreadSettingsUpdated(params json.RawMessage, emit func(Event)) {
	var v struct {
		ThreadSettings struct {
			Model  string `json:"model"`
			Effort string `json:"effort"`
		} `json:"threadSettings"`
	}
	if json.Unmarshal(params, &v) != nil {
		return
	}
	nextModel := strings.TrimSpace(v.ThreadSettings.Model)
	nextEffort := strings.TrimSpace(v.ThreadSettings.Effort)
	var emitModel, emitEffort string
	if p.reroutedModel == "" && nextModel != "" && nextModel != p.lastModel {
		p.lastModel = nextModel
		emitModel = nextModel
	}
	if nextEffort != "" && nextEffort != p.lastEffort {
		p.lastEffort = nextEffort
		emitEffort = nextEffort
	}
	if emitModel != "" || emitEffort != "" {
		emit(Event{
			Kind:            EventModelUpdate,
			Model:           emitModel,
			ReasoningEffort: emitEffort,
		})
	}
}

func (p *codexAppServerParser) handleAgentMessageDelta(params json.RawMessage, emit func(Event)) {
	var v struct {
		ItemID string `json:"itemId"`
		Delta  string `json:"delta"`
	}
	if json.Unmarshal(params, &v) != nil || v.Delta == "" {
		return
	}
	if v.ItemID != "" {
		if !p.streamedItems[v.ItemID] && p.emittedAgentMsg {
			emit(Event{Kind: EventTextDelta, Text: "\n\n"})
		}
		p.streamedItems[v.ItemID] = true
	}
	p.emittedAgentMsg = true
	emit(Event{Kind: EventTextDelta, Text: v.Delta})
}

func (p *codexAppServerParser) handleReasoningDelta(params json.RawMessage, emit func(Event)) {
	var v struct {
		Delta string `json:"delta"`
	}
	if json.Unmarshal(params, &v) == nil && v.Delta != "" {
		emit(Event{Kind: EventThinkingDelta, Text: v.Delta})
	}
}

func (p *codexAppServerParser) handleTokenUsageUpdated(params json.RawMessage, rootTurnID string, emit func(Event)) {
	var v struct {
		TokenUsage struct {
			Last  codexTokenCounts `json:"last"`
			Total codexTokenCounts `json:"total"`
		} `json:"tokenUsage"`
	}
	if json.Unmarshal(params, &v) != nil {
		return
	}
	last, total := v.TokenUsage.Last, v.TokenUsage.Total
	if p.isResume && rootTurnID == "" {
		if total.nonzero() {
			p.prevTotal, p.hasBaseline = total, true
		}
		return
	}
	step := last
	if total.nonzero() {
		if p.hasBaseline {
			d := codexTokenCounts{
				InputTokens:           total.InputTokens - p.prevTotal.InputTokens,
				CachedInputTokens:     total.CachedInputTokens - p.prevTotal.CachedInputTokens,
				CacheWriteInputTokens: total.CacheWriteInputTokens - p.prevTotal.CacheWriteInputTokens,
				OutputTokens:          total.OutputTokens - p.prevTotal.OutputTokens,
				ReasoningOutputTokens: total.ReasoningOutputTokens - p.prevTotal.ReasoningOutputTokens,
			}
			if min(d.InputTokens, d.CachedInputTokens, d.CacheWriteInputTokens, d.OutputTokens, d.ReasoningOutputTokens) < 0 {
				// Counter reset: only last is attributable to this turn.
				if !last.nonzero() {
					return
				}
			} else {
				step = d
			}
		} else if !last.nonzero() && !p.isResume {
			step = total
		}
		p.prevTotal, p.hasBaseline = total, true
	} else if p.hasBaseline {
		p.prevTotal.InputTokens += last.InputTokens
		p.prevTotal.CachedInputTokens += last.CachedInputTokens
		p.prevTotal.CacheWriteInputTokens += last.CacheWriteInputTokens
		p.prevTotal.OutputTokens += last.OutputTokens
		p.prevTotal.ReasoningOutputTokens += last.ReasoningOutputTokens
	}
	if !step.nonzero() {
		return
	}
	u := &p.turnUsage
	u.Kind, u.Model = EventUsage, p.reroutedModel
	u.InputTokens += max(0, step.InputTokens-step.CachedInputTokens)
	u.CacheReadTokens += step.CachedInputTokens
	u.CacheWriteTokens += step.CacheWriteInputTokens
	u.OutputTokens += step.OutputTokens
	u.ReasoningTokens += step.ReasoningOutputTokens
	emit(*u)
}

func (p *codexAppServerParser) handleErrorNotification(params json.RawMessage, emit func(Event)) {
	var v struct {
		Message string `json:"message"`
		Error   *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal(params, &v) != nil {
		return
	}
	msg := v.Message
	if msg == "" && v.Error != nil {
		msg = v.Error.Message
	}
	if strings.HasPrefix(msg, "Reconnecting...") {
		emit(Event{
			Kind:       EventRetry,
			RetryPhase: "start",
			Text:       msg,
		})
		return
	}
	if msg == "" {
		msg = "codex execution failed"
	}
	emit(Event{Kind: EventError, Err: msg})
}

func (p *codexAppServerParser) handleThreadCompacted(emit func(Event)) {
	// Modern Codex emits item/started + item/completed for type="contextCompaction"
	// and may also emit the deprecated thread/compacted notification for the same compaction.
	if p.activeCompactItemID != "" || p.compactedByItem {
		return
	}
	emit(Event{
		Kind:              EventCompaction,
		CompactionPhase:   "end",
		CompactionSuccess: true,
	})
}

func (p *codexAppServerParser) handleTurnCompleted(params json.RawMessage, emit func(Event)) {
	p.activeCompactItemID = ""
	p.compactedByItem = false
	var v struct {
		Turn struct {
			Status string `json:"status"`
			Error  *struct {
				Message string `json:"message"`
			} `json:"error"`
		} `json:"turn"`
	}
	if json.Unmarshal(params, &v) != nil {
		return
	}
	status := strings.ToLower(strings.TrimSpace(v.Turn.Status))
	if status == "failed" || v.Turn.Error != nil {
		msg := "codex turn failed"
		if v.Turn.Error != nil && v.Turn.Error.Message != "" {
			msg = v.Turn.Error.Message
		}
		emit(Event{Kind: EventError, Err: msg})
	} else if status == "interrupted" || status == "incomplete" {
		emit(Event{Kind: EventError, Err: fmt.Sprintf("codex 回合未正常完成 (status=%s)", status)})
	}
}
