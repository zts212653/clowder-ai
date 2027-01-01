package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/sqliteutil"
)

// Search parses the query in memory and leaves stored data untouched. Every
// visible hit is ranked before LIMIT, so newer weak matches cannot push out
// an exact answer.
type searchSegment struct {
	han     bool
	terms   []string // Han: rune bigrams (or the single rune)
	tokens  []string // word: Unicode word tokens for the FTS5 phrase
	raw     string   // word: lowercased literal
	literal bool     // word: require the hyphen/dotted literal with word boundaries
}

type searchPlan struct {
	lowered  string
	segments []searchSegment
}

func parseSearchPlan(query string) searchPlan {
	lower := strings.ToLower(strings.TrimSpace(query))
	plan := searchPlan{lowered: lower}
	runes := []rune(lower)
	hanTerms := map[string]bool{}
	seen := map[string]bool{}
	for i := 0; i < len(runes); {
		r := runes[i]
		if unicode.IsSpace(r) {
			i++
			continue
		}
		if unicode.Is(unicode.Han, r) {
			start := i
			for i < len(runes) && unicode.Is(unicode.Han, runes[i]) {
				i++
			}
			run := string(runes[start:i])
			if seen["h:"+run] {
				continue
			}
			seen["h:"+run] = true
			seg := searchSegment{han: true}
			if len(runes[start:i]) == 1 {
				if !hanTerms[run] && len(hanTerms) < 32 {
					hanTerms[run] = true
					seg.terms = []string{run}
				}
			} else {
				segSeen := map[string]bool{}
				for j := start; j+1 < i; j++ {
					bg := string(runes[j : j+2])
					if segSeen[bg] || hanTerms[bg] || len(hanTerms) >= 32 {
						continue
					}
					segSeen[bg], hanTerms[bg] = true, true
					seg.terms = append(seg.terms, bg)
				}
			}
			if len(seg.terms) > 0 {
				plan.segments = append(plan.segments, seg)
			}
			continue
		}
		start := i
		for i < len(runes) && !unicode.IsSpace(runes[i]) && !unicode.Is(unicode.Han, runes[i]) {
			i++
		}
		raw := strings.TrimFunc(string(runes[start:i]), func(r rune) bool {
			return r != '-' && !unicode.IsLetter(r) && !unicode.IsDigit(r) && !unicode.Is(unicode.Mn, r)
		})
		tokens := wordTokens(raw)
		if len(tokens) == 0 || len(plan.segments) >= 64 || seen["w:"+raw] {
			continue
		}
		seen["w:"+raw] = true
		plan.segments = append(plan.segments, searchSegment{
			tokens:  tokens,
			raw:     raw,
			literal: strings.ContainsAny(raw, "-."),
		})
	}
	return plan
}

// wordTokens splits a lowercased word into Unicode word tokens, matching the
// word boundary rules used for scoring and FTS5 unicode61 tokenization.
func wordTokens(raw string) []string {
	toks := strings.FieldsFunc(raw, func(r rune) bool { return !isWordRune(r) })
	return slices.DeleteFunc(toks, func(tok string) bool {
		return strings.IndexFunc(tok, func(r rune) bool { return unicode.IsLetter(r) || unicode.IsDigit(r) }) < 0
	})
}

func ftsPhrase(tokens []string) string {
	return `"` + strings.Join(tokens, " ") + `"`
}

// isWordRune reports whether r belongs to a space-delimited word token.
// Unspaced/agglutinative scripts (Han, Kana, Hangul, Southeast Asian) and
// modifier letters (e.g. 'ー', '々') stay outside word tokens so they act as
// boundaries and keep bigram/substring recall.
func isWordRune(r rune) bool {
	if r <= unicode.MaxASCII {
		return (r >= '0' && r <= '9') || (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z')
	}
	return (unicode.In(r, unicode.Lu, unicode.Ll, unicode.Lt, unicode.Lo, unicode.Nd, unicode.Mn)) &&
		!unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul, unicode.Thai, unicode.Lao, unicode.Khmer, unicode.Myanmar)
}

// phraseInText reports whether tokens occur consecutively as whole Unicode
// words. Han characters are separators, so 13860210 matches 已于13860210启用
// without matching 138602100 or 中文内的 project for pr.
func phraseInText(text string, tokens []string) bool {
	if len(tokens) == 0 {
		return false
	}
	next := 0
	for i := 0; i < len(text); {
		r, size := utf8.DecodeRuneInString(text[i:])
		if !isWordRune(r) {
			i += size
			continue
		}
		j := i + size
		for j < len(text) {
			r2, s2 := utf8.DecodeRuneInString(text[j:])
			if !isWordRune(r2) {
				break
			}
			j += s2
		}
		tok := text[i:j]
		i = j
		if tok == tokens[next] {
			next++
			if next == len(tokens) {
				return true
			}
			continue
		}
		next = 0
		if tok == tokens[0] {
			next = 1
			if next == len(tokens) {
				return true
			}
		}
	}
	return false
}

