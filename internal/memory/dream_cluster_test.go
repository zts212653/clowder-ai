package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

func seedCursorRows(t *testing.T, svc *Service, actor Actor, count int, textFn func(int) string) []Memory {
	t.Helper()
	out := make([]Memory, 0, count)
	for i := 0; i < count; i++ {
		out = append(out, save(t, svc, actor, Input{Text: textFn(i), Scope: ScopeProject}))
	}
	return out
}

func TestDreamIncrementalCursorPaginationAndPersistence(t *testing.T) {
	t.Parallel()
	for _, frozen := range []bool{false, true} {
		name := "advancing_clock"
		if frozen {
			name = "frozen_clock"
		}
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			ctx := context.Background()
			dir := t.TempDir()
			var nowMs atomic.Int64
			nowMs.Store(time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC).UnixMilli())
			nowFn := func() time.Time {
				if frozen {
					return time.UnixMilli(nowMs.Load())
				}
				return time.UnixMilli(nowMs.Add(1))
			}

			var failNext atomic.Bool
			var batchSizes []int
			comp := func(_ context.Context, _, _, user string) (string, error) {
				if failNext.Load() {
					return "", errors.New("boom")
				}
				var rows []struct {
					ID string `json:"id"`
				}
				_ = json.Unmarshal([]byte(user), &rows)
				batchSizes = append(batchSizes, len(rows))
				return `{"proposals":[]}`, nil
			}
			svc := openSvc(t, dir, WithNow(nowFn), WithCompleter(comp))
			_, err := svc.SetConfig(ctx, Config{AgentID: "agent-a", DreamIntervalMinutes: 60})
			must(t, err == nil, "config: %v", err)
			actor, err := normalizeActor(Actor{Agent: "agent-a", Project: filepath.Join(dir, "proj")})
			must(t, err == nil, "normalize actor: %v", err)

			// 70 unique rows in 35 distinct pairs so every anchor has 1 neighbor
			// and we can count exact batch progression: 32 / 32 / 6.
			saved := seedCursorRows(t, svc, actor, 70, func(i int) string {
				return fmt.Sprintf("pairtag%02d item-%02d", i/2, i%2)
			})
			must(t, len(saved) == 70, "seeded %d", len(saved))

			// Model failure must not advance cursor.
			failNext.Store(true)
			_, err = svc.Dream(ctx)
			must(t, err != nil, "expected failure")
			var cursorCount int
			_ = svc.db.QueryRow("SELECT COUNT(*) FROM settings WHERE key LIKE 'dream_cursor:%'").Scan(&cursorCount)
			must(t, cursorCount == 0, "cursor must not persist on failure, got %d", cursorCount)

			// Round 1: first 32 anchors (16 pairs = 32 rows).
			failNext.Store(false)
			b1, err := svc.loadDreamBatch(ctx, ScopeProject, actor.Project)
			must(t, err == nil && b1.hasBatch && len(b1.anchors) == 32, "batch1: %v len=%d", err, len(b1.anchors))
			runs, err := svc.Dream(ctx)
			must(t, err == nil && len(runs) == 1, "dream1: %v %+v", err, runs)

			// Reopen service and verify cursor persisted in settings.
			must(t, svc.Close() == nil, "close")
			svc2 := openSvc(t, dir, WithNow(nowFn), WithCompleter(comp))
			_, err = svc2.SetConfig(ctx, Config{AgentID: "agent-a", DreamIntervalMinutes: 60})
			must(t, err == nil, "reconfig: %v", err)

			// Round 2: next 32 anchors.
			b2, err := svc2.loadDreamBatch(ctx, ScopeProject, actor.Project)
			must(t, err == nil && b2.hasBatch && len(b2.anchors) == 32, "batch2: %v len=%d", err, len(b2.anchors))
			runs, err = svc2.Dream(ctx)
			must(t, err == nil && len(runs) == 1, "dream2: %v %+v", err, runs)

			// Round 3: final 6 anchors.
			b3, err := svc2.loadDreamBatch(ctx, ScopeProject, actor.Project)
			must(t, err == nil && b3.hasBatch && len(b3.anchors) == 6, "batch3: %v len=%d", err, len(b3.anchors))
			runs, err = svc2.Dream(ctx)
			must(t, err == nil && len(runs) == 1, "dream3: %v %+v", err, runs)

			// Round 4: no new anchors left.
			b4, err := svc2.loadDreamBatch(ctx, ScopeProject, actor.Project)
			must(t, err == nil && !b4.hasBatch, "batch4 should be empty: %v %+v", err, b4)
		})
	}
}

