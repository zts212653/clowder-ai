package engine

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	maxToolProgressPreviewBytes  = 4 * 1024
	maxToolProgressPreviewLines  = 40
	toolProgressSSEThrottle      = 250 * time.Millisecond
	toolProgressEmptySSEThrottle = time.Second

	// Upper bounds for persisted tool_use/tool_result payloads stored in messages.tool_events_json.
	// Keeps diagnostic head/tail context and valid JSON metadata (e.g. file path, command)
	// while preventing single large file writes or command dumps from bloating SQLite & WebView memory.
	maxPersistedToolInputBytes      = 12 * 1024
	maxPersistedToolJSONStringBytes = 4 * 1024
	maxPersistedToolOutputBytes     = 16 * 1024
	persistedToolOutputHeadBytes    = 4 * 1024
	persistedToolOutputTailBytes    = 10 * 1024
)

func clipUTF8Head(s string, maxBytes int) string {
	if maxBytes <= 0 || len(s) <= maxBytes {
		return s
	}
	end := maxBytes
	for end > 0 && !utf8.RuneStart(s[end]) {
		end--
	}
	return s[:end]
}

func clipUTF8Tail(s string, maxBytes int) string {
	if maxBytes <= 0 || len(s) <= maxBytes {
		return s
	}
	start := len(s) - maxBytes
	for start < len(s) && !utf8.RuneStart(s[start]) {
		start++
	}
	return s[start:]
}

func clipHeadTailText(s string, maxBytes, headBytes, tailBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	head := clipUTF8Head(s, headBytes)
	tail := clipUTF8Tail(s, tailBytes)
	omitted := len(s) - len(head) - len(tail)
	if omitted <= 0 {
		return s
	}
	return fmt.Sprintf("%s\n… [truncated %d bytes] …\n%s", head, omitted, tail)
}

func clipLargeJSONStrings(v any, maxStrBytes int) any {
	switch x := v.(type) {
	case string:
		if len(x) <= maxStrBytes {
			return x
		}
		head := clipUTF8Head(x, maxStrBytes)
		return fmt.Sprintf("%s… [truncated %d bytes]", head, len(x)-len(head))
	case map[string]any:
		for k, val := range x {
			x[k] = clipLargeJSONStrings(val, maxStrBytes)
		}
		return x
	case []any:
		for i, val := range x {
			x[i] = clipLargeJSONStrings(val, maxStrBytes)
		}
		return x
	default:
		return v
	}
}

func clipToolInputForStorage(input string) string {
	if len(input) <= maxPersistedToolInputBytes {
		return input
	}
	trimmed := strings.TrimSpace(input)
	if strings.HasPrefix(trimmed, "{") {
		var obj map[string]any
		if json.Unmarshal([]byte(trimmed), &obj) == nil {
			clipped := clipLargeJSONStrings(obj, maxPersistedToolJSONStringBytes)
			if b, err := json.Marshal(clipped); err == nil && len(b) <= maxPersistedToolInputBytes {
				return string(b)
			}
			// If still oversized (e.g. many large fields), tighten string cap once more while preserving valid JSON.
			tight := clipLargeJSONStrings(obj, 1024)
			if b, err := json.Marshal(tight); err == nil && len(b) <= maxPersistedToolInputBytes {
				return string(b)
			}
		}
	}
	return clipHeadTailText(input, maxPersistedToolInputBytes, 8*1024, 2*1024)
}

// clipToolEventForStorage enforces bounded persisted sizes on tool_use/tool_result events
// at the single engine ingress point while leaving thinking/steer events untouched.
func clipToolEventForStorage(ev store.ToolEvent) store.ToolEvent {
	if ev.Type != "tool_use" && ev.Type != "tool_result" {
		return ev
	}
	if len(ev.Input) > maxPersistedToolInputBytes {
		ev.Input = clipToolInputForStorage(ev.Input)
	}
	if len(ev.Output) > maxPersistedToolOutputBytes {
		ev.Output = clipHeadTailText(ev.Output, maxPersistedToolOutputBytes, persistedToolOutputHeadBytes, persistedToolOutputTailBytes)
	}
	return ev
}

type toolProgressEmitter struct {
	mu      sync.Mutex
	closed  bool
	publish func(payload map[string]any)
	minGap  time.Duration
	lastAt  map[string]time.Time
	pending map[string]map[string]any
	timer   *time.Timer
}

// clipToolProgressTail normalizes CRLF and keeps at most the trailing maxLines
// lines and maxBytes UTF-8-safe bytes so live tool previews stay strictly bounded.
func clipToolProgressTail(s string, maxBytes, maxLines int) string {
	if s == "" {
		return ""
	}
	s = strings.ReplaceAll(s, "\r\n", "\n")
	if maxLines > 0 {
		// Treat a single trailing newline as line terminator rather than an extra blank line.
		trimmed := strings.TrimSuffix(s, "\n")
		newlines := 0
		for i := len(trimmed) - 1; i >= 0; i-- {
			if trimmed[i] == '\n' {
				newlines++
				if newlines >= maxLines {
					s = s[i+1:]
					break
				}
			}
		}
	}
	if maxBytes > 0 && len(s) > maxBytes {
		start := len(s) - maxBytes
		for start < len(s) && !utf8.RuneStart(s[start]) {
			start++
		}
		s = s[start:]
	}
	return s
}

func newToolProgressEmitter(minGap time.Duration, publish func(payload map[string]any)) *toolProgressEmitter {
	return &toolProgressEmitter{
		publish: publish,
		minGap:  minGap,
		lastAt:  map[string]time.Time{},
		pending: map[string]map[string]any{},
	}
}

func (e *toolProgressEmitter) Emit(toolKey string, payload map[string]any, now time.Time) {
	e.mu.Lock()
	if e.closed {
		e.mu.Unlock()
		return
	}
	if last, ok := e.lastAt[toolKey]; !ok || now.Sub(last) >= e.minGap {
		e.lastAt[toolKey] = now
		delete(e.pending, toolKey)
		pub := e.publish
		e.mu.Unlock()
		if pub != nil {
			pub(payload)
		}
		return
	}
	e.pending[toolKey] = payload
	if e.timer == nil {
		e.timer = time.AfterFunc(e.minGap, e.flushPending)
	}
	e.mu.Unlock()
}

func (e *toolProgressEmitter) Clear(toolKey string) {
	e.mu.Lock()
	delete(e.pending, toolKey)
	delete(e.lastAt, toolKey)
	e.mu.Unlock()
}

func (e *toolProgressEmitter) Stop() {
	e.mu.Lock()
	e.closed = true
	if e.timer != nil {
		e.timer.Stop()
		e.timer = nil
	}
	e.pending = nil
	e.mu.Unlock()
}

func (e *toolProgressEmitter) flushPending() {
	e.mu.Lock()
	e.timer = nil
	if e.closed || len(e.pending) == 0 {
		e.mu.Unlock()
		return
	}
	now := time.Now().UTC()
	batch := make([]map[string]any, 0, len(e.pending))
	for k, payload := range e.pending {
		e.lastAt[k] = now
		batch = append(batch, payload)
		delete(e.pending, k)
	}
	pub := e.publish
	e.mu.Unlock()
	if pub != nil {
		for _, payload := range batch {
			pub(payload)
		}
	}
}
