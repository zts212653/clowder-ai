package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	maxSpawnReturnSummaryRunes = 600
	maxSpawnReturnErrorRunes   = 400
	SubtopicReturnEventType    = "subtopic_return"
)

func subtopicReturnEventMeta(anchorMsgID string) *store.EventMeta {
	anchorMsgID = strings.TrimSpace(anchorMsgID)
	if anchorMsgID == "" {
		return nil
	}
	return &store.EventMeta{
		SourceID:   "subtopic",
		EventType:  SubtopicReturnEventType,
		ExternalID: anchorMsgID,
		Local:      true,
	}
}

func (e *Engine) activePublicStreamingMessageID(topicID string) string {
	e.mu.Lock()
	slots := e.activeSlotsLocked()
	e.mu.Unlock()
	for _, slot := range slots {
		if slot.TopicID == topicID && slot.Channel == string(store.ChannelPublic) && slot.MessageID != "" {
			return slot.MessageID
		}
	}
	return ""
}

func (e *Engine) isShuttingDownOrPlannedRestart() bool {
	e.mu.Lock()
	expired := e.expirePlannedRestartLocked(time.Now().UTC())
	active := e.handover.shuttingDown || e.plannedRestart.active != nil
	e.mu.Unlock()
	if expired {
		e.deleteExpiredPlannedRestartSetting()
	}
	return active
}

func (e *Engine) canConsumeSpawnReturn(ctx context.Context, tp store.Topic, excludeAgentID string) bool {
	if tp.Archived || strings.TrimSpace(tp.ReturnTopicID) == "" || strings.TrimSpace(tp.ReturnAgentID) == "" || tp.ReturnTopicID == tp.ID {
		return false
	}
	if e.isShuttingDownOrPlannedRestart() {
		return false
	}
	e.mu.Lock()
	_, timerPending := e.endless.timers[tp.ID]
	stillBusy := e.topicHasBusyLocked(tp.ID, excludeAgentID) || timerPending
	e.mu.Unlock()
	if stillBusy {
		return false
	}
	qs, qErr := e.store.GetTopicQueueState(ctx, tp.ID)
	if qErr != nil {
		// Fail closed: without the queue state we cannot prove the subtopic has no
		// pending work, so do not consume the one-shot return hook yet.
		applog.Warn("engine", "subtopic.return_queue_state_failed", "subtopic", applog.ShortID(tp.ID), "err", qErr)
		return false
	}
	if len(qs.Items) > 0 {
		return false
	}
	if rem, err := e.store.CountPendingApprovalsByTopic(ctx, tp.ID); err == nil && rem > 0 {
		return false
	}
	return true
}

func (e *Engine) resolveFinalPublicReplyForReturn(ctx context.Context, topicID string, replyHint *store.Message) (store.Message, bool) {
	if replyHint != nil && replyHint.Channel == store.ChannelPublic && replyHint.Status == store.StatusComplete {
		return *replyHint, true
	}
	msgs, err := e.store.ListMessages(ctx, topicID, 0)
	if err != nil {
		return store.Message{}, false
	}
	for i := len(msgs) - 1; i >= 0; i-- {
		m := msgs[i]
		if m.Channel != store.ChannelPublic || m.SenderType != store.SenderAgent {
			continue
		}
		if m.Status == store.StatusComplete {
			return m, true
		}
		return store.Message{}, false
	}
	return store.Message{}, false
}

