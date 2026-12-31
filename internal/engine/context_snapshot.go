package engine

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"hash"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	environmentSnapshotVersionPrefix = "v3:"
	concurrentPeerKeyPrefix          = "cpeer:"
	maxStickyConcurrentPeerKeys      = 16
)

type environmentInput struct {
	self                 store.Agent
	topic                store.Topic
	allAgents            []store.Agent
	lineage              TopicLineageContext
	commonsSchema        []string
	companionMemory      string
	liveCompanionMemory  bool // only true for main-cat daily companion topic; regular topics receive living memory on initial turn only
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
	key, group, zh, en, prefix, body string
	inSystem                         bool // lives in SystemPrompt (skipped on initial <environment> and on NativeMutable resume)
	hashOnly                         bool // delivered separately as a prompt prefix
	liveRealtime                     bool // surfaced on legacy v1/v2 -> v3 migration turn when non-empty
	initialOnly                      bool // delivered in initial <environment>, never re-pushed on resume <environment_update>
	keyOnlyHash                      bool // hash records only key presence (=1), suppressing volatile field churn on resume
}

// BuildEnvironmentSnapshot captures all dynamic runtime environment state outside the
// static L0 SystemPrompt so every CLI (including Codex / Pi) preserves its prompt-cache
// prefix while receiving full <environment> on turn 1 and item-level <environment_update>
// only when something actually changes.
func BuildEnvironmentSnapshot(in environmentInput) environmentSnapshot {
	c := systemCopyForLocale(in.loc)
	leadAgent, teammates := resolveLeadAndTeammates(in.self, in.topic, in.allAgents)
	showDetails := shouldShowTeammateDetails(in.self, in.topic, leadAgent)
	isExternalPeer := store.IsExternalContextTopicKey(in.topic.ExternalKey)
	sort.Slice(teammates, func(i, j int) bool { return teammates[i].ID < teammates[j].ID })

	h := sha256.New()
	parts := make([]envPart, 0, 10+len(teammates)+len(in.commonsSchema))
	parts = append(parts,
		envPart{key: "self", group: "self", zh: "我的画像", en: "My profile", body: formatEnvSelfBody(in.self, c)},
		envPart{key: "lead", group: "lead", zh: "话题统筹 ID", en: "Topic lead ID", inSystem: true, body: in.topic.LeadAgentID},
		envPart{key: "title", group: "title", zh: "当前话题", en: "Current Topic", body: formatEnvTopicTitle(in.topic.Title, in.loc)},
		envPart{key: "rel", group: "rel", zh: "同族活跃话题", en: "Related Active Topics", body: formatEnvRelationsTable(in.lineage.Relations, in.loc)},
	)
	for _, a := range teammates {
		parts = append(parts, envPart{
			key: "team:" + a.ID, group: "team", zh: "同伴成员", en: "Teammates",
			body: formatEnvTeammateEntry(a, in.topic.AgentEfforts, leadAgent, showDetails, c),
		})
	}
	if !isExternalPeer {
		parts = appendSchemaSnapshotParts(parts, in.commonsSchema, in.loc, h)
		if in.liveCompanionMemory {
			parts = appendMemorySnapshotParts(parts, in.companionMemory, h)
		} else if body := stripLeadingMemoryHeading(in.companionMemory); body != "" {
			parts = append(parts, envPart{
				key:         "mem",
				group:       "mem",
				zh:          "关于用户（活记忆）",
				en:          "About the User (Living Memory)",
				body:        body,
				initialOnly: true,
			})
		}
	}
	libPrefix, libBody := formatEnvFallbackInstructions(in.fallbackInstructions, c)
	parts = append(parts,
		envPart{key: "lib", group: "lib", zh: "资源库共享指令", en: "Shared Library Instructions", prefix: libPrefix, body: libBody},
		envPart{key: "quota", group: "quota", zh: "同伴额度状态", en: "Teammate Quota", liveRealtime: true, body: FormatExhaustedPeersNotice(in.exhaustedPeers, in.loc)},
	)
	quotaIDs := make([]string, 0, len(in.exhaustedPeers))
	seenQuota := make(map[string]bool, len(in.exhaustedPeers))
	for _, p := range in.exhaustedPeers {
		if id := strings.TrimSpace(p.AgentID); id != "" && !seenQuota[id] {
			seenQuota[id] = true
			quotaIDs = append(quotaIDs, id)
		}
	}
	sort.Strings(quotaIDs)
	for _, id := range quotaIDs {
		parts = append(parts, envPart{key: "quota:" + id, group: "quota", zh: "同伴额度状态", en: "Teammate Quota"})
	}
	parts = append(parts, envPart{key: "goal", hashOnly: true, body: formatEnvEndlessGoal(in.topic)})
	parts = appendConcurrentPeerSnapshotParts(parts, in.concurrentPeers, in.loc)

	var hashBuf strings.Builder
	hashBuf.Grow(len(environmentSnapshotVersionPrefix) + len(parts)*26)
	hashBuf.WriteString(environmentSnapshotVersionPrefix)
	var sum [sha256.Size]byte
	var hexBuf [16]byte
	wroteHash := false
	for _, part := range parts {
		if part.initialOnly {
			continue
		}
		if wroteHash {
			hashBuf.WriteByte(';')
		}
		wroteHash = true
		hashBuf.WriteString(part.key)
		hashBuf.WriteByte('=')
		if part.keyOnlyHash {
			hashBuf.WriteByte('1')
			continue
		}
		hashCollapsedChunks(h, &sum, part.prefix, part.body)
		hex.Encode(hexBuf[:], sum[:8])
		hashBuf.Write(hexBuf[:])
	}
	return environmentSnapshot{hash: hashBuf.String(), parts: parts}
}

