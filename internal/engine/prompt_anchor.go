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

const maxAnchorRunes = 600
const anchorSummaryRunes = 50

type anchorItem struct {
	line string
	seq  int64
	at   time.Time
}

type anchorScan struct {
	firstHuman  int
	recentHuman [2]int
	cardRefs    map[string]anchorItem
	receiptRefs map[string]anchorItem
}

func (e *Engine) buildTopicAnchor(ctx context.Context, tp store.Topic, allMsgs []store.Message, trigger store.Message, isDM bool, loc i18n.Locale) string {
	if isDM || store.IsFriendTopicExternalKey(tp.ExternalKey) {
		return ""
	}
	decisions, err := e.store.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Status: "handled", Kind: store.ApprovalKindDecision, Limit: 8})
	if err != nil {
		decisions = nil
	}
	var b strings.Builder
	writeTopicAnchorForTopic(&b, tp, allMsgs, trigger, decisions, loc)
	return b.String()
}

func scanAnchorMessages(tp store.Topic, allMsgs []store.Message, trigger store.Message) anchorScan {
	scan := anchorScan{firstHuman: -1, recentHuman: [2]int{-1, -1}, cardRefs: map[string]anchorItem{}, receiptRefs: map[string]anchorItem{}}
	cardApprovalByMsgID := map[string]string{}
	for i := range allMsgs {
		m := &allMsgs[i]
		if m.ApprovalID != "" {
			scan.cardRefs[m.ApprovalID] = anchorItem{seq: m.Seq, at: m.CreatedAt}
			cardApprovalByMsgID[m.ID] = m.ApprovalID
		}
		if id := cardApprovalByMsgID[m.TriggerMessageID]; m.SenderType == store.SenderSystem && m.TriggerMessageID != "" && id != "" {
			scan.receiptRefs[id] = anchorItem{seq: m.Seq, at: m.CreatedAt}
		}
		if !isDirectHumanMessage(tp, *m) || (trigger.ID != "" && m.ID == trigger.ID) || strings.TrimSpace(m.Content) == "" {
			continue
		}
		if scan.firstHuman < 0 {
			scan.firstHuman = i
			continue
		}
		scan.recentHuman[1] = scan.recentHuman[0]
		scan.recentHuman[0] = i
	}
	return scan
}

func anchorDecisionPlacement(a *store.Approval, scan anchorScan) anchorItem {
	ref := scan.receiptRefs[a.ID]
	if a.DecidedAt != nil && !a.DecidedAt.IsZero() {
		ref.at = *a.DecidedAt
	} else if !a.UpdatedAt.IsZero() {
		ref.at = a.UpdatedAt
	}
	if ref.at.IsZero() && ref.seq == 0 {
		return cmp.Or(scan.cardRefs[a.ID], anchorItem{at: a.CreatedAt})
	}
	return ref
}

func compareAnchor(a, b anchorItem) int {
	if n := a.at.Compare(b.at); n != 0 {
		return n
	}
	return cmp.Compare(a.seq, b.seq)
}

type anchorField struct {
	text       string
	floor, cap int
}

// Charge every minimum before spending the remainder in argument order.
func fillAnchor(rem int, fields ...*anchorField) int {
	for _, f := range fields {
		f.cap = min(f.cap, utf8.RuneCountInString(f.text))
		f.floor = min(f.floor, f.cap)
		rem -= f.floor
	}
	for _, f := range fields {
		extra := min(rem, f.cap-f.floor)
		rem -= extra
		f.text = clipAnchorText(f.text, f.floor+extra)
	}
	return rem
}

func writeTopicAnchor(b *strings.Builder, msgs []store.Message, trigger store.Message, decisions []store.Approval, loc i18n.Locale) {
	writeTopicAnchorForTopic(b, store.Topic{}, msgs, trigger, decisions, loc)
}

