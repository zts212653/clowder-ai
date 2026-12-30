package memory

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/applog"
)

const (
	dreamMaxCandidates     = 128
	dreamMaxPromptRunes    = 24000
	dreamContextPlanLimit  = 16
	extractExistingMaxRows = 80
	extractExistingRunes   = 8000
	queryEdgeRuneLimit     = 120
	queryEdgeHalfRunes     = 60
	dreamAnchorKey         = "dream_last_at"
	dreamWatermarkKey      = "dream_watermark"
)

func loadDreamLastAt(ctx context.Context, q rowQuerier) (int64, error) {
	var anchor int64
	var raw string
	err := q.QueryRowContext(ctx, "SELECT value FROM settings WHERE key=?", dreamAnchorKey).Scan(&raw)
	if err == nil {
		if parsed, parseErr := strconv.ParseInt(strings.TrimSpace(raw), 10, 64); parseErr == nil && parsed > 0 {
			anchor = parsed
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return 0, fmt.Errorf("load dream anchor: %w", err)
	}
	var maxRun int64
	if err := q.QueryRowContext(ctx, "SELECT COALESCE(MAX(at),0) FROM dream_runs WHERE reason<>'correction'").Scan(&maxRun); err != nil {
		return 0, fmt.Errorf("load last dream run: %w", err)
	}
	return max(anchor, maxRun), nil
}

func saveDreamAnchor(ctx context.Context, tx *sql.Tx, at int64) error {
	_, err := tx.ExecContext(ctx, "INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)", dreamAnchorKey, strconv.FormatInt(at, 10))
	return err
}

type dreamWatermark struct {
	Updated int64 `json:"updated"`
	Rowid   int64 `json:"rowid"`
}

func (w dreamWatermark) after(other dreamWatermark) bool {
	return w.Updated > other.Updated || (w.Updated == other.Updated && w.Rowid > other.Rowid)
}

func loadDreamWatermark(ctx context.Context, q rowQuerier) (dreamWatermark, error) {
	var raw string
	err := q.QueryRowContext(ctx, "SELECT value FROM settings WHERE key=?", dreamWatermarkKey).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return dreamWatermark{}, nil
	}
	if err != nil {
		return dreamWatermark{}, fmt.Errorf("load dream watermark: %w", err)
	}
	var wm dreamWatermark
	if err := json.Unmarshal([]byte(raw), &wm); err != nil {
		return dreamWatermark{}, fmt.Errorf("parse dream watermark: %w", err)
	}
	return wm, nil
}

func saveDreamWatermark(ctx context.Context, tx *sql.Tx, wm dreamWatermark) error {
	b, err := json.Marshal(wm)
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)", dreamWatermarkKey, string(b)); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, "DELETE FROM settings WHERE key LIKE 'dream_cursor:%'")
	return err
}

func maxActiveWatermark(ctx context.Context, q rowQuerier) (int, dreamWatermark, error) {
	var count int
	var wm dreamWatermark
	err := q.QueryRowContext(ctx, "SELECT COUNT(*), COALESCE(MAX(updated),0), COALESCE(MAX(rowid),0) FROM memories WHERE archived=''").Scan(&count, &wm.Updated, &wm.Rowid)
	return count, wm, err
}

type activeRow struct {
	rowid int64
	mem   Memory
}

