package engine

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strings"
	"time"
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
	anchorOriginMinRunes  = 60
	anchorOriginStep      = 20
	anchorDecisionLimit   = 2
	anchorLatestLimit     = 2
)

type anchorMsgRef struct {
	seq int64
	at  time.Time
}

type anchorScan struct {
	firstHuman  int
	recentHuman [anchorLatestLimit]int
	cardRefs    map[string]anchorMsgRef
	receiptRefs map[string]anchorMsgRef
}

type anchorItem struct {
	isOrigin     bool
	at           time.Time
	seq          int64
	line         string
	baseLine     string
	detailOn     bool
	originText   string
	originBudget int
}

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
	scan := scanAnchorMessages(allMsgs, trigger)
	items := make([]anchorItem, 0, 1+anchorLatestLimit+anchorDecisionLimit)
	if scan.firstHuman >= 0 {
		m := &allMsgs[scan.firstHuman]
		text := collapseAnchorText(m.Content)
		items = append(items, anchorItem{
			isOrigin:     true,
			at:           m.CreatedAt,
			seq:          m.Seq,
			line:         anchorOriginLine(text, m.Seq, anchorOriginRunes, c),
			originText:   text,
			originBudget: anchorOriginRunes,
		})
	}
	for j := 0; j < anchorLatestLimit; j++ {
		idx := scan.recentHuman[j]
		if idx < 0 || idx == scan.firstHuman || idx >= len(allMsgs) {
			continue
		}
		m := &allMsgs[idx]
		line := fmt.Sprintf(c.anchorLatestHumanFmt, m.Seq, clipAnchorText(collapseAnchorText(m.Content), anchorHumanRunes))
		items = append(items, anchorItem{at: m.CreatedAt, seq: m.Seq, line: line, baseLine: line})
	}
	items = append(items, anchorDecisionItems(decisions, scan, c)...)
	if len(items) == 0 {
		return
	}
	slices.SortStableFunc(items, func(a, b anchorItem) int {
		if order := a.at.Compare(b.at); order != 0 {
			return order
		}
		return cmp.Compare(a.seq, b.seq)
	})
	lines := fitAnchorLines(c.anchorHeader, items, c)
	b.WriteString(strings.Join(lines, "\n"))
}

// scanAnchorMessages walks the topic history once, keeping only the indices of
// the first and latest human messages plus approval card/receipt seq lookups.
func scanAnchorMessages(allMsgs []store.Message, trigger store.Message) anchorScan {
	scan := anchorScan{
		firstHuman:  -1,
		recentHuman: [anchorLatestLimit]int{-1, -1},
		cardRefs:    map[string]anchorMsgRef{},
		receiptRefs: map[string]anchorMsgRef{},
	}
	cardApprovalByMsgID := map[string]string{}
	for i := range allMsgs {
		m := &allMsgs[i]
		if m.ApprovalID != "" {
			scan.cardRefs[m.ApprovalID] = anchorMsgRef{seq: m.Seq, at: m.CreatedAt}
			if m.ID != "" {
				cardApprovalByMsgID[m.ID] = m.ApprovalID
			}
		}
		if m.SenderType == store.SenderSystem && m.TriggerMessageID != "" {
			if approvalID, ok := cardApprovalByMsgID[m.TriggerMessageID]; ok {
				scan.receiptRefs[approvalID] = anchorMsgRef{seq: m.Seq, at: m.CreatedAt}
			}
		}
		if !anchorHumanEligible(m, trigger) {
			continue
		}
		if scan.firstHuman < 0 {
			scan.firstHuman = i
		}
		scan.recentHuman[1] = scan.recentHuman[0]
		scan.recentHuman[0] = i
	}
	return scan
}

func anchorHumanEligible(m *store.Message, trigger store.Message) bool {
	if m.Channel == store.ChannelDM || m.SenderType != store.SenderUser {
		return false
	}
	if trigger.ID != "" && m.ID == trigger.ID {
		return false
	}
	return strings.TrimSpace(m.Content) != ""
}

