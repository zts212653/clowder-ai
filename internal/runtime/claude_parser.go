package runtime

import (
	"bytes"
	"encoding/json"
	"strings"
)

type claudeStreamParser struct {
	currentMsgID            string
	streamedMsgIDs          map[string]bool
	streamedThinkIDs        map[string]bool
	toolNames               map[string]string
	activeParentTools       map[string]bool
	subagentSteps           map[string][]string
	model                   string
	lastSyntheticAPIError   string
	emittedSessionInit      bool
	lastResultIsError       bool
	compacting              bool
	awaitingCompactBoundary bool
	accInputTokens          int
	accOutputTokens         int
	accCacheReadTokens      int
	accCacheWriteTokens     int
	accReasoningTokens      int
	maxDurationMS           int64
	maxAPIDurationMS        int64
	maxCostUSD              float64
	onRateLimit             func(ClaudeRateLimitInfo)
	onUserReplay            func(uuid string)
	background              claudeBackground
}

type claudeStreamEnvelope struct {
	Type                   string                     `json:"type"`
	Subtype                string                     `json:"subtype"`
	UUID                   string                     `json:"uuid"`
	IsReplay               bool                       `json:"isReplay"`
	SessionID              string                     `json:"session_id"`
	Model                  string                     `json:"model"`
	IsError                bool                       `json:"is_error"`
	Result                 string                     `json:"result"`
	Errors                 []string                   `json:"errors"`
	TotalCost              float64                    `json:"total_cost_usd"`
	DurationMS             int64                      `json:"duration_ms"`
	DurationAPIMS          int64                      `json:"duration_api_ms"`
	Attempt                int                        `json:"attempt"`
	MaxRetries             int                        `json:"max_retries"`
	RetryDelayMS           int64                      `json:"retry_delay_ms"`
	Error                  json.RawMessage            `json:"error"`
	IsAPIErrorMessage      bool                       `json:"is_api_error_message"`
	IsAPIErrorMessageCamel bool                       `json:"isApiErrorMessage"`
	APIError               string                     `json:"api_error"`
	ParentToolUseID        string                     `json:"parent_tool_use_id"`
	ToolUseID              string                     `json:"tool_use_id"`
	ToolName               string                     `json:"tool_name"`
	Description            string                     `json:"description"`
	Summary                string                     `json:"summary"`
	LastToolName           string                     `json:"last_tool_name"`
	Status                 string                     `json:"status"`
	Content                json.RawMessage            `json:"content"`
	Output                 json.RawMessage            `json:"output"`
	Usage                  *claudeStreamUsage         `json:"usage"`
	ModelUsage             map[string]json.RawMessage `json:"modelUsage"`
	Event                  *claudeStreamInnerEvent    `json:"event"`
	Message                *claudeStreamMessage       `json:"message"`
	ToolUseResult          json.RawMessage            `json:"tool_use_result"`
	RateLimitInfo          *claudeStreamRateLimit     `json:"rate_limit_info"`
	CompactMetadata        *claudeCompactMetadata     `json:"compact_metadata"`
	CompactMetadataCamel   *claudeCompactMetadata     `json:"compactMetadata"`
	CompactResult          string                     `json:"compact_result"`
	CompactError           string                     `json:"compact_error"`
	NumTurns               *int                       `json:"num_turns"`
	Origin                 struct {
		Kind  string `json:"kind"`
		RunID string `json:"runId"`
	} `json:"origin"`
	RunID string          `json:"run_id"`
	Tasks json.RawMessage `json:"tasks"`
}

// fromBackgroundTask reports frames Claude raised itself because a background task
// ended, as opposed to frames answering something we wrote to stdin.
func (env *claudeStreamEnvelope) fromBackgroundTask() bool {
	return env.Origin.Kind == "task-notification"
}

type claudeCompactMetadata struct {
	Trigger         string `json:"trigger"`
	PreTokens       int    `json:"pre_tokens"`
	PreTokensCamel  int    `json:"preTokens"`
	PostTokens      int    `json:"post_tokens"`
	PostTokensCamel int    `json:"postTokens"`
	DurationMS      int64  `json:"duration_ms"`
	DurationMSCamel int64  `json:"durationMs"`
}

