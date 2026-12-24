package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"sort"
	"strings"
	"unicode"
)

// searchTokens indexes a memory's text and key into compact, searchable terms.
// It is independent from fingerprint/tokenKey/dream normalization: changing
// it never changes storage identity or dream merge behavior.
func searchTokens(text, key string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, 32)
	for _, tok := range append(indexParts(text), indexParts(key)...) {
		if tok != "" && !seen[tok] {
			seen[tok] = true
			out = append(out, tok)
		}
	}
	return out
}

// ftsIndexText builds the searchable payload for memories_fts.text/tokens.
// Raw text and stable key come first so phrase matching keeps working; tokens
// carry the Chinese bigrams and compound terms unicode61 cannot split itself.
func ftsIndexText(text, key string) string {
	parts := make([]string, 0, 64)
	parts = append(parts, text)
	if k := strings.TrimSpace(key); k != "" {
		parts = append(parts, k)
	}
	parts = append(parts, searchTokens(text, key)...)
	return strings.Join(parts, " ")
}

// indexParts converts arbitrary text into index terms: Han runs become
// overlapping bigrams (single rune kept as-is), ASCII/digit runs stay whole
// words, and compound technical or flag terms keep both the literal compound
// and its segments (UTF-8 -> utf-8, utf, 8; --effort -> --effort, effort).
func indexParts(s string) []string {
	runes := []rune(strings.ToLower(s))
	out := make([]string, 0, 16)
	for i := 0; i < len(runes); {
		r := runes[i]
		switch {
		case isHanRune(r):
			start := i
			for i < len(runes) && isHanRune(runes[i]) {
				i++
			}
			run := runes[start:i]
			if len(run) == 1 {
				out = append(out, string(run))
				continue
			}
			for j := 0; j+1 < len(run); j++ {
				out = append(out, string(run[j:j+2]))
			}
		case isASCIIWordRune(r) || (r == '-' && i+1 < len(runes) && isASCIIWordRune(runes[i+1])):
			word := scanASCIICompound(runes, &i)
			out = append(out, word)
			for _, seg := range splitAlphaNum(word) {
				if len(seg) >= 2 {
					out = append(out, seg)
				}
			}
		case r == '-' && i+1 < len(runes) && runes[i+1] == '-':
			start := i
			for i < len(runes) && (runes[i] == '-' || isASCIIWordRune(runes[i])) {
				i++
			}
			word := string(runes[start:i])
			out = append(out, word, strings.TrimLeft(word, "-"))
		default:
			i++
		}
	}
	return out
}

func splitAlphaNum(word string) []string {
	parts := []string{}
	start, class := -1, 0 // class: 1 digit, 2 letter
	for i := 0; i <= len(word); i++ {
		next := 0
		if i < len(word) {
			switch {
			case word[i] >= '0' && word[i] <= '9':
				next = 1
			case word[i] >= 'a' && word[i] <= 'z':
				next = 2
			}
		}
		if next == 0 || (class != 0 && next != class) {
			if start >= 0 {
				parts = append(parts, word[start:i])
				start = -1
			}
		}
		if next != 0 && start < 0 {
			start, class = i, next
		}
	}
	return parts
}

func isASCIILetterRune(r rune) bool { return r >= 'a' && r <= 'z' }
func isAllDigits(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}
func isASCIIDigitRune(r rune) bool { return r >= '0' && r <= '9' }
func isASCIIWordRune(r rune) bool  { return isASCIILetterRune(r) || isASCIIDigitRune(r) }
func isHanRune(r rune) bool        { return unicode.Is(unicode.Han, r) }
func hasHanText(s string) bool     { return strings.IndexFunc(s, isHanRune) >= 0 }

// --- query analysis ---------------------------------------------------------

type queryPlan struct {
	lowered    string
	raw        string
	terms      []string // FTS OR terms (index vocabulary)
	strong     []string // terms whose appearance alone anchors recall
	hanBigrams []string // distinct bigrams from multi-rune Han runs
	digits     []string // multi-digit numbers that must match whole
	positive   []string // substantive raw tokens for recall/ranking
	suppress   bool
}

