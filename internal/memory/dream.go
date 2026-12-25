package memory

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/applog"
)

const (
	dreamBatchLimit      = 32
	dreamNeighborsPerRow = 5
	dreamMaxCandidates   = 96
	dreamMaxPromptRunes  = 16000
	dreamQueryRuneLimit  = 120
	dreamQueryEdgeRunes  = 60
	dreamCursorPrefix    = "dream_cursor:"
	dreamAnchorKey       = "dream_last_at"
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
	if err := q.QueryRowContext(ctx, "SELECT COALESCE(MAX(at),0) FROM dream_runs").Scan(&maxRun); err != nil {
		return 0, fmt.Errorf("load last dream run: %w", err)
	}
	return max(anchor, maxRun), nil
}

func saveDreamAnchor(ctx context.Context, tx *sql.Tx, at int64) error {
	_, err := tx.ExecContext(ctx, "INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)", dreamAnchorKey, strconv.FormatInt(at, 10))
	return err
}

type dreamCursor struct {
	Updated int64 `json:"updated"`
	Rowid   int64 `json:"rowid"`
}

func dreamCursorKey(scope, owner string) string {
	return dreamCursorPrefix + scope + ":" + owner
}

func loadDreamCursor(ctx context.Context, q rowQuerier, scope, owner string) (dreamCursor, error) {
	var raw string
	err := q.QueryRowContext(ctx, "SELECT value FROM settings WHERE key=?", dreamCursorKey(scope, owner)).Scan(&raw)
	if err == nil {
		var cur dreamCursor
		if err := json.Unmarshal([]byte(raw), &cur); err != nil {
			return dreamCursor{}, fmt.Errorf("parse dream cursor: %w", err)
		}
		return cur, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return dreamCursor{}, fmt.Errorf("load dream cursor: %w", err)
	}
	var maxAt int64
	if err := q.QueryRowContext(ctx, "SELECT COALESCE(MAX(at),0) FROM dream_runs WHERE scope=? AND owner=?", scope, owner).Scan(&maxAt); err != nil {
		return dreamCursor{}, err
	}
	if maxAt > 0 {
		return dreamCursor{Updated: maxAt, Rowid: math.MaxInt64}, nil
	}
	return dreamCursor{}, nil
}

func saveDreamCursor(ctx context.Context, tx *sql.Tx, scope, owner string, cur dreamCursor) error {
	b, err := json.Marshal(cur)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, "INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)", dreamCursorKey(scope, owner), string(b))
	return err
}

func dreamQueryText(text string) string {
	r := []rune(strings.TrimSpace(text))
	if len(r) <= dreamQueryRuneLimit {
		return string(r)
	}
	return string(r[:dreamQueryEdgeRunes]) + " " + string(r[len(r)-dreamQueryEdgeRunes:])
}

func isDreamNeighbor(plan searchPlan, sameKey, full bool, score float64, lt, lk string) bool {
	if sameKey || full {
		return true
	}
	segs := len(plan.segments)
	switch {
	case segs == 0:
		return plan.lowered != "" && (strings.Contains(lt, plan.lowered) || (lk != "" && strings.Contains(lk, plan.lowered)))
	case segs == 1:
		return score > 0
	default:
		return score >= 1.0 && score/float64(segs) >= 0.45
	}
}

type dreamPair struct{ a, b string }

func makeDreamPair(id1, id2 string) dreamPair {
	if id1 > id2 {
		return dreamPair{a: id2, b: id1}
	}
	return dreamPair{a: id1, b: id2}
}

type dreamNeighbor struct {
	rowid   int64
	id      string
	updated int64
	sameKey bool
	full    bool
	score   float64
}

func boolDesc(a, b bool) int {
	if a == b {
		return 0
	}
	if a {
		return -1
	}
	return 1
}

func compareDreamNeighbor(a, b dreamNeighbor) int {
	return cmp.Or(
		boolDesc(a.sameKey, b.sameKey),
		boolDesc(a.full, b.full),
		cmp.Compare(b.score, a.score),
		cmp.Compare(b.updated, a.updated),
		cmp.Compare(b.rowid, a.rowid),
	)
}

type dreamAnchor struct {
	rowid     int64
	mem       Memory
	plan      searchPlan
	lowerKey  string
	neighbors []dreamNeighbor
}

