package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// columnMigrationStatements holds idempotent ALTER/INDEX/backfill statements
// executed in strict historical order on existing Clowder-L SQLite databases.
var columnMigrationStatements = []string{
	`ALTER TABLE approvals ADD COLUMN attention_json TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN external_key TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN schedule_id TEXT NOT NULL DEFAULT ''`,
	`CREATE INDEX IF NOT EXISTS idx_topics_schedule_id ON topics(schedule_id) WHERE schedule_id != ''`,
	`ALTER TABLE messages ADD COLUMN schedule_meta_json TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN title_source TEXT NOT NULL DEFAULT ''`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_topics_external_key ON topics(external_key) WHERE external_key != ''`,
	`ALTER TABLE topics ADD COLUMN lead_agent_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN endless_mode INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE topics ADD COLUMN endless_rounds INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE topics ADD COLUMN endless_goal TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN endless_goal_source TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN agent_efforts_json TEXT NOT NULL DEFAULT '{}'`,
	`ALTER TABLE topics ADD COLUMN queue_paused INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE topics ADD COLUMN queue_pause_reason TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN queue_revision INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE topics ADD COLUMN needs_reply_note TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN last_read_seq INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE topics ADD COLUMN manual_unread INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE topics ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE topics ADD COLUMN archived_at TEXT NOT NULL DEFAULT ''`,
	`CREATE INDEX IF NOT EXISTS idx_topics_archived_status ON topics(archived_at, status)`,
	`ALTER TABLE topics ADD COLUMN last_activity_at TEXT NOT NULL DEFAULT ''`,
	`UPDATE topics
		SET last_activity_at = COALESCE(
			(SELECT m.created_at FROM messages m WHERE m.topic_id = topics.id AND (m.channel = '' OR m.channel = 'public') ORDER BY m.seq DESC LIMIT 1),
			NULLIF(updated_at, ''),
			created_at
		)
		WHERE last_activity_at = ''`,
	`ALTER TABLE topics ADD COLUMN source_topic_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN source_message_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN spawn_depth INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE topics ADD COLUMN return_topic_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN return_agent_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agents ADD COLUMN custom_name INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE agents ADD COLUMN avatar TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agents ADD COLUMN account_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agents ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agents ADD COLUMN codex_service_tier TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agent_sessions ADD COLUMN last_effort TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agent_sessions ADD COLUMN last_context_hash TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agents ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE agents ADD COLUMN profile_json TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN channel TEXT NOT NULL DEFAULT 'public'`,
	`ALTER TABLE messages ADD COLUMN recipient_agent_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN peer_topic_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN peer_topic_title TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN peer_direction TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN ping_reason TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'`,
	`CREATE INDEX IF NOT EXISTS idx_messages_with_attachments ON messages(topic_id) WHERE attachments_json != '' AND attachments_json != '[]'`,
	`ALTER TABLE messages ADD COLUMN work_refs_json TEXT NOT NULL DEFAULT '[]'`,
	`ALTER TABLE messages ADD COLUMN event_meta_json TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN approval_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN stream_rev INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE projects ADD COLUMN path_key TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE projects ADD COLUMN topic_groups_json TEXT NOT NULL DEFAULT '[]'`,
	`ALTER TABLE topics ADD COLUMN group_name TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topic_projects ADD COLUMN position INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE schedules ADD COLUMN check_cmd TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE schedules ADD COLUMN check_timeout_sec INTEGER NOT NULL DEFAULT 30`,
	`ALTER TABLE schedules ADD COLUMN last_check_at TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE schedules ADD COLUMN last_check_status TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE schedules ADD COLUMN last_check_summary TEXT NOT NULL DEFAULT ''`,
	// compat(sunset: 2027-03-01): remove legacy DROP COLUMN migrations for pre-2.0.50 schemas.
	`ALTER TABLE agents DROP COLUMN restrictions_json`,
	`ALTER TABLE agents DROP COLUMN role`,
	`ALTER TABLE agents DROP COLUMN persona`,
	`ALTER TABLE topics DROP COLUMN auto_hops_used`,
	// compat(ADR 014): topics.dm_count_used stopped being read/written in this release; DROP COLUMN in next release.
	`ALTER TABLE messages DROP COLUMN decision_json`,
	`ALTER TABLE cat_group_members ADD COLUMN avatar TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE cat_groups ADD COLUMN direct_peer_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE cat_groups ADD COLUMN owner_device_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE work_versions ADD COLUMN image_items_json TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN title_history TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN quote_json TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE queue_entries ADD COLUMN quote_json TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE schedules ADD COLUMN silent INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE topics ADD COLUMN muted INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE agents ADD COLUMN routes_json TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agents ADD COLUMN route_policy TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agent_sessions ADD COLUMN route_json TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE ingress_sources ADD COLUMN relay_enabled INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE ingress_sources ADD COLUMN relay_token TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE ingress_sources ADD COLUMN wake_pattern TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE ingress_sources ADD COLUMN wake_cooldown_sec INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE ingress_sources ADD COLUMN wake_check_cmd TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE ingress_sources ADD COLUMN wake_check_timeout_sec INTEGER NOT NULL DEFAULT 30`,
	`ALTER TABLE ingress_sources ADD COLUMN wake_fallback_mode TEXT NOT NULL DEFAULT 'record'`,
	`ALTER TABLE topics ADD COLUMN last_message_preview TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN last_message_sender TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN fresh_loop_mode INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE topics ADD COLUMN fresh_loop_rounds INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE topics ADD COLUMN fresh_loop_prompt TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN fresh_loop_user_seq INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE agents ADD COLUMN claude_cache_ttl TEXT NOT NULL DEFAULT ''`,
}