// maybeNotifySpawnReturnOnIdle atomically consumes a subtopic's one-shot `--then`
// return hook when the subtopic naturally settles to idle, delivering a concise
// summary back to the source topic and waking the target member via persistent queue.
func (e *Engine) maybeNotifySpawnReturnOnIdle(ctx context.Context, tp store.Topic, excludeAgentID string, replyHint *store.Message) {
	if tp.Archived || strings.TrimSpace(tp.ReturnTopicID) == "" || strings.TrimSpace(tp.ReturnAgentID) == "" || tp.ReturnTopicID == tp.ID {
		return
	}
	if tp.EndlessMode || tp.FreshLoopMode || tp.NeedsReplyNote != "" || tp.Status != store.TopicIdle {
		return
	}
	if e.isShuttingDownOrPlannedRestart() {
		return
	}
	finalReply, ok := e.resolveFinalPublicReplyForReturn(ctx, tp.ID, replyHint)
	if !ok {
		e.resumeWaitingParentLoop(ctx, tp)
		return
	}
	if e.isDraining() {
		if onDel := e.getOnDelegate(); onDel != nil && finalReply.ID != "" {
			onDel(tp.ID, finalReply.AgentID, finalReply.ID, "")
		}
		return
	}
	if !e.canConsumeSpawnReturn(ctx, tp, excludeAgentID) {
		return
	}
	returnTopicID, returnAgentID, consumed, err := e.store.ConsumeTopicReturnHook(ctx, tp.ID)
	if err != nil || !consumed {
		return
	}

	loc := e.resolvedLocale(ctx)
	subTitle := strings.TrimSpace(tp.Title)
	if subTitle == "" {
		subTitle = i18n.Pick(loc, "未命名子话题", "Untitled Subtopic")
	}
	content := formatSpawnReturnSuccessContent(tp.ID, subTitle, finalReply, loc)
	goal := i18n.Pick(
		loc,
		fmt.Sprintf("子话题「%s」已完成收口，请审阅回传摘要（如需完整过程可用 session read 查阅）并决定下一步或向人类汇报", subTitle),
		fmt.Sprintf("Subtopic %q has settled—review the returned summary (use session read for full details if needed) and decide next steps or report to the user", subTitle),
	)
	routingNote := i18n.Pick(loc, fmt.Sprintf("子话题「%s」收口回传", subTitle), fmt.Sprintf("Return from subtopic %q", subTitle))
	applog.Info("engine", "subtopic.return", "subtopic", applog.ShortID(tp.ID), "returnTopic", applog.ShortID(returnTopicID), "returnAgent", returnAgentID)
	if _, err := e.deliverSpawnReturn(ctx, returnTopicID, returnAgentID, content, goal, routingNote, false); err != nil {
		applog.Warn("engine", "subtopic.return_failed", "subtopic", applog.ShortID(tp.ID), "err", err)
	}
}

func (e *Engine) resolveSubtopicEscalationTarget(ctx context.Context, tp store.Topic) (store.Topic, string, error) {
	if tp.ReturnTopicID != "" && tp.ReturnAgentID != "" && tp.ReturnTopicID != tp.ID {
		target, err := e.store.GetTopic(ctx, tp.ReturnTopicID)
		if err == nil && !target.Archived {
			return target, tp.ReturnAgentID, nil
		}
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			return target, "", err
		}
	}
	tp, err := e.visibleTopic(ctx, tp)
	if err != nil {
		return tp, "", err
	}
	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return tp, "", err
	}
	history, err := e.store.ListRoutingHistory(ctx, tp.ID)
	if err != nil {
		return tp, "", err
	}
	targets := ResolveExplicitOrFallbackRouting("", tp, agents, history, true).TargetAgentIDs
	if len(targets) > 0 {
		return tp, targets[0], nil
	}
	return tp, "", nil
}

func (e *Engine) visibleTopic(ctx context.Context, tp store.Topic) (store.Topic, error) {
	for depth := 0; tp.IsSubtopic && !tp.Pinned; depth++ {
		if depth >= MaxAgentSpawnDepth+2 {
			return tp, errors.New("子话题来源层级异常")
		}
		parent, err := e.store.GetTopic(ctx, tp.SourceTopicID)
		if err != nil {
			return tp, err
		}
		tp = parent
	}
	return tp, nil
}

