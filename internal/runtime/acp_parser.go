package runtime

import (
	"bytes"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
)

type acpPromptUsage struct {
	InputTokens         int     `json:"inputTokens"`
	OutputTokens        int     `json:"outputTokens"`
	CachedReadTokens    int     `json:"cachedReadTokens"`
	CacheReadTokens     int     `json:"cacheReadTokens"`
	CachedInputTokens   int     `json:"cachedInputTokens"`
	CachedWriteTokens   int     `json:"cachedWriteTokens"`
	CacheWriteTokens    int     `json:"cacheWriteTokens"`
	CacheCreationTokens int     `json:"cacheCreationTokens"`
	ReasoningTokens     int     `json:"reasoningTokens"`
	ThoughtTokens       int     `json:"thoughtTokens"`
	CostUSD             float64 `json:"costUsd"`
	Cost                float64 `json:"cost"`
	CostUSDTicks        int64   `json:"costUsdTicks"`
	APIDurationMS       int64   `json:"apiDurationMs"`
	DurationMS          int64   `json:"durationMs"`
}

const maxACPTurnTailBytes = 4096

type acpEventParser struct {
	emittedTools      map[string]string          // toolCallId -> toolName
	emittedKinds      map[string]string          // toolCallId -> ACP tool kind (read, edit, ...)
	emittedInputs     map[string]json.RawMessage // toolCallId -> initial rawInput
	defaultModel      string
	errorTextPrefixes []string // normalized lowercase prefixes treated as turn errors
	toolObserver      acpToolObserver
	msgImgSeq         int
	turnTextMu        sync.Mutex
	turnTail          []byte // bounded tail for extractACPExecutorError (avoids duplicating multi-MB replies)
	turnTailDrop      bool   // true when current line exceeded maxACPTurnTailBytes without a newline
	notAtLineStart    bool   // false initially (at start of turn/line)
	turnHasActivity   bool   // true once emitted prose, non-empty thinking, tool events, or images occur in this turn
	pendingWarn       []byte // buffered error candidate (trailing "⚠..." / error-prefix line or whole-turn standalone intercept)
	pendingIntercept  bool   // true when pendingWarn buffers a whole-turn standalone intercept candidate
}

// acpContent decodes the common text chunk form ({"text": "..."} or "...") directly
// without copying a json.RawMessage buffer, falling back to Raw for tool outputs/arrays.
type acpContent struct {
	text string
	raw  json.RawMessage
}

func (c *acpContent) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	switch trimmed[0] {
	case '"':
		if len(trimmed) > 12 && bytes.EqualFold(trimmed[1:12], []byte("data:image/")) {
			c.raw = append(c.raw[:0], trimmed...)
			return nil
		}
		return json.Unmarshal(trimmed, &c.text)
	case '{':
		// Fast path for agent_message_chunk / agent_thought_chunk: {"type":"text","text":"..."}
		// without nested content/image blocks.
		if !bytes.Contains(trimmed, []byte(`"image"`)) && !bytes.Contains(trimmed, []byte(`"data"`)) && !bytes.Contains(trimmed, []byte(`"content"`)) {
			var obj struct {
				Text string `json:"text"`
			}
			if json.Unmarshal(trimmed, &obj) == nil && obj.Text != "" {
				c.text = obj.Text
				return nil
			}
		}
	}
	c.raw = append(c.raw[:0], trimmed...)
	return nil
}

func (c *acpContent) extractTextAndImages() (string, []ToolImage) {
	if c.text != "" {
		return c.text, nil
	}
	if len(c.raw) == 0 {
		return "", nil
	}
	return extractToolResultTextAndImages(c.raw)
}

