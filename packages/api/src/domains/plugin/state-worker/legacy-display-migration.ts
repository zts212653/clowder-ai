import type Database from 'better-sqlite3';
import { boundedInventoryReason, reportPluginInventoryDiagnostic } from '../host-inventory/inventory-diagnostics.js';
import {
  migrateLegacyPackageDisplayMetadata,
  REMOVED_AGENT_CLIENT_DISPLAY_FIELDS,
} from '../host-inventory/legacy-agent-client-metadata.js';
import { requireInventoryWriterLease } from '../host-inventory/writer-lease.js';
import type { StateEntity } from './protocol.js';
import { contentHash, decodeRecord } from './records.js';

interface PackageRow {
  readonly key: string;
  readonly json: string;
  readonly hash: string;
}

export interface LegacyDisplayRowMigrationResult {
  readonly migrated: number;
  readonly failed: number;
}

/** Cheap prefilter: only rows that mention an allowlisted field are decoded and rewritten. */
function mentionsRemovedDisplayField(json: string): boolean {
  return REMOVED_AGENT_CLIENT_DISPLAY_FIELDS.some((field) => json.includes(`"${field}"`));
}

function failureReason(error: unknown): string {
  return boundedInventoryReason(error instanceof Error ? error.message : 'unknown migration failure');
}

/**
 * Migrates `kind='package'` rows that still carry removed display-only fields so a
 * pre-existing SQLite database keeps opening after the profile schema tightened.
 *
 * Runs once per database open, inside one writer-lease transaction, through the normal
 * `write()` path so the stored `json` and `hash` are always recomputed together. It is
 * a no-op on the second open, and a row that cannot be migrated keeps its original
 * bytes and falls back to the read-time display-metadata degrade path instead of
 * blocking startup.
 */
export function migrateLegacyPackageDisplayRows(input: {
  readonly path: string;
  readonly database: Database.Database;
  readonly write: (entity: StateEntity, value: unknown) => void;
}): LegacyDisplayRowMigrationResult {
  const candidates = (
    input.database.prepare("SELECT key,json,hash FROM records WHERE kind='package' ORDER BY id").all() as PackageRow[]
  ).filter((row) => mentionsRemovedDisplayField(row.json));
  if (!candidates.length) return { migrated: 0, failed: 0 };
  let release: (() => void) | undefined;
  const fields = new Set<string>();
  let migrated = 0;
  let failed = 0;
  try {
    release = requireInventoryWriterLease(input.path);
    input.database.exec('BEGIN IMMEDIATE');
    for (const row of candidates) {
      try {
        // The stored hash is the only integrity evidence for these bytes; never
        // "heal" a row whose json and hash already disagree.
        if (contentHash(row.json) !== row.hash) throw new Error('Plugin state record content hash mismatch');
        const stored: unknown = JSON.parse(row.json);
        const legacy = migrateLegacyPackageDisplayMetadata(stored);
        if (!legacy.changed) continue;
        const json = JSON.stringify(legacy.value);
        // Decoding first proves the migrated record is still a valid package record.
        input.write('package', decodeRecord('package', json, contentHash(json)));
        for (const field of legacy.removedFields) fields.add(field);
        migrated += 1;
      } catch (error) {
        failed += 1;
        reportPluginInventoryDiagnostic({
          event: 'plugin-inventory.legacy-display-metadata-migration-failed',
          source: 'sqlite-rows',
          packageDigest: row.key,
          reason: failureReason(error),
        });
      }
    }
    input.database.exec('COMMIT');
  } catch (error) {
    if (input.database.inTransaction) input.database.exec('ROLLBACK');
    reportPluginInventoryDiagnostic({
      event: 'plugin-inventory.legacy-display-metadata-migration-failed',
      source: 'sqlite-rows',
      reason: failureReason(error),
    });
    return { migrated: 0, failed: failed + 1 };
  } finally {
    release?.();
  }
  if (migrated > 0) {
    reportPluginInventoryDiagnostic({
      event: 'plugin-inventory.legacy-display-metadata-migrated',
      source: 'sqlite-rows',
      records: migrated,
      fields: [...fields],
    });
  }
  return { migrated, failed };
}
