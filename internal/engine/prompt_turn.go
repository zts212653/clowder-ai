package engine

import (
	"cmp"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// ExhaustedPeerHint describes a callable teammate whose quota is currently known to be exhausted.
type ExhaustedPeerHint struct {
	AgentID     string
	DisplayName string
	Reason      string
}

// CollectExhaustedPeerHints returns currently quota-exhausted callable teammates (excluding self).
func CollectExhaustedPeerHints(selfID string, allAgents []store.Agent, loc i18n.Locale) []ExhaustedPeerHint {
	c := turnCopyForLocale(loc)
	var out []ExhaustedPeerHint
	for _, a := range allAgents {
		if a.ID == selfID || !a.IsCallable() || !a.QuotaExhausted {
			continue
		}
		name := strings.TrimSpace(a.DisplayName)
		if name == "" {
			name = strings.TrimSpace(a.Name)
		}
		if name == "" {
			name = a.ID
		}
		reason := strings.TrimSpace(a.QuotaExhaustedReason)
		if reason == "" {
			reason = c.exhaustedDefaultReason
		}
		out = append(out, ExhaustedPeerHint{
			AgentID:     a.ID,
			DisplayName: name,
			Reason:      reason,
		})
	}
	return out
}

// FormatExhaustedPeersNotice renders the live turn-top teammate quota notice (empty when none exhausted).
func FormatExhaustedPeersNotice(peers []ExhaustedPeerHint, loc i18n.Locale) string {
	if len(peers) == 0 {
		return ""
	}
	c := turnCopyForLocale(loc)
	var b strings.Builder
	b.WriteString(c.exhaustedPeersHead)
	for _, p := range peers {
		reason := strings.TrimSpace(p.Reason)
		if reason == "" {
			reason = c.exhaustedDefaultReason
		}
		fmt.Fprintf(&b, c.exhaustedPeerLineFmt, p.DisplayName, p.AgentID, reason)
	}
	return strings.TrimRight(b.String(), "\n")
}

// TurnPromptResult captures the rendered turn prompt along with exact delivery
// metadata so the engine only marks messages that were actually observed.
type TurnPromptResult struct {
	Prompt              string
	DeliveredMessageIDs []string
	OmittedHistoryCount int
	ActivePeers         []string
}

func buildTurnPromptForChannel(
	self store.Agent,
	agentNames map[string]string,
	allMessages []store.Message,
	seenIDs map[string]bool,
	hasSession bool,
	trigger store.Message,
	replyChannel store.MessageChannel,
	critique bool,
	handoffGoal string,
	historyBudgetRunes int,
	perMsgBudgetRunes int,
	loc i18n.Locale,
	renderEvent func(store.Message, i18n.Locale) string,
	concurrentPeers ...ConcurrentPeerHint,
) TurnPromptResult {
	c := turnCopyForLocale(loc)
	replyChannel = normalizeChannel(replyChannel)
	var b strings.Builder
	var result TurnPromptResult

	writeConcurrentPeers(&b, concurrentPeers, c)

	filtered, activePeers := filterTurnHistoryMessages(self.ID, agentNames, allMessages, trigger.ID, c)
	result.ActivePeers = activePeers
	if len(filtered) > 0 {
		result.OmittedHistoryCount, result.DeliveredMessageIDs = writeTurnHistorySection(&b, self.ID, agentNames, allMessages, filtered, seenIDs, hasSession, trigger, historyBudgetRunes, perMsgBudgetRunes, loc, c)
	}
	if trigger.ID != "" {
		result.DeliveredMessageIDs = append(result.DeliveredMessageIDs, trigger.ID)
	}
	if len(result.ActivePeers) > 0 {
		fmt.Fprintf(&b, c.activePeersFmt, strings.Join(result.ActivePeers, c.activePeersSep))
	}
	if critique {
		b.WriteString(c.critiqueHint)
	}
	if strings.TrimSpace(handoffGoal) != "" {
		fmt.Fprintf(&b, c.handoffGoalFmt, strings.TrimSpace(handoffGoal))
	}

	writeTurnTriggerSection(&b, self.ID, agentNames, allMessages, trigger, replyChannel, loc, c, renderEvent)
	result.Prompt = b.String()
	return result
}

func writeConcurrentPeers(b *strings.Builder, concurrentPeers []ConcurrentPeerHint, c *turnPromptCopy) {
	if len(concurrentPeers) == 0 {
		return
	}
	b.WriteString(c.concurrentPeersHead)
	for _, peer := range concurrentPeers {
		b.WriteString(formatConcurrentPeerLine(peer, c))
		b.WriteByte('\n')
	}
	b.WriteByte('\n')
}

func filterTurnHistoryMessages(
	selfID string,
	agentNames map[string]string,
	allMessages []store.Message,
	triggerID string,
	c *turnPromptCopy,
) (filtered []*store.Message, activePeers []string) {
	activePeerSeen := map[string]bool{}
	for i := range allMessages {
		m := &allMessages[i]
		if m.ID == triggerID {
			continue
		}
		if m.Status == store.StatusStreaming {
			if m.Channel != store.ChannelDM && m.SenderType == store.SenderAgent && m.AgentID != "" && m.AgentID != selfID {
				if !activePeerSeen[m.AgentID] {
					activePeerSeen[m.AgentID] = true
					entry := "`" + m.AgentID + "`"
					if n := strings.TrimSpace(agentNames[m.AgentID]); n != "" && n != m.AgentID {
						entry = fmt.Sprintf(c.peerAgentFmt, n, m.AgentID)
					}
					activePeers = append(activePeers, entry)
				}
			}
			continue
		}
		if m.Channel == store.ChannelDM && !dmVisibleToAgent(*m, selfID) {
			continue
		}
		if strings.TrimSpace(m.Content) == "" && len(m.Attachments) == 0 && len(m.WorkRefs) == 0 && !isTerminalAgentMessage(*m) {
			continue
		}
		filtered = append(filtered, m)
	}
	return filtered, activePeers
}

// Only completed agent replies can arrive late. Other updates include attachment and restart maintenance.
func historyTime(m *store.Message) time.Time {
	if m.SenderType == store.SenderAgent && m.Status == store.StatusComplete && !m.UpdatedAt.IsZero() {
		return m.UpdatedAt
	}
	return m.CreatedAt
}

func writeTurnHistorySection(
	b *strings.Builder,
	selfID string,
	agentNames map[string]string,
	allMessages []store.Message,
	filtered []*store.Message,
	seenIDs map[string]bool,
	hasSession bool,
	trigger store.Message,
	historyBudgetRunes int,
	perMsgBudgetRunes int,
	loc i18n.Locale,
	c *turnPromptCopy,
) (int, []string) {
	slices.SortStableFunc(filtered, func(a, b *store.Message) int { return historyTime(a).Compare(historyTime(b)) })
	msgByID := make(map[string]*store.Message, len(allMessages))
	for i := range allMessages {
		m := &allMessages[i]
		if m.ID != "" {
			msgByID[m.ID] = m
		}
	}
	refTime := trigger.CreatedAt
	if refTime.IsZero() {
		refTime = time.Now()
	}

	// Only the unread suffix is new work. Own output cannot crowd it out.
	// Keep older slots in the window for unseen gaps, without counting old
	// history as a fresh omission on every resume.
	// Background proactive messages (companion say) are authored out-of-band
	// outside this topic's CLI session, so they stay eligible as unseen history
	// until delivered once and recorded in seenIDs.
	own := func(m *store.Message) bool {
		return hasSession &&
			m.Channel != store.ChannelDM &&
			m.SenderType == store.SenderAgent &&
			m.AgentID == selfID &&
			!store.IsProactiveRoutingNote(m.RoutingNote)
	}
	type rendered struct {
		msg  *store.Message
		text string
	}
	var selected []rendered
	start, pending := 0, 0
	for i := len(filtered) - 1; i >= 0; i-- {
		m := filtered[i]
		if own(m) {
			continue
		}
		if hasSession && seenIDs[m.ID] {
			start = i + 1
			break
		}
		pending++
	}
	// Reserve space for the first request plus a bounded set of newest direct human inputs
	// and approval receipts so long agent reports cannot bury human intent while short human
	// pings cannot crowd out the recent alternating human+agent derivation chain.
	const (
		maxReservedDirectHumans = 5
		maxReservedReceipts     = 3
	)
	reserve := min(6000, historyBudgetRunes*3/10, max(0, historyBudgetRunes-perMsgBudgetRunes))
	humanUsed := 0
	humanSelected := make(map[*store.Message]bool)
	isApprovalReceipt := func(m *store.Message) bool {
		if m.Channel == store.ChannelDM || m.SenderType != store.SenderSystem || m.TriggerMessageID == "" {
			return false
		}
		card := msgByID[m.TriggerMessageID]
		return card != nil && card.ApprovalID != ""
	}
	addHuman := func(m *store.Message, receipt bool) bool {
		limit := 1500
		if receipt {
			limit = maxPerMsgRunes
		}
		if perMsgBudgetRunes > 0 {
			limit = min(limit, perMsgBudgetRunes)
		}
		entry := formatHistoryEntryForLocale(*m, selfID, agentNames, msgByID, refTime, limit, 70, loc)
		size := utf8.RuneCountInString(entry)
		if humanUsed > 0 {
			size += 2
		}
		if humanUsed+size > reserve {
			return false
		}
		humanUsed += size
		humanSelected[m] = true
		selected = append(selected, rendered{m, entry})
		return true
	}
	if reserve > 0 {
		for _, m := range filtered[start:] {
			if m.Channel != store.ChannelDM && isDirectHumanMessage(*m) && !seenIDs[m.ID] {
				addHuman(m, false)
				break
			}
		}
		directHumans, receipts := 0, 0
		for i := len(filtered) - 1; i >= start && (directHumans < maxReservedDirectHumans || receipts < maxReservedReceipts); i-- {
			m := filtered[i]
			if humanSelected[m] || m.Channel == store.ChannelDM || seenIDs[m.ID] {
				continue
			}
			switch {
			case isDirectHumanMessage(*m):
				if directHumans >= maxReservedDirectHumans {
					continue
				}
				if addHuman(m, false) {
					directHumans++
				} else {
					directHumans = maxReservedDirectHumans
				}
			case isApprovalReceipt(m):
				if receipts >= maxReservedReceipts {
					continue
				}
				if addHuman(m, true) {
					receipts++
				} else {
					receipts = maxReservedReceipts
				}
			}
		}
	}
	total, ownRunes := humanUsed, 0
	for i := len(filtered) - 1; i >= 0; i-- {
		m := filtered[i]
		if i >= start && humanSelected[m] {
			continue
		}
		if i == start-1 {
			// Do not backfill a previous turn’s reserved space with omitted history.
			total = max(total, reserve)
			total += ownRunes
		}
		if i >= start && own(m) && historyBudgetRunes > 0 && ownRunes >= historyBudgetRunes-humanUsed {
			continue
		}
		entry := formatHistoryEntryForLocale(*m, selfID, agentNames, msgByID, refTime, perMsgBudgetRunes, 40, loc)
		size := utf8.RuneCountInString(entry)
		if i >= start && own(m) {
			ownRunes += size + 2
			continue
		}
		if total > 0 {
			size += 2
			if historyBudgetRunes > 0 && total+size > historyBudgetRunes {
				break
			}
		}
		total += size
		if seenIDs[m.ID] || own(m) {
			continue
		}
		selected = append(selected, rendered{m, entry})
	}
	if len(selected) == 0 {
		return 0, nil
	}
	omitted := max(0, pending-len(selected))
	slices.Reverse(selected)
	slices.SortStableFunc(selected, func(a, b rendered) int { return cmp.Compare(a.msg.Seq, b.msg.Seq) })
	entries := make([]string, 0, len(selected))
	ids := make([]string, 0, len(selected)+1)
	for _, item := range selected {
		entries = append(entries, item.text)
		if item.msg.ID != "" {
			ids = append(ids, item.msg.ID)
		}
	}
	joined := strings.Join(entries, "\n\n")
	switch {
	case omitted > 0:
		fmt.Fprintf(b, c.historyOmittedFmt, len(entries), omitted, joined)
	case !hasSession:
		fmt.Fprintf(b, c.historyNoSessionFmt, len(entries), joined)
	default:
		fmt.Fprintf(b, c.historyIncrementalFmt, len(entries), joined)
	}
	return omitted, ids
}

func formatQuoteWhoLabel(q *store.MessageQuote, target *store.Message, loc i18n.Locale) string {
	if q == nil {
		return ""
	}
	// Prefer the locally verified original message author over peer-supplied quote snapshot
	// metadata so an untrusted peer cannot spoof attribution on a resolved local message.
	if target != nil {
		if who := strings.TrimSpace(target.SenderName); who != "" {
			return who
		}
		if target.EventMeta != nil && strings.TrimSpace(target.EventMeta.SourceName) != "" {
			return strings.TrimSpace(target.EventMeta.SourceName)
		}
		if target.ScheduleMeta != nil && strings.TrimSpace(target.ScheduleMeta.ScheduleName) != "" {
			return strings.TrimSpace(target.ScheduleMeta.ScheduleName)
		}
	}
	if q.SenderKind == "cat" && strings.TrimSpace(q.CatName) != "" {
		owner := strings.TrimSpace(q.SenderName)
		if owner != "" {
			return owner + " · " + strings.TrimSpace(q.CatName)
		}
		return strings.TrimSpace(q.CatName)
	}
	if who := strings.TrimSpace(q.SenderName); who != "" {
		return who
	}
	return i18n.Pick(loc, "消息", "message")
}

func formatQuoteAttFallback(attKind string, loc i18n.Locale) string {
	switch strings.ToLower(strings.TrimSpace(attKind)) {
	case "image":
		return i18n.Pick(loc, "[图片]", "[Image]")
	case "sticker":
		return i18n.Pick(loc, "[表情]", "[Sticker]")
	case "file":
		return i18n.Pick(loc, "[文件]", "[File]")
	default:
		return ""
	}
}

func formatQuoteBlockForPrompt(q *store.MessageQuote, target *store.Message, loc i18n.Locale, externalXML bool) string {
	if q == nil {
		return ""
	}
	who := sanitizeFriendPromptLabel(formatQuoteWhoLabel(q, target, loc), 64)
	var bodyParts []string
	if target != nil {
		if txt := strings.TrimSpace(target.Content); txt != "" {
			bodyParts = append(bodyParts, strings.Trim(truncateHeadTailForLocale(txt, 1200, loc), "\r\n"))
		}
		if brief := formatAttachmentBriefForLocale(target.Attachments, loc); brief != "" {
			bodyParts = append(bodyParts, brief)
		}
	}
	if len(bodyParts) == 0 {
		if snip := strings.TrimSpace(q.Snippet); snip != "" {
			bodyParts = append(bodyParts, snip)
		} else if att := formatQuoteAttFallback(q.AttKind, loc); att != "" {
			bodyParts = append(bodyParts, att)
		}
	}
	body := strings.TrimSpace(strings.Join(bodyParts, "\n"))
	if body == "" {
		return ""
	}
	if externalXML {
		return fmt.Sprintf("<quoted_message from=%q>\n%s\n</quoted_message>", who, escapeExternalEventBody(body))
	}
	quotedLines := strings.Split(body, "\n")
	for i, line := range quotedLines {
		if line == "" {
			quotedLines[i] = ">"
		} else {
			quotedLines[i] = "> " + line
		}
	}
	header := i18n.Pick(loc, fmt.Sprintf("[引用 %s 的消息]", who), fmt.Sprintf("[Quoted message from %s]", who))
	if q.Seq > 0 {
		header = i18n.Pick(loc, fmt.Sprintf("[引用 %s #%d]", who, q.Seq), fmt.Sprintf("[Quoted %s #%d]", who, q.Seq))
	}
	return header + "\n" + strings.Join(quotedLines, "\n")
}

func resolveQuotedTargetInSlice(allMessages []store.Message, q *store.MessageQuote) *store.Message {
	if q == nil {
		return nil
	}
	if id := strings.TrimSpace(q.MessageID); id != "" {
		for i := range allMessages {
			if allMessages[i].ID == id {
				return &allMessages[i]
			}
		}
	}
	gid := strings.TrimSpace(q.GroupMsgID)
	if gid != "" {
		for i := range allMessages {
			if allMessages[i].EventMeta != nil && strings.TrimSpace(allMessages[i].EventMeta.ExternalID) == gid {
				return &allMessages[i]
			}
		}
	}
	if q.Seq > 0 {
		seqKey := fmt.Sprintf("group_seq:%d", q.Seq)
		for i := range allMessages {
			if allMessages[i].EventMeta != nil && strings.TrimSpace(allMessages[i].EventMeta.TopicKey) == seqKey {
				if gid != "" {
					if existing := strings.TrimSpace(allMessages[i].EventMeta.ExternalID); existing != "" && existing != gid {
						return nil
					}
				}
				return &allMessages[i]
			}
		}
	}
	return nil
}

func writeTurnTriggerSection(b *strings.Builder, selfID string, agentNames map[string]string, allMessages []store.Message, trigger store.Message, replyChannel store.MessageChannel, loc i18n.Locale, c *turnPromptCopy, renderEvent func(store.Message, i18n.Locale) string) {
	switch trigger.SenderType {
	case store.SenderEvent:
		b.WriteString(renderEvent(trigger, loc))
	case store.SenderSchedule:
		label := c.scheduleDefaultLabel
		if trigger.ScheduleMeta != nil && strings.TrimSpace(trigger.ScheduleMeta.ScheduleName) != "" {
			label = c.scheduleNamedPrefix + strings.TrimSpace(trigger.ScheduleMeta.ScheduleName)
		}
		if strings.TrimSpace(trigger.Content) != "" {
			fmt.Fprintf(b, "[%s]\n%s", label, strings.TrimSpace(trigger.Content))
		} else {
			fmt.Fprintf(b, "[%s]", label)
		}
		if trigger.ScheduleMeta != nil && strings.TrimSpace(trigger.ScheduleMeta.CheckOutput) != "" {
			fmt.Fprintf(b, "\n\n%s\n%s", c.precheckHeading, strings.TrimSpace(trigger.ScheduleMeta.CheckOutput))
		}
	default:
		sender := resolveTriggerSender(selfID, agentNames, trigger, replyChannel, c)
		quoteBlock := ""
		if trigger.Quote != nil {
			target := resolveQuotedTargetInSlice(allMessages, trigger.Quote)
			quoteBlock = formatQuoteBlockForPrompt(trigger.Quote, target, loc, false)
		}
		switch {
		case quoteBlock != "" && strings.TrimSpace(trigger.Content) != "":
			fmt.Fprintf(b, "[%s]\n%s\n\n%s", sender, quoteBlock, trigger.Content)
		case quoteBlock != "":
			fmt.Fprintf(b, "[%s]\n%s", sender, quoteBlock)
		case strings.TrimSpace(trigger.Content) != "":
			fmt.Fprintf(b, "[%s]\n%s", sender, trigger.Content)
		default:
			fmt.Fprintf(b, "[%s]", sender)
		}
	}
	if workLines := formatWorkRefsLines(trigger.WorkRefs, c); len(workLines) > 0 {
		fmt.Fprintf(b, "\n\n%s", strings.Join(workLines, "\n"))
	}
	if attBlock := formatAttachmentBlockForLocale(trigger.Attachments, loc); attBlock != "" {
		fmt.Fprintf(b, "\n\n%s", attBlock)
	}
	if replyChannel == store.ChannelDM && trigger.Channel == store.ChannelDM {
		if trigger.PeerTopicID != "" {
			b.WriteString(c.crossDMNote)
		} else {
			b.WriteString(c.sameDMNote)
		}
	}
}

func resolveTriggerSender(selfID string, agentNames map[string]string, trigger store.Message, replyChannel store.MessageChannel, c *turnPromptCopy) string {
	if trigger.Channel == store.ChannelDM && trigger.SenderType == store.SenderAgent {
		fromName := trigger.AgentID
		if n, ok := agentNames[trigger.AgentID]; ok {
			fromName = n
		}
		if replyChannel != store.ChannelDM {
			return fromName + c.triggerSameDMHandoffSuffix
		}
		if trigger.PeerTopicID != "" {
			peerTitle := strings.TrimSpace(trigger.PeerTopicTitle)
			if peerTitle == "" {
				peerTitle = trigger.PeerTopicID
			}
			return fmt.Sprintf(c.triggerCrossDMFmt, fromName, peerTitle, trigger.PeerTopicID)
		}
		return fromName + c.triggerSameDMSuffix
	}
	if trigger.SenderName != "" && trigger.SenderType == store.SenderUser {
		return trigger.SenderName
	}
	if trigger.SenderType == store.SenderSystem {
		return c.systemLabel
	}
	if trigger.SenderType == store.SenderAgent {
		if trigger.AgentID == selfID {
			return c.selfMilestoneLabel
		}
		if n, ok := agentNames[trigger.AgentID]; ok {
			return n + c.handoffSuffix
		}
		return trigger.AgentID + c.handoffSuffix
	}
	return c.userLabel
}

func formatMessageSpeakerForLocale(m store.Message, selfID string, agentNames map[string]string, loc i18n.Locale) string {
	c := turnCopyForLocale(loc)
	if m.Channel == store.ChannelDM {
		fromName := firstNonEmpty(agentNames[m.AgentID], m.AgentID)
		if fromName == "" && m.SenderType == store.SenderSystem {
			fromName = c.systemLabel
		}
		fromName = firstNonEmpty(fromName, m.SenderName)
		toName := firstNonEmpty(agentNames[m.RecipientAgentID], m.RecipientAgentID)
		peerLabel := strings.TrimSpace(m.PeerTopicTitle)
		if peerLabel == "" {
			peerLabel = m.PeerTopicID
		}
		switch m.PeerDirection {
		case store.PeerDirOut:
			return fmt.Sprintf(c.speakerCrossDMOutFmt, fromName, peerLabel, toName)
		case store.PeerDirIn:
			return fmt.Sprintf(c.speakerCrossDMInFmt, peerLabel, fromName, toName)
		default:
			if toName == "" {
				return fmt.Sprintf(c.speakerDMOnlyFmt, fromName)
			}
			return fmt.Sprintf(c.speakerSameDMFmt, fromName, toName)
		}
	}
	if m.SenderName != "" && m.SenderType == store.SenderUser {
		return m.SenderName
	}
	if m.SenderType == store.SenderAgent {
		who := m.AgentID
		if n, ok := agentNames[m.AgentID]; ok && n != "" {
			who = n
		}
		isSelf := selfID != "" && m.AgentID == selfID
		if store.IsProactiveRoutingNote(m.RoutingNote) {
			if cue := store.ProactiveCueFromRoutingNote(m.RoutingNote); cue != "" {
				if isSelf {
					return who + fmt.Sprintf(c.speakerSelfProactiveCueFmt, cue)
				}
				return who + fmt.Sprintf(c.speakerProactiveCueFmt, cue)
			}
			if isSelf {
				return who + c.speakerSelfProactiveSuffix
			}
			return who + c.speakerProactiveSuffix
		}
		if isSelf {
			who += c.speakerSelfReplySuffix
		}
		return who
	}
	if m.SenderType == store.SenderSystem {
		return c.systemLabel
	}
	if m.SenderType == store.SenderEvent {
		return formatExternalEventLabelForLocale(m, loc)
	}
	if m.SenderType == store.SenderSchedule {
		if m.ScheduleMeta != nil && strings.TrimSpace(m.ScheduleMeta.ScheduleName) != "" {
			return c.scheduleNamedPrefix + strings.TrimSpace(m.ScheduleMeta.ScheduleName)
		}
		return c.scheduleDefaultLabel
	}
	return c.userLabel
}

func formatHistoryHeaderForLocale(
	m store.Message,
	selfID string,
	agentNames map[string]string,
	msgByID map[string]*store.Message,
	refTime time.Time,
	loc i18n.Locale,
) string {
	c := turnCopyForLocale(loc)
	parts := make([]string, 0, 5)
	if m.Seq > 0 {
		parts = append(parts, fmt.Sprintf("#%d", m.Seq))
	}
	if !m.CreatedAt.IsZero() {
		local := m.CreatedAt.Local()
		refLocal := refTime.Local()
		if local.Year() == refLocal.Year() && local.YearDay() == refLocal.YearDay() {
			parts = append(parts, local.Format("15:04"))
		} else {
			parts = append(parts, local.Format("01-02 15:04"))
		}
	}
	parts = append(parts, formatMessageSpeakerForLocale(m, selfID, agentNames, loc))
	if m.TriggerMessageID != "" {
		if ref, ok := msgByID[m.TriggerMessageID]; ok {
			refWho := formatMessageSpeakerForLocale(*ref, "", agentNames, loc)
			if ref.Seq > 0 {
				parts = append(parts, fmt.Sprintf(c.replySeqFmt, ref.Seq, refWho))
			} else {
				parts = append(parts, fmt.Sprintf(c.replyNoSeqFmt, refWho))
			}
		}
	}
	if status := formatHistoryStatusLabel(m, loc); status != "" {
		parts = append(parts, status)
	}
	if m.Status == store.StatusComplete && m.Action != nil && (m.Action.Action == "handoff" || m.Action.Action == "parallel") && len(m.Action.Targets) > 0 {
		targetNames := make([]string, 0, len(m.Action.Targets))
		for _, id := range m.Action.Targets {
			if n, ok := agentNames[id]; ok && n != "" {
				targetNames = append(targetNames, n)
			} else if id != "" {
				targetNames = append(targetNames, id)
			}
		}
		if len(targetNames) > 0 {
			verb := c.verbHandoff
			if m.Action.Action == "parallel" {
				verb = c.verbParallel
			}
			parts = append(parts, fmt.Sprintf("%s→%s", verb, strings.Join(targetNames, c.targetSep)))
		}
	}
	return "[" + strings.Join(parts, " · ") + "]"
}

func formatHistoryEntryForLocale(
	m store.Message,
	selfID string,
	agentNames map[string]string,
	msgByID map[string]*store.Message,
	refTime time.Time,
	perMsgBudgetRunes, headPct int,
	loc i18n.Locale,
) string {
	c := turnCopyForLocale(loc)
	lines := make([]string, 0, 4)
	lines = append(lines, formatHistoryHeaderForLocale(m, selfID, agentNames, msgByID, refTime, loc))
	if m.Quote != nil {
		who := formatQuoteWhoLabel(m.Quote, msgByID[strings.TrimSpace(m.Quote.MessageID)], loc)
		snip := strings.TrimSpace(m.Quote.Snippet)
		if snip == "" {
			snip = formatQuoteAttFallback(m.Quote.AttKind, loc)
		}
		if snip != "" {
			prefix := i18n.Pick(loc, fmt.Sprintf("> [引用 %s] ", who), fmt.Sprintf("> [Quoted %s] ", who))
			lines = append(lines, prefix+snip)
		}
	}
	if strings.TrimSpace(m.Content) != "" {
		body := strings.Trim(truncateHeadTailPctForLocale(m.Content, perMsgBudgetRunes, headPct, loc), "\r\n")
		if body != "" {
			if m.SenderType == store.SenderEvent {
				lines = append(lines, formatExternalEventHistoryBody(body, loc))
			} else {
				lines = append(lines, body)
			}
		}
	}
	if m.SenderType == store.SenderSchedule && m.ScheduleMeta != nil && strings.TrimSpace(m.ScheduleMeta.CheckOutput) != "" {
		outBudget := perMsgBudgetRunes / 2
		if outBudget < 400 {
			outBudget = 400
		}
		out := strings.Trim(truncateHeadTailForLocale(strings.TrimSpace(m.ScheduleMeta.CheckOutput), outBudget, loc), "\r\n")
		if out != "" {
			lines = append(lines, c.precheckHeading+"\n"+out)
		}
	}
	if brief := formatAttachmentBriefForLocale(m.Attachments, loc); brief != "" {
		lines = append(lines, brief)
	}
	lines = append(lines, formatWorkRefsLines(m.WorkRefs, c)...)
	return strings.Join(lines, "\n")
}

func buildTriggerMeta(
	topicID string,
	selfID string,
	agentNames map[string]string,
	allAgents []store.Agent,
	trigger store.Message,
	loc i18n.Locale,
) *runtime.TriggerMeta {
	if trigger.ID == "" && trigger.SenderType == "" && strings.TrimSpace(trigger.Content) == "" {
		return nil
	}
	ch := normalizeChannel(trigger.Channel)
	speakerMsg := trigger
	speakerMsg.Channel = store.ChannelPublic
	meta := &runtime.TriggerMeta{
		MessageID:  trigger.ID,
		TopicID:    trigger.TopicID,
		Channel:    string(ch),
		SenderType: string(trigger.SenderType),
		SenderName: formatMessageSpeakerForLocale(speakerMsg, "", agentNames, loc),
		Content:    trigger.Content,
	}
	if meta.TopicID == "" {
		meta.TopicID = topicID
	}
	if trigger.SenderType == store.SenderAgent {
		meta.SenderID = trigger.AgentID
	}
	if trigger.SenderType == store.SenderUser && ch == store.ChannelPublic {
		_, directIDs, hasGroup := scanUserMentions(trigger.Content, allAgents, nil, nil)
		meta.ExplicitMention = directIDs[selfID]
		meta.GroupMention = hasGroup
	}
	return meta
}

func formatWorkRefsLines(refs []store.WorkCardRef, c *turnPromptCopy) []string {
	if len(refs) == 0 {
		return nil
	}
	lines := make([]string, 0, len(refs))
	for _, wr := range refs {
		lines = append(lines, fmt.Sprintf(c.workPublishedFmt, wr.Title, wr.Slug, wr.Version))
	}
	return lines
}