type acpSessionUpdate struct {
	SessionUpdate string          `json:"sessionUpdate"`
	ToolCallID    string          `json:"toolCallId"`
	Title         string          `json:"title"`
	Tool          string          `json:"tool"`
	Kind          string          `json:"kind"`
	Status        string          `json:"status"`
	Model         string          `json:"model"`
	RawInput      json.RawMessage `json:"rawInput"`
	RawOutput     json.RawMessage `json:"rawOutput"`
	Content       acpContent      `json:"content"`
	Locations     []struct {
		Path string `json:"path"`
	} `json:"locations"`
	InputTokens       int             `json:"inputTokens"`
	OutputTokens      int             `json:"outputTokens"`
	CachedReadTokens  int             `json:"cachedReadTokens"`
	CachedInputTokens int             `json:"cachedInputTokens"`
	CacheReadTokens   int             `json:"cacheReadTokens"`
	CachedWriteTokens int             `json:"cachedWriteTokens"`
	CacheWriteTokens  int             `json:"cacheWriteTokens"`
	ReasoningTokens   int             `json:"reasoningTokens"`
	ThoughtTokens     int             `json:"thoughtTokens"`
	CostUSD           float64         `json:"costUsd"`
	Cost              float64         `json:"cost"`
	APIDurationMS     int64           `json:"apiDurationMs"`
	DurationMS        int64           `json:"durationMs"`
	CompactionID      string          `json:"compactionId"`
	Summary           json.RawMessage `json:"summary"`
	SummaryPreview    string          `json:"summary_preview"`
	Error             json.RawMessage `json:"error"`
	Reason            string          `json:"reason"`
	TokensUsed        int             `json:"tokens_used"`
	TokensBefore      int             `json:"tokens_before"`
	TokensAfter       int             `json:"tokens_after"`
	ElapsedMS         int64           `json:"elapsed_ms"`
	Meta              map[string]any  `json:"_meta"`
}

func emitACPPromptResultUsage(result json.RawMessage, fallbackModel string, emit func(Event)) {
	u, model := extractACPPromptUsage(result, fallbackModel)
	if u == nil {
		return
	}
	cacheRead := firstPositiveInt(u.CacheReadTokens, u.CachedReadTokens, u.CachedInputTokens)
	cacheWrite := firstPositiveInt(u.CacheWriteTokens, u.CachedWriteTokens, u.CacheCreationTokens)
	reasoning := firstPositiveInt(u.ReasoningTokens, u.ThoughtTokens)
	cost := u.CostUSD
	if cost == 0 {
		cost = u.Cost
	}
	if cost == 0 && u.CostUSDTicks > 0 {
		cost = float64(u.CostUSDTicks) / 1e10
	}
	if u.InputTokens == 0 && u.OutputTokens == 0 && cacheRead == 0 && cacheWrite == 0 && reasoning == 0 && cost == 0 {
		return
	}
	emit(Event{
		Kind:             EventUsage,
		Model:            model,
		InputTokens:      u.InputTokens,
		OutputTokens:     u.OutputTokens,
		CacheReadTokens:  cacheRead,
		CacheWriteTokens: cacheWrite,
		ReasoningTokens:  reasoning,
		CostUSD:          cost,
		DurationMS:       u.DurationMS,
		APIDurationMS:    u.APIDurationMS,
	})
}

func extractACPPromptUsage(result json.RawMessage, fallbackModel string) (*acpPromptUsage, string) {
	var resp struct {
		Model string          `json:"model"`
		Usage *acpPromptUsage `json:"usage"`
		Meta  *struct {
			ModelID string          `json:"modelId"`
			Model   string          `json:"model"`
			Usage   *acpPromptUsage `json:"usage"`
			Quota   *struct {
				ModelUsage []struct {
					Model string `json:"model"`
				} `json:"model_usage"`
			} `json:"quota"`
			acpPromptUsage
		} `json:"_meta"`
	}
	if err := json.Unmarshal(result, &resp); err != nil {
		return nil, ""
	}
	u := resp.Usage
	if u == nil && resp.Meta != nil {
		if resp.Meta.Usage != nil {
			u = resp.Meta.Usage
		} else {
			flat := resp.Meta.acpPromptUsage
			if flat.InputTokens > 0 || flat.OutputTokens > 0 ||
				firstPositiveInt(flat.CacheReadTokens, flat.CachedReadTokens, flat.CachedInputTokens) > 0 ||
				firstPositiveInt(flat.CacheWriteTokens, flat.CachedWriteTokens, flat.CacheCreationTokens) > 0 ||
				firstPositiveInt(flat.ReasoningTokens, flat.ThoughtTokens) > 0 ||
				flat.CostUSD > 0 || flat.Cost > 0 || flat.CostUSDTicks > 0 {
				u = &flat
			}
		}
	}
	if u == nil {
		return nil, ""
	}
	model := strings.TrimSpace(resp.Model)
	if model == "" && resp.Meta != nil {
		model = strings.TrimSpace(resp.Meta.ModelID)
		if model == "" {
			model = strings.TrimSpace(resp.Meta.Model)
		}
		if model == "" && resp.Meta.Quota != nil {
			for i := len(resp.Meta.Quota.ModelUsage) - 1; i >= 0; i-- {
				if m := strings.TrimSpace(resp.Meta.Quota.ModelUsage[i].Model); m != "" {
					model = m
					break
				}
			}
		}
	}
	if model == "" {
		model = fallbackModel
	}
	return u, model
}

