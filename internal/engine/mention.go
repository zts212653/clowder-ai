package engine

import (
	"fmt"
	"regexp"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

type RoutingMode string

const (
	ModeExecute RoutingMode = "execute" // serial
	ModeIdeate  RoutingMode = "ideate"  // parallel
)

type RoutingDecision struct {
	TargetAgentIDs      []string    `json:"targetAgentIds"`
	SteeredAgentIDs     []string    `json:"steeredAgentIds,omitempty"`
	InterruptedAgentIDs []string    `json:"interruptedAgentIds,omitempty"`
	Mode                RoutingMode `json:"mode"`
	Critique            bool        `json:"critique"`
	Explicit            bool        `json:"explicit"`
	Layer               string      `json:"layer"` // layer1_explicit | layer1_steer | fallback
	Reason              string      `json:"reason,omitempty"`
}

var (
	reFencedCode = regexp.MustCompile("(?s)```.*?```")
	reInlineCode = regexp.MustCompile("`[^`]+`")
	reURL        = regexp.MustCompile(`(?i)https?://\S+`)
	reEmail      = regexp.MustCompile(`[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}`)
)

type aliasEntry struct {
	aliasLower string
	runeLen    int
	agentID    string
	priority   int // 3 = explicit custom/alias, 2 = active default name, 1 = cross-style/locale implicit fallback
	callable   bool
}

func buildAliasTable(agents []store.Agent) []aliasEntry {
	var list []aliasEntry
	seen := map[string]bool{}
	tier3Claimed := map[string]bool{}
	tier2Claimed := map[string]bool{}
	addEntry := func(raw, agentID string, priority int, callable bool) {
		c := strings.TrimSpace(strings.TrimPrefix(raw, "@"))
		if c == "" {
			return
		}
		low := strings.ToLower(c)
		key := low + "\x00" + agentID
		if seen[key] {
			return
		}
		seen[key] = true
		list = append(list, aliasEntry{
			aliasLower: low,
			runeLen:    utf8.RuneCountInString(low),
			agentID:    agentID,
			priority:   priority,
			callable:   callable,
		})
	}
	// Tier 3 (highest): user-customized Name/DisplayName, explicit Aliases, and non-callable exact IDs.
	for _, a := range agents {
		var explicitCandidates []string
		if a.CustomName {
			explicitCandidates = append(explicitCandidates, a.Name, a.DisplayName)
		}
		explicitCandidates = append(explicitCandidates, a.Aliases...)
		if !a.IsCallable() {
			explicitCandidates = append([]string{a.ID}, explicitCandidates...)
		}
		for _, c := range explicitCandidates {
			trimmed := strings.TrimSpace(strings.TrimPrefix(c, "@"))
			if trimmed == "" {
				continue
			}
			tier3Claimed[strings.ToLower(trimmed)] = true
			addEntry(trimmed, a.ID, 3, a.IsCallable())
		}
	}
	// Tier 2: active default Name/DisplayName for non-customized agents (yields to Tier 3 custom names).
	for _, a := range agents {
		if a.CustomName {
			continue
		}
		for _, c := range []string{a.Name, a.DisplayName} {
			trimmed := strings.TrimSpace(strings.TrimPrefix(c, "@"))
			if trimmed == "" {
				continue
			}
			low := strings.ToLower(trimmed)
			if tier3Claimed[low] {
				continue
			}
			tier2Claimed[low] = true
			addEntry(trimmed, a.ID, 2, a.IsCallable())
		}
	}
	// Tier 1: cross-style / cross-locale implicit preset aliases (yields to Tier 3 and Tier 2).
	for _, a := range agents {
		if a.CustomName {
			continue
		}
		for _, implicit := range store.ImplicitMentionAliases(a) {
			low := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(implicit, "@")))
			if low == "" || tier3Claimed[low] || tier2Claimed[low] {
				continue
			}
			addEntry(implicit, a.ID, 1, a.IsCallable())
		}
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].runeLen != list[j].runeLen {
			return list[i].runeLen > list[j].runeLen
		}
		if list[i].priority != list[j].priority {
			return list[i].priority > list[j].priority
		}
		if list[i].callable != list[j].callable {
			return list[i].callable
		}
		return list[i].aliasLower < list[j].aliasLower
	})
	return list
}

func isTokenBoundary(s string, idx int) bool {
	if idx >= len(s) {
		return true
	}
	r, _ := utf8.DecodeRuneInString(s[idx:])
	return !unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '_' && r != '-'
}

func isValidMentionStart(s string, atIdx int) bool {
	if atIdx == 0 {
		return true
	}
	r, _ := utf8.DecodeLastRuneInString(s[:atIdx])
	return !unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '_' && r != '.'
}

