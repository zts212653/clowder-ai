package runtime

import (
	"encoding/json"
	"strings"
)

type codeartsTurnTranslator struct {
	sessionID          string
	modelID            string
	emit               func(Event)
	onPermission       func(permID, sessID string)
	userMessageIDs     map[string]bool
	partTypes          map[string]string
	partLengths        map[string]int
	emittedToolStart   map[string]bool
	emittedToolEnd     map[string]bool
	assistantErr       string
	sawActivity        bool
	hasAssistantOutput bool
	pendingIdle        bool
	finished           bool
	finalErr           string
}

func newCodeArtsTurnTranslator(sessionID, modelID string, emit func(Event), onPerm func(string, string)) *codeartsTurnTranslator {
	return &codeartsTurnTranslator{
		sessionID:        sessionID,
		modelID:          strings.TrimSpace(modelID),
		emit:             emit,
		onPermission:     onPerm,
		userMessageIDs:   map[string]bool{},
		partTypes:        map[string]string{},
		partLengths:      map[string]int{},
		emittedToolStart: map[string]bool{},
		emittedToolEnd:   map[string]bool{},
	}
}

func (t *codeartsTurnTranslator) finish(errMsg string) {
	if t.finished {
		return
	}
	t.finished = true
	if strings.TrimSpace(errMsg) != "" {
		t.finalErr = strings.TrimSpace(errMsg)
	} else if t.assistantErr != "" {
		t.finalErr = t.assistantErr
	}
}

func (t *codeartsTurnTranslator) emitChunk(partType, text string) {
	if text == "" {
		return
	}
	t.sawActivity = true
	t.hasAssistantOutput = true
	t.pendingIdle = false
	kind := EventTextDelta
	if partType == "reasoning" {
		kind = EventThinkingDelta
	}
	t.emit(Event{Kind: kind, SessionID: t.sessionID, Text: text})
}

func (t *codeartsTurnTranslator) markIdle() {
	if t.assistantErr != "" || t.hasAssistantOutput {
		t.finish("")
		return
	}
	// CodeArts 26.12+ emits session.status:idle / session.idle right BEFORE
	// session.error on startup/provider failures. Defer completion briefly so
	// trailing session.error frames are surfaced instead of swallowed as empty success.
	t.pendingIdle = true
}

func (t *codeartsTurnTranslator) handleRawJSON(raw string) {
	if t.finished {
		return
	}
	var ev map[string]any
	if json.Unmarshal([]byte(raw), &ev) != nil || ev == nil {
		return
	}
	t.handleEvent(ev)
}

func (t *codeartsTurnTranslator) handleEvent(ev map[string]any) {
	if t.finished || ev == nil {
		return
	}
	evType, _ := ev["type"].(string)
	props, _ := ev["properties"].(map[string]any)
	if props == nil {
		props = map[string]any{}
	}
	evSid := extractCodeArtsEventSessionID(props)
	if evSid != "" && evSid != t.sessionID {
		return
	}

	switch evType {
	case "message.updated":
		info, _ := props["info"].(map[string]any)
		if info == nil {
			return
		}
		role, _ := info["role"].(string)
		id, _ := info["id"].(string)
		if role == "user" && id != "" {
			t.userMessageIDs[id] = true
		} else if role == "assistant" {
			t.sawActivity = true
			if msg := extractCodeArtsErrorText(info["error"]); msg != "" {
				t.assistantErr = msg
			}
		}

	case "message.part.delta":
		if mid, _ := props["messageID"].(string); mid != "" && t.userMessageIDs[mid] {
			return
		}
		partID, _ := props["partID"].(string)
		delta, _ := props["delta"].(string)
		if partID == "" || delta == "" {
			return
		}
		pType := t.partTypes[partID]
		if pType == "" {
			if f, _ := props["field"].(string); f == "text" {
				pType = "text"
			}
		}
		if pType != "text" && pType != "reasoning" {
			return
		}
		t.partLengths[partID] += len(delta)
		t.emitChunk(pType, delta)

	case "message.part.updated":
		if part, _ := props["part"].(map[string]any); part != nil {
			t.handlePartUpdated(part)
		}

	case "permission.asked", "permission.updated":
		if pid := extractStringField(props, "id", "requestID"); pid != "" && t.onPermission != nil {
			sid := evSid
			if sid == "" {
				sid = t.sessionID
			}
			t.onPermission(pid, sid)
		}

	case "session.error":
		msg := extractCodeArtsErrorText(props["error"])
		if msg == "" {
			msg = "CodeArts session error"
		}
		t.finish(msg)

	case "session.idle":
		t.markIdle()

	case "session.status":
		if stObj, _ := props["status"].(map[string]any); stObj != nil {
			st := strings.ToLower(strings.TrimSpace(extractStringField(stObj, "type")))
			if st == "busy" {
				t.sawActivity = true
				t.pendingIdle = false
			} else if st == "idle" && t.sawActivity {
				t.markIdle()
			}
		}
	}
}

