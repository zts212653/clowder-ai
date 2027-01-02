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
	"github.com/meow-club/clowder-ai-air/internal/store"
)

var (
	// ErrTopicArchiveNotAllowed is returned when archiving or unarchiving violates a
	// topic protection or caller-scope boundary (companion daily, group, DM, external peer).
	ErrTopicArchiveNotAllowed = errors.New("topic archive not allowed")
	// ErrTopicArchiveBusy is returned when archiving is blocked by active in-flight work
	// without Force, a conflicting same-turn handoff, or an active handover drain.
	ErrTopicArchiveBusy = errors.New("topic archive busy")
)

type pendingArchiveRequest struct {
	subtree bool
	force   bool
}

// TopicArchiveInput describes an out-of-band archive/unarchive request (e.g. `clowder topic archive`).
type TopicArchiveInput struct {
	TopicID     string `json:"topicId,omitempty"`
	Archived    bool   `json:"archived"`
	Subtree     bool   `json:"subtree,omitempty"`
	Force       bool   `json:"force,omitempty"`
	FromAgentID string `json:"fromAgentId,omitempty"`
	FromTopicID string `json:"fromTopicId,omitempty"`
}

// TopicArchiveResult reports the outcome of SetTopicArchive.
type TopicArchiveResult struct {
	Topic       store.Topic `json:"topic"`
	ArchivedIDs []string    `json:"archivedIds,omitempty"`
	Applied     bool        `json:"applied"`
	Deferred    bool        `json:"deferred,omitempty"`
}

func validateArchivableTopic(tp store.Topic) error {
	key := strings.TrimSpace(tp.ExternalKey)
	if key == store.CompanionTopicExternalKey {
		return fmt.Errorf("%w: 主猫日常话题受保护，不能归档", ErrTopicArchiveNotAllowed)
	}
	if store.IsGroupTopicExternalKey(key) {
		return fmt.Errorf("%w: 猫猫群话题不能归档（如需退出请在对话信息中退群）", ErrTopicArchiveNotAllowed)
	}
	return nil
}

// archiveOneTopic atomically persists archive state for topicID, cancels slots/timers,
// publishes queue/approval/topic updates, and cleans up topic scratch space.
func (e *Engine) archiveOneTopic(ctx context.Context, topicID string, archivedAt time.Time, refreshChildren bool) (store.Topic, error) {
	updated, canceledApprovals, err := e.store.ArchiveTopicTx(ctx, topicID, archivedAt, store.ApprovalArchivedTopicCancelReason)
	if err != nil {
		return store.Topic{}, err
	}
	e.cancelSlots(topicID, "")
	e.CancelEndlessTimer(topicID)
	_, _ = e.CancelTopicWake(ctx, topicID)
	e.publishQueueUpdated(topicID)
	for _, apr := range canceledApprovals {
		e.publishApprovalUpdated(apr)
	}
	e.CleanupTopicScratch(ctx, updated)
	if refreshChildren {
		e.PublishArchiveChange(ctx, updated)
	} else {
		e.publishTopicUpdated(updated)
	}
	e.resumeWaitingParentLoop(ctx, updated)
	return updated, nil
}

// SetTopicArchive handles CLI/out-of-band topic archiving and unarchiving with
// active-work protection and safe end-of-turn deferred self-archiving.
func (e *Engine) SetTopicArchive(ctx context.Context, in TopicArchiveInput) (TopicArchiveResult, error) {
	tp, err := e.store.GetTopic(ctx, strings.TrimSpace(in.TopicID))
	if err != nil {
		return TopicArchiveResult{}, err
	}
	fromAgentID := strings.TrimSpace(in.FromAgentID)
	fromTopicID := strings.TrimSpace(in.FromTopicID)
	if err := e.validateArchiveCaller(ctx, tp.ID, fromAgentID, fromTopicID); err != nil {
		return TopicArchiveResult{}, err
	}
	if !in.Archived {
		return e.unarchiveTopicOrCancelDeferred(ctx, tp, fromAgentID)
	}
	if err := validateArchivableTopic(tp); err != nil {
		return TopicArchiveResult{}, err
	}
	if tp.Archived {
		return TopicArchiveResult{Topic: tp, Applied: false}, nil
	}

	targetIDs := []string{tp.ID}
	if in.Subtree {
		ids, err := e.store.ListSubtreeArchiveTargets(ctx, tp.ID)
		if err != nil {
			return TopicArchiveResult{}, err
		}
		if len(ids) > 0 {
			targetIDs = ids
		}
	}

	if deferred, err := e.checkBusyOrDeferArchive(ctx, tp, targetIDs, fromAgentID, in.Subtree, in.Force); err != nil {
		return TopicArchiveResult{}, err
	} else if deferred {
		return TopicArchiveResult{Topic: tp, Applied: true, Deferred: true}, nil
	}

	if in.Subtree {
		res, err := e.ArchiveTopicSubtree(ctx, tp.ID)
		if err != nil {
			return TopicArchiveResult{}, err
		}
		updated, err := e.store.GetTopic(ctx, tp.ID)
		if err != nil {
			updated = tp
			updated.Archived = true
		}
		return TopicArchiveResult{Topic: updated, ArchivedIDs: res.ArchivedIDs, Applied: true}, nil
	}
	updated, err := e.ArchiveTopic(ctx, tp.ID)
	if err != nil {
		return TopicArchiveResult{}, err
	}
	return TopicArchiveResult{Topic: updated, ArchivedIDs: []string{updated.ID}, Applied: true}, nil
}

