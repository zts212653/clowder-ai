package server

import (
	"bytes"
	"encoding/json"
	"strings"
	"time"
	"unicode"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

type httpRawToolEventsMessage struct {
	store.Message
	ToolEvents json.RawMessage `json:"toolEvents,omitempty"`
}

// slimToolEventWire decodes/re-encodes ToolEvent JSON without unescaping giant input/output strings.
type slimToolEventWire struct {
	ID           string            `json:"id,omitempty"`
	Type         string            `json:"type"`
	ToolName     string            `json:"toolName,omitempty"`
	Input        json.RawMessage   `json:"input,omitempty"`
	Output       json.RawMessage   `json:"output,omitempty"`
	Status       string            `json:"status,omitempty"`
	ExitCode     *int              `json:"exitCode,omitempty"`
	DurationMS   int64             `json:"durationMs,omitempty"`
	TextOffset   int               `json:"textOffset,omitempty"`
	RefMessageID string            `json:"refMessageId,omitempty"`
	Images       []store.ToolImage `json:"images,omitempty"`
	Count        int               `json:"count,omitempty"`
	Timestamp    *time.Time        `json:"timestamp,omitempty"`
}

var (
	jsonEllipsisRaw    = json.RawMessage(`"…"`)
	jsonEmptyStringRaw = json.RawMessage(`""`)
)

func hasNonEmptyJSONString(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) <= 2 || bytes.Equal(trimmed, []byte("null")) || bytes.Equal(trimmed, jsonEmptyStringRaw) {
		return false
	}
	if len(trimmed) <= 64 {
		var s string
		if err := json.Unmarshal(trimmed, &s); err == nil {
			return strings.TrimSpace(s) != ""
		}
	}
	return true
}

// utf16SliceHasNonSpace mirrors JS `content.slice(start, end).trim().length > 0`
// using UTF-16 code-unit offsets (matching Message.ToolEvent.TextOffset).
func utf16SliceHasNonSpace(content string, start, end int) (clampedEnd int, nonSpace bool) {
	if end <= start || content == "" {
		return start, false
	}
	pos := 0
	for _, r := range content {
		w := 1
		if r > 0xFFFF {
			w = 2
		}
		next := pos + w
		if next > start && pos < end && !unicode.IsSpace(r) {
			nonSpace = true
		}
		pos = next
		if pos >= end {
			return end, nonSpace
		}
	}
	if pos < start {
		return start, false
	}
	return pos, nonSpace
}

type slimStepsSegment struct {
	isSteer     bool
	steer       slimToolEventWire
	events      []slimToolEventWire
	blockOffset int
}

type slimAggTool struct {
	toolName string
	status   string
	exitCode *int
	images   []store.ToolImage
	matched  bool
}

