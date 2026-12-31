package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/meow-club/clowder-ai-air/internal/sqliteutil"
	_ "github.com/meow-club/clowder-ai-air/internal/sqliteutil/unicodelower"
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
	db, err := sqliteutil.OpenWAL("file:"+slash, "_pragma=foreign_keys(ON)&_pragma=synchronous(NORMAL)")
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
		prev, err := readConfigFrom(ctx, tx)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "INSERT OR REPLACE INTO settings(key,value) VALUES('config',?)", string(b)); err != nil {
			return err
		}
		if c.DreamEnabled && !prev.DreamEnabled {
			return saveDreamAnchor(ctx, tx, s.now().UnixMilli())
		}
		return nil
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

// nextActiveUpdated returns a timestamp that keeps active writes ahead of
// dream_watermark even under frozen or coarse clocks. New inserts rely on their
// strictly increasing rowid when now equals the watermark, while in-place edits
// bump strictly above the floor.
func (s *Store) nextActiveUpdated(ctx context.Context, tx *sql.Tx, inPlace bool) (int64, error) {
	now := s.now().UnixMilli()
	var maxActive int64
	if err := tx.QueryRowContext(ctx, "SELECT COALESCE(MAX(updated),0) FROM memories WHERE archived=''").Scan(&maxActive); err != nil {
		return 0, err
	}
	wm, err := loadDreamWatermark(ctx, tx)
	if err != nil {
		return 0, err
	}
	floor := max(maxActive, wm.Updated)
	if inPlace {
		if now <= floor {
			return floor + 1, nil
		}
		return now, nil
	}
	if now < floor {
		return floor, nil
	}
	return now, nil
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
func isForgottenForActor(ctx context.Context, tx *sql.Tx, a Actor, scope, owner, text string, checkSource bool) (bool, error) {
	if checkSource && scope == ScopeGlobal && (a.Project != "" || a.Agent != "") {
		// Older extractions used the project or, for unbound topics, the agent.
		sourceScope, sourceOwner := ScopeAgent, a.Agent
		if a.Project != "" {
			sourceScope, sourceOwner = ScopeProject, a.Project
		}
		blocked, err := forgottenFence(ctx, tx, sourceScope, sourceOwner, text)
		if err != nil || blocked {
			return blocked, err
		}
	}
	if checkSource || scope != ScopeGlobal {
		return forgottenFence(ctx, tx, scope, owner, text)
	}
	return false, nil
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
	blocked, err := isForgottenForActor(ctx, tx, a, m.Scope, m.Owner, m.Text, extracted)
	if err != nil {
		return Memory{}, err
	}
	if blocked {
		return Memory{}, ErrInvalid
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
		updated, err := s.nextActiveUpdated(ctx, tx, true)
		if err != nil {
			return Memory{}, err
		}
		old.Updated = updated
		return old, s.put(ctx, tx, &old)
	}
	// A differing text under the same stable key is kept as a second active row.
	// Overwriting/archiving the older row is handled by context-aware extraction
	// updates or dream consolidation; only exact-text dedup collapses rows here.
	updated, err := s.nextActiveUpdated(ctx, tx, false)
	if err != nil {
		return Memory{}, err
	}
	m.ID, m.Updated = uuid.NewString(), updated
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
		updated, err := s.nextActiveUpdated(ctx, tx, true)
		if err != nil {
			return err
		}
		m.Text, m.Kind, m.Updated = text, kind, updated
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
func views(mems []Memory) []ItemView {
	out := make([]ItemView, 0, len(mems))
	for _, m := range mems {
		out = append(out, viewOf(m))
	}
	return out
}
func (s *Store) ListItems(ctx context.Context, q, scope string) ([]ItemView, error) {
	return s.listItems(ctx, q, scope, "")
}
func (s *Store) ListArchived(ctx context.Context, q, scope string) ([]ItemView, error) {
	return s.listItems(ctx, q, scope, "archived")
}
func (s *Store) listItems(ctx context.Context, q, scope, state string) ([]ItemView, error) {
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
	var cond strings.Builder
	cond.WriteString("m.archived=?")
	args := []any{state}
	if scope != "" {
		cond.WriteString(" AND m.scope=?")
		args = append(args, scope)
	}
	for _, term := range strings.Fields(q) {
		lt := strings.ToLower(term)
		cond.WriteString(" AND (instr(unicode_lower(m.text),?)>0 OR instr(unicode_lower(coalesce(json_extract(m.payload,'$.key'),'')),?)>0)")
		args = append(args, lt, lt)
	}
	mems, err := queryMemories(ctx, s.db, "SELECT m.payload FROM memories m WHERE "+cond.String()+" ORDER BY m.updated DESC,m.rowid DESC LIMIT 500", args...)
	return views(mems), err
}
func (s *Store) ListVisibleItems(ctx context.Context, q, scope string, a Actor) ([]ItemView, error) {
	mems, err := s.Search(ctx, a, Query{Query: q, Scope: scope, Limit: 50})
	if err != nil {
		return nil, err
	}
	return views(mems), nil
}

const dreamLogKeepLimit = 100

func (s *Store) recordDream(ctx context.Context, tx *sql.Tx, scope, owner, reason, summary string, changes []dreamChange) (DreamRunView, error) {
	id, at := uuid.NewString(), s.now().UnixMilli()
	b, err := json.Marshal(changes)
	if err != nil {
		return DreamRunView{}, err
	}
	if _, err := tx.ExecContext(ctx, "INSERT INTO dream_runs(id,scope,owner,at,reason,summary,changes,rolled_back) VALUES(?,?,?,?,?,?,?,0)", id, scope, owner, at, reason, summary, string(b)); err != nil {
		return DreamRunView{}, err
	}
	if err := capDreamRunsTx(ctx, tx); err != nil {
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
			if !ch.matchesVersion(cur.Version) {
				res.Skipped++
				continue
			}
			if ch.Action == "merge" && ch.After.Text != "" {
				blocked, err := forgottenFence(ctx, tx, ch.After.Scope, ch.After.Owner, ch.After.Text)
				if err != nil {
					return err
				}
				if blocked {
					res.Skipped++
					continue
				}
			}
			if ch.Action == "merged" && ch.Related != nil {
				rel, relErr := loadMemory(ctx, tx, ch.Related.ID)
				if relErr != nil && !errors.Is(relErr, sql.ErrNoRows) {
					return relErr
				}
				if (relErr == nil && rel.Archived == "forgotten") || ch.Related.Archived == "forgotten" {
					res.Skipped++
					continue
				}
				blocked, err := forgottenFence(ctx, tx, ch.Related.Scope, ch.Related.Owner, ch.Related.Text)
				if err != nil {
					return err
				}
				if blocked {
					res.Skipped++
					continue
				}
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
			hydrate(&restored)
			restored.Version = cur.Version
			if restored.Archived == "" {
				updated, err := s.nextActiveUpdated(ctx, tx, true)
				if err != nil {
					return err
				}
				restored.Updated = updated
			} else {
				restored.Updated = s.now().UnixMilli()
			}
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

// GetVisible returns one active memory visible to actor by ID.
func (s *Store) GetVisible(ctx context.Context, a Actor, id string) (Memory, error) {
	if s == nil {
		return Memory{}, sql.ErrConnDone
	}
	a, err := normalizeActor(a)
	if err != nil {
		return Memory{}, err
	}
	cond, args := visibleCond(a, Query{})
	var data string
	err = s.db.QueryRowContext(ctx, "SELECT m.payload FROM memories m WHERE m.id=? AND "+cond,
		append([]any{strings.TrimSpace(id)}, args...)...).Scan(&data)
	if err == sql.ErrNoRows {
		return Memory{}, ErrNotFound
	}
	if err != nil {
		return Memory{}, err
	}
	var m Memory
	if err := json.Unmarshal([]byte(data), &m); err != nil {
		return Memory{}, err
	}
	hydrate(&m)
	return m, nil
}