func (e *Engine) escalateSubtopic(ctx context.Context, tp store.Topic, detail string) (PingHumanResult, error) {
	target, agent, err := e.resolveSubtopicEscalationTarget(ctx, tp)
	if err != nil {
		return PingHumanResult{}, err
	}
	note := fmt.Sprintf("子话题「%s」需要协助", tp.Title)
	content := fmt.Sprintf("[%s](clowder://topic/%s)\n\n%s", escapeMarkdownLinkLabel(note), tp.ID, detail)
	target, err = e.deliverSpawnReturn(ctx, target.ID, agent, content, "请处理子话题的问题，需要人类介入时在本话题提问或发起审批", note, true)
	if err != nil {
		return PingHumanResult{}, err
	}
	if tp.ReturnTopicID != "" {
		if _, _, _, err := e.store.ConsumeTopicReturnHook(ctx, tp.ID); err != nil {
			return PingHumanResult{}, err
		}
	}
	tp.ReturnTopicID, tp.ReturnAgentID = "", ""
	return PingHumanResult{Topic: tp, Reason: fmt.Sprintf("问题已回报主话题「%s」(%s)，请勿重复提问或等待", target.Title, target.ID)}, nil
}

// maybeNotifySpawnReturnOnError consumes a subtopic's one-shot `--then` hook once
// when execution stops due to an unexpected error (not manual stop or planned restart).
func (e *Engine) maybeNotifySpawnReturnOnError(ctx context.Context, topicID, finishingAgentID string, errMsg store.Message, errNote string) {
	tp, err := e.store.GetTopic(ctx, topicID)
	hasHook := tp.ReturnTopicID != "" && tp.ReturnAgentID != "" && tp.ReturnTopicID != tp.ID
	if err != nil || tp.Archived || (!hasHook && (!tp.IsSubtopic || tp.Pinned)) {
		return
	}
	if e.isShuttingDownOrPlannedRestart() {
		return
	}
	if e.isDraining() {
		if onDel := e.getOnDelegate(); onDel != nil && errMsg.ID != "" {
			onDel(tp.ID, finishingAgentID, errMsg.ID, "")
		}
		return
	}
	target, returnAgentID, err := e.resolveSubtopicEscalationTarget(ctx, tp)
	if err != nil {
		applog.Warn("engine", "subtopic.return_target_failed", "subtopic", applog.ShortID(tp.ID), "err", err)
		return
	}
	if target.ID == tp.ID {
		return
	}
	returnTopicID := target.ID
	if hasHook {
		if !e.canConsumeSpawnReturn(ctx, tp, finishingAgentID) {
			return
		}
		if _, _, consumed, err := e.store.ConsumeTopicReturnHook(ctx, tp.ID); err != nil || !consumed {
			return
		}
	}
	loc := e.resolvedLocale(ctx)
	subTitle := strings.TrimSpace(tp.Title)
	if subTitle == "" {
		subTitle = i18n.Pick(loc, "未命名子话题", "Untitled Subtopic")
	}
	content := formatSpawnReturnErrorContent(tp.ID, subTitle, errMsg, errNote, loc)
	goal := i18n.Pick(
		loc,
		fmt.Sprintf("子话题「%s」执行异常中断，请查看失败摘要并决定排查、重试或向人类说明", subTitle),
		fmt.Sprintf("Subtopic %q stopped with an error—review the failure summary and decide whether to investigate, retry, or inform the user", subTitle),
	)
	routingNote := i18n.Pick(loc, fmt.Sprintf("子话题「%s」异常回传", subTitle), fmt.Sprintf("Error return from subtopic %q", subTitle))
	applog.Info("engine", "subtopic.return_error", "subtopic", applog.ShortID(tp.ID), "returnTopic", applog.ShortID(returnTopicID), "returnAgent", returnAgentID)
	if _, err := e.deliverSpawnReturn(ctx, returnTopicID, returnAgentID, content, goal, routingNote, true); err != nil {
		applog.Warn("engine", "subtopic.return_failed", "subtopic", applog.ShortID(tp.ID), "err", err)
	}
}