func writeTopicAnchorForTopic(b *strings.Builder, tp store.Topic, msgs []store.Message, trigger store.Message, decisions []store.Approval, loc i18n.Locale) {
	c := turnCopyForLocale(loc)
	scan := scanAnchorMessages(tp, msgs, trigger)
	rem := maxAnchorRunes - utf8.RuneCountInString(c.anchorHeader)
	items := make([]anchorItem, 0, 5)
	human := func(idx int, format string, floor, cap int) (anchorItem, anchorField) {
		if idx < 0 {
			return anchorItem{}, anchorField{}
		}
		m := &msgs[idx]
		prefix := fmt.Sprintf(format, m.Seq, "")
		return anchorItem{prefix, m.Seq, m.CreatedAt}, anchorField{collapseAnchorText(m.Content), floor, cap}
	}
	origin, goal := human(scan.firstHuman, c.anchorOriginFmt, 80, 120)
	latest, correction := human(scan.recentHuman[0], c.anchorLatestHumanFmt, 90, 100)
	previous, older := human(scan.recentHuman[1], c.anchorLatestHumanFmt, 24, 100)
	for _, item := range []anchorItem{origin, latest} {
		if item.line != "" {
			rem -= 1 + utf8.RuneCountInString(item.line)
		}
	}
	addPrevious := func() {
		cost := 1 + utf8.RuneCountInString(previous.line)
		if previous.line != "" && rem >= cost+older.floor {
			rem = fillAnchor(rem-cost, &older)
			previous.line += older.text
			items = append(items, previous)
		}
	}
	count := 0
	for i := range decisions {
		a := &decisions[i]
		if a.Status == store.ApprovalCanceled || (a.Status == store.ApprovalRejected && strings.TrimSpace(a.DecisionReason) == "") {
			continue
		}
		item := anchorDecisionPlacement(a, scan)
		if count == 1 && compareAnchor(previous, item) > 0 {
			addPrevious()
			previous.line = ""
		}
		label := ""
		if item.seq > 0 {
			label = fmt.Sprintf("#%d ", item.seq)
		}
		title := anchorField{collapseAnchorText(a.Title), 28, 36}
		chosen := anchorField{"", 0, 40}
		if a.Status == store.ApprovalApproved {
			chosen = anchorField{collapseAnchorText(a.ChosenOption), 28, 40}
		}
		note := anchorField{collapseAnchorText(a.DecisionReason), 90, 100}
		render := func(t, o, r string) string {
			extra := ""
			if note.text != "" {
				extra = fmt.Sprintf(c.anchorNoteFmt, r)
			}
			if a.Status == store.ApprovalApproved {
				return fmt.Sprintf(c.anchorDecisionApprovedFmt, label, t, o, extra)
			}
			return fmt.Sprintf(c.anchorDecisionRejectedFmt, label, t, extra)
		}
		cost := 1 + utf8.RuneCountInString(render("", "", ""))
		if count == 0 {
			rem = fillAnchor(rem-cost, &note, &correction, &title, &chosen, &goal)
		} else {
			// Never show an older authorization without room for its restriction.
			title.floor, chosen.floor, note.floor, note.cap = 16, min(16, chosen.floor), 20, 40
			if note.text == "" {
				note.floor = 0
			}
			if rem < cost+title.floor+chosen.floor+note.floor {
				break
			}
			rem = fillAnchor(rem-cost, &note, &title, &chosen)
		}
		item.line = render(title.text, chosen.text, note.text)
		if note.text == "" && rem >= 19 && strings.TrimSpace(a.Summary) != "" {
			summary := clipAnchorText(collapseAnchorText(a.Summary), min(anchorSummaryRunes, rem-3))
			item.line = item.line + " (" + summary + ")"
			rem -= 3 + utf8.RuneCountInString(summary)
		}
		items = append(items, item)
		count++
		if count == 2 {
			break
		}
	}
	if count == 0 {
		rem = fillAnchor(rem, &correction, &goal)
	}
	addPrevious()
	if origin.line != "" {
		origin.line += goal.text
		items = append(items, origin)
	}
	if latest.line != "" {
		latest.line += correction.text
		items = append(items, latest)
	}
	if len(items) == 0 {
		return
	}
	slices.SortStableFunc(items, compareAnchor)
	b.WriteString(c.anchorHeader)
	for _, item := range items {
		b.WriteByte('\n')
		b.WriteString(item.line)
	}
}

func collapseAnchorText(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

// clipAnchorText truncates to maxRunes with a 70/30 head-heavy split and an
// ellipsis marker so the kept prefix stays dominant.
func clipAnchorText(s string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	runes := []rune(s)
	head := (maxRunes - 1) * 70 / 100
	return string(runes[:head]) + "…" + string(runes[len(runes)-(maxRunes-1-head):])
}

func prependPromptBlocks(prefix, prompt string) string {
	if strings.TrimSpace(prompt) == "" {
		return prefix
	}
	return prefix + "\n\n" + prompt
}