func queryActiveRows(ctx context.Context, q querier, where string, args ...any) ([]activeRow, error) {
	sqlText := `SELECT m.rowid, m.id, m.scope, m.owner, m.kind, m.text, coalesce(json_extract(m.payload,'$.key'),''), m.updated, m.version FROM memories m WHERE ` + where + ` ORDER BY m.updated DESC, m.rowid DESC`
	rows, err := q.QueryContext(ctx, sqlText, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []activeRow{}
	for rows.Next() {
		var r activeRow
		if err := rows.Scan(&r.rowid, &r.mem.ID, &r.mem.Scope, &r.mem.Owner, &r.mem.Kind, &r.mem.Text, &r.mem.Key, &r.mem.Updated, &r.mem.Version); err != nil {
			return nil, err
		}
		hydrate(&r.mem)
		out = append(out, r)
	}
	return out, rows.Err()
}

func trimEdgeRunes(text string) string {
	r := []rune(strings.TrimSpace(text))
	if len(r) <= queryEdgeRuneLimit {
		return string(r)
	}
	return string(r[:queryEdgeHalfRunes]) + " " + string(r[len(r)-queryEdgeHalfRunes:])
}

func dreamRowRunes(m Memory) int {
	return utf8.RuneCount(dreamRowJSON(m))
}

func extractExistingRowRunes(m Memory) int {
	return utf8.RuneCount(extractExistingRowJSON(m))
}

func exceedsArrayRunes(rows []activeRow, rowRunesFn func(Memory) int, limit int) bool {
	if len(rows) == 0 {
		return 2 > limit
	}
	total := 2
	for i, r := range rows {
		if i > 0 {
			total++
		}
		total += rowRunesFn(r.mem)
		if total > limit {
			return true
		}
	}
	return false
}

func sortActiveNewestFirst(rows []activeRow) {
	slices.SortFunc(rows, func(a, b activeRow) int {
		return cmp.Or(
			cmp.Compare(b.mem.Updated, a.mem.Updated),
			cmp.Compare(b.rowid, a.rowid),
			cmp.Compare(b.mem.ID, a.mem.ID),
		)
	})
}

func activeRowsToMemories(rows []activeRow) []Memory {
	out := make([]Memory, len(rows))
	for i, r := range rows {
		out[i] = r.mem
	}
	return out
}

// packRankedRows fills up to (maxItems, maxRunes) with required seeds first, then
// candidates ordered by lightweight searchPlan overlap and recency, returning items newest-first.
func packRankedRows(seeds, candidates []activeRow, plans []searchPlan, seedKeys map[string]bool, maxItems, maxRunes int, rowRunesFn func(Memory) int) []Memory {
	type scoredRow struct {
		row   activeRow
		score float64
	}
	ranked := make([]scoredRow, len(candidates))
	for i, c := range candidates {
		score := 0.0
		if len(plans) > 0 || len(seedKeys) > 0 {
			lt, lk := strings.ToLower(c.mem.Text), strings.ToLower(c.mem.Key)
			if lk != "" && seedKeys[lk] {
				score += 100.0
			}
			best := 0.0
			for _, p := range plans {
				full, s := p.hitLower(lt, lk)
				if full {
					s += 10.0
				}
				if s > best {
					best = s
				}
			}
			score += best
		}
		ranked[i] = scoredRow{row: c, score: score}
	}
	slices.SortFunc(ranked, func(a, b scoredRow) int {
		aHit, bHit := a.score > 0, b.score > 0
		if aHit != bHit {
			if aHit {
				return -1
			}
			return 1
		}
		return cmp.Or(
			cmp.Compare(b.score, a.score),
			cmp.Compare(b.row.mem.Updated, a.row.mem.Updated),
			cmp.Compare(b.row.rowid, a.row.rowid),
			cmp.Compare(b.row.mem.ID, a.row.mem.ID),
		)
	})

	picked := make([]activeRow, 0, min(maxItems, len(seeds)+len(candidates)))
	seen := make(map[string]bool, len(seeds)+len(candidates))
	totalRunes := 2
	tryAdd := func(r activeRow) bool {
		if seen[r.mem.ID] || len(picked) >= maxItems {
			return false
		}
		add := rowRunesFn(r.mem)
		if len(picked) > 0 {
			add++
		}
		if totalRunes+add > maxRunes {
			return false
		}
		seen[r.mem.ID] = true
		picked = append(picked, r)
		totalRunes += add
		return true
	}
	for _, s := range seeds {
		tryAdd(s)
	}
	for _, sr := range ranked {
		if len(picked) >= maxItems {
			break
		}
		tryAdd(sr.row)
	}
	sortActiveNewestFirst(picked)
	return activeRowsToMemories(picked)
}

func (s *Store) loadExtractContext(ctx context.Context, actor Actor, messages []string) ([]Memory, error) {
	cond, args := visibleCond(actor, Query{})
	rows, err := queryActiveRows(ctx, s.db, cond, args...)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	if len(rows) <= extractExistingMaxRows && !exceedsArrayRunes(rows, extractExistingRowRunes, extractExistingRunes) {
		return activeRowsToMemories(rows), nil
	}
	plans := make([]searchPlan, 0, min(len(messages), defaultExtractMaxItems))
	for _, msg := range messages {
		if len(plans) >= defaultExtractMaxItems {
			break
		}
		if q := trimEdgeRunes(msg); q != "" {
			if p := parseSearchPlan(q); len(p.segments) > 0 || p.lowered != "" {
				plans = append(plans, p)
			}
		}
	}
	return packRankedRows(nil, rows, plans, nil, extractExistingMaxRows, extractExistingRunes, extractExistingRowRunes), nil
}

type dreamPlan struct {
	globalItems []Memory       // non-empty iff small DB fits in one global pass
	groups      []scopeGroup   // large-DB scope schedule only; row texts are loaded lazily per batch
	snapWM      dreamWatermark // active watermark when plan started
	prevWM      dreamWatermark // persisted watermark prior to this run
}

type scopeGroup struct {
	Scope, Owner string
	Count        int
	Updated      int64
	MaxRowid     int64
}

func queryScopeGroups(ctx context.Context, q querier) ([]scopeGroup, error) {
	rows, err := q.QueryContext(ctx, "SELECT scope,owner,COUNT(*),MAX(updated),MAX(rowid) FROM memories WHERE archived='' GROUP BY scope,owner ORDER BY MAX(updated) DESC,scope,owner")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []scopeGroup{}
	for rows.Next() {
		var g scopeGroup
		if err := rows.Scan(&g.Scope, &g.Owner, &g.Count, &g.Updated, &g.MaxRowid); err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

func (s *Store) loadDreamPlan(ctx context.Context, reason string, maxItems, maxRunes int) (dreamPlan, error) {
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return dreamPlan{}, err
	}
	defer tx.Rollback()

	totalCount, snapWM, err := maxActiveWatermark(ctx, tx)
	if err != nil {
		return dreamPlan{}, err
	}
	if totalCount < 2 {
		return dreamPlan{}, nil
	}
	prevWM, err := loadDreamWatermark(ctx, tx)
	if err != nil {
		return dreamPlan{}, err
	}
	if reason == "idle" && !snapWM.after(prevWM) {
		return dreamPlan{}, nil
	}

	// Small-DB fast path: review all active memories in a single global pass so
	// cross-kind and global-supersedes-scoped relationships are visible directly.
	if totalCount <= maxItems {
		all, err := queryActiveRows(ctx, tx, "m.archived=''")
		if err != nil {
			return dreamPlan{}, err
		}
		if len(all) >= 2 && !exceedsArrayRunes(all, dreamRowRunes, maxRunes) {
			return dreamPlan{
				globalItems: activeRowsToMemories(all),
				snapWM:      snapWM,
				prevWM:      prevWM,
			}, nil
		}
	}

	// Large-DB fallback: schedule only scope metadata now; each batch reads fresh
	// active rows right before calling the model so mid-run deletes are never sent.
	groups, err := queryScopeGroups(ctx, tx)
	if err != nil {
		return dreamPlan{}, err
	}
	scheduled := make([]scopeGroup, 0, len(groups))
	for _, g := range groups {
		if g.Count < 2 {
			continue
		}
		if reason == "idle" && !(dreamWatermark{Updated: g.Updated, Rowid: g.MaxRowid}).after(prevWM) {
			continue
		}
		scheduled = append(scheduled, g)
	}
	return dreamPlan{groups: scheduled, snapWM: snapWM, prevWM: prevWM}, nil
}

// loadNextScopeBatch reads current active rows for one (scope, owner) fresh from DB,
// packs the next unreviewed pending slice up to budget, and fills any leftover budget
// with similarity- and recency-ranked context rows from the same scope.
func (s *Store) loadNextScopeBatch(ctx context.Context, scope, owner string, reviewed map[string]bool, prevWM dreamWatermark, reason string, maxItems, maxRunes int) ([]Memory, []string, bool, error) {
	rows, err := queryActiveRows(ctx, s.db, "m.scope=? AND m.owner=? AND m.archived=''", scope, owner)
	if err != nil {
		return nil, nil, false, err
	}
	if len(rows) < 2 {
		return nil, nil, true, nil
	}
	pending := make([]activeRow, 0, len(rows))
	contextRows := make([]activeRow, 0, len(rows))
	for _, r := range rows {
		isPending := !reviewed[r.mem.ID] && (reason != "idle" || (dreamWatermark{Updated: r.mem.Updated, Rowid: r.rowid}).after(prevWM))
		if isPending {
			pending = append(pending, r)
		} else {
			contextRows = append(contextRows, r)
		}
	}
	if len(pending) == 0 {
		return nil, nil, true, nil
	}

	pickedPending := make([]activeRow, 0, min(maxItems, len(pending)))
	coveredIDs := make([]string, 0, min(maxItems, len(pending)))
	totalRunes := 2
	for _, r := range pending {
		if len(pickedPending) >= maxItems {
			break
		}
		add := dreamRowRunes(r.mem)
		if len(pickedPending) > 0 {
			add++
		}
		if totalRunes+add > maxRunes {
			continue
		}
		pickedPending = append(pickedPending, r)
		coveredIDs = append(coveredIDs, r.mem.ID)
		totalRunes += add
	}
	if len(pickedPending) == 0 {
		applog.Warn("memory", "dream.shard_oversized", "scope", scope, "count", len(rows))
		return nil, []string{pending[0].mem.ID}, false, nil
	}

	var items []Memory
	if len(pickedPending) < maxItems && len(contextRows) > 0 {
		plans := make([]searchPlan, 0, min(len(pickedPending), dreamContextPlanLimit))
		seedKeys := map[string]bool{}
		for _, seed := range pickedPending {
			if k := strings.ToLower(seed.mem.Key); k != "" {
				seedKeys[k] = true
			}
			if len(plans) < dreamContextPlanLimit {
				if q := trimEdgeRunes(seed.mem.Text); q != "" {
					plans = append(plans, parseSearchPlan(q))
				}
			}
		}
		items = packRankedRows(pickedPending, contextRows, plans, seedKeys, maxItems, maxRunes, dreamRowRunes)
	} else {
		items = activeRowsToMemories(pickedPending)
	}
	if len(items) < 2 {
		applog.Warn("memory", "dream.shard_oversized", "scope", scope, "count", len(rows))
		return nil, coveredIDs, false, nil
	}
	return items, coveredIDs, false, nil
}

// canRelatePair enforces scope isolation for archive proposals:
// same (scope, owner) may cross kinds; cross-scope is allowed only when a newer
// global memory supersedes or deduplicates an older project/agent memory (never
// moving private text into global, never crossing between distinct projects/agents).
func canRelatePair(older, newer Memory) bool {
	if older.Scope == newer.Scope && older.Owner == newer.Owner {
		return true
	}
	return newer.Scope == ScopeGlobal && older.Scope != ScopeGlobal
}

type dreamMergePlan struct {
	target  Memory
	sources []Memory
	text    string
	kind    string
	key     string
}

// planDreamOps validates model output against the newest-first snapshot, enforcing
// scope/owner isolation, strict older->newer direction, and non-overlapping operations.
func planDreamOps(items []Memory, res dreamModelResult) ([]dreamMergePlan, []dreamChange) {
	pos := make(map[string]int, len(items))
	byID := make(map[string]Memory, len(items))
	for i, m := range items {
		pos[m.ID] = i
		byID[m.ID] = m
	}

	merges := []dreamMergePlan{}
	archives := []dreamChange{}
	mergedIDs := map[string]bool{}
	archivedIDs := map[string]bool{}
	keptIDs := map[string]bool{}

	for _, mp := range res.Merges {
		valid := true
		group := make([]Memory, 0, len(mp.Sources))
		for _, id := range mp.Sources {
			m, ok := byID[id]
			if !ok || mergedIDs[id] {
				valid = false
				break
			}
			group = append(group, m)
		}
		if !valid || len(group) < 2 {
			continue
		}
		scope, owner := group[0].Scope, group[0].Owner
		for _, m := range group[1:] {
			if m.Scope != scope || m.Owner != owner {
				valid = false
				break
			}
		}
		if !valid {
			continue
		}
		slices.SortFunc(group, func(a, b Memory) int { return cmp.Compare(pos[a.ID], pos[b.ID]) })
		target := group[0]
		others := group[1:]
		kind := mp.Kind
		if kind == "" {
			kind = target.Kind
		}
		key := mp.Key
		if key == "" {
			key = target.Key
		}
		for _, m := range group {
			mergedIDs[m.ID] = true
		}
		if mp.Text == target.Text && kind == target.Kind && key == target.Key {
			for _, src := range others {
				after := src
				after.Archived = "duplicate"
				rel := target
				archives = append(archives, dreamChange{Before: src, After: after, Related: &rel, Action: "duplicate"})
				archivedIDs[src.ID] = true
			}
			keptIDs[target.ID] = true
			continue
		}
		merges = append(merges, dreamMergePlan{target: target, sources: others, text: mp.Text, kind: kind, key: key})
	}

	for _, p := range res.Proposals {
		olderPos, okO := pos[p.Older]
		newerPos, okN := pos[p.Newer]
		if !okO || !okN || olderPos <= newerPos {
			continue
		}
		if mergedIDs[p.Older] || mergedIDs[p.Newer] || archivedIDs[p.Older] || keptIDs[p.Older] || archivedIDs[p.Newer] {
			continue
		}
		older, newer := byID[p.Older], byID[p.Newer]
		if !canRelatePair(older, newer) {
			continue
		}
		after := older
		after.Archived = p.Reason
		rel := newer
		archives = append(archives, dreamChange{Before: older, After: after, Related: &rel, Action: p.Reason})
		archivedIDs[older.ID] = true
		keptIDs[newer.ID] = true
	}
	return merges, archives
}

func dreamSummary(edits []dreamChange) string {
	dups, superseded, merges, updates := 0, 0, 0, 0
	for _, e := range edits {
		switch e.Action {
		case "duplicate":
			dups++
		case "superseded":
			superseded++
		case "merge":
			merges++
		case "update":
			updates++
		}
	}
	if dups == 0 && superseded == 0 && merges == 0 && updates == 0 {
		return "无需整理"
	}
	parts := []string{}
	if merges > 0 {
		parts = append(parts, fmt.Sprintf("提纯合并 %d 组", merges))
	}
	if dups > 0 {
		parts = append(parts, fmt.Sprintf("去重合并 %d 条", dups))
	}
	if superseded > 0 {
		parts = append(parts, fmt.Sprintf("冲突消解 %d 条", superseded))
	}
	if updates > 0 {
		parts = append(parts, fmt.Sprintf("原地更新 %d 条", updates))
	}
	return strings.Join(parts, " · ")
}

func resolveDreamRunScope(fallbackScope, fallbackOwner string, edits []dreamChange) (string, string) {
	if len(edits) == 0 {
		if fallbackScope == "" {
			return ScopeGlobal, ""
		}
		return fallbackScope, fallbackOwner
	}
	scope, owner := edits[0].Before.Scope, edits[0].Before.Owner
	for _, e := range edits[1:] {
		if e.Before.Scope != scope || e.Before.Owner != owner {
			return "all", ""
		}
	}
	return scope, owner
}

// checkDreamSnapshot verifies every memory referenced by planned merges and archives
// still exists, remains active, and holds its snapshot version before committing.
func checkDreamSnapshot(ctx context.Context, tx *sql.Tx, merges []dreamMergePlan, archives []dreamChange) error {
	if len(merges) == 0 && len(archives) == 0 {
		return nil
	}
	versions := make(map[string]int64, len(merges)*3+len(archives)*2)
	for _, mp := range merges {
		versions[mp.target.ID] = mp.target.Version
		for _, src := range mp.sources {
			versions[src.ID] = src.Version
		}
	}
	for _, edit := range archives {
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

// applyDreamTx requires checkDreamSnapshot in the same write transaction.
// It returns the recorded run, whether any edit was applied, and the highest updated
// timestamp produced by this transaction's own writes (for watermark tracking).
func (s *Store) applyDreamTx(ctx context.Context, tx *sql.Tx, fallbackScope, fallbackOwner, reason string, merges []dreamMergePlan, archives []dreamChange) (DreamRunView, bool, int64, error) {
	applied := make([]dreamChange, 0, len(merges)*3+len(archives))
	archivedIDs := make(map[string]bool, len(archives))
	nowMs := s.now().UnixMilli()
	var ownWrittenUpdated int64

	for _, mp := range merges {
		blocked, err := forgottenFence(ctx, tx, mp.target.Scope, mp.target.Owner, mp.text)
		if err != nil {
			return DreamRunView{}, false, 0, err
		}
		if blocked {
			continue
		}
		targetUpdated, err := s.nextActiveUpdated(ctx, tx, true)
		if err != nil {
			return DreamRunView{}, false, 0, err
		}
		targetAfter := mp.target
		targetAfter.Text = mp.text
		targetAfter.Kind = mp.kind
		targetAfter.Key = mp.key
		targetAfter.Updated = targetUpdated
		if err := s.put(ctx, tx, &targetAfter); err != nil {
			return DreamRunView{}, false, 0, err
		}
		if targetAfter.Updated > ownWrittenUpdated {
			ownWrittenUpdated = targetAfter.Updated
		}
		applied = append(applied, dreamChange{
			Before: mp.target,
			After:  targetAfter,
			Action: "merge",
		})
		for _, src := range mp.sources {
			srcAfter := src
			srcAfter.Archived = "merged"
			srcAfter.Updated = nowMs
			if err := s.put(ctx, tx, &srcAfter); err != nil {
				return DreamRunView{}, false, 0, err
			}
			archivedIDs[src.ID] = true
			rel := targetAfter
			applied = append(applied, dreamChange{
				Before:  src,
				After:   srcAfter,
				Related: &rel,
				Action:  "merged",
			})
		}
	}

	for _, edit := range archives {
		if archivedIDs[edit.Before.ID] || (edit.Related != nil && archivedIDs[edit.Related.ID]) {
			continue
		}
		edit.After.Version, edit.After.Updated = edit.Before.Version, nowMs
		if err := s.put(ctx, tx, &edit.After); err != nil {
			return DreamRunView{}, false, 0, err
		}
		archivedIDs[edit.Before.ID] = true
		applied = append(applied, edit)
	}

	if len(applied) == 0 {
		return DreamRunView{}, false, ownWrittenUpdated, nil
	}
	runScope, runOwner := resolveDreamRunScope(fallbackScope, fallbackOwner, applied)
	run, err := s.recordDream(ctx, tx, runScope, runOwner, reason, dreamSummary(applied), applied)
	return run, err == nil, ownWrittenUpdated, err
}

func (s *Store) commitDreamWatermarkTx(ctx context.Context, tx *sql.Tx, snapWM, ownWM dreamWatermark, sawConcurrentWrite, updateAnchor bool) error {
	_, curWM, err := maxActiveWatermark(ctx, tx)
	if err != nil {
		return err
	}
	prevWM, err := loadDreamWatermark(ctx, tx)
	if err != nil {
		return err
	}
	nextWM := prevWM
	if snapWM.after(nextWM) {
		nextWM = snapWM
	}
	if !sawConcurrentWrite && !curWM.after(ownWM) && ownWM.after(nextWM) {
		nextWM = ownWM
	}
	if err := saveDreamWatermark(ctx, tx, nextWM); err != nil {
		return err
	}
	if !updateAnchor {
		return nil
	}
	return saveDreamAnchor(ctx, tx, s.now().UnixMilli())
}