func (e *Engine) deliverSpawnReturn(ctx context.Context, returnTopicID, returnAgentID, content, goal, routingNote string, urgent bool) (store.Topic, error) {
	retTP, err := e.store.GetTopic(ctx, returnTopicID)
	if err != nil {
		return retTP, err
	}
	if retTP.Archived {
		return retTP, store.ErrNotFound
	}
	loc := e.resolvedLocale(ctx)
	senderName := i18n.Pick(loc, "子话题回传", "Subtopic Return")
	ag, aErr := e.getResolvedAgent(ctx, returnAgentID)
	if aErr != nil || !ag.IsCallable() || ag.QuotaExhausted {
		reason := i18n.Pick(loc, "接收成员不可用，已跳过自动唤醒", "Recipient unavailable; auto-wake skipped")
		if aErr == nil && ag.QuotaExhausted {
			reason = quotaSkipWakeNote([]store.Agent{ag}, loc)
		}
		return e.postUnclaimedReturn(ctx, retTP, senderName, content, joinNotes(routingNote, reason))
	}

	if urgent || (!retTP.EndlessMode && !retTP.FreshLoopMode) {
		if ok, reason := e.tryDeliverSpawnReturnLiveSteer(ctx, returnTopicID, ag, senderName, content, goal, routingNote, loc, urgent); ok {
			return retTP, nil
		} else if reason != "" {
			applog.Debug("engine", "subtopic.return_live_steer_skipped", "returnTopic", applog.ShortID(returnTopicID), "returnAgent", ag.ID, "reason", reason)
		}
	}

	if _, _, err := e.store.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID:        returnTopicID,
		SourceType:     store.QueueSourceSystem,
		SenderName:     senderName,
		Content:        content,
		PendingTargets: []string{ag.ID},
		Mode:           string(ModeExecute),
		HandoffGoal:    goal,
		RoutingNote:    routingNote,
	}); err != nil {
		applog.Warn("engine", "subtopic.return_enqueue_failed", "returnTopic", applog.ShortID(returnTopicID), "err", err)
		reason := i18n.Pick(loc, "回传入队失败，未自动唤醒成员", "Return could not be queued; no automatic wake")
		return e.postUnclaimedReturn(ctx, retTP, senderName, content, joinNotes(routingNote, reason))
	}
	e.publishQueueUpdated(returnTopicID)
	e.tryDrainTopic(returnTopicID)
	return retTP, nil
}

// Preserve the one-shot receipt when automatic delivery cannot start.
func (e *Engine) postUnclaimedReturn(ctx context.Context, target store.Topic, senderName, content, note string) (store.Topic, error) {
	tp, err := e.visibleTopic(ctx, target)
	if err != nil {
		return tp, err
	}
	if tp.Archived {
		return tp, store.ErrNotFound
	}
	if _, err = e.writeReturnReceipt(ctx, tp, senderName, content, note); err != nil {
		return tp, err
	}
	status := store.TopicNeedsReply
	if len(e.ActivePublicAgents(tp.ID)) > 0 {
		status = store.TopicWorking
	}
	updated, err := e.store.UpdateTopicStatus(ctx, tp.ID, status, note, note)
	if err == nil {
		e.publishTopicUpdated(updated)
	}
	return tp, err
}

type systemLiveSteerInput struct {
	topicID             string
	agent               store.Agent
	senderName          string
	content             string
	steerText           string
	routingNote         string
	loc                 i18n.Locale
	bypassEarlierSystem bool
	eventMetaFn         func(activeMsgID string) *store.EventMeta
	persistFailLogEvent string
	successLogEvent     string
}

