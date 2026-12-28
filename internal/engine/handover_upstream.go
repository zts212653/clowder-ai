package engine

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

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
	e.mu.Lock()
	if e.handover.shuttingDown {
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
			upstreamID: up.id,
			messageID:  sl.MessageID,
			channel:    normalizeChannel(store.MessageChannel(sl.Channel)),
			client:     client,
			done:       make(chan struct{}),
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
		if e.isDraining() {
			if onDel := e.getOnDelegate(); onDel != nil {
				onDel(ev.TopicID, ev.SpeakerID, ev.ReplyMsgID)
				return
			}
		}
		if !e.markDelegateSeen(ev.ReplyMsgID) {
			return
		}
		if !e.startTask() {
			return
		}
		e.beginIngressDelegate(ev.TopicID)
		go func() {
			defer e.finishTask()
			defer e.finishIngressDelegate(ev.TopicID)
			e.handleDelegatedPostCompletion(ev.TopicID, ev.SpeakerID, ev.ReplyMsgID)
		}()
	}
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
	}
	e.mu.Unlock()

	if target != nil {
		target.closeDone()
		if msgID != "" && !e.isStopping() {
			msg, err := e.store.GetMessage(context.Background(), msgID)
			if err == nil {
				if msg.Status == store.StatusComplete {
					// Idempotent fallback when draining an older predecessor that predates deferred approvals.
					e.publishDeferredApprovalsForTurn(context.Background(), key.topicID, key.agentID, msg.ID, []string{msg.ID})
				} else if msg.Status == store.StatusInterrupted && msg.Channel != store.ChannelDM {
					e.settleWorkingTopicIfIdle(key.topicID)
				}
			}
		}
		e.scheduleDrainTopic(key.topicID)
		return true
	}
	return false
}

func (e *Engine) markDelegateSeen(replyMsgID string) bool {
	if replyMsgID == "" {
		return true
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.handover.seenDelegates == nil {
		e.handover.seenDelegates = map[string]struct{}{}
	}
	if _, seen := e.handover.seenDelegates[replyMsgID]; seen {
		return false
	}
	if len(e.handover.seenDelegates) >= 256 {
		e.handover.seenDelegates = map[string]struct{}{}
	}
	e.handover.seenDelegates[replyMsgID] = struct{}{}
	return true
}

func (e *Engine) handleDelegatedPostCompletion(topicID, speakerID, replyMsgID string) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	speaker, err := e.store.GetResolvedAgent(ctx, speakerID)
	if err != nil {
		return
	}
	reply, err := e.store.GetMessage(ctx, replyMsgID)
	if err != nil {
		return
	}
	if reply.Status == store.StatusError {
		e.maybeNotifySpawnReturnOnError(ctx, topicID, speaker.ID, reply, reply.ErrorText)
		return
	}
	if reply.SenderType != store.SenderAgent {
		note := i18n.Pick(e.resolvedLocale(ctx), "插话发生在回合收尾，自动续跑回复", "Steer arrived at turn end; continuing in a new turn")
		_ = e.dispatch(dispatchRequest{
			topicID:       topicID,
			targets:       []string{speaker.ID},
			mode:          ModeExecute,
			trigger:       reply,
			critique:      hasTag(reply.Content, "critique"),
			routingNote:   note,
			prioritizeIDs: map[string]bool{speaker.ID: true},
		})
		return
	}
	suppressReturn := e.publishDeferredApprovalsForTurn(ctx, topicID, speaker.ID, reply.ID, []string{reply.ID}) > 0
	allAgents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return
	}
	e.handlePostCompletionWithReturn(topicID, speaker, reply, allAgents, "", suppressReturn)
}

func (e *Engine) detachUpstream(up *upstreamBridge) {
	_, _ = e.clearUpstream(up)
}

func (e *Engine) finishUpstreamDrain(up *upstreamBridge) {
	if !e.startTask() {
		e.detachUpstream(up)
		return
	}
	defer e.finishTask()
	abandonedSlots, abandonedTopics := e.clearUpstream(up)
	if len(abandonedSlots) == 0 {
		return
	}
	// Mark only the specific streaming messages owned by this disconnected upstream;
	// siblings running locally or on healthy upstream bridges remain untouched.
	interruptedTopics := e.store.MarkSpecificStreamingMessagesInterrupted(context.Background(), abandonedSlots)
	interruptedSet := make(map[string]struct{}, len(interruptedTopics))
	for _, topicID := range interruptedTopics {
		interruptedSet[topicID] = struct{}{}
		if tp, err := e.store.GetTopic(context.Background(), topicID); err == nil {
			e.publishTopicUpdated(tp)
		}
	}
	// If all abandoned slots had already finalized before bridge EOF, settle any working
	// topic cleanly when no other local or remote slot remains active.
	for _, topicID := range abandonedTopics {
		if _, ok := interruptedSet[topicID]; ok {
			continue
		}
		e.settleWorkingTopicIfIdle(topicID)
	}
	// Every abandoned topic just changed shape (interrupted slots or a settled idle):
	// re-evaluate ingress roots so external subscribers observe the terminal error or
	// completion. While draining this only advances progress cursors; the terminal
	// cursor is recorded by RecoverIngressReplies once the handover finishes.
	for _, topicID := range abandonedTopics {
		e.recordIngressReplies(topicID)
	}
}

func (e *Engine) clearUpstream(up *upstreamBridge) (abandonedSlots []store.InterruptedSlot, abandonedTopics []string) {
	if up == nil {
		return nil, nil
	}
	e.mu.Lock()
	topicSeen := map[string]struct{}{}
	var toClose []*remoteSlot
	for k, rs := range up.slots {
		msgID := ""
		if rs != nil {
			msgID = rs.messageID
			toClose = append(toClose, rs)
		}
		abandonedSlots = append(abandonedSlots, store.InterruptedSlot{
			TopicID:   k.topicID,
			AgentID:   k.agentID,
			MessageID: msgID,
		})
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
	for _, rs := range toClose {
		rs.closeDone()
	}
	for _, sl := range abandonedSlots {
		if sl.MessageID != "" {
			e.unregisterStream(sl.MessageID)
		}
	}
	return abandonedSlots, abandonedTopics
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
	for k, list := range e.remoteSlots {
		if k.topicID != topicID || (agentID != "" && k.agentID != agentID) {
			continue
		}
		for _, rs := range list {
			if rs == nil || rs.client == nil {
				continue
			}
			if _, ok := seen[rs.client]; !ok {
				seen[rs.client] = struct{}{}
				clients = append(clients, rs.client)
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
	list := e.remoteSlots[key]
	clients := make([]*handoff.BridgeClient, 0, len(list))
	for _, rs := range list {
		if rs != nil && rs.client != nil {
			clients = append(clients, rs.client)
		}
	}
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
	var lastErr error
	for _, bc := range clients {
		callCtx, cancel := context.WithTimeout(ctx, 6*time.Second)
		resp, err := bc.QueueHandoff(callCtx, req)
		cancel()
		if err != nil {
			lastErr = err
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
	if lastErr != nil {
		return QueueHandoffResult{}, false, nil
	}
	return QueueHandoffResult{}, false, nil
}