func formatEnvSelfBody(self store.Agent, c *systemPromptCopy) string {
	return formatAgentProfileSections(self.Profile, c)
}

func formatEnvTopicTitle(rawTitle string, loc i18n.Locale) string {
	t := strings.TrimSpace(rawTitle)
	if t == "" {
		return ""
	}
	if i18n.IsEnglish(loc) {
		return fmt.Sprintf("%q", t)
	}
	return "「" + t + "」"
}

func formatEnvRelationsTable(relations []store.TopicRelation, loc i18n.Locale) string {
	if len(relations) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString(i18n.Pick(loc, "| 关系 | 话题标题 | ID |\n|---|---|---|\n", "| Relation | Title | ID |\n|---|---|---|\n"))
	for _, rel := range relations {
		roleLabel := i18n.Pick(loc, "同级", "Sibling")
		switch rel.Role {
		case store.TopicRelParent:
			roleLabel = i18n.Pick(loc, "上级", "Parent")
		case store.TopicRelChild:
			roleLabel = i18n.Pick(loc, "下级", "Child")
		}
		fmt.Fprintf(&b, "| %s | %s | `%s` |\n", roleLabel, strings.ReplaceAll(rel.Topic.Title, "|", "\\|"), rel.Topic.ID)
	}
	return strings.TrimRight(b.String(), "\n")
}

func formatEnvTeammateEntry(a store.Agent, topicEfforts map[string]string, leadAgent *store.Agent, showDetails bool, c *systemPromptCopy) string {
	est := 64 + len(a.ID) + len(a.DisplayName) + len(a.Adapter) + len(a.Model) + len(a.Profile.Summary)
	if showDetails {
		est += len(a.Profile.Strengths) + len(a.Profile.Cautions) + 32
	}
	var b strings.Builder
	b.Grow(est)
	b.WriteString("- `")
	b.WriteString(a.ID)
	b.WriteString("` **")
	b.WriteString(a.DisplayName)
	if leadAgent != nil && a.ID == leadAgent.ID {
		b.WriteString(c.leadSuffix)
	}
	b.WriteString("**")
	if strings.TrimSpace(a.Adapter) != "" || strings.TrimSpace(a.Model) != "" {
		b.WriteString(" · `")
		writeAgentRuntimeSpec(&b, a, topicEfforts)
		b.WriteByte('`')
	}
	if sum := strings.TrimSpace(a.Profile.Summary); sum != "" {
		b.WriteString("｜")
		writeCollapsedWhitespace(&b, sum)
	}
	if showDetails {
		if st := strings.TrimSpace(a.Profile.Strengths); st != "" {
			writeLabeledCollapsedLine(&b, c.strengthsFmt, st)
		}
		if ca := strings.TrimSpace(a.Profile.Cautions); ca != "" {
			writeLabeledCollapsedLine(&b, c.cautionsFmt, ca)
		}
	}
	return b.String()
}

