package engine

import (
	"crypto/sha256"
	"fmt"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const environmentSnapshotVersionPrefix = "v3:"

type environmentInput struct {
	self                 store.Agent
	topic                store.Topic
	allAgents            []store.Agent
	lineage              TopicLineageContext
	commonsSchema        []string
	companionMemory      string
	fallbackInstructions string
	exhaustedPeers       []ExhaustedPeerHint
	concurrentPeers      []ConcurrentPeerHint
	loc                  i18n.Locale
}

type environmentSnapshot struct {
	hash  string
	parts []envPart
}

type envPart struct {
	key, group, zh, en, body string
	inSystem                 bool // lives in SystemPrompt (skipped on initial <environment> and on NativeMutable resume)
	liveRealtime             bool // surfaced on legacy v1/v2 -> v3 migration turn when non-empty
}

// BuildEnvironmentSnapshot captures all dynamic runtime environment state outside the
// static L0 SystemPrompt so every CLI (including Codex / Pi) preserves its prompt-cache
// prefix while receiving full <environment> on turn 1 and item-level <environment_update>
// only when something actually changes.
func BuildEnvironmentSnapshot(in environmentInput) environmentSnapshot {
	c := systemCopyForLocale(in.loc)
	leadAgent, teammates := resolveLeadAndTeammates(in.self, in.topic, in.allAgents)
	showDetails := shouldShowTeammateDetails(in.self, in.topic, leadAgent)
	isExternalPeer := store.IsExternalPeerTopicKey(in.topic.ExternalKey)
	sort.Slice(teammates, func(i, j int) bool { return teammates[i].ID < teammates[j].ID })

	p := in.self.Profile
	selfSpec := formatAgentRuntimeSpec(in.self, in.topic.AgentEfforts)
	parts := []envPart{
		{key: "self", group: "self", zh: "我的画像", en: "My profile", inSystem: true, body: strings.Join([]string{in.self.DisplayName, in.self.Name, selfSpec, p.Personality, p.Moments, p.Summary, p.Strengths, p.Cautions}, "\n")},
		{key: "lead", group: "lead", zh: "话题统筹 ID", en: "Topic lead ID", inSystem: true, body: in.topic.LeadAgentID},
		{key: "title", group: "title", zh: "当前话题", en: "Current Topic", body: formatEnvTopicTitle(in.topic.Title, in.loc)},
		{key: "rel", group: "rel", zh: "同族活跃话题", en: "Related Active Topics", body: formatEnvRelationsTable(in.lineage.Relations, in.loc)},
	}
	for _, a := range teammates {
		parts = append(parts, envPart{
			key: "team:" + a.ID, group: "team", zh: "同伴成员", en: "Teammates",
			body: formatEnvTeammateEntry(a, in.topic.AgentEfforts, leadAgent, showDetails, c),
		})
	}
	if !isExternalPeer {
		parts = appendSchemaSnapshotParts(parts, in.commonsSchema, in.loc)
		parts = appendMemorySnapshotParts(parts, in.companionMemory)
	}
	parts = append(parts,
		envPart{key: "lib", group: "lib", zh: "资源库共享指令", en: "Shared Library Instructions", body: formatEnvFallbackInstructions(in.fallbackInstructions, c)},
		envPart{key: "quota", group: "quota", zh: "同伴额度状态", en: "Teammate Quota", liveRealtime: true, body: FormatExhaustedPeersNotice(in.exhaustedPeers, in.loc)},
		envPart{key: "concurrent", group: "concurrent", zh: "同项目并发状态", en: "Same-Project Concurrent Activity", liveRealtime: true, body: formatConcurrentPeersNotice(in.concurrentPeers, in.loc)},
	)

	sections := make([]string, len(parts))
	for i, part := range parts {
		sections[i] = part.key + "=" + snapshotHashHex(part.body)
	}
	return environmentSnapshot{hash: environmentSnapshotVersionPrefix + strings.Join(sections, ";"), parts: parts}
}

func formatEnvTopicTitle(rawTitle string, loc i18n.Locale) string {
	t := strings.TrimSpace(rawTitle)
	if t == "" {
		return ""
	}
	if i18n.IsEnglish(loc) {
		return fmt.Sprintf("%q", t)
	}
	return fmt.Sprintf("「%s」", t)
}

func formatEnvRelationsTable(relations []store.TopicRelation, loc i18n.Locale) string {
	if len(relations) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString(i18n.Pick(loc, "| 关系 | 话题标题 | ID | 状态 |\n|---|---|---|---|\n", "| Relation | Title | ID | Status |\n|---|---|---|---|\n"))
	for _, rel := range relations {
		roleLabel := i18n.Pick(loc, "同级", "Sibling")
		switch rel.Role {
		case store.TopicRelParent:
			roleLabel = i18n.Pick(loc, "上级", "Parent")
		case store.TopicRelChild:
			roleLabel = i18n.Pick(loc, "下级", "Child")
		}
		fmt.Fprintf(&b, "| %s | %s | `%s` | `%s` |\n", roleLabel, strings.ReplaceAll(rel.Topic.Title, "|", "\\|"), rel.Topic.ID, rel.Topic.Status)
	}
	return strings.TrimRight(b.String(), "\n")
}

func formatEnvTeammateEntry(a store.Agent, topicEfforts map[string]string, leadAgent *store.Agent, showDetails bool, c *systemPromptCopy) string {
	label := a.DisplayName
	if leadAgent != nil && a.ID == leadAgent.ID {
		label += c.leadSuffix
	}
	var b strings.Builder
	fmt.Fprintf(&b, "- `%s` **%s**", a.ID, label)
	if spec := formatAgentRuntimeSpec(a, topicEfforts); spec != "" {
		fmt.Fprintf(&b, " · `%s`", spec)
	}
	if sum := strings.TrimSpace(a.Profile.Summary); sum != "" {
		fmt.Fprintf(&b, "｜%s", collapseWhitespace(sum))
	}
	if showDetails {
		if st := strings.TrimSpace(a.Profile.Strengths); st != "" {
			fmt.Fprintf(&b, "\n%s", strings.TrimRight(fmt.Sprintf(c.strengthsFmt, collapseWhitespace(st)), "\n"))
		}
		if ca := strings.TrimSpace(a.Profile.Cautions); ca != "" {
			fmt.Fprintf(&b, "\n%s", strings.TrimRight(fmt.Sprintf(c.cautionsFmt, collapseWhitespace(ca)), "\n"))
		}
	}
	return b.String()
}

func formatEnvFallbackInstructions(raw string, c *systemPromptCopy) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if utf8.RuneCountInString(trimmed) > maxFallbackInstructionsRunes {
		trimmed = truncateRunes(trimmed, maxFallbackInstructionsRunes) + c.fallbackTruncSuffix
	}
	return c.fallbackIntro + trimmed
}