func TestDreamFrozenClockInPlaceWritesAndInFlightEdits(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := t.TempDir()
	var nowMs atomic.Int64
	nowMs.Store(1000)
	var svc *Service
	var onModel func()
	comp := func(_ context.Context, _, _, _ string) (string, error) {
		if onModel != nil {
			onModel()
		}
		return `{"proposals":[]}`, nil
	}
	svc = openSvc(t, dir, WithNow(func() time.Time { return time.UnixMilli(nowMs.Load()) }), WithCompleter(comp))
	_, err := svc.SetConfig(ctx, Config{AgentID: "agent-a", DreamIntervalMinutes: 60})
	must(t, err == nil, "config: %v", err)
	actor, err := normalizeActor(Actor{Agent: "agent-a", Project: filepath.Join(dir, "proj")})
	must(t, err == nil, "normalize actor: %v", err)

	rows := seedCursorRows(t, svc, actor, 35, func(i int) string {
		return fmt.Sprintf("alpha%02d val%02d", i, i)
	})
	// Process first 32 rows under frozen clock 1000.
	_, err = svc.Dream(ctx)
	must(t, err == nil, "dream1: %v", err)

	// 1. In-place edit of row[4] (already behind cursor) must move past cursor.
	must(t, svc.UpdateItem(ctx, rows[4].ID, "edited behind cursor", KindFact) == nil, "update row4")
	// 2. Same-fingerprint rewrite of row[2] (adds key) must move past cursor.
	_, err = svc.Save(ctx, actor, Input{Text: rows[2].Text, Key: "k.rewrite", Scope: ScopeProject})
	must(t, err == nil, "rewrite row2: %v", err)
	// 3. RollbackDream restoring an archived active row must move past cursor.
	archived := rows[7]
	archivedAfter := archived
	archivedAfter.Archived = "duplicate"
	must(t, svc.write(ctx, func(tx *sql.Tx) error {
		if err := svc.put(ctx, tx, &archivedAfter); err != nil {
			return err
		}
		rawChanges, _ := json.Marshal([]dreamChange{{Before: archived, After: archivedAfter, Action: "duplicate"}})
		_, err := tx.ExecContext(ctx, "INSERT INTO dream_runs(id,scope,owner,at,reason,summary,changes,rolled_back) VALUES('rb-test',?,?,1000,'manual','dup',?,0)", ScopeProject, actor.Project, string(rawChanges))
		return err
	}) == nil, "seed rollback run")
	rb, err := svc.RollbackDream(ctx, "rb-test")
	must(t, err == nil && rb.Restored == 1, "rollback row7: %v %+v", err, rb)

	// Process remaining + rewritten rows; verify all 3 rewritten rows appear.
	b, err := svc.loadDreamBatch(ctx, ScopeProject, actor.Project)
	must(t, err == nil && b.hasBatch, "load next batch: %v", err)
	seen := map[string]bool{}
	for _, m := range b.anchors {
		seen[m.ID] = true
	}
	must(t, seen[rows[4].ID] && seen[rows[2].ID] && seen[rows[7].ID],
		"rewritten rows missing from next batch: edit=%v rewrite=%v rollback=%v",
		seen[rows[4].ID], seen[rows[2].ID], seen[rows[7].ID])

	// 4. Empty-proposal in-flight anchor edit must return ErrDreamConflict and not advance cursor.
	pairA := save(t, svc, actor, Input{Text: "inflight anchor alpha", Scope: ScopeProject})
	save(t, svc, actor, Input{Text: "inflight anchor beta", Scope: ScopeProject})
	curBefore, err := loadDreamCursor(ctx, svc.db, ScopeProject, actor.Project)
	must(t, err == nil, "load cursor before: %v", err)
	onModel = func() {
		onModel = nil
		_ = svc.UpdateItem(ctx, pairA.ID, "inflight anchor modified", KindFact)
	}
	_, err = svc.Dream(ctx)
	must(t, errors.Is(err, ErrDreamConflict), "expected ErrDreamConflict on empty proposals + anchor edit, got %v", err)
	curAfter, err := loadDreamCursor(ctx, svc.db, ScopeProject, actor.Project)
	must(t, err == nil && curAfter == curBefore, "cursor moved despite conflict: %+v -> %+v", curBefore, curAfter)

	// 5. In-flight edit of a NON-anchor old row while clock == batch upper bound must NOT be skipped.
	nowMs.Store(2000)
	cur2 := dreamCursor{Updated: 2000, Rowid: 1}
	must(t, svc.write(ctx, func(tx *sql.Tx) error {
		return saveDreamCursor(ctx, tx, ScopeProject, actor.Project, cur2)
	}) == nil, "set cursor 2000")
	// Trigger a batch at clock 2000; during the model call, edit old non-anchor row[0].
	onModel = func() {
		onModel = nil
		_ = svc.UpdateItem(ctx, rows[0].ID, "non-anchor edited mid-dream", KindFact)
	}
	// Make sure row[0] is not in the current batch anchors by moving two new rows past 2000.
	nowMs.Store(2001)
	save(t, svc, actor, Input{Text: "midflight wave one", Scope: ScopeProject})
	save(t, svc, actor, Input{Text: "midflight wave two", Scope: ScopeProject})
	_, err = svc.Dream(ctx)
	must(t, err == nil, "dream midflight: %v", err)
	afterMid, err := loadDreamCursor(ctx, svc.db, ScopeProject, actor.Project)
	must(t, err == nil, "cursor after midflight: %v", err)
	bNext, err := svc.loadDreamBatch(ctx, ScopeProject, actor.Project)
	must(t, err == nil && bNext.hasBatch, "next batch after midflight edit must not skip row[0] (cursor=%+v)", afterMid)
	foundRow0 := false
	for _, a := range bNext.anchors {
		if a.ID == rows[0].ID {
			foundRow0 = true
		}
	}
	must(t, foundRow0, "non-anchor row[0] edited during dream was skipped by cursor %+v", afterMid)
}