type claudeStreamUsage struct {
	InputTokens              int `json:"input_tokens"`
	CacheReadInputTokens     int `json:"cache_read_input_tokens"`
	CacheReadTokens          int `json:"cache_read_tokens"`
	CacheCreationInputTokens int `json:"cache_creation_input_tokens"`
	OutputTokens             int `json:"output_tokens"`
	ThinkingTokens           int `json:"thinking_tokens"`
	ReasoningTokens          int `json:"reasoning_tokens"`
	OutputTokensDetails      *struct {
		ThinkingTokens  int `json:"thinking_tokens"`
		ReasoningTokens int `json:"reasoning_tokens"`
	} `json:"output_tokens_details"`
}

type claudeStreamInnerEvent struct {
	Type    string `json:"type"`
	Message *struct {
		ID    string `json:"id"`
		Model string `json:"model"`
	} `json:"message"`
	Delta *struct {
		Type     string `json:"type"`
		Text     string `json:"text"`
		Thinking string `json:"thinking"`
	} `json:"delta"`
}

type claudeContentBlock struct {
	Type      string          `json:"type"`
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	Text      string          `json:"text"`
	Thinking  string          `json:"thinking"`
	Input     json.RawMessage `json:"input"`
	ToolUseID string          `json:"tool_use_id"`
	Content   json.RawMessage `json:"content"`
	IsError   bool            `json:"is_error"`
}

type claudeStreamMessage struct {
	ID      string          `json:"id"`
	Model   string          `json:"model"`
	Content json.RawMessage `json:"content"`
}

func (m *claudeStreamMessage) contentBlocks() []claudeContentBlock {
	if m == nil {
		return nil
	}
	trimmed := bytes.TrimSpace(m.Content)
	if len(trimmed) == 0 || trimmed[0] != '[' {
		return nil
	}
	var blocks []claudeContentBlock
	if err := json.Unmarshal(trimmed, &blocks); err != nil {
		return nil
	}
	return blocks
}

type claudeStreamRateLimit struct {
	RateLimitType      string   `json:"rateLimitType"`
	RateLimitTypeSnake string   `json:"rate_limit_type"`
	Utilization        *float64 `json:"utilization"`
	ResetsAt           int64    `json:"resetsAt"`
	ResetsAtSnake      int64    `json:"resets_at"`
	Status             string   `json:"status"`
	IsUsingOverage     *bool    `json:"isUsingOverage"`
	IsUsingOverageSnk  *bool    `json:"is_using_overage"`
}

func newClaudeStreamParser() *claudeStreamParser {
	return &claudeStreamParser{
		streamedMsgIDs:    map[string]bool{},
		streamedThinkIDs:  map[string]bool{},
		toolNames:         map[string]string{},
		activeParentTools: map[string]bool{},
		subagentSteps:     map[string][]string{},
	}
}

func isSyntheticStreamModel(model string) bool {
	return strings.EqualFold(strings.TrimSpace(model), "<synthetic>")
}

func hasNonEmptyJSONValue(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) && !bytes.Equal(trimmed, []byte(`""`))
}

func normalizeStreamModel(model string) string {
	m := strings.TrimSpace(model)
	if m == "" || strings.EqualFold(m, "unknown") || isSyntheticStreamModel(m) {
		return ""
	}
	return m
}

func extractClaudeToolResultContent(raw json.RawMessage) (string, []ToolImage) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return "", nil
	}
	text, imgs := extractToolResultTextAndImages(trimmed)
	if text != "" || len(imgs) > 0 {
		return text, imgs
	}
	return string(trimmed), nil
}

// HandleLine parses one Claude NDJSON line and returns true if this line is a terminal "result" event.
func (p *claudeStreamParser) HandleLine(line []byte, emit func(Event)) bool {
	var env claudeStreamEnvelope
	if err := json.Unmarshal(line, &env); err != nil {
		return false
	}
	p.background.observe(&env)

	switch env.Type {
	case "rate_limit_event":
		p.handleRateLimitEvent(env.RateLimitInfo)
	case "system":
		p.handleSystemEvent(&env, emit)
	case "tool_progress":
		p.handleToolProgressEvent(&env, emit)
	case "stream_event":
		p.handleStreamEvent(&env, emit)
	case "assistant":
		p.handleAssistantEvent(&env, emit)
	case "user":
		p.handleUserEvent(&env, emit)
	case "result":
		// A merged or stale task notification closes with an empty result; the turn goes on,
		// unless it is only being held open for that very notification.
		if env.fromBackgroundTask() && env.Subtype == "success" && !env.IsError && env.NumTurns != nil && *env.NumTurns == 0 {
			return p.background.held
		}
		p.handleResultEvent(&env, emit)
		return true
	}
	return false
}

