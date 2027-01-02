package engine

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type remoteSlot struct {
	upstreamID      int
	messageID       string
	channel         store.MessageChannel
	returnToAgentID string
	cwd             string
	recentPaths     []string
	delegated       bool
	client          *handoff.BridgeClient
	done            chan struct{}
	doneOnce        sync.Once
}

func (rs *remoteSlot) closeDone() {
	if rs != nil {
		rs.doneOnce.Do(func() {
			close(rs.done)
		})
	}
}

type upstreamBridge struct {
	id     int
	sock   string
	client *handoff.BridgeClient
	cancel context.CancelFunc
	slots  map[slotKey]*remoteSlot
}

// LocalActiveSlots returns a snapshot of locally executing (topicID, agentID, messageID) slots.
func (e *Engine) LocalActiveSlots() []handoff.ActiveSlot {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.localActiveSlotsLocked()
}

func (e *Engine) localActiveSlotsLocked() []handoff.ActiveSlot {
	var out []handoff.ActiveSlot
	e.forEachSlotLocked(func(k slotKey, s *agentSlot) {
		if s != nil && s.busy {
			out = append(out, handoff.ActiveSlot{
				TopicID:         k.topicID,
				AgentID:         k.agentID,
				MessageID:       s.activeMsgID,
				Channel:         string(s.effectiveChannel()),
				ReturnToAgentID: s.activeReturnTo,
				RecentPaths:     slices.Clone(s.recentPaths),
			})
		}
	})
	sortActiveSlots(out)
	return out
}

// ActiveSlots returns a snapshot of all currently executing (topicID, agentID, messageID) slots,
// including turns still draining in upstream predecessor instances.
func (e *Engine) ActiveSlots() []handoff.ActiveSlot {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.activeSlotsLocked()
}

func (e *Engine) activeSlotsLocked() []handoff.ActiveSlot {
	out := e.localActiveSlotsLocked()
	e.forEachRemoteSlotLocked(func(k slotKey, list []*remoteSlot) {
		for _, rs := range list {
			if rs == nil {
				continue
			}
			out = append(out, handoff.ActiveSlot{
				TopicID:         k.topicID,
				AgentID:         k.agentID,
				MessageID:       rs.messageID,
				Channel:         string(normalizeChannel(rs.channel)),
				ReturnToAgentID: rs.returnToAgentID,
			})
		}
	})
	sortActiveSlots(out)
	return out
}

// SnapshotHandover atomically captures both locally executing slots (plus any
// slots that finished after EnterDrainMode and await successor post-completion)
// and any still-draining upstream bridges so chained hot handovers preserve
// multi-generation in-flight turns without dropping post-completion actions.
func (e *Engine) SnapshotHandover() ([]handoff.ActiveSlot, []handoff.UpstreamBridge) {
	e.mu.Lock()
	defer e.mu.Unlock()
	local := e.localActiveSlotsLocked()
	if len(e.handover.drainedDuringHandover) > 0 {
		seen := make(map[slotKey]struct{}, len(local))
		for _, sl := range local {
			seen[slotKey{topicID: sl.TopicID, agentID: sl.AgentID}] = struct{}{}
		}
		for _, sl := range e.handover.drainedDuringHandover {
			key := slotKey{topicID: sl.TopicID, agentID: sl.AgentID}
			if _, ok := seen[key]; ok {
				continue
			}
			seen[key] = struct{}{}
			local = append(local, sl)
		}
		sortActiveSlots(local)
	}
	var upstreams []handoff.UpstreamBridge
	for _, up := range e.handover.upstreams {
		if up == nil {
			continue
		}
		if up.sock == "" && len(up.slots) == 0 {
			continue
		}
		slots := make([]handoff.ActiveSlot, 0, len(up.slots))
		for k, rs := range up.slots {
			if rs == nil {
				continue
			}
			slots = append(slots, handoff.ActiveSlot{
				TopicID:         k.topicID,
				AgentID:         k.agentID,
				MessageID:       rs.messageID,
				Channel:         string(normalizeChannel(rs.channel)),
				ReturnToAgentID: rs.returnToAgentID,
				RecentPaths:     slices.Clone(rs.recentPaths),
			})
		}
		if len(slots) == 0 {
			continue
		}
		sortActiveSlots(slots)
		upstreams = append(upstreams, handoff.UpstreamBridge{
			BridgeSock:  up.sock,
			ActiveSlots: slots,
		})
	}
	return local, upstreams
}

