package runtime

import (
	"bytes"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
)

const maxACPTurnTailBytes = 4096

type acpEventParser struct {
	emittedTools       map[string]string          // toolCallId -> toolName
	emittedKinds       map[string]string          // toolCallId -> ACP tool kind (read, edit, ...)
	emittedInputs      map[string]json.RawMessage // toolCallId -> initial rawInput
	defaultModel       string
	errorTextPrefixes  []string // normalized lowercase prefixes treated as turn errors
	toolObserver       acpToolObserver
	msgImgSeq          int
	turnTextMu         sync.Mutex
	turnTail           []byte // bounded tail for extractACPExecutorError (avoids duplicating multi-MB replies)
	turnTailDrop       bool   // true when current line exceeded maxACPTurnTailBytes without a newline
	notAtLineStart     bool   // false initially (at start of turn/line)
	turnHasActivity    bool   // true once emitted prose, non-empty thinking, tool events, or images occur in this turn
	pendingWarn        []byte // buffered error candidate (trailing "⚠..." / error-prefix line or whole-turn standalone intercept)
	pendingIntercept   bool   // true when pendingWarn buffers a whole-turn standalone intercept candidate
	pendingRetryErr    bool   // true once consecutive errorTextPrefixes frames proved an in-flight CLI retry loop
	errorPrefixRetries int    // attempt counter for consecutive errorTextPrefixes retry frames
	updateEnv          acpUpdateEnvelope
	updateInner        acpSessionUpdate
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
	RawInput      json.RawMessage `json:"rawInput"`
	RawOutput     json.RawMessage `json:"rawOutput"`
	Content       acpContent      `json:"content"`
	Locations     []struct {
		Path string `json:"path"`
	} `json:"locations"`
}

type acpUpdateEnvelope struct {
	SessionID      string            `json:"sessionId"`
	SessionIDSnake string            `json:"session_id"`
	Update         *acpSessionUpdate `json:"update"`
}

type acpSessionInfoUpdate struct {
	Meta map[string]any `json:"_meta"`
}

func decodeACPUpdateBody[T any](params json.RawMessage, hasNested bool) (T, bool) {
	if hasNested {
		var env struct {
			Update T `json:"update"`
		}
		if json.Unmarshal(params, &env) != nil {
			var zero T
			return zero, false
		}
		return env.Update, true
	}
	var flat T
	if json.Unmarshal(params, &flat) != nil {
		var zero T
		return zero, false
	}
	return flat, true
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
		if handled, retryEv := p.consumePendingExtraErrorLocked(text); handled {
			p.turnTextMu.Unlock()
			if retryEv != nil && emit != nil {
				emit(*retryEv)
			}
			return
		}
		if p.pendingRetryErr {
			p.clearPendingRetryLocked()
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
	if p.pendingRetryErr {
		p.clearPendingRetryLocked()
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
	p.pendingRetryErr = false
	p.errorPrefixRetries = 0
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

func (p *acpEventParser) clearPendingRetryLocked() {
	p.pendingWarn = p.pendingWarn[:0]
	p.pendingIntercept = false
	p.pendingRetryErr = false
	p.errorPrefixRetries = 0
}

func (p *acpEventParser) consumePendingExtraErrorLocked(text string) (bool, *Event) {
	pendingBody, isExtra := stripACPExtraErrorPrefix(strings.TrimSpace(string(p.pendingWarn)), p.errorTextPrefixes)
	if !isExtra {
		return false, nil
	}
	incoming := strings.TrimSpace(text)
	if matchesACPExtraErrorPrefix(incoming, p.errorTextPrefixes) {
		held := text
		if len(held) > maxACPTurnTailBytes {
			held = held[:maxACPTurnTailBytes]
		}
		p.pendingWarn = append(p.pendingWarn[:0], held...)
		p.pendingIntercept = false
		p.pendingRetryErr = true
		if p.errorPrefixRetries < 2 {
			p.errorPrefixRetries = 2
		} else {
			p.errorPrefixRetries++
		}
		return true, &Event{
			Kind:         EventRetry,
			RetryPhase:   "start",
			RetryAttempt: p.errorPrefixRetries,
			Err:          incoming,
		}
	}
	if incoming != "" && pendingBody != "" && incoming == pendingBody {
		return true, nil
	}
	return false, nil
}

// peekPendingError extracts a matched buffered error without mutating parser
// state or flushing normal prose, used when a turn is canceled (e.g. stall timeout).
func (p *acpEventParser) peekPendingError() string {
	p.turnTextMu.Lock()
	pending := string(p.pendingWarn)
	wasIntercept := p.pendingIntercept
	p.turnTextMu.Unlock()
	if pending == "" {
		return ""
	}
	if wasIntercept {
		return extractACPStandaloneIntercept(pending)
	}
	return extractACPExecutorErrorWithPrefixes(pending, p.errorTextPrefixes)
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
	p.updateInner = acpSessionUpdate{}
	p.updateEnv = acpUpdateEnvelope{Update: &p.updateInner}
	if err := json.Unmarshal(params, &p.updateEnv); err != nil {
		return
	}
	sid := firstNonEmptyStr(p.updateEnv.SessionID, p.updateEnv.SessionIDSnake)
	if wantSessionID != "" && sid != "" && sid != wantSessionID {
		return
	}

	hasNested := p.updateEnv.Update != nil && p.updateEnv.Update.SessionUpdate != ""
	u := &p.updateInner
	if !hasNested {
		p.updateInner = acpSessionUpdate{}
		if err := json.Unmarshal(params, u); err != nil || u.SessionUpdate == "" {
			return
		}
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
		if usage, ok := decodeACPUpdateBody[acpUsageUpdate](params, hasNested); ok {
			p.handleUsageUpdate(&usage, emit)
		}
	case "compaction_update":
		p.flushPending(emit, true)
		if comp, ok := decodeACPUpdateBody[acpCompactionUpdate](params, hasNested); ok {
			p.handleCompactionUpdate(&comp, emit)
		}
	case "compaction_summary_chunk":
		p.flushPending(emit, true)
		p.handleCompactionSummaryChunk(u, emit)
	case "session_info_update":
		if info, ok := decodeACPUpdateBody[acpSessionInfoUpdate](params, hasNested); ok && info.Meta != nil {
			if raw, ok := info.Meta["opencode/compaction"]; ok {
				p.flushPending(emit, true)
				p.handleOpenCodeMetaCompaction(raw, emit)
			}
		}
	case "auto_compact_started", "auto_compact_completed", "auto_compact_failed", "auto_compact_cancelled":
		p.flushPending(emit, true)
		if comp, ok := decodeACPUpdateBody[acpCompactionUpdate](params, hasNested); ok {
			p.handleGrokAutoCompact(u.SessionUpdate, &comp, emit)
		}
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