func writeLabeledCollapsedLine(b *strings.Builder, fmtStr, text string) {
	pre, suf, ok := strings.Cut(fmtStr, "%s")
	b.WriteByte('\n')
	if !ok {
		b.WriteString(strings.TrimRight(fmtStr, "\n"))
		return
	}
	b.WriteString(pre)
	writeCollapsedWhitespace(b, text)
	b.WriteString(strings.TrimRight(suf, "\n"))
}

// streamCollapsedWhitespace scans chunks and calls emit on non-space spans separated by " ".
func streamCollapsedWhitespace(emit func(string), chunks ...string) {
	inSpace, wrote := false, false
	for _, s := range chunks {
		for i := 0; i < len(s); {
			if c := s[i]; c < utf8.RuneSelf {
				if c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\v' || c == '\f' {
					inSpace = wrote
					i++
					continue
				}
				start := i
				for i++; i < len(s) && s[i] < utf8.RuneSelf && s[i] > ' '; i++ {
				}
				if inSpace {
					emit(" ")
					inSpace = false
				}
				emit(s[start:i])
				wrote = true
				continue
			}
			r, size := utf8.DecodeRuneInString(s[i:])
			if unicode.IsSpace(r) {
				inSpace = wrote
			} else {
				if inSpace {
					emit(" ")
					inSpace = false
				}
				emit(s[i : i+size])
				wrote = true
			}
			i += size
		}
	}
}

func writeCollapsedWhitespace(b *strings.Builder, s string) {
	streamCollapsedWhitespace(func(span string) { b.WriteString(span) }, s)
}

func formatEnvFallbackInstructions(raw string, c *systemPromptCopy) (string, string) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", ""
	}
	if len(trimmed) > maxFallbackInstructionsRunes && utf8.RuneCountInString(trimmed) > maxFallbackInstructionsRunes {
		trimmed = truncateRunes(trimmed, maxFallbackInstructionsRunes) + c.fallbackTruncSuffix
	}
	return c.fallbackIntro, trimmed
}

func appendSchemaSnapshotParts(parts []envPart, ddls []string, loc i18n.Locale, h hash.Hash) []envPart {
	rendered := strings.TrimSpace(formatCommonsSchemaForLocale(ddls, maxCommonsSchemaChars, loc))
	if rendered == "" {
		return parts
	}
	var used map[string]int
	rest := rendered
	for rest != "" {
		var line string
		line, rest, _ = strings.Cut(rest, "\n")
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		k := schemaLineKey(line, h)
		if used != nil || rest != "" {
			if used == nil {
				used = make(map[string]int, len(ddls)+1)
			}
			used[k]++
			if used[k] > 1 {
				k = fmt.Sprintf("%s_%d", k, used[k])
			}
		}
		parts = append(parts, envPart{key: "schema:" + k, group: "schema", zh: "共享库已有表", en: "Shared SQLite Tables", body: line})
	}
	return parts
}

func schemaLineKey(line string, h hash.Hash) string {
	var sum [sha256.Size]byte
	if _, after, ok := strings.Cut(line, "`"); ok {
		if name, _, found := strings.Cut(after, "`"); found && strings.TrimSpace(name) != "" {
			hashCollapsedChunks(h, &sum, "tbl:", name)
			return encodeHash10(&sum)
		}
	}
	hashCollapsedChunks(h, &sum, "raw:", line)
	return encodeHash10(&sum)
}

func encodeHash10(sum *[sha256.Size]byte) string {
	var hexBuf [10]byte
	hex.Encode(hexBuf[:], sum[:5])
	return string(hexBuf[:])
}

