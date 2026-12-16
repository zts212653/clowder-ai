import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { DurableManagedGateJob, ManagedJobPrincipal } from './durable-managed-gate-job.js';
import { closeSupervisorStore, openSupervisorStore } from './managed-job-database.js';
import {
  initialManagedJobRecovery,
  parseManagedJobRecovery,
  recoveryForManagedJobWrite,
} from './managed-job-recovery-state.js';

const SQLITE_HEADER_MAGIC = 'SQLite format 3\0';
const MAX_LEDGER_ACTIVITY_CACHE_ENTRIES = 32;

interface SqliteLedgerFingerprint {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly changeCounter: number;
  readonly pageCount: number;
  readonly schemaCookie: number;
  readonly versionValidFor: number;
}

type SqliteLedgerFingerprintRead =
  | { readonly kind: 'missing' }
  | { readonly kind: 'uncertain' }
  | { readonly kind: 'fingerprint'; readonly fingerprint: SqliteLedgerFingerprint };

interface CachedLedgerActivity {
  readonly fingerprint: SqliteLedgerFingerprint;
  readonly hasActive: boolean;
}

const ledgerActivityCache = new Map<string, CachedLedgerActivity>();

function sameSqliteLedgerFingerprint(a: SqliteLedgerFingerprint, b: SqliteLedgerFingerprint): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.changeCounter === b.changeCounter &&
    a.pageCount === b.pageCount &&
    a.schemaCookie === b.schemaCookie &&
    a.versionValidFor === b.versionValidFor
  );
}

function setCachedLedgerActivity(dbPath: string, entry: CachedLedgerActivity): void {
  ledgerActivityCache.delete(dbPath);
  ledgerActivityCache.set(dbPath, entry);
  while (ledgerActivityCache.size > MAX_LEDGER_ACTIVITY_CACHE_ENTRIES) {
    const oldest = ledgerActivityCache.keys().next().value;
    if (oldest === undefined) break;
    ledgerActivityCache.delete(oldest);
  }
}

async function isAbsentFile(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
  }
}

async function readSqliteLedgerFingerprint(dbPath: string): Promise<SqliteLedgerFingerprintRead> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(dbPath, 'r');
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'uncertain' };
  }
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile() || fileStat.size < 100) return { kind: 'uncertain' };
    const header = Buffer.allocUnsafe(100);
    const { bytesRead } = await handle.read(header, 0, 100, 0);
    if (bytesRead < 100) return { kind: 'uncertain' };
    if (header.subarray(0, 16).toString('ascii') !== SQLITE_HEADER_MAGIC) return { kind: 'uncertain' };
    // Only cache against the page-1 change counter in standard rollback-journal mode.
    // WAL mode (2) commits frames to `-wal` without updating page 1 until checkpoint.
    if (header[18] !== 1 || header[19] !== 1) return { kind: 'uncertain' };
    const [walAbsent, journalAbsent] = await Promise.all([
      isAbsentFile(`${dbPath}-wal`),
      isAbsentFile(`${dbPath}-journal`),
    ]);
    if (!walAbsent || !journalAbsent) return { kind: 'uncertain' };
    return {
      kind: 'fingerprint',
      fingerprint: {
        dev: fileStat.dev,
        ino: fileStat.ino,
        size: fileStat.size,
        mtimeMs: fileStat.mtimeMs,
        ctimeMs: fileStat.ctimeMs,
        changeCounter: header.readUInt32BE(24),
        pageCount: header.readUInt32BE(28),
        schemaCookie: header.readUInt32BE(40),
        versionValidFor: header.readUInt32BE(92),
      },
    };
  } catch {
    return { kind: 'uncertain' };
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Bounded read-only existence check for any non-terminal managed job row.
 * Avoids DDL/schema migrations and avoids reading or parsing `record_json`.
 */
export function hasNonTerminalManagedJobInLedger(dbPath: string): boolean {
  const database = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 50 });
  try {
    const row = database.prepare("SELECT 1 AS active FROM managed_jobs WHERE state != 'terminal' LIMIT 1").get();
    return row !== undefined;
  } finally {
    database.close();
  }
}

/**
 * Async check for whether any non-terminal managed job exists in `supervisor.sqlite`.
 *
 * Uses a seqlock-verified SQLite page-1 header fingerprint (including the 4-byte
 * file change counter) to skip opening SQLite on unchanged ledger hits, falling
 * back to a bounded read-only `SELECT 1 ... LIMIT 1` whenever the file changed or
 * journal/WAL sidecars are present, and failing closed (`true`) on any uncertainty.
 */
export async function hasUnmonitoredManagedJobExecutions(
  dataRoot: string,
  options?: { probeLedger?: (dbPath: string) => boolean },
): Promise<boolean> {
  const dbPath = join(dataRoot, 'managed-jobs', 'supervisor.sqlite');
  const before = await readSqliteLedgerFingerprint(dbPath);
  if (before.kind === 'missing') {
    ledgerActivityCache.delete(dbPath);
    return false;
  }
  if (before.kind === 'fingerprint') {
    const cached = ledgerActivityCache.get(dbPath);
    if (cached && sameSqliteLedgerFingerprint(cached.fingerprint, before.fingerprint)) {
      setCachedLedgerActivity(dbPath, cached);
      return cached.hasActive;
    }
  }
  ledgerActivityCache.delete(dbPath);
  const probe = options?.probeLedger ?? hasNonTerminalManagedJobInLedger;
  let hasActive: boolean;
  try {
    hasActive = probe(dbPath);
  } catch {
    return true;
  }
  if (before.kind === 'fingerprint') {
    const after = await readSqliteLedgerFingerprint(dbPath);
    if (after.kind === 'fingerprint' && sameSqliteLedgerFingerprint(before.fingerprint, after.fingerprint)) {
      setCachedLedgerActivity(dbPath, { fingerprint: after.fingerprint, hasActive });
    }
  }
  return hasActive;
}

