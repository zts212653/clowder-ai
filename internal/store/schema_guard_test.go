package store

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// allowedBusinessTables is the explicit allowlist of SQLite tables in Clowder-L's
// main business database.
//
// Clowder-L is a single-process local workbench, not a distributed financial ledger.
// Schema boundaries:
//  1. Adding a new table is allowed when the feature has an independent entity lifecycle
//     or cohesive subsystem state — do not pile sparse columns onto topics/messages just to
//     avoid creating a table (wide tables are monitored via health-check warnings).
//  2. Never introduce multi-headed state machines, empty wrapper tables, persistent Jobs queues,
//     or parallel task ledgers that compete with topics / messages / queue_entries
//     (see AGENTS.md ADR 001 / 003 / 017).
//  3. Align via an RFC Issue first (see CONTRIBUTING.md) and register the table here.
var allowedBusinessTables = map[string]string{
	"agent_seen_messages": "per-agent read cursor for incremental prompt building",
	"agent_sessions":      "per-topic per-agent CLI session resume state",
	"agents":              "configured team members",
	"approvals":           "unified structured decisions and gated side-effect approvals (ADR 017)",
	"cat_group_members":   "per-group remote member devices, public keys and exposed cats",
	"cat_groups":          "local metadata, E2EE key ring and sync cursor for ownerless cat groups",
	"event_receipts":      "idempotency & rate-limit receipts for external ingress (ADR 009)",
	"ingress_sources":     "external webhook source registry (ADR 009)",
	"messages":            "unified public/dm/event/schedule timeline (ADR 001/006/009)",
	"messages_fts":        "FTS5 full-text search virtual table for messages",
	"projects":            "workspace directories",
	"queue_entries":       "pending user/event/handoff topic queue ledger (ADR 017)",
	"quota_snapshots":     "cached CLI quota snapshots",
	"schedules":           "native cron schedules (ADR 015)",
	"settings":            "key-value instance settings",
	"topic_projects":      "M:N topic-project association (ADR 002)",
	"topics":              "conversation topics and lightweight lineage/status fields",
	"work_versions":       "immutable version snapshots for published works (ADR 008)",
	"works":               "explicitly published works library (ADR 008)",
}

func isIgnoredInternalTable(name string) bool {
	if strings.HasPrefix(name, "sqlite_") {
		return true
	}
	// SQLite FTS5 shadow tables automatically created for messages_fts.
	for _, suffix := range []string{"_data", "_idx", "_content", "_docsize", "_config"} {
		if name == "messages_fts"+suffix {
			return true
		}
	}
	return false
}

func diffSchemaTables(actual []string, allowlist map[string]string) (unexpected, missing []string) {
	seen := make(map[string]bool, len(actual))
	for _, name := range actual {
		if isIgnoredInternalTable(name) {
			continue
		}
		seen[name] = true
		if _, ok := allowlist[name]; !ok {
			unexpected = append(unexpected, name)
		}
	}
	for name := range allowlist {
		if !seen[name] {
			missing = append(missing, name)
		}
	}
	sort.Strings(unexpected)
	sort.Strings(missing)
	return unexpected, missing
}

// boundedTimeSeriesTables registers append-only / time-series / snapshot / receipt tables
// in the main SQLite database that MUST enforce bounded retention via DELETE pruning.
var boundedTimeSeriesTables = map[string]struct {
	timeCol     string
	pruneSymbol string
}{
	"quota_snapshots": {timeCol: "recorded_at", pruneSymbol: "PruneQuotaSnapshots"},
	"event_receipts":  {timeCol: "created_at", pruneSymbol: "PruneEventReceipts"},
}

func isTimeSeriesNamedTable(name string) bool {
	lower := strings.ToLower(name)
	for _, kw := range []string{"snapshot", "receipt", "log", "metric", "history", "telemetry", "audit"} {
		if strings.Contains(lower, kw) {
			return true
		}
	}
	return false
}

