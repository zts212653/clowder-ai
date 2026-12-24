package mcprouter

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	findToolsName = "find_tools"
	callToolName  = "call_tool"

	findTopFull = 5
	findTopMore = 15
)

var unsafeNameCharsRe = regexp.MustCompile(`[^A-Za-z0-9_-]+`)

// RoutedTool represents one concrete tool exposed through the router.
type RoutedTool struct {
	RouterName string
	Server     string
	Spec       ToolSpec
}

func sanitizePart(s string) string {
	s = unsafeNameCharsRe.ReplaceAllString(strings.TrimSpace(s), "_")
	s = strings.Trim(s, "_")
	if s == "" {
		return "tool"
	}
	return s
}

func cutUTF8(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	n := maxBytes
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

// buildRoutedTools assigns stable, collision-free <=64-char `<server>__<tool>` names.
func buildRoutedTools(byServer map[string][]ToolSpec, serverOrder []string) []RoutedTool {
	var out []RoutedTool
	seen := make(map[string]bool)
	for _, srv := range serverOrder {
		pre := sanitizePart(srv)
		for _, spec := range byServer[srv] {
			base := pre + "__" + sanitizePart(spec.Name)
			name := cutUTF8(base, 64)
			for i := 2; seen[name]; i++ {
				suf := "_" + strconv.Itoa(i)
				name = cutUTF8(base, 64-len(suf)) + suf
			}
			seen[name] = true
			out = append(out, RoutedTool{
				RouterName: name,
				Server:     srv,
				Spec:       spec,
			})
		}
	}
	return out
}

// resolveToolTarget resolves a tool name passed to `call_tool` or direct `tools/call`.
// Accepts `<server>__<tool>`, client-prefixed `mcp__clowder-router__<server>__<tool>`, or an
// unambiguous bare `<tool>` name.
func resolveToolTarget(tools []RoutedTool, rawName string) (RoutedTool, bool) {
	name := strings.TrimSpace(rawName)
	if name == "" {
		return RoutedTool{}, false
	}
	// Strip common client prefixes like `mcp__clowder-router__` or `clowder-router__`
	lower := strings.ToLower(name)
	for _, pref := range []string{"mcp__clowder-router__", "mcp__clowder_router__", "clowder-router__", "clowder_router__"} {
		if strings.HasPrefix(lower, pref) {
			name = name[len(pref):]
			lower = strings.ToLower(name)
			break
		}
	}
	for _, t := range tools {
		if t.RouterName == name {
			return t, true
		}
	}
	for _, t := range tools {
		if strings.EqualFold(t.RouterName, name) {
			return t, true
		}
	}
	// Match unambiguous bare tool name
	var bare []RoutedTool
	for _, t := range tools {
		if strings.EqualFold(t.Spec.Name, name) {
			bare = append(bare, t)
		}
	}
	if len(bare) == 1 {
		return bare[0], true
	}
	return RoutedTool{}, false
}

var englishStopWords = map[string]bool{
	"a": true, "an": true, "the": true, "to": true, "of": true, "in": true, "on": true,
	"for": true, "and": true, "or": true, "by": true, "with": true, "my": true, "me": true,
	"use": true, "run": true, "tool": true, "tools": true, "mcp": true,
}

var cjkStopRunes = map[rune]bool{
	'我': true, '你': true, '帮': true, '请': true, '个': true, '一': true, '下': true,
	'的': true, '了': true, '把': true, '用': true, '去': true, '来': true, '做': true,
	'给': true, '在': true, '和': true, '或': true,
}

func isCJK(r rune) bool {
	return unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul)
}

func stemEnglish(w string) string {
	for _, suf := range []string{"ation", "ition", "ing", "ies", "ied", "ate", "ed", "es", "s"} {
		if len(w) > len(suf)+2 && strings.HasSuffix(w, suf) {
			return strings.TrimSuffix(w, suf)
		}
	}
	return w
}

type queryTokens struct {
	ascii []string
	cjk   []string
}

func tokenizeQuery(q string) queryTokens {
	var out queryTokens
	var asciiBuf strings.Builder
	var cjkBuf []rune

	flushASCII := func() {
		if asciiBuf.Len() == 0 {
			return
		}
		w := strings.ToLower(asciiBuf.String())
		asciiBuf.Reset()
		if len(w) <= 1 || englishStopWords[w] {
			return
		}
		out.ascii = append(out.ascii, w)
	}
	flushCJK := func() {
		if len(cjkBuf) == 0 {
			return
		}
		// Split on stop runes, emit segments & 2-char bigrams for flexible CJK matching
		var seg []rune
		emitSeg := func() {
			if len(seg) == 0 {
				return
			}
			out.cjk = append(out.cjk, string(seg))
			if len(seg) >= 3 {
				for i := 0; i < len(seg)-1; i++ {
					out.cjk = append(out.cjk, string(seg[i:i+2]))
				}
			}
			seg = seg[:0]
		}
		for _, r := range cjkBuf {
			if cjkStopRunes[r] {
				emitSeg()
			} else {
				seg = append(seg, r)
			}
		}
		emitSeg()
		cjkBuf = cjkBuf[:0]
	}

	for _, r := range q {
		switch {
		case r < 128 && (unicode.IsLetter(r) || unicode.IsDigit(r)):
			flushCJK()
			asciiBuf.WriteRune(r)
		case isCJK(r):
			flushASCII()
			cjkBuf = append(cjkBuf, r)
		default:
			flushASCII()
			flushCJK()
		}
	}
	flushASCII()
	flushCJK()
	return out
}

