package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
)

// consolidate applies same-key, same-token and completer-proposed rules within one snapshot.
func consolidate(items []Memory, hints []proposal) []dreamChange {
	hint := map[[2]string]string{}
	for _, p := range hints {
		hint[[2]string{p.Older, p.Newer}] = p.Reason
	}
	edits := []dreamChange{}
	for i := 1; i < len(items); i++ {
		for k := 0; k < i; k++ {
			if items[k].Kind != items[i].Kind {
				continue
			}
			reason := hint[[2]string{items[i].ID, items[k].ID}]
			if items[i].Key != "" && items[i].Key == items[k].Key {
				reason = "superseded"
			} else if tokenKey(items[i].Text) == tokenKey(items[k].Text) {
				reason = "duplicate"
			}
			if reason != "" {
				after := items[i]
				after.Archived = reason
				related := items[k]
				edits = append(edits, dreamChange{Before: items[i], After: after, Related: &related, Action: reason})
				break
			}
		}
	}
	return edits
}
func dreamSummary(edits []dreamChange) string {
	dups, superseded := 0, 0
	for _, e := range edits {
		if e.Action == "duplicate" {
			dups++
		} else if e.Action == "superseded" {
			superseded++
		}
	}
	if dups == 0 && superseded == 0 {
		return "无需整理"
	}
	parts := []string{}
	if dups > 0 {
		parts = append(parts, fmt.Sprintf("去重合并 %d 条", dups))
	}
	if superseded > 0 {
		parts = append(parts, fmt.Sprintf("冲突消解 %d 条", superseded))
	}
	return strings.Join(parts, " · ")
}

// The model runs outside the transaction. Check both sides of all proposed
// pairs before applying any edits so a stale scope cannot partially commit.
func checkDreamSnapshot(ctx context.Context, tx *sql.Tx, edits []dreamChange) error {
	if len(edits) == 0 {
		return nil
	}
	versions := make(map[string]int64, len(edits))
	for _, edit := range edits {
		versions[edit.Before.ID] = edit.Before.Version
		if edit.Related != nil {
			versions[edit.Related.ID] = edit.Related.Version
		}
	}
	expected, err := json.Marshal(versions)
	if err != nil {
		return err
	}
	var matched int
	err = tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM json_each(?) AS expected
		JOIN memories AS m ON m.id = expected.key AND m.version = CAST(expected.value AS INTEGER)
		WHERE m.archived = ''`, string(expected)).Scan(&matched)
	if err != nil {
		return err
	}
	if matched != len(versions) {
		return ErrDreamConflict
	}
	return nil
}

func (s *Store) dreamTx(ctx context.Context, tx *sql.Tx, scope, owner, reason string, edits []dreamChange) (DreamRunView, error) {
	applied := make([]dreamChange, 0, len(edits))
	archivedIDs := make(map[string]bool, len(edits))
	for i := range edits {
		edit := edits[i]
		cur, err := loadMemory(ctx, tx, edit.Before.ID)
		if err == sql.ErrNoRows {
			continue
		}
		if err != nil {
			return DreamRunView{}, err
		}
		if cur.Archived != "" || (edit.Before.Version != 0 && cur.Version != edit.Before.Version) {
			continue
		}
		if edit.Related != nil {
			if archivedIDs[edit.Related.ID] {
				continue
			}
			relCur, err := loadMemory(ctx, tx, edit.Related.ID)
			if err == sql.ErrNoRows {
				continue
			}
			if err != nil {
				return DreamRunView{}, err
			}
			if relCur.Archived != "" || (edit.Related.Version != 0 && relCur.Version != edit.Related.Version) {
				continue
			}
		}
		edit.After.Version, edit.After.Updated = cur.Version, s.now().UnixMilli()
		if err := s.put(ctx, tx, &edit.After); err != nil {
			return DreamRunView{}, err
		}
		archivedIDs[edit.Before.ID] = true
		applied = append(applied, edit)
	}
	return s.recordDream(ctx, tx, scope, owner, reason, dreamSummary(applied), applied)
}
func (s *Store) loadScopeMemories(ctx context.Context, scope, owner string, limit int) ([]Memory, error) {
	return queryMemories(ctx, s.db, "SELECT payload FROM memories WHERE scope=? AND owner=? AND archived='' ORDER BY updated DESC,rowid DESC LIMIT ?", scope, owner, limit)
}

type scopeGroup struct {
	Scope, Owner string
	Count        int
	Updated      int64
}

func (s *Store) scopeGroups(ctx context.Context) ([]scopeGroup, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT scope,owner,COUNT(*),MAX(updated) FROM memories WHERE archived='' GROUP BY scope,owner ORDER BY MAX(updated) DESC,scope,owner")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []scopeGroup{}
	for rows.Next() {
		var g scopeGroup
		if err := rows.Scan(&g.Scope, &g.Owner, &g.Count, &g.Updated); err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, rows.Err()
}
func (s *Store) lastDreamAt(ctx context.Context, scope, owner string) (int64, error) {
	var at int64
	err := s.db.QueryRowContext(ctx, "SELECT COALESCE(MAX(at),0) FROM dream_runs WHERE scope=? AND owner=?", scope, owner).Scan(&at)
	return at, err
}
func scopeOf(a Actor) (scope, owner string) {
	scope, owner = ScopeAgent, a.Agent
	if a.Project != "" {
		scope, owner = ScopeProject, a.Project
	}
	return
}