func firstPositiveInt(vals ...int) int {
	for _, v := range vals {
		if v > 0 {
			return v
		}
	}
	return 0
}

func (p *acpEventParser) appendAssistantText(text string) {
	if text == "" {
		return
	}
	p.turnTextMu.Lock()
	defer p.turnTextMu.Unlock()

	// extractACPExecutorError only inspects either a single short line or the final "\n⚠ ..." line.
	// Keeping the last <=4KB aligned at a newline boundary preserves exact behavior without duplicating MB-scale replies.
	if p.turnTailDrop {
		nl := strings.LastIndexByte(text, '\n')
		if nl < 0 {
			return
		}
		p.turnTailDrop = false
		text = text[nl:]
	}
	p.turnTail = append(p.turnTail, text...)
	if len(p.turnTail) <= maxACPTurnTailBytes {
		return
	}
	// Preserve trailing newlines if the last non-empty line is within the tail window.
	trimmedLen := len(p.turnTail)
	for trimmedLen > 0 && (p.turnTail[trimmedLen-1] == '\n' || p.turnTail[trimmedLen-1] == '\r') {
		trimmedLen--
	}
	searchStart := max(0, trimmedLen-maxACPTurnTailBytes)
	if nl := bytes.IndexByte(p.turnTail[searchStart:trimmedLen], '\n'); nl >= 0 {
		cut := searchStart + nl
		n := copy(p.turnTail, p.turnTail[cut:])
		p.turnTail = p.turnTail[:n]
		return
	}
	// Single unbroken line longer than maxACPTurnTailBytes: cannot match a short executor error line.
	p.turnTail = p.turnTail[:0]
	p.turnTailDrop = true
}

// handleAssistantText streams normal assistant text immediately while holding
// a trailing line-start "⚠..." candidate or a whole-turn standalone intercept
// notice until either more content arrives (flushed verbatim) or the turn
// completes (converted to an error without polluting visible reply text).
func (p *acpEventParser) handleAssistantText(text string, emit func(Event)) {
	if text == "" {
		return
	}
	var toEmit, emitNow string
	p.turnTextMu.Lock()
	if !p.turnHasActivity && (len(p.pendingWarn) == 0 || p.pendingIntercept) {
		combined := text
		if len(p.pendingWarn) > 0 {
			combined = string(p.pendingWarn) + text
		}
		if canExtendToACPStandaloneIntercept(combined) {
			p.pendingWarn = append(p.pendingWarn[:0], combined...)
			p.pendingIntercept = true
			p.turnTextMu.Unlock()
			return
		}
		if p.pendingIntercept {
			text = combined
			p.pendingWarn = p.pendingWarn[:0]
			p.pendingIntercept = false
		}
	}

	if len(p.pendingWarn) > 0 {
		hasNL := bytes.IndexByte(bytes.TrimLeft(p.pendingWarn, "\r\n"), '\n') >= 0
		canAppend := isOnlyLineBreaks(text)
		if !hasNL {
			nl := strings.IndexByte(text, '\n')
			canAppend = nl < 0 || isOnlyLineBreaks(text[nl:])
		}
		if canAppend && len(p.pendingWarn)+len(text) <= maxACPTurnTailBytes {
			combinedLine := strings.TrimRight(strings.TrimLeft(string(p.pendingWarn)+text, "\r\n"), "\r\n")
			if isACPPendingErrorLineCandidate(combinedLine, p.errorTextPrefixes) {
				p.pendingWarn = append(p.pendingWarn, text...)
				p.turnTextMu.Unlock()
				return
			}
		}
		toEmit = string(p.pendingWarn)
		p.pendingWarn = p.pendingWarn[:0]
		p.notAtLineStart = toEmit[len(toEmit)-1] != '\n'
		p.turnHasActivity = true
	}

	var hold string
	emitNow, hold = splitACPTrailingWarningChunk(text, !p.notAtLineStart, p.errorTextPrefixes)
	if hold != "" {
		p.pendingWarn = append(p.pendingWarn[:0], hold...)
		p.pendingIntercept = false
	}
	if emitNow != "" {
		p.notAtLineStart = emitNow[len(emitNow)-1] != '\n'
		p.turnHasActivity = true
	}
	p.turnTextMu.Unlock()

	if toEmit != "" {
		p.appendAssistantText(toEmit)
		emit(Event{Kind: EventTextDelta, Text: toEmit})
	}
	if emitNow != "" {
		p.appendAssistantText(emitNow)
		emit(Event{Kind: EventTextDelta, Text: emitNow})
	}
}