func analyzeQuery(raw string) queryPlan {
	q := strings.TrimSpace(raw)
	lower := strings.ToLower(q)
	plan := queryPlan{lowered: lower, raw: lower}
	termSeen := map[string]bool{}
	addTerm := func(t string) {
		if t != "" && !termSeen[t] && len(plan.terms) < 32 {
			termSeen[t] = true
			plan.terms = append(plan.terms, t)
		}
	}
	addToList := func(list *[]string, t string) {
		if t == "" {
			return
		}
		for _, v := range *list {
			if v == t {
				return
			}
		}
		*list = append(*list, t)
	}
	addStrong := func(t string) { addToList(&plan.strong, t) }
	addPositive := func(t string) { addToList(&plan.positive, t) }
	runes := []rune(lower)
	for i := 0; i < len(runes); {
		switch {
		case isHanRune(runes[i]):
			start := i
			for i < len(runes) && isHanRune(runes[i]) {
				i++
			}
			run := runes[start:i]
			if len(run) == 1 {
				addTerm(string(run))
				addStrong(string(run))
				addPositive(string(run))
				continue
			}
			for j := 0; j+1 < len(run); j++ {
				bg := string(run[j : j+2])
				addTerm(bg)
				addStrong(bg)
				addToList(&plan.hanBigrams, bg)
			}
			addPositive(string(run))
		case runes[i] == '-' && i+1 < len(runes) && (isASCIIWordRune(runes[i+1]) || runes[i+1] == '-'):
			start := i
			for i < len(runes) && (runes[i] == '-' || isASCIIWordRune(runes[i])) {
				i++
			}
			word := string(runes[start:i])
			name := strings.TrimLeft(word, "-")
			if name == "" {
				continue
			}
			addPositive(word)
			addStrong(word)
			addTerm(name)
		case isASCIIWordRune(runes[i]):
			word := scanASCIICompound(runes, &i)
			addPositive(word)
			if len([]rune(word)) >= 2 {
				addStrong(word)
			}
			for _, seg := range splitAlphaNum(word) {
				// Lone compound segments (the 8 in UTF-8) never add recall terms.
				if len(seg) >= 2 {
					addTerm(seg)
					if isAllDigits(seg) {
						plan.digits = append(plan.digits, seg)
					}
				}
			}
		default:
			i++
		}
	}
	short, substantive := 0, 0
	for _, p := range plan.positive {
		if isShortQueryToken(p) {
			short++
		} else {
			substantive++
		}
	}
	plan.suppress = short > 0 && substantive > 0
	return plan
}

// scanASCIICompound consumes one ASCII word including hyphen-joined parts
// (UTF-8) and advances i past it.
func scanASCIICompound(runes []rune, i *int) string {
	start := *i
	for *i < len(runes) && isASCIIWordRune(runes[*i]) {
		*i++
	}
	for *i < len(runes) && runes[*i] == '-' && *i+1 < len(runes) && isASCIIWordRune(runes[*i+1]) {
		*i++
		for *i < len(runes) && isASCIIWordRune(runes[*i]) {
			*i++
		}
	}
	return string(runes[start:*i])
}

func isShortQueryToken(t string) bool {
	if hasHanText(t) {
		return len([]rune(t)) == 1
	}
	n := len([]rune(t))
	return n == 1 || (n == 2 && isASCIILetterRune([]rune(t)[0]) && isASCIILetterRune([]rune(t)[1]))
}

// inText reports whether tok appears in either the raw text or stable key.
func inText(lowerText, lowerKey, tok string) bool {
	return strings.Contains(lowerText, tok) || (lowerKey != "" && strings.Contains(lowerKey, tok))
}

func ftsMatchQuery(terms []string) string {
	if len(terms) == 0 {
		return ""
	}
	parts := make([]string, 0, len(terms))
	for _, t := range terms {
		parts = append(parts, `"`+strings.ReplaceAll(t, `"`, `""`)+`"`)
	}
	return strings.Join(parts, " OR ")
}