func TestDreamPairIsolationDirectionAndNoFalseArchive(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := t.TempDir()
	var nowMs atomic.Int64
	nowMs.Store(1000)
	svc := openSvc(t, dir, WithNow(func() time.Time { return time.UnixMilli(nowMs.Add(1)) }))
	actor := Actor{Agent: "agent-a", Project: filepath.Join(dir, "proj")}

	// Unrelated historical pairs X/Y matched by separate new anchors A/B.
	x := save(t, svc, actor, Input{Text: "topicA historical record", Scope: ScopeProject})
	y := save(t, svc, actor, Input{Text: "topicB historical record", Scope: ScopeProject})
	a := save(t, svc, actor, Input{Text: "topicA newest anchor", Scope: ScopeProject})
	b := save(t, svc, actor, Input{Text: "topicB newest anchor", Scope: ScopeProject})

	items := []Memory{b, a, y, x} // newest first
	anchors := map[string]bool{a.ID: true, b.ID: true}
	pairs := map[dreamPair]bool{
		makeDreamPair(a.ID, x.ID): true,
		makeDreamPair(b.ID, y.ID): true,
	}

	// Reject (X,Y), cross-cluster (A,Y), and reversed (newer->older).
	badHints := []proposal{
		{Older: x.ID, Newer: y.ID, Reason: "duplicate"},
		{Older: y.ID, Newer: a.ID, Reason: "duplicate"},
		{Older: a.ID, Newer: x.ID, Reason: "duplicate"}, // reversed
	}
	edits := consolidate(items, badHints, anchors, pairs)
	must(t, len(edits) == 0, "invalid proposals were accepted: %+v", edits)

	// Accept valid proposal {older: X, newer: A}.
	good := consolidate(items, []proposal{{Older: x.ID, Newer: a.ID, Reason: "duplicate"}}, anchors, pairs)
	must(t, len(good) == 1 && good[0].Before.ID == x.ID && good[0].Related.ID == a.ID, "valid proposal rejected: %+v", good)

	// Empty proposals must NOT auto-archive same key, numeric, path, or polarity differences.
	dir2 := t.TempDir()
	svc2 := openSvc(t, dir2, WithCompleter(func(context.Context, string, string, string) (string, error) {
		return `{"proposals":[]}`, nil
	}))
	_, err := svc2.SetConfig(ctx, Config{AgentID: "agent-a", DreamIntervalMinutes: 60})
	must(t, err == nil, "config2: %v", err)
	for _, in := range []Input{
		{Text: "prod port 8081", Kind: KindRule, Key: "deploy.port", Scope: ScopeProject},
		{Text: "test port 8082", Kind: KindRule, Key: "deploy.port", Scope: ScopeProject},
		{Text: "阈值 1.23", Scope: ScopeProject},
		{Text: "阈值 12.3", Scope: ScopeProject},
		{Text: "路径 /a/bc", Scope: ScopeProject},
		{Text: "路径 /ab/c", Scope: ScopeProject},
		{Text: "允许直推", Scope: ScopeProject},
		{Text: "不允许直推", Scope: ScopeProject},
	} {
		save(t, svc2, actor, in)
	}
	_, err = svc2.Dream(ctx)
	must(t, err == nil, "dream2: %v", err)
	active, err := svc2.ListItems(ctx, "", ScopeProject)
	must(t, err == nil && len(active) == 8, "false archive happened: got %d active rows", len(active))
}

