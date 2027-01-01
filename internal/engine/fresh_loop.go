package engine

import (
	"context"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// buildFreshLoopPrompt constructs the minimal zero-history prompt for a Fresh Loop turn:
// only the user's configured bootstrap prompt plus any new direct human public messages
// posted after afterUserSeq (delivered once, then skipped on subsequent rounds).
func buildFreshLoopPrompt(
	promptText string,
	allMsgs []store.Message,
	afterUserSeq int64,
	loc i18n.Locale,
) (TurnPromptResult, int64, []runtime.Attachment) {
	c := turnCopyForLocale(loc)
	var newHuman []store.Message
	var maxUserSeq int64
	var deliveredIDs []string
	var attachments []runtime.Attachment

	for _, m := range allMsgs {
		if !isDirectHumanMessage(m) || m.Seq <= afterUserSeq {
			continue
		}
		newHuman = append(newHuman, m)
		if m.Seq > maxUserSeq {
			maxUserSeq = m.Seq
		}
		if m.ID != "" {
			deliveredIDs = append(deliveredIDs, m.ID)
		}
		if len(m.Attachments) > 0 {
			attachments = append(attachments, toRuntimeAttachments(m.Attachments)...)
		}
	}

	var b strings.Builder
	if trimmed := strings.TrimSpace(promptText); trimmed != "" {
		b.WriteString(trimmed)
	}
	if len(newHuman) > 0 {
		if b.Len() > 0 {
			b.WriteString("\n\n")
		}
		b.WriteString(i18n.Pick(loc, "[人类新消息]\n", "[New human message]\n"))
		for i, m := range newHuman {
			if i > 0 {
				b.WriteString("\n\n")
			}
			writeTurnTriggerSection(&b, "", nil, allMsgs, m, store.ChannelPublic, loc, c, nil)
		}
	}
	if b.Len() == 0 {
		b.WriteString(i18n.Pick(loc, "请开始新一轮工作。", "Start a new round."))
	}
	return TurnPromptResult{
		Prompt:              b.String(),
		DeliveredMessageIDs: deliveredIDs,
	}, maxUserSeq, attachments
}

func (tr *turnRunner) initFreshLoopTurn(tp store.Topic, agentID, existingSessID string) {
	tr.isFreshLoopTurn = tp.FreshLoopMode && tr.channel != store.ChannelDM && tp.LeadAgentID != "" && agentID == tp.LeadAgentID
	if tr.isFreshLoopTurn {
		if existingSessID != "" {
			_ = tr.e.store.ClearAgentSession(tr.ctx, tr.task.topicID, agentID)
		}
		tr.requestedSessID = ""
		tr.persistedSessID = ""
		return
	}
	tr.requestedSessID = existingSessID
	tr.persistedSessID = existingSessID
}

func (tr *turnRunner) prepareFreshLoopPrompt(latestTP store.Topic, allMsgs []store.Message, isDMTurn bool) TurnPromptResult {
	res, deliveredSeq, flAttachments := buildFreshLoopPrompt(
		latestTP.FreshLoopPrompt, allMsgs, latestTP.FreshLoopUserSeq, tr.turnLocale,
	)
	tr.freshLoopDeliveredUserSeq = deliveredSeq
	tr.freshLoopAttachments = flAttachments
	if hint := formatTopicTitleHintForTurn(latestTP, isDMTurn, tr.turnLocale); hint != "" {
		res.Prompt += "\n\n" + hint
	}
	return res
}

// finalizeFreshLoopTurn is the single consumption commit point for Fresh Loop turns
// (used by both normal completion and empty-split-tail cleanup). It advances the human
// message watermark only for messages actually consumed (initial prompt delivery plus
// steers that received output) and always clears the CLI session binding.
func (tr *turnRunner) finalizeFreshLoopTurn(completed bool) {
	ctx := context.Background()
	if completed {
		maxSeq := tr.freshLoopDeliveredUserSeq
		for _, id := range tr.seg.answeredSteers() {
			if m, err := tr.e.store.GetMessage(ctx, id); err == nil && m.TopicID == tr.task.topicID && isDirectHumanMessage(m) && m.Seq > maxSeq {
				maxSeq = m.Seq
			}
		}
		if maxSeq > 0 {
			_ = tr.e.store.AdvanceTopicFreshLoopUserSeq(ctx, tr.task.topicID, maxSeq)
		}
	}
	_ = tr.e.store.ClearAgentSession(ctx, tr.task.topicID, tr.agent.ID)
}

// StartFreshLoopTopic immediately wakes the coordinator for a Fresh Loop topic when it has a
// bootstrap prompt (or existing public history) and no agent is currently running or queued.
func (e *Engine) StartFreshLoopTopic(ctx context.Context, topicID string) (bool, error) {
	return e.startLoopTopic(ctx, topicID, true)
}
