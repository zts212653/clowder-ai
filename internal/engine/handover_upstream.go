package engine

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type drainedUpstreamSlot struct {
	topicID         string
	agentID         string
	messageID       string
	channel         store.MessageChannel
	returnToAgentID string
	delegated       bool
}

// AttachUpstreams tracks active slots still draining across one or more upstream
// predecessor instances and subscribes to each bridge synchronously before returning.
func (e *Engine) AttachUpstreams(ctx context.Context, bridges []handoff.UpstreamBridge) {
	for _, b := range bridges {
		if b.BridgeSock == "" && len(b.ActiveSlots) == 0 {
			continue
		}
		var bc *handoff.BridgeClient
		if b.BridgeSock != "" {
			bc = handoff.NewBridgeClient(b.BridgeSock)
		}
		e.attachBridge(ctx, b.ActiveSlots, b.BridgeSock, bc)
	}
}

func (e *Engine) attachBridge(ctx context.Context, slots []handoff.ActiveSlot, sock string, client *handoff.BridgeClient) {
	if ctx == nil {
		ctx = context.Background()
	}
	var subCtx context.Context
	var subCancel context.CancelFunc
	if client != nil {
		subCtx, subCancel = context.WithCancel(ctx)
	}
	ids := make([]string, 0, len(slots))
	for _, sl := range slots {
		ids = append(ids, sl.TopicID)
	}
	// Only needed to resolve relative paths in bridged tool events; absolute ones work without it.
	topics, _ := e.store.ListWorktreeLiveTopicsByIDs(ctx, ids)
	e.mu.Lock()
	if e.isShuttingDownLocked() {
		e.mu.Unlock()
		if subCancel != nil {
			subCancel()
		}
		if client != nil {
			client.Close()
		}
		return
	}
	if e.remoteSlots == nil {
		e.remoteSlots = map[slotKey][]*remoteSlot{}
	}
	e.handover.nextUpstreamID++
	up := &upstreamBridge{
		id:     e.handover.nextUpstreamID,
		sock:   sock,
		client: client,
		cancel: subCancel,
		slots:  map[slotKey]*remoteSlot{},
	}
	for _, sl := range slots {
		key := slotKey{topicID: sl.TopicID, agentID: sl.AgentID}
		if _, exists := up.slots[key]; exists {
			continue
		}
		rs := &remoteSlot{
			upstreamID:      up.id,
			messageID:       sl.MessageID,
			channel:         normalizeChannel(store.MessageChannel(sl.Channel)),
			returnToAgentID: sl.ReturnToAgentID,
			recentPaths:     sl.RecentPaths,
			client:          client,
			done:            make(chan struct{}),
		}
		if projects := topics[sl.TopicID].Projects; len(projects) > 0 {
			rs.cwd = projects[0].Path
		}
		up.slots[key] = rs
		e.remoteSlots[key] = append(e.remoteSlots[key], rs)
	}
	e.handover.upstreams = append(e.handover.upstreams, up)
	e.mu.Unlock()

	for _, sl := range slots {
		if sl.MessageID != "" {
			e.seedRemoteStream(sl.MessageID)
		}
	}

	if client == nil {
		return
	}

	doneCh, err := client.SubscribeEvents(subCtx, func(ev handoff.BridgeEvent) {
		e.handleBridgeEvent(up, ev)
	})
	if err != nil {
		canceled := subCtx.Err() != nil
		subCancel()
		client.Close()
		if canceled {
			e.detachUpstream(up)
			return
		}
		e.finishUpstreamDrain(up)
		return
	}

	go func() {
		defer client.Close()
		<-doneCh
		canceled := subCtx.Err() != nil
		subCancel()
		if canceled {
			e.detachUpstream(up)
			return
		}
		e.finishUpstreamDrain(up)
	}()
}

