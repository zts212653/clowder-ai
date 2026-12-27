package engine

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func summarizeSteerPreview(content string, attachments []store.Attachment) string {
	collapsed := strings.Join(strings.Fields(strings.TrimSpace(content)), " ")
	if collapsed != "" {
		runes := []rune(collapsed)
		if len(runes) > 84 {
			return string(runes[:83]) + "…"
		}
		return collapsed
	}
	if len(attachments) > 0 {
		return fmt.Sprintf("[%d 个附件]", len(attachments))
	}
	return ""
}

var errSteerNotPublicTurn = errors.New("steer target is running a non-public turn")

// trySteerActive attempts a live mid-turn Steer() on an active agent run (local or
// draining remotely in a predecessor instance) without holding e.mu across I/O.
// On success, it marks ONLY the steered message ID as seen so concurrent peer messages are never skipped.
func (e *Engine) trySteerActive(topicID, agentID, steerText, seenMsgID string, splitSegment bool, attachments ...runtime.Attachment) (bool, error) {
	return e.trySteerActiveWithEventMeta(topicID, agentID, steerText, seenMsgID, splitSegment, nil, attachments...)
}

func (e *Engine) trySteerActiveWithEventMeta(topicID, agentID, steerText, seenMsgID string, splitSegment bool, eventMeta *store.EventMeta, attachments ...runtime.Attachment) (bool, error) {
	if e.hasRemoteSlot(topicID, agentID) {
		return e.trySteerRemote(topicID, agentID, steerText, seenMsgID, splitSegment, false, attachments...)
	}
	return e.trySteerLocalWithGuardAndMeta(topicID, agentID, steerText, seenMsgID, splitSegment, nil, eventMeta, attachments...)
}

// trySteerPublicActive steers only into a public-channel turn; busy DM turns return errSteerNotPublicTurn.
func (e *Engine) trySteerPublicActive(topicID, agentID, steerText, seenMsgID string, splitSegment bool, attachments ...runtime.Attachment) (bool, error) {
	return e.trySteerPublicActiveWithEventMeta(topicID, agentID, steerText, seenMsgID, splitSegment, nil, attachments...)
}

func (e *Engine) trySteerPublicActiveWithEventMeta(topicID, agentID, steerText, seenMsgID string, splitSegment bool, eventMeta *store.EventMeta, attachments ...runtime.Attachment) (bool, error) {
	if e.hasRemoteSlot(topicID, agentID) {
		return e.trySteerRemote(topicID, agentID, steerText, seenMsgID, splitSegment, true, attachments...)
	}
	return e.trySteerLocalPublic(topicID, agentID, steerText, seenMsgID, splitSegment, eventMeta, attachments...)
}

func (e *Engine) trySteerLocalPublic(topicID, agentID, steerText, seenMsgID string, splitSegment bool, eventMeta *store.EventMeta, attachments ...runtime.Attachment) (bool, error) {
	notPublic := false
	allowLocked := func(s *agentSlot) bool {
		if normalizeChannel(s.activeChannel) != store.ChannelPublic {
			notPublic = true
			return false
		}
		return true
	}
	ok, err := e.trySteerLocalWithGuardAndMeta(topicID, agentID, steerText, seenMsgID, splitSegment, allowLocked, eventMeta, attachments...)
	if !ok && notPublic && (err == nil || errors.Is(err, runtime.ErrSteerClosed)) {
		return false, errSteerNotPublicTurn
	}
	return ok, err
}

func (e *Engine) trySteerLocal(topicID, agentID, steerText, seenMsgID string, splitSegment bool, attachments ...runtime.Attachment) (bool, error) {
	return e.trySteerLocalWithGuardAndMeta(topicID, agentID, steerText, seenMsgID, splitSegment, nil, nil, attachments...)
}

func (e *Engine) trySteerLocalWithGuard(topicID, agentID, steerText, seenMsgID string, splitSegment bool, allowLocked func(*agentSlot) bool, attachments ...runtime.Attachment) (bool, error) {
	return e.trySteerLocalWithGuardAndMeta(topicID, agentID, steerText, seenMsgID, splitSegment, allowLocked, nil, attachments...)
}

