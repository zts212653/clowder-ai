package engine

import (
	"context"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

type steerState uint8

const (
	steerPending steerState = iota
	steerCommitted
	steerCanceled
)

type steerRecord struct {
	tok        uint64
	msgID      string
	meta       *store.EventMeta
	state      steerState
	bound      bool
	deferSplit bool
}

type segTrack struct {
	msgID           string
	triggerID       string
	tentative       bool
	candidateToks   []uint64
	fallbackTrigger string
	fallbackMeta    *store.EventMeta
}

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
	sb                     *streamBuffer
	hasProgress            bool
	didSplit               bool
	closed                 bool
	committedSteerTok      uint64
	steers                 []steerRecord
	tracks                 []segTrack
	activeEventMeta        *store.EventMeta
	unansweredSteerIDs     []string
	answeredSteerIDs       []string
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
		activeEventMeta:   cloneEventMeta(msg.EventMeta),
		sb:                sb,
		tracks: []segTrack{{
			msgID:     msg.ID,
			triggerID: msg.TriggerMessageID,
		}},
		toolUseIDs: map[string]bool{},
		flushCh:    sb.flushCh,
	}
}

func (seg *runSegment) currentMsgID() string {
	seg.mu.Lock()
	id := seg.msg.ID
	seg.mu.Unlock()
	return id
}

func (seg *runSegment) currentTrackLocked() *segTrack {
	return &seg.tracks[len(seg.tracks)-1]
}

func (seg *runSegment) promoteIfEmptyLocked() {
	promoted, err := seg.eng.store.PromoteMessageToTail(context.Background(), seg.msg.ID)
	if err != nil {
		return
	}
	seg.msg = promoted
	seg.initialSeq = promoted.Seq
	seg.eng.broker.Publish(seg.topicID, SSEEvent{Type: "message_created", Data: promoted})
}

func (seg *runSegment) applyEventMetaToCurrentLocked(meta *store.EventMeta) {
	seg.activeEventMeta = cloneEventMeta(meta)
	seg.msg.EventMeta = cloneEventMeta(meta)
	_ = seg.eng.store.UpdateMessageEventMeta(context.Background(), seg.msg.ID, seg.msg.EventMeta)
	seg.eng.broker.Publish(seg.topicID, SSEEvent{Type: "message_updated", Data: seg.msg})
}

func (seg *runSegment) rotateLocked(triggerMsgID string, meta *store.EventMeta, hasMeta bool) bool {
	oldMsg := seg.msg
	rawContent, thinking, tools, _ := seg.sb.snapshot()
	oldMsg.Content = strings.TrimSpace(rawContent)
	oldMsg.Thinking = thinking
	oldMsg.ToolEvents = tools

	oldMsg.Usage = runtimeMetaUsage(oldMsg.Usage)
	sealed, err := seg.eng.store.SealMessageSegment(context.Background(), oldMsg)
	if err != nil {
		return false
	}

	nextMeta := seg.activeEventMeta
	if hasMeta {
		nextMeta = meta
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
		return false
	}

	seg.eng.unregisterStream(oldMsg.ID)
	newSB := seg.eng.registerStream(seg.topicID, newMsg.ID)
	newSB.flushCh = seg.flushCh
	newSB.setUsage(newMsg.Usage)
	seg.msg = newMsg
	seg.activeEventMeta = cloneEventMeta(newMsg.EventMeta)
	seg.sb = newSB
	seg.hasProgress = false
	seg.didSplit = true
	seg.lastFlushedContentRev = 0
	seg.lastFlushedThinkingRev = 0
	seg.lastFlushedToolsRev = 0
	seg.tracks = append(seg.tracks, segTrack{
		msgID:     newMsg.ID,
		triggerID: newMsg.TriggerMessageID,
	})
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
	return true
}