func (e *Engine) handleBridgeEvent(up *upstreamBridge, ev handoff.BridgeEvent) {
	if !e.startTask() {
		return
	}
	defer e.finishTask()

	switch ev.Kind {
	case "sse":
		if ev.TopicID == "" || ev.EventType == "" {
			return
		}
		if ev.EventType == "agent_status" && len(ev.EventData) > 0 {
			var statusEv struct {
				AgentID   string `json:"agentId"`
				Status    string `json:"status"`
				MessageID string `json:"messageId"`
			}
			if json.Unmarshal(ev.EventData, &statusEv) == nil && statusEv.Status == "working" && statusEv.AgentID != "" && statusEv.MessageID != "" {
				key := slotKey{topicID: ev.TopicID, agentID: statusEv.AgentID}
				e.mu.Lock()
				if up != nil {
					if rs := up.slots[key]; rs != nil {
						rs.messageID = statusEv.MessageID
					}
				}
				e.mu.Unlock()
			}
		}
		if ev.EventType == "tool_event" {
			var toolEv struct {
				AgentID string          `json:"agentId"`
				Event   store.ToolEvent `json:"event"`
			}
			if json.Unmarshal(ev.EventData, &toolEv) == nil && toolEv.Event.Type == "tool_use" {
				e.mu.Lock()
				if rs := up.slots[slotKey{topicID: ev.TopicID, agentID: toolEv.AgentID}]; rs != nil {
					paths, _ := extractPathsFromToolInput(toolEv.Event.Input, rs.cwd)
					rs.recentPaths = appendRecentPaths(rs.recentPaths, paths, maxRecentPathsPerSlot)
				}
				e.mu.Unlock()
			}
		}
		e.applyBridgedSSEEvent(ev.TopicID, ev.EventType, ev.EventData)
		sseEv := SSEEvent{
			Type: ev.EventType,
			Data: ev.EventData,
		}
		if e.isDraining() {
			e.broker.PublishNoTap(ev.TopicID, sseEv)
		} else {
			e.broker.Publish(ev.TopicID, sseEv)
		}
	case "slot_drained":
		if ev.MessageID != "" {
			e.unregisterStream(ev.MessageID)
		}
		key := slotKey{topicID: ev.TopicID, agentID: ev.AgentID}
		removed := e.removeUpstreamSlot(up, key, ev.MessageID)
		if e.isDraining() && removed {
			if onDrained := e.getOnSlotDrained(); onDrained != nil {
				onDrained(ev.TopicID, ev.AgentID, ev.MessageID)
			}
		}
		// A bridged slot that finished upstream may be the last hop of an ingress
		// chain; outside the draining branch nothing else re-evaluates the topic.
		if removed && ev.TopicID != "" {
			e.recordIngressReplies(ev.TopicID)
		}
	case "delegate":
		returnTo := e.markUpstreamSlotDelegated(up, ev.TopicID, ev.SpeakerID, ev.ReturnToAgentID)
		e.scheduleDelegatedPostCompletion(ev.TopicID, ev.SpeakerID, ev.ReplyMsgID, returnTo)
	}
}

func (e *Engine) markUpstreamSlotDelegated(up *upstreamBridge, topicID, agentID, returnTo string) string {
	if topicID == "" || agentID == "" {
		return returnTo
	}
	key := slotKey{topicID: topicID, agentID: agentID}
	e.mu.Lock()
	defer e.mu.Unlock()
	matched := false
	if up != nil {
		if rs := up.slots[key]; rs != nil {
			rs.delegated = true
			matched = true
			if returnTo == "" && rs.returnToAgentID != "" {
				returnTo = rs.returnToAgentID
			}
		}
	}
	for _, rs := range e.remoteSlots[key] {
		if rs == nil {
			continue
		}
		if !matched {
			rs.delegated = true
		}
		if returnTo == "" && rs.returnToAgentID != "" {
			returnTo = rs.returnToAgentID
		}
	}
	return returnTo
}

func (e *Engine) removeUpstreamSlot(up *upstreamBridge, key slotKey, msgID string) bool {
	e.mu.Lock()
	var target *remoteSlot
	if up != nil {
		target = up.slots[key]
		if target != nil {
			delete(up.slots, key)
		}
	}
	// If a slot_drained relay arrives from a direct predecessor while the slot is tracked
	// under an older upstream bridge, match it by (key, msgID) across upstreams.
	if target == nil && msgID != "" {
		for _, other := range e.handover.upstreams {
			if other == nil {
				continue
			}
			if cand := other.slots[key]; cand != nil && cand.messageID == msgID {
				target = cand
				delete(other.slots, key)
				break
			}
		}
	}
	if target != nil {
		list := e.remoteSlots[key]
		filtered := list[:0]
		for _, item := range list {
			if item != target {
				filtered = append(filtered, item)
			}
		}
		if len(filtered) == 0 {
			delete(e.remoteSlots, key)
		} else {
			e.remoteSlots[key] = filtered
		}
		if e.isDrainingLocked() {
			slotMsgID := msgID
			if slotMsgID == "" {
				slotMsgID = target.messageID
			}
			e.recordDrainedDuringHandoverLocked(key.topicID, key.agentID, slotMsgID, target.channel, target.returnToAgentID, false)
		}
	}
	e.mu.Unlock()

	if target != nil {
		slotMsgID := msgID
		if slotMsgID == "" {
			slotMsgID = target.messageID
		}
		if !target.delegated && !e.isStopping() {
			e.reconcileCompletedUpstreamSlot(key.topicID, key.agentID, slotMsgID, target.channel, target.returnToAgentID)
		}
		target.closeDone()
		e.scheduleDrainTopic(key.topicID)
		return true
	}
	return false
}