func (e *Engine) trySteerLocalWithGuardAndMeta(topicID, agentID, steerText, seenMsgID string, splitSegment bool, allowLocked func(*agentSlot) bool, eventMeta *store.EventMeta, attachments ...runtime.Attachment) (bool, error) {
	key := slotKey{topicID: topicID, agentID: agentID}
	e.mu.Lock()
	expired := e.expirePlannedRestartLocked(time.Now().UTC())
	if e.handover.shuttingDown {
		e.mu.Unlock()
		if expired {
			e.deleteExpiredPlannedRestartSetting()
		}
		return false, errors.New("engine is shutting down")
	}
	s := e.slots[key]
	var h runtime.RunHandle
	var seg *runSegment
	var readyCh <-chan struct{}
	if s != nil && s.busy {
		if allowLocked != nil && !allowLocked(s) {
			e.mu.Unlock()
			if expired {
				e.deleteExpiredPlannedRestartSetting()
			}
			return false, nil
		}
		h = s.handle
		seg = s.activeSeg
		readyCh = s.handleReady
	}
	e.mu.Unlock()
	if expired {
		e.deleteExpiredPlannedRestartSetting()
	}

	if h == nil && readyCh != nil {
		waitTimer := time.NewTimer(3 * time.Second)
		select {
		case <-readyCh:
			waitTimer.Stop()
			e.mu.Lock()
			if s := e.slots[key]; s != nil && s.busy {
				if allowLocked == nil || allowLocked(s) {
					h = s.handle
					seg = s.activeSeg
				}
			}
			e.mu.Unlock()
		case <-waitTimer.C:
		}
	}

	if h == nil {
		return false, runtime.ErrSteerClosed
	}

	var steerTok uint64
	if splitSegment && seg != nil {
		steerTok = seg.beginSteerWithMeta(seenMsgID, eventMeta)
	}
	steerCtx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	if err := h.Steer(steerCtx, steerText, attachments...); err != nil {
		if steerTok != 0 {
			seg.cancelSteer(steerTok)
		}
		if errors.Is(err, runtime.ErrSteerUnsupported) {
			applog.Debug("engine", "steer.unsupported", "topic", applog.ShortID(topicID), "agent", agentID)
		} else {
			applog.Warn("engine", "steer.fail", "topic", applog.ShortID(topicID), "agent", agentID, "err", err)
		}
		return false, err
	}
	if splitSegment && seg != nil {
		if !seg.commitSteerWithMeta(steerTok, seenMsgID, eventMeta) {
			return false, runtime.ErrSteerClosed
		}
	}
	applog.Info("engine", "steer.sent", "topic", applog.ShortID(topicID), "agent", agentID)
	if strings.TrimSpace(seenMsgID) != "" {
		_ = e.store.MarkMessagesSeen(context.Background(), topicID, agentID, []string{seenMsgID})
	}
	return true, nil
}

func (e *Engine) commitSteerSegment(topicID, agentID, msgID string) {
	if strings.TrimSpace(msgID) == "" {
		return
	}
	e.mu.Lock()
	var seg *runSegment
	if s := e.slots[slotKey{topicID: topicID, agentID: agentID}]; s != nil && s.busy {
		seg = s.activeSeg
	}
	e.mu.Unlock()
	seg.commitSteer(0, msgID)
}