export function managedJobPrincipalKey(principal: ManagedJobPrincipal): string {
  return JSON.stringify([principal.userId, principal.threadId, principal.catId]);
}

export function readManagedJobLedger(job: DurableManagedGateJob): Record<string, unknown> | null {
  const database = openSupervisorStore(job);
  try {
    const row = database.prepare('SELECT record_json FROM managed_jobs WHERE job_id = ?').get(job.jobId) as
      | { record_json: string }
      | undefined;
    return row ? (JSON.parse(row.record_json) as Record<string, unknown>) : null;
  } finally {
    closeSupervisorStore(database);
  }
}

/** Called inside the supervisor's IMMEDIATE transaction: lease, record and history have one commit point. */
export function writeManagedJobLedger(
  database: Database.Database,
  job: DurableManagedGateJob,
  candidate: Record<string, unknown>,
  exclusive: boolean,
): boolean {
  const current = database
    .prepare('SELECT revision, record_json, recovery_json FROM managed_jobs WHERE job_id = ?')
    .get(job.jobId) as { revision: number; record_json: string; recovery_json: string } | undefined;
  if (exclusive && current) throw new Error(`managed_job_already_exists:${job.jobId}`);
  const previous = current ? (JSON.parse(current.record_json) as Record<string, unknown>) : null;
  // Terminal truth is immutable, including against a late watcher or an expired worker.
  if (previous?.state === 'terminal') return false;
  if (previous && previous.state !== 'queued' && candidate.state === 'queued') return false;
  const definition = job.definition;
  if (!definition) throw new Error('managed_job_definition_missing');
  const principalKey = managedJobPrincipalKey(definition.principal);
  if (!current) {
    if (!exclusive) return false;
    const active = database
      .prepare(`SELECT COUNT(*) AS total FROM managed_jobs WHERE state != 'terminal'
        AND json_extract(record_json, '$.descriptor.definition.principal.userId') = ?
        AND json_extract(record_json, '$.descriptor.definition.principal.catId') = ?`)
      .get(definition.principal.userId, definition.principal.catId) as { total: number };
    if (active.total >= definition.maxConcurrent) throw new Error('managed_job_budget_exhausted');
  }
  const effective = { ...previous, ...candidate, descriptor: job };
  const semanticRecord = (record: Record<string, unknown>) => {
    const { updatedAt: _time, revision: _revision, ...semantic } = record;
    return JSON.stringify(semantic);
  };
  const changed = !previous || semanticRecord(previous) !== semanticRecord(effective);
  const revision = (current?.revision ?? 0) + (changed ? 1 : 0);
  const record: Record<string, unknown> = { ...previous, ...candidate, revision, descriptor: job };
  const serialized = JSON.stringify(record);
  const now = typeof record.updatedAt === 'number' ? record.updatedAt : Date.now();
  const previousRecovery = current ? parseManagedJobRecovery(current.recovery_json) : initialManagedJobRecovery(now);
  let recovery = recoveryForManagedJobWrite(job, record.state, revision, now, previousRecovery, changed);
  if (record.state === 'terminal' && !job.consumer && !record.admissionMessageId && recovery.wakeIntent) {
    recovery = {
      ...recovery,
      nextAttemptAt: null,
      wakeIntent: {
        ...recovery.wakeIntent,
        status: 'not_applicable',
        ownerWaitRef: `never_admitted:${job.originTaskId}`,
      },
    };
  }
  database
    .prepare(`INSERT INTO managed_jobs(job_id, principal_key, idempotency_key, state, revision, record_json, recovery_json)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(job_id) DO UPDATE SET
      state = excluded.state, revision = excluded.revision, record_json = excluded.record_json,
      recovery_json = excluded.recovery_json, recovery_revision = managed_jobs.recovery_revision + 1`)
    .run(
      job.jobId,
      principalKey,
      definition.idempotencyKey,
      record.state,
      revision,
      serialized,
      JSON.stringify(recovery),
    );
  if (changed)
    database
      .prepare(`INSERT INTO managed_job_transitions
      (job_id, revision, supervisor_epoch, fencing_token, state, recorded_at, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(
        job.jobId,
        revision,
        record.supervisorEpoch,
        record.supervisorFence,
        record.state,
        record.updatedAt,
        serialized,
      );
  return true;
}

export function listManagedJobLedger(job: DurableManagedGateJob, activeOnly = false): Record<string, unknown>[] {
  const database = openSupervisorStore(job);
  try {
    return (
      database
        .prepare(`SELECT record_json FROM managed_jobs ${activeOnly ? "WHERE state != 'terminal'" : ''} ORDER BY rowid`)
        .all() as { record_json: string }[]
    ).map((row) => JSON.parse(row.record_json) as Record<string, unknown>);
  } finally {
    closeSupervisorStore(database);
  }
}

export function readManagedJobTransitions(job: DurableManagedGateJob): Record<string, unknown>[] {
  const database = openSupervisorStore(job);
  try {
    return (
      database
        .prepare('SELECT record_json FROM managed_job_transitions WHERE job_id = ? ORDER BY revision')
        .all(job.jobId) as { record_json: string }[]
    ).map((row) => JSON.parse(row.record_json) as Record<string, unknown>);
  } finally {
    closeSupervisorStore(database);
  }
}