func (e *Engine) detachUpstream(up *upstreamBridge) {
	_, _, toClose := e.clearUpstream(up)
	closeRemoteSlots(toClose)
}

func closeRemoteSlots(slots []*remoteSlot) {
	for _, rs := range slots {
		rs.closeDone()
	}
}

func (e *Engine) finishUpstreamDrain(up *upstreamBridge) {
	if !e.startTask() {
		e.detachUpstream(up)
		return
	}
	defer e.finishTask()
	abandonedSlots, abandonedTopics, toClose := e.clearUpstream(up)
	defer closeRemoteSlots(toClose)
	if len(abandonedSlots) == 0 {
		return
	}
	ctx := context.Background()
	interruptInput := make([]store.InterruptedSlot, 0, len(abandonedSlots))
	for _, sl := range abandonedSlots {
		targetMsgID := sl.messageID
		if resolved, ok, err := e.resolveUpstreamSlotMessage(ctx, sl.topicID, sl.agentID, sl.messageID, sl.channel); err == nil && ok && resolved.Status == store.StatusStreaming {
			targetMsgID = resolved.ID
		}
		interruptInput = append(interruptInput, store.InterruptedSlot{
			TopicID:   sl.topicID,
			AgentID:   sl.agentID,
			MessageID: targetMsgID,
		})
	}
	// Mark only the specific streaming messages owned by this disconnected upstream;
	// siblings running locally or on healthy upstream bridges remain untouched.
	interruptedTopics := e.store.MarkSpecificStreamingMessagesInterrupted(ctx, interruptInput)
	interruptedSet := make(map[string]struct{}, len(interruptedTopics))
	for _, topicID := range interruptedTopics {
		interruptedSet[topicID] = struct{}{}
		if tp, err := e.store.GetTopic(ctx, topicID); err == nil {
			e.publishTopicUpdated(tp)
		}
	}
	// Reconcile any abandoned slots that had already finalized in SQLite before the
	// bridge closed (or relay to next generation when draining). Scheduling a delegate
	// synchronously increments pendingDelegates so settleWorkingTopicIfIdle below cannot
	// prematurely mark the topic idle or consume a one-shot subtopic return hook.
	draining := e.isDraining()
	onSlotDrained := e.getOnSlotDrained()
	for _, sl := range abandonedSlots {
		if draining {
			e.mu.Lock()
			if e.isDrainingLocked() {
				e.recordDrainedDuringHandoverLocked(sl.topicID, sl.agentID, sl.messageID, sl.channel, sl.returnToAgentID, false)
			}
			e.mu.Unlock()
		}
		if !sl.delegated {
			e.reconcileCompletedUpstreamSlot(sl.topicID, sl.agentID, sl.messageID, sl.channel, sl.returnToAgentID)
		}
		if draining && onSlotDrained != nil {
			onSlotDrained(sl.topicID, sl.agentID, sl.messageID)
		}
	}
	// If all abandoned slots had already finalized before bridge EOF, drain queued items
	// and settle any working topic cleanly when no other local/remote/delegate work remains.
	if !draining {
		for _, topicID := range abandonedTopics {
			e.scheduleDrainTopic(topicID)
			if _, ok := interruptedSet[topicID]; ok {
				continue
			}
			e.settleWorkingTopicIfIdle(topicID)
		}
	}
	// Every abandoned topic just changed shape (interrupted slots, reconciled delegate,
	// or a settled idle): re-evaluate ingress roots so external subscribers observe the
	// terminal error or completion. While draining this only advances progress cursors;
	// the terminal cursor is recorded by RecoverIngressReplies once the handover finishes.
	for _, topicID := range abandonedTopics {
		e.recordIngressReplies(topicID)
	}
}

