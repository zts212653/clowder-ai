package runtime

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"strings"
	"sync"
)

type piEventParser struct {
	pendingErr       string
	streamedText     string
	streamedThinking string
	expectSettled    bool
	compacting       bool
	modelMu          sync.RWMutex
	model            string
	accIn            int
	accOut           int
	accCacheRead     int
	accCacheWrite    int
	accCost          float64
}

type piAssistantMessage struct {
	Role         string `json:"role"`
	Model        string `json:"model"`
	StopReason   string `json:"stopReason"`
	ErrorMessage string `json:"errorMessage"`
	Content      []struct {
		Type     string `json:"type"`
		Text     string `json:"text"`
		Thinking string `json:"thinking"`
	} `json:"content"`
	Usage *struct {
		Input      int `json:"input"`
		Output     int `json:"output"`
		CacheRead  int `json:"cacheRead"`
		CacheWrite int `json:"cacheWrite"`
		Cost       *struct {
			Total float64 `json:"total"`
		} `json:"cost"`
	} `json:"usage"`
}

type piEventEnvelope struct {
	Type                  string          `json:"type"`
	Reason                string          `json:"reason"`
	WillRetry             *bool           `json:"willRetry"`
	ToolCallID            string          `json:"toolCallId"`
	ToolName              string          `json:"toolName"`
	Args                  json.RawMessage `json:"args"`
	PartialResult         json.RawMessage `json:"partialResult"`
	Result                json.RawMessage `json:"result"`
	IsError               bool            `json:"isError"`
	Aborted               bool            `json:"aborted"`
	Attempt               int             `json:"attempt"`
	MaxAttempts           int             `json:"maxAttempts"`
	DelayMS               int64           `json:"delayMs"`
	Success               bool            `json:"success"`
	ErrorMessage          string          `json:"errorMessage"`
	FinalError            string          `json:"finalError"`
	AssistantMessageEvent *struct {
		Type  string `json:"type"`
		Delta string `json:"delta"`
	} `json:"assistantMessageEvent"`
	Message *piAssistantMessage `json:"message"`
}

func (p *piEventParser) setModel(m string) {
	p.modelMu.Lock()
	p.model = m
	p.modelMu.Unlock()
}

func (p *piEventParser) getModel() string {
	p.modelMu.RLock()
	defer p.modelMu.RUnlock()
	return p.model
}

func (p *piEventParser) FlushPendingError() string {
	msg := p.pendingErr
	p.pendingErr = ""
	return msg
}

// HandleEvent maps one Pi JSONL RPC event into normalized Events.
// Returns true when the turn has settled (`agent_end` or `agent_settled`).
func (p *piEventParser) HandleEvent(line []byte, emit func(Event)) bool {
	var env piEventEnvelope
	if err := json.Unmarshal(line, &env); err != nil {
		return false
	}

	switch env.Type {
	case "message_start":
		if env.Message != nil && env.Message.Role == "assistant" {
			p.streamedText = ""
			p.streamedThinking = ""
		}

	case "message_update":
		if env.AssistantMessageEvent == nil || env.AssistantMessageEvent.Delta == "" {
			return false
		}
		switch env.AssistantMessageEvent.Type {
		case "text_delta":
			p.streamedText += env.AssistantMessageEvent.Delta
			emit(Event{Kind: EventTextDelta, Text: env.AssistantMessageEvent.Delta})
		case "thinking_delta":
			p.streamedThinking += env.AssistantMessageEvent.Delta
			emit(Event{Kind: EventThinkingDelta, Text: env.AssistantMessageEvent.Delta})
		}

	case "message_end":
		p.handleMessageEnd(env.Message, emit)

	case "tool_execution_start", "tool_execution_update", "tool_execution_end":
		p.handleToolEvent(&env, emit)

	case "auto_retry_start", "auto_retry_end":
		p.handleRetryEvent(&env, emit)

	case "compaction_start", "compaction_end":
		p.handleCompactionEvent(&env, emit)

	case "agent_end":
		if p.expectSettled || p.compacting || (env.WillRetry != nil && *env.WillRetry) {
			return false
		}
		fallthrough
	case "agent_settled":
		if msg := p.FlushPendingError(); msg != "" {
			emit(Event{Kind: EventError, Err: msg})
		}
		return true
	}

	return false
}