func (tr *turnRunner) tryRecoverUnansweredHumanSteer(tailMsg store.Message, unansweredSteerIDs []string, sig turnSlotSignals) bool {
	if tr.channel != store.ChannelPublic || sig.act != nil || sig.pingReason != "" {
		return false
	}
	e := tr.e
	e.mu.Lock()
	draining := e.handover.draining
	stopping := e.handover.shuttingDown || e.handover.resetPending
	e.mu.Unlock()
	if stopping {
		return false
	}
	task := tr.task
	ctx := context.Background()

	candidates := append([]string(nil), unansweredSteerIDs...)
	if tid := strings.TrimSpace(tailMsg.TriggerMessageID); tid != "" && !slices.Contains(candidates, tid) {
		candidates = append(candidates, tid)
	}
	var steerMsg store.Message
	var unmarkIDs []string
	for _, id := range candidates {
		id = strings.TrimSpace(id)
		if id == "" || id == task.trigger.ID {
			continue
		}
		m, err := e.store.GetMessage(ctx, id)
		if err != nil || m.TopicID != task.topicID || m.Channel != store.ChannelPublic {
			continue
		}
		if !((!sig.proposedApproval && m.SenderType == store.SenderUser) || isWakeableApprovalReceipt(ctx, e.store, m)) {
			continue
		}
		unmarkIDs = append(unmarkIDs, m.ID)
		if steerMsg.ID == "" || m.Seq >= steerMsg.Seq {
			steerMsg = m
		}
	}
	if steerMsg.ID == "" {
		return false
	}
	if tp, tErr := e.store.GetTopic(ctx, task.topicID); tErr != nil || tp.Archived {
		return false
	}
	_ = e.store.UnmarkMessagesSeen(ctx, task.topicID, tr.agent.ID, unmarkIDs)
	if draining {
		if onDel := e.getOnDelegate(); onDel != nil {
			onDel(task.topicID, tr.agent.ID, steerMsg.ID)
			return true
		}
		return false
	}
	note := i18n.Pick(tr.turnLocale, "插话发生在回合收尾，自动续跑回复", "Steer arrived at turn end; continuing in a new turn")
	if err := e.dispatchTargetsWithPriority(
		task.topicID,
		[]string{tr.agent.ID},
		ModeExecute,
		steerMsg,
		hasTag(steerMsg.Content, "critique"),
		"",
		note,
		0,
		task.returnToAgentID,
		map[string]bool{tr.agent.ID: true},
	); err != nil {
		return false
	}
	applog.Info("engine", "steer.empty_tail_recover",
		"topic", applog.ShortID(task.topicID),
		"agent", tr.agent.ID,
		"steerMsg", applog.ShortID(steerMsg.ID),
		"unmarked", len(unmarkIDs),
	)
	return true
}

func toRuntimeAttachments(atts []store.Attachment) []runtime.Attachment {
	if len(atts) == 0 {
		return nil
	}
	out := make([]runtime.Attachment, 0, len(atts))
	for _, a := range atts {
		out = append(out, runtime.Attachment{
			Name:     a.Name,
			MimeType: a.MimeType,
			Size:     a.Size,
			Path:     a.Path,
			IsImage:  a.IsImage,
			IsText:   a.IsText,
			Lines:    a.Lines,
		})
	}
	return out
}

func (e *Engine) interruptSlotForReplace(topicID, agentID string) bool {
	interrupted := false
	e.mu.Lock()
	if s := e.slots[slotKey{topicID: topicID, agentID: agentID}]; s != nil && s.busy && s.active != nil {
		s.active()
		interrupted = true
	}
	e.mu.Unlock()
	if e.hasRemoteSlot(topicID, agentID) {
		e.cancelRemote(topicID, agentID)
		interrupted = true
	}
	if interrupted {
		applog.Info("engine", "turn.replace", "topic", applog.ShortID(topicID), "agent", agentID)
	}
	return interrupted
}

// cancelSlots stops running agent(s) and clears pending queues without touching topic DB state.
func (e *Engine) cancelSlots(topicID, agentID string) {
	e.mu.Lock()
	if agentID == "" {
		e.bumpStopEpochLocked(topicID)
		e.cancelEndlessTimerLocked(topicID)
	}
	for k, s := range e.slots {
		if k.topicID != topicID {
			continue
		}
		if agentID != "" && k.agentID != agentID {
			continue
		}
		e.interruptQueueLocked(s)
		if s.active != nil {
			s.active()
		}
	}
	e.mu.Unlock()
}

func (e *Engine) bumpStopEpochLocked(topicID string) {
	if e.slotCoord.topicStopEpoch == nil {
		e.slotCoord.topicStopEpoch = map[string]uint64{}
	}
	e.slotCoord.topicStopEpoch[topicID]++
}

