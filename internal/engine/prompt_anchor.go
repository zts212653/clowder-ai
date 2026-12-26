package engine

import (
	"context"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	maxAnchorRunes        = 600
	anchorTitleRunes      = 36
	anchorOutcomeRunes    = 40
	anchorNoteRunes       = 100
	anchorSecondNoteRunes = 40
	anchorSummaryRunes    = 50
	anchorHumanRunes      = 100
	anchorOriginRunes     = 120
	anchorDecisionLimit   = 2
	anchorLatestLimit     = 2
)

// buildTopicAnchor renders the per-turn hot anchor for ordinary public topics.
// DMs and friend topics skip it (and skip the approval query). The anchor is
// derived deterministically from in-memory history plus one bounded handled
// decision lookup; it never feeds DeliveredMessageIDs or seen state.
func (e *Engine) buildTopicAnchor(
	ctx context.Context,
	tp store.Topic,
	allMsgs []store.Message,
	trigger store.Message,
	isDM bool,
	loc i18n.Locale,
) string {
	if isDM || store.IsFriendTopicExternalKey(tp.ExternalKey) {
		return ""
	}
	decisions, err := e.store.ListApprovals(ctx, store.ApprovalFilter{
		TopicID: tp.ID,
		Status:  "handled",
		Kind:    store.ApprovalKindDecision,
		Limit:   8,
	})
	if err != nil {
		decisions = nil
	}
	var b strings.Builder
	writeTopicAnchor(&b, allMsgs, trigger, decisions, loc)
	return b.String()
}

func writeTopicAnchor(
	b *strings.Builder,
	allMsgs []store.Message,
	trigger store.Message,
	decisions []store.Approval,
	loc i18n.Locale,
) {
	c := turnCopyForLocale(loc)
	humans := anchorHumanMessages(allMsgs, trigger)
	decisionLines := anchorDecisionLines(decisions, c)
	humanLines := anchorHumanLines(humans, c)
	originLine := anchorOriginLine(humans, c)
	if len(decisionLines) == 0 && len(humanLines) == 0 && originLine == "" {
		return
	}
	lines := make([]string, 0, 1+len(decisionLines)+len(humanLines)+1)
	lines = append(lines, c.anchorHeader)
	lines = append(lines, decisionLines...)
	lines = append(lines, humanLines...)
	if originLine != "" {
		lines = append(lines, originLine)
	}
	for len(lines) > 1 && anchorLinesRunes(lines) > maxAnchorRunes {
		lines = lines[:len(lines)-1]
	}
	b.WriteString(strings.Join(lines, "\n"))
}

func anchorHumanMessages(allMsgs []store.Message, trigger store.Message) []store.Message {
	humans := make([]store.Message, 0, 4)
	for _, m := range allMsgs {
		if m.Channel == store.ChannelDM || m.SenderType != store.SenderUser {
			continue
		}
		if trigger.ID != "" && m.ID == trigger.ID {
			continue
		}
		if strings.TrimSpace(m.Content) == "" {
			continue
		}
		humans = append(humans, m)
	}
	return humans
}

func anchorDecisionLines(approvals []store.Approval, c *turnPromptCopy) []string {
	lines := make([]string, 0, anchorDecisionLimit)
	for _, a := range approvals {
		if len(lines) >= anchorDecisionLimit {
			break
		}
		if a.Status == store.ApprovalCanceled {
			continue
		}
		reason := collapseAnchorText(a.DecisionReason)
		if a.Status == store.ApprovalRejected && reason == "" {
			continue
		}
		title := clipAnchorText(collapseAnchorText(a.Title), anchorTitleRunes)
		noteBudget := anchorNoteRunes
		if len(lines) > 0 {
			noteBudget = anchorSecondNoteRunes
		}
		extra := ""
		if reason != "" {
			extra = fmt.Sprintf(c.anchorNoteFmt, clipAnchorText(reason, noteBudget))
		}
		if a.Status == store.ApprovalApproved {
			chosen := clipAnchorText(collapseAnchorText(a.ChosenOption), anchorOutcomeRunes)
			suffix := ""
			if extra == "" {
				if summary := collapseAnchorText(a.Summary); summary != "" {
					suffix = " (" + clipAnchorText(summary, anchorSummaryRunes) + ")"
				}
			}
			lines = append(lines, fmt.Sprintf(c.anchorDecisionApprovedFmt, title, chosen, extra)+suffix)
			continue
		}
		lines = append(lines, fmt.Sprintf(c.anchorDecisionRejectedFmt, title, extra))
	}
	return lines
}

func anchorHumanLines(humans []store.Message, c *turnPromptCopy) []string {
	if len(humans) <= 1 {
		return nil
	}
	originID := humans[0].ID
	start := len(humans) - anchorLatestLimit
	if start < 1 {
		start = 1
	}
	lines := make([]string, 0, anchorLatestLimit)
	for i := len(humans) - 1; i >= start && len(lines) < anchorLatestLimit; i-- {
		m := humans[i]
		if originID != "" && m.ID == originID {
			continue
		}
		lines = append(lines, fmt.Sprintf(c.anchorLatestHumanFmt, m.Seq, clipAnchorText(collapseAnchorText(m.Content), anchorHumanRunes)))
	}
	return lines
}

func anchorOriginLine(humans []store.Message, c *turnPromptCopy) string {
	if len(humans) == 0 {
		return ""
	}
	m := humans[0]
	return fmt.Sprintf(c.anchorOriginFmt, m.Seq, clipAnchorText(collapseAnchorText(m.Content), anchorOriginRunes))
}

func anchorLinesRunes(lines []string) int {
	total := len(lines) - 1
	for _, line := range lines {
		total += utf8.RuneCountInString(line)
	}
	return total
}

func collapseAnchorText(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

// clipAnchorText truncates to maxRunes with a 70/30 head-heavy split and an
// ellipsis marker so the kept prefix stays dominant.
func clipAnchorText(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return s
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	const marker = "…"
	if maxRunes == 1 {
		return marker
	}
	budget := maxRunes - utf8.RuneCountInString(marker)
	headLen := budget * 70 / 100
	tailLen := budget - headLen
	if tailLen <= 0 {
		return string(runes[:budget]) + marker
	}
	return string(runes[:headLen]) + marker + string(runes[len(runes)-tailLen:])
}

func prependPromptBlocks(prefix, prompt string) string {
	if strings.TrimSpace(prompt) == "" {
		return prefix
	}
	return prefix + "\n\n" + prompt
}
