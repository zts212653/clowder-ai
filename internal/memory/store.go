package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"github.com/google/uuid"
	_ "modernc.org/sqlite"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

type Store struct {
	db  *sql.DB
	mu  sync.Mutex
	now func() time.Time
}

func openStore(dir string) (*Store, error) {
	if strings.TrimSpace(dir) == "" {
		return nil, ErrInvalid
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(abs, 0o700); err != nil {
		return nil, err
	}
	slash := filepath.ToSlash(filepath.Join(abs, "memory.db"))
	if !strings.HasPrefix(slash, "/") {
		slash = "/" + slash
	}
	db, err := sql.Open("sqlite", "file:"+slash+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)&_pragma=synchronous(NORMAL)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	if err := migrate(db); err != nil {
		_ = db.Close()
		return nil, err
	}
	return &Store{db: db, now: time.Now}, nil
}
func (s *Store) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}
func (s *Store) write(ctx context.Context, fn func(*sql.Tx) error) error {
	if s == nil {
		return sql.ErrConnDone
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}

type querier interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

// rowQuerier is the subset needed by config reading, satisfied by both *sql.DB and *sql.Tx.
type rowQuerier interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func queryMemories(ctx context.Context, q querier, sql string, args ...any) ([]Memory, error) {
	rows, err := q.QueryContext(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Memory{}
	for rows.Next() {
		var b []byte
		var m Memory
		if err := rows.Scan(&b); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(b, &m); err != nil {
			return nil, err
		}
		hydrate(&m)
		out = append(out, m)
	}
	return out, rows.Err()
}
func normalizeConfig(c Config, strict bool) (Config, error) {
	c.AgentID = strings.TrimSpace(c.AgentID)
	if c.DreamIntervalMinutes == 0 {
		c.DreamIntervalMinutes = 60
	}
	if c.DreamIntervalMinutes < 1 || c.DreamIntervalMinutes > 1440 || len(c.AgentID) > 128 || !safe(c.AgentID) || strings.IndexFunc(c.AgentID, unicode.IsControl) >= 0 {
		if strict {
			return Config{}, ErrInvalid
		}
		return Config{DreamIntervalMinutes: 60}, nil
	}
	if c.AgentID == "" {
		if strict && (c.Enabled || c.DreamEnabled) {
			return Config{}, ErrAgentRequired
		}
		c.Enabled, c.DreamEnabled = false, false
	}
	return c, nil
}

// readConfigFrom loads the current config through the given row querier so both the
// standalone store and an in-flight write transaction share one parsing/normalizing contract.
func readConfigFrom(ctx context.Context, q rowQuerier) (Config, error) {
	var raw string
	err := q.QueryRowContext(ctx, "SELECT value FROM settings WHERE key='config'").Scan(&raw)
	if err == sql.ErrNoRows {
		return DefaultConfig(), nil
	}
	if err != nil {
		return DefaultConfig(), err
	}
	var c Config
	if json.Unmarshal([]byte(raw), &c) != nil {
		return DefaultConfig(), nil
	}
	return normalizeConfig(c, false)
}

func (s *Store) config(ctx context.Context) (Config, error) {
	return readConfigFrom(ctx, s.db)
}
func (s *Store) setConfig(ctx context.Context, c Config) (Config, error) {
	c, err := normalizeConfig(c, true)
	if err != nil {
		return Config{}, err
	}
	b, err := json.Marshal(c)
	if err != nil {
		return Config{}, err
	}
	return c, s.write(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, "INSERT OR REPLACE INTO settings(key,value) VALUES('config',?)", string(b))
		return err
	})
}
func hydrate(m *Memory) {
	if m.Scope == ScopeProject {
		m.Owner = cleanProject(m.Owner)
	}
	m.ProjectID, m.AgentID = scopeIDs(m.Scope, m.Owner)
}
func loadMemory(ctx context.Context, tx *sql.Tx, id string) (Memory, error) {
	var data string
	if err := tx.QueryRowContext(ctx, "SELECT payload FROM memories WHERE id=?", id).Scan(&data); err != nil {
		return Memory{}, err
	}
	var m Memory
	err := json.Unmarshal([]byte(data), &m)
	hydrate(&m)
	return m, err
}
func (s *Store) put(ctx context.Context, tx *sql.Tx, m *Memory) error {
	m.Version++
	if m.Updated == 0 {
		m.Updated = s.now().UnixMilli()
	}
	hydrate(m)
	data, err := json.Marshal(m)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO memories(id,scope,owner,kind,text,fingerprint,archived,updated,version,payload) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET scope=excluded.scope,owner=excluded.owner,kind=excluded.kind,text=excluded.text,fingerprint=excluded.fingerprint,archived=excluded.archived,updated=excluded.updated,version=excluded.version,payload=excluded.payload`, m.ID, m.Scope, m.Owner, m.Kind, m.Text, fingerprint(m.Text), m.Archived, m.Updated, m.Version, string(data))
	return err
}
func forgottenFence(ctx context.Context, tx *sql.Tx, scope, owner, text string) (bool, error) {
	var n int
	err := tx.QueryRowContext(ctx, "SELECT count(*) FROM memories WHERE scope=? AND owner=? AND archived='forgotten' AND (text=? OR fingerprint=?)", scope, owner, text, fingerprint(text)).Scan(&n)
	return n > 0, err
}
func (s *Store) saveTx(ctx context.Context, tx *sql.Tx, a Actor, m Memory, extracted bool) (Memory, error) {
	m.Text, m.Key = strings.TrimSpace(m.Text), strings.TrimSpace(m.Key)
	if m.Kind == "" {
		m.Kind = KindFact
	}
	if m.Text == "" || len(m.Text) > 4096 || len(m.Key) > 160 || !safe(m.Text) || !safe(m.Key) || !validKind(m.Kind) || (m.Scope != "" && !validScope(m.Scope)) {
		return Memory{}, ErrInvalid
	}
	if m.Scope == "" {
		switch {
		case a.Project == "" && a.Agent == "", m.Kind == KindProfile, m.Kind == KindPreference, m.Kind == KindRule:
			m.Scope = ScopeGlobal
		case a.Project == "":
			m.Scope = ScopeAgent
		default:
			m.Scope = ScopeProject
		}
	}
	owner, err := ownerFor(a, m.Scope)
	if err != nil {
		return Memory{}, err
	}
	m.Owner = owner
	if extracted && m.Scope == ScopeGlobal && (a.Project != "" || a.Agent != "") {
		// Older extractions used the project or, for unbound topics, the agent.
		sourceScope, sourceOwner := ScopeAgent, a.Agent
		if a.Project != "" {
			sourceScope, sourceOwner = ScopeProject, a.Project
		}
		blocked, err := forgottenFence(ctx, tx, sourceScope, sourceOwner, m.Text)
		if err != nil {
			return Memory{}, err
		}
		if blocked {
			return Memory{}, ErrInvalid
		}
	}
	if extracted || m.Scope != ScopeGlobal {
		blocked, err := forgottenFence(ctx, tx, m.Scope, m.Owner, m.Text)
		if err != nil {
			return Memory{}, err
		}
		if blocked {
			return Memory{}, ErrInvalid
		}
	}
	fp := fingerprint(m.Text)
	olds, err := queryMemories(ctx, tx, "SELECT payload FROM memories WHERE scope=? AND owner=? AND kind=? AND fingerprint=? AND archived=''", m.Scope, m.Owner, m.Kind, fp)
	if err != nil {
		return Memory{}, err
	}
	if len(olds) > 0 {
		old := olds[0]
		if old.Key == "" {
			old.Key = m.Key
		}
		old.Updated = s.now().UnixMilli()
		return old, s.put(ctx, tx, &old)
	}
	// A differing text under the same stable key is kept as a second active row.
	// Overwriting/archiving the older row (and writing a correction history entry)
	// is deferred to the user-reviewed merge draft flow; only exact-text dedup above
	// collapses rows here.
	m.ID, m.Updated = uuid.NewString(), s.now().UnixMilli()
	return m, s.put(ctx, tx, &m)
}
func (s *Store) Save(ctx context.Context, a Actor, in Input) (Memory, error) {
	a, err := normalizeActor(a)
	if err != nil {
		return Memory{}, err
	}
	var out Memory
	err = s.write(ctx, func(tx *sql.Tx) error {
		var e error
		out, e = s.saveTx(ctx, tx, a, Memory{Scope: in.Scope, Kind: in.Kind, Text: in.Text, Key: in.Key}, false)
		return e
	})
	return out, err
}
func (s *Store) Forget(ctx context.Context, a Actor, id string) error {
	a, err := normalizeActor(a)
	if err != nil {
		return err
	}
	return s.write(ctx, func(tx *sql.Tx) error {
		m, err := loadMemory(ctx, tx, id)
		if err != nil || m.Archived != "" {
			return ErrDenied
		}
		if owner, err := ownerFor(a, m.Scope); err != nil || owner != m.Owner {
			return ErrDenied
		}
		m.Archived, m.Updated = "forgotten", s.now().UnixMilli()
		return s.put(ctx, tx, &m)
	})
}
func (s *Store) UpdateItem(ctx context.Context, id, text, kind string) error {
	return s.write(ctx, func(tx *sql.Tx) error {
		m, err := loadMemory(ctx, tx, id)
		if err == sql.ErrNoRows || (err == nil && m.Archived != "") {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		text, kind = strings.TrimSpace(text), strings.TrimSpace(kind)
		if kind == "" {
			kind = m.Kind
		}
		if text == "" || len(text) > 4096 || !safe(text) || !validKind(kind) {
			return ErrInvalid
		}
		m.Text, m.Kind, m.Updated = text, kind, s.now().UnixMilli()
		return s.put(ctx, tx, &m)
	})
}
func (s *Store) DeleteItem(ctx context.Context, id string) error {
	return s.write(ctx, func(tx *sql.Tx) error {
		m, err := loadMemory(ctx, tx, id)
		if err == sql.ErrNoRows {
			return ErrNotFound
		}
		if err != nil || m.Archived == "forgotten" {
			return err
		}
		m.Archived, m.Updated = "forgotten", s.now().UnixMilli()
		return s.put(ctx, tx, &m)
	})
}
func visibleCond(a Actor, q Query) (string, []any) {
	vis, args := []string{"m.scope='global'"}, []any{}
	if a.Project != "" {
		vis, args = append(vis, "(m.scope='project' AND m.owner=?)"), append(args, a.Project)
	}
	if a.Agent != "" {
		vis, args = append(vis, "(m.scope='agent' AND m.owner=?)"), append(args, a.Agent)
	}
	cond := "(" + strings.Join(vis, " OR ") + ") AND m.archived=''"
	if q.Scope != "" && q.Scope != "all" {
		cond, args = cond+" AND m.scope=?", append(args, q.Scope)
	}
	if q.Kind != "" {
		cond, args = cond+" AND m.kind=?", append(args, q.Kind)
	}
	return cond, args
}

// Search parses the query in memory and leaves stored data untouched. Every
// visible hit is ranked before LIMIT, so newer weak matches cannot push out
// an exact answer.
type searchSegment struct {
	han     bool
	terms   []string // Han: rune bigrams (or the single rune)
	tokens  []string // word: unicode61 tokens for the FTS5 phrase
	raw     string   // word: lowercased literal
	literal bool     // word: require the hyphen/dotted literal with ASCII boundaries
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
			return r != '-' && !unicode.IsLetter(r) && !unicode.IsDigit(r)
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

func wordTokens(raw string) []string {
	return strings.FieldsFunc(raw, func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) })
}

func ftsPhrase(tokens []string) string {
	return `"` + strings.Join(tokens, " ") + `"`
}

func isTokenRune(r rune) bool { return unicode.IsLetter(r) || unicode.IsDigit(r) }

func isASCIIAlnum(b byte) bool {
	return (b >= '0' && b <= '9') || (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

// phraseInText reports whether tokens occur consecutively as whole tokens.
func phraseInText(text string, tokens []string) bool {
	if len(tokens) == 0 {
		return false
	}
	next := 0
	for i := 0; i < len(text); {
		r, size := utf8.DecodeRuneInString(text[i:])
		if !isTokenRune(r) {
			i += size
			continue
		}
		j := i
		for j < len(text) {
			r2, s2 := utf8.DecodeRuneInString(text[j:])
			if !isTokenRune(r2) {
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

// literalInText reports whether lit occurs in text with ASCII alphanumeric
// boundaries, so UTF-8 does not match UTF-80 and --effort does not match a
// bare effort.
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
		leftOK := start == 0 || !isASCIIAlnum(text[start-1])
		rightOK := end >= len(text) || !isASCIIAlnum(text[end])
		if leftOK && rightOK {
			return true
		}
		from = start + 1
	}
	return false
}

type searchHit struct {
	rowid   int64
	updated int64
	text    string
	key     string
	payload string
	full    bool
	score   float64
}

// hit returns whether the whole query appears intact and the matched-unit
// score: one per matched word segment, or the matched-bigram fraction of a
// Han segment (a long Han run only counts when at least two distinct bigrams
// match, so one coincidental bigram cannot pull in unrelated memories).
func (p searchPlan) hit(text, key string) (bool, float64) {
	lt, lk := strings.ToLower(text), strings.ToLower(key)
	full := strings.Contains(lt, p.lowered) || (lk != "" && strings.Contains(lk, p.lowered))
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
		if (lk != "" && strings.Contains(lk, seg.raw)) || phraseInText(lt, seg.tokens) {
			score++
		}
	}
	return full, score
}

// searchQuerySQL recalls a superset of matches: an FTS-driven arm for ASCII
// words and a forced table-scan arm for Han bigrams and stable-key matches.
// Exact thresholds and literal boundaries are applied in Go by searchPlan.hit.
func searchQuerySQL(a Actor, q Query, plan searchPlan) (string, []any) {
	cond, args := visibleCond(a, q)
	phrases := make([]string, 0, len(plan.segments))
	textTerms := make([]string, 0, 32)
	keyTerms := make([]string, 0, 32)
	for _, seg := range plan.segments {
		if seg.han {
			for _, term := range seg.terms {
				textTerms = append(textTerms, term)
				keyTerms = append(keyTerms, term)
			}
			continue
		}
		phrases = append(phrases, ftsPhrase(seg.tokens))
		keyTerms = append(keyTerms, seg.raw)
	}
	fallback, fallbackArgs := searchFallbackClause(textTerms, keyTerms)
	const cols = "SELECT m.rowid, m.updated, m.text, coalesce(json_extract(m.payload,'$.key'),''), m.payload FROM memories m"
	scanArm := cols + " NOT INDEXED WHERE " + cond + " AND " + fallback
	scanArgs := append(append([]any{}, args...), fallbackArgs...)
	if len(phrases) == 0 {
		return scanArm, scanArgs
	}
	ftsArm := cols + " JOIN (SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?) f ON f.rowid=m.rowid WHERE " + cond
	ftsArgs := append([]any{strings.Join(phrases, " OR ")}, args...)
	return ftsArm + " UNION " + scanArm, append(ftsArgs, scanArgs...)
}

func searchFallbackClause(textTerms, keyTerms []string) (string, []any) {
	args := make([]any, 0, len(textTerms)+len(keyTerms))
	parts := make([]string, 0, 2)
	if len(textTerms) > 0 {
		or := make([]string, len(textTerms))
		for i, term := range textTerms {
			or[i] = "instr(m.text,?)>0"
			args = append(args, term)
		}
		parts = append(parts, "("+strings.Join(or, " OR ")+")")
	}
	if len(keyTerms) > 0 {
		or := make([]string, len(keyTerms))
		for i, term := range keyTerms {
			or[i] = "instr(lower(json_extract(m.payload,'$.key')),?)>0"
			args = append(args, term)
		}
		parts = append(parts, `(instr(m.payload,'"key"')>0 AND (`+strings.Join(or, " OR ")+"))")
	}
	return "(" + strings.Join(parts, " OR ") + ")", args
}

func (s *Store) searchByPlan(ctx context.Context, a Actor, q Query, plan searchPlan) ([]Memory, error) {
	query, args := searchQuerySQL(a, q, plan)
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	hits := make([]searchHit, 0, 16)
	for rows.Next() {
		var h searchHit
		if err := rows.Scan(&h.rowid, &h.updated, &h.text, &h.key, &h.payload); err != nil {
			return nil, err
		}
		h.full, h.score = plan.hit(h.text, h.key)
		if h.score <= 0 {
			continue
		}
		hits = append(hits, h)
	}
	if err := rows.Err(); err != nil {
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
	out := make([]Memory, 0, len(hits))
	for _, h := range hits {
		var m Memory
		if err := json.Unmarshal([]byte(h.payload), &m); err != nil {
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
		return []Memory{}, nil
	}
	return s.searchByPlan(ctx, a, q, plan)
}
func views(mems []Memory) []ItemView {
	out := make([]ItemView, 0, len(mems))
	for _, m := range mems {
		out = append(out, viewOf(m))
	}
	return out
}
func (s *Store) ListItems(ctx context.Context, q, scope string) ([]ItemView, error) {
	if s == nil {
		return nil, sql.ErrConnDone
	}
	q, scope = strings.TrimSpace(q), strings.TrimSpace(scope)
	if scope == "all" {
		scope = ""
	}
	if (scope != "" && !validScope(scope)) || len(q) > 8192 {
		return nil, ErrInvalid
	}
	cond, args := "m.archived=''", []any{}
	if scope != "" {
		cond, args = cond+" AND m.scope=?", append(args, scope)
	}
	for _, term := range strings.Fields(q) {
		cond += " AND (instr(lower(m.text),lower(?))>0 OR instr(lower(coalesce(json_extract(m.payload,'$.key'),'')),lower(?))>0)"
		args = append(args, term, term)
	}
	mems, err := queryMemories(ctx, s.db, "SELECT m.payload FROM memories m WHERE "+cond+" ORDER BY m.updated DESC,m.rowid DESC LIMIT 500", args...)
	return views(mems), err
}
func (s *Store) ListVisibleItems(ctx context.Context, q, scope string, a Actor) ([]ItemView, error) {
	mems, err := s.Search(ctx, a, Query{Query: q, Scope: scope, Limit: 50})
	if err != nil {
		return nil, err
	}
	return views(mems), nil
}

func (s *Store) recordDream(ctx context.Context, tx *sql.Tx, scope, owner, reason, summary string, changes []dreamChange) (DreamRunView, error) {
	id, at := uuid.NewString(), s.now().UnixMilli()
	b, err := json.Marshal(changes)
	if err != nil {
		return DreamRunView{}, err
	}
	if _, err := tx.ExecContext(ctx, "INSERT INTO dream_runs(id,scope,owner,at,reason,summary,changes,rolled_back) VALUES(?,?,?,?,?,?,?,0)", id, scope, owner, at, reason, summary, string(b)); err != nil {
		return DreamRunView{}, err
	}
	return DreamRunView{
		ID:          id,
		CreatedAt:   nowRFC3339(at),
		Summary:     summary,
		Reason:      reason,
		Scope:       scope,
		Owner:       owner,
		ChangeCount: len(changes),
	}, nil
}
func (s *Store) RollbackDream(ctx context.Context, id string) (DreamRollbackResult, error) {
	var res DreamRollbackResult
	err := s.write(ctx, func(tx *sql.Tx) error {
		var raw string
		err := tx.QueryRowContext(ctx, "SELECT changes FROM dream_runs WHERE id=? AND rolled_back=0", id).Scan(&raw)
		if err == sql.ErrNoRows {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		var changes []dreamChange
		if err := json.Unmarshal([]byte(raw), &changes); err != nil {
			return err
		}
		for _, ch := range changes {
			cur, err := loadMemory(ctx, tx, ch.After.ID)
			if err == sql.ErrNoRows || (err == nil && (cur.Archived == "forgotten" || ch.Before.Archived == "forgotten")) {
				res.Skipped++
				continue
			}
			if err != nil {
				return err
			}
			if ch.Before.Archived == "" {
				blocked, err := forgottenFence(ctx, tx, ch.Before.Scope, ch.Before.Owner, ch.Before.Text)
				if err != nil {
					return err
				}
				if blocked {
					res.Skipped++
					continue
				}
			}
			restored := ch.Before
			restored.Version, restored.Updated = cur.Version, s.now().UnixMilli()
			if err := s.put(ctx, tx, &restored); err != nil {
				return err
			}
			res.Restored++
		}
		if _, err = tx.ExecContext(ctx, "UPDATE dream_runs SET rolled_back=1 WHERE id=?", id); err != nil {
			return err
		}
		res.RolledBack = true
		return nil
	})
	return res, err
}