// TestTimeSeriesTablesHaveRetentionGuard prevents adding unbounded append-only snapshot/log/receipt
// tables without explicit retention pruning (MRSI-001).
func TestTimeSeriesTablesHaveRetentionGuard(t *testing.T) {
	t.Parallel()
	s, err := Open(filepath.Join(t.TempDir(), "ts-retention-guard.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer s.Close()

	// 1. Any allowlisted table with time-series/snapshot naming must be registered with a retention policy.
	for table := range allowedBusinessTables {
		if isTimeSeriesNamedTable(table) {
			if _, ok := boundedTimeSeriesTables[table]; !ok {
				t.Errorf("时序/快照表 %q 尚未在 boundedTimeSeriesTables 登记保留期清理策略，请补齐 Prune 清理逻辑与测试（MRSI-001）", table)
			}
		}
	}

	// 2. Scan production store Go files to verify every registered table has an active DELETE pruning path.
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("readdir: %v", err)
	}
	var prodSources strings.Builder
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		raw, err := os.ReadFile(name)
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		prodSources.Write(raw)
		prodSources.WriteByte('\n')
	}
	allProd := prodSources.String()

	for table, spec := range boundedTimeSeriesTables {
		if _, ok := allowedBusinessTables[table]; !ok {
			t.Errorf("boundedTimeSeriesTables 包含未在 allowedBusinessTables 登记的表 %q", table)
			continue
		}
		cols := queryTableColumns(t, s.db, table)
		if !cols[spec.timeCol] {
			t.Errorf("时序表 %s 缺少声明的时间列 %s", table, spec.timeCol)
		}
		wantDelete := fmt.Sprintf("DELETE FROM %s WHERE %s <", table, spec.timeCol)
		if !strings.Contains(allProd, wantDelete) {
			t.Errorf("时序表 %s 缺少按 %s 清理的 SQL（期望包含 %q）", table, spec.timeCol, wantDelete)
		}
		if !strings.Contains(allProd, "func (s *Store) "+spec.pruneSymbol+"(") {
			t.Errorf("时序表 %s 缺少清理方法 %s", table, spec.pruneSymbol)
		}
	}
}

func TestStoreSchemaTableAllowlist(t *testing.T) {
	t.Parallel()
	s, err := Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer s.Close()

	rows, err := s.db.Query(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
	if err != nil {
		t.Fatalf("query sqlite_master: %v", err)
	}
	defer rows.Close()

	var actual []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatalf("scan table name: %v", err)
		}
		actual = append(actual, name)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate sqlite_master: %v", err)
	}

	unexpected, missing := diffSchemaTables(actual, allowedBusinessTables)
	if len(unexpected) > 0 {
		t.Errorf(
			"新增 SQLite 业务表 %v 未在白名单登记。具备独立实体生命周期或独立子系统内聚状态时允许新建小表，但严禁多头状态机/空壳表，也不为躲建表盲目堆稀疏列（详见 AGENTS.md 与 CONTRIBUTING.md）：请先通过 RFC 对齐后再登记到 internal/store/schema_guard_test.go",
			unexpected,
		)
	}
	if len(missing) > 0 {
		t.Errorf("白名单中包含已不存在的 SQLite 表 %v，请同步清理 internal/store/schema_guard_test.go", missing)
	}
}

func TestDiffSchemaTablesCatchesUnregisteredAndStale(t *testing.T) {
	t.Parallel()
	allow := map[string]string{
		"topics":       "topics",
		"messages_fts": "fts",
		"obsolete":     "removed table",
	}
	actual := []string{
		"sqlite_sequence",
		"topics",
		"messages_fts",
		"messages_fts_data",
		"messages_fts_idx",
		"messages_fts_content",
		"messages_fts_docsize",
		"messages_fts_config",
		"shadow_jobs_queue",
	}

	unexpected, missing := diffSchemaTables(actual, allow)
	if len(unexpected) != 1 || unexpected[0] != "shadow_jobs_queue" {
		t.Fatalf("expected unexpected=[shadow_jobs_queue], got %v", unexpected)
	}
	if len(missing) != 1 || missing[0] != "obsolete" {
		t.Fatalf("expected missing=[obsolete], got %v", missing)
	}
}

