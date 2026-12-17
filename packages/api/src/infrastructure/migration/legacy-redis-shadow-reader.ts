/**
 * Read-only legacy Redis reader via an isolated "shadow" Redis.
 *
 * SAFETY: the old `<legacyRoot>/data/redis` directory is NEVER opened by any
 * Redis process. It is only copied (with original mtimes preserved) into an
 * isolated temp dir; AOF layout selection/renaming happens exclusively on the
 * COPY, and the spawned `redis-server` uses that copy as `--dir`. The shadow is
 * gracefully shut down and the temp copy removed in `finally`.
 *
 * AOF FLAG NOTE (verified against bundled Redis 8.12): Redis ignores the AOF
 * when started with `--appendonly no` (DBSIZE stays 0). To actually load the
 * legacy AOF we must start the shadow on the isolated COPY with:
 *   `--appendonly yes --appendfsync no --save "" --bind 127.0.0.1
 *    --protected-mode no --dir <tempCopy>`
 * Because `--save ""` and `--appendfsync no` are set and the directory is a
 * throwaway copy, this can never write to legacy data. The legacy AOF is never
 * opened by the shadow process.
 *
 * Loose read: malformed individual records are skipped and reported in
 * `diagnostics.skippedRecords` while the scan continues. Broken messages stay
 * in `thread.messages` with `corrupt: true` + `corruptReason` so the importer
 * can skip exactly them and count them in `skippedItems`.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import {
  LEGACY_EXCLUDED_LABELS,
  type LegacyLabelSummary,
  type LegacyMessageImport,
  type LegacyReadStateSummary,
  type LegacyRedisLayout,
  type LegacyRedisShadowDiagnostics,
  type LegacyRedisShadowResult,
  type LegacySkippedRecord,
  type LegacySourceRef,
  type LegacySummarySummary,
  type LegacyThreadSummary,
} from './legacy-migration-types.js';

const AOF_MTIME_MARGIN_MS = 1_000;
const DEFAULT_TIMEOUT_MS = 60_000;
const KEY_PREFIX = 'cat-cafe:';
const TEMP_PREFIX = 'cat-cafe-legacy-shadow-';
const MAX_CAPTURE_BYTES = 32 * 1024;

export class LegacyRedisShadowError extends Error {
  readonly code: string;
  readonly reason?: string;
  constructor(code: string, message: string, reason?: string) {
    super(message);
    this.name = 'LegacyRedisShadowError';
    this.code = code;
    this.reason = reason;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function parseFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function parsePositiveNumber(value: unknown): number | undefined {
  const parsed = parseFiniteNumber(value);
  return parsed !== undefined && parsed > 0 ? parsed : undefined;
}

const REDIS_SERVER_ANCESTOR_DEPTHS = 7;

export interface LegacyRedisServerLookupOptions {
  /** Test seam: directory containing the resolving module/entry (default: this module). */
  moduleDir?: string;
  /** Test seam: target platform (default: process.platform). */
  platform?: NodeJS.Platform;
  /** Test seam: target arch (default: process.arch). */
  arch?: string;
  /** Test seam: cwd fallback (default: process.cwd()). */
  cwd?: string;
  /** Test seam: runtime/install root override (default: env.CAT_CAFE_RUNTIME_ROOT). */
  runtimeRoot?: string;
}

/**
 * Walk from a module directory up to 7 ancestors (0..7). This finds the same
 * install root from the unbundled `src/`/`dist/` tree (5 ancestors) and from the
 * esbuild-packed `packages/api/dist/index.desktop.js` (3 ancestors).
 */