func (p *piEventParser) handleMessageEnd(msg *piAssistantMessage, emit func(Event)) {
	if msg == nil || msg.Role != "assistant" {
		return
	}
	if m := strings.TrimSpace(msg.Model); m != "" && m != "unknown" {
		p.setModel(m)
	}
	if msg.Usage != nil {
		u := msg.Usage
		var cost float64
		if u.Cost != nil {
			cost = u.Cost.Total
		}
		if u.Input > 0 || u.Output > 0 || u.CacheRead > 0 || u.CacheWrite > 0 || cost > 0 {
			p.accIn += u.Input
			p.accOut += u.Output
			p.accCacheRead += u.CacheRead
			p.accCacheWrite += u.CacheWrite
			p.accCost += cost
			emit(Event{
				Kind:             EventUsage,
				Model:            p.getModel(),
				InputTokens:      p.accIn,
				OutputTokens:     p.accOut,
				CacheReadTokens:  p.accCacheRead,
				CacheWriteTokens: p.accCacheWrite,
				CostUSD:          p.accCost,
			})
		}
	}
	if msg.StopReason == "error" || msg.StopReason == "aborted" {
		errMsg := strings.TrimSpace(msg.ErrorMessage)
		if errMsg == "" {
			errMsg = "Pi 执行失败 (" + msg.StopReason + ")"
		}
		p.pendingErr = errMsg
		return
	}
	p.pendingErr = ""

	// Flush any final text/thinking not already streamed via deltas.
	var fullText, fullThinking strings.Builder
	for _, blk := range msg.Content {
		switch blk.Type {
		case "text":
			fullText.WriteString(blk.Text)
		case "thinking":
			if blk.Thinking != "" {
				fullThinking.WriteString(blk.Thinking)
			} else {
				fullThinking.WriteString(blk.Text)
			}
		}
	}
	emitUnstreamedDelta(fullThinking.String(), p.streamedThinking, EventThinkingDelta, emit)
	emitUnstreamedDelta(fullText.String(), p.streamedText, EventTextDelta, emit)
	if strings.EqualFold(strings.TrimSpace(msg.StopReason), "length") {
		p.pendingErr = "模型输出达到单次上限被截断 (stopReason=length)"
	}
}

func emitUnstreamedDelta(full, streamed string, kind EventKind, emit func(Event)) {
	if full == "" {
		return
	}
	if strings.HasPrefix(full, streamed) {
		if rem := full[len(streamed):]; rem != "" {
			emit(Event{Kind: kind, Text: rem})
		}
	} else if strings.TrimSpace(streamed) == "" {
		emit(Event{Kind: kind, Text: full})
	}
}

func (p *piEventParser) handleToolEvent(env *piEventEnvelope, emit func(Event)) {
	switch env.Type {
	case "tool_execution_start":
		name := strings.TrimSpace(env.ToolName)
		if name == "" {
			name = "tool"
		}
		emit(Event{
			Kind:      EventToolUse,
			ToolUseID: env.ToolCallID,
			ToolName:  name,
			ToolInput: compactJSONOrEmpty(env.Args),
		})

	case "tool_execution_update":
		rawPartial := env.PartialResult
		if len(bytes.TrimSpace(rawPartial)) == 0 {
			rawPartial = env.Result
		}
		out, _ := extractToolResultTextAndImages(rawPartial)
		if out == "" {
			out = compactJSONOrEmpty(rawPartial)
		}
		emit(Event{
			Kind:              EventToolProgress,
			ToolUseID:         env.ToolCallID,
			ToolName:          strings.TrimSpace(env.ToolName),
			ToolOutput:        out,
			ToolOutputReplace: true,
		})

	case "tool_execution_end":
		status := "ok"
		if env.IsError {
			status = "error"
		}
		out, imgs := extractToolResultTextAndImages(env.Result)
		if out == "" && len(imgs) == 0 {
			out = compactJSONOrEmpty(env.Result)
		}
		emit(Event{
			Kind:       EventToolResult,
			ToolUseID:  env.ToolCallID,
			ToolName:   env.ToolName,
			ToolOutput: out,
			ToolStatus: status,
			ToolImages: imgs,
		})
	}
}

