package engine

import (
	"context"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

// runSegment coordinates chronological segment sealing and continuation for a single
// agent execution so pre-interjection output stays anchored in place while post-interjection
// output continues in a new message appended after the interjection.
type runSegment struct {
	mu                     sync.Mutex
	eng                    *Engine
	slot                   *agentSlot
	topicID                string
	agentID                string
	channel                store.MessageChannel
	hopDepth               int
	replyToAgentID         string
	replyToTopicID         string
	replyToTopicTitle      string
	routingNote            string
	msg                    store.Message
	initialSeq             int64
	anchorSeq              int64
	sb                     *streamBuffer
	hasProgress            bool
	didSplit               bool
	closed                 bool
	pendingSteerSeq        uint64
	pendingSteerMsgID      string
	pendingSteerEventMeta  *store.EventMeta
	hasPendingSteerMeta    bool
	activeEventMeta        *store.EventMeta
	unansweredSteerIDs     []string
	allMsgIDs              []string
	toolUseIDs             map[string]bool
	lastFlushedContentRev  int64
	lastFlushedThinkingRev int64
	lastFlushedToolsRev    int64
	flushCh                chan struct{}
}

func cloneEventMeta(m *store.EventMeta) *store.EventMeta {
	if m == nil {
		return nil
	}
	cp := *m
	return &cp
}

func newRunSegment(eng *Engine, slot *agentSlot, task queuedTask, msg store.Message, channel store.MessageChannel, sb *streamBuffer) *runSegment {
	return &runSegment{
		eng:               eng,
		slot:              slot,
		topicID:           task.topicID,
		agentID:           task.agentID,
		channel:           channel,
		hopDepth:          task.hopDepth,
		replyToAgentID:    task.replyToAgentID,
		replyToTopicID:    task.replyToTopicID,
		replyToTopicTitle: task.replyToTopicTitle,
		routingNote:       task.routingNote,
		msg:               msg,
		initialSeq:        msg.Seq,
		anchorSeq:         msg.Seq,
		activeEventMeta:   cloneEventMeta(msg.EventMeta),
		sb:                sb,
		allMsgIDs:         []string{msg.ID},
		toolUseIDs:        map[string]bool{},
		flushCh:           sb.flushCh,
	}
}

func (seg *runSegment) currentMsgID() string {
	seg.mu.Lock()
	id := seg.msg.ID
	seg.mu.Unlock()
	return id
}

func (seg *runSegment) promoteIfEmptyLocked(advanceAnchor bool) {
	promoted, err := seg.eng.store.PromoteMessageToTail(context.Background(), seg.msg.ID)
	if err != nil {
		return
	}
	seg.msg = promoted
	seg.initialSeq = promoted.Seq
	if advanceAnchor {
		seg.anchorSeq = promoted.Seq
	}
	seg.eng.broker.Publish(seg.topicID, SSEEvent{Type: "message_created", Data: promoted})
}

func (seg *runSegment) applyEventMetaToCurrentLocked(meta *store.EventMeta) {
	seg.activeEventMeta = cloneEventMeta(meta)
	seg.msg.EventMeta = cloneEventMeta(meta)
	_ = seg.eng.store.UpdateMessageEventMeta(context.Background(), seg.msg.ID, seg.msg.EventMeta)
	seg.eng.broker.Publish(seg.topicID, SSEEvent{Type: "message_updated", Data: seg.msg})
}

func (seg *runSegment) rotateLocked(triggerMsgID string) {
	oldMsg := seg.msg
	rawContent, thinking, tools, _ := seg.sb.snapshot()
	oldMsg.Content = strings.TrimSpace(rawContent)
	oldMsg.Thinking = thinking
	oldMsg.ToolEvents = tools

	oldMsg.Usage = runtimeMetaUsage(oldMsg.Usage)
	sealed, err := seg.eng.store.SealMessageSegment(context.Background(), oldMsg)
	if err != nil {
		return
	}

	nextMeta := seg.activeEventMeta
	if seg.hasPendingSteerMeta {
		nextMeta = seg.pendingSteerEventMeta
		seg.pendingSteerEventMeta = nil
		seg.hasPendingSteerMeta = false
	}
	newRec := store.Message{
		TopicID:          seg.topicID,
		Channel:          seg.channel,
		SenderType:       store.SenderAgent,
		SenderName:       seg.msg.SenderName,
		AgentID:          seg.agentID,
		RecipientAgentID: seg.replyToAgentID,
		RoutingNote:      seg.routingNote,
		Status:           store.StatusStreaming,
		TriggerMessageID: triggerMsgID,
		HopDepth:         seg.hopDepth,
		EventMeta:        cloneEventMeta(nextMeta),
		Usage:            runtimeMetaUsage(oldMsg.Usage),
	}
	if seg.channel == store.ChannelDM && seg.replyToTopicID != "" && seg.replyToTopicID != seg.topicID {
		newRec.PeerTopicID = seg.replyToTopicID
		newRec.PeerTopicTitle = seg.replyToTopicTitle
		newRec.PeerDirection = store.PeerDirOut
	}
	newMsg, cErr := seg.eng.store.CreateMessage(context.Background(), newRec)
	if cErr != nil {
		return
	}

	seg.eng.unregisterStream(oldMsg.ID)
	newSB := seg.eng.registerStream(seg.topicID, newMsg.ID)
	newSB.flushCh = seg.flushCh
	newSB.setUsage(newMsg.Usage)
	seg.msg = newMsg
	seg.anchorSeq = newMsg.Seq
	seg.activeEventMeta = cloneEventMeta(newMsg.EventMeta)
	seg.sb = newSB
	seg.hasProgress = false
	seg.didSplit = true
	seg.lastFlushedContentRev = 0
	seg.lastFlushedThinkingRev = 0
	seg.lastFlushedToolsRev = 0
	seg.allMsgIDs = append(seg.allMsgIDs, newMsg.ID)
	seg.toolUseIDs = map[string]bool{}

	var startedAt, lastEventAt time.Time
	if seg.slot != nil {
		seg.eng.mu.Lock()
		seg.slot.activeMsgID = newMsg.ID
		seg.slot.liveTail = ""
		startedAt = seg.slot.startedAt
		lastEventAt = seg.slot.lastEventAt
		seg.eng.mu.Unlock()
	}

	seg.eng.broker.Publish(seg.topicID, SSEEvent{Type: "message_done", Data: sealed})
	seg.eng.broker.Publish(seg.topicID, SSEEvent{Type: "message_created", Data: newMsg})
	statusData := map[string]any{"agentId": seg.agentID, "status": "working", "messageId": newMsg.ID}
	if !startedAt.IsZero() {
		statusData["startedAt"] = startedAt.Format(time.RFC3339Nano)
	}
	if !lastEventAt.IsZero() {
		statusData["lastEventAt"] = lastEventAt.Format(time.RFC3339Nano)
	}
	seg.eng.broker.Publish(seg.topicID, SSEEvent{
		Type: "agent_status",
		Data: statusData,
	})
}

// A steer before the first token reuses the empty row. Keep its parent just
// as precise as rotateLocked does for a split, including human interjections.
func (seg *runSegment) retargetLocked(id string) {
	if id == "" || id == seg.msg.TriggerMessageID {
		return
	}
	if err := seg.eng.store.RetargetStreamingMessage(context.Background(), seg.msg.ID, id); err == nil {
		seg.msg.TriggerMessageID = id
	}
}

func (seg *runSegment) prepareForOutputLocked() {
	if seg.channel == store.ChannelPublic {
		if !seg.hasProgress {
			if seg.eng.store.LatestVisiblePublicSeq(seg.topicID) > seg.msg.Seq {
				retargeted := seg.pendingSteerMsgID != ""
				seg.retargetLocked(seg.pendingSteerMsgID)
				seg.promoteIfEmptyLocked(retargeted)
				seg.pendingSteerMsgID = ""
			}
			if seg.hasPendingSteerMeta {
				meta := seg.pendingSteerEventMeta
				seg.pendingSteerEventMeta = nil
				seg.hasPendingSteerMeta = false
				if meta != nil {
					seg.applyEventMetaToCurrentLocked(meta)
				}
			}
		} else {
			interjectionSeq := seg.eng.store.LatestPublicInterjectionSeq(seg.topicID)
			if interjectionSeq > seg.msg.Seq || (seg.pendingSteerMsgID != "" && interjectionSeq > seg.anchorSeq) {
				trigID := seg.msg.ID
				if seg.pendingSteerMsgID != "" {
					trigID = seg.pendingSteerMsgID
					seg.pendingSteerMsgID = ""
				}
				seg.rotateLocked(trigID)
			}
		}
	}
	seg.hasProgress = true
	seg.unansweredSteerIDs = nil
	if seg.channel == store.ChannelPublic {
		seg.eng.store.NotifyVisiblePublicSeq(seg.topicID, seg.msg.Seq)
	}
}

func (seg *runSegment) beginSteer(steerMsgID string) uint64 {
	return seg.beginSteerWithMeta(steerMsgID, nil)
}

func (seg *runSegment) beginSteerWithMeta(steerMsgID string, meta *store.EventMeta) uint64 {
	if seg == nil || strings.TrimSpace(steerMsgID) == "" {
		return 0
	}
	seg.mu.Lock()
	defer seg.mu.Unlock()
	if seg.closed || seg.channel != store.ChannelPublic {
		return 0
	}
	seg.pendingSteerSeq++
	seg.pendingSteerMsgID = steerMsgID
	seg.pendingSteerEventMeta = cloneEventMeta(meta)
	seg.hasPendingSteerMeta = true
	return seg.pendingSteerSeq
}

func (seg *runSegment) cancelSteer(tok uint64) {
	if seg == nil || tok == 0 {
		return
	}
	seg.mu.Lock()
	if seg.pendingSteerSeq == tok {
		seg.pendingSteerMsgID = ""
		seg.pendingSteerEventMeta = nil
		seg.hasPendingSteerMeta = false
	}
	seg.mu.Unlock()
}

func (seg *runSegment) commitSteer(tok uint64, steerMsgID string) bool {
	return seg.commitSteerWithMeta(tok, steerMsgID, nil)
}

func (seg *runSegment) commitSteerWithMeta(tok uint64, steerMsgID string, meta *store.EventMeta) bool {
	if seg == nil || strings.TrimSpace(steerMsgID) == "" {
		return true
	}
	seg.mu.Lock()
	defer seg.mu.Unlock()
	if seg.closed || seg.channel != store.ChannelPublic {
		return false
	}
	// If runtime already emitted post-steer output while h.Steer was in flight,
	// prepareForOutputLocked already consumed pendingSteerMsgID and rotated cleanly.
	if tok != 0 && (seg.pendingSteerSeq != tok || seg.pendingSteerMsgID == "") {
		return true
	}
	seg.pendingSteerMsgID = ""
	seg.pendingSteerEventMeta = cloneEventMeta(meta)
	seg.hasPendingSteerMeta = true
	if !seg.hasProgress {
		seg.retargetLocked(steerMsgID)
		seg.unansweredSteerIDs = append(seg.unansweredSteerIDs, steerMsgID)
		if seg.eng.store.LatestVisiblePublicSeq(seg.topicID) > seg.msg.Seq {
			seg.promoteIfEmptyLocked(true)
		}
		if seg.hasPendingSteerMeta {
			m := seg.pendingSteerEventMeta
			seg.pendingSteerEventMeta = nil
			seg.hasPendingSteerMeta = false
			if m != nil {
				seg.applyEventMetaToCurrentLocked(m)
			}
		}
		return true
	}
	// If the active segment was already promoted after steerMsg (e.g. runtime emitted
	// post-steer output before remote/async commitSteer ran), it already belongs after
	// the interjection — do not split it into a spurious empty trailing segment.
	// For local steers (tok != 0), reaching here means prepareForOutputLocked did not
	// consume pendingSteerMsgID yet; only skip rotation if this segment already belongs
	// to steerMsgID rather than pre-steer output promoted past steerMsg before beginSteer.
	if tok == 0 || seg.msg.TriggerMessageID == steerMsgID {
		if steerMsg, err := seg.eng.store.GetMessage(context.Background(), steerMsgID); err == nil && seg.msg.Seq > steerMsg.Seq {
			if seg.hasPendingSteerMeta {
				m := seg.pendingSteerEventMeta
				seg.pendingSteerEventMeta = nil
				seg.hasPendingSteerMeta = false
				if m != nil {
					seg.applyEventMetaToCurrentLocked(m)
				}
			}
			return true
		}
	}
	seg.unansweredSteerIDs = append(seg.unansweredSteerIDs, steerMsgID)
	seg.rotateLocked(steerMsgID)
	return true
}

func (seg *runSegment) appendTextDelta(text string, maxTailRunes int) (msgID string, sepRev, rev int64, tail string) {
	seg.mu.Lock()
	defer seg.mu.Unlock()
	if text != "" {
		seg.prepareForOutputLocked()
		seg.sb.closeThinking(time.Now().UTC())
	}
	sepRev, rev, tail = seg.sb.appendTextDelta(text, maxTailRunes)
	return seg.msg.ID, sepRev, rev, tail
}

func (seg *runSegment) appendThinking(text string, now time.Time) (msgID, stepID string, rev int64) {
	seg.mu.Lock()
	defer seg.mu.Unlock()
	if text != "" {
		seg.prepareForOutputLocked()
	}
	stepID, rev = seg.sb.appendThinking(text, now)
	return seg.msg.ID, stepID, rev
}

func (seg *runSegment) appendToolUse(ev store.ToolEvent) (msgID string, rev int64, stamped store.ToolEvent) {
	seg.mu.Lock()
	defer seg.mu.Unlock()
	seg.prepareForOutputLocked()
	seg.sb.closeThinking(ev.Timestamp)
	if ev.ID != "" {
		seg.toolUseIDs[ev.ID] = true
	}
	rev, stamped = seg.sb.appendToolEvent(ev)
	seg.sb.requestFlush()
	return seg.msg.ID, rev, stamped
}

func (seg *runSegment) updateToolProgress(toolID, input, chunk string, replace bool) (msgID string, rev int64, nextInput, preview string, updated bool) {
	seg.mu.Lock()
	defer seg.mu.Unlock()
	if seg.closed || seg.sb == nil {
		return "", 0, "", "", false
	}
	rev, nextInput, preview, updated = seg.sb.updateToolProgress(toolID, input, chunk, replace)
	return seg.msg.ID, rev, nextInput, preview, updated
}

func (seg *runSegment) appendToolResult(ev store.ToolEvent) (msgID string, rev int64, stamped store.ToolEvent) {
	seg.mu.Lock()
	defer seg.mu.Unlock()
	if ev.ID == "" || !seg.toolUseIDs[ev.ID] {
		if !seg.hasProgress && seg.channel == store.ChannelPublic && seg.eng.store.LatestVisiblePublicSeq(seg.topicID) > seg.msg.Seq {
			seg.promoteIfEmptyLocked(false)
		}
	}
	seg.hasProgress = true
	seg.unansweredSteerIDs = nil
	if seg.channel == store.ChannelPublic {
		seg.eng.store.NotifyVisiblePublicSeq(seg.topicID, seg.msg.Seq)
	}
	seg.sb.closeThinking(ev.Timestamp)
	rev, stamped = seg.sb.appendToolEvent(ev)
	seg.sb.requestFlush()
	return seg.msg.ID, rev, stamped
}

func (seg *runSegment) closeThinking(now time.Time) {
	seg.mu.Lock()
	if seg.sb != nil {
		seg.sb.closeThinking(now)
	}
	seg.mu.Unlock()
}

func (seg *runSegment) resetActiveThinking() {
	seg.mu.Lock()
	if seg.sb != nil {
		seg.sb.resetActiveThinking()
	}
	seg.mu.Unlock()
}

func (seg *runSegment) markSegSep() {
	seg.mu.Lock()
	if seg.sb != nil {
		seg.sb.markSegSep()
	}
	seg.mu.Unlock()
}

func (seg *runSegment) clearWhitespaceOnlyContent() {
	seg.mu.Lock()
	if seg.sb != nil {
		seg.sb.clearWhitespaceOnlyContent()
	}
	seg.mu.Unlock()
}

func (seg *runSegment) setUsage(u *store.Usage) {
	if seg == nil || u == nil {
		return
	}
	cloned := cloneUsage(u)
	seg.mu.Lock()
	if seg.closed {
		seg.mu.Unlock()
		return
	}
	seg.msg.Usage = cloned
	if seg.sb != nil {
		seg.sb.setUsage(cloned)
	}
	msgID := seg.msg.ID
	topicID := seg.topicID
	seg.mu.Unlock()
	seg.eng.broker.Publish(topicID, SSEEvent{
		Type: "message_usage_updated",
		Data: map[string]any{"messageId": msgID, "usage": cloned},
	})
}

func (seg *runSegment) flush() {
	seg.mu.Lock()
	defer seg.mu.Unlock()
	if seg.closed || seg.sb == nil {
		return
	}
	content, thinking, tools, rev, contentRev, thinkingRev, toolsRev := seg.sb.flushSnapshot(seg.lastFlushedContentRev, seg.lastFlushedThinkingRev, seg.lastFlushedToolsRev)
	updateContent := contentRev != seg.lastFlushedContentRev
	updateThinking := thinkingRev != seg.lastFlushedThinkingRev
	updateTools := toolsRev != seg.lastFlushedToolsRev
	if !updateContent && !updateThinking && !updateTools {
		return
	}
	if err := seg.eng.store.UpdateStreamingProgress(context.Background(), seg.msg.ID, content, thinking, tools, updateContent, updateThinking, updateTools, rev); err == nil {
		seg.lastFlushedContentRev = contentRev
		seg.lastFlushedThinkingRev = thinkingRev
		seg.lastFlushedToolsRev = toolsRev
	}
}

func (seg *runSegment) flushSignal() <-chan struct{} {
	return seg.flushCh
}

func (seg *runSegment) finish() (msg store.Message, initialSeq int64, content, thinking string, tools []store.ToolEvent, hasProgress, didSplit bool, allMsgIDs, unansweredSteerIDs []string) {
	seg.mu.Lock()
	defer seg.mu.Unlock()
	seg.closed = true
	content, thinking, tools, _ = seg.sb.snapshot()
	ids := append([]string(nil), seg.allMsgIDs...)
	steers := append([]string(nil), seg.unansweredSteerIDs...)
	return seg.msg, seg.initialSeq, content, thinking, tools, seg.hasProgress, seg.didSplit, ids, steers
}
