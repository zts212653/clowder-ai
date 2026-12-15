/**
 * Read-only legacy source summaries shared by `/api/boot/status` and
 * `/api/legacy-migration/sources`.
 *
 * The Desktop-owned pointer remains the source of truth for which legacy roots
 * exist. The API only adds its own dismissal and aggregate import counters from
 * the active slot's `legacy-migration-state.json`.
 */

import {
  type LegacyImportTotals,
  readLegacyMigrationState,
  resolveLegacyMigrationStateDir,
} from './legacy-migration-state.js';
import { inspectLegacyStorage, readLegacySourcesFromEnv } from './migration/legacy-storage-inspector.js';

export interface LegacyStorageSourceStatus {
  id: string;
  epoch: number;
  dismissed: boolean;
  roleCount: number;
  threadCount?: number;
  lastModifiedAt: number | null;
  importedCount: number;
  imported: LegacyImportTotals;
  lastImportAt: number | null;
}

export interface LegacyStorageStatus {
  activeEpoch: number;
  detected: boolean;
  sources: LegacyStorageSourceStatus[];
}

const ZERO_TOTALS: LegacyImportTotals = {
  roles: 0,
  threads: 0,
  messages: 0,
  memories: 0,
  phrases: 0,
  attachments: 0,
  total: 0,
};

function resolveActiveEpochFromEnv(env: NodeJS.ProcessEnv): number {
  const parsed = Number.parseInt(env.CAT_CAFE_STORAGE_EPOCH ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function asFiniteNumber(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Merge the filesystem inspection with API-owned state. Never writes anything
 * and never reads message contents.
 */
export async function readLegacyStorageStatus(env: NodeJS.ProcessEnv = process.env): Promise<LegacyStorageStatus> {
  const stateDir = resolveLegacyMigrationStateDir(env);
  const state = readLegacyMigrationState(stateDir);
  const inspection = await inspectLegacyStorage({ env });
  const activeEpoch = asFiniteNumber(inspection.activeEpoch, resolveActiveEpochFromEnv(env));
  const sources = (inspection.sources ?? []).map((source): LegacyStorageSourceStatus => {
    const imported = state.imports[source.id];
    const pointerDismissed = source.dismissed === true;
    const dismissed = pointerDismissed || state.dismissed[source.id] !== undefined;
    return {
      id: source.id,
      epoch: asFiniteNumber(source.epoch, activeEpoch),
      dismissed,
      roleCount: asFiniteNumber(source.roleCount, 0),
      ...(typeof source.threadCount === 'number' ? { threadCount: source.threadCount } : {}),
      lastModifiedAt: typeof source.lastModifiedAt === 'number' ? source.lastModifiedAt : null,
      importedCount: imported?.total ?? 0,
      imported: imported
        ? {
            roles: imported.roles,
            threads: imported.threads,
            messages: imported.messages,
            memories: imported.memories,
            phrases: imported.phrases,
            attachments: imported.attachments,
            total: imported.total,
          }
        : ZERO_TOTALS,
      lastImportAt: imported?.lastImportAt ?? null,
    };
  });
  return {
    activeEpoch,
    detected: Boolean(inspection.detected) && sources.length > 0,
    sources,
  };
}

/** Full read-only source summaries for the migration UI and assistant. */
export async function listLegacySourceSummaries(env: NodeJS.ProcessEnv = process.env) {
  const stateDir = resolveLegacyMigrationStateDir(env);
  const state = readLegacyMigrationState(stateDir);
  const inspection = await inspectLegacyStorage({ env });
  const activeEpoch = asFiniteNumber(inspection.activeEpoch, resolveActiveEpochFromEnv(env));
  const sources = (inspection.sources ?? []).map((source) => {
    const imported = state.imports[source.id];
    const pointerDismissed = source.dismissed === true;
    return {
      ...source,
      epoch: asFiniteNumber(source.epoch, activeEpoch),
      dismissed: pointerDismissed || state.dismissed[source.id] !== undefined,
      importedCount: imported?.total ?? 0,
      imported: imported
        ? {
            roles: imported.roles,
            threads: imported.threads,
            messages: imported.messages,
            memories: imported.memories,
            phrases: imported.phrases,
            attachments: imported.attachments,
            total: imported.total,
          }
        : ZERO_TOTALS,
      lastImportAt: imported?.lastImportAt ?? null,
    };
  });
  return {
    activeEpoch,
    detected: Boolean(inspection.detected) && sources.length > 0,
    sources,
  };
}

/** Resolve one authorized legacy source ref from the environment contract. */
export function findLegacySourceRef(
  env: NodeJS.ProcessEnv,
  sourceId: string | undefined,
):
  | {
      id: string;
      epoch: string | number;
      root: string;
      relativeRoot?: string;
      dismissed?: boolean;
      detectedAt?: number;
    }
  | undefined {
  const refs = readLegacySourcesFromEnv(env);
  if (sourceId) return refs.find((ref) => ref.id === sourceId);
  return refs.find((ref) => ref.dismissed !== true) ?? refs[0];
}