func stripNonMentionText(s string) string {
	s = reFencedCode.ReplaceAllString(s, " ")
	s = reInlineCode.ReplaceAllString(s, " ")
	s = reURL.ReplaceAllString(s, " ")
	s = reEmail.ReplaceAllString(s, " ")
	return s
}

func findUnavailableMentions(text string, agents []store.Agent) []store.Agent {
	var out []store.Agent
	seen := map[string]bool{}
	parseUserMentions(text, agents, nil, func(a store.Agent) {
		if !seen[a.ID] {
			seen[a.ID] = true
			out = append(out, a)
		}
	})
	return out
}

func unavailableMentionError(blocked []store.Agent) error {
	labels := make([]string, 0, len(blocked))
	for _, a := range blocked {
		name := strings.TrimSpace(a.DisplayName)
		if name == "" {
			name = strings.TrimSpace(a.Name)
		}
		if name == "" {
			name = a.ID
		}
		label := fmt.Sprintf("%s（@%s）", name, a.ID)
		if a.RuntimeUnavailable && strings.TrimSpace(a.RuntimeUnavailableReason) != "" {
			label += "：" + strings.TrimSpace(a.RuntimeUnavailableReason)
		}
		labels = append(labels, label)
	}
	return fmt.Errorf("成员 %s 当前离线或已禁用，无法 @ 提及", strings.Join(labels, "、"))
}

func hasTag(text, tag string) bool {
	low := strings.ToLower(stripNonMentionText(text))
	target := "#" + strings.ToLower(tag)
	pos := 0
	for {
		i := strings.Index(low[pos:], target)
		if i < 0 {
			return false
		}
		abs := pos + i
		after := abs + len(target)
		if isValidMentionStart(low, abs) && isTokenBoundary(low, after) {
			return true
		}
		pos = abs + 1
	}
}

// ParseUserMentions extracts ordered, deduplicated available agent IDs from user text.
func ParseUserMentions(text string, agents []store.Agent, topicParticipants []string) []string {
	return parseUserMentions(text, agents, topicParticipants, nil)
}

func parseUserMentions(text string, agents []store.Agent, topicParticipants []string, onUnavailable func(store.Agent)) []string {
	clean := stripNonMentionText(text)
	low := strings.ToLower(clean)
	table := buildAliasTable(agents)

	availSet := map[string]bool{}
	byID := map[string]store.Agent{}
	availOrder := make([]string, 0, len(agents))
	for _, a := range agents {
		byID[a.ID] = a
		if a.IsCallable() {
			availSet[a.ID] = true
			availOrder = append(availOrder, a.ID)
		}
	}

	var matched []string
	added := map[string]bool{}
	add := func(id string) {
		if availSet[id] && !added[id] {
			added[id] = true
			matched = append(matched, id)
		}
	}

	for i := 0; i < len(low); i++ {
		if low[i] != '@' || !isValidMentionStart(low, i) {
			continue
		}
		rest := low[i+1:]

		for _, grp := range []string{"all", "全体"} {
			if strings.HasPrefix(rest, grp) && isTokenBoundary(rest, len(grp)) {
				for _, id := range availOrder {
					add(id)
				}
				i += len(grp)
				goto nextChar
			}
		}
		for _, grp := range []string{"topic", "thread", "本帖", "本话题"} {
			if strings.HasPrefix(rest, grp) && isTokenBoundary(rest, len(grp)) {
				if len(topicParticipants) > 0 {
					for _, id := range topicParticipants {
						add(id)
					}
				} else {
					for _, id := range availOrder {
						add(id)
					}
				}
				i += len(grp)
				goto nextChar
			}
		}

		for _, entry := range table {
			if strings.HasPrefix(rest, entry.aliasLower) && isTokenBoundary(rest, len(entry.aliasLower)) {
				if availSet[entry.agentID] {
					add(entry.agentID)
				} else if onUnavailable != nil {
					if a, ok := byID[entry.agentID]; ok {
						onUnavailable(a)
					}
				}
				i += len(entry.aliasLower)
				break
			}
		}
	nextChar:
	}

	return matched
}

// ResolveExplicitOrFallback resolves Layer 1 explicit @mentions, or deterministic local fallback
// when allowFallback is true.
func ResolveExplicitOrFallback(
	content string,
	topic store.Topic,
	agents []store.Agent,
	history []store.Message,
	allowFallback bool,
) RoutingDecision {
	rows := make([]store.RoutingHistoryMessage, len(history))
	for i, m := range history {
		rows[i] = store.RoutingHistoryMessage{
			ID: m.ID, TopicID: m.TopicID, Seq: m.Seq, Channel: m.Channel,
			SenderType: m.SenderType, AgentID: m.AgentID, Content: m.Content, Status: m.Status,
		}
	}
	return ResolveExplicitOrFallbackRouting(content, topic, agents, rows, allowFallback)
}