func slimStepsBlock(seg *slimStepsSegment, stripImages bool) []slimToolEventWire {
	var (
		hasThinkingContent bool
		tools              []slimAggTool
		toolIdxByID        = make(map[string]int)
		minStart, maxEnd   time.Time
		hasTime            bool
		sumDur             int64
	)

	for i := range seg.events {
		ev := &seg.events[i]
		dur := max(ev.DurationMS, 0)
		sumDur += dur
		if ev.Timestamp != nil && !ev.Timestamp.IsZero() {
			ts := ev.Timestamp.Truncate(time.Millisecond)
			d := time.Duration(dur) * time.Millisecond
			evStart, evEnd := ts, ts.Add(d)
			if ev.Type == "tool_result" {
				evStart, evEnd = ts.Add(-d), ts
			}
			if !hasTime {
				minStart, maxEnd, hasTime = evStart, evEnd, true
			} else {
				if evStart.Before(minStart) {
					minStart = evStart
				}
				if evEnd.After(maxEnd) {
					maxEnd = evEnd
				}
			}
		}

		switch ev.Type {
		case "thinking":
			if hasNonEmptyJSONString(ev.Output) || hasNonEmptyJSONString(ev.Input) {
				hasThinkingContent = true
			}
		case "tool_use":
			idx := len(tools)
			tools = append(tools, slimAggTool{
				toolName: truncateRunes(ev.ToolName, 64),
				status:   ev.Status,
				exitCode: ev.ExitCode,
			})
			if ev.ID != "" {
				toolIdxByID[ev.ID] = idx
			}
		case "tool_result":
			name := truncateRunes(ev.ToolName, 64)
			matchIdx := -1
			if ev.ID != "" {
				if idx, ok := toolIdxByID[ev.ID]; ok {
					matchIdx = idx
				}
			}
			if matchIdx < 0 {
				for j := len(tools) - 1; j >= 0; j-- {
					if !tools[j].matched && (name == "" || tools[j].toolName == name) {
						matchIdx = j
						break
					}
				}
			}
			nextStatus := "ok"
			if ev.Status == "error" || (ev.ExitCode != nil && *ev.ExitCode != 0) {
				nextStatus = "error"
			}
			var imgs []store.ToolImage
			if !stripImages && len(ev.Images) > 0 {
				imgs = ev.Images
			}
			if matchIdx >= 0 {
				t := &tools[matchIdx]
				t.matched = true
				t.status = nextStatus
				if ev.ExitCode != nil {
					t.exitCode = ev.ExitCode
				}
				if t.toolName == "" && name != "" {
					t.toolName = name
				}
				if len(imgs) > 0 {
					t.images = append(t.images, imgs...)
				}
			} else {
				tools = append(tools, slimAggTool{
					toolName: name,
					status:   nextStatus,
					exitCode: ev.ExitCode,
					images:   append([]store.ToolImage(nil), imgs...),
					matched:  true,
				})
			}
		}
	}

	type aggKey struct{ toolName, status string }
	var merged []slimToolEventWire
	mergedIdx := make(map[aggKey]int)
	if hasThinkingContent {
		merged = append(merged, slimToolEventWire{Type: "thinking", Output: jsonEllipsisRaw})
	}
	for _, t := range tools {
		finalStatus := "ok"
		if t.status == "error" || (t.exitCode != nil && *t.exitCode != 0) {
			finalStatus = "error"
		}
		// Only compaction distinguishes ok vs error in collapsed summaries; merge other tools by name.
		norm := strings.ToLower(strings.TrimSpace(t.toolName))
		statusKey := ""
		if norm == "context_compaction" || norm == "compaction" {
			statusKey = finalStatus
		}
		key := aggKey{toolName: t.toolName, status: statusKey}
		if idx, ok := mergedIdx[key]; ok {
			merged[idx].Count = max(merged[idx].Count, 1) + 1
			if len(t.images) > 0 {
				merged[idx].Images = append(merged[idx].Images, t.images...)
			}
			continue
		}
		var ec *int
		outStatus := "ok"
		if statusKey != "" {
			outStatus = statusKey
			if statusKey == "error" {
				ec = t.exitCode
			}
		}
		mergedIdx[key] = len(merged)
		merged = append(merged, slimToolEventWire{
			Type:     "tool_result",
			ToolName: t.toolName,
			Status:   outStatus,
			ExitCode: ec,
			Images:   t.images,
		})
	}

	// Preserve empty-steps slot alignment so lazy `/steps` blockId (`steps-N`) stays exact.
	if len(merged) == 0 && len(seg.events) > 0 {
		merged = append(merged, slimToolEventWire{Type: "thinking"})
	}
	if len(merged) == 0 {
		return nil
	}

	if seg.blockOffset > 0 {
		merged[0].TextOffset = seg.blockOffset
	}
	if hasTime {
		spanMs := max(maxEnd.Sub(minStart).Milliseconds(), 0)
		ts := minStart
		if merged[0].Type == "tool_result" {
			ts = maxEnd
		}
		merged[0].Timestamp = &ts
		merged[0].DurationMS = spanMs
	} else if sumDur > 0 {
		merged[0].DurationMS = sumDur
	}
	return merged
}

// aggregateSlimToolEvents folds settled step blocks to minimal summary events matching
// buildMessageTimeline + summarizeProcessTimeline semantics while keeping steers & images intact.
func aggregateSlimToolEvents(content string, wire []slimToolEventWire, stripImages bool) ([]slimToolEventWire, bool) {
	if len(wire) == 0 {
		return wire, false
	}
	var segments []*slimStepsSegment
	toolOwner := make(map[string]*slimStepsSegment)
	pendingIDs := make(map[string]struct{})
	var cur *slimStepsSegment
	cursor := 0

	flushSteps := func() {
		if cur == nil || len(cur.events) == 0 {
			cur = nil
			clear(pendingIDs)
			return
		}
		for id := range pendingIDs {
			toolOwner[id] = cur
		}
		clear(pendingIDs)
		segments = append(segments, cur)
		cur = nil
	}

	for i := range wire {
		ev := wire[i]
		if ev.Type == "tool_result" && ev.ID != "" {
			if owner, ok := toolOwner[ev.ID]; ok {
				owner.events = append(owner.events, ev)
				continue
			}
			if _, ok := pendingIDs[ev.ID]; ok && cur != nil {
				cur.events = append(cur.events, ev)
				continue
			}
		}
		if ev.TextOffset > cursor {
			if clamped, nonSpace := utf16SliceHasNonSpace(content, cursor, ev.TextOffset); clamped > cursor {
				cursor = clamped
				if nonSpace {
					flushSteps()
				}
			}
		}
		if ev.Type == "steer" {
			flushSteps()
			segments = append(segments, &slimStepsSegment{isSteer: true, steer: ev})
			continue
		}
		if cur == nil {
			cur = &slimStepsSegment{blockOffset: ev.TextOffset}
		}
		if ev.Type == "tool_use" && ev.ID != "" {
			pendingIDs[ev.ID] = struct{}{}
		}
		cur.events = append(cur.events, ev)
	}
	flushSteps()

	out := make([]slimToolEventWire, 0, len(segments)*2)
	slimmed := false
	for _, seg := range segments {
		if seg.isSteer {
			out = append(out, seg.steer)
			continue
		}
		slimmed = true
		out = append(out, slimStepsBlock(seg, stripImages)...)
	}
	if !slimmed {
		return wire, false
	}
	return out, true
}