func (p *claudeStreamParser) handleRateLimitEvent(rl *claudeStreamRateLimit) {
	if rl == nil {
		return
	}
	kind := strings.TrimSpace(rl.RateLimitType)
	if kind == "" {
		kind = strings.TrimSpace(rl.RateLimitTypeSnake)
	}
	// "allowed" frames name a window but omit utilization. Absent is not 0%, so drop the window.
	var utilization float64
	if rl.Utilization != nil {
		utilization = *rl.Utilization
	} else {
		kind = ""
	}
	resetsAt := rl.ResetsAt
	if resetsAt == 0 {
		resetsAt = rl.ResetsAtSnake
	}
	overage := rl.IsUsingOverage
	if overage == nil {
		overage = rl.IsUsingOverageSnk
	}
	if (kind != "" || overage != nil) && p.onRateLimit != nil {
		p.onRateLimit(ClaudeRateLimitInfo{
			RateLimitType:  kind,
			Utilization:    utilization,
			ResetsAt:       resetsAt,
			Status:         strings.TrimSpace(rl.Status),
			IsUsingOverage: overage,
		})
	}
}

func (p *claudeStreamParser) handleSystemEvent(env *claudeStreamEnvelope, emit func(Event)) {
	model := normalizeStreamModel(env.Model)
	if model != "" {
		p.model = model
	}
	switch env.Subtype {
	case "init":
		if env.SessionID != "" {
			p.emittedSessionInit = true
			emit(Event{Kind: EventSessionInit, SessionID: env.SessionID, Model: model})
		}
	case "api_retry":
		errMsg, _ := extractToolResultTextAndImages(env.Error)
		if errMsg == "" {
			errMsg = compactJSONOrEmpty(env.Error)
		}
		emit(Event{
			Kind:             EventRetry,
			RetryPhase:       "start",
			RetryAttempt:     env.Attempt,
			RetryMaxAttempts: env.MaxRetries,
			RetryDelayMS:     env.RetryDelayMS,
			Err:              strings.TrimSpace(errMsg),
		})
	case "task_started", "task_progress", "task_notification":
		targetID := strings.TrimSpace(env.ToolUseID)
		if targetID == "" {
			targetID = strings.TrimSpace(env.ParentToolUseID)
		}
		if targetID != "" {
			line := formatClaudeTaskProgressLine(env.Subtype, env.LastToolName, env.Description, env.Summary, env.Status)
			if line != "" {
				p.emitSubagentProgress(targetID, line, emit)
			}
		}
	case "status":
		st := strings.ToLower(strings.TrimSpace(env.Status))
		if parentID := strings.TrimSpace(env.ParentToolUseID); parentID != "" {
			if st == "compacting" {
				p.emitSubagentProgress(parentID, "正在压缩上下文", emit)
			}
			return
		}
		if st == "compacting" {
			if p.awaitingCompactBoundary {
				p.flushPendingCompactionSuccess(emit)
			}
			if !p.compacting {
				p.compacting = true
				p.awaitingCompactBoundary = false
				emit(Event{
					Kind:            EventCompaction,
					CompactionPhase: "start",
				})
			}
		} else if st == "" && (p.compacting || env.CompactResult != "" || env.CompactError != "") {
			res := strings.ToLower(strings.TrimSpace(env.CompactResult))
			cerr := strings.TrimSpace(env.CompactError)
			switch {
			case res == "success":
				// Modern Claude emits status:null + compact_result:success right before
				// compact_boundary; wait for compact_boundary so a single compaction emits one end.
				if p.compacting {
					p.compacting = false
					p.awaitingCompactBoundary = true
				}
			case res == "failed" || res == "error" || res == "cancelled" || res == "canceled" || res == "aborted" || cerr != "":
				p.compacting = false
				p.awaitingCompactBoundary = false
				cancelled := res == "cancelled" || res == "canceled" || res == "aborted" || strings.EqualFold(cerr, "aborted")
				errMsg := cerr
				if errMsg == "" {
					if cancelled {
						errMsg = "压缩已取消"
					} else {
						errMsg = "上下文压缩失败"
					}
				}
				emit(Event{
					Kind:              EventCompaction,
					CompactionPhase:   "end",
					CompactionSuccess: false,
					Err:               errMsg,
				})
			default:
				if p.compacting {
					p.compacting = false
					p.awaitingCompactBoundary = false
					emit(Event{
						Kind:              EventCompaction,
						CompactionPhase:   "end",
						CompactionSuccess: true,
					})
				}
			}
		}
	case "compact_progress":
		detail := firstNonEmptyStr(env.Description, env.Summary, env.Status)
		if parentID := strings.TrimSpace(env.ParentToolUseID); parentID != "" {
			if detail != "" {
				p.emitSubagentProgress(parentID, "压缩上下文 · "+detail, emit)
			}
			return
		}
		if !p.compacting {
			p.compacting = true
			p.awaitingCompactBoundary = false
			emit(Event{
				Kind:            EventCompaction,
				CompactionPhase: "start",
				Text:            detail,
			})
		} else if detail != "" {
			emit(Event{
				Kind:              EventCompaction,
				CompactionPhase:   "progress",
				Text:              detail,
				ToolOutputReplace: true,
			})
		}
	case "compact_boundary":
		if strings.TrimSpace(env.ParentToolUseID) != "" {
			return
		}
		p.compacting = false
		p.awaitingCompactBoundary = false
		meta := env.CompactMetadata
		if meta == nil {
			meta = env.CompactMetadataCamel
		}
		ev := Event{
			Kind:              EventCompaction,
			CompactionPhase:   "end",
			CompactionSuccess: true,
		}
		if meta != nil {
			ev.CompactionTrigger = strings.TrimSpace(meta.Trigger)
			ev.CompactionTokensBefore = firstPositiveInt(meta.PreTokens, meta.PreTokensCamel)
			ev.CompactionTokensAfter = firstPositiveInt(meta.PostTokens, meta.PostTokensCamel)
			ev.DurationMS = firstPositiveInt64(meta.DurationMS, meta.DurationMSCamel)
		}
		emit(ev)
	}
}