func (e *Engine) recordDrainedDuringHandoverLocked(topicID, agentID, msgID string, ch store.MessageChannel, returnTo string, fromDelegate bool) {
	if topicID == "" || agentID == "" {
		return
	}
	for i := range e.handover.drainedDuringHandover {
		cur := &e.handover.drainedDuringHandover[i]
		if cur.TopicID == topicID && cur.AgentID == agentID {
			if fromDelegate || cur.MessageID == "" {
				cur.MessageID = msgID
			}
			if ch != "" {
				cur.Channel = string(normalizeChannel(ch))
			}
			if returnTo != "" {
				cur.ReturnToAgentID = returnTo
			}
			return
		}
	}
	e.handover.drainedDuringHandover = append(e.handover.drainedDuringHandover, handoff.ActiveSlot{
		TopicID:         topicID,
		AgentID:         agentID,
		MessageID:       msgID,
		Channel:         string(normalizeChannel(ch)),
		ReturnToAgentID: returnTo,
	})
}

func sortActiveSlots(slots []handoff.ActiveSlot) {
	sort.Slice(slots, func(i, j int) bool {
		if slots[i].TopicID != slots[j].TopicID {
			return slots[i].TopicID < slots[j].TopicID
		}
		if slots[i].AgentID != slots[j].AgentID {
			return slots[i].AgentID < slots[j].AgentID
		}
		return slots[i].MessageID < slots[j].MessageID
	})
}

// ActiveTopicIDs returns sorted unique topic IDs currently executing (locally or draining remotely).
func (e *Engine) ActiveTopicIDs() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.activeTopicIDsLocked()
}

// PauseForReset checks local and predecessor turns under the same lock as enqueue.
func (e *Engine) PauseForReset() ([]string, func()) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if ids := e.activeTopicIDsLocked(); len(ids) > 0 {
		return ids, nil
	}
	e.handover.resetPending = true
	return nil, func() { e.mu.Lock(); e.handover.resetPending = false; e.mu.Unlock() }
}

