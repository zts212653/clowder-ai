package engine

import (
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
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

// BuildTurnPrompt formats optional same-project concurrent peer hints, incremental cross-agent
// history, optional critique tag, explicit handoff goal, and trigger content.
func BuildTurnPrompt(
	self store.Agent,
	agentNames map[string]string,
	unseenHistory []store.Message,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	concurrentPeers ...ConcurrentPeerHint,
) string {
	return BuildTurnPromptDetailed(
		self,
		agentNames,
		unseenHistory,
		nil,
		true,
		trigger,
		critique,
		handoffGoal,
		concurrentPeers...,
	).Prompt
}

// BuildTurnPromptDetailedForLocale renders the turn prompt in the specified locale.
func BuildTurnPromptDetailedForLocale(
	self store.Agent,
	agentNames map[string]string,
	allMessages []store.Message,
	seenIDs map[string]bool,
	hasSession bool,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	loc i18n.Locale,
	concurrentPeers ...ConcurrentPeerHint,
) TurnPromptResult {
	return buildTurnPromptWithLimitAndLocale(
		self,
		agentNames,
		allMessages,
		seenIDs,
		hasSession,
		trigger,
		critique,
		handoffGoal,
		maxHistoryRunes,
		maxPerMsgRunes,
		loc,
		concurrentPeers...,
	)
}

// BuildTurnPromptDetailed formats a turn prompt using exact per-message seen IDs instead of a
// single monotonic watermark, adds explicit truncation notices (counted in runes, not bytes),
// preserves the agent's own earlier replies during cold/rebuilt sessions, and surfaces
// currently-streaming sibling agents in the same topic.
func BuildTurnPromptDetailed(
	self store.Agent,
	agentNames map[string]string,
	allMessages []store.Message,
	seenIDs map[string]bool,
	hasSession bool,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	concurrentPeers ...ConcurrentPeerHint,
) TurnPromptResult {
	return buildTurnPromptWithLimit(
		self,
		agentNames,
		allMessages,
		seenIDs,
		hasSession,
		trigger,
		critique,
		handoffGoal,
		maxHistoryRunes,
		maxPerMsgRunes,
		concurrentPeers...,
	)
}

func buildTurnPromptWithLimit(
	self store.Agent,
	agentNames map[string]string,
	allMessages []store.Message,
	seenIDs map[string]bool,
	hasSession bool,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	historyBudgetRunes int,
	perMsgBudgetRunes int,
	concurrentPeers ...ConcurrentPeerHint,
) TurnPromptResult {
	return buildTurnPromptWithLimitAndLocale(
		self,
		agentNames,
		allMessages,
		seenIDs,
		hasSession,
		trigger,
		critique,
		handoffGoal,
		historyBudgetRunes,
		perMsgBudgetRunes,
		i18n.LocaleZhCN,
		concurrentPeers...,
	)
}

func buildTurnPromptWithLimitAndLocale(
	self store.Agent,
	agentNames map[string]string,
	allMessages []store.Message,
	seenIDs map[string]bool,
	hasSession bool,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	historyBudgetRunes int,
	perMsgBudgetRunes int,
	loc i18n.Locale,
	concurrentPeers ...ConcurrentPeerHint,
) TurnPromptResult {
	return buildTurnPromptWithLimitAndLocaleOpts(self, agentNames, allMessages, seenIDs, hasSession, trigger, critique, handoffGoal, historyBudgetRunes, perMsgBudgetRunes, loc, formatExternalEventPromptForLocale, concurrentPeers...)
}

func inferReplyChannelForTrigger(trigger store.Message) store.MessageChannel {
	replyCh := normalizeChannel(trigger.Channel)
	if replyCh == store.ChannelDM && trigger.Action != nil && (trigger.Action.Action == "handoff" || trigger.Action.Action == "parallel") {
		return store.ChannelPublic
	}
	return replyCh
}

func buildTurnPromptWithLimitAndLocaleOpts(
	self store.Agent,
	agentNames map[string]string,
	allMessages []store.Message,
	seenIDs map[string]bool,
	hasSession bool,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	historyBudgetRunes int,
	perMsgBudgetRunes int,
	loc i18n.Locale,
	renderEvent func(store.Message, i18n.Locale) string,
	concurrentPeers ...ConcurrentPeerHint,
) TurnPromptResult {
	return buildTurnPromptForChannel(
		self, agentNames, allMessages, seenIDs, hasSession, trigger,
		inferReplyChannelForTrigger(trigger),
		critique, handoffGoal, historyBudgetRunes, perMsgBudgetRunes, loc, renderEvent, concurrentPeers...,
	)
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

	filtered, activePeers := filterTurnHistoryMessages(self.ID, agentNames, allMessages, seenIDs, hasSession, trigger.ID)
	result.ActivePeers = activePeers
	result.DeliveredMessageIDs = collectDeliveredMessageIDs(filtered, trigger.ID)

	if len(filtered) > 0 {
		result.OmittedHistoryCount = writeTurnHistorySection(&b, self.ID, agentNames, allMessages, filtered, hasSession, trigger, historyBudgetRunes, perMsgBudgetRunes, loc, c)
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

	writeTurnTriggerSection(&b, self.ID, agentNames, trigger, replyChannel, loc, c, renderEvent)
	result.Prompt = b.String()
	return result
}

func writeConcurrentPeers(b *strings.Builder, concurrentPeers []ConcurrentPeerHint, c *turnPromptCopy) {
	if len(concurrentPeers) == 0 {
		return
	}
	b.WriteString(c.concurrentPeersHead)
	for _, peer := range concurrentPeers {
		title := strings.TrimSpace(peer.Title)
		if title == "" {
			title = c.untitledTopic
		}
		var parts []string
		for _, a := range peer.ActiveAgents {
			label := a.DisplayName
			if label == "" {
				label = a.AgentID
			}
			if a.Activity != "" {
				parts = append(parts, fmt.Sprintf(c.peerAgentActFmt, label, a.AgentID, a.Activity))
			} else {
				parts = append(parts, fmt.Sprintf(c.peerAgentFmt, label, a.AgentID))
			}
		}
		fmt.Fprintf(b, c.peerTopicLineFmt, title, peer.TopicID, strings.Join(parts, c.peerAgentSep))
	}
	b.WriteString(c.concurrentPeersFoot)
}

func filterTurnHistoryMessages(
	selfID string,
	agentNames map[string]string,
	allMessages []store.Message,
	seenIDs map[string]bool,
	hasSession bool,
	triggerID string,
) (filtered []store.Message, activePeers []string) {
	activePeerSeen := map[string]bool{}
	for _, m := range allMessages {
		if m.ID == triggerID {
			continue
		}
		if m.Status == store.StatusStreaming {
			if m.Channel != store.ChannelDM && m.SenderType == store.SenderAgent && m.AgentID != "" && m.AgentID != selfID {
				label := m.AgentID
				if n, ok := agentNames[m.AgentID]; ok && n != "" {
					label = n
				}
				if !activePeerSeen[label] {
					activePeerSeen[label] = true
					activePeers = append(activePeers, label)
				}
			}
			continue
		}
		if m.Channel == store.ChannelDM && !dmVisibleToAgent(m, selfID) {
			continue
		}
		if hasSession && m.Channel != store.ChannelDM && m.SenderType == store.SenderAgent && m.AgentID == selfID {
			continue
		}
		if seenIDs != nil && seenIDs[m.ID] {
			continue
		}
		if strings.TrimSpace(m.Content) == "" && len(m.Attachments) == 0 && len(m.WorkRefs) == 0 && !isTerminalAgentMessage(m) {
			continue
		}
		filtered = append(filtered, m)
	}
	return filtered, activePeers
}

func collectDeliveredMessageIDs(filtered []store.Message, triggerID string) []string {
	delivered := make([]string, 0, len(filtered)+1)
	for _, m := range filtered {
		if m.ID != "" {
			delivered = append(delivered, m.ID)
		}
	}
	if triggerID != "" {
		delivered = append(delivered, triggerID)
	}
	return delivered
}

func writeTurnHistorySection(
	b *strings.Builder,
	selfID string,
	agentNames map[string]string,
	allMessages []store.Message,
	filtered []store.Message,
	hasSession bool,
	trigger store.Message,
	historyBudgetRunes int,
	perMsgBudgetRunes int,
	loc i18n.Locale,
	c *turnPromptCopy,
) int {
	msgByID := make(map[string]store.Message, len(allMessages))
	for _, m := range allMessages {
		if m.ID != "" {
			msgByID[m.ID] = m
		}
	}
	refTime := trigger.CreatedAt
	if refTime.IsZero() {
		refTime = time.Now()
	}

	var entries []string
	totalRunes := 0
	for i := len(filtered) - 1; i >= 0; i-- {
		entry := formatHistoryEntryForLocale(filtered[i], selfID, agentNames, msgByID, refTime, perMsgBudgetRunes, loc)
		entryRunes := utf8.RuneCountInString(entry)
		sepRunes := 0
		if len(entries) > 0 {
			sepRunes = 2
		}
		if historyBudgetRunes > 0 && totalRunes+sepRunes+entryRunes > historyBudgetRunes && len(entries) > 0 {
			break
		}
		entries = append(entries, entry)
		totalRunes += sepRunes + entryRunes
	}
	for l, r := 0, len(entries)-1; l < r; l, r = l+1, r-1 {
		entries[l], entries[r] = entries[r], entries[l]
	}
	omitted := len(filtered) - len(entries)
	joined := strings.Join(entries, "\n\n")
	switch {
	case omitted > 0:
		fmt.Fprintf(b, c.historyOmittedFmt, len(entries), omitted, joined)
	case !hasSession:
		fmt.Fprintf(b, c.historyNoSessionFmt, len(entries), joined)
	default:
		fmt.Fprintf(b, c.historyIncrementalFmt, len(entries), joined)
	}
	return omitted
}

func writeTurnTriggerSection(b *strings.Builder, selfID string, agentNames map[string]string, trigger store.Message, replyChannel store.MessageChannel, loc i18n.Locale, c *turnPromptCopy, renderEvent func(store.Message, i18n.Locale) string) {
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
		if strings.TrimSpace(trigger.Content) != "" {
			fmt.Fprintf(b, "[%s]\n%s", sender, trigger.Content)
		} else {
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

func formatMessageSpeaker(m store.Message, selfID string, agentNames map[string]string) string {
	return formatMessageSpeakerForLocale(m, selfID, agentNames, i18n.LocaleZhCN)
}

func formatMessageSpeakerForLocale(m store.Message, selfID string, agentNames map[string]string, loc i18n.Locale) string {
	c := turnCopyForLocale(loc)
	if m.Channel == store.ChannelDM {
		fromName := m.AgentID
		if n, ok := agentNames[m.AgentID]; ok && n != "" {
			fromName = n
		}
		toName := m.RecipientAgentID
		if n, ok := agentNames[m.RecipientAgentID]; ok && n != "" {
			toName = n
		}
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
		if selfID != "" && m.AgentID == selfID {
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
	msgByID map[string]store.Message,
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
			refWho := formatMessageSpeakerForLocale(ref, "", agentNames, loc)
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
	msgByID map[string]store.Message,
	refTime time.Time,
	perMsgBudgetRunes int,
	loc i18n.Locale,
) string {
	c := turnCopyForLocale(loc)
	lines := make([]string, 0, 4)
	lines = append(lines, formatHistoryHeaderForLocale(m, selfID, agentNames, msgByID, refTime, loc))
	if strings.TrimSpace(m.Content) != "" {
		body := strings.Trim(truncateHeadTailForLocale(m.Content, perMsgBudgetRunes, loc), "\r\n")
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