func (p *claudeStreamParser) handleToolProgressEvent(env *claudeStreamEnvelope, emit func(Event)) {
	rawOut := env.Content
	if len(bytes.TrimSpace(rawOut)) == 0 {
		rawOut = env.Output
	}
	out, _ := extractToolResultTextAndImages(rawOut)
	if out == "" {
		out = compactJSONOrEmpty(rawOut)
	}
	if parentID := strings.TrimSpace(env.ParentToolUseID); parentID != "" {
		if out != "" {
			p.emitSubagentProgress(parentID, firstNonEmptyLine(out), emit)
		}
		return
	}
	toolName := strings.TrimSpace(env.ToolName)
	if toolName == "" && p.toolNames != nil {
		toolName = p.toolNames[env.ToolUseID]
	}
	emit(Event{
		Kind:              EventToolProgress,
		ToolUseID:         env.ToolUseID,
		ToolName:          toolName,
		ToolOutput:        out,
		ToolOutputReplace: true,
	})
}

func (p *claudeStreamParser) flushPendingCompactionSuccess(emit func(Event)) {
	if !p.awaitingCompactBoundary {
		return
	}
	p.compacting = false
	p.awaitingCompactBoundary = false
	emit(Event{
		Kind:              EventCompaction,
		CompactionPhase:   "end",
		CompactionSuccess: true,
	})
}

func (p *claudeStreamParser) handleStreamEvent(env *claudeStreamEnvelope, emit func(Event)) {
	if strings.TrimSpace(env.ParentToolUseID) != "" || env.Event == nil {
		return
	}
	p.flushPendingCompactionSuccess(emit)
	switch env.Event.Type {
	case "message_start":
		if env.Event.Message != nil {
			p.currentMsgID = env.Event.Message.ID
			if model := normalizeStreamModel(env.Event.Message.Model); model != "" && model != p.model {
				p.model = model
				emit(Event{Kind: EventModelUpdate, Model: model})
			}
		}
	case "content_block_delta":
		if env.Event.Delta == nil {
			return
		}
		switch env.Event.Delta.Type {
		case "text_delta":
			if env.Event.Delta.Text != "" {
				p.lastSyntheticAPIError = ""
				if p.currentMsgID != "" {
					p.streamedMsgIDs[p.currentMsgID] = true
				}
				emit(Event{Kind: EventTextDelta, Text: env.Event.Delta.Text})
			}
		case "thinking_delta":
			if env.Event.Delta.Thinking != "" {
				if p.currentMsgID != "" && p.streamedThinkIDs != nil {
					p.streamedThinkIDs[p.currentMsgID] = true
				}
				emit(Event{Kind: EventThinkingDelta, Text: env.Event.Delta.Thinking})
			}
		}
	}
}