func (seg *runSegment) applyTrackAttributionLocked(t *segTrack, triggerID string, meta *store.EventMeta) {
	isCurrent := t.msgID == seg.msg.ID
	if triggerID != t.triggerID {
		if err := seg.eng.store.RetargetStreamingMessage(context.Background(), t.msgID, triggerID); err == nil {
			t.triggerID = triggerID
			if isCurrent {
				seg.msg.TriggerMessageID = triggerID
			}
		}
	}
	t.tentative = false
	if isCurrent {
		if meta != nil || seg.activeEventMeta != nil {
			seg.applyEventMetaToCurrentLocked(meta)
		}
		return
	}
	if meta != nil {
		_ = seg.eng.store.UpdateMessageEventMeta(context.Background(), t.msgID, cloneEventMeta(meta))
		if updated, err := seg.eng.store.GetMessage(context.Background(), t.msgID); err == nil {
			seg.eng.broker.Publish(seg.topicID, SSEEvent{Type: "message_updated", Data: updated})
		}
	}
}

func (seg *runSegment) findSteerLocked(tok uint64) *steerRecord {
	if tok == 0 || int(tok) > len(seg.steers) {
		return nil
	}
	return &seg.steers[tok-1]
}

func (seg *runSegment) unboundPendingSteersLocked() []uint64 {
	var toks []uint64
	for _, s := range seg.steers[seg.committedSteerTok:] {
		if s.state == steerPending && !s.bound && !s.deferSplit {
			toks = append(toks, s.tok)
		}
	}
	return toks
}

func (seg *runSegment) bindCandidatesLocked(t *segTrack, candidates []uint64, parent string, meta *store.EventMeta) {
	t.tentative = true
	t.candidateToks = candidates
	t.fallbackTrigger = parent
	t.fallbackMeta = cloneEventMeta(meta)
	for _, tok := range candidates {
		seg.steers[tok-1].bound = true
	}
}

// resolveTentativeSegmentsLocked attaches each tentative segment to its highest
// non-canceled candidate steer once no newer candidate remains pending, or rolls
// it back to its pre-detach trigger if every candidate steer failed before EOF.
func (seg *runSegment) resolveTentativeSegmentsLocked() (resolvedSealed bool) {
	for i := range seg.tracks {
		t := &seg.tracks[i]
		if !t.tentative {
			continue
		}
		var winner *steerRecord
		blockedByPending := false
		for j := len(t.candidateToks) - 1; j >= 0; j-- {
			rec := seg.findSteerLocked(t.candidateToks[j])
			if rec == nil || rec.state == steerCanceled {
				continue
			}
			if rec.state == steerPending {
				blockedByPending = true
				break
			}
			winner = rec
			break
		}
		if blockedByPending {
			continue
		}
		if winner != nil {
			seg.applyTrackAttributionLocked(t, winner.msgID, winner.meta)
		} else {
			seg.applyTrackAttributionLocked(t, t.fallbackTrigger, t.fallbackMeta)
		}
		if t.msgID != seg.msg.ID {
			resolvedSealed = true
		}
	}
	return resolvedSealed
}

func (seg *runSegment) prepareForOutputLocked() {
	if seg.channel == store.ChannelPublic {
		candidates := seg.unboundPendingSteersLocked()
		if !seg.hasProgress {
			// Determine potential steer parents independently of timeline placement: a prior
			// commit may already have moved this empty row past a still-pending steer.
			if len(candidates) > 0 {
				cur := seg.currentTrackLocked()
				parent, meta := cur.triggerID, seg.activeEventMeta
				seg.applyTrackAttributionLocked(cur, "", nil)
				seg.bindCandidatesLocked(cur, candidates, parent, meta)
			}
			if seg.eng.store.LatestVisiblePublicSeq(seg.topicID) > seg.msg.Seq {
				seg.promoteIfEmptyLocked()
			}
		} else if len(candidates) > 0 {
			prevID, prevMeta := seg.msg.ID, seg.activeEventMeta
			// Open detached (trigger="") so earlier sealed or EOF segments cannot leak to the old source.
			if seg.rotateLocked("", nil, true) {
				seg.bindCandidatesLocked(seg.currentTrackLocked(), candidates, prevID, prevMeta)
			}
		} else if seg.eng.store.LatestPublicInterjectionSeq(seg.topicID) > seg.msg.Seq {
			seg.rotateLocked(seg.msg.ID, nil, false)
		}
	}
	seg.hasProgress = true
	if len(seg.unansweredSteerIDs) > 0 {
		seg.answeredSteerIDs = append(seg.answeredSteerIDs, seg.unansweredSteerIDs...)
		seg.unansweredSteerIDs = nil
	}
	if seg.channel == store.ChannelPublic {
		seg.eng.store.NotifyVisiblePublicSeq(seg.topicID, seg.msg.Seq)
	}
}