// --- ranking ----------------------------------------------------------------

type hitScore struct {
	fullText bool
	fullKey  bool
	coverage int // positive tokens (phrase, word, compound) matched in raw text/key
	hanCov   float64
	updated  int64
	rowid    int64
}

func (a hitScore) better(b hitScore) bool {
	if a.fullText != b.fullText {
		return a.fullText
	}
	if a.fullKey != b.fullKey {
		return a.fullKey
	}
	if a.coverage != b.coverage {
		return a.coverage > b.coverage
	}
	if a.updated != b.updated {
		return a.updated > b.updated
	}
	if a.hanCov != b.hanCov {
		return a.hanCov > b.hanCov
	}
	return a.rowid > b.rowid
}

func scoreHit(text, key string, plan queryPlan, updated, rowid int64) (hitScore, bool) {
	lowerText := strings.ToLower(text)
	lowerKey := strings.ToLower(key)
	hitText := strings.Contains(lowerText, plan.lowered)
	hitKey := lowerKey != "" && strings.Contains(lowerKey, plan.lowered)
	matchedSubstantive, substantiveTotal, matchedShort := 0, 0, 0
	for _, p := range plan.positive {
		in := inText(lowerText, lowerKey, p)
		if isShortQueryToken(p) {
			if in {
				matchedShort++
			}
			continue
		}
		substantiveTotal++
		if in {
			matchedSubstantive++
		}
	}
	// Mixed queries are not satisfied by a lone short token (e.g. "PR") when
	// every substantive token failed to match.
	if plan.suppress && substantiveTotal > 0 && matchedSubstantive == 0 {
		return hitScore{}, false
	}
	// Recall safety: phrase, positive token, strong term (Han bigram or whole
	// ASCII word/compound), or short token must appear; weak compound segments
	// (the 8 in UTF-8) are never strong.
	if !hitText && !hitKey && matchedSubstantive == 0 && matchedShort == 0 && !anyIn(plan.strong, lowerText, lowerKey) {
		return hitScore{}, false
	}
	for _, d := range plan.digits {
		if !inText(lowerText, lowerKey, d) {
			return hitScore{}, false
		}
	}
	// Multi-bigram Han queries need at least two distinct bigram hits unless
	// the phrase or an English/compound word matched.
	if !hitText && !hitKey && matchedSubstantive == 0 {
		hit := 0
		for _, t := range plan.hanBigrams {
			if inText(lowerText, lowerKey, t) {
				hit++
			}
		}
		if len(plan.hanBigrams) >= 2 && hit < 2 {
			return hitScore{}, false
		}
	}
	hanTerms, hanHits := 0, 0
	for _, t := range plan.terms {
		if hasHanText(t) {
			hanTerms++
			if inText(lowerText, lowerKey, t) {
				hanHits++
			}
		}
	}
	score := hitScore{fullText: hitText, fullKey: hitKey, coverage: matchedSubstantive, updated: updated, rowid: rowid}
	if hanTerms > 0 {
		score.hanCov = float64(hanHits) / float64(hanTerms)
	}
	return score, true
}

func anyIn(terms []string, lowerText, lowerKey string) bool {
	for _, t := range terms {
		if inText(lowerText, lowerKey, t) {
			return true
		}
	}
	return false
}

// --- bounded search ---------------------------------------------------------

const maxSearchCandidates = 200

func maxCandidateWindow(limit int) int {
	n := limit * 4
	if n < 32 {
		n = 32
	}
	if n > maxSearchCandidates {
		n = maxSearchCandidates
	}
	return n
}