func (a *dreamAnchor) addNeighbor(nb dreamNeighbor) {
	if len(a.neighbors) < dreamNeighborsPerRow {
		a.neighbors = append(a.neighbors, nb)
		slices.SortFunc(a.neighbors, compareDreamNeighbor)
		return
	}
	if compareDreamNeighbor(nb, a.neighbors[len(a.neighbors)-1]) >= 0 {
		return
	}
	a.neighbors[len(a.neighbors)-1] = nb
	slices.SortFunc(a.neighbors, compareDreamNeighbor)
}

type dreamBatch struct {
	hasBatch     bool
	anchors      []Memory
	items        []Memory
	anchorSet    map[string]bool
	allowedPairs map[dreamPair]bool
	nextCursor   dreamCursor
}

func dreamPromptRunes(items []Memory) int {
	return utf8.RuneCountInString(dreamInput(items))
}

func (s *Store) loadDreamBatch(ctx context.Context, scope, owner string) (dreamBatch, error) {
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return dreamBatch{}, err
	}
	defer tx.Rollback()
	cur, err := loadDreamCursor(ctx, tx, scope, owner)
	if err != nil {
		return dreamBatch{}, err
	}
	rows, err := tx.QueryContext(ctx,
		`SELECT rowid, payload FROM memories WHERE scope=? AND owner=? AND archived='' AND (updated>? OR (updated=? AND rowid>?)) ORDER BY updated ASC, rowid ASC LIMIT ?`,
		scope, owner, cur.Updated, cur.Updated, cur.Rowid, dreamBatchLimit)
	if err != nil {
		return dreamBatch{}, err
	}
	anchors := make([]dreamAnchor, 0, dreamBatchLimit)
	kindSeen := map[string]bool{}
	kinds := make([]string, 0, 4)
	anchorByRowid := make(map[int64]Memory, dreamBatchLimit)
	for rows.Next() {
		var rowid int64
		var raw []byte
		if err := rows.Scan(&rowid, &raw); err != nil {
			_ = rows.Close()
			return dreamBatch{}, err
		}
		var m Memory
		if err := json.Unmarshal(raw, &m); err != nil {
			_ = rows.Close()
			return dreamBatch{}, err
		}
		hydrate(&m)
		anchors = append(anchors, dreamAnchor{
			rowid:    rowid,
			mem:      m,
			plan:     parseSearchPlan(dreamQueryText(m.Text)),
			lowerKey: strings.ToLower(m.Key),
		})
		anchorByRowid[rowid] = m
		if !kindSeen[m.Kind] {
			kindSeen[m.Kind] = true
			kinds = append(kinds, m.Kind)
		}
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return dreamBatch{}, err
	}
	if err := rows.Close(); err != nil {
		return dreamBatch{}, err
	}
	if len(anchors) == 0 {
		return dreamBatch{}, nil
	}

	// Single sequential scan over active rows of the same scope/owner and anchor kinds.
	marks := make([]string, len(kinds))
	scanArgs := make([]any, 0, 2+len(kinds))
	scanArgs = append(scanArgs, scope, owner)
	for i, k := range kinds {
		marks[i] = "?"
		scanArgs = append(scanArgs, k)
	}
	srows, err := tx.QueryContext(ctx,
		`SELECT rowid, id, kind, text, coalesce(json_extract(payload,'$.key'),''), updated FROM memories WHERE scope=? AND owner=? AND archived='' AND kind IN (`+strings.Join(marks, ",")+`)`,
		scanArgs...)
	if err != nil {
		return dreamBatch{}, err
	}
	for srows.Next() {
		var rowid, updated int64
		var id, kind, text, key string
		if err := srows.Scan(&rowid, &id, &kind, &text, &key, &updated); err != nil {
			_ = srows.Close()
			return dreamBatch{}, err
		}
		lt, lk := strings.ToLower(text), strings.ToLower(key)
		for j := range anchors {
			if anchors[j].mem.Kind != kind || anchors[j].mem.ID == id {
				continue
			}
			sameKey := anchors[j].lowerKey != "" && lk == anchors[j].lowerKey
			full, score := anchors[j].plan.hitLower(lt, lk)
			if !isDreamNeighbor(anchors[j].plan, sameKey, full, score, lt, lk) {
				continue
			}
			anchors[j].addNeighbor(dreamNeighbor{
				rowid:   rowid,
				id:      id,
				updated: updated,
				sameKey: sameKey,
				full:    full,
				score:   score,
			})
		}
	}
	if err := srows.Err(); err != nil {
		_ = srows.Close()
		return dreamBatch{}, err
	}
	if err := srows.Close(); err != nil {
		return dreamBatch{}, err
	}

	// Fetch payloads for all unique external neighbor rowids in a single IN query
	// so budget packing measures the exact serialized dreamInput length.
	needSet := map[int64]bool{}
	needIDs := []int64{}
	for i := range anchors {
		for _, nb := range anchors[i].neighbors {
			if _, isAnchor := anchorByRowid[nb.rowid]; isAnchor || needSet[nb.rowid] {
				continue
			}
			needSet[nb.rowid] = true
			needIDs = append(needIDs, nb.rowid)
		}
	}
	memByRowid := make(map[int64]Memory, len(anchorByRowid)+len(needIDs))
	for rowid, m := range anchorByRowid {
		memByRowid[rowid] = m
	}
	if len(needIDs) > 0 {
		rmarks := make([]string, len(needIDs))
		rargs := make([]any, len(needIDs))
		for i, id := range needIDs {
			rmarks[i] = "?"
			rargs[i] = id
		}
		prows, err := tx.QueryContext(ctx,
			`SELECT rowid, payload FROM memories WHERE archived='' AND rowid IN (`+strings.Join(rmarks, ",")+`)`,
			rargs...)
		if err != nil {
			return dreamBatch{}, err
		}
		for prows.Next() {
			var rowid int64
			var raw []byte
			if err := prows.Scan(&rowid, &raw); err != nil {
				_ = prows.Close()
				return dreamBatch{}, err
			}
			var m Memory
			if err := json.Unmarshal(raw, &m); err != nil {
				_ = prows.Close()
				return dreamBatch{}, err
			}
			hydrate(&m)
			memByRowid[rowid] = m
		}
		if err := prows.Err(); err != nil {
			_ = prows.Close()
			return dreamBatch{}, err
		}
		if err := prows.Close(); err != nil {
			return dreamBatch{}, err
		}
	}

	return packDreamBatch(anchors, memByRowid), nil
}

