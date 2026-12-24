package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"github.com/google/uuid"
	_ "modernc.org/sqlite"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"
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
func queryTokens(query string) []string {
	seen := map[string]bool{}
	tokens := make([]string, 0, 32)
	for _, tok := range tokenize(query) {
		if len(tokens) >= 32 {
			break
		}
		if seen[tok] {
			continue
		}
		seen[tok] = true
		tokens = append(tokens, tok)
	}
	return tokens
}
func hasHan(s string) bool {
	return strings.IndexFunc(s, func(r rune) bool { return unicode.Is(unicode.Han, r) }) >= 0
}
func ftsQuery(tokens []string) string {
	parts := make([]string, 0, len(tokens))
	for _, tok := range tokens {
		parts = append(parts, `"`+strings.ReplaceAll(tok, `"`, `""`)+`"`)
	}
	return strings.Join(parts, " OR ")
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
	cond, args := visibleCond(a, q)
	order := " ORDER BY m.updated DESC,m.rowid DESC"
	if q.Query != "" {
		lower := strings.ToLower(q.Query)
		tokens := queryTokens(q.Query)
		match := []string{"instr(lower(m.text),?)>0", "instr(lower(coalesce(json_extract(m.payload,'$.key'),'')),?)>0"}
		matchArgs := []any{lower, lower}
		if fts := ftsQuery(tokens); fts != "" {
			match = append([]string{"m.rowid IN (SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?)"}, match...)
			matchArgs = append([]any{fts}, matchArgs...)
		}
		for _, tok := range tokens {
			if hasHan(tok) {
				match = append(match, "instr(lower(m.text),?)>0")
				matchArgs = append(matchArgs, tok)
			}
		}
		cond += " AND (" + strings.Join(match, " OR ") + ")"
		args = append(args, matchArgs...)
		if len(tokens) > 0 {
			termHits := make([]string, 0, len(tokens))
			orderArgs := make([]any, 0, len(tokens)+1)
			orderArgs = append(orderArgs, lower)
			for _, tok := range tokens {
				termHits = append(termHits, "(instr(lower(m.text),?)>0)")
				orderArgs = append(orderArgs, tok)
			}
			order = " ORDER BY (instr(lower(m.text),?)>0) DESC,(" + strings.Join(termHits, "+") + ") DESC,m.updated DESC,m.rowid DESC"
			args = append(args, orderArgs...)
		}
	}
	return queryMemories(ctx, s.db, "SELECT m.payload FROM memories m WHERE "+cond+order+" LIMIT ?", append(args, q.Limit)...)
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
