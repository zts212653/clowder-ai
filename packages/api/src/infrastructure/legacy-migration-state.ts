/**
 * API-owned, per-active-slot migration state.
 *
 * Desktop owns `<userDataDir>/storage-epoch.json` (the epoch pointer and the
 * read-only legacy source list). The API only reads the pointer. Dismissals and
 * aggregate import counters are recorded here, inside the active slot, so the
 * Host never rewrites Desktop's pointer file.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface LegacyImportTotals {
  roles: number;
  threads: number;
  messages: number;
  memories: number;
  phrases: number;
  attachments: number;
  total: number;
}

export interface LegacySourceImportState extends LegacyImportTotals {
  lastImportAt: number;
  runs: number;
  skipped: number;
  duplicates: number;
}

export interface LegacyMigrationState {
  version: 1;
  dismissed: Record<string, number>;
  imports: Record<string, LegacySourceImportState>;
}

const EMPTY_STATE: LegacyMigrationState = { version: 1, dismissed: {}, imports: {} };

export function resolveLegacyMigrationStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.CAT_CAFE_LEGACY_MIGRATION_STATE_DIR?.trim();
  if (explicit) return explicit;
  const dataDir = env.CAT_CAFE_DATA_DIR?.trim();
  if (dataDir) return dataDir;
  return process.cwd();
}

export function legacyMigrationStatePath(dataDir = resolveLegacyMigrationStateDir()): string {
  return join(dataDir, 'legacy-migration-state.json');
}

export function readLegacyMigrationState(dataDir = resolveLegacyMigrationStateDir()): LegacyMigrationState {
  try {
    const path = legacyMigrationStatePath(dataDir);
    if (!existsSync(path)) return { ...EMPTY_STATE, dismissed: {}, imports: {} };
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<LegacyMigrationState>;
    const dismissed: Record<string, number> = {};
    for (const [key, value] of Object.entries(raw.dismissed ?? {})) {
      if (typeof value === 'number' && Number.isFinite(value)) dismissed[key] = value;
    }
    const imports: Record<string, LegacySourceImportState> = {};
    for (const [key, value] of Object.entries(raw.imports ?? {})) {
      if (!value || typeof value !== 'object') continue;
      const item = value as Partial<LegacySourceImportState>;
      imports[key] = {
        roles: Number(item.roles) || 0,
        threads: Number(item.threads) || 0,
        messages: Number(item.messages) || 0,
        memories: Number(item.memories) || 0,
        phrases: Number(item.phrases) || 0,
        attachments: Number(item.attachments) || 0,
        total: Number(item.total) || 0,
        lastImportAt: Number(item.lastImportAt) || 0,
        runs: Number(item.runs) || 0,
        skipped: Number(item.skipped) || 0,
        duplicates: Number(item.duplicates) || 0,
      };
    }
    return { version: 1, dismissed, imports };
  } catch {
    return { ...EMPTY_STATE, dismissed: {}, imports: {} };
  }
}

function writeLegacyMigrationState(dataDir: string, state: LegacyMigrationState): void {
  mkdirSync(dataDir, { recursive: true });
  const path = legacyMigrationStatePath(dataDir);
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(temp, path);
}

export function dismissLegacySource(dataDir: string, sourceId: string, now = Date.now()): LegacyMigrationState {
  const state = readLegacyMigrationState(dataDir);
  state.dismissed[sourceId] = now;
  writeLegacyMigrationState(dataDir, state);
  return state;
}

export function undismissLegacySource(dataDir: string, sourceId: string): LegacyMigrationState {
  const state = readLegacyMigrationState(dataDir);
  delete state.dismissed[sourceId];
  writeLegacyMigrationState(dataDir, state);
  return state;
}

export function isLegacySourceDismissed(
  state: Pick<LegacyMigrationState, 'dismissed'>,
  sourceId: string,
  pointerDismissed?: boolean,
): boolean {
  return pointerDismissed === true || state.dismissed[sourceId] !== undefined;
}

export function recordLegacyImport(
  dataDir: string,
  sourceId: string,
  imported: LegacyImportTotals,
  options: { skipped?: number; duplicates?: number; now?: number } = {},
): LegacyMigrationState {
  const state = readLegacyMigrationState(dataDir);
  const previous = state.imports[sourceId];
  const next: LegacySourceImportState = {
    roles: (previous?.roles ?? 0) + (Number(imported.roles) || 0),
    threads: (previous?.threads ?? 0) + (Number(imported.threads) || 0),
    messages: (previous?.messages ?? 0) + (Number(imported.messages) || 0),
    memories: (previous?.memories ?? 0) + (Number(imported.memories) || 0),
    phrases: (previous?.phrases ?? 0) + (Number(imported.phrases) || 0),
    attachments: (previous?.attachments ?? 0) + (Number(imported.attachments) || 0),
    total: (previous?.total ?? 0) + (Number(imported.total) || 0),
    lastImportAt: options.now ?? Date.now(),
    runs: (previous?.runs ?? 0) + 1,
    skipped: (previous?.skipped ?? 0) + (Number(options.skipped) || 0),
    duplicates: (previous?.duplicates ?? 0) + (Number(options.duplicates) || 0),
  };
  state.imports[sourceId] = next;
  writeLegacyMigrationState(dataDir, state);
  return state;
}