function moduleAncestorRoots(moduleDir: string, maxDepth = REDIS_SERVER_ANCESTOR_DEPTHS): string[] {
  const roots: string[] = [];
  let dir = resolve(moduleDir);
  for (let depth = 0; depth <= maxDepth; depth += 1) {
    if (roots.includes(dir)) break;
    roots.push(dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return roots;
}

/**
 * Ordered candidate list for the portable redis-server binary:
 *   1. explicitPath / `CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER`
 *   2. `CAT_CAFE_RUNTIME_ROOT` (install root): `.cat-cafe/redis/<platformSeg>/...`
 *      plus `bundled/redis/...`
 *   3. the module's 0..7 ancestor directories (packaged and unbundled layouts)
 *   4. `process.cwd()`
 *
 * platformSeg: Windows `windows`, macOS `darwin-${arch}`; the executable is
 * `redis-server.exe` on Windows and `redis-server` elsewhere.
 */
export function legacyRedisServerCandidates(
  env: Record<string, string | undefined> = process.env,
  explicitPath?: string,
  options: LegacyRedisServerLookupOptions = {},
): string[] {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const exeName = platform === 'win32' ? 'redis-server.exe' : 'redis-server';
  const platformSeg = platform === 'win32' ? 'windows' : `darwin-${arch === 'arm64' ? 'arm64' : 'x64'}`;
  const candidates: string[] = [];
  const addCandidate = (candidate: string): void => {
    if (!candidates.includes(candidate)) candidates.push(candidate);
  };

  const envPath = nonEmpty(explicitPath) ?? nonEmpty(env.CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER);
  if (envPath) addCandidate(resolve(envPath));

  const baseRoots: string[] = [];
  const addBaseRoot = (base: string | undefined): void => {
    if (!base) return;
    const resolved = resolve(base);
    if (!baseRoots.includes(resolved)) baseRoots.push(resolved);
  };
  // The runtime/install root comes before module ancestors: in a packaged
  // desktop the entry module sits inside the install tree, but an explicit
  // runtime root is the authoritative location.
  addBaseRoot(nonEmpty(options.runtimeRoot) ?? nonEmpty(env.CAT_CAFE_RUNTIME_ROOT));
  const moduleDir = options.moduleDir ?? dirname(fileURLToPath(import.meta.url));
  for (const ancestor of moduleAncestorRoots(moduleDir)) addBaseRoot(ancestor);
  addBaseRoot(options.cwd ?? process.cwd());

  for (const base of baseRoots) {
    addCandidate(join(base, '.cat-cafe', 'redis', platformSeg, exeName));
    // Keep the historical Windows path as an explicit candidate.
    if (platform === 'win32') addCandidate(join(base, '.cat-cafe', 'redis', 'windows', exeName));
    addCandidate(join(base, 'bundled', 'redis', exeName));
    addCandidate(join(base, 'bundled', 'redis', platformSeg, exeName));
    if (platform === 'win32') addCandidate(join(base, 'bundled', 'redis', 'windows', exeName));
  }
  return candidates;
}

/**
 * Resolve the bundled/portable redis-server binary. Returns null when no
 * candidate exists.
 */
export function resolveLegacyRedisServerPath(
  env: Record<string, string | undefined> = process.env,
  explicitPath?: string,
  options: LegacyRedisServerLookupOptions = {},
): string | null {
  for (const candidate of legacyRedisServerCandidates(env, explicitPath, options)) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function copyTreePreservingTimes(source: string, destination: string, warnings: string[], relative = ''): void {
  const stat = lstatSync(source);
  if (stat.isSymbolicLink()) {
    warnings.push(`skipped_symlink:${relative || basename(source)}`);
    return;
  }
  if (stat.isDirectory()) {
    mkdirSync(destination, { recursive: true });
    for (const name of readdirSync(source)) {
      copyTreePreservingTimes(
        join(source, name),
        join(destination, name),
        warnings,
        relative ? `${relative}/${name}` : name,
      );
    }
    try {
      utimesSync(destination, stat.atime, stat.mtime);
    } catch {
      // mtime preservation is best-effort for directories
    }
    return;
  }
  if (stat.isFile()) {
    copyFileSync(source, destination);
    try {
      utimesSync(destination, stat.atime, stat.mtime);
    } catch {
      // ignore
    }
    return;
  }
  warnings.push(`skipped_special_file:${relative || basename(source)}`);
}

function uniqueBackupPath(dir: string, name: string): string {
  const first = join(dir, name);
  if (!existsSync(first)) return first;
  const stem = name.replace(/\.bak$/u, '');
  for (let index = 1; index < 100; index += 1) {
    const next = join(dir, `${stem}-${index}.bak`);
    if (!existsSync(next)) return next;
  }
  return join(dir, `${stem}-${Date.now()}.bak`);
}

export interface AppliedAofLayout {
  layout: LegacyRedisLayout;
  archivedPath?: string;
  reason?: string;
}

/**
 * Apply the same AOF layout semantics as desktop `prepareRedisAofLayout`, but
 * ONLY on a copied temp directory. Non-destructive: stale layouts are renamed
 * aside on the copy; ambiguous mtimes throw `AOF_LAYOUT_CONFLICT`.
 */
export function applyLegacyAofLayoutOnCopy(
  redisCopyDir: string,
  options: { now?: number; log?: (message: string) => void } = {},
): AppliedAofLayout {
  const now = options.now ?? Date.now();
  const log = options.log ?? (() => {});
  const rootAof = join(redisCopyDir, 'appendonly.aof');
  const multipartDir = join(redisCopyDir, 'appendonlydir');
  const hasRoot = existsSync(rootAof);
  const hasDir = existsSync(multipartDir);
  if (!hasRoot && !hasDir) {
    log('[legacy-shadow] layout=none');
    return { layout: 'none' };
  }
  if (hasRoot && !hasDir) {
    log('[legacy-shadow] layout=legacy-root');
    return { layout: 'legacy-root' };
  }
  if (!hasRoot && hasDir) {
    log('[legacy-shadow] layout=multipart');
    return { layout: 'multipart' };
  }
  const entries = readdirSync(multipartDir);
  const rootMtime = statSync(rootAof).mtimeMs;
  let dirMtime: number | undefined;
  if (entries.length > 0) {
    dirMtime = statSync(multipartDir).mtimeMs;
    for (const name of entries) {
      try {
        const entry = statSync(join(multipartDir, name));
        dirMtime = Math.max(dirMtime, entry.mtimeMs);
      } catch {
        // ignore unreadable entry for mtime reasoning
      }
    }
  }
  if (dirMtime === undefined || rootMtime > dirMtime + AOF_MTIME_MARGIN_MS) {
    const backup = uniqueBackupPath(redisCopyDir, `appendonlydir.stale-${now}.bak`);
    renameSync(multipartDir, backup);
    log(`[legacy-shadow] layout=legacy-root archived-stale-multipart=${basename(backup)}`);
    return { layout: 'legacy-root', archivedPath: backup, reason: 'root_aof_newer' };
  }
  if (dirMtime > rootMtime + AOF_MTIME_MARGIN_MS) {
    const backup = uniqueBackupPath(redisCopyDir, `appendonly.aof.legacy-${now}.bak`);
    renameSync(rootAof, backup);
    log(`[legacy-shadow] layout=multipart archived-stale-root=${basename(backup)}`);
    return { layout: 'multipart', archivedPath: backup, reason: 'multipart_newer' };
  }
  throw new LegacyRedisShadowError(
    'AOF_LAYOUT_CONFLICT',
    `Redis root appendonly.aof and appendonlydir mtimes are within ${AOF_MTIME_MARGIN_MS}ms on the legacy copy; refusing to guess which history is authoritative`,
    'ambiguous-mtimes',
  );
}

function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => {
        if (error) reject(error);
        else if (port > 0) resolvePort(port);
        else reject(new Error('unable to allocate a loopback port for the shadow Redis'));
      });
    });
  });
}

interface ShadowClientConfig {
  host: string;
  port: number;
}

function createShadowClient(port: number): Redis {
  const client = new Redis({
    host: '127.0.0.1',
    port,
    lazyConnect: true,
    connectTimeout: 1_000,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
    enableOfflineQueue: false,
    enableReadyCheck: false,
  });
  // Never let a stale ioredis error event crash the API process during retries.
  client.on('error', () => {});
  return client;
}

function capture(stream: NodeJS.ReadableStream | null): () => string {
  let buffer = '';
  if (!stream) return () => buffer;
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buffer += chunk;
    if (buffer.length > MAX_CAPTURE_BYTES) buffer = buffer.slice(-MAX_CAPTURE_BYTES);
  });
  return () => buffer;
}

async function waitForExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode !== null) return true;
  return new Promise((resolveExit) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proc.off('exit', onExit);
      resolveExit(value);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    proc.once('exit', onExit);
  });
}