// literalInText reports whether lit occurs in text with Unicode word
// boundaries, so UTF-8 does not match UTF-80, --effort does not match a bare
// effort, and ber does not match über.
func literalInText(text, lit string) bool {
	if lit == "" {
		return false
	}
	for from := 0; from <= len(text)-len(lit); {
		idx := strings.Index(text[from:], lit)
		if idx < 0 {
			return false
		}
		start := from + idx
		end := start + len(lit)
		prev, _ := utf8.DecodeLastRuneInString(text[:start])
		next, _ := utf8.DecodeRuneInString(text[end:])
		if (start == 0 || !isWordRune(prev)) && (end >= len(text) || !isWordRune(next)) {
			return true
		}
		_, size := utf8.DecodeRuneInString(text[start:])
		from = start + max(size, 1)
	}
	return false
}

type searchHit struct {
	rowid   int64
	updated int64
	full    bool
	score   float64
}

// hit returns whether the whole query appears intact and the matched-unit
// score: one per matched word segment, or the matched-bigram fraction of a
// Han segment (a long Han run only counts when at least two distinct bigrams
// match, so one coincidental bigram cannot pull in unrelated memories).
func (p searchPlan) hit(text, key string) (bool, float64) {
	return p.hitLower(strings.ToLower(text), strings.ToLower(key))
}

func (p searchPlan) hitLower(lt, lk string) (bool, float64) {
	// Whole-query weighting reuses the same ASCII word boundaries as segment
	// matching, so GitHub project cannot claim a full hit for GitHub PR.
	full := literalInText(lt, p.lowered) || (lk != "" && literalInText(lk, p.lowered))
	score := 0.0
	for _, seg := range p.segments {
		if seg.han {
			matched := 0
			for _, term := range seg.terms {
				if strings.Contains(lt, term) || (lk != "" && strings.Contains(lk, term)) {
					matched++
				}
			}
			need := 1
			if len(seg.terms) >= 2 {
				need = 2
			}
			if matched < need {
				continue
			}
			score += float64(matched) / float64(len(seg.terms))
			continue
		}
		if seg.literal {
			if literalInText(lt, seg.raw) || (lk != "" && literalInText(lk, seg.raw)) {
				score++
			}
			continue
		}
		if phraseInText(lt, seg.tokens) || (lk != "" && phraseInText(lk, seg.tokens)) {
			score++
		}
	}
	return full, score
}

// searchQuerySQL recalls a superset of matches: an FTS-driven arm for ASCII
// words and a forced table-scan arm for Han bigrams, glued text and stable
// keys. Exact thresholds and word boundaries are applied in Go by searchPlan.hit.
func searchQuerySQL(a Actor, q Query, plan searchPlan) (string, []any) {
	cond, args := visibleCond(a, q)
	phrases := make([]string, 0, len(plan.segments))
	hanText := make([]string, 0, 32)
	wordText := make([]string, 0, 16)
	keyTerms := make([]string, 0, 32)
	for _, seg := range plan.segments {
		if seg.han {
			for _, term := range seg.terms {
				hanText = append(hanText, term)
				keyTerms = append(keyTerms, term)
			}
			continue
		}
		phrases = append(phrases, ftsPhrase(seg.tokens))
		wordText = append(wordText, seg.raw)
		keyTerms = append(keyTerms, seg.raw)
	}
	fallback, fallbackArgs := searchFallbackClause(hanText, wordText, keyTerms, sqliteutil.LowerFunc(q.Query))
	const cols = "SELECT m.rowid, m.text, coalesce(json_extract(m.payload,'$.key'),''), m.updated FROM memories m"
	scanArm := cols + " NOT INDEXED WHERE " + cond + " AND " + fallback
	scanArgs := append(append([]any{}, args...), fallbackArgs...)
	if len(phrases) == 0 {
		return scanArm, scanArgs
	}
	ftsArm := cols + " JOIN (SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?) f ON f.rowid=m.rowid WHERE " + cond
	ftsArgs := append([]any{strings.Join(phrases, " OR ")}, args...)
	return ftsArm + " UNION " + scanArm, append(ftsArgs, scanArgs...)
}

// likeContains turns a literal into a LIKE '%literal%' pattern, escaping the
// LIKE wildcards so query punctuation cannot widen the match.
func likeContains(term string) string {
	var b strings.Builder
	b.Grow(len(term) + 3)
	b.WriteByte('%')
	for _, r := range term {
		if r == '%' || r == '_' || r == '\\' {
			b.WriteByte('\\')
		}
		b.WriteRune(r)
	}
	b.WriteByte('%')
	return b.String()
}