func (t *codeartsTurnTranslator) handlePartUpdated(part map[string]any) {
	if mid, _ := part["messageID"].(string); mid != "" && t.userMessageIDs[mid] {
		return
	}
	if meta, _ := part["metadata"].(map[string]any); meta != nil {
		if isUser, _ := meta["isUserInput"].(bool); isUser {
			return
		}
	}
	partID, _ := part["id"].(string)
	if strings.HasSuffix(partID, "_codeagent") {
		return
	}
	pType, _ := part["type"].(string)
	if partID != "" && pType != "" {
		t.partTypes[partID] = pType
	}

	switch pType {
	case "text", "reasoning":
		full, _ := part["text"].(string)
		prevLen := t.partLengths[partID]
		if len(full) > prevLen {
			t.partLengths[partID] = len(full)
			t.emitChunk(pType, full[prevLen:])
		}

	case "tool":
		t.sawActivity = true
		t.hasAssistantOutput = true
		t.pendingIdle = false
		callID := extractStringField(part, "callID", "id")
		state, _ := part["state"].(map[string]any)
		status := strings.ToLower(strings.TrimSpace(extractStringField(state, "status")))
		toolName := extractStringField(part, "tool")
		if toolName == "" {
			toolName = "tool"
		}
		if (status == "running" || status == "completed" || status == "error") && !t.emittedToolStart[callID] {
			t.emittedToolStart[callID] = true
			var inputStr string
			if state != nil && state["input"] != nil {
				if raw, err := json.Marshal(state["input"]); err == nil {
					inputStr = string(raw)
				}
			}
			t.emit(Event{
				Kind:      EventToolUse,
				SessionID: t.sessionID,
				ToolUseID: callID,
				ToolName:  toolName,
				ToolInput: inputStr,
			})
		}
		if (status == "completed" || status == "error") && !t.emittedToolEnd[callID] {
			t.emittedToolEnd[callID] = true
			toolStatus := "ok"
			output := ""
			if status == "completed" {
				output = codeartsAnyToString(state["output"])
			} else {
				toolStatus = "error"
				output = extractCodeArtsErrorText(state["error"])
				if output == "" {
					output = codeartsAnyToString(state["output"])
				}
				if output == "" {
					output = "tool failed"
				}
			}
			t.emit(Event{
				Kind:       EventToolResult,
				SessionID:  t.sessionID,
				ToolUseID:  callID,
				ToolName:   toolName,
				ToolStatus: toolStatus,
				ToolOutput: output,
			})
		}

	case "step-finish":
		tok, _ := part["tokens"].(map[string]any)
		cache, _ := tok["cache"].(map[string]any)
		t.emit(Event{
			Kind:             EventUsage,
			SessionID:        t.sessionID,
			Model:            t.modelID,
			InputTokens:      codeartsAnyToInt(tok["input"]),
			OutputTokens:     codeartsAnyToInt(tok["output"]),
			CacheReadTokens:  codeartsAnyToInt(cache["read"]),
			CacheWriteTokens: codeartsAnyToInt(cache["write"]),
			ReasoningTokens:  codeartsAnyToInt(tok["reasoning"]),
			CostUSD:          codeartsAnyToFloat(part["cost"]),
		})
	}
}

func extractCodeArtsEventSessionID(props map[string]any) string {
	if s := extractStringField(props, "sessionID"); s != "" {
		return s
	}
	if part, _ := props["part"].(map[string]any); part != nil {
		if s := extractStringField(part, "sessionID"); s != "" {
			return s
		}
	}
	if info, _ := props["info"].(map[string]any); info != nil {
		if s := extractStringField(info, "sessionID"); s != "" {
			return s
		}
	}
	return ""
}

func extractCodeArtsErrorText(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return strings.TrimSpace(x)
	case map[string]any:
		if data, _ := x["data"].(map[string]any); data != nil {
			if s := extractStringField(data, "message", "error"); s != "" {
				return s
			}
		}
		return extractStringField(x, "message", "error", "name")
	default:
		return ""
	}
}

func codeartsAnyToString(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	default:
		raw, err := json.Marshal(x)
		if err != nil {
			return ""
		}
		return string(raw)
	}
}

func codeartsAnyToInt(v any) int {
	switch x := v.(type) {
	case float64:
		return int(x)
	case int:
		return x
	case json.Number:
		n, _ := x.Int64()
		return int(n)
	default:
		return 0
	}
}

func codeartsAnyToFloat(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case int:
		return float64(x)
	case json.Number:
		f, _ := x.Float64()
		return f
	default:
		return 0
	}
}