// tryLiveSteerSystemNotice attempts one live mid-turn Steer when the target is
// actively running a public turn (locally or draining in a handover predecessor),
// the queue is unpaused, and FIFO permits delivery.
// It never holds e.mu or topicDrainLock across the Steer I/O, never interrupts the
// running turn, and persists the public system receipt only after Steer succeeds.
func (e *Engine) tryLiveSteerSystemNotice(ctx context.Context, in systemLiveSteerInput) (bool, string) {
	if e.isStopping() {
		return false, "stopping"
	}
	qs, err := e.store.GetTopicQueueState(ctx, in.topicID)
	if err != nil {
		return false, "queue_state_error"
	}
	if qs.Paused {
		return false, "queue_paused"
	}
	for _, item := range qs.Items {
		if in.bypassEarlierSystem && item.SourceType == store.QueueSourceSystem {
			continue
		}
		for _, targetID := range item.PendingTargets {
			if targetID == in.agent.ID {
				return false, "earlier_pending"
			}
		}
	}
	activeMsgID, ch, active := e.ActiveTurnInfo(in.topicID, in.agent.ID)
	if !active || ch != store.ChannelPublic {
		if active {
			return false, "not_public_turn"
		}
		return false, "no_active_turn"
	}
	ok, steerErr := e.steerActive(steerRequest{
		topicID:    in.topicID,
		agentID:    in.agent.ID,
		text:       in.steerText,
		publicOnly: true,
	})
	if steerErr != nil {
		switch {
		case errors.Is(steerErr, errSteerNotPublicTurn):
			return false, "not_public_turn"
		case errors.Is(steerErr, runtime.ErrSteerUnsupported):
			return false, "unsupported"
		case errors.Is(steerErr, runtime.ErrSteerClosed):
			return false, "closed"
		case errors.Is(steerErr, context.DeadlineExceeded):
			return false, "timeout"
		default:
			return false, "steer_error"
		}
	}
	if !ok {
		return false, "guard_rejected"
	}

	if postMsgID := e.ActiveMessageID(in.topicID, in.agent.ID); postMsgID != "" {
		activeMsgID = postMsgID
	}
	injectedNote := i18n.Pick(in.loc, fmt.Sprintf("已实时注入给 %s", in.agent.DisplayName), fmt.Sprintf("Live-injected into %s's active turn", in.agent.DisplayName))
	if strings.TrimSpace(in.routingNote) != "" {
		injectedNote = in.routingNote + " · " + injectedNote
	}
	var meta *store.EventMeta
	if in.eventMetaFn != nil {
		meta = in.eventMetaFn(activeMsgID)
	}
	msg, mErr := e.store.CreateMessage(ctx, store.Message{
		TopicID:     in.topicID,
		Channel:     store.ChannelPublic,
		SenderType:  store.SenderSystem,
		SenderName:  in.senderName,
		Content:     in.content,
		EventMeta:   meta,
		RoutingNote: injectedNote,
		Status:      store.StatusComplete,
	})
	if mErr != nil {
		if in.persistFailLogEvent != "" {
			applog.Warn("engine", in.persistFailLogEvent, "returnTopic", applog.ShortID(in.topicID), "returnAgent", in.agent.ID, "detail", "steered but timeline persist failed", "err", mErr)
		}
		return true, ""
	}
	e.broker.Publish(in.topicID, SSEEvent{Type: "message_created", Data: msg})
	_ = e.store.MarkMessagesSeen(ctx, in.topicID, in.agent.ID, []string{msg.ID})
	if in.successLogEvent != "" {
		applog.Info("engine", in.successLogEvent, "returnTopic", applog.ShortID(in.topicID), "returnAgent", in.agent.ID)
	}
	return true, ""
}

func (e *Engine) tryDeliverSpawnReturnLiveSteer(ctx context.Context, returnTopicID string, ag store.Agent, senderName, content, goal, routingNote string, loc i18n.Locale, urgent bool) (bool, string) {
	return e.tryLiveSteerSystemNotice(ctx, systemLiveSteerInput{
		topicID:             returnTopicID,
		agent:               ag,
		senderName:          senderName,
		content:             content,
		steerText:           buildSpawnReturnSteerText(content, goal, loc),
		routingNote:         routingNote,
		loc:                 loc,
		bypassEarlierSystem: urgent,
		eventMetaFn:         subtopicReturnEventMeta,
		persistFailLogEvent: "subtopic.return_live_steer_persist_failed",
		successLogEvent:     "subtopic.return_live_steer",
	})
}