func TestStoreNoVariableWidthRFC3339NanoWrites(t *testing.T) {
	t.Parallel()
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("readdir: %v", err)
	}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		raw, err := os.ReadFile(name)
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		if strings.Contains(string(raw), ".Format(time.RFC3339Nano)") {
			t.Errorf("%s uses variable-width .Format(time.RFC3339Nano); use formatSortableTimestamp() so SQLite lexicographic ordering matches nanosecond chronology", name)
		}
	}
}

func TestSortableTimestampColumnsCoverSchema(t *testing.T) {
	t.Parallel()
	s, err := Open(filepath.Join(t.TempDir(), "ts-guard.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer s.Close()

	registered := map[string]map[string]bool{}
	for _, spec := range sortableTimestampColumns {
		if registered[spec.table] == nil {
			registered[spec.table] = map[string]bool{}
		}
		for _, col := range spec.cols {
			registered[spec.table][col] = true
		}
	}

	for table := range allowedBusinessTables {
		if table == "messages_fts" {
			continue
		}
		rows, err := s.db.Query(fmt.Sprintf(`PRAGMA table_info(%s)`, table))
		if err != nil {
			t.Fatalf("PRAGMA table_info(%s): %v", table, err)
		}
		for rows.Next() {
			var cid int
			var colName, colType string
			var notNull, pk int
			var dflt any
			if err := rows.Scan(&cid, &colName, &colType, &notNull, &dflt, &pk); err != nil {
				_ = rows.Close()
				t.Fatalf("scan table_info(%s): %v", table, err)
			}
			if strings.HasSuffix(colName, "_at") && strings.EqualFold(colType, "TEXT") {
				if !registered[table][colName] {
					t.Errorf("timestamp column %s.%s is missing from sortableTimestampColumns in internal/store/store.go", table, colName)
				}
			}
		}
		_ = rows.Close()
	}
}

func queryTableColumns(t *testing.T, db *sql.DB, table string) map[string]bool {
	t.Helper()
	rows, err := db.Query(fmt.Sprintf(`PRAGMA table_info(%s)`, table))
	if err != nil {
		t.Fatalf("PRAGMA table_info(%s): %v", table, err)
	}
	defer rows.Close()
	cols := map[string]bool{}
	for rows.Next() {
		var cid int
		var colName, colType string
		var notNull, pk int
		var dflt any
		if err := rows.Scan(&cid, &colName, &colType, &notNull, &dflt, &pk); err != nil {
			t.Fatalf("scan table_info(%s): %v", table, err)
		}
		cols[colName] = true
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate table_info(%s): %v", table, err)
	}
	return cols
}

// TestStoreSchemaCreateCoversMigrations guarantees CREATE TABLE definitions in store_schema.go
// stay strictly in sync with columnMigrationStatements in store_migrations.go (catching both
// ADD COLUMN migrations missing from CREATE TABLE and DROP COLUMN migrations still lingering).
func TestStoreSchemaCreateCoversMigrations(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()

	rawDB, err := sql.Open("sqlite", filepath.Join(dir, "base.db"))
	if err != nil {
		t.Fatalf("open base sqlite: %v", err)
	}
	defer rawDB.Close()
	if _, err := rawDB.Exec(coreSchemaSQL); err != nil {
		t.Fatalf("exec coreSchemaSQL: %v", err)
	}
	if _, err := rawDB.Exec(featureSchemaSQL); err != nil {
		t.Fatalf("exec featureSchemaSQL: %v", err)
	}

	fullStore, err := Open(filepath.Join(dir, "full.db"))
	if err != nil {
		t.Fatalf("open migrated store: %v", err)
	}
	defer fullStore.Close()

	tables := make([]string, 0, len(allowedBusinessTables))
	for tbl := range allowedBusinessTables {
		if tbl != "messages_fts" {
			tables = append(tables, tbl)
		}
	}
	sort.Strings(tables)

	for _, table := range tables {
		baseCols := queryTableColumns(t, rawDB, table)
		fullCols := queryTableColumns(t, fullStore.db, table)

		var missingInCreate, staleInCreate []string
		for col := range fullCols {
			if !baseCols[col] {
				missingInCreate = append(missingInCreate, col)
			}
		}
		for col := range baseCols {
			if !fullCols[col] {
				staleInCreate = append(staleInCreate, col)
			}
		}
		sort.Strings(missingInCreate)
		sort.Strings(staleInCreate)

		if len(missingInCreate) > 0 {
			t.Errorf("表 %s 存在仅在 store_migrations.go 新增、漏写进 store_schema.go CREATE TABLE 的列：%v", table, missingInCreate)
		}
		if len(staleInCreate) > 0 {
			t.Errorf("表 %s 存在已在 store_migrations.go DROP COLUMN、仍残留在 store_schema.go CREATE TABLE 的列：%v", table, staleInCreate)
		}
	}
}

func TestSchemaPlanAMigrationsAndHotHandoverCompat(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "plan-a.db")

	s, err := Open(dbPath)
	if err != nil {
		t.Fatalf("open fresh store: %v", err)
	}

	// 1. Fresh DB: auto_hops_used is gone, queue_* columns exist, and deprecated
	// work_ref_json / decision_json columns stay present during two-version removal (ADR 014).
	topicCols := queryTableColumns(t, s.db, "topics")
	if topicCols["auto_hops_used"] {
		t.Fatalf("expected topics.auto_hops_used to be removed")
	}
	for _, want := range []string{"queue_paused", "queue_pause_reason", "queue_revision"} {
		if !topicCols[want] {
			t.Fatalf("expected topics.%s to exist", want)
		}
	}
	msgCols := queryTableColumns(t, s.db, "messages")
	for _, keep := range []string{"work_ref_json", "decision_json", "work_refs_json"} {
		if !msgCols[keep] {
			t.Fatalf("expected messages.%s to remain present for ADR 014 hot-handover compatibility", keep)
		}
	}

	// 2. New writes stop populating work_ref_json and decision_json, writing only work_refs_json.
	tp, err := s.CreateTopic(ctx, Topic{Title: "Plan A"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	created, err := s.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		SenderType: SenderSystem,
		WorkRefs: []WorkCardRef{{
			WorkID: "wk-new", Slug: "new-work", Title: "New Work", Kind: WorkKindHTML, Version: 1, FileName: "a.html",
		}},
		Status: StatusComplete,
	})
	if err != nil {
		t.Fatalf("create message: %v", err)
	}
	var rawWorkRef, rawWorkRefs, rawDecision string
	if err := s.db.QueryRowContext(ctx, `SELECT work_ref_json, work_refs_json, decision_json FROM messages WHERE id = ?`, created.ID).
		Scan(&rawWorkRef, &rawWorkRefs, &rawDecision); err != nil {
		t.Fatalf("query raw columns: %v", err)
	}
	if rawWorkRef != "" || rawDecision != "" {
		t.Fatalf("expected deprecated columns to stay empty on new writes, got work_ref_json=%q decision_json=%q", rawWorkRef, rawDecision)
	}
	if !strings.Contains(rawWorkRefs, `"wk-new"`) {
		t.Fatalf("expected work_refs_json to contain wk-new, got %q", rawWorkRefs)
	}

	// 3. Simulate legacy DB rows:
	// - re-add auto_hops_used on topics
	// - insert legacy row with only work_ref_json populated
	// - insert row with both work_ref_json (v1) and work_refs_json (v2) to ensure backfill never downgrades
	if _, err := s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN auto_hops_used INTEGER NOT NULL DEFAULT 3`); err != nil {
		t.Fatalf("simulate legacy auto_hops_used: %v", err)
	}
	legacyV1 := `{"workId":"wk-legacy","slug":"legacy","title":"Legacy","kind":"html","version":1,"fileName":"old.html"}`
	newerV2 := `[{"workId":"wk-both","slug":"both","title":"Both","kind":"html","version":2,"fileName":"v2.html"}]`
	olderV1 := `{"workId":"wk-both","slug":"both","title":"Both","kind":"html","version":1,"fileName":"v1.html"}`
	nowStr := formatSortableTimestamp(created.CreatedAt)
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO messages (id, topic_id, seq, channel, sender_type, content, work_ref_json, work_refs_json, status, created_at)
		VALUES ('m-legacy', ?, 2, 'public', 'system', '', ?, '[]', 'complete', ?)`,
		tp.ID, legacyV1, nowStr,
	); err != nil {
		t.Fatalf("insert legacy row: %v", err)
	}
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO messages (id, topic_id, seq, channel, sender_type, content, work_ref_json, work_refs_json, status, created_at)
		VALUES ('m-both', ?, 3, 'public', 'agent', 'hi', ?, ?, 'complete', ?)`,
		tp.ID, olderV1, newerV2, nowStr,
	); err != nil {
		t.Fatalf("insert both row: %v", err)
	}
	_ = s.Close()

	// 4. OpenReadOnly before migration still surfaces legacy work_ref_json via scan fallback.
	ro, err := OpenReadOnly(dbPath)
	if err != nil {
		t.Fatalf("open read-only: %v", err)
	}
	roLegacy, err := ro.GetMessage(ctx, "m-legacy")
	if err != nil || len(roLegacy.WorkRefs) != 1 || roLegacy.WorkRefs[0].WorkID != "wk-legacy" {
		_ = ro.Close()
		t.Fatalf("OpenReadOnly should fall back to work_ref_json, got %+v err=%v", roLegacy.WorkRefs, err)
	}
	roBoth, err := ro.GetMessage(ctx, "m-both")
	if err != nil || len(roBoth.WorkRefs) != 1 || roBoth.WorkRefs[0].Version != 2 {
		_ = ro.Close()
		t.Fatalf("OpenReadOnly should keep work_refs_json v2 without duplicating v1, got %+v err=%v", roBoth.WorkRefs, err)
	}
	_ = ro.Close()

	// 5. Re-open via Open: auto_hops_used is dropped and m-legacy is backfilled into work_refs_json idempotently.
	s2, err := Open(dbPath)
	if err != nil {
		t.Fatalf("re-open migrated store: %v", err)
	}
	defer s2.Close()

	if queryTableColumns(t, s2.db, "topics")["auto_hops_used"] {
		t.Fatalf("expected auto_hops_used to be dropped on re-open")
	}
	var backfilled string
	if err := s2.db.QueryRowContext(ctx, `SELECT work_refs_json FROM messages WHERE id = 'm-legacy'`).Scan(&backfilled); err != nil {
		t.Fatalf("query backfilled work_refs_json: %v", err)
	}
	if !strings.Contains(backfilled, `"wk-legacy"`) {
		t.Fatalf("expected m-legacy work_refs_json backfill, got %q", backfilled)
	}
	gotLegacy, err := s2.GetMessage(ctx, "m-legacy")
	if err != nil || len(gotLegacy.WorkRefs) != 1 || gotLegacy.WorkRefs[0].WorkID != "wk-legacy" {
		t.Fatalf("expected single backfilled WorkRef, got %+v err=%v", gotLegacy.WorkRefs, err)
	}
	gotBoth, err := s2.GetMessage(ctx, "m-both")
	if err != nil || len(gotBoth.WorkRefs) != 1 || gotBoth.WorkRefs[0].Version != 2 {
		t.Fatalf("expected existing work_refs_json v2 preserved, got %+v err=%v", gotBoth.WorkRefs, err)
	}

	// 6. Cross-connection next-release simulation (ADR 014): while s2 (this release) is alive and
	// draining on the same WAL DB, a successor connection drops decision_json and work_ref_json.
	// Every live read/update projection on s2 must degrade cleanly to work_refs_json-only.
	nextDB, err := sql.Open("sqlite", fmt.Sprintf("file:%s?_pragma=busy_timeout(5000)", dbPath))
	if err != nil {
		t.Fatalf("open simulated successor connection: %v", err)
	}
	defer nextDB.Close()
	if _, err := nextDB.ExecContext(ctx, `ALTER TABLE messages DROP COLUMN decision_json`); err != nil {
		t.Fatalf("successor DROP COLUMN decision_json: %v", err)
	}
	if _, err := nextDB.ExecContext(ctx, `ALTER TABLE messages DROP COLUMN work_ref_json`); err != nil {
		t.Fatalf("successor DROP COLUMN work_ref_json: %v", err)
	}

	afterGet, err := s2.GetMessage(ctx, "m-legacy")
	if err != nil || len(afterGet.WorkRefs) != 1 || afterGet.WorkRefs[0].WorkID != "wk-legacy" {
		t.Fatalf("live GetMessage after successor DROP work_ref_json failed: msg=%+v err=%v", afterGet, err)
	}
	afterList, err := s2.ListMessages(ctx, tp.ID, 0)
	if err != nil || len(afterList) != 3 {
		t.Fatalf("live ListMessages after successor DROP work_ref_json failed: n=%d err=%v", len(afterList), err)
	}
	afterPage, err := s2.ListMessagesPage(ctx, tp.ID, MessagePageOptions{Limit: 10})
	if err != nil || len(afterPage.Messages) != 3 {
		t.Fatalf("live ListMessagesPage after successor DROP work_ref_json failed: n=%d err=%v", len(afterPage.Messages), err)
	}
	afterRecent, err := s2.ListRecentMessages(ctx, tp.ID, 5)
	if err != nil || len(afterRecent) != 3 {
		t.Fatalf("live ListRecentMessages after successor DROP work_ref_json failed: n=%d err=%v", len(afterRecent), err)
	}
	afterLatest, err := s2.LatestPublicMessagesByTopic(ctx)
	if err != nil || afterLatest[tp.ID].ID != "m-both" {
		t.Fatalf("live LatestPublicMessagesByTopic after successor DROP work_ref_json failed: got=%+v err=%v", afterLatest, err)
	}
	afterUpsert, err := s2.UpsertMessageWorkRef(ctx, created.ID, WorkCardRef{
		WorkID: "wk-new", Slug: "new-work", Title: "New Work v2", Kind: WorkKindHTML, Version: 2, FileName: "b.html",
	})
	if err != nil || len(afterUpsert.WorkRefs) != 1 || afterUpsert.WorkRefs[0].Version != 2 {
		t.Fatalf("live UpsertMessageWorkRef after successor DROP work_ref_json failed: got=%+v err=%v", afterUpsert, err)
	}

	// OpenReadOnly on a post-DROP database also initializes hasWorkRefCol=false and reads cleanly.
	roPostDrop, err := OpenReadOnly(dbPath)
	if err != nil {
		t.Fatalf("OpenReadOnly post-drop: %v", err)
	}
	defer roPostDrop.Close()
	roGot, err := roPostDrop.GetMessage(ctx, created.ID)
	if err != nil || len(roGot.WorkRefs) != 1 || roGot.WorkRefs[0].Version != 2 {
		t.Fatalf("OpenReadOnly post-drop GetMessage failed: got=%+v err=%v", roGot, err)
	}
}
