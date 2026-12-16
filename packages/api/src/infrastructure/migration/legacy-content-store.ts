/**
 * Append-only JSON content store for legacy memories / phrases / role extras.
 *
 * The active API has no formal memories or quick-phrases write port, so the
 * importer lands those legacy records under the ACTIVE slot only:
 *   `<dataDir>/legacy-migration/memories.json`
 *   `<dataDir>/legacy-migration/phrases.json`
 *   `<dataDir>/legacy-migration/role-extras.json`
 *
 * Entries are keyed by `(sourceId, legacyId)` and never rewritten or removed;
 * appends are performed with an atomic temp-file rename so a crash never
 * truncates earlier content.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export type LegacyContentKind = 'memories' | 'phrases' | 'role-extras';

export interface LegacyContentEntry {
  sourceId: string;
  legacyId: string;
  [key: string]: unknown;
}

interface LegacyContentFile {
  version: 1;
  kind: LegacyContentKind;
  updatedAt: number;
  entries: LegacyContentEntry[];
}

export interface LegacyContentStore {
  readonly dir: string;
  pathFor(kind: LegacyContentKind): string;
  read(kind: LegacyContentKind): LegacyContentEntry[];
  /** Appends entries whose `(sourceId, legacyId)` is not already present. */
  append(
    kind: LegacyContentKind,
    entries: readonly LegacyContentEntry[],
    now?: number,
  ): { appended: LegacyContentEntry[]; duplicates: LegacyContentEntry[] };
}

function entryKey(entry: { sourceId: string; legacyId: string }): string {
  return `${entry.sourceId}\u0000${entry.legacyId}`;
}

function filePath(dir: string, kind: LegacyContentKind): string {
  return join(dir, `${kind}.json`);
}

export function openLegacyContentStore(activeDataDir: string): LegacyContentStore {
  if (!activeDataDir || typeof activeDataDir !== 'string') {
    throw new Error('openLegacyContentStore requires an active data dir');
  }
  const dir = join(resolve(activeDataDir), 'legacy-migration');

  function read(kind: LegacyContentKind): LegacyContentEntry[] {
    const path = filePath(dir, kind);
    if (!existsSync(path)) return [];
    const raw = readFileSync(path, 'utf8');
    if (raw.trim() === '') return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `Legacy content store ${path} is not valid JSON; refusing to overwrite append-only history: ${
          (error as Error).message
        }`,
      );
    }
    if (Array.isArray(parsed)) return parsed as LegacyContentEntry[];
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as LegacyContentFile).entries)) {
      return (parsed as LegacyContentFile).entries;
    }
    throw new Error(`Legacy content store ${path} has an unsupported shape; refusing to overwrite it`);
  }

  function append(
    kind: LegacyContentKind,
    entries: readonly LegacyContentEntry[],
    now: number = Date.now(),
  ): { appended: LegacyContentEntry[]; duplicates: LegacyContentEntry[] } {
    const existing = read(kind);
    const seen = new Set(existing.map(entryKey));
    const appended: LegacyContentEntry[] = [];
    const duplicates: LegacyContentEntry[] = [];
    const next = [...existing];
    for (const entry of entries) {
      const key = entryKey(entry);
      if (seen.has(key)) {
        duplicates.push(entry);
        continue;
      }
      seen.add(key);
      const stored = { ...entry, importedAt: now };
      appended.push(stored);
      next.push(stored);
    }
    if (appended.length === 0) return { appended, duplicates };
    mkdirSync(dir, { recursive: true });
    const path = filePath(dir, kind);
    const payload: LegacyContentFile = { version: 1, kind, updatedAt: now, entries: next };
    const tempPath = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(tempPath, path);
    return { appended, duplicates };
  }

  return {
    dir,
    pathFor: (kind) => filePath(dir, kind),
    read,
    append,
  };
}
