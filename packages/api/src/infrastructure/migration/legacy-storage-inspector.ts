/**
 * THIN, STRICTLY READ-ONLY legacy storage probe.
 *
 * Nothing in this module writes, renames or deletes inside a legacy root: it
 * only stats/reads files. The legacy `旧插件库存` (plugin inventory),
 * `运行态锁` (runtime locks) and `旧日志` (old logs) trees are deliberately
 * NEVER opened; their labels are always present in `excluded`.
 *
 * The probe returns a redacted summary (relative paths + byte/mtime metadata
 * only, capped arrays). Message bodies are never read here — that is the job
 * of the shadow Redis reader on an isolated copy.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import {
  LEGACY_EXCLUDED_LABELS,
  type LegacyRedisInventory,
  type LegacyRedisLayout,
  type LegacySourceFileRef,
  type LegacySourceInspection,
  type LegacySourceRef,
  type LegacyStorageInspection,
} from './legacy-migration-types.js';
import { readLegacyRoles } from './legacy-role-reader.js';

export interface LegacySourceEnvParse {
  sources: LegacySourceRef[];
  warnings: string[];
}

const MEMORY_FILE_LIMIT = 50;
const PHRASE_FILE_LIMIT = 50;
const WALK_MAX_DEPTH = 6;
const WALK_MAX_ENTRIES = 5000;
const ENV_ROOT_LIST_KEY = 'CAT_CAFE_LEGACY_STORAGE_ROOTS';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeEpoch(value: unknown): string {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '1';
}

/** Parse `CAT_CAFE_LEGACY_STORAGE_ROOTS`; bad JSON yields `[]` + a warning. */
export function parseLegacySourcesFromEnv(env: Record<string, string | undefined> = process.env): LegacySourceEnvParse {
  const sources: LegacySourceRef[] = [];
  const warnings: string[] = [];
  const raw = env[ENV_ROOT_LIST_KEY];
  if (raw === undefined || raw.trim() === '') return { sources, warnings };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    warnings.push(`${ENV_ROOT_LIST_KEY} is not valid JSON: ${(error as Error).message}`);
    return { sources, warnings };
  }
  if (!Array.isArray(parsed)) {
    warnings.push(`${ENV_ROOT_LIST_KEY} must be a JSON array; ignoring value`);
    return { sources, warnings };
  }
  const seenIds = new Set<string>();
  parsed.forEach((item, index) => {
    if (typeof item === 'string' && item.trim().length > 0) {
      // Tolerate a bare root string; generate a stable id.
      const id = `legacy-${index + 1}`;
      if (seenIds.has(id)) return;
      seenIds.add(id);
      sources.push({ id, epoch: '1', root: resolve(item.trim()) });
      return;
    }
    if (!isRecord(item)) {
      warnings.push(`legacy source at index ${index} is not an object; ignored`);
      return;
    }
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const root = typeof item.root === 'string' ? item.root.trim() : '';
    if (!id || !root) {
      warnings.push(`legacy source at index ${index} is missing id or root; ignored`);
      return;
    }
    if (seenIds.has(id)) {
      warnings.push(`duplicate legacy source id "${id}" ignored`);
      return;
    }
    if (/[\\/]/.test(id) || id === '.' || id === '..') {
      warnings.push(`legacy source id "${id}" contains path separators; ignored`);
      return;
    }
    seenIds.add(id);
    const ref: LegacySourceRef = {
      id,
      epoch: normalizeEpoch(item.epoch),
      root: resolve(root),
    };
    if (typeof item.relativeRoot === 'string' && item.relativeRoot.trim().length > 0) {
      ref.relativeRoot = item.relativeRoot.trim();
    }
    if (typeof item.detectedAt === 'number' && Number.isFinite(item.detectedAt)) {
      ref.detectedAt = item.detectedAt;
    }
    if (typeof item.dismissed === 'boolean') ref.dismissed = item.dismissed;
    sources.push(ref);
  });
  return { sources, warnings };
}