func (e *Engine) interruptQueueLocked(s *agentSlot) {
	for _, pending := range s.queue {
		e.finishLocked(pending, store.StatusInterrupted, false)
	}
	s.queue = nil
}

// OnAgentDeleted cancels any active/queued runs for a deleted agent, stops any
// disabled endless timers, broadcasts updated topic/queue snapshots, and resumes
// queue draining for remaining agents.
func (e *Engine) OnAgentDeleted(ctx context.Context, agentID string, cleanup store.AgentDeleteCleanup) {
	agentID = strings.TrimSpace(agentID)
	if agentID == "" {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}

	var canceledTopics []string
	seenCanceled := map[string]bool{}
	var remoteTopics []string

	e.mu.Lock()
	for k, s := range e.slots {
		if k.agentID != agentID {
			continue
		}
		if s.busy || len(s.queue) > 0 || s.active != nil {
			if !seenCanceled[k.topicID] {
				seenCanceled[k.topicID] = true
				canceledTopics = append(canceledTopics, k.topicID)
			}
		}
		for _, pending := range s.queue {
			e.finishLocked(pending, store.StatusInterrupted, false)
		}
		s.queue = nil
		if s.active != nil {
			s.active()
		}
	}
	for k, list := range e.remoteSlots {
		if k.agentID == agentID && len(list) > 0 {
			remoteTopics = append(remoteTopics, k.topicID)
		}
	}
	e.mu.Unlock()

	for _, topicID := range remoteTopics {
		if e.cancelRemote(topicID, agentID) && !seenCanceled[topicID] {
			seenCanceled[topicID] = true
			canceledTopics = append(canceledTopics, topicID)
		}
	}

	for _, topicID := range cleanup.EndlessDisabledIDs {
		e.CancelEndlessTimer(topicID)
	}
	for _, topicID := range canceledTopics {
		e.settleWorkingTopicIfIdle(topicID)
	}

	publishedTopics := map[string]bool{}
	for _, topicID := range cleanup.UpdatedTopicIDs {
		if publishedTopics[topicID] {
			continue
		}
		publishedTopics[topicID] = true
		if tp, err := e.store.GetTopic(ctx, topicID); err == nil {
			e.publishTopicUpdated(tp)
		}
	}
	for _, aprID := range cleanup.CanceledApprovalIDs {
		if apr, err := e.store.GetApproval(ctx, aprID); err == nil {
			e.publishApprovalUpdated(apr)
		}
	}
	reconciledApprovalTopics := map[string]bool{}
	for _, topicID := range cleanup.UpdatedApprovalTopicIDs {
		if topicID == "" || reconciledApprovalTopics[topicID] {
			continue
		}
		reconciledApprovalTopics[topicID] = true
		e.reconcileTopicAfterApprovalChange(ctx, topicID)
	}
	for _, topicID := range cleanup.UpdatedQueueTopicIDs {
		e.publishQueueUpdated(topicID)
		e.scheduleDrainTopic(topicID)
	}
}

func (e *Engine) agentStillExists(agentID string) bool {
	agentID = strings.TrimSpace(agentID)
	if agentID == "" || e.store == nil {
		return false
	}
	_, err := e.store.GetAgent(context.Background(), agentID)
	return err == nil
}

// CancelForDrainTimeout interrupts a locally running turn because a hot-handover
// predecessor exceeded its drain budget. Unlike manual Cancel, it records an explicit
// timeout reason, preserves EndlessMode and persisted queues (pausing pending queues
// so follow-up items wait for confirmation), and surfaces public turns as `needs_reply`
// instead of silently marking the topic "已手动停止".
func (e *Engine) CancelForDrainTimeout(topicID, agentID string, timeout time.Duration) {
	label := formatDrainTimeout(timeout)
	msgReason := fmt.Sprintf("热重启排空超时（%s），已中断执行", label)
	topicNote := fmt.Sprintf("热重启排空超时（%s）已中断，发「继续」可从原会话恢复", label)

	e.mu.Lock()
	var cancels []context.CancelFunc
	hasPublic := false
	for k, s := range e.slots {
		if k.topicID != topicID {
			continue
		}
		if agentID != "" && k.agentID != agentID {
			continue
		}
		if normalizeChannel(s.activeChannel) != store.ChannelDM {
			hasPublic = true
		}
		for _, pending := range s.queue {
			e.finishLocked(pending, store.StatusInterrupted, false)
		}
		s.queue = nil
		s.cancelReason = msgReason
		s.cancelTopicNote = topicNote
		if s.active != nil {
			cancels = append(cancels, s.active)
		}
	}
	e.mu.Unlock()

	if hasPublic {
		ctx := context.Background()
		e.pausePendingQueueOnCancel(ctx, topicID, topicNote)
	}
	for _, cancel := range cancels {
		cancel()
	}
}