func TestDreamQueryTruncationThresholdZeroTokenAndDirectionality(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := t.TempDir()
	var compCalls atomic.Int32
	svc := openSvc(t, dir, WithCompleter(func(context.Context, string, string, string) (string, error) {
		compCalls.Add(1)
		return `{"proposals":[]}`, nil
	}))
	_, err := svc.SetConfig(ctx, Config{AgentID: "agent-a", DreamIntervalMinutes: 60})
	must(t, err == nil, "config: %v", err)
	actor := Actor{Agent: "agent-a", Project: filepath.Join(dir, "proj")}

	// Long English sentences sharing only stop/function words must skip model (0 token).
	save(t, svc, actor, Input{Text: "the alpha bravo charlie delta echo foxtrot and golf hotel in india juliet", Scope: ScopeProject})
	save(t, svc, actor, Input{Text: "the kilo lima mike november oscar papa and quebec romeo in sierra tango", Scope: ScopeProject})
	runs, err := svc.Dream(ctx)
	must(t, err == nil && compCalls.Load() == 0 && len(runs) == 1 && runs[0].Summary == "无需整理",
		"stopwords triggered model: calls=%d runs=%+v err=%v", compCalls.Load(), runs, err)

	// >120 rune query preserves head 60 + tail 60 so tail version matches.
	// Save the short old row first and advance the cursor past it so only the
	// long new anchor's truncated query can recall it (no reverse short match).
	longText := strings.Repeat("甲", 80) + strings.Repeat("乙", 80) + " release-v99"
	q := dreamQueryText(longText)
	must(t, utf8.RuneCountInString(q) == 121 && strings.Contains(q, "release-v99"), "query truncation wrong: %q", q)
	oldTail := save(t, svc, actor, Input{Text: "version-2026 release note", Scope: ScopeProject})
	_, err = svc.Dream(ctx)
	must(t, err == nil && compCalls.Load() == 0, "short old row should not trigger model: calls=%d err=%v", compCalls.Load(), err)
	pad := strings.Repeat("丙", 140)
	save(t, svc, actor, Input{Text: "unrelatedhead " + pad + " version-2026 release note", Scope: ScopeProject})
	runs, err = svc.Dream(ctx)
	must(t, err == nil && compCalls.Load() == 1 && len(runs) == 1, "tail-60 neighbor missed: old=%s calls=%d err=%v", oldTail.ID, compCalls.Load(), err)

	// Directionality: "sample pair" matches "sample-pair", reverse does not.
	p1 := parseSearchPlan("sample pair")
	full1, score1 := p1.hitLower("sample-pair", "")
	p2 := parseSearchPlan("sample-pair")
	full2, score2 := p2.hitLower("sample pair", "")
	must(t, isDreamNeighbor(p1, false, full1, score1, "sample-pair", ""), "expected 'sample pair' -> 'sample-pair' neighbor")
	must(t, !isDreamNeighbor(p2, false, full2, score2, "sample pair", ""), "expected 'sample-pair' !-> 'sample pair'")
}