func (e *Engine) clearUpstream(up *upstreamBridge) (abandonedSlots []drainedUpstreamSlot, abandonedTopics []string, toClose []*remoteSlot) {
	if up == nil {
		return nil, nil, nil
	}
	e.mu.Lock()
	topicSeen := map[string]struct{}{}
	for k, rs := range up.slots {
		sl := drainedUpstreamSlot{
			topicID: k.topicID,
			agentID: k.agentID,
			channel: store.ChannelPublic,
		}
		if rs != nil {
			sl.messageID = rs.messageID
			sl.channel = normalizeChannel(rs.channel)
			sl.returnToAgentID = rs.returnToAgentID
			sl.delegated = rs.delegated
			toClose = append(toClose, rs)
		}
		abandonedSlots = append(abandonedSlots, sl)
		if _, ok := topicSeen[k.topicID]; !ok {
			topicSeen[k.topicID] = struct{}{}
			abandonedTopics = append(abandonedTopics, k.topicID)
		}
		list := e.remoteSlots[k]
		filtered := list[:0]
		for _, item := range list {
			if item != rs {
				filtered = append(filtered, item)
			}
		}
		if len(filtered) == 0 {
			delete(e.remoteSlots, k)
		} else {
			e.remoteSlots[k] = filtered
		}
		delete(up.slots, k)
	}
	nextUpstreams := e.handover.upstreams[:0]
	for _, item := range e.handover.upstreams {
		if item != up {
			nextUpstreams = append(nextUpstreams, item)
		}
	}
	e.handover.upstreams = nextUpstreams
	cancel := up.cancel
	up.cancel = nil
	e.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	for _, sl := range abandonedSlots {
		if sl.messageID != "" {
			e.unregisterStream(sl.messageID)
		}
	}
	return abandonedSlots, abandonedTopics, toClose
}

func (e *Engine) seedRemoteStream(messageID string) {
	if messageID == "" || e.store == nil {
		return
	}
	msg, err := e.store.GetMessage(context.Background(), messageID)
	if err != nil || msg.Status != store.StatusStreaming {
		return
	}
	sb := newRemoteStreamBuffer(msg)
	e.streams.mu.Lock()
	if e.streams.bufs == nil {
		e.streams.bufs = map[string]*streamBuffer{}
	}
	if _, exists := e.streams.bufs[messageID]; !exists {
		e.streams.bufs[messageID] = sb
	}
	e.streams.mu.Unlock()
}

func (e *Engine) applyBridgedSSEEvent(topicID, eventType string, raw json.RawMessage) {
	if len(raw) == 0 {
		return
	}
	switch eventType {
	case "message_created":
		var msg store.Message
		if json.Unmarshal(raw, &msg) == nil && msg.ID != "" && msg.Status == store.StatusStreaming {
			if msg.TopicID == "" {
				msg.TopicID = topicID
			}
			sb := newRemoteStreamBuffer(msg)
			e.streams.mu.Lock()
			if e.streams.bufs == nil {
				e.streams.bufs = map[string]*streamBuffer{}
			}
			e.streams.bufs[msg.ID] = sb
			e.streams.mu.Unlock()
		}
	case "message_done", "message_deleted":
		var ev struct {
			ID        string `json:"id"`
			MessageID string `json:"messageId"`
		}
		if json.Unmarshal(raw, &ev) == nil {
			if ev.MessageID != "" {
				e.unregisterStream(ev.MessageID)
			} else if ev.ID != "" {
				e.unregisterStream(ev.ID)
			}
		}
	case "delta":
		var ev struct {
			MessageID string `json:"messageId"`
			Kind      string `json:"kind"`
			Text      string `json:"text"`
			StepID    string `json:"stepId"`
			Rev       int64  `json:"rev"`
			Timestamp string `json:"timestamp"`
		}
		if json.Unmarshal(raw, &ev) != nil || ev.MessageID == "" {
			return
		}
		sb := e.getStreamBuffer(ev.MessageID)
		if sb == nil {
			e.seedRemoteStream(ev.MessageID)
			sb = e.getStreamBuffer(ev.MessageID)
		}
		if sb == nil {
			return
		}
		ts, _ := time.Parse(time.RFC3339Nano, ev.Timestamp)
		sb.applyRemoteDelta(ev.Kind, ev.Text, ev.StepID, ev.Rev, ts)
	case "tool_event":
		var ev struct {
			MessageID string          `json:"messageId"`
			Event     store.ToolEvent `json:"event"`
			Rev       int64           `json:"rev"`
		}
		if json.Unmarshal(raw, &ev) != nil || ev.MessageID == "" {
			return
		}
		sb := e.getStreamBuffer(ev.MessageID)
		if sb == nil {
			e.seedRemoteStream(ev.MessageID)
			sb = e.getStreamBuffer(ev.MessageID)
		}
		if sb != nil {
			sb.applyRemoteToolEvent(ev.Event, ev.Rev)
		}
	case "tool_progress":
		var ev struct {
			MessageID string `json:"messageId"`
			ToolUseID string `json:"toolUseId"`
			Input     string `json:"input"`
			Output    string `json:"output"`
			Rev       int64  `json:"rev"`
		}
		if json.Unmarshal(raw, &ev) != nil || ev.MessageID == "" {
			return
		}
		if sb := e.getStreamBuffer(ev.MessageID); sb != nil {
			sb.applyRemoteToolProgress(ev.ToolUseID, ev.Input, ev.Output, ev.Rev)
		}
	case "message_usage_updated":
		var ev struct {
			MessageID string       `json:"messageId"`
			Usage     *store.Usage `json:"usage"`
		}
		if json.Unmarshal(raw, &ev) == nil && ev.MessageID != "" && ev.Usage != nil {
			if sb := e.getStreamBuffer(ev.MessageID); sb != nil {
				sb.setUsage(ev.Usage)
			}
		}
	}
}

