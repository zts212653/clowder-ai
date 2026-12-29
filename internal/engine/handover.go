package engine

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"sync"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type remoteSlot struct {
	upstreamID int
	messageID  string
	channel    store.MessageChannel
	client     *handoff.BridgeClient
	done       chan struct{}
	doneOnce   sync.Once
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
	out := make([]handoff.ActiveSlot, 0, len(e.slots))
	for k, s := range e.slots {
		if s != nil && s.busy {
			out = append(out, handoff.ActiveSlot{
				TopicID:   k.topicID,
				AgentID:   k.agentID,
				MessageID: s.activeMsgID,
				Channel:   string(s.effectiveChannel()),
			})
		}
	}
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
	for k, list := range e.remoteSlots {
		for _, rs := range list {
			if rs == nil {
				continue
			}
			out = append(out, handoff.ActiveSlot{
				TopicID:   k.topicID,
				AgentID:   k.agentID,
				MessageID: rs.messageID,
				Channel:   string(normalizeChannel(rs.channel)),
			})
		}
	}
	sortActiveSlots(out)
	return out
}

// SnapshotHandover atomically captures both locally executing slots and any still-draining
// upstream bridges so chained hot handovers preserve multi-generation in-flight turns.
func (e *Engine) SnapshotHandover() ([]handoff.ActiveSlot, []handoff.UpstreamBridge) {
	e.mu.Lock()
	defer e.mu.Unlock()
	local := e.localActiveSlotsLocked()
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
				TopicID:   k.topicID,
				AgentID:   k.agentID,
				MessageID: rs.messageID,
				Channel:   string(normalizeChannel(rs.channel)),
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
	for k, s := range e.slots {
		if s != nil && s.busy {
			seen[k.topicID] = struct{}{}
		}
	}
	for k, list := range e.remoteSlots {
		if len(list) > 0 {
			seen[k.topicID] = struct{}{}
		}
	}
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
	e.handover.onDelegate = func(topicID, speakerID, replyMsgID string) {
		if bridge != nil {
			bridge.Emit(handoff.BridgeEvent{
				Kind:       "delegate",
				TopicID:    topicID,
				SpeakerID:  speakerID,
				ReplyMsgID: replyMsgID,
			})
		}
	}
	e.mu.Unlock()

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

// ExitDrainMode reverts EnterDrainMode if a handover fails before the successor takes over.
func (e *Engine) ExitDrainMode() {
	e.broker.SetTap(nil)
	e.mu.Lock()
	e.handover.draining = false
	e.handover.onSlotDrained = nil
	e.handover.onDelegate = nil
	e.mu.Unlock()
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

func (e *Engine) getOnDelegate() func(topicID, speakerID, replyMsgID string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.handover.onDelegate
}