func (p *acpEventParser) flushPending(emit func(Event), markActivity bool) {
	p.turnTextMu.Lock()
	if markActivity {
		p.turnHasActivity = true
	}
	if len(p.pendingWarn) == 0 {
		p.turnTextMu.Unlock()
		return
	}
	pending := string(p.pendingWarn)
	p.pendingWarn = p.pendingWarn[:0]
	p.pendingIntercept = false
	p.notAtLineStart = pending[len(pending)-1] != '\n'
	p.turnHasActivity = true
	p.turnTextMu.Unlock()

	p.appendAssistantText(pending)
	if emit != nil {
		emit(Event{Kind: EventTextDelta, Text: pending})
	}
}

// finishTurn inspects any buffered error candidate at turn completion.
// If it matches an ACP executor error or standalone intercept notice, the
// candidate text is discarded (never emitted as reply prose) and the
// normalized error string is returned; otherwise any buffered text is flushed
// verbatim as EventTextDelta.
func (p *acpEventParser) finishTurn(emit func(Event)) string {
	p.turnTextMu.Lock()
	pending := ""
	wasIntercept := p.pendingIntercept
	if len(p.pendingWarn) > 0 {
		pending = string(p.pendingWarn)
		p.pendingWarn = p.pendingWarn[:0]
	}
	p.pendingIntercept = false
	p.notAtLineStart = false
	p.turnHasActivity = false
	tail := ""
	if len(p.turnTail) > 0 {
		tail = string(p.turnTail)
		p.turnTail = p.turnTail[:0]
	}
	p.turnTailDrop = false
	p.turnTextMu.Unlock()

	if pending != "" {
		var errStr string
		if wasIntercept {
			errStr = extractACPStandaloneIntercept(pending)
		} else {
			errStr = extractACPExecutorErrorWithPrefixes(pending, p.errorTextPrefixes)
		}
		if errStr != "" {
			return errStr
		}
		if emit != nil {
			emit(Event{Kind: EventTextDelta, Text: pending})
		}
		return ""
	}
	return extractACPExecutorErrorWithPrefixes(tail, p.errorTextPrefixes)
}

func (p *acpEventParser) ensureMaps() {
	if p.emittedTools == nil {
		p.emittedTools = map[string]string{}
	}
	if p.emittedKinds == nil {
		p.emittedKinds = map[string]string{}
	}
	if p.emittedInputs == nil {
		p.emittedInputs = map[string]json.RawMessage{}
	}
}