func (e *Engine) remoteSlotDone(key slotKey) <-chan struct{} {
	e.mu.Lock()
	defer e.mu.Unlock()
	list := e.remoteSlots[key]
	if len(list) == 0 {
		return nil
	}
	return list[0].done
}

func (e *Engine) hasRemoteSlot(topicID, agentID string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if agentID != "" {
		return len(e.remoteSlots[slotKey{topicID: topicID, agentID: agentID}]) > 0
	}
	for k, list := range e.remoteSlots {
		if k.topicID == topicID && len(list) > 0 {
			return true
		}
	}
	return false
}

func (e *Engine) steerRemote(req steerRequest) (bool, error) {
	key := slotKey{topicID: req.topicID, agentID: req.agentID}
	e.mu.Lock()
	list := e.remoteSlots[key]
	clients := make([]*handoff.BridgeClient, 0, len(list))
	notPublic, hasPublic := false, false
	for _, rs := range list {
		if rs == nil {
			continue
		}
		if req.publicOnly && normalizeChannel(rs.channel) != store.ChannelPublic {
			notPublic = true
			continue
		}
		hasPublic = true
		if rs.client != nil {
			clients = append(clients, rs.client)
		}
	}
	e.mu.Unlock()
	if len(clients) == 0 {
		if req.publicOnly && notPublic && !hasPublic {
			return false, errSteerNotPublicTurn
		}
		return false, runtime.ErrSteerClosed
	}

	reqAtts := make([]handoff.SteerAttachment, 0, len(req.attachments))
	for _, a := range req.attachments {
		reqAtts = append(reqAtts, handoff.SteerAttachment{
			Name:     a.Name,
			MimeType: a.MimeType,
			Size:     a.Size,
			Path:     a.Path,
			IsImage:  a.IsImage,
			IsText:   a.IsText,
			Lines:    a.Lines,
		})
	}

	var lastErr error = runtime.ErrSteerClosed
	for _, bc := range clients {
		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
		resp, err := bc.Steer(ctx, handoff.SteerRequest{
			TopicID:      req.topicID,
			AgentID:      req.agentID,
			Text:         req.text,
			SeenMsgID:    req.seenMsgID,
			SplitSegment: req.splitSegment,
			PublicOnly:   req.publicOnly,
			Attachments:  reqAtts,
		})
		cancel()
		if err != nil {
			lastErr = runtime.ErrSteerClosed
			continue
		}
		if resp.OK {
			if req.onDelivered != nil {
				msgID, dErr := req.onDelivered()
				if dErr != nil {
					return false, dErr
				}
				if strings.TrimSpace(msgID) != "" {
					_ = e.store.MarkMessagesSeen(context.Background(), req.topicID, req.agentID, []string{msgID})
				}
			}
			return true, nil
		}
		if resp.NotPublic {
			return false, errSteerNotPublicTurn
		}
		if resp.Unsupported {
			return false, runtime.ErrSteerUnsupported
		}
		if resp.Closed {
			lastErr = runtime.ErrSteerClosed
			continue
		}
		if resp.Error != "" {
			return false, errors.New(resp.Error)
		}
	}
	return false, lastErr
}