// dreamRowRunes returns the exact rune length of a single serialized element
// inside dreamInput's JSON array, so budget packing stays O(B) instead of O(B^2).
func dreamRowRunes(m Memory) int {
	b, _ := json.Marshal(map[string]string{
		"id":   m.ID,
		"kind": m.Kind,
		"key":  m.Key,
		"text": redactText(m.Text),
	})
	return utf8.RuneCount(b)
}

func packDreamBatch(anchors []dreamAnchor, memByRowid map[int64]Memory) dreamBatch {
	processedAnchors := make([]Memory, 0, len(anchors))
	anchorSet := make(map[string]bool, len(anchors))
	allowedPairs := make(map[dreamPair]bool)
	candIndex := make(map[string]int)
	candidates := make([]Memory, 0, dreamMaxCandidates)
	rowidByID := make(map[string]int64, dreamMaxCandidates)
	rowRuneCache := make(map[string]int, len(anchors))
	rowRunes := func(m Memory) int {
		if n, ok := rowRuneCache[m.ID]; ok {
			return n
		}
		n := dreamRowRunes(m)
		rowRuneCache[m.ID] = n
		return n
	}
	totalRunes := 0
	var lastAnchor dreamAnchor
	hasCandidateGroup := false

	trialFits := func(anchor dreamAnchor, neighbors []dreamNeighbor) (int, bool) {
		count := len(candidates)
		runes := totalRunes
		seen := make(map[string]bool, len(neighbors)+1)
		add := func(m Memory) {
			if _, exists := candIndex[m.ID]; exists || seen[m.ID] {
				return
			}
			seen[m.ID] = true
			if count == 0 {
				runes = 2 + rowRunes(m)
			} else {
				runes += 1 + rowRunes(m)
			}
			count++
		}
		add(anchor.mem)
		for _, nb := range neighbors {
			if m, ok := memByRowid[nb.rowid]; ok {
				add(m)
			}
		}
		return runes, count <= dreamMaxCandidates && runes <= dreamMaxPromptRunes
	}

	accept := func(anchor dreamAnchor, neighbors []dreamNeighbor) {
		add := func(rowid int64, m Memory) {
			if _, exists := candIndex[m.ID]; exists {
				return
			}
			if len(candidates) == 0 {
				totalRunes = 2 + rowRunes(m)
			} else {
				totalRunes += 1 + rowRunes(m)
			}
			candIndex[m.ID] = len(candidates)
			candidates = append(candidates, m)
			rowidByID[m.ID] = rowid
		}
		add(anchor.rowid, anchor.mem)
		for _, nb := range neighbors {
			if m, ok := memByRowid[nb.rowid]; ok {
				add(nb.rowid, m)
				allowedPairs[makeDreamPair(anchor.mem.ID, m.ID)] = true
			}
		}
		hasCandidateGroup = true
	}

	for _, a := range anchors {
		live := make([]dreamNeighbor, 0, len(a.neighbors))
		for _, nb := range a.neighbors {
			if _, ok := memByRowid[nb.rowid]; ok {
				live = append(live, nb)
			}
		}
		if len(live) == 0 {
			processedAnchors = append(processedAnchors, a.mem)
			anchorSet[a.mem.ID] = true
			lastAnchor = a
			continue
		}
		if !hasCandidateGroup {
			fitCount := 0
			minRunes := 0
			for k := len(live); k >= 1; k-- {
				r, fits := trialFits(a, live[:k])
				if k == 1 {
					minRunes = r
				}
				if fits {
					fitCount = k
					break
				}
			}
			if fitCount == 0 {
				// Even a single pair exceeds the hard prompt budget (e.g. JSON escaping
				// of <, >, &). Never send to the model, never truncate, and advance the
				// cursor so this anchor cannot livelock future batches.
				applog.Warn("memory", "dream.anchor_oversized", "scope", a.mem.Scope, "runes", minRunes)
				processedAnchors = append(processedAnchors, a.mem)
				anchorSet[a.mem.ID] = true
				lastAnchor = a
				continue
			}
			accept(a, live[:fitCount])
			processedAnchors = append(processedAnchors, a.mem)
			anchorSet[a.mem.ID] = true
			lastAnchor = a
			continue
		}
		if _, fits := trialFits(a, live); !fits {
			break
		}
		accept(a, live)
		processedAnchors = append(processedAnchors, a.mem)
		anchorSet[a.mem.ID] = true
		lastAnchor = a
	}

	if len(candidates) > 0 {
		slices.SortFunc(candidates, func(a, b Memory) int {
			return cmp.Or(
				cmp.Compare(b.Updated, a.Updated),
				cmp.Compare(rowidByID[b.ID], rowidByID[a.ID]),
				cmp.Compare(b.ID, a.ID),
			)
		})
	}

	return dreamBatch{
		hasBatch:     len(processedAnchors) > 0,
		anchors:      processedAnchors,
		items:        candidates,
		anchorSet:    anchorSet,
		allowedPairs: allowedPairs,
		nextCursor:   dreamCursor{Updated: lastAnchor.mem.Updated, Rowid: lastAnchor.rowid},
	}
}