// Search runs bounded full-text recall, deterministic reranking and in-result
// keyless near-duplicate folding. It never mutates the database.
func (s *Store) Search(ctx context.Context, a Actor, q Query) ([]Memory, error) {
	if s == nil {
		return nil, sql.ErrConnDone
	}
	a, err := normalizeActor(a)
	if err != nil {
		return nil, err
	}
	if err := checkIdentity(a, q.Project); err != nil {
		return nil, err
	}
	if q.Limit == 0 {
		q.Limit = 10
	}
	q.Query = strings.TrimSpace(q.Query)
	if q.Limit < 1 || q.Limit > 50 || len(q.Query) > 8192 || (q.Kind != "" && !validKind(q.Kind)) || (q.Scope != "" && q.Scope != "all" && !validScope(q.Scope)) {
		return nil, ErrInvalid
	}
	if q.Query == "" {
		cond, args := visibleCond(a, q)
		return queryMemories(ctx, s.db, "SELECT m.payload FROM memories m WHERE "+cond+" ORDER BY m.updated DESC,m.rowid DESC LIMIT ?", append(args, q.Limit)...)
	}
	plan := analyzeQuery(q.Query)
	if len(plan.terms) == 0 {
		if looksLikePunctuationOnly(q.Query) {
			return []Memory{}, nil
		}
		// Query has characters but nothing indexable (e.g. emoji): direct
		// substring match only.
		return s.searchDirect(ctx, a, q)
	}
	return s.searchRanked(ctx, a, q, plan)
}

func (s *Store) searchDirect(ctx context.Context, a Actor, q Query) ([]Memory, error) {
	cond, args := visibleCond(a, q)
	lower := strings.ToLower(q.Query)
	cond += " AND (instr(lower(m.text),?)>0 OR instr(lower(coalesce(json_extract(m.payload,'$.key'),'')),?)>0)"
	args = append(args, lower, lower)
	return queryMemories(ctx, s.db, "SELECT m.payload FROM memories m WHERE "+cond+" ORDER BY m.updated DESC,m.rowid DESC LIMIT ?", append(args, q.Limit)...)
}

func (s *Store) searchRanked(ctx context.Context, a Actor, q Query, plan queryPlan) ([]Memory, error) {
	cond, args := visibleCond(a, q)
	fts := ftsMatchQuery(plan.terms)
	// Candidates: FTS match OR direct substring on text/key.
	cond += ` AND (m.rowid IN (SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?) OR instr(lower(m.text),?)>0 OR instr(lower(coalesce(json_extract(m.payload,'$.key'),'')),?)>0)`
	args = append(args, fts, plan.lowered, plan.lowered)
	window := maxCandidateWindow(q.Limit)
	query := "SELECT m.rowid, m.updated, m.payload, m.text, coalesce(json_extract(m.payload,'$.key'),'') FROM memories m WHERE " + cond + " ORDER BY m.updated DESC,m.rowid DESC LIMIT ?"
	args = append(args, window)
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	hits := make([]rankedHit, 0, window)
	for rows.Next() {
		var rowid, updated int64
		var payload, text, key string
		if err := rows.Scan(&rowid, &updated, &payload, &text, &key); err != nil {
			return nil, err
		}
		var m Memory
		if err := json.Unmarshal([]byte(payload), &m); err != nil {
			return nil, err
		}
		hydrate(&m)
		score, ok := scoreHit(text, key, plan, updated, rowid)
		if !ok {
			continue
		}
		hits = append(hits, rankedHit{mem: m, score: score})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	sort.SliceStable(hits, func(i, j int) bool { return hits[i].score.better(hits[j].score) })
	collapsed := collapseApproxDuplicates(hits, q.Limit)
	out := make([]Memory, 0, len(collapsed))
	for _, h := range collapsed {
		out = append(out, h.mem)
	}
	return out, nil
}

type rankedHit struct {
	mem   Memory
	score hitScore
}

// collapseApproxDuplicates folds keyless near-duplicates within the returned
// set only. Same scope+owner+kind, both key=="", and the longer text carries
// the same numbers/versions/paths/flags and no negation polarity flip. Prefers
// exact tokenKey equality then a ~0.90 token-set overlap.
func collapseApproxDuplicates(hits []rankedHit, limit int) []rankedHit {
	out := make([]rankedHit, 0, limit)
	for _, h := range hits {
		folded := false
		if h.mem.Key == "" {
			for _, kept := range out {
				if kept.mem.Key != "" || kept.mem.Scope != h.mem.Scope || kept.mem.Owner != h.mem.Owner || kept.mem.Kind != h.mem.Kind {
					continue
				}
				if sameKeylessMemory(kept.mem.Text, h.mem.Text) {
					folded = true
					break
				}
			}
		}
		if !folded {
			out = append(out, h)
		}
		if len(out) >= limit {
			break
		}
	}
	return out
}

func sameKeylessMemory(a, b string) bool {
	if tokenKey(a) == tokenKey(b) {
		return true
	}
	ta, tb := foldTokenSet(a), foldTokenSet(b)
	if len(ta) < 4 || len(tb) < 4 {
		return false
	}
	return jaccard(ta, tb) >= 0.90 && sensitiveSignature(a) == sensitiveSignature(b)
}

// sensitiveSignature captures the literals that make two otherwise-similar
// memories distinct: numbers/versions, paths, flags, and negation polarity.
// Discourse particles (和/的) are ignored so "允许直推 main" vs "禁止直推
// main" stay distinct while "不用英文" and "别用英文" still fold.
func sensitiveSignature(s string) string {
	lower := strings.ToLower(s)
	parts := literals(lower)
	for _, neg := range []string{"不要", "不用", "不能用", "不得", "不能", "禁止", "禁用", "严禁", "别", "不准", "不许", "不可", "勿"} {
		if strings.Contains(lower, neg) {
			parts = append(parts, "neg")
			break
		}
	}
	for _, pos := range []string{"允许", "可以", "准许", "优先"} {
		if strings.Contains(lower, pos) {
			parts = append(parts, "pos")
			break
		}
	}
	sort.Strings(parts)
	return strings.Join(parts, "\x00")
}

func foldTokenSet(s string) map[string]bool {
	set := map[string]bool{}
	for _, tok := range strings.FieldsFunc(strings.ToLower(s), func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) }) {
		if hasHanText(tok) {
			for _, part := range chineseBigrams(tok) {
				set[part] = true
			}
			continue
		}
		if len([]rune(tok)) <= 1 {
			continue
		}
		set[tok] = true
	}
	return set
}