// hashCollapsedChunks computes SHA-256 over whitespace-collapsed chunks via a reusable hasher.
func hashCollapsedChunks(h hash.Hash, sum *[sha256.Size]byte, chunks ...string) {
	h.Reset()
	var buf [256]byte
	n := 0
	flush := func() {
		if n > 0 {
			_, _ = h.Write(buf[:n])
			n = 0
		}
	}
	streamCollapsedWhitespace(func(span string) {
		for len(span) > 0 {
			k := copy(buf[n:], span)
			n += k
			span = span[k:]
			if n == len(buf) {
				flush()
			}
		}
	}, chunks...)
	flush()
	h.Sum(sum[:0])
}

func stripLeadingMemoryHeading(memory string) string {
	trimmed := strings.TrimSpace(strings.ReplaceAll(memory, "\r\n", "\n"))
	if trimmed == "" {
		return ""
	}
	first, rest, hasRest := strings.Cut(trimmed, "\n")
	t := strings.TrimSpace(first)
	if t == "# 关于用户（活记忆）" || t == "# About the User (Living Memory)" {
		if !hasRest {
			return ""
		}
		return strings.TrimSpace(rest)
	}
	return trimmed
}

func formatConcurrentPeerLine(peer ConcurrentPeerHint, c *turnPromptCopy) string {
	title := strings.TrimSpace(peer.Title)
	if title == "" {
		title = c.untitledTopic
	}
	parts := make([]string, 0, len(peer.ActiveAgents))
	for _, a := range peer.ActiveAgents {
		label := a.DisplayName
		if label == "" {
			label = a.AgentID
		}
		parts = append(parts, fmt.Sprintf(c.peerAgentFmt, label, a.AgentID))
	}
	return fmt.Sprintf(c.peerTopicLineFmt, title, peer.TopicID, strings.Join(parts, c.peerAgentSep))
}

func appendConcurrentPeerSnapshotParts(parts []envPart, peers []ConcurrentPeerHint, loc i18n.Locale) []envPart {
	if len(peers) == 0 {
		return parts
	}
	tc := turnCopyForLocale(loc)
	sorted := make([]ConcurrentPeerHint, 0, len(peers))
	seen := make(map[string]bool, len(peers))
	for _, p := range peers {
		tid := strings.TrimSpace(p.TopicID)
		if tid == "" || seen[tid] {
			continue
		}
		seen[tid] = true
		p.TopicID = tid
		sorted = append(sorted, p)
	}
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].TopicID < sorted[j].TopicID })
	for i, p := range sorted {
		prefix := ""
		if i == 0 {
			prefix = tc.concurrentPeersHead
		}
		parts = append(parts, envPart{
			key:          concurrentPeerKeyPrefix + p.TopicID,
			group:        "concurrent",
			zh:           "同项目并发状态",
			en:           "Same-Project Concurrent Activity",
			prefix:       prefix,
			body:         formatConcurrentPeerLine(p, tc),
			liveRealtime: true,
			keyOnlyHash:  true,
		})
	}
	return parts
}

// appendMemorySnapshotParts splits rendered living-memory / companion markdown into
// item-level blocks so updating a single memory or follow-up only re-injects that item.
func appendMemorySnapshotParts(parts []envPart, memory string, h hash.Hash) []envPart {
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
		k := memoryBlockKey(blk, h)
		used[k]++
		if used[k] > 1 {
			k = fmt.Sprintf("%s_%d", k, used[k])
		}
		parts = append(parts, envPart{key: "mem:" + k, group: "mem", zh: "关于用户（活记忆）", en: "About the User (Living Memory)", body: blk})
	}
	return parts
}

func memoryBlockKey(blk string, h hash.Hash) string {
	var sum [sha256.Size]byte
	first, _, _ := strings.Cut(blk, "\n")
	first = strings.TrimSpace(first)
	if after, ok := strings.CutPrefix(first, "- **"); ok {
		if title, _, found := strings.Cut(after, "**"); found && strings.TrimSpace(title) != "" {
			hashCollapsedChunks(h, &sum, "item:", title)
			return encodeHash10(&sum)
		}
	}
	if after, ok := strings.CutPrefix(first, "- "); ok {
		for _, sep := range []string{"：", ":"} {
			if label, _, found := strings.Cut(after, sep); found && strings.TrimSpace(label) != "" {
				hashCollapsedChunks(h, &sum, "bullet:", label)
				return encodeHash10(&sum)
			}
		}
	}
	hashCollapsedChunks(h, &sum, "blk:", first)
	return encodeHash10(&sum)
}