func (p *acpEventParser) HandleUpdate(params json.RawMessage, wantSessionID string, emit func(Event)) {
	var outer struct {
		SessionID      string            `json:"sessionId"`
		SessionIDSnake string            `json:"session_id"`
		Update         *acpSessionUpdate `json:"update"`
		acpSessionUpdate
	}
	if err := json.Unmarshal(params, &outer); err != nil {
		return
	}
	sid := firstNonEmptyStr(outer.SessionID, outer.SessionIDSnake)
	if wantSessionID != "" && sid != "" && sid != wantSessionID {
		return
	}

	u := outer.Update
	if u == nil {
		u = &outer.acpSessionUpdate
	}
	if u.SessionUpdate == "" {
		return
	}

	switch u.SessionUpdate {
	case "agent_message_chunk":
		text, imgs := u.Content.extractTextAndImages()
		if text != "" {
			p.handleAssistantText(text, emit)
		}
		if len(imgs) > 0 {
			p.flushPending(emit, true)
			p.msgImgSeq++
			emit(Event{
				Kind:       EventToolResult,
				ToolUseID:  fmt.Sprintf("acp-msg-img-%d", p.msgImgSeq),
				ToolName:   "image",
				ToolStatus: "ok",
				ToolImages: imgs,
				ReplyImage: true,
			})
		}
	case "agent_thought_chunk":
		if text, _ := u.Content.extractTextAndImages(); text != "" {
			p.flushPending(emit, strings.TrimSpace(text) != "")
			emit(Event{Kind: EventThinkingDelta, Text: text})
		}
	case "tool_call":
		p.flushPending(emit, true)
		p.handleToolCall(u, emit)
	case "tool_call_update":
		p.flushPending(emit, true)
		p.handleToolCallUpdate(u, emit)
	case "usage_update":
		p.handleUsageUpdate(u, emit)
	case "compaction_update":
		p.flushPending(emit, true)
		p.handleCompactionUpdate(u, emit)
	case "compaction_summary_chunk":
		p.flushPending(emit, true)
		p.handleCompactionSummaryChunk(u, emit)
	case "session_info_update":
		if u.Meta != nil {
			if raw, ok := u.Meta["opencode/compaction"]; ok {
				p.flushPending(emit, true)
				p.handleOpenCodeMetaCompaction(raw, emit)
			}
		}
	case "auto_compact_started", "auto_compact_completed", "auto_compact_failed", "auto_compact_cancelled":
		p.flushPending(emit, true)
		p.handleGrokAutoCompact(u, emit)
	}
}

func (p *acpEventParser) handleToolCall(u *acpSessionUpdate, emit func(Event)) {
	p.ensureMaps()
	name := firstNonEmptyStr(u.Title, u.Tool, u.Kind)
	if name == "" {
		name = "tool"
	}
	toolInput := compactJSONOrEmpty(u.RawInput)
	if u.ToolCallID != "" {
		p.emittedTools[u.ToolCallID] = name
		if k := strings.ToLower(strings.TrimSpace(u.Kind)); k != "" {
			p.emittedKinds[u.ToolCallID] = k
		}
		if toolInput != "" {
			p.emittedInputs[u.ToolCallID] = append(json.RawMessage(nil), u.RawInput...)
		}
	}
	if p.toolObserver != nil {
		p.toolObserver.OnToolUse(u.ToolCallID, name, toolInput)
	}
	emit(Event{
		Kind:      EventToolUse,
		ToolUseID: u.ToolCallID,
		ToolName:  name,
		ToolInput: toolInput,
	})
}

func (p *acpEventParser) resolveUpdateToolInput(u *acpSessionUpdate) string {
	if in := compactJSONOrEmpty(u.RawInput); in != "" {
		if u.ToolCallID != "" {
			p.emittedInputs[u.ToolCallID] = append(json.RawMessage(nil), u.RawInput...)
		}
		return in
	}
	if u.ToolCallID != "" && len(p.emittedInputs[u.ToolCallID]) == 0 {
		if title := strings.TrimSpace(u.Title); title != "" && p.emittedTools[u.ToolCallID] != "" && title != p.emittedTools[u.ToolCallID] {
			return title
		}
	}
	return ""
}

func (p *acpEventParser) handleToolCallUpdate(u *acpSessionUpdate, emit func(Event)) {
	p.ensureMaps()
	name := strings.TrimSpace(u.Title)
	if name == "" && u.ToolCallID != "" {
		name = p.emittedTools[u.ToolCallID]
	}
	if u.ToolCallID != "" {
		if k := strings.ToLower(strings.TrimSpace(u.Kind)); k != "" {
			p.emittedKinds[u.ToolCallID] = k
		}
	}
	emittedNewUse := false
	lateInput := ""
	if u.ToolCallID != "" && p.emittedTools[u.ToolCallID] == "" {
		if name == "" {
			name = "tool"
		}
		p.emittedTools[u.ToolCallID] = name
		emittedNewUse = true
		toolInput := compactJSONOrEmpty(u.RawInput)
		if toolInput != "" {
			p.emittedInputs[u.ToolCallID] = append(json.RawMessage(nil), u.RawInput...)
		}
		if p.toolObserver != nil {
			p.toolObserver.OnToolUse(u.ToolCallID, name, toolInput)
		}
		emit(Event{
			Kind:      EventToolUse,
			ToolUseID: u.ToolCallID,
			ToolName:  name,
			ToolInput: toolInput,
		})
	} else {
		lateInput = p.resolveUpdateToolInput(u)
	}
	st := strings.ToLower(strings.TrimSpace(u.Status))
	if st == "completed" || st == "failed" || st == "error" {
		p.emitToolCallResult(u, name, st, lateInput, emit)
		return
	}
	out, _ := u.Content.extractTextAndImages()
	if out == "" && len(u.RawOutput) > 0 {
		out, _ = extractToolResultTextAndImages(u.RawOutput)
		if out == "" {
			out = compactJSONOrEmpty(u.RawOutput)
		}
	}
	if out != "" || lateInput != "" || !emittedNewUse {
		emit(Event{
			Kind:              EventToolProgress,
			ToolUseID:         u.ToolCallID,
			ToolName:          name,
			ToolInput:         lateInput,
			ToolOutput:        out,
			ToolOutputReplace: true,
		})
	}
}