func appendSchemaSnapshotParts(parts []envPart, ddls []string, loc i18n.Locale) []envPart {
	rendered := strings.TrimSpace(formatCommonsSchemaForLocale(ddls, maxCommonsSchemaChars, loc))
	if rendered == "" {
		return parts
	}
	used := map[string]int{}
	for _, line := range strings.Split(rendered, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		k := schemaLineKey(line)
		used[k]++
		if used[k] > 1 {
			k = fmt.Sprintf("%s_%d", k, used[k])
		}
		parts = append(parts, envPart{key: "schema:" + k, group: "schema", zh: "共享库已有表", en: "Shared SQLite Tables", body: line})
	}
	return parts
}

func schemaLineKey(line string) string {
	if _, after, ok := strings.Cut(line, "`"); ok {
		if name, _, found := strings.Cut(after, "`"); found && strings.TrimSpace(name) != "" {
			return snapshotHashHex("tbl:" + name)[:10]
		}
	}
	return snapshotHashHex("raw:" + line)[:10]
}

func snapshotHashHex(s string) string {
	digest := sha256.Sum256([]byte(collapseWhitespace(s)))
	return fmt.Sprintf("%x", digest[:8])
}

// appendMemorySnapshotParts splits rendered living-memory / companion markdown into
// item-level blocks so updating a single memory or follow-up only re-injects that item.
func appendMemorySnapshotParts(parts []envPart, memory string) []envPart {
	trimmed := strings.TrimSpace(memory)
	if trimmed == "" {
		return parts
	}
	var rawBlocks, cur []string
	flush := func() {
		if text := strings.TrimSpace(strings.Join(cur, "\n")); text != "" {
			rawBlocks = append(rawBlocks, text)
		}
		cur = nil
	}
	for _, line := range strings.Split(strings.ReplaceAll(trimmed, "\r\n", "\n"), "\n") {
		trimLine := strings.TrimSpace(line)
		if trimLine == "" {
			flush()
			continue
		}
		// Skip redundant top-level living memory heading since the environment group already provides it.
		if trimLine == "# 关于用户（活记忆）" || trimLine == "# About the User (Living Memory)" {
			flush()
			continue
		}
		if strings.HasPrefix(line, "# ") || strings.HasPrefix(line, "## ") || strings.HasPrefix(line, "- ") {
			flush()
		}
		cur = append(cur, line)
	}
	flush()

	used := map[string]int{}
	for _, blk := range rawBlocks {
		k := memoryBlockKey(blk)
		used[k]++
		if used[k] > 1 {
			k = fmt.Sprintf("%s_%d", k, used[k])
		}
		parts = append(parts, envPart{key: "mem:" + k, group: "mem", zh: "关于用户（活记忆）", en: "About the User (Living Memory)", body: blk})
	}
	return parts
}

func memoryBlockKey(blk string) string {
	first, _, _ := strings.Cut(blk, "\n")
	first = strings.TrimSpace(first)
	if after, ok := strings.CutPrefix(first, "- **"); ok {
		if title, _, found := strings.Cut(after, "**"); found && strings.TrimSpace(title) != "" {
			return snapshotHashHex("item:" + title)[:10]
		}
	}
	if after, ok := strings.CutPrefix(first, "- "); ok {
		for _, sep := range []string{"：", ":"} {
			if label, _, found := strings.Cut(after, sep); found && strings.TrimSpace(label) != "" {
				return snapshotHashHex("bullet:" + label)[:10]
			}
		}
	}
	return snapshotHashHex("blk:" + first)[:10]
}