func (p *claudeStreamParser) handleAssistantEvent(env *claudeStreamEnvelope, emit func(Event)) {
	if env.Message == nil {
		return
	}
	blocks := env.Message.contentBlocks()
	if parentID := strings.TrimSpace(env.ParentToolUseID); parentID != "" {
		for _, blk := range blocks {
			if blk.Type == "tool_use" && strings.TrimSpace(blk.Name) != "" {
				p.emitSubagentProgress(parentID, summarizeClaudeSubagentTool(blk.Name, blk.Input), emit)
			}
		}
		return
	}
	p.flushPendingCompactionSuccess(emit)
	if model := normalizeStreamModel(env.Message.Model); model != "" && model != p.model {
		p.model = model
		emit(Event{Kind: EventModelUpdate, Model: model})
	}
	isSyntheticAPIError := env.IsAPIErrorMessage || env.IsAPIErrorMessageCamel ||
		(isSyntheticStreamModel(env.Message.Model) && (strings.TrimSpace(env.APIError) != "" || hasNonEmptyJSONValue(env.Error)))
	if isSyntheticAPIError {
		var parts []string
		for _, blk := range blocks {
			if blk.Type == "text" {
				if t := strings.TrimSpace(blk.Text); t != "" {
					parts = append(parts, t)
				}
			}
		}
		if errMsg := strings.Join(parts, "\n"); errMsg != "" {
			p.lastSyntheticAPIError = errMsg
		}
		return
	}
	alreadyStreamed := env.Message.ID != "" && p.streamedMsgIDs[env.Message.ID]
	alreadyStreamedThink := env.Message.ID != "" && p.streamedThinkIDs[env.Message.ID]
	for _, blk := range blocks {
		switch blk.Type {
		case "thinking":
			if !alreadyStreamedThink && blk.Thinking != "" {
				emit(Event{Kind: EventThinkingDelta, Text: blk.Thinking})
			}
		case "tool_use":
			if blk.ID != "" {
				if blk.Name != "" && p.toolNames != nil {
					p.toolNames[blk.ID] = blk.Name
				}
				if p.activeParentTools == nil {
					p.activeParentTools = map[string]bool{}
				}
				p.activeParentTools[blk.ID] = true
			}
			emit(Event{
				Kind:      EventToolUse,
				ToolUseID: blk.ID,
				ToolName:  blk.Name,
				ToolInput: string(blk.Input),
			})
		case "text":
			if !alreadyStreamed && blk.Text != "" {
				p.lastSyntheticAPIError = ""
				emit(Event{Kind: EventTextDelta, Text: blk.Text})
			}
		}
	}
}

func (p *claudeStreamParser) handleUserEvent(env *claudeStreamEnvelope, emit func(Event)) {
	parentID := strings.TrimSpace(env.ParentToolUseID)
	if parentID == "" && env.IsReplay {
		if p.onUserReplay != nil && !env.fromBackgroundTask() {
			p.onUserReplay(strings.TrimSpace(env.UUID))
		}
		return
	}
	if env.Message == nil {
		return
	}
	blocks := env.Message.contentBlocks()
	if parentID != "" {
		for _, blk := range blocks {
			if blk.Type == "tool_result" && blk.IsError {
				out, _ := extractClaudeToolResultContent(blk.Content)
				if errLine := firstNonEmptyLine(out); errLine != "" {
					p.emitSubagentProgress(parentID, "工具报错："+truncateAntigravityRunes(errLine, 96), emit)
				}
			}
		}
		return
	}
	for _, blk := range blocks {
		if blk.Type != "tool_result" {
			continue
		}
		if p.activeParentTools != nil {
			delete(p.activeParentTools, blk.ToolUseID)
		}
		if p.subagentSteps != nil {
			delete(p.subagentSteps, blk.ToolUseID)
		}
		out, imgs := extractClaudeToolResultContent(blk.Content)
		if out == "" && len(imgs) == 0 && len(bytes.TrimSpace(env.ToolUseResult)) > 0 {
			out, imgs = extractClaudeToolResultContent(env.ToolUseResult)
		}
		status := "ok"
		if blk.IsError {
			status = "error"
		}
		toolName := ""
		if p.toolNames != nil {
			toolName = p.toolNames[blk.ToolUseID]
		}
		emit(Event{
			Kind:       EventToolResult,
			ToolUseID:  blk.ToolUseID,
			ToolName:   toolName,
			ToolOutput: out,
			ToolStatus: status,
			ToolImages: imgs,
		})
	}
}