func slimToolEventsRaw(content string, raw json.RawMessage, stripImages bool) (json.RawMessage, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) <= 2 || bytes.Equal(trimmed, []byte("null")) {
		return raw, false
	}
	var wire []slimToolEventWire
	if err := json.Unmarshal(trimmed, &wire); err != nil {
		return raw, false
	}
	next, ok := aggregateSlimToolEvents(content, wire, stripImages)
	if !ok {
		return raw, false
	}
	out, err := json.Marshal(next)
	if err != nil {
		return raw, false
	}
	return out, true
}

func slimToolEventsSlice(content string, events []store.ToolEvent, stripImages bool) ([]store.ToolEvent, bool) {
	if len(events) == 0 {
		return events, false
	}
	raw, err := json.Marshal(events)
	if err != nil {
		return events, false
	}
	slimRaw, ok := slimToolEventsRaw(content, raw, stripImages)
	if !ok {
		return events, false
	}
	var out []store.ToolEvent
	if err := json.Unmarshal(slimRaw, &out); err != nil {
		return events, false
	}
	return out, true
}

func slimMessagesForSummary(msgs []store.Message, stripImages bool) {
	for i := range msgs {
		m := &msgs[i]
		if m.Status == store.StatusStreaming {
			continue
		}
		changed := false
		if len(m.Thinking) > 120 {
			m.Thinking = truncateRunes(m.Thinking, 120)
			changed = true
		}
		if len(m.RawToolEvents) > 0 {
			if nextRaw, ok := slimToolEventsRaw(m.Content, m.RawToolEvents, stripImages); ok {
				m.RawToolEvents = nextRaw
				changed = true
			}
		} else if len(m.ToolEvents) > 0 {
			if nextSlice, ok := slimToolEventsSlice(m.Content, m.ToolEvents, stripImages); ok {
				m.ToolEvents = nextSlice
				changed = true
			}
		}
		if changed {
			m.ToolEventsSlimmed = true
		}
	}
}

func wrapMessagesForHTTP(msgs []store.Message) any {
	hasRaw := false
	for i := range msgs {
		if msgs[i].Status != store.StatusStreaming && len(msgs[i].RawToolEvents) > 0 {
			hasRaw = true
			break
		}
	}
	if !hasRaw {
		return msgs
	}
	out := make([]any, len(msgs))
	for i := range msgs {
		m := msgs[i]
		if m.Status != store.StatusStreaming && len(m.RawToolEvents) > 0 {
			out[i] = httpRawToolEventsMessage{Message: m, ToolEvents: m.RawToolEvents}
		} else {
			out[i] = m
		}
	}
	return out
}

func truncateRunes(s string, max int) string {
	if max <= 0 || len(s) <= max {
		return s
	}
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	return string(runes[:max]) + "…"
}

func compactMessagesForMobile(msgs []store.Message) []store.Message {
	out := make([]store.Message, 0, len(msgs))
	for _, m := range msgs {
		if m.Channel == store.ChannelDM {
			continue
		}
		cp := m
		if len(cp.Thinking) > 1200 {
			cp.Thinking = truncateRunes(cp.Thinking, 1200)
		}
		if len(cp.ToolEvents) > 0 {
			evs := make([]store.ToolEvent, len(cp.ToolEvents))
			for i, ev := range cp.ToolEvents {
				ev.Input = truncateRunes(ev.Input, 400)
				ev.Output = truncateRunes(ev.Output, 400)
				ev.Images = nil
				evs[i] = ev
			}
			cp.ToolEvents = evs
		}
		out = append(out, cp)
	}
	return out
}