func (e *Engine) activeTopicIDsLocked() []string {
	seen := map[string]struct{}{}
	e.forEachPendingRestartLocked(func(k slotKey, _ PlannedRestartTurn) {
		seen[k.topicID] = struct{}{}
	})
	e.forEachSlotLocked(func(k slotKey, s *agentSlot) {
		if s != nil && s.busy {
			seen[k.topicID] = struct{}{}
		}
	})
	e.forEachRemoteSlotLocked(func(k slotKey, _ []*remoteSlot) {
		seen[k.topicID] = struct{}{}
	})
	out := make([]string, 0, len(seen))
	for id := range seen {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

// EnterDrainMode puts the engine into handover drain mode: in-flight turns keep
// running to completion, SSE events are mirrored via bridge, completed slots
// emit slot_drained, and follow-up handoff/parallel hops are delegated to the successor.
func (e *Engine) EnterDrainMode(bridge *handoff.BridgeServer) {
	e.mu.Lock()
	e.handover.draining = true
	e.handover.drainedDuringHandover = nil
	e.handover.onSlotDrained = func(topicID, agentID, msgID string) {
		if bridge != nil {
			bridge.Emit(handoff.BridgeEvent{
				Kind:      "slot_drained",
				TopicID:   topicID,
				AgentID:   agentID,
				MessageID: msgID,
			})
		}
	}
	e.handover.onDelegate = func(topicID, speakerID, replyMsgID, returnToAgentID string) {
		e.mu.Lock()
		if e.handover.draining {
			e.recordDrainedDuringHandoverLocked(topicID, speakerID, replyMsgID, store.ChannelPublic, returnToAgentID, true)
		}
		e.mu.Unlock()
		if bridge != nil {
			bridge.Emit(handoff.BridgeEvent{
				Kind:            "delegate",
				TopicID:         topicID,
				SpeakerID:       speakerID,
				ReplyMsgID:      replyMsgID,
				ReturnToAgentID: returnToAgentID,
			})
		}
	}
	e.mu.Unlock()
	e.stopAllTopicWakeTimers()

	e.FlushActiveStreams()

	if bridge != nil {
		e.broker.SetTap(func(topicID string, ev SSEEvent) {
			raw, err := json.Marshal(ev.Data)
			if err != nil {
				return
			}
			bridge.Emit(handoff.BridgeEvent{
				Kind:      "sse",
				TopicID:   topicID,
				EventType: ev.Type,
				EventData: raw,
			})
		})
	}
}

// ExitDrainMode reverts EnterDrainMode if a handover fails before the successor takes over,
// reconciling any turns that finished and deferred post-completion during the failed attempt.
func (e *Engine) ExitDrainMode() {
	e.broker.SetTap(nil)
	e.mu.Lock()
	pending := e.handover.drainedDuringHandover
	e.handover.drainedDuringHandover = nil
	e.handover.draining = false
	e.handover.onSlotDrained = nil
	e.handover.onDelegate = nil
	e.mu.Unlock()

	if e.isStopping() {
		return
	}
	e.ResumeTopicWakes(context.Background())
	for _, sl := range pending {
		e.reconcileCompletedUpstreamSlot(sl.TopicID, sl.AgentID, sl.MessageID, normalizeChannel(store.MessageChannel(sl.Channel)), sl.ReturnToAgentID)
	}
}

// NewDrainBridgeHandler returns a handoff.BridgeHandler backed by this engine
// so the successor can forward Steer and Cancel requests to draining turns.
func (e *Engine) NewDrainBridgeHandler() handoff.BridgeHandler {
	return engineBridgeHandler{eng: e}
}

type engineBridgeHandler struct {
	eng *Engine
}

func (h engineBridgeHandler) Steer(_ context.Context, req handoff.SteerRequest) handoff.SteerResponse {
	atts := make([]runtime.Attachment, 0, len(req.Attachments))
	for _, a := range req.Attachments {
		atts = append(atts, runtime.Attachment{
			Name:     a.Name,
			MimeType: a.MimeType,
			Size:     a.Size,
			Path:     a.Path,
			IsImage:  a.IsImage,
			IsText:   a.IsText,
			Lines:    a.Lines,
		})
	}
	splitSegment := req.SplitSegment || strings.TrimSpace(req.SteerPreview) != "" || strings.TrimSpace(req.SteerSender) != ""
	deferSplit := false
	if splitSegment && strings.TrimSpace(req.SeenMsgID) != "" {
		if m, gErr := h.eng.store.GetMessage(context.Background(), req.SeenMsgID); gErr == nil {
			deferSplit = m.SenderType == store.SenderSystem
		}
	}
	ok, err := h.eng.steerLocal(steerRequest{
		topicID:      req.TopicID,
		agentID:      req.AgentID,
		text:         req.Text,
		seenMsgID:    req.SeenMsgID,
		attachments:  atts,
		publicOnly:   req.PublicOnly,
		splitSegment: splitSegment,
		deferSplit:   deferSplit,
	})
	if ok {
		return handoff.SteerResponse{OK: true}
	}
	resp := handoff.SteerResponse{OK: false}
	if err != nil {
		resp.Error = err.Error()
		if errors.Is(err, runtime.ErrSteerUnsupported) {
			resp.Unsupported = true
		}
		if errors.Is(err, runtime.ErrSteerClosed) {
			resp.Closed = true
		}
		if errors.Is(err, errSteerNotPublicTurn) {
			resp.NotPublic = true
		}
	}
	return resp
}

func (h engineBridgeHandler) Cancel(_ context.Context, req handoff.CancelRequest) {
	h.eng.cancelSlots(req.TopicID, req.AgentID)
}

func (h engineBridgeHandler) QueueHandoff(ctx context.Context, req handoff.HandoffRequest) handoff.HandoffResponse {
	res, err := h.eng.QueueHandoff(ctx, QueueHandoffInput{
		TopicID:     req.TopicID,
		FromAgentID: req.FromAgentID,
		Targets:     req.Targets,
		Goal:        req.Goal,
		Effort:      req.Effort,
		ThenNotify:  req.ThenNotify,
		Title:       req.Title,
		Parallel:    req.Parallel,
	})
	if err != nil {
		return handoff.HandoffResponse{
			OK:     false,
			Closed: errors.Is(err, errNotInActiveTurn),
			Error:  err.Error(),
		}
	}
	var dispatches []handoff.HandoffDispatch
	if len(res.Action.Dispatches) > 0 {
		dispatches = make([]handoff.HandoffDispatch, len(res.Action.Dispatches))
		for i, d := range res.Action.Dispatches {
			dispatches[i] = handoff.HandoffDispatch{Target: d.Target, Goal: d.Goal, Effort: d.Effort}
		}
	}
	return handoff.HandoffResponse{
		OK:             true,
		FromAgentID:    res.FromAgentID,
		Action:         res.Action.Action,
		Targets:        res.Action.Targets,
		Goal:           res.Action.Goal,
		Effort:         res.Action.Effort,
		ThenNotify:     res.Action.ThenNotify,
		Title:          res.Action.Title,
		Dispatches:     dispatches,
		AddedTargets:   res.AddedTargets,
		UpdatedTargets: res.UpdatedTargets,
	}
}

func (e *Engine) isDraining() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.handover.draining
}

func (e *Engine) getOnSlotDrained() func(topicID, agentID, msgID string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.handover.onSlotDrained
}

func (e *Engine) getOnDelegate() func(topicID, speakerID, replyMsgID, returnToAgentID string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.handover.onDelegate
}

// Serialize a single dispatch with the next snapshot. Never hold ioMu during
// staggering or while waiting for a cancelled relaunch to release its manifest.
func (e *Engine) lockRestartDispatch(ctx context.Context, shutdown <-chan struct{}) bool {
	for {
		e.plannedRestart.ioMu.Lock()
		e.mu.Lock()
		active, expires := e.plannedRestart.active, e.plannedRestart.expiresAt
		e.mu.Unlock()
		if active == nil {
			return true
		}
		e.plannedRestart.ioMu.Unlock()
		select {
		case <-shutdown:
			return false
		case <-ctx.Done():
			return false
		case <-active:
		case <-time.After(time.Until(expires)):
			e.isPlannedRestartActive()
		}
	}
}

func (e *Engine) busySlotLocked(key slotKey) *agentSlot {
	if s := e.slotLocked(key); s != nil && s.busy {
		return s
	}
	return nil
}

func (e *Engine) activeThread(topicID, agentID, kind string) (string, string) {
	if topicID == "" || agentID == "" {
		return "", ""
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if s := e.busySlotLocked(slotKey{topicID: topicID, agentID: agentID}); s != nil && s.thread.kind == kind {
		return s.thread.deviceID, s.thread.threadID
	}
	return "", ""
}

func (e *Engine) setTurnPing(topicID, agentID, reason string) string {
	e.mu.Lock()
	defer e.mu.Unlock()
	if s := e.busySlotLocked(slotKey{topicID: topicID, agentID: agentID}); s != nil {
		s.pingReason = reason
		return s.activeMsgID
	}
	return ""
}

// A deferred card needs a streaming host. An immediately published card
// also suppresses automatic handoff while a local turn is starting.
func (e *Engine) markSlotProposedApproval(topicID, agentID string, deferred bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if s := e.busySlotLocked(slotKey{topicID: topicID, agentID: agentID}); s != nil && (!deferred || s.activeMsgID != "") {
		s.proposedApproval = true
	}
}

// MarkPeerReplySentOutOfBand prevents the local summary from being sent to the peer a second time.
func (e *Engine) MarkPeerReplySentOutOfBand(topicID, agentID string) {
	key := slotKey{topicID: strings.TrimSpace(topicID), agentID: strings.TrimSpace(agentID)}
	if key.topicID == "" || key.agentID == "" {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if s := e.busySlotLocked(key); s != nil {
		s.peerRepliedOutOfBand = true
	}
}

func (e *Engine) activeSegments() []*runSegment {
	e.mu.Lock()
	defer e.mu.Unlock()
	var segs []*runSegment
	e.forEachSlotLocked(func(_ slotKey, s *agentSlot) {
		if s != nil && s.busy && s.activeSeg != nil {
			segs = append(segs, s.activeSeg)
		}
	})
	return segs
}

func (e *Engine) topicStopEpochValue(topicID string) uint64 {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.topicStopEpochLocked(topicID)
}

func (e *Engine) isResetPending() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.handover.resetPending
}

func (e *Engine) setSlotActiveRoute(s *agentSlot, adapter, accountID string) {
	e.mu.Lock()
	s.activeAdapter = strings.ToLower(strings.TrimSpace(adapter))
	s.activeAccountID = strings.TrimSpace(accountID)
	e.mu.Unlock()
}

// activeApprovalHost resolves the currently executing public/local turn for (topic, agent).
// A local slot blocked in waitForPredecessorSlots has activeMsgID == "", so an active draining
// remoteSlot takes precedence and never binds a predecessor's card to a queued successor turn.
func (e *Engine) activeApprovalHost(topicID, agentID string) (msgID string, deferDecision bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	key := slotKey{topicID: topicID, agentID: agentID}
	if s := e.busySlotLocked(key); s != nil && s.activeMsgID != "" {
		return s.activeMsgID, s.active != nil && !s.finalizing && s.effectiveChannel() == store.ChannelPublic
	}
	return e.latestPublicRemoteMsgIDLocked(key)
}

func (e *Engine) activeAgents(topicID string, publicOnly bool) []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	if ids := e.activeAgentsByTopicLocked(publicOnly)[topicID]; len(ids) > 0 {
		return ids
	}
	return []string{}
}

func remoteSlotsPublic(list []*remoteSlot) bool {
	for _, rs := range list {
		if rs != nil && normalizeChannel(rs.channel) == store.ChannelPublic {
			return true
		}
	}
	return false
}

func (e *Engine) ActiveAgentsByTopic() map[string][]string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.activeAgentsByTopicLocked(false)
}