func searchFallbackClause(hanText, wordText, keyTerms []string, lowerFn string) (string, []any) {
	args := make([]any, 0, len(hanText)+len(wordText)+len(keyTerms))
	parts := make([]string, 0, 3)
	if len(hanText) > 0 {
		or := make([]string, len(hanText))
		for i, term := range hanText {
			or[i] = "instr(m.text,?)>0"
			args = append(args, term)
		}
		parts = append(parts, "("+strings.Join(or, " OR ")+")")
	}
	if len(wordText) > 0 {
		or := make([]string, len(wordText))
		for i, term := range wordText {
			if lowerFn != "lower" {
				or[i] = "instr(" + lowerFn + "(m.text),?)>0"
				args = append(args, term)
			} else {
				// LIKE is ASCII case-insensitive without materializing lower(text)
				// for every row; Han bytes are unchanged by it.
				or[i] = `m.text LIKE ? ESCAPE '\'`
				args = append(args, likeContains(term))
			}
		}
		parts = append(parts, "("+strings.Join(or, " OR ")+")")
	}
	if len(keyTerms) > 0 {
		or := make([]string, len(keyTerms))
		for i, term := range keyTerms {
			or[i] = "instr(" + lowerFn + "(json_extract(m.payload,'$.key')),?)>0"
			args = append(args, term)
		}
		parts = append(parts, `(instr(m.payload,'"key"')>0 AND (`+strings.Join(or, " OR ")+"))")
	}
	return "(" + strings.Join(parts, " OR ") + ")", args
}

func (s *Store) searchByPlan(ctx context.Context, a Actor, q Query, plan searchPlan) ([]Memory, error) {
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	query, args := searchQuerySQL(a, q, plan)
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	hits := make([]searchHit, 0, 16)
	for rows.Next() {
		var h searchHit
		var text, key string
		if err := rows.Scan(&h.rowid, &text, &key, &h.updated); err != nil {
			_ = rows.Close()
			return nil, err
		}
		h.full, h.score = plan.hit(text, key)
		if h.score <= 0 {
			continue
		}
		hits = append(hits, h)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	slices.SortStableFunc(hits, func(a, b searchHit) int {
		switch {
		case a.full != b.full:
			if a.full {
				return -1
			}
			return 1
		case a.score != b.score:
			if a.score > b.score {
				return -1
			}
			return 1
		case a.updated != b.updated:
			if a.updated > b.updated {
				return -1
			}
			return 1
		case a.rowid != b.rowid:
			if a.rowid > b.rowid {
				return -1
			}
			return 1
		}
		return 0
	})
	if len(hits) > q.Limit {
		hits = hits[:q.Limit]
	}
	if len(hits) == 0 {
		return []Memory{}, nil
	}
	// Fetch payloads only for the final top-K rowids; the candidate scan and
	// UNION stay on lightweight columns.
	marks := make([]string, len(hits))
	idArgs := make([]any, len(hits))
	for i, h := range hits {
		marks[i] = "?"
		idArgs[i] = h.rowid
	}
	prows, err := tx.QueryContext(ctx, "SELECT rowid, payload FROM memories WHERE archived='' AND rowid IN ("+strings.Join(marks, ",")+")", idArgs...)
	if err != nil {
		return nil, err
	}
	defer prows.Close()
	payloads := make(map[int64]string, len(hits))
	for prows.Next() {
		var id int64
		var payload string
		if err := prows.Scan(&id, &payload); err != nil {
			return nil, err
		}
		payloads[id] = payload
	}
	if err := prows.Err(); err != nil {
		return nil, err
	}
	out := make([]Memory, 0, len(hits))
	for _, h := range hits {
		payload, ok := payloads[h.rowid]
		if !ok {
			continue // archived or removed between the candidate scan and payload fetch
		}
		var m Memory
		if err := json.Unmarshal([]byte(payload), &m); err != nil {
			return nil, err
		}
		hydrate(&m)
		out = append(out, m)
	}
	return out, nil
}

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
	plan := parseSearchPlan(q.Query)
	if len(plan.segments) == 0 {
		return s.searchExact(ctx, a, q)
	}
	return s.searchByPlan(ctx, a, q, plan)
}

// searchExact keeps the legacy exact-substring lookup for a non-empty query
// with neither Han bigrams nor ASCII word segments (e.g. Japanese kana or
// Korean text), so non-Han/non-ASCII phrasing does not regress to no results.
func (s *Store) searchExact(ctx context.Context, a Actor, q Query) ([]Memory, error) {
	cond, args := visibleCond(a, q)
	lower, fn := strings.ToLower(q.Query), sqliteutil.LowerFunc(q.Query)
	cond += " AND (instr(" + fn + "(m.text),?)>0 OR instr(" + fn + "(coalesce(json_extract(m.payload,'$.key'),'')),?)>0)"
	args = append(args, lower, lower)
	return queryMemories(ctx, s.db, "SELECT m.payload FROM memories m WHERE "+cond+" ORDER BY m.updated DESC,m.rowid DESC LIMIT ?", append(args, q.Limit)...)
}