func TestDreamBudgetLimitsAndFirstGroupShrink(t *testing.T) {
	t.Parallel()
	// 1. First group exceeding 16k runes shrinks its neighbor count (keeps >= 1 complete pair).
	bigAnchor := Memory{ID: "a1", Kind: KindFact, Text: strings.Repeat("x", 3500), Updated: 100}
	memByRowid := map[int64]Memory{1: bigAnchor}
	nbs := make([]dreamNeighbor, 0, 5)
	for i := 0; i < 5; i++ {
		rowid := int64(i + 2)
		id := fmt.Sprintf("n%d", i)
		memByRowid[rowid] = Memory{ID: id, Kind: KindFact, Text: strings.Repeat("y", 3500), Updated: int64(90 - i)}
		nbs = append(nbs, dreamNeighbor{rowid: rowid, id: id, updated: int64(90 - i), score: 1})
	}
	batch := packDreamBatch([]dreamAnchor{{rowid: 1, mem: bigAnchor, neighbors: nbs}}, memByRowid)
	must(t, batch.hasBatch && len(batch.anchors) == 1 && len(batch.items) >= 2 && len(batch.items) <= 4 && dreamPromptRunes(batch.items) <= dreamMaxPromptRunes,
		"first group shrink failed: items=%d runes=%d", len(batch.items), dreamPromptRunes(batch.items))

	// 2. Subsequent anchors exceeding budget stop packing and cursor stays at last processed anchor.
	a2 := Memory{ID: "a2", Kind: KindFact, Text: strings.Repeat("z", 3500), Updated: 110}
	memByRowid[10] = a2
	n2 := Memory{ID: "n10", Kind: KindFact, Text: strings.Repeat("w", 3500), Updated: 105}
	memByRowid[11] = n2
	batch2 := packDreamBatch([]dreamAnchor{
		{rowid: 1, mem: bigAnchor, neighbors: nbs},
		{rowid: 10, mem: a2, neighbors: []dreamNeighbor{{rowid: 11, id: n2.ID, updated: 105, score: 1}}},
	}, memByRowid)
	must(t, len(batch2.anchors) == 1 && batch2.nextCursor.Rowid == 1,
		"budget break failed: anchors=%d nextCursor=%+v", len(batch2.anchors), batch2.nextCursor)

	// 3. Explicit 96-candidate cap stops packing subsequent anchors cleanly.
	capMem := map[int64]Memory{}
	capAnchors := make([]dreamAnchor, 0, 20)
	var nextRowid int64 = 1
	for g := 0; g < 20; g++ {
		aRow := nextRowid
		nextRowid++
		aID := fmt.Sprintf("cap-a-%d", g)
		aMem := Memory{ID: aID, Kind: KindFact, Text: fmt.Sprintf("c%d", g), Updated: int64(200 + g)}
		capMem[aRow] = aMem
		gnbs := make([]dreamNeighbor, 0, 5)
		for j := 0; j < 5; j++ {
			nRow := nextRowid
			nextRowid++
			nID := fmt.Sprintf("cap-n-%d-%d", g, j)
			capMem[nRow] = Memory{ID: nID, Kind: KindFact, Text: fmt.Sprintf("n%d-%d", g, j), Updated: int64(100 + g)}
			gnbs = append(gnbs, dreamNeighbor{rowid: nRow, id: nID, updated: int64(100 + g), score: 1})
		}
		capAnchors = append(capAnchors, dreamAnchor{rowid: aRow, mem: aMem, neighbors: gnbs})
	}
	batchCap := packDreamBatch(capAnchors, capMem)
	// 16 groups * (1 anchor + 5 neighbors) = 96 candidates exactly.
	must(t, len(batchCap.items) == dreamMaxCandidates && len(batchCap.anchors) == 16 && batchCap.nextCursor.Rowid == capAnchors[15].rowid,
		"96-candidate cap failed: items=%d anchors=%d nextCursor=%+v", len(batchCap.items), len(batchCap.anchors), batchCap.nextCursor)
}