type envGroupCollector struct {
	loc    i18n.Locale
	groups map[string]*envGroupBuf
	order  []string
}

type envGroupBuf struct {
	label string
	lines []string
}

func newEnvGroupCollector(loc i18n.Locale) *envGroupCollector {
	return &envGroupCollector{loc: loc, groups: map[string]*envGroupBuf{}}
}

func (c *envGroupCollector) add(group, zh, en, line string) {
	if strings.TrimSpace(line) == "" {
		return
	}
	g := c.groups[group]
	if g == nil {
		g = &envGroupBuf{label: i18n.Pick(c.loc, zh, en)}
		c.groups[group] = g
		c.order = append(c.order, group)
	}
	g.lines = append(g.lines, line)
}

func (c *envGroupCollector) render(tag string) string {
	if len(c.order) == 0 {
		return ""
	}
	var out strings.Builder
	fmt.Fprintf(&out, "<%s>\n", tag)
	for _, gk := range c.order {
		fmt.Fprintf(&out, "## %s\n%s\n", c.groups[gk].label, strings.Join(c.groups[gk].lines, "\n"))
	}
	fmt.Fprintf(&out, "</%s>\n\n", tag)
	return out.String()
}

// forInitialTurn renders the full initial <environment> block prepended on fresh sessions.
func (s environmentSnapshot) forInitialTurn(loc i18n.Locale) string {
	col := newEnvGroupCollector(loc)
	for _, part := range s.parts {
		if part.inSystem || strings.TrimSpace(part.body) == "" {
			continue
		}
		col.add(part.group, part.zh, part.en, part.body)
	}
	return col.render("environment")
}

// forResumeTurn renders only the changed items as <environment_update> on resumed sessions.
// Unlike legacy context_update, volatile environment items (inSystem=false) are diffed for
// EVERY CLI—including Codex and Pi—so SystemPrompt stays byte-identical and cache-friendly.
func (s environmentSnapshot) forResumeTurn(previous string, loc i18n.Locale, mode runtime.SystemPromptMode) string {
	if previous == s.hash {
		return ""
	}
	col := newEnvGroupCollector(loc)
	// Legacy or unhashed sessions already received static/quasi-static sections in their initial L0;
	// migrate baseline silently while still surfacing live realtime alerts (quota / concurrent).
	if !strings.HasPrefix(previous, environmentSnapshotVersionPrefix) {
		for _, part := range s.parts {
			if part.liveRealtime && strings.TrimSpace(part.body) != "" {
				col.add(part.group, part.zh, part.en, part.body)
			}
		}
		return col.render("environment_update")
	}
	old := map[string]string{}
	var oldOrder []string
	for _, entry := range strings.Split(strings.TrimPrefix(previous, environmentSnapshotVersionPrefix), ";") {
		if key, value, ok := strings.Cut(entry, "="); ok {
			old[key] = value
			oldOrder = append(oldOrder, key)
		}
	}
	curKeys := make(map[string]bool, len(s.parts))
	for idx, entry := range strings.Split(strings.TrimPrefix(s.hash, environmentSnapshotVersionPrefix), ";") {
		key, value, _ := strings.Cut(entry, "=")
		curKeys[key] = true
		if old[key] == value {
			continue
		}
		part := s.parts[idx]
		if part.inSystem && mode == runtime.SystemPromptNativeMutable {
			continue
		}
		body := part.body
		if strings.TrimSpace(body) == "" {
			body = clearedEnvNotice(part.key, loc)
		}
		col.add(part.group, part.zh, part.en, body)
	}
	for _, oldKey := range oldOrder {
		if id, ok := strings.CutPrefix(oldKey, "team:"); ok && !curKeys[oldKey] {
			col.add("team", "同伴成员", "Teammates", i18n.Pick(loc, fmt.Sprintf("- `%s`（已不可用/已移除）", id), fmt.Sprintf("- `%s` (removed/unavailable)", id)))
		}
	}
	return col.render("environment_update")
}

func clearedEnvNotice(key string, loc i18n.Locale) string {
	switch key {
	case "lead":
		return i18n.Pick(loc, "无（已取消统筹）", "None")
	case "quota":
		return i18n.Pick(loc, "全部同伴额度已恢复正常", "All teammates have quota available again")
	case "concurrent":
		return i18n.Pick(loc, "当前无其他同项目活跃话题", "No other active topics in the same project")
	case "rel":
		return i18n.Pick(loc, "当前无同族其他活跃话题", "No other active related topics")
	case "lib":
		return i18n.Pick(loc, "已同步至本机 CLI，停止运行时注入", "Synced to local CLI; runtime fallback cleared")
	case "title":
		return i18n.Pick(loc, "（未命名）", "(untitled)")
	default:
		return ""
	}
}