func buildSpawnReturnSteerText(content, goal string, loc i18n.Locale) string {
	var b strings.Builder
	if i18n.IsEnglish(loc) {
		b.WriteString("[Subtopic Return]")
	} else {
		b.WriteString("[子话题回传]")
	}
	if trimmed := strings.TrimSpace(content); trimmed != "" {
		fmt.Fprintf(&b, "\n%s", trimmed)
	}
	if trimmed := strings.TrimSpace(goal); trimmed != "" {
		if i18n.IsEnglish(loc) {
			b.WriteString("\n\n[Explicit Handoff Goal]\n")
		} else {
			b.WriteString("\n\n[明确交接目标]\n")
		}
		b.WriteString(trimmed)
	}
	return b.String()
}

func escapeMarkdownLinkLabel(s string) string {
	s = strings.ReplaceAll(s, "\r\n", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.ReplaceAll(s, "[", `\[`)
	s = strings.ReplaceAll(s, "]", `\]`)
	return strings.TrimSpace(s)
}

func formatSpawnReturnSuccessContent(subtopicID, subtopicTitle string, reply store.Message, loc i18n.Locale) string {
	link := fmt.Sprintf("[%s](clowder://topic/%s)", escapeMarkdownLinkLabel(subtopicTitle), subtopicID)
	speaker := strings.TrimSpace(reply.SenderName)
	if speaker == "" {
		speaker = strings.TrimSpace(reply.AgentID)
	}
	summary := strings.TrimSpace(reply.Content)
	if summary == "" && len(reply.WorkRefs) > 0 {
		parts := make([]string, 0, len(reply.WorkRefs))
		for _, wr := range reply.WorkRefs {
			parts = append(parts, fmt.Sprintf("%s (`work:%s@v%d`)", wr.Title, wr.Slug, wr.Version))
		}
		summary = i18n.Pick(loc, "已发布作品：", "Published works: ") + strings.Join(parts, "、")
	}
	if summary == "" {
		summary = i18n.Pick(loc, "（子话题已完成收口，无正文摘要）", "(Subtopic settled with no text summary.)")
	} else {
		summary = truncateHeadTailForLocale(summary, maxSpawnReturnSummaryRunes, loc)
	}
	if i18n.IsEnglish(loc) {
		if speaker != "" {
			return fmt.Sprintf("Subtopic %s settled (final reply by %s):\n\n%s", link, speaker, summary)
		}
		return fmt.Sprintf("Subtopic %s settled:\n\n%s", link, summary)
	}
	if speaker != "" {
		return fmt.Sprintf("子话题 %s 已完成收口（%s）：\n\n%s", link, speaker, summary)
	}
	return fmt.Sprintf("子话题 %s 已完成收口：\n\n%s", link, summary)
}

func formatSpawnReturnErrorContent(subtopicID, subtopicTitle string, errMsg store.Message, errNote string, loc i18n.Locale) string {
	link := fmt.Sprintf("[%s](clowder://topic/%s)", escapeMarkdownLinkLabel(subtopicTitle), subtopicID)
	speaker := strings.TrimSpace(errMsg.SenderName)
	if speaker == "" {
		speaker = strings.TrimSpace(errMsg.AgentID)
	}
	detail := strings.TrimSpace(errNote)
	if detail == "" {
		detail = strings.TrimSpace(errMsg.ErrorText)
	}
	if detail == "" {
		detail = i18n.Pick(loc, "子话题执行发生未知异常", "Subtopic stopped due to an unknown error")
	} else {
		detail = truncateHeadTailForLocale(detail, maxSpawnReturnErrorRunes, loc)
	}
	if i18n.IsEnglish(loc) {
		if speaker != "" {
			return fmt.Sprintf("Subtopic %s stopped with error (%s):\n\n%s", link, speaker, detail)
		}
		return fmt.Sprintf("Subtopic %s stopped with error:\n\n%s", link, detail)
	}
	if speaker != "" {
		return fmt.Sprintf("子话题 %s 执行异常中断（%s）：\n\n%s", link, speaker, detail)
	}
	return fmt.Sprintf("子话题 %s 执行异常中断：\n\n%s", link, detail)
}

func (e *Engine) writeReturnReceipt(ctx context.Context, tp store.Topic, senderName, content, note string) (string, error) {
	msg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:     tp.ID,
		Channel:     store.ChannelPublic,
		SenderType:  store.SenderSystem,
		SenderName:  senderName,
		Content:     content,
		EventMeta:   subtopicReturnEventMeta(e.activePublicStreamingMessageID(tp.ID)),
		RoutingNote: note,
		Status:      store.StatusComplete,
	})
	if err != nil {
		return "", err
	}
	e.broker.Publish(tp.ID, SSEEvent{Type: "message_created", Data: msg})

	return msg.ID, nil
}