func (p *piEventParser) handleRetryEvent(env *piEventEnvelope, emit func(Event)) {
	if env.Type == "auto_retry_start" {
		emit(Event{
			Kind:             EventRetry,
			RetryPhase:       "start",
			RetryAttempt:     env.Attempt,
			RetryMaxAttempts: env.MaxAttempts,
			RetryDelayMS:     env.DelayMS,
			Err:              strings.TrimSpace(env.ErrorMessage),
		})
		return
	}
	errMsg := strings.TrimSpace(env.FinalError)
	if errMsg == "" {
		errMsg = strings.TrimSpace(env.ErrorMessage)
	}
	if env.Success {
		p.pendingErr = ""
	} else if errMsg != "" {
		p.pendingErr = errMsg
	}
	emit(Event{
		Kind:         EventRetry,
		RetryPhase:   "end",
		RetryAttempt: env.Attempt,
		RetrySuccess: env.Success,
		Err:          errMsg,
	})
}

func (p *piEventParser) handleCompactionEvent(env *piEventEnvelope, emit func(Event)) {
	reason := strings.TrimSpace(env.Reason)
	if env.Type == "compaction_start" {
		p.compacting = true
		emit(Event{
			Kind:              EventCompaction,
			CompactionPhase:   "start",
			CompactionTrigger: reason,
		})
		return
	}
	p.compacting = false
	var res struct {
		Summary              string `json:"summary"`
		TokensBefore         int    `json:"tokensBefore"`
		EstimatedTokensAfter int    `json:"estimatedTokensAfter"`
	}
	if len(bytes.TrimSpace(env.Result)) > 0 {
		_ = json.Unmarshal(env.Result, &res)
	}
	errMsg := strings.TrimSpace(env.ErrorMessage)
	ok := !env.Aborted && errMsg == ""
	if env.Aborted && errMsg == "" {
		errMsg = "压缩已取消"
	}
	if ok && env.WillRetry != nil && *env.WillRetry {
		p.pendingErr = ""
	}
	emit(Event{
		Kind:                   EventCompaction,
		CompactionPhase:        "end",
		CompactionTrigger:      reason,
		CompactionTokensBefore: res.TokensBefore,
		CompactionTokensAfter:  res.EstimatedTokensAfter,
		CompactionSuccess:      ok,
		Text:                   strings.TrimSpace(res.Summary),
		Err:                    errMsg,
	})
}

// probePiModels queries `pi --mode rpc --no-session` for its live model catalog,
// active default model, and supported thinking effort levels.
func probePiModels(ctx context.Context, binPath string) (probedModelsResult, bool) {
	tctx, cancel := context.WithTimeout(ctx, modelProbeTimeout)
	defer cancel()

	cwd, cleanupDir, err := newProbeWorkDir()
	if err != nil {
		return probedModelsResult{}, false
	}
	defer cleanupDir()

	cmd, cleanup := startProbeCmd(tctx, binPath, "--mode", "rpc", "--no-session")
	cmd.Dir = cwd
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return probedModelsResult{}, false
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return probedModelsResult{}, false
	}
	cmd.Stderr = nil

	if err := cmd.Start(); err != nil {
		return probedModelsResult{}, false
	}
	defer cleanup()

	reqs := []string{
		`{"id":"1","type":"get_state"}`,
		`{"id":"2","type":"get_available_models"}`,
		`{"id":"3","type":"get_available_thinking_levels"}`,
	}
	if _, err := io.WriteString(stdin, strings.Join(reqs, "\n")+"\n"); err != nil {
		return probedModelsResult{}, false
	}

	lineCh := make(chan []byte, 16)
	go func() {
		defer close(lineCh)
		scanner := bufio.NewScanner(stdout)
		scanner.Buffer(make([]byte, 64*1024), 8*1024*1024)
		for scanner.Scan() {
			cp := append([]byte(nil), scanner.Bytes()...)
			select {
			case lineCh <- cp:
			case <-tctx.Done():
				return
			}
		}
	}()

	responses := map[string]json.RawMessage{}
	for len(responses) < 3 {
		select {
		case <-tctx.Done():
			goto done
		case line, ok := <-lineCh:
			if !ok {
				goto done
			}
			var env struct {
				ID      string          `json:"id"`
				Type    string          `json:"type"`
				Success bool            `json:"success"`
				Data    json.RawMessage `json:"data"`
			}
			if json.Unmarshal(bytes.TrimSpace(line), &env) != nil || env.Type != "response" || env.ID == "" {
				continue
			}
			if env.Success {
				responses[env.ID] = env.Data
			} else {
				responses[env.ID] = nil
			}
		}
	}