func (p *claudeStreamParser) handleResultEvent(env *claudeStreamEnvelope, emit func(Event)) {
	p.flushPendingCompactionSuccess(emit)
	p.lastResultIsError = env.IsError || (env.Subtype != "" && env.Subtype != "success")
	if env.SessionID != "" && !p.emittedSessionInit {
		p.emittedSessionInit = true
		emit(Event{Kind: EventSessionInit, SessionID: env.SessionID, Model: p.model})
	}
	if env.Usage != nil {
		cacheRead := env.Usage.CacheReadInputTokens
		if cacheRead == 0 {
			cacheRead = env.Usage.CacheReadTokens
		}
		reasoning := env.Usage.ThinkingTokens
		if reasoning == 0 {
			reasoning = env.Usage.ReasoningTokens
		}
		if env.Usage.OutputTokensDetails != nil {
			if env.Usage.OutputTokensDetails.ThinkingTokens > 0 {
				reasoning = env.Usage.OutputTokensDetails.ThinkingTokens
			} else if env.Usage.OutputTokensDetails.ReasoningTokens > 0 {
				reasoning = env.Usage.OutputTokensDetails.ReasoningTokens
			}
		}
		model := p.model
		if model == "" {
			model = normalizeStreamModel(env.Model)
		}
		if model == "" && len(env.ModelUsage) > 0 {
			var candidate string
			validCount := 0
			for m := range env.ModelUsage {
				if nm := normalizeStreamModel(m); nm != "" {
					candidate = nm
					validCount++
				}
			}
			if validCount == 1 {
				model = candidate
			}
		}
		p.accInputTokens += env.Usage.InputTokens
		p.accOutputTokens += env.Usage.OutputTokens
		p.accCacheReadTokens += cacheRead
		p.accCacheWriteTokens += env.Usage.CacheCreationInputTokens
		p.accReasoningTokens += reasoning
		if env.DurationMS > p.maxDurationMS {
			p.maxDurationMS = env.DurationMS
		}
		if env.DurationAPIMS > p.maxAPIDurationMS {
			p.maxAPIDurationMS = env.DurationAPIMS
		}
		if env.TotalCost > p.maxCostUSD {
			p.maxCostUSD = env.TotalCost
		}
		emit(Event{
			Kind:             EventUsage,
			Model:            model,
			InputTokens:      p.accInputTokens,
			OutputTokens:     p.accOutputTokens,
			CacheReadTokens:  p.accCacheReadTokens,
			CacheWriteTokens: p.accCacheWriteTokens,
			ReasoningTokens:  p.accReasoningTokens,
			DurationMS:       p.maxDurationMS,
			APIDurationMS:    p.maxAPIDurationMS,
			CostUSD:          p.maxCostUSD,
		})
	}
	if p.lastResultIsError {
		msg := strings.TrimSpace(env.Result)
		if msg == "" && len(env.Errors) > 0 {
			msg = strings.Join(env.Errors, "; ")
		}
		if msg == "" && p.lastSyntheticAPIError != "" {
			msg = p.lastSyntheticAPIError
		}
		if msg == "" {
			msg = "claude execution failed"
		}
		emit(Event{Kind: EventError, Err: msg})
	}
}

func (p *claudeStreamParser) emitSubagentProgress(parentToolUseID, line string, emit func(Event)) {
	parentToolUseID = strings.TrimSpace(parentToolUseID)
	line = strings.TrimSpace(line)
	if parentToolUseID == "" || line == "" {
		return
	}
	if p.activeParentTools == nil || !p.activeParentTools[parentToolUseID] {
		return
	}
	if p.subagentSteps == nil {
		p.subagentSteps = map[string][]string{}
	}
	steps := p.subagentSteps[parentToolUseID]
	if len(steps) == 0 || steps[len(steps)-1] != line {
		steps = append(steps, line)
		if len(steps) > maxAntigravitySubagentProgressLines {
			steps = append([]string(nil), steps[len(steps)-maxAntigravitySubagentProgressLines:]...)
		}
		p.subagentSteps[parentToolUseID] = steps
	}
	toolName := ""
	if p.toolNames != nil {
		toolName = p.toolNames[parentToolUseID]
	}
	if toolName == "" {
		toolName = "Agent"
	}
	emit(Event{
		Kind:              EventToolProgress,
		ToolUseID:         parentToolUseID,
		ToolName:          toolName,
		ToolOutput:        strings.Join(steps, "\n"),
		ToolOutputReplace: true,
	})
}