func (e *Engine) validateArchiveCaller(ctx context.Context, targetTopicID, fromAgentID, fromTopicID string) error {
	if fromAgentID == "" {
		return nil
	}
	if fromTopicID != "" && fromTopicID != targetTopicID {
		if fromTP, err := e.store.GetTopic(ctx, fromTopicID); err == nil && store.IsExternalContextTopicKey(fromTP.ExternalKey) {
			return fmt.Errorf("%w: 外部社交或插件话题中的成员不能修改其他话题的归档状态", ErrTopicArchiveNotAllowed)
		}
	}
	checkTopicID := fromTopicID
	if checkTopicID == "" {
		checkTopicID = targetTopicID
	}
	if e.isAgentInActiveDMTurn(checkTopicID, fromAgentID) {
		return fmt.Errorf("%w: 私聊（dm）回合不能修改话题归档状态", ErrTopicArchiveNotAllowed)
	}
	return nil
}

func (e *Engine) unarchiveTopicOrCancelDeferred(ctx context.Context, tp store.Topic, fromAgentID string) (TopicArchiveResult, error) {
	if fromAgentID != "" && !tp.Archived {
		e.mu.Lock()
		if s := e.slots[slotKey{topicID: tp.ID, agentID: fromAgentID}]; s != nil && s.busy && s.pendingArchive != nil {
			s.pendingArchive = nil
			e.mu.Unlock()
			return TopicArchiveResult{Topic: tp, Applied: true, Deferred: true}, nil
		}
		e.mu.Unlock()
	}
	if !tp.Archived {
		return TopicArchiveResult{Topic: tp, Applied: false}, nil
	}
	updated, err := e.UnarchiveTopic(ctx, tp.ID)
	if err != nil {
		return TopicArchiveResult{}, err
	}
	return TopicArchiveResult{Topic: updated, Applied: true}, nil
}

func (e *Engine) checkBusyOrDeferArchive(ctx context.Context, tp store.Topic, targetIDs []string, fromAgentID string, subtree, force bool) (bool, error) {
	e.mu.Lock()
	var selfSlot *agentSlot
	if fromAgentID != "" {
		key := slotKey{topicID: tp.ID, agentID: fromAgentID}
		if s := e.slots[key]; s != nil && s.busy {
			selfSlot = s
		} else if len(e.remoteSlots[key]) > 0 {
			e.mu.Unlock()
			return false, fmt.Errorf("%w: 当前话题正处于热交接排空期，请稍后再归档", ErrTopicArchiveBusy)
		}
	}
	if selfSlot != nil && selfSlot.pendingAction != nil {
		e.mu.Unlock()
		return false, fmt.Errorf("%w: 本轮已登记交接（handoff），不能同时归档本话题", ErrTopicArchiveBusy)
	}
	if !force {
		skipTopic, skipAgent := "", ""
		if selfSlot != nil {
			skipTopic, skipAgent = tp.ID, fromAgentID
		}
		busyByTopic := e.collectBusyTopicsLocked(targetIDs, skipTopic, skipAgent)
		if selfSlot != nil && selfSlot.activeParallel != nil && len(busyByTopic[tp.ID]) == 0 {
			busyByTopic[tp.ID] = []string{"并行汇总"}
		}
		if len(busyByTopic) > 0 {
			e.mu.Unlock()
			return false, e.formatBusyArchiveError(ctx, tp, busyByTopic)
		}
	}
	if selfSlot != nil {
		selfSlot.pendingArchive = &pendingArchiveRequest{subtree: subtree, force: force}
		e.mu.Unlock()
		applog.Info("engine", "topic.archive.defer", "topic", applog.ShortID(tp.ID), "agent", fromAgentID, "subtree", subtree, "force", force)
		return true, nil
	}
	e.mu.Unlock()
	return false, nil
}

