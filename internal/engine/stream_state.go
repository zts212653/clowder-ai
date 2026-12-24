package engine

import (
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

// streamBuffer holds the live in-memory output of a single streaming agent message
// so topic switches and REST resyncs receive full intermediate steps and text immediately.
type streamBuffer struct {
	mu               sync.Mutex
	topicID          string
	messageID        string
	content          strings.Builder
	utf16Len         int
	thinking         strings.Builder
	toolEvents       []store.ToolEvent
	approxToolBytes  int
	trimmedToolIdx   int
	usage            *store.Usage
	activeThinkIdx   int
	activeThinkStart int
	thinkStart       time.Time
	thinkSeq         int
	needSegSep       bool
	rev              int64
	contentRev       int64
	thinkingRev      int64
	toolsRev         int64
	flushCh          chan struct{}
}

func utf16CodeUnitLen(s string) int {
	n := 0
	for _, r := range s {
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}

func newStreamBuffer(topicID, messageID string) *streamBuffer {
	return &streamBuffer{
		topicID:        topicID,
		messageID:      messageID,
		activeThinkIdx: -1,
		flushCh:        make(chan struct{}, 1),
	}
}

func newRemoteStreamBuffer(msg store.Message) *streamBuffer {
	sb := &streamBuffer{
		topicID:        msg.TopicID,
		messageID:      msg.ID,
		utf16Len:       utf16CodeUnitLen(msg.Content),
		toolEvents:     cloneToolEvents(msg.ToolEvents),
		usage:          cloneUsage(msg.Usage),
		activeThinkIdx: -1,
		rev:            msg.StreamRev,
	}
	if msg.Content != "" {
		sb.content.WriteString(msg.Content)
	}
	if msg.Thinking != "" {
		sb.thinking.WriteString(msg.Thinking)
	}
	return sb
}

func (sb *streamBuffer) applyRemoteDelta(kind, text, stepID string, rev int64, ts time.Time) {
	sb.mu.Lock()
	defer sb.mu.Unlock()
	if rev > 0 && rev <= sb.rev {
		return
	}
	if rev > 0 {
		sb.rev = rev
	}
	if kind != "thinking" {
		if text != "" {
			sb.content.WriteString(text)
			sb.utf16Len += utf16CodeUnitLen(text)
		}
		return
	}
	sb.thinking.WriteString(text)
	if text == "" || stepID == "" {
		return
	}
	for i := len(sb.toolEvents) - 1; i >= 0; i-- {
		if sb.toolEvents[i].Type == "thinking" && sb.toolEvents[i].ID == stepID {
			sb.toolEvents[i].Output += text
			if !ts.IsZero() && !sb.toolEvents[i].Timestamp.IsZero() {
				if dur := ts.Sub(sb.toolEvents[i].Timestamp).Milliseconds(); dur > 0 {
					sb.toolEvents[i].DurationMS = dur
				}
			}
			return
		}
	}
	if ts.IsZero() {
		ts = time.Now().UTC()
	}
	sb.toolEvents = append(sb.toolEvents, store.ToolEvent{
		ID:         stepID,
		Type:       "thinking",
		ToolName:   "Thinking",
		Output:     text,
		Status:     "ok",
		TextOffset: sb.utf16Len,
		Timestamp:  ts,
	})
}

func (sb *streamBuffer) applyRemoteToolEvent(ev store.ToolEvent, rev int64) {
	sb.mu.Lock()
	defer sb.mu.Unlock()
	if rev > 0 && rev <= sb.rev {
		return
	}
	if rev > 0 {
		sb.rev = rev
	}
	if ev.Type == "tool_result" {
		for i := len(sb.toolEvents) - 1; i >= 0; i-- {
			cand := &sb.toolEvents[i]
			if cand.Type != "tool_use" {
				continue
			}
			if (ev.ID != "" && cand.ID == ev.ID) || (ev.ID == "" && (ev.ToolName == "" || cand.ToolName == ev.ToolName)) {
				cand.Output = ""
				break
			}
		}
	}
	sb.toolEvents = append(sb.toolEvents, ev)
}

func (sb *streamBuffer) applyRemoteToolProgress(toolUseID, output string, rev int64) {
	sb.mu.Lock()
	defer sb.mu.Unlock()
	if rev > 0 && rev <= sb.rev {
		return
	}
	if rev > 0 {
		sb.rev = rev
	}
	targetIdx := -1
	if toolUseID != "" {
		for i := len(sb.toolEvents) - 1; i >= 0; i-- {
			ev := sb.toolEvents[i]
			if ev.ID != toolUseID {
				continue
			}
			if ev.Type == "tool_result" {
				return
			}
			if ev.Type == "tool_use" {
				targetIdx = i
				break
			}
		}
	}
	if targetIdx >= 0 {
		sb.toolEvents[targetIdx].Output = output
	}
}

func cloneToolEvents(src []store.ToolEvent) []store.ToolEvent {
	if len(src) == 0 {
		return nil
	}
	out := make([]store.ToolEvent, len(src))
	for i, ev := range src {
		if ev.ExitCode != nil {
			code := *ev.ExitCode
			ev.ExitCode = &code
		}
		out[i] = ev
	}
	return out
}

func cloneUsage(src *store.Usage) *store.Usage {
	if src == nil {
		return nil
	}
	cp := *src
	return &cp
}

func runtimeMetaUsage(src *store.Usage) *store.Usage {
	if src == nil {
		return nil
	}
	if src.Adapter == "" && src.Account == "" && src.Model == "" && src.RequestedModel == "" && src.ReasoningEffort == "" && src.EffortSource == "" {
		return nil
	}
	return &store.Usage{
		Adapter:         src.Adapter,
		Account:         src.Account,
		Model:           src.Model,
		RequestedModel:  src.RequestedModel,
		ReasoningEffort: src.ReasoningEffort,
		EffortSource:    src.EffortSource,
	}
}

func (sb *streamBuffer) setUsage(u *store.Usage) {
	if sb == nil {
		return
	}
	sb.mu.Lock()
	sb.usage = cloneUsage(u)
	sb.mu.Unlock()
}

func (sb *streamBuffer) usageSnapshot() *store.Usage {
	if sb == nil {
		return nil
	}
	sb.mu.Lock()
	u := cloneUsage(sb.usage)
	sb.mu.Unlock()
	return u
}

func (sb *streamBuffer) requestFlush() {
	if sb == nil || sb.flushCh == nil {
		return
	}
	select {
	case sb.flushCh <- struct{}{}:
	default:
	}
}

func (sb *streamBuffer) syncActiveThinkingOutputLocked() {
	if sb.activeThinkIdx < 0 || sb.activeThinkIdx >= len(sb.toolEvents) {
		return
	}
	full := sb.thinking.String()
	if sb.activeThinkStart < 0 || sb.activeThinkStart > len(full) {
		return
	}
	sb.toolEvents[sb.activeThinkIdx].Output = strings.Clone(full[sb.activeThinkStart:])
}

func (sb *streamBuffer) resetActiveThinking() {
	sb.mu.Lock()
	sb.syncActiveThinkingOutputLocked()
	sb.activeThinkIdx = -1
	sb.activeThinkStart = 0
	sb.mu.Unlock()
}

func (sb *streamBuffer) closeThinking(now time.Time) {
	sb.mu.Lock()
	defer sb.mu.Unlock()
	if sb.activeThinkIdx < 0 || sb.activeThinkIdx >= len(sb.toolEvents) {
		sb.activeThinkIdx = -1
		sb.activeThinkStart = 0
		return
	}
	sb.syncActiveThinkingOutputLocked()
	if dur := now.Sub(sb.thinkStart).Milliseconds(); dur > 0 {
		sb.toolEvents[sb.activeThinkIdx].DurationMS = dur
		sb.toolsRev++
	}
	sb.activeThinkIdx = -1
	sb.activeThinkStart = 0
}

func (sb *streamBuffer) markSegSep() {
	sb.mu.Lock()
	if sb.content.Len() > 0 {
		sb.needSegSep = true
	}
	sb.mu.Unlock()
}

func (sb *streamBuffer) clearWhitespaceOnlyContent() {
	sb.mu.Lock()
	if sb.content.Len() > 0 && strings.TrimSpace(sb.content.String()) == "" {
		sb.content.Reset()
		sb.utf16Len = 0
		sb.needSegSep = false
		sb.contentRev++
	}
	sb.mu.Unlock()
}

func (sb *streamBuffer) appendTextDelta(text string, maxTailRunes int) (sepRev, rev int64, tail string) {
	sb.mu.Lock()
	if text != "" {
		if sb.needSegSep {
			sb.needSegSep = false
			if sb.content.Len() > 0 && !strings.HasSuffix(sb.content.String(), "\n") && !strings.HasPrefix(text, "\n") {
				sb.content.WriteString("\n\n")
				sb.utf16Len += 2
				sb.rev++
				sepRev = sb.rev
				sb.contentRev++
			}
		}
		sb.content.WriteString(text)
		sb.utf16Len += utf16CodeUnitLen(text)
		sb.contentRev++
	}
	sb.rev++
	rev = sb.rev
	if maxTailRunes > 0 {
		tail = tailRunes(sb.content.String(), maxTailRunes)
	}
	sb.mu.Unlock()
	return sepRev, rev, tail
}

func (sb *streamBuffer) appendThinking(text string, now time.Time) (stepID string, rev int64) {
	sb.mu.Lock()
	startOffset := sb.thinking.Len()
	sb.thinking.WriteString(text)
	if text != "" {
		if sb.activeThinkIdx < 0 || sb.activeThinkIdx >= len(sb.toolEvents) {
			sb.thinkSeq++
			stepID = fmt.Sprintf("think-%d", sb.thinkSeq)
			sb.thinkStart = now
			sb.activeThinkStart = startOffset
			sb.toolEvents = append(sb.toolEvents, store.ToolEvent{
				ID:         stepID,
				Type:       "thinking",
				ToolName:   "Thinking",
				Status:     "ok",
				TextOffset: sb.utf16Len,
				Timestamp:  now,
			})
			sb.activeThinkIdx = len(sb.toolEvents) - 1
			if sb.content.Len() > 0 {
				sb.needSegSep = true
			}
		} else {
			if dur := now.Sub(sb.thinkStart).Milliseconds(); dur > 0 {
				sb.toolEvents[sb.activeThinkIdx].DurationMS = dur
			}
			stepID = sb.toolEvents[sb.activeThinkIdx].ID
		}
		sb.thinkingRev++
		sb.toolsRev++
	}
	sb.rev++
	rev = sb.rev
	sb.mu.Unlock()
	return stepID, rev
}

func (sb *streamBuffer) appendToolEvent(ev store.ToolEvent) (int64, store.ToolEvent) {
	ev = clipToolEventForStorage(ev)
	sb.mu.Lock()
	if ev.Type == "tool_result" {
		// Clear transient live preview from the paired tool_use so persisted
		// tool_use/tool_result pairs never duplicate output bytes.
		for i := len(sb.toolEvents) - 1; i >= 0; i-- {
			cand := &sb.toolEvents[i]
			if cand.Type != "tool_use" {
				continue
			}
			if (ev.ID != "" && cand.ID == ev.ID) || (ev.ID == "" && (ev.ToolName == "" || cand.ToolName == ev.ToolName)) {
				cand.Output = ""
				break
			}
		}
	}
	ev.TextOffset = sb.utf16Len
	sb.toolEvents = append(sb.toolEvents, ev)
	sb.approxToolBytes += approxToolEventBytes(ev)
	if sb.approxToolBytes > store.MaxPersistedToolEventsBytes {
		sb.trimOlderToolPayloadsLocked()
	}
	if sb.content.Len() > 0 {
		sb.needSegSep = true
	}
	sb.rev++
	rev := sb.rev
	sb.toolsRev++
	sb.mu.Unlock()
	return rev, ev
}

func approxToolEventBytes(ev store.ToolEvent) int {
	return len(ev.Input) + len(ev.Output) + len(ev.ToolName) + len(ev.ID) + 160
}

// trimOlderToolPayloadsLocked condenses large inputs/outputs on completed historical
// tool steps in place (without shifting indices like activeThinkIdx) using an advancing
// watermark so each historical event is compacted at most once in amortized O(1).
func (sb *streamBuffer) trimOlderToolPayloadsLocked() {
	const keepHead = 2
	const keepTail = 6
	limit := len(sb.toolEvents) - keepTail
	if limit <= keepHead {
		return
	}
	start := max(keepHead, sb.trimmedToolIdx)
	if start >= limit {
		return
	}
	for i := start; i < limit; i++ {
		ev := &sb.toolEvents[i]
		if ev.Type != "tool_use" && ev.Type != "tool_result" {
			continue
		}
		before := approxToolEventBytes(*ev)
		if len(ev.Input) > 256 {
			ev.Input = store.CompactToolInputSummary(ev.Input, 256)
		}
		if len(ev.Output) > 256 {
			ev.Output = fmt.Sprintf("[omitted %d bytes to fit tool_events budget]", len(ev.Output))
		}
		after := approxToolEventBytes(*ev)
		if before > after {
			sb.approxToolBytes -= before - after
		}
	}
	sb.trimmedToolIdx = limit
}

func (sb *streamBuffer) updateToolProgress(toolID, chunk string, replace bool) (rev int64, preview string, updated bool) {
	sb.mu.Lock()
	defer sb.mu.Unlock()
	targetIdx := -1
	if toolID != "" {
		// Ignore progress if a matching tool_result already landed.
		for i := len(sb.toolEvents) - 1; i >= 0; i-- {
			ev := sb.toolEvents[i]
			if ev.ID != toolID {
				continue
			}
			if ev.Type == "tool_result" {
				return sb.rev, "", false
			}
			if ev.Type == "tool_use" {
				targetIdx = i
				break
			}
		}
	} else {
		// Fallback when adapter omitted toolCallId: attach to the latest still-running tool_use.
		completed := map[string]bool{}
		for i := len(sb.toolEvents) - 1; i >= 0; i-- {
			ev := sb.toolEvents[i]
			if ev.Type == "tool_result" {
				if ev.ID != "" {
					completed[ev.ID] = true
				} else {
					break
				}
				continue
			}
			if ev.Type == "tool_use" {
				if ev.ID != "" && completed[ev.ID] {
					continue
				}
				targetIdx = i
				break
			}
		}
	}
	if targetIdx < 0 {
		return sb.rev, "", false
	}

	var next string
	if replace {
		next = clipToolProgressTail(chunk, maxToolProgressPreviewBytes, maxToolProgressPreviewLines)
		// Empty replace frames (e.g. ACP parser emitting ToolOutput="" with
		// ToolOutputReplace=true) must not wipe an existing real preview nor
		// count as progress that refreshes lastEventAt.
		if next == "" {
			return sb.rev, sb.toolEvents[targetIdx].Output, false
		}
	} else {
		next = clipToolProgressTail(sb.toolEvents[targetIdx].Output+chunk, maxToolProgressPreviewBytes, maxToolProgressPreviewLines)
	}
	if next == sb.toolEvents[targetIdx].Output {
		return sb.rev, next, false
	}
	sb.toolEvents[targetIdx].Output = next
	sb.rev++
	sb.toolsRev++
	return sb.rev, next, true
}

func (sb *streamBuffer) snapshot() (content, thinking string, toolEvents []store.ToolEvent, rev int64) {
	sb.mu.Lock()
	sb.syncActiveThinkingOutputLocked()
	content = sb.content.String()
	thinking = sb.thinking.String()
	toolEvents = cloneToolEvents(sb.toolEvents)
	rev = sb.rev
	sb.mu.Unlock()
	return content, thinking, toolEvents, rev
}

// flushSnapshot captures the current progress, overall stream revision, and column
// revisions atomically. It only copies the tool events slice when that column changed
// since the last successful flush, so text-only deltas skip the expensive clone/encode path.
func (sb *streamBuffer) flushSnapshot(prevContentRev, prevThinkingRev, prevToolsRev int64) (content, thinking string, toolEvents []store.ToolEvent, rev, contentRev, thinkingRev, toolsRev int64) {
	sb.mu.Lock()
	rev = sb.rev
	contentRev, thinkingRev, toolsRev = sb.contentRev, sb.thinkingRev, sb.toolsRev
	if contentRev != prevContentRev {
		content = sb.content.String()
	}
	if thinkingRev != prevThinkingRev {
		thinking = sb.thinking.String()
	}
	if toolsRev != prevToolsRev {
		sb.syncActiveThinkingOutputLocked()
		toolEvents = cloneToolEvents(sb.toolEvents)
	}
	sb.mu.Unlock()
	return content, thinking, toolEvents, rev, contentRev, thinkingRev, toolsRev
}

func (e *Engine) registerStream(topicID, messageID string) *streamBuffer {
	sb := newStreamBuffer(topicID, messageID)
	e.streams.mu.Lock()
	if e.streams.bufs == nil {
		e.streams.bufs = map[string]*streamBuffer{}
	}
	e.streams.bufs[messageID] = sb
	e.streams.mu.Unlock()
	return sb
}

func (e *Engine) unregisterStream(messageID string) {
	if messageID == "" {
		return
	}
	e.streams.mu.Lock()
	delete(e.streams.bufs, messageID)
	e.streams.mu.Unlock()
}

func (e *Engine) getStreamBuffer(messageID string) *streamBuffer {
	if messageID == "" {
		return nil
	}
	e.streams.mu.RLock()
	sb := e.streams.bufs[messageID]
	e.streams.mu.RUnlock()
	return sb
}

// HydrateStreamingMessages overlays active in-memory streaming progress onto any
// StatusStreaming messages returned from SQLite so clients switching topics or
// reconnecting immediately receive full intermediate steps and partial output.
func (e *Engine) HydrateStreamingMessages(topicID string, msgs []store.Message) {
	for i := range msgs {
		if msgs[i].Status != store.StatusStreaming {
			continue
		}
		if topicID != "" && msgs[i].TopicID != topicID {
			continue
		}
		sb := e.getStreamBuffer(msgs[i].ID)
		if sb == nil {
			continue
		}
		content, thinking, tools, rev := sb.snapshot()
		msgs[i].Content = content
		msgs[i].Thinking = thinking
		if tools != nil {
			msgs[i].ToolEvents = tools
		} else {
			msgs[i].ToolEvents = []store.ToolEvent{}
		}
		if u := sb.usageSnapshot(); u != nil {
			msgs[i].Usage = u
		}
		msgs[i].StreamRev = rev
	}
}

// FlushActiveStreams triggers an immediate SQLite progress flush on all currently
// active local stream segments and buffers (called before hot handover or planned restart).
func (e *Engine) FlushActiveStreams() {
	e.mu.Lock()
	segs := make([]*runSegment, 0, len(e.slots))
	for _, s := range e.slots {
		if s != nil && s.busy && s.activeSeg != nil {
			segs = append(segs, s.activeSeg)
		}
	}
	e.mu.Unlock()
	for _, seg := range segs {
		seg.flush()
	}

	e.streams.mu.RLock()
	for _, sb := range e.streams.bufs {
		sb.requestFlush()
	}
	e.streams.mu.RUnlock()
}