// consolidate applies only explicit completer proposals that stay within the
// same kind, touch at least one batch anchor, belong to an actual candidate pair,
// and point strictly from older (i) to newer (k < i) in the newest-first snapshot.
func consolidate(items []Memory, hints []proposal, anchors map[string]bool, pairs map[dreamPair]bool) []dreamChange {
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
			if !anchors[items[i].ID] && !anchors[items[k].ID] {
				continue
			}
			if !pairs[makeDreamPair(items[i].ID, items[k].ID)] {
				continue
			}
			reason := hint[[2]string{items[i].ID, items[k].ID}]
			if reason == "" {
				continue
			}
			after := items[i]
			after.Archived = reason
			related := items[k]
			edits = append(edits, dreamChange{Before: items[i], After: after, Related: &related, Action: reason})
			break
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

// The model runs outside the transaction. Check every processed anchor and both
// sides of all proposed pairs in one query before advancing the cursor or applying edits.
func checkDreamSnapshot(ctx context.Context, tx *sql.Tx, anchors []Memory, edits []dreamChange) error {
	if len(anchors) == 0 && len(edits) == 0 {
		return nil
	}
	versions := make(map[string]int64, len(anchors)+len(edits)*2)
	for _, a := range anchors {
		versions[a.ID] = a.Version
	}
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