func TestDreamOversizedSinglePairSkipsModelAndAdvancesCursor(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := t.TempDir()
	var compCalls atomic.Int32
	svc := openSvc(t, dir, WithCompleter(func(context.Context, string, string, string) (string, error) {
		compCalls.Add(1)
		return `{"proposals":[]}`, nil
	}))
	_, err := svc.SetConfig(ctx, Config{AgentID: "agent-a", DreamIntervalMinutes: 60})
	must(t, err == nil, "config: %v", err)
	actor, err := normalizeActor(Actor{Agent: "agent-a", Project: filepath.Join(dir, "proj")})
	must(t, err == nil, "normalize: %v", err)

	// Two legal <=4096-byte memories whose JSON escaping (<, >, &) expands a single
	// pair beyond dreamMaxPromptRunes (16,000 runes).
	tag := "escmark "
	bodyA := tag + strings.Repeat("<", 1500) + strings.Repeat("&", 1500)
	bodyB := tag + strings.Repeat(">", 1500) + strings.Repeat("&", 1500)
	must(t, len(bodyA) <= 4096 && len(bodyB) <= 4096, "fixtures must be legal <=4096 bytes")
	save(t, svc, actor, Input{Text: bodyA, Scope: ScopeProject})
	save(t, svc, actor, Input{Text: bodyB, Scope: ScopeProject})

	runs, err := svc.Dream(ctx)
	must(t, err == nil && len(runs) == 1 && runs[0].Summary == "无需整理", "oversized dream: err=%v runs=%+v", err, runs)
	must(t, compCalls.Load() == 0, "oversized single pair must never call model: calls=%d", compCalls.Load())
	active, err := svc.ListItems(ctx, "", ScopeProject)
	must(t, err == nil && len(active) == 2, "oversized pair must not be archived: %d", len(active))

	// Cursor must have advanced past both rows so future runs do not livelock.
	bNext, err := svc.loadDreamBatch(ctx, ScopeProject, actor.Project)
	must(t, err == nil && !bNext.hasBatch, "oversized pair livelocked cursor: %+v %v", bNext, err)
}

func TestDreamInFlightNewSaveUnderFrozenClockNotSkipped(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := t.TempDir()
	var nowMs atomic.Int64
	nowMs.Store(1000)
	var svc *Service
	var newMemID string
	var onModel func()
	comp := func(_ context.Context, _, _, _ string) (string, error) {
		if onModel != nil {
			onModel()
		}
		return `{"proposals":[]}`, nil
	}
	svc = openSvc(t, dir, WithNow(func() time.Time { return time.UnixMilli(nowMs.Load()) }), WithCompleter(comp))
	_, err := svc.SetConfig(ctx, Config{AgentID: "agent-a", DreamIntervalMinutes: 60})
	must(t, err == nil, "config: %v", err)
	actor, err := normalizeActor(Actor{Agent: "agent-a", Project: filepath.Join(dir, "proj")})
	must(t, err == nil, "normalize: %v", err)

	m1 := save(t, svc, actor, Input{Text: "frozenpair old one", Scope: ScopeProject})
	save(t, svc, actor, Input{Text: "frozenpair old two", Scope: ScopeProject})
	// Advance cursor past (1000, ...).
	_, err = svc.Dream(ctx)
	must(t, err == nil, "dream1: %v", err)

	// In-place edit bumps m1 to maxActive+1 = 1001 while wall clock stays frozen at 1000.
	must(t, svc.UpdateItem(ctx, m1.ID, "frozenpair old one edited", KindFact) == nil, "edit m1")
	// Trigger dream on the edited m1; while model runs, create a brand-new memory at wall clock 1000.
	onModel = func() {
		onModel = nil
		created := save(t, svc, actor, Input{Text: "brand new inflight memory", Scope: ScopeProject})
		newMemID = created.ID
	}
	_, err = svc.Dream(ctx)
	must(t, err == nil, "dream2: %v", err)
	must(t, newMemID != "", "new memory not created during dream")

	// The next dream batch MUST include the newly created memory.
	bNext, err := svc.loadDreamBatch(ctx, ScopeProject, actor.Project)
	must(t, err == nil && bNext.hasBatch, "in-flight new save was skipped by cursor")
	found := false
	for _, a := range bNext.anchors {
		if a.ID == newMemID {
			found = true
		}
	}
	must(t, found, "new memory %s missing from next batch anchors", newMemID)
}