async function stopShadowRedis(client: Redis | null, proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null) {
    try {
      client?.disconnect();
    } catch {
      // ignore
    }
    return;
  }
  // Graceful shutdown first: SHUTDOWN NOSAVE on the throwaway copy.
  let shutdownSent = false;
  if (client) {
    try {
      // SHUTDOWN closes the connection, so ioredis rejects even on success.
      await Promise.race([client.shutdown('NOSAVE'), delay(1_500)]).catch(() => {});
      shutdownSent = true;
    } catch {
      shutdownSent = false;
    }
  }
  try {
    client?.disconnect();
  } catch {
    // ignore
  }
  if (!shutdownSent) {
    try {
      // Fallback: ask redis-cli-like path? No — just terminate the isolated child.
      proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  const exited = await waitForExit(proc, 3_000);
  if (exited) return;
  try {
    proc.kill('SIGTERM');
  } catch {
    // ignore
  }
  if (await waitForExit(proc, 2_000)) return;
  try {
    proc.kill('SIGKILL');
  } catch {
    // ignore
  }
  await waitForExit(proc, 1_000);
}

// ── Redis key helpers ──────────────────────────────────────────────────────

async function scanAllKeys(client: Redis): Promise<string[]> {
  const keys: string[] = [];
  let cursor = '0';
  do {
    const [next, batch] = await client.scan(cursor, 'COUNT', 500);
    keys.push(...batch);
    cursor = next;
  } while (cursor !== '0');
  return keys;
}

async function typeBatch(client: Redis, keys: readonly string[]): Promise<Map<string, string>> {
  const types = new Map<string, string>();
  for (let offset = 0; offset < keys.length; offset += 400) {
    const chunk = keys.slice(offset, offset + 400);
    const pipeline = client.pipeline();
    for (const key of chunk) pipeline.type(key);
    const results = await pipeline.exec();
    if (!results) continue;
    results.forEach(([error, value], index) => {
      const key = chunk[index];
      if (!error && typeof value === 'string' && key !== undefined) types.set(key, value);
    });
  }
  return types;
}

async function hgetallBatch(client: Redis, keys: readonly string[]): Promise<Map<string, Record<string, string>>> {
  const out = new Map<string, Record<string, string>>();
  for (let offset = 0; offset < keys.length; offset += 200) {
    const chunk = keys.slice(offset, offset + 200);
    const pipeline = client.pipeline();
    for (const key of chunk) pipeline.hgetall(key);
    const results = await pipeline.exec();
    if (!results) continue;
    results.forEach(([error, value], index) => {
      const key = chunk[index];
      if (!error && key !== undefined && isRecord(value)) out.set(key, value as Record<string, string>);
    });
  }
  return out;
}

async function smembersBatch(client: Redis, keys: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (let offset = 0; offset < keys.length; offset += 200) {
    const chunk = keys.slice(offset, offset + 200);
    const pipeline = client.pipeline();
    for (const key of chunk) pipeline.smembers(key);
    const results = await pipeline.exec();
    if (!results) continue;
    results.forEach(([error, value], index) => {
      const key = chunk[index];
      if (!error && key !== undefined && Array.isArray(value)) out.set(key, value as string[]);
    });
  }
  return out;
}

interface MessageIndexEntry {
  id: string;
  score: number;
}

async function readThreadMessageIndexes(
  client: Redis,
  entries: ReadonlyArray<{ threadId: string; key: string; type: string }>,
): Promise<Map<string, MessageIndexEntry[]>> {
  const out = new Map<string, MessageIndexEntry[]>();
  if (entries.length === 0) return out;
  const pipeline = client.pipeline();
  for (const entry of entries) {
    if (entry.type === 'zset') pipeline.zrange(entry.key, 0, -1, 'WITHSCORES');
    else if (entry.type === 'list') pipeline.lrange(entry.key, 0, -1);
    else if (entry.type === 'set') pipeline.smembers(entry.key);
    else pipeline.exists(entry.key);
  }
  const results = await pipeline.exec();
  if (!results) return out;
  results.forEach(([error, value], index) => {
    const entry = entries[index];
    if (error || !entry || !Array.isArray(value)) return;
    const items: MessageIndexEntry[] = [];
    if (entry.type === 'zset') {
      const flat = value as string[];
      for (let i = 0; i + 1 < flat.length; i += 2) {
        const id = flat[i];
        const score = Number(flat[i + 1]);
        if (typeof id === 'string' && id.length > 0) {
          items.push({ id, score: Number.isFinite(score) ? score : 0 });
        }
      }
    } else {
      for (const member of value as string[]) {
        if (typeof member === 'string' && member.length > 0) items.push({ id: member, score: 0 });
      }
    }
    const existing = out.get(entry.threadId);
    out.set(entry.threadId, existing ? [...existing, ...items] : items);
  });
  return out;
}

type LogicalKey =
  | { kind: 'thread'; id: string }
  | { kind: 'thread-participants'; id: string }
  | { kind: 'thread-messages'; id: string }
  | { kind: 'message'; id: string }
  | { kind: 'summary'; id: string }
  | { kind: 'label'; id: string }
  | { kind: 'read-state'; id: string };

function classifyLogicalKey(logical: string): LogicalKey | null {
  if (logical.startsWith('thread:')) {
    const rest = logical.slice('thread:'.length);
    if (!rest) return null;
    if (rest.endsWith(':participants')) {
      const id = rest.slice(0, -':participants'.length);
      return id ? { kind: 'thread-participants', id } : null;
    }
    if (rest.includes(':')) return null;
    return { kind: 'thread', id: rest };
  }
  if (logical.startsWith('msg:thread:')) {
    const id = logical.slice('msg:thread:'.length);
    return id ? { kind: 'thread-messages', id } : null;
  }
  if (logical.startsWith('msg:')) {
    const rest = logical.slice('msg:'.length);
    if (!rest || rest.includes(':')) return null;
    if (rest === 'timeline' || rest === 'append-pending-threads') return null;
    return { kind: 'message', id: rest };
  }
  if (logical.startsWith('summary:')) {
    const rest = logical.slice('summary:'.length);
    return rest && !rest.includes(':') ? { kind: 'summary', id: rest } : null;
  }
  if (logical.startsWith('label:')) {
    const rest = logical.slice('label:'.length);
    return rest && !rest.includes(':') ? { kind: 'label', id: rest } : null;
  }
  if (logical.startsWith('read-state:')) {
    const rest = logical.slice('read-state:'.length);
    return rest ? { kind: 'read-state', id: rest } : null;
  }
  return null;
}

interface KeyEntry {
  actual: string;
  prefixed: boolean;
}

/** Merge prefixed + unprefixed forms, preferring the `cat-cafe:` form. */
function resolveLogicalKeys(keys: readonly string[]): Map<string, KeyEntry> {
  const logical = new Map<string, KeyEntry>();
  for (const key of keys) {
    const prefixed = key.startsWith(KEY_PREFIX);
    const name = prefixed ? key.slice(KEY_PREFIX.length) : key;
    if (!classifyLogicalKey(name)) continue;
    const existing = logical.get(name);
    if (!existing) {
      logical.set(name, { actual: key, prefixed });
    } else if (prefixed && !existing.prefixed) {
      logical.set(name, { actual: key, prefixed });
    }
  }
  return logical;
}

// ── Record parsing ─────────────────────────────────────────────────────────

const CORRUPT_FROM: LegacyMessageImport['from'] = { kind: 'system', service: 'legacy-unreadable' };

function parseLegacySender(hash: Record<string, string>): { from: LegacyMessageImport['from']; ok: boolean } {
  const rawFrom = hash.from;
  if (rawFrom !== undefined && rawFrom !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawFrom);
    } catch {
      return { from: CORRUPT_FROM, ok: false };
    }
    if (isRecord(parsed)) {
      const kind = parsed.kind;
      if (kind === 'user') {
        const userId = nonEmpty(parsed.userId);
        return { from: { kind: 'user', ...(userId ? { userId } : {}) }, ok: true };
      }
      if (kind === 'agent') {
        const catId = nonEmpty(parsed.catId);
        if (catId) return { from: { kind: 'agent', catId }, ok: true };
        return { from: CORRUPT_FROM, ok: false };
      }
      if (kind === 'system') {
        const service = nonEmpty(parsed.service);
        return { from: { kind: 'system', ...(service ? { service } : {}) }, ok: true };
      }
      if (kind === 'external' || kind === 'plugin') {
        // External/plugin senders never become operator-authored user messages.
        const service =
          kind === 'external' ? `legacy-external:${nonEmpty(parsed.connectorId) ?? 'unknown'}` : 'legacy-plugin';
        return { from: { kind: 'system', service }, ok: true };
      }
    }
    return { from: CORRUPT_FROM, ok: false };
  }
  if (nonEmpty(hash.source)) {
    return { from: { kind: 'system', service: 'legacy-external' }, ok: true };
  }
  const catId = nonEmpty(hash.catId);
  const userId = nonEmpty(hash.userId);
  const origin = nonEmpty(hash.origin);
  if (catId && catId !== 'system') return { from: { kind: 'agent', catId }, ok: true };
  if (catId === 'system' || userId === 'system' || userId === 'scheduler' || origin === 'briefing') {
    return {
      from: { kind: 'system', service: origin === 'briefing' ? 'legacy-briefing' : (userId ?? 'system') },
      ok: true,
    };
  }
  if (userId) return { from: { kind: 'user', userId }, ok: true };
  return { from: CORRUPT_FROM, ok: false };
}