func anchorDecisionItems(approvals []store.Approval, scan anchorScan, c *turnPromptCopy) []anchorItem {
	items := make([]anchorItem, 0, anchorDecisionLimit)
	for _, a := range approvals {
		if len(items) >= anchorDecisionLimit {
			break
		}
		if a.Status == store.ApprovalCanceled {
			continue
		}
		reason := collapseAnchorText(a.DecisionReason)
		if a.Status == store.ApprovalRejected && reason == "" {
			continue
		}
		seq, at := anchorDecisionPlacement(a, scan)
		title := clipAnchorText(collapseAnchorText(a.Title), anchorTitleRunes)
		noteBudget := anchorNoteRunes
		if len(items) > 0 {
			noteBudget = anchorSecondNoteRunes
		}
		extra := ""
		if reason != "" {
			extra = fmt.Sprintf(c.anchorNoteFmt, clipAnchorText(reason, noteBudget))
		}
		seqLabel := ""
		if seq > 0 {
			seqLabel = fmt.Sprintf("#%d ", seq)
		}
		if a.Status == store.ApprovalApproved {
			chosen := clipAnchorText(collapseAnchorText(a.ChosenOption), anchorOutcomeRunes)
			base := fmt.Sprintf(c.anchorDecisionApprovedFmt, seqLabel, title, chosen, "")
			full := fmt.Sprintf(c.anchorDecisionApprovedFmt, seqLabel, title, chosen, extra)
			if extra == "" {
				if summary := collapseAnchorText(a.Summary); summary != "" {
					full = base + " (" + clipAnchorText(summary, anchorSummaryRunes) + ")"
				}
			}
			items = append(items, anchorItem{
				at: at, seq: seq, line: full, baseLine: base,
				detailOn: full != base,
			})
			continue
		}
		base := fmt.Sprintf(c.anchorDecisionRejectedFmt, seqLabel, title, "")
		full := fmt.Sprintf(c.anchorDecisionRejectedFmt, seqLabel, title, extra)
		items = append(items, anchorItem{
			at: at, seq: seq, line: full, baseLine: base,
			detailOn: full != base,
		})
	}
	return items
}

func anchorDecisionPlacement(a store.Approval, scan anchorScan) (int64, time.Time) {
	at := time.Time{}
	if a.DecidedAt != nil {
		at = *a.DecidedAt
	}
	if at.IsZero() {
		at = a.UpdatedAt
	}
	if ref, ok := scan.receiptRefs[a.ID]; ok {
		if at.IsZero() {
			at = ref.at
		}
		return ref.seq, at
	}
	if !at.IsZero() {
		return 0, at
	}
	if ref, ok := scan.cardRefs[a.ID]; ok {
		return ref.seq, ref.at
	}
	return 0, a.CreatedAt
}

// fitAnchorLines enforces the hard rune cap without ever deleting the protected
// original request: decision details are dropped oldest-first, then older
// non-origin entries, and only as a last resort is the origin excerpt shortened
// down to anchorOriginMinRunes.
func fitAnchorLines(header string, items []anchorItem, c *turnPromptCopy) []string {
	render := func(items []anchorItem) []string {
		lines := make([]string, 0, len(items)+1)
		lines = append(lines, header)
		for i := range items {
			lines = append(lines, items[i].line)
		}
		return lines
	}
	lines := render(items)
	for anchorLinesRunes(lines) > maxAnchorRunes {
		progressed := false
		for i := range items {
			if items[i].detailOn {
				items[i].detailOn = false
				items[i].line = items[i].baseLine
				progressed = true
				break
			}
		}
		if progressed {
			lines = render(items)
			continue
		}
		drop := -1
		for i := range items {
			if !items[i].isOrigin {
				drop = i
				break
			}
		}
		if drop >= 0 {
			items = append(items[:drop], items[drop+1:]...)
			lines = render(items)
			continue
		}
		shrunk := false
		for i := range items {
			if items[i].isOrigin && items[i].originBudget > anchorOriginMinRunes {
				budget := items[i].originBudget - anchorOriginStep
				if budget < anchorOriginMinRunes {
					budget = anchorOriginMinRunes
				}
				items[i].originBudget = budget
				items[i].line = anchorOriginLine(items[i].originText, items[i].seq, budget, c)
				shrunk = true
				break
			}
		}
		if shrunk {
			lines = render(items)
			continue
		}
		if len(lines) <= 1 {
			break
		}
		lines = lines[:len(lines)-1]
		items = items[:len(items)-1]
	}
	return lines
}

func anchorOriginLine(text string, seq int64, maxRunes int, c *turnPromptCopy) string {
	return fmt.Sprintf(c.anchorOriginFmt, seq, clipAnchorText(text, maxRunes))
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