func TestDreamCorruptedCursorReturnsError(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := t.TempDir()
	svc := openSvc(t, dir)
	actor, err := normalizeActor(Actor{Agent: "agent-a", Project: filepath.Join(dir, "proj")})
	must(t, err == nil, "normalize: %v", err)
	must(t, svc.write(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, "INSERT INTO settings(key,value) VALUES(?,?)", dreamCursorKey(ScopeProject, actor.Project), "{bad-json")
		return err
	}) == nil, "seed bad cursor")

	_, err = loadDreamCursor(ctx, svc.db, ScopeProject, actor.Project)
	must(t, err != nil && strings.Contains(err.Error(), "parse dream cursor"), "expected parse error for corrupted cursor, got %v", err)
}

func TestDreamIsolationLegacyMigrationDisableInFlightAndFTS(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := t.TempDir()
	var nowMs atomic.Int64
	nowMs.Store(10000)
	var svc *Service
	var compCalls atomic.Int32
	var disableMidFlight atomic.Bool
	comp := func(_ context.Context, _, _, user string) (string, error) {
		compCalls.Add(1)
		if disableMidFlight.Load() {
			disableMidFlight.Store(false)
			_, _ = svc.SetConfig(ctx, Config{Enabled: true, DreamEnabled: false, AgentID: "agent-a", DreamIntervalMinutes: 60})
		}
		return mockDuplicateProposals(user, "FTSPAIR"), nil
	}
	svc = openSvc(t, dir, WithNow(func() time.Time { return time.UnixMilli(nowMs.Load()) }), WithCompleter(comp))
	_, err := svc.SetConfig(ctx, Config{Enabled: true, DreamEnabled: true, AgentID: "agent-a", DreamIntervalMinutes: 60})
	must(t, err == nil, "config: %v", err)
	projA, err := normalizeActor(Actor{Agent: "agent-a", Project: filepath.Join(dir, "pa")})
	must(t, err == nil, "normalize projA: %v", err)
	projB, err := normalizeActor(Actor{Agent: "agent-a", Project: filepath.Join(dir, "pb")})
	must(t, err == nil, "normalize projB: %v", err)

	// Cross-project and cross-kind isolation -> 0 model calls.
	save(t, svc, projA, Input{Text: "shared isolation phrase", Kind: KindFact, Scope: ScopeProject})
	save(t, svc, projB, Input{Text: "shared isolation phrase", Kind: KindFact, Scope: ScopeProject})
	save(t, svc, projA, Input{Text: "shared isolation phrase", Kind: KindRule, Scope: ScopeProject})
	_, err = svc.Dream(ctx)
	must(t, err == nil && compCalls.Load() == 0, "cross-scope/kind matched: calls=%d err=%v", compCalls.Load(), err)

	// Migrated old rows with updated < MAX(dream_runs.at) must not trigger autoDream.
	must(t, svc.write(ctx, func(tx *sql.Tx) error {
		old := Memory{ID: "mig-1", Scope: ScopeGlobal, Kind: KindFact, Text: "legacy mig one", Updated: 500, Version: 1}
		old2 := Memory{ID: "mig-2", Scope: ScopeGlobal, Kind: KindFact, Text: "legacy mig two", Updated: 501, Version: 1}
		if err := svc.put(ctx, tx, &old); err != nil {
			return err
		}
		if err := svc.put(ctx, tx, &old2); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, "INSERT INTO dream_runs(id,scope,owner,at,reason,summary,changes,rolled_back) VALUES('mig-run','global','',9000,'manual','done','[]',0)")
		return err
	}) == nil, "seed migrated rows")
	cfg, _ := svc.config(ctx)
	_ = svc.autoDream(ctx, svc.Store, cfg, comp)
	must(t, compCalls.Load() == 0, "migrated old rows triggered autoDream: calls=%d", compCalls.Load())

	// In-flight DreamEnabled=false during idle dream aborts commit and cursor advance.
	nowMs.Store(11000)
	save(t, svc, projA, Input{Text: "FTSPAIR alpha", Scope: ScopeProject})
	save(t, svc, projA, Input{Text: "FTSPAIR alpha v2", Scope: ScopeProject})
	disableMidFlight.Store(true)
	_, ran, err := svc.dreamScope(ctx, cfg, comp, ScopeProject, projA.Project, "idle")
	must(t, err == nil && !ran, "idle dream committed after DreamEnabled=false: ran=%v err=%v", ran, err)
	hits, err := svc.Search(ctx, projA, Query{Query: "FTSPAIR", Limit: 10})
	must(t, err == nil && len(hits) == 2, "idle abort mutated rows: %d", len(hits))

	// Manual Dream() still runs while DreamEnabled=false and keeps memories_fts synced across archive & rollback.
	runs, err := svc.Dream(ctx)
	must(t, err == nil && len(runs) >= 1, "manual dream with DreamEnabled=false failed: %v %+v", err, runs)
	var archivedRunID string
	for _, r := range runs {
		if strings.Contains(r.Summary, "去重合并") {
			archivedRunID = r.ID
		}
	}
	must(t, archivedRunID != "", "expected duplicate merge run: %+v", runs)
	hits, err = svc.Search(ctx, projA, Query{Query: "FTSPAIR", Limit: 10})
	must(t, err == nil && len(hits) == 1, "FTS after archive: %d", len(hits))
	var ftsCount int
	_ = svc.db.QueryRow("SELECT COUNT(*) FROM memories_fts WHERE memories_fts MATCH 'FTSPAIR'").Scan(&ftsCount)
	must(t, ftsCount == 1, "memories_fts out of sync after archive: %d", ftsCount)
	rb, err := svc.RollbackDream(ctx, archivedRunID)
	must(t, err == nil && rb.Restored == 1, "rollback: %v %+v", err, rb)
	hits, err = svc.Search(ctx, projA, Query{Query: "FTSPAIR", Limit: 10})
	must(t, err == nil && len(hits) == 2, "FTS after rollback: %d", len(hits))
}