func (p *acpEventParser) emitToolCallResult(u *acpSessionUpdate, name, st, lateInput string, emit func(Event)) {
	toolStatus := "ok"
	if st == "failed" || st == "error" {
		toolStatus = "error"
	}
	out, imgs := u.Content.extractTextAndImages()
	if len(u.RawOutput) > 0 {
		rawOut, rawImgs := extractToolResultTextAndImages(u.RawOutput)
		if out == "" {
			out = rawOut
		}
		if len(imgs) == 0 && len(rawImgs) > 0 {
			imgs = rawImgs
		}
	}
	if toolStatus == "ok" && len(imgs) == 0 {
		if img := p.resolveReadToolImage(u); img != nil {
			imgs = append(imgs, *img)
		}
	}
	if out == "" && len(imgs) == 0 {
		out = compactJSONOrEmpty(u.RawOutput)
	}
	if p.toolObserver != nil && p.toolObserver.InterceptToolResult(u.ToolCallID, name, toolStatus, out) {
		return
	}
	emit(Event{
		Kind:       EventToolResult,
		ToolUseID:  u.ToolCallID,
		ToolName:   name,
		ToolInput:  lateInput,
		ToolOutput: out,
		ToolStatus: toolStatus,
		ToolImages: imgs,
	})
}

func (p *acpEventParser) resolveReadToolImage(u *acpSessionUpdate) *ToolImage {
	kind := strings.ToLower(strings.TrimSpace(u.Kind))
	if kind == "" && u.ToolCallID != "" {
		kind = p.emittedKinds[u.ToolCallID]
	}
	if kind != "read" {
		return nil
	}
	rawIn := u.RawInput
	if len(bytes.TrimSpace(rawIn)) == 0 && u.ToolCallID != "" {
		rawIn = p.emittedInputs[u.ToolCallID]
	}
	imgPath := extractImagePathFromRawInput(rawIn)
	if imgPath == "" {
		for _, loc := range u.Locations {
			if isImageFilePath(loc.Path) {
				imgPath = strings.TrimSpace(loc.Path)
				break
			}
		}
	}
	if imgPath == "" {
		return nil
	}
	return &ToolImage{
		Path: imgPath,
		Name: filepath.Base(imgPath),
	}
}