func (s *Store) migrate(ctx context.Context) error {
	if err := s.migrateBaseSchema(ctx); err != nil {
		return err
	}
	s.migrateColumnAdditions(ctx)
	if err := s.migrateDropLegacyWorkRefColumn(ctx); err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx, usageIndexSQL); err != nil {
		return fmt.Errorf("create usage index: %w", err)
	}
	s.migrateLegacyStatusesAndAgents(ctx)
	if err := s.migrateSearchFTS(ctx); err != nil {
		return err
	}
	if err := s.migrateSeenMessagesBackfill(ctx); err != nil {
		return err
	}
	if err := s.migrateAgentCustomNames(ctx); err != nil {
		return err
	}
	if err := s.migrateSortableTimestamps(ctx); err != nil {
		return err
	}
	if err := s.migrateProjectPathKeys(ctx); err != nil {
		return err
	}
	if err := s.migrateTopicTitleHistoryBackfill(ctx); err != nil {
		return err
	}
	if err := s.migrateTopicLastMessagePreviews(ctx); err != nil {
		return err
	}
	s.migrateDropZombieTables(ctx)
	return s.migrateCompactOversizedToolEvents(ctx)
}

// migrateDropZombieTables removes long-retired legacy tables that have zero references in
// current business code while preserving hot-handover compatibility (ADR 014).
func (s *Store) migrateDropZombieTables(ctx context.Context) {
	_, _ = s.db.ExecContext(ctx, `DROP TABLE IF EXISTS checklist_items`)
	_, _ = s.db.ExecContext(ctx, `DROP TABLE IF EXISTS topic_tags`)
	// Drop legacy empty `memories` table from pre-ADR-022 databases (long-term memories
	// now live exclusively in the separate memory.db). Guard on empty count for safety.
	var exists int
	if err := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='memories')`).Scan(&exists); err == nil && exists == 1 {
		var rows int
		if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM memories`).Scan(&rows); err == nil && rows == 0 {
			_, _ = s.db.ExecContext(ctx, `DROP TABLE IF EXISTS memories`)
		}
	}
}

const settingToolEventsCompactedV1 = "maintenance_tool_events_compacted_v1"

