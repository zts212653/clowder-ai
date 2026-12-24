package engine

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	maxSpawnReturnSummaryRunes = 600
	maxSpawnReturnErrorRunes   = 400
)

func (e *Engine) isShuttingDownOrPlannedRestart() bool {
	e.mu.Lock()
	expired := e.expirePlannedRestartLocked(time.Now().UTC())
	active := e.handover.shuttingDown || e.plannedRestart.active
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
	if tp.EndlessMode || tp.NeedsReplyNote != "" || tp.Status != store.TopicIdle {
		return
	}
	if e.isShuttingDownOrPlannedRestart() {
		return
	}
	finalReply, ok := e.resolveFinalPublicReplyForReturn(ctx, tp.ID, replyHint)
	if !ok {
		return
	}
	if e.isDraining() {
		if onDel := e.getOnDelegate(); onDel != nil && finalReply.ID != "" {
			onDel(tp.ID, finalReply.AgentID, finalReply.ID)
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
	e.deliverSpawnReturn(ctx, returnTopicID, returnAgentID, content, goal, routingNote)
}

// maybeNotifySpawnReturnOnError consumes a subtopic's one-shot `--then` hook once
// when execution stops due to an unexpected error (not manual stop or planned restart).
func (e *Engine) maybeNotifySpawnReturnOnError(ctx context.Context, topicID, finishingAgentID string, errMsg store.Message, errNote string) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil || tp.Archived || strings.TrimSpace(tp.ReturnTopicID) == "" || strings.TrimSpace(tp.ReturnAgentID) == "" || tp.ReturnTopicID == tp.ID {
		return
	}
	if e.isShuttingDownOrPlannedRestart() {
		return
	}
	if e.isDraining() {
		if onDel := e.getOnDelegate(); onDel != nil && errMsg.ID != "" {
			onDel(tp.ID, finishingAgentID, errMsg.ID)
		}
		return
	}
	if !e.canConsumeSpawnReturn(ctx, tp, finishingAgentID) {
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
	content := formatSpawnReturnErrorContent(tp.ID, subTitle, errMsg, errNote, loc)
	goal := i18n.Pick(
		loc,
		fmt.Sprintf("子话题「%s」执行异常中断，请查看失败摘要并决定排查、重试或向人类说明", subTitle),
		fmt.Sprintf("Subtopic %q stopped with an error—review the failure summary and decide whether to investigate, retry, or inform the user", subTitle),
	)
	routingNote := i18n.Pick(loc, fmt.Sprintf("子话题「%s」异常回传", subTitle), fmt.Sprintf("Error return from subtopic %q", subTitle))
	applog.Info("engine", "subtopic.return_error", "subtopic", applog.ShortID(tp.ID), "returnTopic", applog.ShortID(returnTopicID), "returnAgent", returnAgentID)
	e.deliverSpawnReturn(ctx, returnTopicID, returnAgentID, content, goal, routingNote)
}

func (e *Engine) deliverSpawnReturn(ctx context.Context, returnTopicID, returnAgentID, content, goal, routingNote string) {
	retTP, err := e.store.GetTopic(ctx, returnTopicID)
	if err != nil || retTP.Archived {
		return
	}
	loc := e.resolvedLocale(ctx)
	senderName := i18n.Pick(loc, "子话题回传", "Subtopic Return")
	ag, aErr := e.getResolvedAgent(ctx, returnAgentID)
	if aErr != nil || !ag.IsCallable() || ag.QuotaExhausted {
		note := routingNote
		if aErr == nil && ag.QuotaExhausted {
			reason := strings.TrimSpace(ag.QuotaExhaustedReason)
			if reason == "" {
				reason = i18n.Pick(loc, "额度已耗尽", "Quota exhausted")
			}
			skipNote := i18n.Pick(
				loc,
				fmt.Sprintf("%s 当前%s，已跳过自动唤醒", ag.DisplayName, reason),
				fmt.Sprintf("%s is currently out of quota (%s); auto-wake skipped", ag.DisplayName, reason),
			)
			if note != "" {
				note += " · " + skipNote
			} else {
				note = skipNote
			}
		}
		msg, mErr := e.store.CreateMessage(ctx, store.Message{
			TopicID:     returnTopicID,
			Channel:     store.ChannelPublic,
			SenderType:  store.SenderSystem,
			SenderName:  senderName,
			Content:     content,
			RoutingNote: note,
			Status:      store.StatusComplete,
		})
		if mErr == nil {
			e.broker.Publish(returnTopicID, SSEEvent{Type: "message_created", Data: msg})
		}
		return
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
		applog.Warn("engine", "subtopic.return_enqueue_failed", "returnTopic", applog.ShortID(returnTopicID), "returnAgent", ag.ID, "err", err)
		return
	}
	e.publishQueueUpdated(returnTopicID)
	e.tryDrainTopic(returnTopicID)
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