function isSafeRelativeAttachmentPath(value: string): boolean {
  if (value.length === 0 || value.includes('\0')) return false;
  if (/^[A-Za-z]:[\\/]/u.test(value) || value.startsWith('\\') || value.startsWith('/') || value.startsWith('//')) {
    return false;
  }
  const segments = value.split(/[\\/]/u);
  return !segments.includes('..');
}

function parseLegacyAttachments(hash: Record<string, string>): LegacyMessageImport['attachments'] | undefined {
  const raw = hash.attachments;
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const out: Array<{ path: string; name?: string; mimeType?: string }> = [];
  for (const item of parsed) {
    if (typeof item === 'string') {
      if (isSafeRelativeAttachmentPath(item)) out.push({ path: item, name: basename(item) });
      continue;
    }
    if (!isRecord(item)) continue;
    const path = nonEmpty(item.path) ?? nonEmpty(item.filePath) ?? nonEmpty(item.localPath);
    if (!path || !isSafeRelativeAttachmentPath(path)) continue;
    const name = nonEmpty(item.name) ?? basename(path);
    const mimeType = nonEmpty(item.mimeType) ?? nonEmpty(item.type);
    out.push({ path, name, ...(mimeType ? { mimeType } : {}) });
  }
  return out.length > 0 ? out : undefined;
}

interface ParsedMessageOutcome {
  message: LegacyMessageImport;
  corrupt: boolean;
  corruptReason?: string;
  deleted: boolean;
  deletedReason?: string;
}

function parseLegacyMessageRecord(
  id: string,
  hash: Record<string, string> | undefined,
  fallbackTimestamp: number | undefined,
): ParsedMessageOutcome {
  if (!hash) {
    return {
      message: {
        legacyId: id,
        from: CORRUPT_FROM,
        content: '',
        ...(fallbackTimestamp && fallbackTimestamp > 0 ? { timestamp: fallbackTimestamp } : {}),
        corrupt: true,
        corruptReason: 'message_hash_missing',
      },
      corrupt: true,
      corruptReason: 'message_hash_missing',
      deleted: false,
    };
  }
  const deletedAt = parsePositiveNumber(hash.deletedAt);
  if (hash._tombstone === '1' || hash._tombstone === 'true' || deletedAt !== undefined) {
    return {
      message: { legacyId: id, from: CORRUPT_FROM, content: '' },
      corrupt: false,
      deleted: true,
      deletedReason: 'message_deleted',
    };
  }
  if (nonEmpty(hash.recall)) {
    return {
      message: { legacyId: id, from: CORRUPT_FROM, content: '' },
      corrupt: false,
      deleted: true,
      deletedReason: 'message_recalled',
    };
  }
  const content = typeof hash.content === 'string' ? hash.content : '';
  const timestamp = parsePositiveNumber(hash.timestamp);
  const sender = parseLegacySender(hash);
  const attachments = parseLegacyAttachments(hash);

  let corruptReason: string | undefined;
  if (content.trim().length === 0) corruptReason = 'empty_content';
  else if (!sender.ok) corruptReason = 'invalid_sender';
  else if (timestamp === undefined) corruptReason = 'invalid_timestamp';

  const message: LegacyMessageImport = {
    legacyId: id,
    from: sender.from,
    content,
    ...(timestamp !== undefined ? { timestamp } : {}),
    ...(attachments ? { attachments } : {}),
    ...(corruptReason ? { corrupt: true, corruptReason } : {}),
  };
  return {
    message,
    corrupt: corruptReason !== undefined,
    corruptReason,
    deleted: false,
  };
}

