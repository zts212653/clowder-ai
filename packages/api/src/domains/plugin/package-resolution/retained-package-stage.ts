import { lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createModuleLogger } from '../../../infrastructure/logger.js';
import { packageDirectoryName } from '../external-runtime/filesystem-package-locator.js';
import { StaticTreeIdentity } from '../external-runtime/static-tree-identity.js';
import { ExternalPluginRuntimeError, type VerifiedPluginPackage } from '../external-runtime/types.js';

type TreeIdentity = ReadonlyMap<string, string>;

const log = createModuleLogger('plugin/retained-package-stage');
const DEFAULT_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_ENTRIES = 8;

export interface RetainedStageCacheOptions {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
}

export interface RetainablePackage extends VerifiedPluginPackage {
  readonly dependencyRoot?: string;
}

interface RetainedEntry<T extends RetainablePackage> {
  readonly key: string;
  readonly archiveIdentity: string;
  readonly original: T;
  readonly tree: TreeIdentity;
  refs: number;
  lastUsed: number;
  idleTimer?: NodeJS.Timeout;
}

function sameTree(left: TreeIdentity, right: TreeIdentity): boolean {
  return left.size === right.size && [...left].every(([path, stamp]) => right.get(path) === stamp);
}

/**
 * Stable identity of the admitted archive file. Uninstall (missing file), replacement and a
 * same-digest re-publish all change this value, so a retained stage never outlives its source.
 */
export async function packageArchiveIdentity(packagesRoot: string, packageDigest: string): Promise<string> {
  const archive = resolve(packagesRoot, packageDirectoryName(packageDigest), 'package.tgz');
  const stat = await lstat(archive, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('package archive is not a regular file');
  return [stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

/**
 * Retains a fully verified local package stage across `disable -> enable`.
 *
 * `create()` must return a tree that was fully verified at this instant. The cache then proves
 * later reuse with the same metadata identity used by the static-resource seal (device, inode,
 * mode, link count, size, mtime, ctime), so a mutated/missing tree is rejected and re-staged
 * without ever trusting a stale digest. Retained stages are released only when idle past the TTL
 * or evicted by the small LRU bound.
 */
export class RetainedPackageStageCache<T extends RetainablePackage> {
  readonly #entries = new Map<string, RetainedEntry<T>>();
  readonly #pending = new Map<string, Promise<RetainedEntry<T>>>();
  readonly #ttlMs: number;
  readonly #maxEntries: number;

  constructor(options: RetainedStageCacheOptions = {}) {
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.#maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  async acquire(key: string, archiveIdentity: string, create: () => Promise<T>): Promise<T> {
    const existing = this.#entries.get(key);
    if (existing) {
      if (existing.archiveIdentity === archiveIdentity && (await this.#stillVerified(existing))) {
        return this.#retain(existing);
      }
      if (existing.refs > 0) {
        throw new ExternalPluginRuntimeError(
          'PACKAGE_AUTHORITY_MISMATCH',
          'retained package stage changed while still in use',
        );
      }
      await this.#drop(key);
    }
    const pending = this.#pending.get(key);
    if (pending) return this.#retain(await pending);
    const creation = this.#create(key, archiveIdentity, create);
    this.#pending.set(key, creation);
    try {
      return this.#retain(await creation);
    } finally {
      if (this.#pending.get(key) === creation) this.#pending.delete(key);
    }
  }

  /** Drop one key (used by uninstall so a removed package cannot be revived from memory). */
  async invalidate(key: string): Promise<void> {
    const entry = this.#entries.get(key);
    if (!entry || entry.refs > 0) return;
    await this.#drop(key);
  }

  /** Drop every idle key with this prefix (materializer keys are JSON tuple prefixes). */
  async invalidatePrefix(prefix: string): Promise<void> {
    for (const [key, entry] of this.#entries) {
      if (key.startsWith(prefix) && entry.refs === 0) await this.#drop(key);
    }
  }

  /** Test/Host-shutdown cleanup. Active leases keep their stage; the next Host reclaims it. */
  async clear(): Promise<void> {
    for (const [key, entry] of this.#entries) {
      if (entry.refs === 0) await this.#drop(key);
    }
  }

  async #create(key: string, archiveIdentity: string, create: () => Promise<T>): Promise<RetainedEntry<T>> {
    const original = await create();
    let tree: TreeIdentity;
    try {
      // `create()` just verified the bytes. Capture the metadata generation it verified.
      tree = await new StaticTreeIdentity(() => {}).snapshot(original.rootDir);
    } catch (error) {
      await original.release().catch(() => undefined);
      throw error;
    }
    const entry: RetainedEntry<T> = {
      key,
      archiveIdentity,
      original,
      tree,
      refs: 0,
      lastUsed: Date.now(),
    };
    this.#entries.set(key, entry);
    return entry;
  }

  async #stillVerified(entry: RetainedEntry<T>): Promise<boolean> {
    try {
      return sameTree(entry.tree, await new StaticTreeIdentity(() => {}).snapshot(entry.original.rootDir));
    } catch {
      return false;
    }
  }

  #retain(entry: RetainedEntry<T>): T {
    entry.refs++;
    entry.lastUsed = Date.now();
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    this.#sweep();
    let released = false;
    return {
      ...entry.original,
      verifyIntegrity: async () => {
        if (!(await this.#stillVerified(entry))) {
          throw new ExternalPluginRuntimeError(
            'PACKAGE_AUTHORITY_MISMATCH',
            'retained package stage changed after verified staging',
          );
        }
      },
      release: async () => {
        if (released) return;
        released = true;
        entry.refs = Math.max(0, entry.refs - 1);
        if (entry.refs === 0) this.#scheduleIdle(entry);
      },
    };
  }

  #scheduleIdle(entry: RetainedEntry<T>): void {
    if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      if (entry.refs === 0) void this.#drop(entry.key);
    }, this.#ttlMs);
    entry.idleTimer.unref?.();
  }

  async #drop(key: string): Promise<void> {
    const entry = this.#entries.get(key);
    if (!entry || entry.refs > 0) return;
    this.#entries.delete(key);
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    await this.#releaseOriginal(entry);
  }

  async #releaseOriginal(entry: RetainedEntry<T>): Promise<void> {
    try {
      await entry.original.release();
    } catch (error) {
      log.warn({ code: (error as NodeJS.ErrnoException).code }, 'Retained package stage could not be released');
    }
  }

  #sweep(): void {
    if (this.#entries.size <= this.#maxEntries) return;
    const idle = [...this.#entries.values()]
      .filter((entry) => entry.refs === 0)
      .sort((left, right) => left.lastUsed - right.lastUsed);
    for (const entry of idle) {
      if (this.#entries.size <= this.#maxEntries) break;
      void this.#drop(entry.key);
    }
  }
}