// migrateCompactOversizedToolEvents performs a one-time idempotent compaction of historical
// completed messages whose tool_events_json exceeded MaxPersistedToolEventsBytes.
func (s *Store) migrateCompactOversizedToolEvents(ctx context.Context) error {
	val, err := s.GetSetting(ctx, settingToolEventsCompactedV1)
	if err != nil || val == "1" {
		return err
	}
	rows, err := s.db.QueryContext(ctx,
		`SELECT id, tool_events_json FROM messages WHERE status != ? AND length(CAST(tool_events_json AS BLOB)) > ? ORDER BY rowid ASC`,
		string(StatusStreaming), MaxPersistedToolEventsBytes,
	)
	if err != nil {
		return fmt.Errorf("query oversized tool_events_json: %w", err)
	}
	type item struct{ id, raw string }
	var batch []item
	for rows.Next() {
		var id, raw string
		if err := rows.Scan(&id, &raw); err != nil {
			_ = rows.Close()
			return err
		}
		var evs []ToolEvent
		if json.Unmarshal([]byte(raw), &evs) != nil {
			continue
		}
		if _, next := compactToolEventsWithBudget(evs, MaxPersistedToolEventsBytes); len(next) < len(raw) {
			batch = append(batch, item{id: id, raw: string(next)})
		}
	}
	err = rows.Err()
	_ = rows.Close()
	if err != nil {
		return err
	}
	if len(batch) > 0 {
		tx, err := s.db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		for _, it := range batch {
			if _, err := tx.ExecContext(ctx, `UPDATE messages SET tool_events_json = ? WHERE id = ? AND status != ?`, it.raw, it.id, string(StatusStreaming)); err != nil {
				_ = tx.Rollback()
				return err
			}
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	return s.SetSetting(ctx, settingToolEventsCompactedV1, "1")
}

func (s *Store) migrateBaseSchema(ctx context.Context) error {
	if _, err := s.db.ExecContext(ctx, coreSchemaSQL); err != nil {
		return fmt.Errorf("migrate schema: %w", err)
	}
	if _, err := s.db.ExecContext(ctx, featureSchemaSQL); err != nil {
		return fmt.Errorf("migrate schema: %w", err)
	}
	return nil
}

func (s *Store) migrateColumnAdditions(ctx context.Context) {
	for _, stmt := range columnMigrationStatements {
		_, _ = s.db.ExecContext(ctx, stmt)
	}
}

// compat(sunset: 2027-03-01): drop work_ref_json after backfilling work_refs_json once pre-2.0.50 databases have migrated.
// migrateDropLegacyWorkRefColumn backfills singular work_ref_json into work_refs_json and drops
// the legacy column only if the backfill succeeds, so failed backfills never lose work refs (ADR 014).
func (s *Store) migrateDropLegacyWorkRefColumn(ctx context.Context) error {
	if !s.hasMessageColumn(ctx, "work_ref_json") {
		return nil
	}
	if _, err := s.db.ExecContext(ctx, `UPDATE messages
		SET work_refs_json = '[' || trim(work_ref_json) || ']'
		WHERE trim(work_ref_json) != ''
		  AND substr(trim(work_ref_json), 1, 1) = '{'
		  AND (work_refs_json = '' OR work_refs_json = '[]')`); err != nil {
		return fmt.Errorf("backfill work_refs_json from work_ref_json: %w", err)
	}
	if _, err := s.db.ExecContext(ctx, `ALTER TABLE messages DROP COLUMN work_ref_json`); err != nil {
		return fmt.Errorf("drop messages.work_ref_json: %w", err)
	}
	return nil
}

// compat(sunset: 2027-03-01): drop legacy status/agy/starter-alias normalization once pre-2.0.50 databases have migrated.
func (s *Store) migrateLegacyStatusesAndAgents(ctx context.Context) {
	// Normalize legacy topic statuses: `done` -> `idle`, and passive legacy `needs_reply` -> `idle`.
	_, _ = s.db.ExecContext(ctx, `UPDATE topics SET status = 'idle' WHERE status = 'done'`)
	_, _ = s.db.ExecContext(ctx, `
		UPDATE topics
		SET status = 'idle', status_note = ''
		WHERE status = 'needs_reply'
		  AND needs_reply_note = ''
		  AND (
		    status_note = ''
		    OR status_note IN ('等待第一条消息', '已手动停止', '已暂停自动接力')
		    OR status_note LIKE '%已回复%'
		    OR status_note LIKE '%等你查看%'
		  )`)
	// Rename legacy "agy" harness/default agent to "antigravity".
	_, _ = s.db.ExecContext(ctx, `UPDATE agents SET adapter = 'antigravity' WHERE adapter = 'agy'`)
	_, _ = s.db.ExecContext(ctx, `
		UPDATE agents
		SET id = 'antigravity',
		    name = CASE WHEN name = 'agy' THEN 'antigravity' ELSE name END,
		    display_name = CASE WHEN UPPER(display_name) = 'AGY' THEN 'Antigravity' ELSE display_name END,
		    aliases_json = CASE WHEN aliases_json = '["agy","antigravity"]' THEN '["antigravity","agy"]' ELSE aliases_json END
		WHERE id = 'agy'
		  AND NOT EXISTS (SELECT 1 FROM agents WHERE id = 'antigravity')`)
	_, _ = s.db.ExecContext(ctx, `
		UPDATE messages
		SET agent_id = 'antigravity',
		    sender_name = CASE WHEN UPPER(sender_name) = 'AGY' THEN 'Antigravity' ELSE sender_name END
		WHERE agent_id = 'agy'
		  AND NOT EXISTS (SELECT 1 FROM agents WHERE id = 'agy')`)
	_, _ = s.db.ExecContext(ctx, `
		UPDATE messages
		SET recipient_agent_id = 'antigravity'
		WHERE recipient_agent_id = 'agy'
		  AND NOT EXISTS (SELECT 1 FROM agents WHERE id = 'agy')`)
	_, _ = s.db.ExecContext(ctx, `
		UPDATE topics
		SET lead_agent_id = 'antigravity'
		WHERE lead_agent_id = 'agy'
		  AND NOT EXISTS (SELECT 1 FROM agents WHERE id = 'agy')`)
	// Normalize legacy starter agent handles/aliases (remove baked-in model names and match DisplayName).
	for _, m := range []struct {
		id         string
		oldName    string
		newName    string
		oldAliases []string
	}{
		{"claude", "claude", "Claude", []string{`["claude","opus","sonnet"]`, `["claude"]`}},
		{"codex", "codex", "Codex", []string{`["codex","gpt"]`, `["codex"]`}},
		{"devin", "devin", "Devin", []string{`["devin"]`}},
		{"antigravity", "antigravity", "Antigravity", []string{`["antigravity","agy"]`, `["agy","antigravity"]`, `["antigravity"]`}},
		{"gemini", "gemini", "Gemini", []string{`["gemini"]`}},
		{"deepseek", "deepseek", "DeepSeek", []string{`["deepseek","ds"]`, `["deepseek"]`}},
	} {
		_, _ = s.db.ExecContext(ctx,
			`UPDATE agents SET name = ? WHERE id = ? AND name = ? AND display_name = ?`,
			m.newName, m.id, m.oldName, m.newName,
		)
		for _, oldA := range m.oldAliases {
			_, _ = s.db.ExecContext(ctx,
				`UPDATE agents SET aliases_json = '[]' WHERE id = ? AND aliases_json = ?`,
				m.id, oldA,
			)
		}
	}
}

const settingSortableTimestampsMigrated = "schema_sortable_timestamps_migrated"

// compat(sunset: 2027-03-01): drop legacy non-canonical timestamp normalization after pre-2.0.50 databases retire.
// migrateSortableTimestamps idempotently normalizes legacy variable-width RFC3339Nano
// timestamps (e.g. "2026-12-19T12:03:30.59Z" or "+08:00") into fixed 30-byte UTC
// ("2006-01-02T15:04:05.000000000Z"). Fast pure-SQL updates handle standard UTC rows
// in place, with a Go fallback for any non-UTC offset rows.
func (s *Store) migrateSortableTimestamps(ctx context.Context) error {
	val, err := s.GetSetting(ctx, settingSortableTimestampsMigrated)
	if err != nil {
		return err
	}
	if val == "1" {
		return nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin sortable timestamp migration: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	for _, spec := range sortableTimestampColumns {
		for _, col := range spec.cols {
			if err := normalizeSortableTimestampColumn(ctx, tx, spec.table, col); err != nil {
				return err
			}
		}
	}

	if _, err := tx.ExecContext(ctx, upsertSettingSQL, settingSortableTimestampsMigrated, "1", formatSortableTimestamp(s.nowUTC())); err != nil {
		return fmt.Errorf("mark sortable timestamp migration: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit sortable timestamp migration: %w", err)
	}
	return nil
}

func normalizeSortableTimestampColumn(ctx context.Context, tx *sql.Tx, table, col string) error {
	// Whole-second UTC: "2026-12-19T12:03:30Z" -> "2026-12-19T12:03:30.000000000Z"
	if _, err := tx.ExecContext(ctx, fmt.Sprintf(`
		UPDATE %s
		SET %s = substr(%s, 1, 19) || '.000000000Z'
		WHERE length(%s) = 20 AND substr(%s, 20, 1) = 'Z'`,
		table, col, col, col, col,
	)); err != nil {
		return fmt.Errorf("normalize whole-second %s.%s: %w", table, col, err)
	}
	// Trimmed fractional UTC: "2026-12-19T12:03:30.59Z" -> "2026-12-19T12:03:30.590000000Z"
	if _, err := tx.ExecContext(ctx, fmt.Sprintf(`
		UPDATE %s
		SET %s = substr(%s, 1, length(%s) - 1) || substr('000000000', 1, 30 - length(%s)) || 'Z'
		WHERE length(%s) BETWEEN 22 AND 29 AND substr(%s, 20, 1) = '.' AND substr(%s, -1, 1) = 'Z'`,
		table, col, col, col, col, col, col, col,
	)); err != nil {
		return fmt.Errorf("normalize fractional %s.%s: %w", table, col, err)
	}
	// Fallback for any remaining non-canonical timestamps (e.g. non-UTC timezone offsets).
	rows, err := tx.QueryContext(ctx, fmt.Sprintf(`
		SELECT rowid, %s FROM %s
		WHERE %s != '' AND NOT (length(%s) = 30 AND substr(%s, 20, 1) = '.' AND substr(%s, 30, 1) = 'Z')`,
		col, table, col, col, col, col,
	))
	if err != nil {
		return fmt.Errorf("scan non-canonical %s.%s: %w", table, col, err)
	}
	type rowFix struct {
		rowid int64
		fixed string
	}
	var fixes []rowFix
	for rows.Next() {
		var rowid int64
		var raw string
		if sErr := rows.Scan(&rowid, &raw); sErr != nil {
			_ = rows.Close()
			return sErr
		}
		if parsed := parseStoredTime(raw); !parsed.IsZero() {
			fixes = append(fixes, rowFix{rowid: rowid, fixed: formatSortableTimestamp(parsed)})
		}
	}
	if rErr := rows.Err(); rErr != nil {
		_ = rows.Close()
		return rErr
	}
	_ = rows.Close()
	for _, f := range fixes {
		if _, err := tx.ExecContext(ctx, fmt.Sprintf(`UPDATE %s SET %s = ? WHERE rowid = ?`, table, col), f.fixed, f.rowid); err != nil {
			return fmt.Errorf("update fallback %s.%s rowid=%d: %w", table, col, f.rowid, err)
		}
	}
	return nil
}

// compat(sunset: 2027-03-01): drop one-time custom_name backfill for pre-2.0.50 agents.
// migrateAgentCustomNames marks pre-existing agents that were manually renamed away from
// their adapter's canonical starter name so switching UI styles preserves custom names.
func (s *Store) migrateAgentCustomNames(ctx context.Context) error {
	val, err := s.GetSetting(ctx, settingAgentCustomNameMigrated)
	if err != nil {
		return err
	}
	if val == "1" {
		return nil
	}
	agents, err := s.ListAgents(ctx)
	if err != nil {
		return err
	}
	for _, a := range agents {
		if a.CustomName {
			continue
		}
		minName := MinimalAdapterName(a.Adapter)
		if minName == "" {
			continue
		}
		if !strings.EqualFold(strings.TrimSpace(a.DisplayName), minName) {
			if _, err := s.db.ExecContext(ctx, `UPDATE agents SET custom_name = 1 WHERE id = ?`, a.ID); err != nil {
				return err
			}
		}
	}
	return s.SetSetting(ctx, settingAgentCustomNameMigrated, "1")
}

// compat(sunset: 2027-03-01): drop one-time pre-seen-tracking backfill for pre-2.0.50 sessions.
// migrateSeenMessagesBackfill performs a one-time conservative backfill for pre-existing
// agent_sessions created before exact per-message seen tracking existed.
// It only marks messages the agent definitely saw (its own completed messages and their
// direct trigger messages), leaving other peers' messages unmarked so any previously
// skipped peer replies (e.g. late-finishing concurrent turns) are cleanly recovered.
func (s *Store) migrateSeenMessagesBackfill(ctx context.Context) error {
	val, err := s.GetSetting(ctx, "schema_seen_messages_backfilled")
	if err != nil {
		return err
	}
	if val == "1" {
		return nil
	}
	now := formatSortableTimestamp(time.Now())
	_, err = s.db.ExecContext(ctx, `
		INSERT OR IGNORE INTO agent_seen_messages (topic_id, agent_id, message_id, seen_at)
		SELECT s.topic_id, s.agent_id, m.id, ?
		FROM agent_sessions s
		JOIN messages m ON m.topic_id = s.topic_id
		WHERE s.cli_session_id != ''
		  AND m.status != 'streaming'
		  AND (
		    (m.sender_type = 'agent' AND m.agent_id = s.agent_id AND m.routing_note != 'proactive' AND m.routing_note NOT LIKE 'proactive:%')
		    OR m.id IN (
		      SELECT own.trigger_message_id
		      FROM messages own
		      WHERE own.topic_id = s.topic_id
		        AND own.sender_type = 'agent'
		        AND own.agent_id = s.agent_id
		        AND own.trigger_message_id != ''
		    )
		  )`, now)
	if err != nil {
		return err
	}
	return s.SetSetting(ctx, "schema_seen_messages_backfilled", "1")
}

type projectMigrationRow struct {
	id          string
	path        string
	pathKey     string
	topicGroups []string
	createdAt   string
	createdTime time.Time
}

func loadProjectMigrationRows(ctx context.Context, q queryRunner) ([]projectMigrationRow, error) {
	rows, err := q.QueryContext(ctx, `SELECT id, path, path_key, topic_groups_json, created_at FROM projects ORDER BY created_at ASC, id ASC`)
	if err != nil {
		return nil, fmt.Errorf("scan projects for path_key migration: %w", err)
	}
	defer rows.Close()

	var out []projectMigrationRow
	for rows.Next() {
		var r projectMigrationRow
		if err := rows.Scan(&r.id, &r.path, &r.pathKey, groupList{&r.topicGroups}, &r.createdAt); err != nil {
			return nil, err
		}
		r.createdTime = parseStoredTime(r.createdAt)
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	sort.SliceStable(out, func(i, j int) bool {
		ti, tj := out[i].createdTime, out[j].createdTime
		if !ti.IsZero() && !tj.IsZero() && !ti.Equal(tj) {
			return ti.Before(tj)
		}
		if out[i].createdAt != out[j].createdAt {
			return out[i].createdAt < out[j].createdAt
		}
		return out[i].id < out[j].id
	})
	return out, nil
}

func mergeUniqueStringList(base []string, extra []string) []string {
	if len(extra) == 0 {
		return base
	}
	out := slices.Clone(base)
	seen := make(map[string]struct{}, len(out)+len(extra))
	for _, v := range out {
		seen[v] = struct{}{}
	}
	for _, v := range extra {
		if _, ok := seen[v]; ok {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	return out
}

func mergeDuplicateProjectTx(ctx context.Context, tx *sql.Tx, keepID, dupID string) error {
	// Preserve minimum binding position when a topic is bound to both keepID and dupID.
	if _, err := tx.ExecContext(ctx, `
		UPDATE topic_projects
		SET position = MIN(position, COALESCE((
			SELECT d.position FROM topic_projects d
			WHERE d.topic_id = topic_projects.topic_id AND d.project_id = ?
		), position))
		WHERE project_id = ?
		  AND EXISTS (
			SELECT 1 FROM topic_projects d
			WHERE d.topic_id = topic_projects.topic_id AND d.project_id = ?
		)`, dupID, keepID, dupID); err != nil {
		return fmt.Errorf("merge topic_projects positions %s -> %s: %w", dupID, keepID, err)
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT OR IGNORE INTO topic_projects (topic_id, project_id, position, added_at)
		SELECT topic_id, ?, position, added_at
		FROM topic_projects
		WHERE project_id = ?`, keepID, dupID); err != nil {
		return fmt.Errorf("rebind topic_projects %s -> %s: %w", dupID, keepID, err)
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM topic_projects WHERE project_id = ?`, dupID); err != nil {
		return fmt.Errorf("delete duplicate topic_projects %s: %w", dupID, err)
	}
	if _, err := tx.ExecContext(ctx, `UPDATE ingress_sources SET default_project_id = ? WHERE default_project_id = ?`, keepID, dupID); err != nil {
		return fmt.Errorf("rebind ingress_sources %s -> %s: %w", dupID, keepID, err)
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT OR IGNORE INTO settings (key, value, updated_at)
		SELECT ?, value, updated_at FROM settings WHERE key = ?`, autoGroupPrefix+keepID, autoGroupPrefix+dupID); err != nil {
		return fmt.Errorf("merge auto_group setting %s -> %s: %w", dupID, keepID, err)
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM settings WHERE key = ?`, autoGroupPrefix+dupID); err != nil {
		return fmt.Errorf("delete duplicate auto_group setting %s: %w", dupID, err)
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM projects WHERE id = ?`, dupID); err != nil {
		return fmt.Errorf("delete duplicate project %s: %w", dupID, err)
	}
	return nil
}

// migrateProjectPathKeys backfills projects.path_key using procutil.PathKey, merges any
// duplicate project rows that collapse onto the same normalized path key (keeping the
// earliest created_at, tie-broken by id), and ensures the partial unique index exists.
// Using a partial unique index (WHERE path_key != ”) preserves ADR 014 hot-handover
// compatibility if a draining predecessor binary inserts a row without path_key.
func (s *Store) migrateProjectPathKeys(ctx context.Context) error {
	var idxExists int
	if err := s.db.QueryRowContext(
		ctx,
		`SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_projects_path_key')`,
	).Scan(&idxExists); err != nil {
		return fmt.Errorf("check idx_projects_path_key: %w", err)
	}

	probeRows, err := loadProjectMigrationRows(ctx, s.db)
	if err != nil {
		return err
	}
	needsWork := idxExists == 0
	if !needsWork {
		seen := make(map[string]struct{}, len(probeRows))
		for _, r := range probeRows {
			key := s.projectPathKey(r.path)
			if key == "" {
				continue
			}
			if r.pathKey != key {
				needsWork = true
				break
			}
			if _, dup := seen[key]; dup {
				needsWork = true
				break
			}
			seen[key] = struct{}{}
		}
	}
	if !needsWork {
		return nil
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin project path_key migration: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	rows, err := loadProjectMigrationRows(ctx, tx)
	if err != nil {
		return err
	}

	groups := make(map[string][]projectMigrationRow, len(rows))
	keyOrder := make([]string, 0, len(rows))
	for _, r := range rows {
		key := s.projectPathKey(r.path)
		if key == "" {
			continue
		}
		if _, exists := groups[key]; !exists {
			keyOrder = append(keyOrder, key)
		}
		groups[key] = append(groups[key], r)
	}

	type survivorUpdate struct {
		id         string
		oldPath    string
		oldPathKey string
		newPath    string
		newPathKey string
	}
	var updates []survivorUpdate

	// Phase 1: merge duplicates and delete redundant rows first so UNIQUE(path) and
	// UNIQUE(path_key) are clear before updating surviving rows.
	for _, key := range keyOrder {
		group := groups[key]
		keep := group[0]
		if len(group) > 1 {
			mergedGroups := slices.Clone(keep.topicGroups)
			for _, dup := range group[1:] {
				mergedGroups = mergeUniqueStringList(mergedGroups, dup.topicGroups)
				if err := mergeDuplicateProjectTx(ctx, tx, keep.id, dup.id); err != nil {
					return err
				}
			}
			if !slices.Equal(keep.topicGroups, mergedGroups) {
				if _, err := tx.ExecContext(ctx, `UPDATE projects SET topic_groups_json = ? WHERE id = ?`, marshalJSON(mergedGroups, "[]"), keep.id); err != nil {
					return fmt.Errorf("update merged topic_groups_json for %s: %w", keep.id, err)
				}
			}
		}
		newPath := keep.path
		if s.pathKeyFn == nil && !procutil.IsUNCOrDevicePath(keep.path) {
			if st, statErr := os.Stat(keep.path); statErr == nil && st.IsDir() {
				if canon := procutil.CanonicalPath(keep.path); canon != "" &&
					!procutil.IsUNCOrDevicePath(canon) &&
					!procutil.IsFilesystemRoot(canon) {
					newPath = canon
				}
			}
		}
		if keep.pathKey != key || newPath != keep.path {
			updates = append(updates, survivorUpdate{
				id:         keep.id,
				oldPath:    keep.path,
				oldPathKey: keep.pathKey,
				newPath:    newPath,
				newPathKey: key,
			})
		}
	}

	// Phase 2: clear path_key on rows whose key is changing (allowed by the partial
	// unique index WHERE path_key != '') so cross-row key swaps never trip UNIQUE(path_key).
	for _, u := range updates {
		if u.oldPathKey != u.newPathKey && u.oldPathKey != "" {
			if _, err := tx.ExecContext(ctx, `UPDATE projects SET path_key = '' WHERE id = ?`, u.id); err != nil {
				return fmt.Errorf("clear stale path_key for %s: %w", u.id, err)
			}
		}
	}

	// Phase 3: write canonical path_key (and normalized display path when safe).
	for _, u := range updates {
		if u.newPath != u.oldPath {
			if _, err := tx.ExecContext(ctx,
				`UPDATE projects SET path = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM projects WHERE path = ? AND id != ?)`,
				u.newPath, u.id, u.newPath, u.id,
			); err != nil {
				return fmt.Errorf("normalize path for %s: %w", u.id, err)
			}
		}
		if u.oldPathKey != u.newPathKey {
			if _, err := tx.ExecContext(ctx, `UPDATE projects SET path_key = ? WHERE id = ?`, u.newPathKey, u.id); err != nil {
				return fmt.Errorf("backfill path_key for %s: %w", u.id, err)
			}
		}
	}

	if _, err := tx.ExecContext(ctx, `CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_path_key ON projects(path_key) WHERE path_key != ''`); err != nil {
		return fmt.Errorf("create idx_projects_path_key: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit project path_key migration: %w", err)
	}
	return nil
}