// pausePendingQueueOnCancel pauses the topic's persistent queue when pending items
// exist and it is not already paused. A failed queue-state read is logged and
// treated conservatively (pause anyway), never as "nothing is queued", so items
// cannot auto-start after a cancel or drain timeout.
func (e *Engine) pausePendingQueueOnCancel(ctx context.Context, topicID, reason string) {
	qs, err := e.store.GetTopicQueueState(ctx, topicID)
	if err != nil {
		applog.Warn("engine", "queue.pause_state_read_failed", "topic", applog.ShortID(topicID), "err", err)
		if _, pErr := e.store.SetTopicQueuePaused(ctx, topicID, true, reason); pErr == nil {
			e.publishQueueUpdated(topicID)
		}
		return
	}
	if len(qs.Items) == 0 || qs.Paused {
		return
	}
	if _, pErr := e.store.SetTopicQueuePaused(ctx, topicID, true, reason); pErr == nil {
		e.publishQueueUpdated(topicID)
	}
}

// RunningTopic omits messages and private activity details. Members maps agent IDs to channels.
type RunningTopic struct {
	Members map[string]string `json:"members"`
	Waiting bool              `json:"waiting"`
}

func (e *Engine) runningLocked() map[string]*RunningTopic {
	out := map[string]*RunningTopic{}
	topic := func(id string) *RunningTopic {
		if out[id] == nil {
			out[id] = &RunningTopic{Members: map[string]string{}}
		}
		return out[id]
	}
	for _, slot := range e.activeSlotsLocked() {
		members := topic(slot.TopicID).Members
		if members[slot.AgentID] != string(store.ChannelPublic) {
			members[slot.AgentID] = slot.Channel
		}
	}
	for id := range e.endless.timers {
		topic(id).Waiting = true
	}
	return out
}

func (e *Engine) RunningTopics() map[string]*RunningTopic {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.runningLocked()
}

// StopRunning captures cancel functions under the slot lock. Pause persisted
// queues before releasing workers, which drain the next entry on exit.
func (e *Engine) StopRunning(topicID, agentID string) error {
	return e.stopRunning(topicID, agentID, true)
}