func (e *Engine) collectBusyTopicsLocked(topicIDs []string, skipTopicID, skipAgentID string) map[string][]string {
	want := make(map[string]bool, len(topicIDs))
	for _, id := range topicIDs {
		want[id] = true
	}
	out := make(map[string][]string)
	add := func(topicID, label string) {
		if want[topicID] && !slices.Contains(out[topicID], label) {
			out[topicID] = append(out[topicID], label)
		}
	}
	for k, s := range e.slots {
		if !want[k.topicID] || s == nil {
			continue
		}
		if k.topicID == skipTopicID && skipAgentID != "" && k.agentID == skipAgentID {
			if len(s.queue) > 0 {
				add(k.topicID, "@"+k.agentID+"(排队中)")
			}
			continue
		}
		if s.busy || len(s.queue) > 0 {
			add(k.topicID, "@"+k.agentID)
		}
	}
	for k, list := range e.remoteSlots {
		if want[k.topicID] && len(list) > 0 && !(k.topicID == skipTopicID && skipAgentID != "" && k.agentID == skipAgentID) {
			add(k.topicID, "@"+k.agentID)
		}
	}
	for _, id := range topicIDs {
		if e.slotCoord.pendingParallelFinals[id] > 0 {
			add(id, "并行汇总")
		}
	}
	for _, labels := range out {
		sort.Strings(labels)
	}
	return out
}

func (e *Engine) formatBusyArchiveError(ctx context.Context, root store.Topic, busyByTopic map[string][]string) error {
	if labels := busyByTopic[root.ID]; len(labels) > 0 {
		return fmt.Errorf("%w: 话题「%s」仍有运行中的任务（%s），未执行归档；请等任务结束后重试，或追加 --force 强制中断并归档",
			ErrTopicArchiveBusy, root.Title, strings.Join(labels, "、"))
	}
	ids := make([]string, 0, len(busyByTopic))
	for id := range busyByTopic {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	parts := make([]string, 0, len(ids))
	for _, id := range ids {
		title := id
		if child, err := e.store.GetTopic(ctx, id); err == nil && strings.TrimSpace(child.Title) != "" {
			title = child.Title
		}
		parts = append(parts, fmt.Sprintf("「%s」（%s）", title, strings.Join(busyByTopic[id], "、")))
	}
	return fmt.Errorf("%w: 子树内子话题仍有运行中的任务：%s，未执行归档；请等任务结束后重试，或追加 --force 强制中断并归档",
		ErrTopicArchiveBusy, strings.Join(parts, "；"))
}

// executeDeferredArchive runs a turn-end archive request once the requesting slot has
// exited. Returns true when archiving succeeded and took over topic settlement.
func (e *Engine) executeDeferredArchive(topicID string, req *pendingArchiveRequest) bool {
	if req == nil {
		return false
	}
	e.mu.Lock()
	shuttingDown := e.handover.shuttingDown
	e.mu.Unlock()
	if shuttingDown {
		return false
	}

	ctx := context.Background()
	targetIDs := []string{topicID}
	if req.subtree {
		if ids, err := e.store.ListSubtreeArchiveTargets(ctx, topicID); err == nil && len(ids) > 0 {
			targetIDs = ids
		}
	}
	if !req.force {
		e.mu.Lock()
		busy := e.collectBusyTopicsLocked(targetIDs, "", "")
		e.mu.Unlock()
		if len(busy) > 0 {
			applog.Info("engine", "topic.archive.defer_skipped", "topic", applog.ShortID(topicID), "reason", "busy")
			e.publishSystemNotice(topicID, "话题中出现新的运行中任务，已取消本轮结束后的自动归档。")
			return false
		}
		for _, id := range targetIDs {
			if qState, err := e.store.GetTopicQueueState(ctx, id); err == nil && len(qState.Items) > 0 {
				applog.Info("engine", "topic.archive.defer_skipped", "topic", applog.ShortID(topicID), "reason", "queued")
				e.publishSystemNotice(topicID, "话题队列中有待处理的新消息，已取消本轮结束后的自动归档。")
				return false
			}
		}
	}

	var err error
	if req.subtree {
		_, err = e.ArchiveTopicSubtree(ctx, topicID)
	} else {
		_, err = e.ArchiveTopic(ctx, topicID)
	}
	if err != nil {
		applog.Warn("engine", "topic.archive.defer_failed", "topic", applog.ShortID(topicID), "err", err)
		return false
	}
	return true
}