// ResolveExplicitOrFallbackRouting is ResolveExplicitOrFallback over the slim routing
// projection (channel / sender / agent / status / user content) without decoding
// thinking, tool events, attachments or other JSON columns.
func ResolveExplicitOrFallbackRouting(
	content string,
	topic store.Topic,
	agents []store.Agent,
	history []store.RoutingHistoryMessage,
	allowFallback bool,
) RoutingDecision {
	ideateTag := hasTag(content, "ideate")
	executeTag := hasTag(content, "execute")
	critiqueTag := hasTag(content, "critique")

	availSet := map[string]bool{}
	healthyAvailSet := map[string]bool{}
	var firstAvail string
	var firstHealthyAvail string
	for _, a := range agents {
		if a.IsCallable() {
			availSet[a.ID] = true
			if firstAvail == "" {
				firstAvail = a.ID
			}
			if !a.QuotaExhausted {
				healthyAvailSet[a.ID] = true
				if firstHealthyAvail == "" {
					firstHealthyAvail = a.ID
				}
			}
		}
	}

	partSet := map[string]bool{}
	var participants []string
	addPart := func(id string) {
		if availSet[id] && !partSet[id] {
			partSet[id] = true
			participants = append(participants, id)
		}
	}
	for _, id := range topic.PreferredAgentIDs {
		addPart(id)
	}
	for _, m := range history {
		if m.Channel != store.ChannelDM && m.SenderType == store.SenderAgent && m.AgentID != "" {
			addPart(m.AgentID)
		}
	}

	targets := ParseUserMentions(content, agents, participants)
	explicit := len(targets) > 0
	layer := "layer1_explicit"
	reason := ""

	if !explicit && allowFallback {
		layer = "fallback"
		if len(healthyAvailSet) > 0 {
			targets, reason = resolveFallbackTargets(topic, agents, history, participants, healthyAvailSet, firstHealthyAvail, ideateTag)
		} else {
			targets, reason = resolveFallbackTargets(topic, agents, history, participants, availSet, firstAvail, ideateTag)
		}
	}

	mode := ModeExecute
	switch {
	case ideateTag:
		mode = ModeIdeate
	case executeTag:
		mode = ModeExecute
	case len(targets) >= 2:
		mode = ModeIdeate
	default:
		mode = ModeExecute
	}

	if targets == nil {
		targets = []string{}
	}
	return RoutingDecision{
		TargetAgentIDs: targets,
		Mode:           mode,
		Critique:       critiqueTag,
		Explicit:       explicit,
		Layer:          layer,
		Reason:         reason,
	}
}

func resolveFallbackTargets(
	topic store.Topic,
	agents []store.Agent,
	history []store.RoutingHistoryMessage,
	participants []string,
	availSet map[string]bool,
	firstAvail string,
	ideateTag bool,
) ([]string, string) {
	var validPreferred []string
	for _, id := range topic.PreferredAgentIDs {
		if availSet[id] {
			validPreferred = append(validPreferred, id)
		}
	}
	if ideateTag && len(validPreferred) > 1 {
		return validPreferred, "按 #ideate 并行交给偏好成员"
	}
	if leadID := strings.TrimSpace(topic.LeadAgentID); leadID != "" && availSet[leadID] {
		return []string{leadID}, "默认交给话题统筹"
	}
	for i := len(history) - 1; i >= 0; i-- {
		if history[i].Channel == store.ChannelDM {
			continue
		}
		if history[i].SenderType == store.SenderUser {
			prev := ParseUserMentions(history[i].Content, agents, participants)
			for _, id := range prev {
				if availSet[id] {
					return []string{id}, "沿用上次 @ 的首位成员"
				}
			}
		}
	}
	for i := len(history) - 1; i >= 0; i-- {
		m := history[i]
		if m.Channel == store.ChannelDM {
			continue
		}
		if m.SenderType == store.SenderAgent && m.Status == store.StatusComplete && availSet[m.AgentID] {
			return []string{m.AgentID}, "沿用最近回复的成员"
		}
	}
	if len(validPreferred) > 0 {
		return []string{validPreferred[0]}, "默认交给话题偏好成员"
	}
	if firstAvail != "" {
		return []string{firstAvail}, "默认交给可用成员"
	}
	return nil, ""
}