type envGroupCollector struct {
	loc    i18n.Locale
	groups []envGroupBuf
}

type envGroupBuf struct {
	key, label string
	lines      []envPart
}

func newEnvGroupCollector(loc i18n.Locale) *envGroupCollector {
	return &envGroupCollector{loc: loc}
}

func (c *envGroupCollector) add(group, zh, en, prefix, body string) {
	if strings.TrimSpace(body) == "" && strings.TrimSpace(prefix) == "" {
		return
	}
	item := envPart{prefix: prefix, body: body}
	for i := range c.groups {
		if c.groups[i].key == group {
			c.groups[i].lines = append(c.groups[i].lines, item)
			return
		}
	}
	c.groups = append(c.groups, envGroupBuf{key: group, label: i18n.Pick(c.loc, zh, en), lines: []envPart{item}})
}

func (c *envGroupCollector) render(tag string) string {
	if len(c.groups) == 0 {
		return ""
	}
	total := len(tag)*2 + 8
	for i := range c.groups {
		total += 4 + len(c.groups[i].label)
		for _, ln := range c.groups[i].lines {
			total += len(ln.prefix) + len(ln.body) + 1
		}
	}
	var out strings.Builder
	out.Grow(total)
	out.WriteString("<" + tag + ">\n")
	for i := range c.groups {
		out.WriteString("## ")
		out.WriteString(c.groups[i].label)
		out.WriteByte('\n')
		for j, ln := range c.groups[i].lines {
			if j > 0 {
				out.WriteByte('\n')
			}
			out.WriteString(ln.prefix)
			out.WriteString(ln.body)
		}
		out.WriteByte('\n')
	}
	out.WriteString("</" + tag + ">\n\n")
	return out.String()
}

// forInitialTurn renders the full initial <environment> block prepended on fresh sessions.
// Parts produced by BuildEnvironmentSnapshot are contiguous by group, so we pre-size and write directly.
func (s environmentSnapshot) forInitialTurn(loc i18n.Locale) string {
	const tag = "environment"
	total, prev := 0, ""
	for i := range s.parts {
		p := &s.parts[i]
		if p.hashOnly || p.inSystem || (strings.TrimSpace(p.body) == "" && strings.TrimSpace(p.prefix) == "") {
			continue
		}
		if p.group != prev {
			total += 5 + len(i18n.Pick(loc, p.zh, p.en))
			prev = p.group
		} else {
			total++
		}
		total += len(p.prefix) + len(p.body)
	}
	if prev == "" {
		return ""
	}
	var out strings.Builder
	out.Grow(total + len(tag)*2 + 8)
	out.WriteString("<" + tag + ">\n")
	prev = ""
	for i := range s.parts {
		p := &s.parts[i]
		if p.hashOnly || p.inSystem || (strings.TrimSpace(p.body) == "" && strings.TrimSpace(p.prefix) == "") {
			continue
		}
		if p.group != prev {
			if prev != "" {
				out.WriteByte('\n')
			}
			out.WriteString("## ")
			out.WriteString(i18n.Pick(loc, p.zh, p.en))
			out.WriteByte('\n')
			prev = p.group
		} else {
			out.WriteByte('\n')
		}
		out.WriteString(p.prefix)
		out.WriteString(p.body)
	}
	out.WriteString("\n</" + tag + ">\n\n")
	return out.String()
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
				col.add(part.group, part.zh, part.en, part.prefix, part.body)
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
	partByKey := make(map[string]envPart, len(s.parts))
	for _, part := range s.parts {
		if !part.initialOnly {
			partByKey[part.key] = part
		}
	}
	curKeys := make(map[string]bool, len(s.parts))
	for _, entry := range strings.Split(strings.TrimPrefix(s.hash, environmentSnapshotVersionPrefix), ";") {
		key, value, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		curKeys[key] = true
		if old[key] == value {
			continue
		}
		part, found := partByKey[key]
		if !found || part.hashOnly || (part.inSystem && mode == runtime.SystemPromptNativeMutable) {
			continue
		}
		prefix, body := part.prefix, part.body
		if part.group == "concurrent" {
			// Resume updates surface only newly seen sibling topics without repeating header copy.
			prefix = ""
		}
		if strings.TrimSpace(body) == "" && strings.TrimSpace(prefix) == "" {
			prefix, body = "", clearedEnvNotice(part.key, loc)
		}
		col.add(part.group, part.zh, part.en, prefix, body)
	}
	for _, oldKey := range oldOrder {
		if id, ok := strings.CutPrefix(oldKey, "team:"); ok && !curKeys[oldKey] {
			col.add("team", "同伴成员", "Teammates", "", i18n.Pick(loc, fmt.Sprintf("- `%s`（已不可用/已移除）", id), fmt.Sprintf("- `%s` (removed/unavailable)", id)))
		}
		if id, ok := strings.CutPrefix(oldKey, "quota:"); ok && !curKeys[oldKey] && curKeys["team:"+id] {
			col.add("quota", "同伴额度状态", "Teammate Quota", "", i18n.Pick(loc, fmt.Sprintf("- `%s`（额度已恢复可用）", id), fmt.Sprintf("- `%s` (quota available again)", id)))
		}
	}
	return col.render("environment_update")
}