func chineseBigrams(s string) []string {
	r := []rune(s)
	if len(r) < 2 {
		if len(r) == 1 {
			return []string{s}
		}
		return nil
	}
	out := make([]string, 0, len(r)-1)
	for i := 0; i+1 < len(r); i++ {
		out = append(out, string(r[i:i+2]))
	}
	return out
}

func jaccard(a, b map[string]bool) float64 {
	if len(a) == 0 || len(b) == 0 {
		return 0
	}
	inter := 0
	for k := range a {
		if b[k] {
			inter++
		}
	}
	union := len(a) + len(b) - inter
	if union == 0 {
		return 0
	}
	return float64(inter) / float64(union)
}

func literals(s string) []string {
	out := []string{}
	runes := []rune(strings.ToLower(s))
	for i := 0; i < len(runes); {
		r := runes[i]
		switch {
		case isASCIIDigitRune(r):
			start := i
			for i < len(runes) && (isASCIIDigitRune(runes[i]) || runes[i] == '.' || runes[i] == '-') {
				i++
			}
			if lit := strings.TrimRight(string(runes[start:i]), ".-"); lit != "" {
				out = append(out, lit)
			}
		case isASCIILetterRune(r) || r == '-' || r == '/' || r == '\\':
			start := i
			for i < len(runes) && (isASCIIWordRune(runes[i]) || runes[i] == '-' || runes[i] == '/' || runes[i] == '\\' || runes[i] == '.') {
				i++
			}
			if lit := strings.TrimRight(string(runes[start:i]), ".-"); lit != "" {
				out = append(out, lit)
			}
		default:
			i++
		}
	}
	return out
}

func looksLikePunctuationOnly(q string) bool {
	for _, r := range q {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			return false
		}
	}
	return true
}