func cancelBridge(bc *handoff.BridgeClient, topicID, agentID string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return bc.Cancel(ctx, handoff.CancelRequest{TopicID: topicID, AgentID: agentID})
}

func (e *Engine) cancelRemote(topicID, agentID string) bool {
	e.mu.Lock()
	seen := map[*handoff.BridgeClient]struct{}{}
	var clients []*handoff.BridgeClient
	for k := range e.remoteSlots {
		if k.topicID != topicID || (agentID != "" && k.agentID != agentID) {
			continue
		}
		for _, bc := range e.remoteSlotClientsLocked(k) {
			if _, ok := seen[bc]; !ok {
				seen[bc] = struct{}{}
				clients = append(clients, bc)
			}
		}
	}
	e.mu.Unlock()

	for _, bc := range clients {
		_ = cancelBridge(bc, topicID, agentID)
	}
	return len(clients) > 0
}

func (e *Engine) tryQueueHandoffRemote(ctx context.Context, in QueueHandoffInput, fromID string) (QueueHandoffResult, bool, error) {
	key := slotKey{topicID: strings.TrimSpace(in.TopicID), agentID: fromID}
	e.mu.Lock()
	clients := e.remoteSlotClientsLocked(key)
	e.mu.Unlock()
	if len(clients) == 0 {
		return QueueHandoffResult{}, false, nil
	}

	req := handoff.HandoffRequest{
		TopicID:     key.topicID,
		FromAgentID: fromID,
		Targets:     in.Targets,
		Goal:        in.Goal,
		Effort:      in.Effort,
		ThenNotify:  in.ThenNotify,
		Title:       in.Title,
		Parallel:    in.Parallel,
	}
	for _, bc := range clients {
		callCtx, cancel := context.WithTimeout(ctx, 6*time.Second)
		resp, err := bc.QueueHandoff(callCtx, req)
		cancel()
		if err != nil {
			continue
		}
		if resp.OK {
			var dispatches []store.ActionDispatch
			if len(resp.Dispatches) > 0 {
				dispatches = make([]store.ActionDispatch, len(resp.Dispatches))
				for i, d := range resp.Dispatches {
					dispatches[i] = store.ActionDispatch{Target: d.Target, Goal: d.Goal, Effort: d.Effort}
				}
			}
			return QueueHandoffResult{
				FromAgentID: resp.FromAgentID,
				Action: store.ActionIntent{
					Action:     resp.Action,
					Targets:    resp.Targets,
					Goal:       resp.Goal,
					Effort:     resp.Effort,
					ThenNotify: resp.ThenNotify,
					Title:      resp.Title,
					Dispatches: dispatches,
				},
				AddedTargets:   resp.AddedTargets,
				UpdatedTargets: resp.UpdatedTargets,
			}, true, nil
		}
		if resp.Closed {
			continue
		}
		if resp.Error != "" {
			return QueueHandoffResult{}, true, errors.New(resp.Error)
		}
	}
	return QueueHandoffResult{}, false, nil
}

func (e *Engine) hasRemoteSlotLocked(key slotKey) bool { return len(e.remoteSlots[key]) > 0 }

func (e *Engine) forEachRemoteSlotLocked(fn func(slotKey, []*remoteSlot)) {
	for k, list := range e.remoteSlots {
		if len(list) > 0 {
			fn(k, list)
		}
	}
}

func (e *Engine) remoteSlotClientsLocked(key slotKey) []*handoff.BridgeClient {
	var out []*handoff.BridgeClient
	for _, rs := range e.remoteSlots[key] {
		if rs != nil && rs.client != nil {
			out = append(out, rs.client)
		}
	}
	return out
}

func (e *Engine) latestPublicRemoteMsgIDLocked(key slotKey) (string, bool) {
	list := e.remoteSlots[key]
	for i := len(list) - 1; i >= 0; i-- {
		if rs := list[i]; rs != nil && normalizeChannel(rs.channel) == store.ChannelPublic {
			return strings.TrimSpace(rs.messageID), true
		}
	}
	return "", false
}

func (e *Engine) firstRemoteTurnInfoLocked(key slotKey) (string, store.MessageChannel, bool) {
	for _, rs := range e.remoteSlots[key] {
		if rs != nil {
			return rs.messageID, normalizeChannel(rs.channel), true
		}
	}
	return "", "", false
}