func (e *Engine) activeAgentsByTopicLocked(publicOnly bool) map[string][]string {
	byTopic := map[string]map[string]struct{}{}
	add := func(topicID, agentID string) {
		set, ok := byTopic[topicID]
		if !ok {
			set = map[string]struct{}{}
			byTopic[topicID] = set
		}
		set[agentID] = struct{}{}
	}
	e.forEachSlotLocked(func(k slotKey, s *agentSlot) {
		if s.busy && (!publicOnly || s.effectiveChannel() == store.ChannelPublic) {
			add(k.topicID, k.agentID)
		}
	})
	e.forEachRemoteSlotLocked(func(k slotKey, list []*remoteSlot) {
		if !publicOnly || remoteSlotsPublic(list) {
			add(k.topicID, k.agentID)
		}
	})
	out := make(map[string][]string, len(byTopic))
	for topicID, set := range byTopic {
		ids := make([]string, 0, len(set))
		for id := range set {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		out[topicID] = ids
	}
	return out
}

func (e *Engine) ActiveAgentStates(topicID string) map[string]ActiveAgentState {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := map[string]ActiveAgentState{}
	e.forEachSlotLocked(func(k slotKey, s *agentSlot) {
		if k.topicID != topicID || !s.busy {
			return
		}
		st := ActiveAgentState{AgentID: k.agentID, MessageID: s.activeMsgID, Activity: s.lastActivity, StartedAt: s.startedAt}
		if !s.lastEventAt.IsZero() {
			ts := s.lastEventAt
			st.LastEventAt = &ts
		}
		out[k.agentID] = st
	})
	return out
}

func (e *Engine) snapshotActiveByTopic() map[string][]slotActivitySnapshot {
	var byTopic map[string][]slotActivitySnapshot
	e.mu.Lock()
	e.forEachSlotLocked(func(k slotKey, s *agentSlot) {
		if s == nil || !s.busy {
			return
		}
		if byTopic == nil {
			byTopic = map[string][]slotActivitySnapshot{}
		}
		byTopic[k.topicID] = append(byTopic[k.topicID], slotActivitySnapshot{
			agentID:     k.agentID,
			channel:     s.effectiveChannel(),
			activity:    s.lastActivity,
			recentTools: slices.Clone(s.recentTools),
			recentPaths: slices.Clone(s.recentPaths),
			liveTail:    s.liveTail,
			startedAt:   s.startedAt,
			lastEventAt: s.lastEventAt,
		})
	})
	e.mu.Unlock()
	for tid := range byTopic {
		sort.Slice(byTopic[tid], func(i, j int) bool {
			return byTopic[tid][i].agentID < byTopic[tid][j].agentID
		})
	}
	return byTopic
}
