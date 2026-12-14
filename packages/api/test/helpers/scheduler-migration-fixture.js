import { readFileSync } from 'node:fs';
import { initializeHostSchedulerSchema } from '../../dist/infrastructure/scheduler/schema/host-scheduler-schema.js';

export const legacyRunLedgerSchema = readFileSync(
  new URL('../scheduler/fixtures/legacy-run-ledger.sql', import.meta.url),
  'utf8',
);
export const legacyDynamicTasksSchema = readFileSync(
  new URL('../scheduler/fixtures/legacy-dynamic-tasks.sql', import.meta.url),
  'utf8',
);

export function migrateSchedulerFixture(db) {
  db.transaction(() => initializeHostSchedulerSchema(db)).immediate();
}

export function rejectSchemaCommit(db, message) {
  const original = db.pragma;
  db.pragma = function pragma(source, ...options) {
    if (source === 'user_version = 1') throw new Error(message);
    return original.call(this, source, ...options);
  };
  return () => {
    db.pragma = original;
  };
}