func (e *Engine) stopRunning(topicID, agentID string, keepQueue bool) error {
	agentID = strings.TrimSpace(agentID)
	ctx := context.Background()
	clearQueue := !keepQueue && topicID != "" && agentID == ""
	lead := false
	if agentID != "" {
		tp, err := e.store.GetTopic(ctx, topicID)
		if err != nil {
			return err
		}
		lead = tp.LeadAgentID == agentID && tp.EndlessMode
	}
	e.mu.Lock()
	var cancels []context.CancelFunc
	var pause []string
	type bridgeTarget struct {
		client *handoff.BridgeClient
		topic  string
	}
	remote := map[bridgeTarget]bool{}
	disable := map[string]bool{}
	runs := e.runningLocked()
	// An explicit stop also fences queue materialization before a slot exists.
	if topicID != "" && runs[topicID] == nil {
		runs[topicID] = &RunningTopic{}
	}
	var siblings []string
	for id, run := range runs {
		if topicID != "" && id != topicID {
			continue
		}
		targetChannel := run.Members[agentID]
		waitingLead := lead && targetChannel == "" && run.Waiting
		if agentID == "" {
			e.bumpStopEpochLocked(id)
		} else if targetChannel == "" && !waitingLead {
			continue
		}
		public := targetChannel == string(store.ChannelPublic)
		// Stopping a DM alone must not disable public endless mode.
		if agentID == "" {
			public = run.Waiting || (topicID != "" && len(run.Members) == 0)
		}
		for member, channel := range run.Members {
			if agentID != "" && member != agentID {
				if public && channel == string(store.ChannelPublic) {
					siblings = append(siblings, member)
				}
				continue
			}
			public = public || channel == string(store.ChannelPublic)
			key := slotKey{id, member}
			if s := e.slots[key]; s != nil {
				e.interruptQueueLocked(s)
				if s.active != nil {
					cancels = append(cancels, s.active)
				}
			}
			for _, rs := range e.remoteSlots[key] {
				if rs != nil && rs.client != nil {
					remote[bridgeTarget{rs.client, id}] = true
				}
			}
		}
		// The last DM can also release a queued public message on drain.
		lastPublic := public && len(siblings) == 0
		if agentID == "" || lastPublic || (len(run.Members) == 1 && targetChannel != "") {
			pause = append(pause, id)
		}
		if lastPublic || (lead && public) || waitingLead {
			disable[id] = run.Waiting
			e.cancelEndlessTimerLocked(id)
		}
	}
	e.mu.Unlock()
	var err error
	// Slot drain settles active runs. Never write a snapshot's status over a later turn.
	for _, id := range pause {
		if clearQueue {
			_, _, clearErr := e.store.ClearTopicQueue(ctx, id)
			_, resumeErr := e.store.SetTopicQueuePaused(ctx, id, false, "")
			err = errors.Join(err, clearErr, resumeErr)
			e.publishQueueUpdated(id)
		} else if keepQueue || topicID == "" {
			e.pausePendingQueueOnCancel(ctx, id, "已停止当前运行，排队项已暂挂，点击恢复继续")
		}
	}
	for id, waiting := range disable {
		tp, stopErr := e.store.SetTopicEndlessMode(ctx, id, false)
		if stopErr != nil {
			err = errors.Join(err, stopErr)
			continue
		}
		if tp.Archived {
			continue
		}
		if clearQueue && len(runs[id].Members) == 0 && !e.IsTopicBusy(id) {
			note := i18n.Pick(e.resolvedLocale(ctx), "已手动停止", "Stopped manually")
			tp, stopErr = e.store.UpdateTopicStatus(ctx, id, store.TopicIdle, note, "")
			if stopErr != nil {
				err = errors.Join(err, stopErr)
				continue
			}
		}
		e.publishTopicUpdated(tp)
		if waiting {
			e.settleWorkingTopicIfIdle(id)
		}
	}
	if len(siblings) > 0 {
		err = errors.Join(err, e.showRemainingAgents(ctx, topicID, siblings))
	}
	for _, cancel := range cancels {
		cancel()
	}
	for target := range remote {
		err = errors.Join(err, cancelBridge(target.client, target.topic, agentID))
	}
	return err
}

func (e *Engine) showRemainingAgents(ctx context.Context, topicID string, siblings []string) error {
	agents, _ := e.store.ListAgents(ctx)
	names := make(map[string]string, len(agents))
	for _, a := range agents {
		names[a.ID] = a.DisplayName
	}
	sort.Strings(siblings)
	for i, id := range siblings {
		if names[id] != "" {
			siblings[i] = names[id]
		}
	}
	note := i18n.Pick(e.resolvedLocale(ctx), strings.Join(siblings, "、")+" 干活中", strings.Join(siblings, ", ")+" working")
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil || tp.Archived || tp.Status != store.TopicWorking {
		return err
	}
	updated, err := e.store.UpdateTopicStatus(ctx, topicID, tp.Status, note, tp.NeedsReplyNote)
	if err == nil {
		e.publishTopicUpdated(updated)
	}
	return err
}

// Cancel stops running agent(s) and clears pending queues when agentID is empty.
func (e *Engine) Cancel(topicID, agentID string) {
	_ = e.stopRunning(topicID, agentID, false)
}