func BenchmarkDreamLoadBatch10k(b *testing.B) {
	ctx := context.Background()
	for _, nNew := range []int{1, 3, 32} {
		for _, dense := range []bool{false, true} {
			label := fmt.Sprintf("%dNew_NoNeighbor", nNew)
			if dense {
				label = fmt.Sprintf("%dNew_DenseNeighbor", nNew)
			}
			b.Run(label, func(b *testing.B) {
				dir := b.TempDir()
				svc, err := NewService(dir)
				if err != nil {
					b.Fatal(err)
				}
				defer svc.Close()
				actor, err := normalizeActor(Actor{Agent: "bench", Project: filepath.Join(dir, "proj")})
				if err != nil {
					b.Fatal(err)
				}
				const total = 10000
				if err := svc.write(ctx, func(tx *sql.Tx) error {
					for i := 0; i < total; i++ {
						text := fmt.Sprintf("uniqtok%05d body%05d item%05d", i, i, i)
						if dense && i < 120 {
							text = fmt.Sprintf("densecluster sharedtopic entry%03d", i)
						}
						m := Memory{
							ID:      fmt.Sprintf("m-%05d", i),
							Scope:   ScopeProject,
							Owner:   actor.Project,
							Kind:    KindFact,
							Text:    text,
							Updated: int64(1000 + i),
							Version: 1,
						}
						if err := svc.put(ctx, tx, &m); err != nil {
							return err
						}
					}
					// Position cursor so the last nNew rows are pending.
					return saveDreamCursor(ctx, tx, ScopeProject, actor.Project, dreamCursor{
						Updated: int64(1000 + total - nNew - 1),
						Rowid:   math.MaxInt64,
					})
				}); err != nil {
					b.Fatal(err)
				}
				if dense {
					// Rewrite the pending tail rows so they match the dense cluster.
					if err := svc.write(ctx, func(tx *sql.Tx) error {
						for i := total - nNew; i < total; i++ {
							m, err := loadMemory(ctx, tx, fmt.Sprintf("m-%05d", i))
							if err != nil {
								return err
							}
							m.Text = fmt.Sprintf("densecluster sharedtopic pending%03d", i)
							if err := svc.put(ctx, tx, &m); err != nil {
								return err
							}
						}
						return nil
					}); err != nil {
						b.Fatal(err)
					}
				}
				b.ResetTimer()
				var lastItems, lastRunes int
				for i := 0; i < b.N; i++ {
					batch, err := svc.loadDreamBatch(ctx, ScopeProject, actor.Project)
					if err != nil {
						b.Fatal(err)
					}
					lastItems = len(batch.items)
					if lastItems > 0 {
						lastRunes = dreamPromptRunes(batch.items)
					}
				}
				b.ReportMetric(float64(lastItems), "prompt_items")
				b.ReportMetric(float64(lastRunes), "prompt_runes")
			})
		}
	}
}