done:
	_ = stdin.Close()
	return parsePiProbeResponses(responses["1"], responses["2"], responses["3"])
}

func parsePiProbeResponses(stateRaw, modelsRaw, thinkingRaw json.RawMessage) (probedModelsResult, bool) {
	var state struct {
		ThinkingLevel string `json:"thinkingLevel"`
		Model         *struct {
			Provider string `json:"provider"`
			ID       string `json:"id"`
			Name     string `json:"name"`
		} `json:"model"`
	}
	_ = json.Unmarshal(stateRaw, &state)

	var thinking struct {
		Levels []string `json:"levels"`
	}
	_ = json.Unmarshal(thinkingRaw, &thinking)
	efforts := normalizeEffortLevels(thinking.Levels)

	var catalog struct {
		Models []struct {
			Provider  string `json:"provider"`
			ID        string `json:"id"`
			Name      string `json:"name"`
			Reasoning bool   `json:"reasoning"`
		} `json:"models"`
	}
	_ = json.Unmarshal(modelsRaw, &catalog)

	defaultID := ""
	defaultLabel := ""
	if state.Model != nil && state.Model.Provider != "" && state.Model.ID != "" &&
		!strings.EqualFold(state.Model.Provider, "unknown") && !strings.EqualFold(state.Model.ID, "unknown") {
		defaultID = state.Model.Provider + "/" + state.Model.ID
		defaultLabel = strings.TrimSpace(state.Model.Name)
		if defaultLabel == "" {
			defaultLabel = defaultID
		}
	}

	var res probedModelsResult
	res.DefaultModel = defaultID
	res.DefaultModelLabel = defaultLabel
	res.DefaultEffortLevels = efforts
	res.DefaultEffort = strings.TrimSpace(state.ThinkingLevel)

	seen := map[string]bool{}
	for _, m := range catalog.Models {
		prov := strings.TrimSpace(m.Provider)
		mid := strings.TrimSpace(m.ID)
		if prov == "" || mid == "" || strings.EqualFold(prov, "unknown") || strings.EqualFold(mid, "unknown") {
			continue
		}
		fullID := prov + "/" + mid
		if seen[fullID] {
			continue
		}
		seen[fullID] = true
		label := strings.TrimSpace(m.Name)
		if label == "" {
			label = fullID
		}
		var optEfforts []string
		if m.Reasoning && len(efforts) > 0 {
			optEfforts = append([]string{}, efforts...)
		}
		res.Options = append(res.Options, ModelOption{
			ID:            fullID,
			Label:         label,
			Group:         prov,
			IsDefault:     defaultID != "" && fullID == defaultID,
			EffortLevels:  optEfforts,
			DefaultEffort: res.DefaultEffort,
		})
	}

	if len(res.Options) == 0 && defaultID != "" {
		res.Options = append(res.Options, ModelOption{
			ID:            defaultID,
			Label:         defaultLabel,
			IsDefault:     true,
			EffortLevels:  append([]string{}, efforts...),
			DefaultEffort: res.DefaultEffort,
		})
	}
	if len(res.Options) == 0 {
		return probedModelsResult{}, false
	}
	return res, true
}