func (seg *runSegment) beginSteerWithMeta(steerMsgID string, meta *store.EventMeta, deferSplit bool) uint64 {
	if seg == nil {
		return 0
	}
	seg.mu.Lock()
	defer seg.mu.Unlock()
	if seg.closed || seg.channel != store.ChannelPublic {
		return 0
	}
	tok := uint64(len(seg.steers) + 1)
	seg.steers = append(seg.steers, steerRecord{
		tok:        tok,
		msgID:      steerMsgID,
		meta:       cloneEventMeta(meta),
		state:      steerPending,
		deferSplit: deferSplit,
	})
	return tok
}

func (seg *runSegment) cancelSteer(tok uint64) {
	if seg == nil || tok == 0 {
		return
	}
	resolvedSealed := false
	defer func() {
		if resolvedSealed {
			seg.eng.recordIngressReplies(seg.topicID)
		}
	}()
	seg.mu.Lock()
	defer seg.mu.Unlock()
	if seg.closed {
		return
	}
	if rec := seg.findSteerLocked(tok); rec != nil && rec.state == steerPending {
		rec.state = steerCanceled
		resolvedSealed = seg.resolveTentativeSegmentsLocked()
	}
}

func (seg *runSegment) commitSteerWithMeta(tok uint64, steerMsgID string, meta *store.EventMeta) bool {
	if seg == nil || strings.TrimSpace(steerMsgID) == "" {
		return true
	}
	var steerSeq int64
	if tok == 0 {
		if m, err := seg.eng.store.GetMessage(context.Background(), steerMsgID); err == nil {
			steerSeq = m.Seq
		}
	}
	resolvedSealed := false
	defer func() {
		if resolvedSealed {
			seg.eng.recordIngressReplies(seg.topicID)
		}
	}()
	seg.mu.Lock()
	defer seg.mu.Unlock()
	if seg.channel != store.ChannelPublic {
		return false
	}
	if seg.closed {
		if tok != 0 {
			if rec := seg.findSteerLocked(tok); rec != nil && rec.state == steerPending && rec.msgID == "" {
				rec.msgID = steerMsgID
				rec.state = steerCommitted
				rec.meta = cloneEventMeta(meta)
				if rec.bound {
					resolvedSealed = seg.resolveTentativeSegmentsLocked()
					seg.answeredSteerIDs = append(seg.answeredSteerIDs, steerMsgID)
					// The turn already finalized before deferred materialization finished;
					// commit the Fresh Loop watermark here so the answered steer is not replayed.
					if tp, err := seg.eng.store.GetTopic(context.Background(), seg.topicID); err == nil && tp.FreshLoopMode && tp.LeadAgentID == seg.agentID {
						if m, mErr := seg.eng.store.GetMessage(context.Background(), steerMsgID); mErr == nil && m.TopicID == seg.topicID && isDirectHumanMessage(m) {
							_ = seg.eng.store.AdvanceTopicFreshLoopUserSeq(context.Background(), seg.topicID, m.Seq)
						}
					}
					return true
				}
			}
		}
		return false
	}
	clonedMeta := cloneEventMeta(meta)
	var rec *steerRecord
	if tok != 0 {
		rec = seg.findSteerLocked(tok)
		if rec == nil || rec.state != steerPending {
			return true
		}
		rec.msgID = steerMsgID
		rec.state = steerCommitted
		rec.meta = clonedMeta
	}

	if tok != 0 && rec.bound {
		seg.answeredSteerIDs = append(seg.answeredSteerIDs, steerMsgID)
		resolvedSealed = seg.resolveTentativeSegmentsLocked()
		if tok > seg.committedSteerTok {
			seg.committedSteerTok = tok
		}
		return true
	}

	newest := tok == 0 || tok > seg.committedSteerTok
	cur := seg.currentTrackLocked()
	if !seg.hasProgress {
		seg.unansweredSteerIDs = append(seg.unansweredSteerIDs, steerMsgID)
		if newest {
			seg.applyTrackAttributionLocked(cur, steerMsgID, clonedMeta)
			if tok != 0 {
				seg.committedSteerTok = tok
			}
			if seg.eng.store.LatestVisiblePublicSeq(seg.topicID) > seg.msg.Seq {
				seg.promoteIfEmptyLocked()
			}
		}
		return true
	}
	if !newest {
		return true
	}

	// Async queue steering is materialized after successful delivery.
	if tok == 0 && steerSeq > 0 && seg.msg.Seq > steerSeq {
		seg.answeredSteerIDs = append(seg.answeredSteerIDs, steerMsgID)
		if clonedMeta != nil {
			seg.applyEventMetaToCurrentLocked(clonedMeta)
		}
		return true
	}
	if tok != 0 {
		seg.committedSteerTok = tok
	}
	seg.unansweredSteerIDs = append(seg.unansweredSteerIDs, steerMsgID)
	seg.rotateLocked(steerMsgID, clonedMeta, true)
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
	// A late tool_result completes an earlier tool_use and must never consume or
	// retarget to an in-flight steer token (e.g. an unconfirmed approval receipt).
	if (ev.ID == "" || !seg.toolUseIDs[ev.ID]) && !seg.hasProgress && seg.channel == store.ChannelPublic && seg.eng.store.LatestVisiblePublicSeq(seg.topicID) > seg.msg.Seq {
		seg.promoteIfEmptyLocked()
	}
	seg.hasProgress = true
	if len(seg.unansweredSteerIDs) > 0 {
		seg.answeredSteerIDs = append(seg.answeredSteerIDs, seg.unansweredSteerIDs...)
		seg.unansweredSteerIDs = nil
	}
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
	progress := store.StreamingProgress{StreamRev: rev}
	if contentRev != seg.lastFlushedContentRev {
		progress.Content = &content
	}
	if thinkingRev != seg.lastFlushedThinkingRev {
		progress.Thinking = &thinking
	}
	if toolsRev != seg.lastFlushedToolsRev {
		progress.ToolEvents = &tools
	}
	if progress.Content == nil && progress.Thinking == nil && progress.ToolEvents == nil {
		return
	}
	if err := seg.eng.store.UpdateStreamingProgress(context.Background(), seg.msg.ID, progress); err == nil {
		seg.lastFlushedContentRev = contentRev
		seg.lastFlushedThinkingRev = thinkingRev
		seg.lastFlushedToolsRev = toolsRev
	}
}

func (seg *runSegment) flushSignal() <-chan struct{} {
	return seg.flushCh
}

func (seg *runSegment) msgIDsLocked() []string {
	ids := make([]string, len(seg.tracks))
	for i := range seg.tracks {
		ids[i] = seg.tracks[i].msgID
	}
	return ids
}

func (seg *runSegment) answeredSteers() []string {
	if seg == nil {
		return nil
	}
	seg.mu.Lock()
	defer seg.mu.Unlock()
	return append([]string(nil), seg.answeredSteerIDs...)
}

func (seg *runSegment) finish() (msg store.Message, initialSeq int64, content, thinking string, tools []store.ToolEvent, hasProgress, didSplit bool, allMsgIDs, unansweredSteerIDs []string) {
	seg.mu.Lock()
	defer seg.mu.Unlock()
	seg.closed = true
	content, thinking, tools, _ = seg.sb.snapshot()
	ids := seg.msgIDsLocked()
	steers := append([]string(nil), seg.unansweredSteerIDs...)
	return seg.msg, seg.initialSeq, content, thinking, tools, seg.hasProgress, seg.didSplit, ids, steers
}