func (p *acpEventParser) handleUsageUpdate(u *acpSessionUpdate, emit func(Event)) {
	// Skip subagent-scoped duplicate usage frames when parent context is reported separately.
	if u.Meta != nil {
		if _, isSub := u.Meta["cognition.ai/subagent_context"]; isSub {
			return
		}
	}
	inTok := u.InputTokens
	outTok := u.OutputTokens
	cacheRead := firstPositiveInt(u.CacheReadTokens, u.CachedReadTokens, u.CachedInputTokens)
	cacheWrite := firstPositiveInt(u.CacheWriteTokens, u.CachedWriteTokens)
	reasoning := firstPositiveInt(u.ReasoningTokens, u.ThoughtTokens)
	durMS := u.DurationMS
	apiDurMS := u.APIDurationMS

	// Antigravity ACP nests per-turn token counters under `_meta.antigravity.turnUsage`,
	// while top-level `used`/`size` report context window occupancy (not consumed inputTokens).
	if turnMeta := acpNestedMetaMap(u.Meta, "antigravity", "turnUsage"); turnMeta != nil {
		inTok = firstPositiveInt(inTok, acpMetaInt(turnMeta, "inputTokens"))
		outTok = firstPositiveInt(outTok, acpMetaInt(turnMeta, "outputTokens"))
		cacheRead = firstPositiveInt(cacheRead, acpMetaInt(turnMeta, "cacheReadTokens", "cachedReadTokens", "cachedInputTokens"))
		cacheWrite = firstPositiveInt(cacheWrite, acpMetaInt(turnMeta, "cacheWriteTokens", "cachedWriteTokens"))
		reasoning = firstPositiveInt(reasoning, acpMetaInt(turnMeta, "reasoningTokens", "thoughtTokens"))
		durMS = firstPositiveInt64(durMS, acpMetaInt64(turnMeta, "durationMs"))
		apiDurMS = firstPositiveInt64(apiDurMS, acpMetaInt64(turnMeta, "apiDurationMs"))
	}
	if u.Meta != nil {
		inTok = firstPositiveInt(inTok, acpMetaInt(u.Meta, "cognition.ai/inputTokens", "inputTokens"))
		outTok = firstPositiveInt(outTok, acpMetaInt(u.Meta, "cognition.ai/outputTokens", "outputTokens"))
		cacheRead = firstPositiveInt(cacheRead, acpMetaInt(u.Meta, "cognition.ai/cacheReadTokens", "cognition.ai/cachedReadTokens", "cacheReadTokens", "cachedReadTokens", "cachedInputTokens"))
		cacheWrite = firstPositiveInt(cacheWrite, acpMetaInt(u.Meta, "cognition.ai/cacheWriteTokens", "cognition.ai/cachedWriteTokens", "cacheWriteTokens", "cachedWriteTokens"))
		reasoning = firstPositiveInt(reasoning, acpMetaInt(u.Meta, "cognition.ai/reasoningTokens", "reasoningTokens", "thoughtTokens"))
		durMS = firstPositiveInt64(durMS, acpMetaInt64(u.Meta, "cognition.ai/durationMs", "durationMs"))
		apiDurMS = firstPositiveInt64(apiDurMS, acpMetaInt64(u.Meta, "cognition.ai/apiDurationMs", "apiDurationMs"))
	}
	cost := u.CostUSD
	if cost == 0 {
		cost = u.Cost
	}
	if inTok == 0 && outTok == 0 && cacheRead == 0 && cacheWrite == 0 && reasoning == 0 && cost == 0 {
		return
	}
	model := strings.TrimSpace(u.Model)
	if model == "" {
		model = p.defaultModel
	}
	emit(Event{
		Kind:             EventUsage,
		Model:            model,
		InputTokens:      inTok,
		OutputTokens:     outTok,
		CacheReadTokens:  cacheRead,
		CacheWriteTokens: cacheWrite,
		ReasoningTokens:  reasoning,
		CostUSD:          cost,
		DurationMS:       durMS,
		APIDurationMS:    apiDurMS,
	})
}

func acpNestedMetaMap(meta map[string]any, path ...string) map[string]any {
	cur := meta
	for _, key := range path {
		if cur == nil {
			return nil
		}
		next, ok := cur[key].(map[string]any)
		if !ok {
			return nil
		}
		cur = next
	}
	return cur
}

func acpMetaInt(meta map[string]any, keys ...string) int {
	for _, k := range keys {
		if v, ok := meta[k]; ok {
			if f, ok := v.(float64); ok && f > 0 {
				return int(f)
			}
		}
	}
	return 0
}

func acpMetaInt64(meta map[string]any, keys ...string) int64 {
	for _, k := range keys {
		if v, ok := meta[k]; ok {
			if f, ok := v.(float64); ok && f > 0 {
				return int64(f)
			}
		}
	}
	return 0
}

func firstPositiveInt64(vals ...int64) int64 {
	for _, v := range vals {
		if v > 0 {
			return v
		}
	}
	return 0
}

func compactJSONOrEmpty(raw json.RawMessage) string {
	s := strings.TrimSpace(string(raw))
	if s == "" || s == "null" || s == "{}" {
		return ""
	}
	var str string
	if json.Unmarshal(raw, &str) == nil {
		return str
	}
	return s
}
