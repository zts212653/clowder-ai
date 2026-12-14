import type Database from 'better-sqlite3';
import { addDevelopmentReturnColumn } from '../development-return/development-return-schema.js';
import { installManagedCommandRecoverySchema } from '../managed-command/recovery-schema.js';
import { MANAGED_COMMAND_CANDIDATE_INDEX } from '../managed-command-candidate-schema.js';
import { migrateScheduleParameterUpdates } from '../mutations/schedule-parameter-update-schema.js';
import { SCHEDULE_LIST_INDEX } from '../schedule-list-schema.js';
import { RUN_LEDGER_STATS_SCHEMA } from './run-ledger-stats-schema.js';

const SCHEDULER_TABLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS task_run_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  outcome TEXT NOT NULL,
  signal_summary TEXT,
  duration_ms INTEGER NOT NULL,
  started_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_ledger_task ON task_run_ledger(task_id);
CREATE INDEX IF NOT EXISTS idx_run_ledger_subject ON task_run_ledger(subject_key);

CREATE TABLE IF NOT EXISTS dynamic_task_defs (
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL,
  trigger_json TEXT NOT NULL,
  params_json TEXT NOT NULL,
  display_json TEXT NOT NULL,
  delivery_thread_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scheduler_global_control (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 1,
  reason TEXT,
  updated_by TEXT NOT NULL DEFAULT 'system',
  updated_at TEXT NOT NULL
);
INSERT OR IGNORE INTO scheduler_global_control (id, enabled, updated_by, updated_at)
  VALUES (1, 1, 'system', datetime('now'));

CREATE TABLE IF NOT EXISTS scheduler_task_overrides (
  task_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scheduler_emissions (
  emission_id TEXT PRIMARY KEY,
  origin_task_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  suppression_until TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_emissions_thread
  ON scheduler_emissions(thread_id, suppression_until);

CREATE TABLE IF NOT EXISTS pack_template_defs (
  template_id TEXT PRIMARY KEY,
  pack_id TEXT NOT NULL,
  label TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL,
  subject_kind TEXT NOT NULL,
  default_trigger_json TEXT NOT NULL,
  param_schema_json TEXT NOT NULL,
  builtin_template_ref TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pack_templates_pack
  ON pack_template_defs(pack_id);

CREATE TABLE IF NOT EXISTS schedule_mutation_proposals (
  proposal_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  requester_cat_id TEXT NOT NULL,
  mutation_kind TEXT NOT NULL CHECK (mutation_kind IN ('create', 'delete')),
  mutation_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'applying', 'approved', 'rejected')),
  publication_json TEXT NOT NULL,
  effect_checkpoint_json TEXT,
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  approved_at INTEGER,
  approved_by TEXT,
  rejected_at INTEGER,
  rejected_by TEXT,
  rejection_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_schedule_mutation_proposals_owner_status
  ON schedule_mutation_proposals(owner_user_id, status, created_at);

CREATE TABLE IF NOT EXISTS schedule_mutation_audit (
  audit_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('cvo', 'cat')),
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create', 'pause', 'resume', 'delete')),
  task_id TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_schedule_mutation_audit_owner_time
  ON schedule_mutation_audit(owner_user_id, created_at);
CREATE TRIGGER IF NOT EXISTS schedule_mutation_audit_no_update
BEFORE UPDATE ON schedule_mutation_audit
BEGIN
  SELECT RAISE(ABORT, 'schedule mutation audit is append-only');
END;
CREATE TRIGGER IF NOT EXISTS schedule_mutation_audit_no_delete
BEFORE DELETE ON schedule_mutation_audit
BEGIN
  SELECT RAISE(ABORT, 'schedule mutation audit is append-only');
END;
`;

export function initializeHostSchedulerSchema(db: Database.Database): void {
  if (db.pragma('user_version', { simple: true }) !== 0) return;
  db.exec(SCHEDULER_TABLE_SCHEMA);
  const ledgerColumns = new Set(
    (db.prepare('PRAGMA table_info(task_run_ledger)').all() as { name: string }[]).map(({ name }) => name),
  );
  for (const definition of [
    'assigned_cat_id TEXT',
    'error_summary TEXT',
    'scheduled_at TEXT',
    'fired_at TEXT',
    'lateness_ms INTEGER',
    'missed_slots INTEGER',
    'trigger_kind TEXT',
    'misfire_policy TEXT',
  ]) {
    if (!ledgerColumns.has(definition.split(' ')[0])) db.exec(`ALTER TABLE task_run_ledger ADD COLUMN ${definition}`);
  }

  addDevelopmentReturnColumn(db);
  const taskColumns = new Set(
    (db.prepare('PRAGMA table_info(dynamic_task_defs)').all() as { name: string }[]).map(({ name }) => name),
  );
  for (const definition of [
    'entrusted_work_reevaluation_json TEXT',
    "owner_auth_provenance TEXT CHECK (owner_auth_provenance IN ('strict', 'compatibility_fallback', 'unknown'))",
    `reviewed_development_return_json TEXT
      CHECK (reviewed_development_return_json IS NULL OR (
        development_return_json IS NULL AND enabled = 0 AND template_id = 'development-terminal-return'
      ))`,
    `successor_development_return_json TEXT
      CHECK (successor_development_return_json IS NULL OR (
        development_return_json IS NULL AND reviewed_development_return_json IS NULL
        AND enabled = 0 AND template_id = 'development-terminal-return'
      ))`,
    `parent_bound_development_return_json TEXT
      CHECK (parent_bound_development_return_json IS NULL OR (
        development_return_json IS NULL AND reviewed_development_return_json IS NULL
        AND successor_development_return_json IS NULL AND enabled = 0 AND template_id = 'development-terminal-return'
      ))`,
    'tool_execution_policy_json TEXT',
  ]) {
    if (!taskColumns.has(definition.split(' ')[0])) db.exec(`ALTER TABLE dynamic_task_defs ADD COLUMN ${definition}`);
  }
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS reviewed_development_return_no_delete
    BEFORE DELETE ON dynamic_task_defs WHEN OLD.reviewed_development_return_json IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'Reviewed execution return requires its typed owner transition'); END;
    CREATE TRIGGER IF NOT EXISTS successor_development_return_no_delete
    BEFORE DELETE ON dynamic_task_defs WHEN OLD.successor_development_return_json IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'Successor execution return requires its typed owner transition'); END;
    CREATE TRIGGER IF NOT EXISTS parent_bound_development_return_no_delete
    BEFORE DELETE ON dynamic_task_defs WHEN OLD.parent_bound_development_return_json IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'Parent-bound execution return requires its typed owner transition'); END;
    CREATE INDEX IF NOT EXISTS idx_run_ledger_task_subject ON task_run_ledger(task_id, subject_key);
    CREATE INDEX IF NOT EXISTS idx_dynamic_task_defs_delivery_thread ON dynamic_task_defs(delivery_thread_id, created_at DESC);
  `);

  const proposalsSchema = db
    .prepare("SELECT sql FROM sqlite_schema WHERE name = 'schedule_mutation_proposals'")
    .pluck()
    .get() as string;
  if (!proposalsSchema.includes("'update'")) migrateScheduleParameterUpdates(db);

  db.exec(RUN_LEDGER_STATS_SCHEMA);
  // A pre-split snapshot can carry an older partial index predicate.
  db.exec('DROP INDEX IF EXISTS idx_dynamic_managed_candidates');
  db.exec(MANAGED_COMMAND_CANDIDATE_INDEX);
  db.exec(SCHEDULE_LIST_INDEX);
  installManagedCommandRecoverySchema(db);
  db.pragma('user_version = 1');
}