/** Parse `CAT_CAFE_LEGACY_STORAGE_ROOTS`; bad JSON yields `[]` and logs a warning. */
export function readLegacySourcesFromEnv(env: Record<string, string | undefined> = process.env): LegacySourceRef[] {
  const { sources, warnings } = parseLegacySourcesFromEnv(env);
  for (const warning of warnings) {
    console.warn(`[legacy-storage-inspector] ${warning}`);
  }
  return sources;
}

function toPosixPath(value: string): string {
  return value.split(sep).join('/');
}

function statFileRef(root: string, relativePath: string): LegacySourceFileRef | null {
  try {
    const full = join(root, ...relativePath.split('/'));
    const stat = statSync(full);
    if (!stat.isFile()) return null;
    return { relativePath, bytes: stat.size, mtime: stat.mtimeMs };
  } catch {
    return null;
  }
}

function statDirMaybe(path: string): { isDirectory: boolean; mtimeMs: number } | null {
  try {
    const stat = statSync(path);
    return { isDirectory: stat.isDirectory(), mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

function statFileMaybe(path: string): { isFile: boolean; size: number; mtimeMs: number } | null {
  try {
    const stat = statSync(path);
    return { isFile: stat.isFile(), size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

function collectFilesUnder(dir: string, cap = 2000): Array<{ size: number; mtimeMs: number }> {
  const files: Array<{ size: number; mtimeMs: number }> = [];
  const stack: string[] = [dir];
  let visited = 0;
  while (stack.length > 0 && files.length < cap && visited < cap) {
    const current = stack.pop() as string;
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (entry.isSymbolicLink()) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        const stat = statFileMaybe(full);
        if (stat?.isFile) files.push({ size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
  }
  return files;
}

interface RedisProbe {
  inventory: LegacyRedisInventory;
  chosenMtimes: number[];
  warnings: string[];
}

function probeRedisLayout(root: string): RedisProbe {
  const redisDir = join(root, 'data', 'redis');
  const rootAofPath = join(redisDir, 'appendonly.aof');
  const multipartPath = join(redisDir, 'appendonlydir');
  const warnings: string[] = [];
  const redisDirStat = statDirMaybe(redisDir);
  if (!redisDirStat?.isDirectory) {
    return {
      inventory: {
        present: false,
        layout: 'none',
        bytes: 0,
        latestMtime: null,
        hasRootAof: false,
        hasMultipartDir: false,
      },
      chosenMtimes: [],
      warnings,
    };
  }
  const rootAof = statFileMaybe(rootAofPath);
  const hasRootAof = rootAof?.isFile === true;
  const multipartDir = statDirMaybe(multipartPath);
  const hasMultipartDir = multipartDir?.isDirectory === true;

  let layout: LegacyRedisLayout = 'none';
  let chosenMtimes: number[] = [];
  let bytes = 0;
  if (hasRootAof && !hasMultipartDir) {
    layout = 'legacy-root';
  } else if (!hasRootAof && hasMultipartDir) {
    layout = 'multipart';
  } else if (hasRootAof && hasMultipartDir) {
    const rootMtime = rootAof?.mtimeMs ?? 0;
    let dirMtime: number | undefined;
    try {
      const entries = readdirSync(multipartPath);
      if (entries.length > 0) {
        dirMtime = multipartDir?.mtimeMs ?? 0;
        for (const name of entries) {
          const stat = statFileMaybe(join(multipartPath, name));
          const entryStat = stat ?? statDirMaybe(join(multipartPath, name));
          if (entryStat) dirMtime = Math.max(dirMtime, entryStat.mtimeMs);
        }
      }
    } catch {
      dirMtime = undefined;
    }
    const margin = 1000;
    if (dirMtime === undefined || rootMtime > dirMtime + margin) {
      layout = 'legacy-root';
    } else if (dirMtime > rootMtime + margin) {
      layout = 'multipart';
    } else {
      // The probe never guesses destructively; report the newer side and warn.
      layout = rootMtime >= dirMtime ? 'legacy-root' : 'multipart';
      warnings.push('redis_aof_layout_ambiguous: root appendonly.aof and appendonlydir mtimes are within 1s');
    }
  }

  if (layout === 'legacy-root' && rootAof?.isFile) {
    bytes = rootAof.size;
    chosenMtimes = [rootAof.mtimeMs];
  } else if (layout === 'multipart') {
    const files = collectFilesUnder(multipartPath);
    bytes = files.reduce((sum, file) => sum + file.size, 0);
    chosenMtimes = files.map((file) => file.mtimeMs);
    if (chosenMtimes.length === 0 && multipartDir) chosenMtimes = [multipartDir.mtimeMs];
  }
  const latestMtime = chosenMtimes.length > 0 ? Math.max(...chosenMtimes) : null;
  return {
    inventory: {
      present: true,
      layout,
      bytes,
      latestMtime,
      hasRootAof,
      hasMultipartDir,
    },
    chosenMtimes,
    warnings,
  };
}

function isExcludedDirectoryName(name: string): boolean {
  if ((LEGACY_EXCLUDED_LABELS as readonly string[]).includes(name)) return true;
  if (/旧插件库存|运行态锁|旧日志/u.test(name)) return true;
  return false;
}

function isExcludedRelativeDir(relativePath: string): boolean {
  const posix = toPosixPath(relativePath);
  return (
    posix === 'data/redis' ||
    posix.startsWith('data/redis/') ||
    posix === 'data/plugins' ||
    posix.startsWith('data/plugins/') ||
    posix === 'plugin-host' ||
    posix.startsWith('plugin-host/') ||
    posix === 'data/logs' ||
    posix.startsWith('data/logs/') ||
    posix === '.git' ||
    posix === 'node_modules' ||
    posix.includes('appendonlydir')
  );
}

function isMemoryRelativePath(posix: string): boolean {
  if (/^(?:data|project)\/memories(?:\/|[.-]|$)/u.test(posix)) return true;
  const base = posix.slice(posix.lastIndexOf('/') + 1);
  return /^memor(?:y|ies).*\.jsonl?$/iu.test(base);
}

function isPhraseRelativePath(posix: string): boolean {
  if (/^(?:data|project)\/phrases(?:\/|[.-]|$)/u.test(posix)) return true;
  const base = posix.slice(posix.lastIndexOf('/') + 1);
  return /^quick-phrases/iu.test(base) || /^phrases.*\.jsonl?$/iu.test(base);
}

interface ContentFiles {
  memoryFiles: LegacySourceFileRef[];
  memoryTruncated: boolean;
  phraseFiles: LegacySourceFileRef[];
  phraseTruncated: boolean;
  warnings: string[];
}

function walkContentFiles(root: string): ContentFiles {
  const memoryFiles: LegacySourceFileRef[] = [];
  const phraseFiles: LegacySourceFileRef[] = [];
  let memoryTruncated = false;
  let phraseTruncated = false;
  const warnings: string[] = [];
  let visited = 0;

  const walk = (dir: string, depth: number): void => {
    if (depth > WALK_MAX_DEPTH || visited >= WALK_MAX_ENTRIES) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (depth === 0) warnings.push(`unable to read legacy root: ${(error as Error).message}`);
      return;
    }
    for (const entry of entries) {
      if (visited >= WALK_MAX_ENTRIES) break;
      visited += 1;
      if (entry.isSymbolicLink()) continue; // never follow links outside the legacy root
      const full = join(dir, entry.name);
      const relRaw = relative(root, full);
      if (relRaw.startsWith('..') || relRaw === '') continue;
      const posix = toPosixPath(relRaw);
      if (entry.isDirectory()) {
        if (isExcludedDirectoryName(entry.name) || isExcludedRelativeDir(posix)) continue;
        walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const isMemory = isMemoryRelativePath(posix);
      const isPhrase = isPhraseRelativePath(posix);
      if (!isMemory && !isPhrase) continue;
      const stat = statFileMaybe(full);
      if (!stat?.isFile) continue;
      const ref: LegacySourceFileRef = { relativePath: posix, bytes: stat.size, mtime: stat.mtimeMs };
      if (isMemory) {
        if (memoryFiles.length < MEMORY_FILE_LIMIT) memoryFiles.push(ref);
        else memoryTruncated = true;
      }
      if (isPhrase) {
        if (phraseFiles.length < PHRASE_FILE_LIMIT) phraseFiles.push(ref);
        else phraseTruncated = true;
      }
    }
  };
  walk(root, 0);
  memoryFiles.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  phraseFiles.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return { memoryFiles, memoryTruncated, phraseFiles, phraseTruncated, warnings };
}

function readEpochPointer(env: Record<string, string | undefined>): {
  activeEpoch?: string;
  dismissedIds: Set<string>;
  warnings: string[];
} {
  const warnings: string[] = [];
  const dismissedIds = new Set<string>();
  const path = env.CAT_CAFE_STORAGE_EPOCH_FILE;
  if (!path || !path.trim()) return { dismissedIds, warnings };
  try {
    if (!existsSync(path)) return { dismissedIds, warnings };
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(parsed)) {
      warnings.push('CAT_CAFE_STORAGE_EPOCH_FILE is not a JSON object; ignored');
      return { dismissedIds, warnings };
    }
    const activeEpochRaw = parsed.activeEpoch ?? parsed.epoch ?? parsed.currentEpoch;
    const activeEpoch =
      typeof activeEpochRaw === 'string' || typeof activeEpochRaw === 'number'
        ? normalizeEpoch(activeEpochRaw)
        : undefined;
    const legacy = parsed.legacySources;
    if (Array.isArray(legacy)) {
      for (const item of legacy) {
        if (!isRecord(item)) continue;
        const id = typeof item.id === 'string' ? item.id.trim() : '';
        if (id && item.dismissed === true) dismissedIds.add(id);
      }
    }
    return activeEpoch !== undefined ? { activeEpoch, dismissedIds, warnings } : { dismissedIds, warnings };
  } catch (error) {
    warnings.push(`unable to read CAT_CAFE_STORAGE_EPOCH_FILE: ${(error as Error).message}`);
    return { dismissedIds, warnings };
  }
}

export interface InspectLegacySourceOptions {
  env?: Record<string, string | undefined>;
}

/**
 * Inspect one legacy source root WITHOUT writing anything. Returns a redacted
 * inventory; message bodies/file contents are never included.
 */
export async function inspectLegacySource(
  source: LegacySourceRef,
  opts: InspectLegacySourceOptions = {},
): Promise<LegacySourceInspection> {
  const env = opts.env ?? process.env;
  const warnings: string[] = [];
  const rootRaw = typeof source.root === 'string' ? source.root.trim() : '';
  const root = rootRaw ? resolve(rootRaw) : '';
  const base: LegacySourceInspection = {
    id: source.id,
    epoch: normaliseSourceEpoch(source.epoch),
    root,
    ...(source.relativeRoot !== undefined ? { relativeRoot: source.relativeRoot } : {}),
    ...(source.dismissed !== undefined ? { dismissed: source.dismissed } : {}),
    ...(source.detectedAt !== undefined ? { detectedAt: source.detectedAt } : {}),
    exists: false,
    roleCount: 0,
    lastModifiedAt: null,
    inventory: {
      redis: {
        present: false,
        layout: 'none',
        bytes: 0,
        latestMtime: null,
        hasRootAof: false,
        hasMultipartDir: false,
      },
      roleFiles: { template: null, catalog: null },
      memories: { count: 0, files: [], truncated: false },
      phrases: { count: 0, files: [], truncated: false },
      rolesCount: 0,
    },
    excluded: [...LEGACY_EXCLUDED_LABELS],
    warnings,
  };
  if (!root) {
    warnings.push('legacy source root is empty');
    return base;
  }
  let rootStat: { isDirectory: boolean; mtimeMs: number } | null = null;
  try {
    rootStat = statDirMaybe(root);
  } catch {
    rootStat = null;
  }
  if (!rootStat?.isDirectory) {
    warnings.push(`legacy source root does not exist: ${root}`);
    return base;
  }

  const template = statFileRef(root, 'project/cat-template.json') ?? statFileRef(root, 'cat-template.json');
  const catalog =
    statFileRef(root, 'project/.cat-cafe/cat-catalog.json') ?? statFileRef(root, '.cat-cafe/cat-catalog.json');

  let roles: Awaited<ReturnType<typeof readLegacyRoles>> = [];
  try {
    roles = await readLegacyRoles(source, { env });
  } catch (error) {
    warnings.push(`unable to read legacy roles: ${(error as Error).message}`);
  }

  const redisProbe = probeRedisLayout(root);
  warnings.push(...redisProbe.warnings);
  const content = walkContentFiles(root);
  warnings.push(...content.warnings);

  const observedMtimes: number[] = [];
  for (const file of [template, catalog, ...content.memoryFiles, ...content.phraseFiles]) {
    if (file) observedMtimes.push(file.mtime);
  }
  observedMtimes.push(...redisProbe.chosenMtimes);
  const lastModifiedAt = observedMtimes.length > 0 ? Math.max(...observedMtimes) : rootStat.mtimeMs;

  return {
    ...base,
    exists: true,
    roleCount: roles.length,
    lastModifiedAt,
    inventory: {
      redis: redisProbe.inventory,
      roleFiles: { template, catalog },
      memories: {
        count: content.memoryFiles.length,
        files: content.memoryFiles,
        truncated: content.memoryTruncated,
      },
      phrases: {
        count: content.phraseFiles.length,
        files: content.phraseFiles,
        truncated: content.phraseTruncated,
      },
      rolesCount: roles.length,
    },
    warnings,
  };
}

function normaliseSourceEpoch(epoch: unknown): string {
  return normalizeEpoch(epoch);
}

export interface InspectLegacyStorageOptions {
  env?: Record<string, string | undefined>;
  sources?: LegacySourceRef[];
}

/**
 * Inspect all legacy sources (from `sources` override or
 * `CAT_CAFE_LEGACY_STORAGE_ROOTS`). Active epoch comes from
 * `CAT_CAFE_STORAGE_EPOCH` (default "1"), with the storage-epoch pointer file
 * used only as a read-only default for epoch/dismiss.
 */
export async function inspectLegacyStorage(opts: InspectLegacyStorageOptions = {}): Promise<LegacyStorageInspection> {
  const env = opts.env ?? process.env;
  const warnings: string[] = [];
  let sources: LegacySourceRef[];
  if (opts.sources) {
    sources = opts.sources;
  } else {
    const parsed = parseLegacySourcesFromEnv(env);
    sources = parsed.sources;
    warnings.push(...parsed.warnings);
  }
  const pointer = readEpochPointer(env);
  warnings.push(...pointer.warnings);
  const envEpoch = env.CAT_CAFE_STORAGE_EPOCH?.trim();
  const activeEpoch = envEpoch && envEpoch.length > 0 ? envEpoch : (pointer.activeEpoch ?? '1');

  const mergedSources = sources.map((source) => {
    if (source.dismissed === undefined && pointer.dismissedIds.has(source.id)) {
      return { ...source, dismissed: true };
    }
    return source;
  });

  const inspected = await Promise.all(mergedSources.map((source) => inspectLegacySource(source, { env })));
  for (const source of inspected) {
    for (const warning of source.warnings) {
      if (!warnings.includes(warning)) warnings.push(warning);
    }
  }

  const detected = inspected.length > 0;
  if (detected) {
    // Warnings are already attached to each source; keep the top-level shape
    // exactly `{ activeEpoch, detected, sources }` per contract.
  }
  return { activeEpoch, detected, sources: inspected };
}