function parseStringArray(value: string | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

interface ParsedThreadHash {
  title: string;
  projectPath: string;
  createdAt?: number;
  lastActiveAt?: number;
  preferredCats: string[];
  participants: string[];
  deleted: boolean;
}

function parseThreadHash(hash: Record<string, string>): ParsedThreadHash {
  const deletedAt = parsePositiveNumber(hash.deletedAt);
  return {
    title: typeof hash.title === 'string' ? hash.title : '',
    projectPath: nonEmpty(hash.projectPath) ?? 'default',
    createdAt: parsePositiveNumber(hash.createdAt),
    lastActiveAt: parsePositiveNumber(hash.lastActiveAt),
    preferredCats: parseStringArray(hash.preferredCats),
    participants: parseStringArray(hash.participants),
    deleted: hash._tombstone === '1' || hash._tombstone === 'true' || deletedAt !== undefined,
  };
}

interface ParseContext {
  skippedRecords: LegacySkippedRecord[];
  warnings: string[];
}

function parseLabelRecord(
  id: string,
  hash: Record<string, string> | undefined,
  context: ParseContext,
  actualKey: string,
): LegacyLabelSummary | null {
  if (!hash) {
    context.skippedRecords.push({ kind: 'label', id, reason: 'label_hash_missing' });
    return null;
  }
  const labelId = nonEmpty(hash.id) ?? id;
  if (!labelId || (nonEmpty(hash.name) === undefined && nonEmpty(hash.color) === undefined)) {
    context.skippedRecords.push({ kind: 'label', id, reason: 'missing_label_fields' });
    return null;
  }
  const sortOrder = parseFiniteNumber(hash.sortOrder);
  const createdAt = parseFiniteNumber(hash.createdAt);
  const name = nonEmpty(hash.name);
  const color = nonEmpty(hash.color);
  const createdBy = nonEmpty(hash.createdBy);
  void actualKey;
  return {
    id: labelId,
    ...(name ? { name } : {}),
    ...(color ? { color } : {}),
    ...(sortOrder !== undefined ? { sortOrder } : {}),
    ...(createdBy ? { createdBy } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
  };
}

function parseSummaryRecord(
  id: string,
  hash: Record<string, string> | undefined,
  context: ParseContext,
  actualKey: string,
): LegacySummarySummary | null {
  if (!hash) {
    context.skippedRecords.push({ kind: 'summary', id, reason: 'summary_hash_missing' });
    return null;
  }
  const summaryId = nonEmpty(hash.id) ?? id;
  if (!summaryId) {
    context.skippedRecords.push({ kind: 'summary', id, reason: 'missing_summary_id' });
    return null;
  }
  const topic = nonEmpty(hash.topic);
  const content = nonEmpty(hash.content) ?? nonEmpty(hash.summary) ?? nonEmpty(hash.text);
  if (!topic && !content && !nonEmpty(hash.threadId)) {
    context.skippedRecords.push({ kind: 'summary', id, reason: 'missing_summary_content' });
    return null;
  }
  const conclusions = parseStringArray(hash.conclusions);
  const openQuestions = parseStringArray(hash.openQuestions);
  const createdAt = parseFiniteNumber(hash.createdAt);
  const updatedAt = parseFiniteNumber(hash.updatedAt);
  const threadId = nonEmpty(hash.threadId);
  const createdBy = nonEmpty(hash.createdBy);
  const kind = nonEmpty(hash.kind);
  void actualKey;
  return {
    id: summaryId,
    ...(threadId ? { threadId } : {}),
    ...(content ? { content } : {}),
    ...(topic ? { topic } : {}),
    ...(conclusions.length > 0 ? { conclusions } : {}),
    ...(openQuestions.length > 0 ? { openQuestions } : {}),
    ...(createdBy ? { createdBy } : {}),
    ...(kind ? { kind } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

function parseReadStateRecord(
  rest: string,
  hash: Record<string, string> | undefined,
  context: ParseContext,
  actualKey: string,
): LegacyReadStateSummary | null {
  if (!hash || Object.keys(hash).length === 0) {
    context.skippedRecords.push({ kind: 'read-state', id: rest, reason: 'read_state_empty' });
    return null;
  }
  const lastReadMessageId = nonEmpty(hash.lastReadMessageId);
  const cursor = nonEmpty(hash.lastReadVisibilityCursor);
  const updatedAt = parseFiniteNumber(hash.updatedAt);
  if (!lastReadMessageId && !cursor && updatedAt === undefined) {
    context.skippedRecords.push({ kind: 'read-state', id: rest, reason: 'missing_read_state_fields' });
    return null;
  }
  const colon = rest.indexOf(':');
  const userId = colon > 0 ? rest.slice(0, colon) : undefined;
  const threadId = colon > 0 ? rest.slice(colon + 1) : rest;
  return {
    key: actualKey,
    ...(userId ? { userId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(lastReadMessageId ? { lastReadMessageId } : {}),
    ...(cursor ? { lastReadVisibilityCursor: cursor } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

export interface ReadLegacyRedisShadowOptions {
  env?: Record<string, string | undefined>;
  /** Overrides `CAT_CAFE_LEGACY_MIGRATION_SHADOW_TIMEOUT_MS` (default 60s). */
  timeoutMs?: number;
  /** Explicit redis-server binary path. */
  serverPath?: string;
  /** Overrides `CAT_CAFE_LEGACY_MIGRATION_TMPDIR` (default os.tmpdir()). */
  tempRoot?: string;
  log?: (message: string) => void;
}

interface ShadowResultHolder {
  result?: LegacyRedisShadowResult;
}

/**
 * Read legacy Redis content through an isolated shadow copy.
 * Never opens the legacy `data/redis` directory with Redis.
 */
export async function readLegacyRedisShadow(
  source: LegacySourceRef,
  opts: ReadLegacyRedisShadowOptions = {},
): Promise<LegacyRedisShadowResult> {
  const env = opts.env ?? process.env;
  const warnings: string[] = [];
  const skippedRecords: LegacySkippedRecord[] = [];
  const context: ParseContext = { skippedRecords, warnings };
  const sourceId = source.id;
  const sourceRoot = resolve(String(source.root ?? ''));
  const legacyRedisDir = join(sourceRoot, 'data', 'redis');

  const emptyResult = (extraWarnings: string[] = []): LegacyRedisShadowResult => ({
    threads: [],
    labels: [],
    summaries: [],
    readStates: [],
    diagnostics: {
      sourceId,
      warnings: [...warnings, ...extraWarnings],
      skippedRecords,
      tempCleanup: 'not-needed',
    },
    excluded: [...LEGACY_EXCLUDED_LABELS],
  });

  if (!sourceRoot || !existsSync(legacyRedisDir)) {
    return emptyResult(['legacy_redis_absent']);
  }
  let redisStat: ReturnType<typeof statSync>;
  try {
    redisStat = statSync(legacyRedisDir);
  } catch (error) {
    return emptyResult([`legacy_redis_unreadable:${(error as Error).message}`]);
  }
  if (!redisStat.isDirectory()) return emptyResult(['legacy_redis_not_a_directory']);
  if (!existsSync(join(legacyRedisDir, 'appendonly.aof')) && !existsSync(join(legacyRedisDir, 'appendonlydir'))) {
    return emptyResult(['legacy_redis_aof_missing']);
  }

  const envTimeout = parsePositiveNumber(env.CAT_CAFE_LEGACY_MIGRATION_SHADOW_TIMEOUT_MS);
  const timeoutMs = opts.timeoutMs ?? envTimeout ?? DEFAULT_TIMEOUT_MS;

  const serverPath = resolveLegacyRedisServerPath(env, opts.serverPath);
  if (!serverPath) {
    throw new LegacyRedisShadowError(
      'REDIS_SERVER_MISSING',
      'No bundled/portable redis-server binary found for the legacy shadow read (set CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER)',
      'redis-server-missing',
    );
  }

  const configuredTempRoot = nonEmpty(opts.tempRoot) ?? nonEmpty(env.CAT_CAFE_LEGACY_MIGRATION_TMPDIR) ?? tmpdir();
  const tempRoot = resolve(configuredTempRoot);
  mkdirSync(tempRoot, { recursive: true });
  const tempDir = mkdtempSync(join(tempRoot, TEMP_PREFIX));
  const redisCopyDir = join(tempDir, 'redis');
  const holder: ShadowResultHolder = {};
  let proc: ChildProcess | null = null;
  let client: Redis | null = null;
  let tempCleanup: LegacyRedisShadowDiagnostics['tempCleanup'] = 'failed';
  const log = opts.log ?? (() => {});

  try {
    mkdirSync(redisCopyDir, { recursive: true });
    copyTreePreservingTimes(legacyRedisDir, redisCopyDir, warnings);
    const applied = applyLegacyAofLayoutOnCopy(redisCopyDir, { log });
    if (applied.layout === 'none') {
      holder.result = emptyResult(['legacy_redis_aof_missing']);
      return holder.result;
    }
    if (applied.archivedPath) {
      warnings.push(`aof_layout_resolved:${applied.layout}:${applied.reason ?? 'mtime'}`);
    }

    const port = await allocateLoopbackPort();
    const args = [
      '--port',
      String(port),
      '--bind',
      '127.0.0.1',
      '--protected-mode',
      'no',
      '--dir',
      redisCopyDir,
      '--save',
      '',
      '--appendonly',
      'yes',
      '--appendfsync',
      'no',
      '--auto-aof-rewrite-percentage',
      '0',
      '--aof-load-truncated',
      'yes',
      '--daemonize',
      'no',
      '--loglevel',
      'warning',
    ];
    log(`[legacy-shadow] spawning shadow redis on 127.0.0.1:${port} (temp copy only)`);
    proc = spawn(serverPath, args, {
      // argv already carries an absolute `--dir redisCopyDir`; use the binary's
      // own directory as cwd so Windows DLL lookup does not depend on the
      // caller's project directory (same convention as the desktop launcher).
      cwd: dirname(serverPath),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const readOut = capture(proc.stdout);
    const readErr = capture(proc.stderr);
    let spawnError: Error | undefined;
    proc.on('error', (error) => {
      spawnError = error;
    });

    // Readiness: AOF may take a while to load; Redis answers LOADING meanwhile.
    const deadline = Date.now() + timeoutMs;
    let lastProbeError = '';
    while (Date.now() < deadline) {
      if (spawnError) {
        throw new LegacyRedisShadowError(
          'SHADOW_REDIS_SPAWN_FAILED',
          `failed to spawn shadow redis: ${spawnError.message}`,
          spawnError.message,
        );
      }
      if (proc.exitCode !== null) {
        const tail = `${readOut()}\n${readErr()}`.trim().slice(-1500);
        throw new LegacyRedisShadowError(
          'SHADOW_REDIS_EXITED',
          `shadow redis exited before becoming ready (code ${proc.exitCode}): ${tail}`,
          'exited-before-ready',
        );
      }
      const candidate = createShadowClient(port);
      try {
        await candidate.connect();
        const pong = await candidate.ping();
        if (pong === 'PONG') {
          client = candidate;
          break;
        }
        lastProbeError = `unexpected PING reply: ${String(pong)}`;
        candidate.disconnect();
      } catch (error) {
        lastProbeError = (error as Error).message;
        try {
          candidate.disconnect();
        } catch {
          // ignore
        }
      }
      await delay(75);
    }
    if (!client) {
      const tail = `${readOut()}\n${readErr()}`.trim().slice(-1500);
      throw new LegacyRedisShadowError(
        'SHADOW_REDIS_TIMEOUT',
        `shadow redis did not become ready within ${timeoutMs}ms (${lastProbeError}): ${tail}`,
        'readiness-timeout',
      );
    }

    // Make sure the loaded dataset is the AOF we copied (sanity signal only).
    let redisVersion: string | undefined;
    try {
      const info = await client.info('server');
      const match = /^redis_version:(.+)$/mu.exec(info);
      redisVersion = match?.[1]?.trim();
    } catch {
      // informational only
    }

    const keys = await scanAllKeys(client);
    const logicalKeys = resolveLogicalKeys(keys);
    const group = (kind: LogicalKey['kind']): Array<{ logical: string; entry: KeyEntry; id: string }> => {
      const out: Array<{ logical: string; entry: KeyEntry; id: string }> = [];
      for (const [logical, entry] of logicalKeys) {
        const classified = classifyLogicalKey(logical);
        if (classified?.kind === kind) out.push({ logical, entry, id: classified.id });
      }
      out.sort((a, b) => a.logical.localeCompare(b.logical));
      return out;
    };

    const threadDetailEntries = group('thread');
    const threadParticipantEntries = group('thread-participants');
    const threadMessageEntries = group('thread-messages');
    const messageEntries = group('message');
    const summaryEntries = group('summary');
    const labelEntries = group('label');
    const readStateEntries = group('read-state');

    const allActualKeys = [
      ...threadDetailEntries.map((entry) => entry.entry.actual),
      ...threadParticipantEntries.map((entry) => entry.entry.actual),
      ...threadMessageEntries.map((entry) => entry.entry.actual),
      ...messageEntries.map((entry) => entry.entry.actual),
      ...summaryEntries.map((entry) => entry.entry.actual),
      ...labelEntries.map((entry) => entry.entry.actual),
      ...readStateEntries.map((entry) => entry.entry.actual),
    ];
    const types = await typeBatch(client, allActualKeys);

    // 1) thread details + participants
    const threadHashKeys = threadDetailEntries
      .filter((entry) => types.get(entry.entry.actual) === 'hash')
      .map((entry) => entry.entry.actual);
    for (const entry of threadDetailEntries) {
      const type = types.get(entry.entry.actual);
      if (type !== 'hash') {
        skippedRecords.push({ kind: 'thread', id: entry.id, reason: `unexpected_type:${type ?? 'missing'}` });
      }
    }
    const threadHashes = await hgetallBatch(client, threadHashKeys);
    const participantHashes = await smembersBatch(
      client,
      threadParticipantEntries
        .filter((entry) => types.get(entry.entry.actual) === 'set')
        .map((entry) => entry.entry.actual),
    );

    // 2) thread -> message ids
    const messageIndexMap = await readThreadMessageIndexes(
      client,
      threadMessageEntries.map((entry) => ({
        threadId: entry.id,
        key: entry.entry.actual,
        type: types.get(entry.entry.actual) ?? 'none',
      })),
    );
    for (const entry of threadMessageEntries) {
      const type = types.get(entry.entry.actual);
      if (type !== 'zset' && type !== 'list' && type !== 'set') {
        skippedRecords.push({
          kind: 'thread-messages',
          id: entry.id,
          reason: `unexpected_type:${type ?? 'missing'}`,
        });
      }
    }

    // 3) message hashes
    const messageHashKeys = messageEntries
      .filter((entry) => types.get(entry.entry.actual) === 'hash')
      .map((entry) => entry.entry.actual);
    const actualToLogical = new Map<string, string>();
    for (const entry of messageEntries) actualToLogical.set(entry.entry.actual, entry.id);
    const rawMessageHashes = await hgetallBatch(client, messageHashKeys);
    const messageHashes = new Map<string, Record<string, string>>();
    for (const [actualKey, hash] of rawMessageHashes) {
      const logicalId = actualToLogical.get(actualKey);
      if (logicalId) messageHashes.set(logicalId, hash);
    }
    for (const entry of messageEntries) {
      const type = types.get(entry.entry.actual);
      if (type !== 'hash') {
        // Wrong-type records are treated as corrupt messages when referenced.
        warnings.push(`message_unexpected_type:${entry.id}:${type ?? 'missing'}`);
      }
    }

    // 4) labels / summaries / read-states
    const parseHashFamily = async <T>(
      entries: Array<{ logical: string; entry: KeyEntry; id: string }>,
      kind: string,
      parser: (id: string, hash: Record<string, string> | undefined, actualKey: string) => T | null,
    ): Promise<T[]> => {
      const hashEntries = entries.filter((entry) => types.get(entry.entry.actual) === 'hash');
      for (const entry of entries) {
        const type = types.get(entry.entry.actual);
        if (type !== 'hash') {
          skippedRecords.push({ kind, id: entry.id, reason: `unexpected_type:${type ?? 'missing'}` });
        }
      }
      const activeClient = client;
      if (!activeClient) {
        throw new LegacyRedisShadowError('SHADOW_REDIS_UNAVAILABLE', 'shadow redis connection was closed during scan');
      }
      const hashes = await hgetallBatch(
        activeClient,
        hashEntries.map((entry) => entry.entry.actual),
      );
      const out: T[] = [];
      for (const entry of hashEntries) {
        const parsed = parser(entry.id, hashes.get(entry.entry.actual), entry.entry.actual);
        if (parsed !== null) out.push(parsed);
      }
      return out;
    };

    const labels = await parseHashFamily(labelEntries, 'label', (id, hash, key) =>
      parseLabelRecord(id, hash, context, key),
    );
    const summaries = await parseHashFamily(summaryEntries, 'summary', (id, hash, key) =>
      parseSummaryRecord(id, hash, context, key),
    );
    const readStates = await parseHashFamily(readStateEntries, 'read-state', (id, hash, key) =>
      parseReadStateRecord(id, hash, context, key),
    );

    // 5) build threads
    const threadIds = new Set<string>();
    for (const entry of threadDetailEntries) threadIds.add(entry.id);
    for (const entry of threadMessageEntries) threadIds.add(entry.id);
    // Messages whose threadId has no thread hash/index still belong to a thread.
    for (const [messageId, hash] of messageHashes) {
      void messageId;
      const threadId = nonEmpty(hash.threadId);
      if (threadId) threadIds.add(threadId);
    }

    // Group unindexed messages by hash.threadId so they can be attached.
    const indexedIds = new Set<string>();
    for (const list of messageIndexMap.values()) {
      for (const item of list) indexedIds.add(item.id);
    }
    const unindexedByThread = new Map<string, Array<{ id: string; timestamp: number; rawTimestamp?: number }>>();
    for (const [messageId, hash] of messageHashes) {
      if (indexedIds.has(messageId)) continue;
      const threadId = nonEmpty(hash.threadId);
      if (!threadId) continue;
      const ts = parsePositiveNumber(hash.timestamp) ?? 0;
      const bucket = unindexedByThread.get(threadId) ?? [];
      bucket.push({ id: messageId, timestamp: ts, rawTimestamp: ts });
      unindexedByThread.set(threadId, bucket);
    }

    const threads: LegacyThreadSummary[] = [];
    for (const threadId of [...threadIds].sort()) {
      const detailEntry = threadDetailEntries.find((entry) => entry.id === threadId);
      const detailKey = detailEntry?.entry.actual;
      const threadHash = detailKey ? threadHashes.get(detailKey) : undefined;
      if (threadHash) {
        const parsedThread = parseThreadHash(threadHash);
        if (parsedThread.deleted) {
          skippedRecords.push({ kind: 'thread', id: threadId, reason: 'thread_deleted' });
          continue;
        }
      } else {
        warnings.push(`thread_detail_missing:${threadId}`);
      }
      const parsedDetail: ParsedThreadHash = threadHash
        ? parseThreadHash(threadHash)
        : { title: '', projectPath: 'default', preferredCats: [], participants: [], deleted: false };

      const participantEntry = threadParticipantEntries.find((entry) => entry.id === threadId);
      const setParticipants = participantEntry ? (participantHashes.get(participantEntry.entry.actual) ?? []) : [];

      const index = messageIndexMap.get(threadId) ?? [];
      const seenMessageIds = new Set<string>();
      const messages: LegacyMessageImport[] = [];
      let skippedMessages = 0;
      let corruptMessages = 0;
      const agentCatIds: string[] = [];
      let earliestTs: number | undefined;
      let latestTs: number | undefined;

      const pushOutcome = (
        messageId: string,
        hash: Record<string, string> | undefined,
        fallbackTimestamp: number | undefined,
      ): void => {
        const outcome = parseLegacyMessageRecord(messageId, hash, fallbackTimestamp);
        if (outcome.deleted) {
          skippedMessages += 1;
          skippedRecords.push({
            kind: 'message',
            id: messageId,
            reason: outcome.deletedReason ?? 'message_deleted',
          });
          return;
        }
        messages.push(outcome.message);
        if (outcome.corrupt) {
          corruptMessages += 1;
          skippedMessages += 1;
          skippedRecords.push({
            kind: 'message',
            id: messageId,
            reason: outcome.corruptReason ?? 'corrupt_message',
          });
          return;
        }
        if (outcome.message.timestamp !== undefined) {
          earliestTs =
            earliestTs === undefined ? outcome.message.timestamp : Math.min(earliestTs, outcome.message.timestamp);
          latestTs = latestTs === undefined ? outcome.message.timestamp : Math.max(latestTs, outcome.message.timestamp);
        }
        if (outcome.message.from.kind === 'agent') agentCatIds.push(outcome.message.from.catId);
      };

      for (const item of index) {
        if (seenMessageIds.has(item.id)) continue;
        seenMessageIds.add(item.id);
        pushOutcome(item.id, messageHashes.get(item.id), item.score > 0 ? item.score : undefined);
      }

      // Attach unindexed messages whose hash.threadId matches this thread.
      const unindexed = unindexedByThread.get(threadId) ?? [];
      unindexed.sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));
      for (const item of unindexed) {
        if (seenMessageIds.has(item.id)) continue;
        seenMessageIds.add(item.id);
        pushOutcome(item.id, messageHashes.get(item.id), item.rawTimestamp);
      }

      const createdAt = parsedDetail.createdAt ?? earliestTs ?? latestTs ?? 0;
      const updatedAt = parsedDetail.lastActiveAt ?? latestTs ?? parsedDetail.createdAt ?? createdAt;
      const participants = Array.from(
        new Set(
          [...setParticipants, ...parsedDetail.participants, ...agentCatIds].filter(
            (value): value is string => typeof value === 'string' && value.length > 0,
          ),
        ),
      );
      threads.push({
        id: threadId,
        title: parsedDetail.title,
        createdAt,
        updatedAt,
        messageCount: messages.length,
        participants,
        messages,
        ...(skippedMessages > 0 ? { skippedMessages } : {}),
        ...(corruptMessages > 0 ? { corruptMessages } : {}),
        ...(parsedDetail.projectPath ? { projectPath: parsedDetail.projectPath } : {}),
        ...(parsedDetail.preferredCats.length > 0 ? { preferredCats: parsedDetail.preferredCats } : {}),
      });
    }
    threads.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));

    holder.result = {
      threads,
      labels,
      summaries,
      readStates,
      diagnostics: {
        sourceId,
        warnings,
        skippedRecords,
        tempDir,
        tempCleanup: 'failed',
        layout: applied.layout,
        ...(redisVersion ? { redisVersion } : {}),
      },
      excluded: [...LEGACY_EXCLUDED_LABELS],
    };
    return holder.result;
  } finally {
    await stopShadowRedis(client, proc).catch(() => {});
    let removed = false;
    for (let attempt = 0; attempt < 3 && !removed; attempt += 1) {
      try {
        rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        removed = true;
      } catch {
        await delay(150);
      }
    }
    tempCleanup = removed ? 'removed' : 'failed';
    if (holder.result) {
      holder.result.diagnostics.tempCleanup = tempCleanup;
      if (!removed) holder.result.diagnostics.warnings.push(`shadow_temp_cleanup_failed:${tempDir}`);
    } else if (!removed) {
      warnings.push(`shadow_temp_cleanup_failed:${tempDir}`);
    }
  }
}