// commitHash returns the snapshot hash to persist after a resumed turn, retaining
// previously announced concurrent sibling topic IDs (bounded) so brief idle/start
// cycles of the same sibling topic do not re-trigger sticky <environment_update> spam.
func (s environmentSnapshot) commitHash(previous string) string {
	if !strings.HasPrefix(previous, environmentSnapshotVersionPrefix) {
		return s.hash
	}
	curPeers := map[string]bool{}
	for _, part := range s.parts {
		if strings.HasPrefix(part.key, concurrentPeerKeyPrefix) {
			curPeers[part.key] = true
		}
	}
	var sticky []string
	for _, entry := range strings.Split(strings.TrimPrefix(previous, environmentSnapshotVersionPrefix), ";") {
		key, _, ok := strings.Cut(entry, "=")
		if ok && strings.HasPrefix(key, concurrentPeerKeyPrefix) && !curPeers[key] {
			sticky = append(sticky, key+"=1")
		}
	}
	if len(sticky) == 0 {
		return s.hash
	}
	avail := maxStickyConcurrentPeerKeys - len(curPeers)
	if avail <= 0 {
		return s.hash
	}
	if len(sticky) > avail {
		sticky = sticky[len(sticky)-avail:]
	}
	// Place older sticky IDs before currently active cpeer entries so LRU order (oldest -> newest) holds.
	joined := strings.Join(sticky, ";")
	if idx := strings.Index(s.hash, ";"+concurrentPeerKeyPrefix); idx >= 0 {
		return s.hash[:idx] + ";" + joined + s.hash[idx:]
	}
	return s.hash + ";" + joined
}

func formatEnvEndlessGoal(topic store.Topic) string {
	if goal := strings.TrimSpace(topic.EndlessGoal); topic.EndlessMode && goal != "" {
		return strings.TrimSpace(topic.EndlessGoalSource) + "\n" + goal
	}
	return ""
}

func (s environmentSnapshot) endlessGoalChanged(previous string) bool {
	goalHash := func(snapshot string) string {
		rest, ok := strings.CutPrefix(snapshot, environmentSnapshotVersionPrefix)
		for ok {
			var entry string
			entry, rest, ok = strings.Cut(rest, ";")
			if value, found := strings.CutPrefix(entry, "goal="); found {
				return value
			}
		}
		return ""
	}
	old, cur := goalHash(previous), goalHash(s.hash)
	return old != "" && cur != "" && old != cur
}

func clearedEnvNotice(key string, loc i18n.Locale) string {
	switch key {
	case "self":
		return i18n.Pick(loc, "（画像已清空）", "(profile cleared)")
	case "lead":
		return i18n.Pick(loc, "无（已取消统筹）", "None")
	case "quota":
		return i18n.Pick(loc, "全部同伴额度已恢复正常", "All teammates have quota available again")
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