func scoreTool(t RoutedTool, rawQuery string, toks queryTokens) int {
	q := strings.ToLower(strings.TrimSpace(rawQuery))
	rName := strings.ToLower(t.RouterName)
	tName := strings.ToLower(t.Spec.Name)
	sName := strings.ToLower(t.Server)
	desc := strings.ToLower(t.Spec.Description + " " + t.Spec.Title)

	if q == rName || q == tName {
		return 1000
	}

	score := 0
	matched := 0
	total := len(toks.ascii) + len(toks.cjk)
	if total == 0 {
		return 0
	}

	for _, w := range toks.ascii {
		stem := stemEnglish(w)
		hit := false
		if strings.Contains(tName, w) || (len(stem) >= 3 && strings.Contains(tName, stem)) {
			score += 6
			hit = true
		} else if strings.Contains(sName, w) || (len(stem) >= 3 && strings.Contains(sName, stem)) {
			score += 4
			hit = true
		} else if strings.Contains(desc, w) || (len(stem) >= 3 && strings.Contains(desc, stem)) {
			score += 2
			hit = true
		}
		if hit {
			matched++
		}
	}

	for _, seg := range toks.cjk {
		hit := false
		if strings.Contains(tName, seg) || strings.Contains(sName, seg) {
			score += 6
			hit = true
		} else if strings.Contains(desc, seg) {
			score += 3
			hit = true
		} else if utf8.RuneCountInString(seg) == 2 {
			// Fallback: if every rune in a 2-char Chinese word appears in description (e.g. "截图" in "截一张图")
			rs := []rune(seg)
			if strings.ContainsRune(desc, rs[0]) && strings.ContainsRune(desc, rs[1]) {
				score += 2
				hit = true
			}
		}
		if hit {
			matched++
		}
	}

	if matched == 0 {
		return 0
	}
	// Bonus for matching a high ratio of query terms
	score += matched * 2
	return score
}

func firstClause(s string, maxBytes int) string {
	s = strings.TrimSpace(strings.ReplaceAll(s, "\n", " "))
	for _, sep := range []string{"。", ". ", "；", "; "} {
		if idx := strings.Index(s, sep); idx > 0 && idx < maxBytes {
			s = s[:idx]
			break
		}
	}
	if len(s) > maxBytes {
		s = cutUTF8(s, maxBytes) + "…"
	}
	return s
}

func formatFindToolsResult(tools []RoutedTool, query, serverFilter string) string {
	serverFilter = strings.TrimSpace(serverFilter)
	var pool []RoutedTool
	for _, t := range tools {
		if serverFilter != "" && !strings.EqualFold(t.Server, serverFilter) {
			continue
		}
		pool = append(pool, t)
	}
	if len(pool) == 0 {
		if serverFilter != "" {
			return fmt.Sprintf("No tools found on server %q. Call find_tools with an empty query to list all available servers.", serverFilter)
		}
		return "No routed MCP tools are currently available."
	}

	query = strings.TrimSpace(query)
	if query == "" {
		return formatAllToolsDirectory(pool)
	}

	toks := tokenizeQuery(query)
	type ranked struct {
		tool  RoutedTool
		score int
	}
	var hits []ranked
	for _, t := range pool {
		if sc := scoreTool(t, query, toks); sc > 0 {
			hits = append(hits, ranked{tool: t, score: sc})
		}
	}
	sort.SliceStable(hits, func(i, j int) bool {
		if hits[i].score != hits[j].score {
			return hits[i].score > hits[j].score
		}
		return hits[i].tool.RouterName < hits[j].tool.RouterName
	})

	if len(hits) == 0 {
		var sb strings.Builder
		sb.WriteString(fmt.Sprintf("No tool matched %q. Do not guess a tool name. Available servers and tools:\n", query))
		sb.WriteString(formatAllToolsDirectory(pool))
		return sb.String()
	}

	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("Found %d matching tool(s). Call any tool via call_tool(name, arguments):\n", len(hits)))
	for i, h := range hits {
		if i < findTopFull {
			schema := strings.TrimSpace(string(h.tool.Spec.InputSchema))
			if schema == "" || !json.Valid([]byte(schema)) {
				schema = `{"type":"object","properties":{}}`
			}
			sb.WriteString(fmt.Sprintf("\n### %s (server: %s)\n", h.tool.RouterName, h.tool.Server))
			if d := strings.TrimSpace(h.tool.Spec.Description); d != "" {
				sb.WriteString(d + "\n")
			}
			sb.WriteString("inputSchema: " + schema + "\n")
		} else if i < findTopFull+findTopMore {
			if i == findTopFull {
				sb.WriteString("\nMore matches (search by exact name for full schema):\n")
			}
			clause := firstClause(h.tool.Spec.Description, 90)
			if clause != "" {
				sb.WriteString(fmt.Sprintf("- %s: %s\n", h.tool.RouterName, clause))
			} else {
				sb.WriteString(fmt.Sprintf("- %s\n", h.tool.RouterName))
			}
		} else {
			sb.WriteString(fmt.Sprintf("...and %d more.\n", len(hits)-i))
			break
		}
	}
	return sb.String()
}

func formatAllToolsDirectory(tools []RoutedTool) string {
	bySrv := map[string][]RoutedTool{}
	var order []string
	for _, t := range tools {
		if _, ok := bySrv[t.Server]; !ok {
			order = append(order, t.Server)
		}
		bySrv[t.Server] = append(bySrv[t.Server], t)
	}
	var sb strings.Builder
	for _, srv := range order {
		list := bySrv[srv]
		sb.WriteString(fmt.Sprintf("- %s (%d tools): ", srv, len(list)))
		names := make([]string, 0, len(list))
		for _, t := range list {
			names = append(names, t.RouterName)
		}
		sb.WriteString(strings.Join(names, ", ") + "\n")
	}
	return sb.String()
}