func (e *Engine) reportStartupInterruptedSubtopics(ctx context.Context, m *PlannedRestartManifest, ids []string) {
	planned := map[string]bool{}
	if m != nil {
		for _, turn := range m.Turns {
			if turn.Channel != store.ChannelDM {
				planned[turn.TopicID] = true
			}
		}
	}
	groups := map[slotKey][]store.Topic{}
	for _, id := range ids {
		if planned[id] {
			continue
		}
		tp, err := e.store.GetTopic(ctx, id)
		if err != nil || !tp.IsSubtopic || tp.Status != store.TopicError || tp.EndlessMode || tp.FreshLoopMode || (tp.ReturnTopicID != "" && !e.canConsumeSpawnReturn(ctx, tp, "")) {
			continue
		}
		target, agent, err := e.resolveSubtopicEscalationTarget(ctx, tp)
		if err != nil || target.ID == id || target.Archived {
			continue
		}
		key := slotKey{target.ID, agent}
		groups[key] = append(groups[key], tp)
	}
	loc := e.resolvedLocale(ctx)
	note := i18n.Pick(loc, "子话题在重启时中断，请判断哪些需要继续。", "Subtopics interrupted by restart. Decide which to resume.")
	for key, children := range groups {
		tp, err := e.store.GetTopic(ctx, key.topicID)
		if err != nil {
			continue
		}
		var links []string
		for _, child := range children {
			links = append(links, fmt.Sprintf("- [%s](clowder://topic/%s)", escapeMarkdownLinkLabel(child.Title), child.ID))
		}
		content := note + "\n" + strings.Join(links, "\n")
		paused, qErr := e.store.IsTopicQueuePaused(ctx, tp.ID)
		if qErr != nil || paused || tp.Status == store.TopicError || tp.Status == store.TopicNeedsReply || tp.EndlessMode || tp.FreshLoopMode || planned[tp.ID] {
			var id string
			id, err = e.writeReturnReceipt(ctx, tp, i18n.Pick(loc, "子话题回传", "Subtopic Return"), content, note)
			if m != nil && err == nil {
				m.startupReceipts = append(m.startupReceipts, id)
			}
		} else {
			_, err = e.deliverSpawnReturn(ctx, tp.ID, key.agentID, content, note, note, false)
		}
		if err != nil {
			applog.Warn("engine", "subtopic.restart_return_failed", "err", err)
			continue
		}
		for _, child := range children {
			if child.ReturnTopicID != "" {
				if _, _, _, err := e.store.ConsumeTopicReturnHook(ctx, child.ID); err != nil {
					applog.Warn("engine", "subtopic.consume_failed", "err", err)
				}
			}
		}
	}
}
