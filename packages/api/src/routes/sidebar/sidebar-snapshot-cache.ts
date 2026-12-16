import { readdir } from 'node:fs/promises';
import { hasUnmonitoredManagedJobExecutions } from '../../domains/managed-job/managed-job-ledger.js';
import { resolveCatCafeDataRoot, resolveCliProcessOwnerDirectory } from '../../utils/cli-process-ownership.js';
import type { PreparedSidebarSnapshot } from '../sidebar-snapshot-http.js';

export interface SidebarSnapshotGenerationContext {
  readonly scope: 'startup' | 'full';
  readonly details: 'deferred' | 'full';
  readonly signal?: AbortSignal;
}

/**
 * Authoritative generation validator for canonical sidebar snapshots.
 *
 * Returning `null` / `undefined` fails closed: the request bypasses cache and
 * coalescing so freshness is never compromised by unmonitored state.
 */
export interface SidebarSnapshotGenerationSource {
  readGeneration(
    userId: string,
    context: SidebarSnapshotGenerationContext,
  ): string | null | undefined | Promise<string | null | undefined>;
}

const READ_ONLY_METHOD_RE =
  /^(?:get|list|has|find|count|is|read|scan|search|query|check|settled|peek|exists)(?:$|[A-Z_])/;
const NON_MUTATOR_NAMES = new Set(['constructor', 'toString', 'valueOf', 'toJSON', 'onRecoveryWrite']);

/**
 * Wrap a store/service with a fail-closed write observer using double-bump
 * seqlock fencing: `onMutate()` fires before the call starts and again when it
 * settles, so any concurrent read overlapping the write sees a generation mismatch.
 */
export function observeStoreMutations<T extends object>(
  target: T,
  onMutate: () => void,
  options?: { extraMutators?: ReadonlySet<string> },
): T {
  const extra = options?.extraMutators;
  return new Proxy(target, {
    get(obj, prop) {
      const value = Reflect.get(obj, prop, obj);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      if (NON_MUTATOR_NAMES.has(prop)) return value.bind(obj);
      const isMutator = extra?.has(prop) || !READ_ONLY_METHOD_RE.test(prop);
      if (!isMutator) return value.bind(obj);
      return (...args: unknown[]) => {
        onMutate();
        try {
          const result = value.apply(obj, args);
          if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
            return (result as Promise<unknown>).finally(onMutate);
          }
          onMutate();
          return result;
        } catch (error) {
          onMutate();
          throw error;
        }
      };
    },
  });
}

/**
 * Check whether any out-of-process execution owner (CLI supervisor manifests or
 * external managed jobs) is active and could retire asynchronously without
 * invoking an in-process store write.
 */
export async function hasUnmonitoredSidebarExecutions(
  dataDir?: string,
  options?: { probeManagedJobLedger?: (dbPath: string) => boolean },
): Promise<boolean> {
  try {
    const entries = await readdir(resolveCliProcessOwnerDirectory(dataDir));
    if (entries.some((name) => name.endsWith('.json'))) return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return true;
  }
  try {
    return await hasUnmonitoredManagedJobExecutions(
      resolveCatCafeDataRoot(dataDir),
      options?.probeManagedJobLedger ? { probeLedger: options.probeManagedJobLedger } : undefined,
    );
  } catch {
    return true;
  }
}

export interface SidebarSnapshotGenerationTracker {
  observeThreads<T extends object>(store: T, options?: { extraMutators?: ReadonlySet<string> }): T;
  observeUnread<T extends object>(store: T, options?: { extraMutators?: ReadonlySet<string> }): T;
  observePresence<T extends object>(store: T, options?: { extraMutators?: ReadonlySet<string> }): T;
  bumpThreads(): void;
  bumpUnread(): void;
  bumpPresence(): void;
  createSource(options?: {
    archiveAvailable?: (userId: string) => boolean | Promise<boolean>;
    hasUnmonitoredActiveExecutions?: (userId: string) => boolean | Promise<boolean>;
  }): SidebarSnapshotGenerationSource;
}

interface GenerationCounters {
  threadGen: number;
  unreadGen: number;
  presenceGen: number;
}

interface GenerationSourceOptions {
  archiveAvailable?: (userId: string) => boolean | Promise<boolean>;
  hasUnmonitoredActiveExecutions?: (userId: string) => boolean | Promise<boolean>;
}

function buildGenerationSource(
  counters: GenerationCounters,
  options: GenerationSourceOptions,
): SidebarSnapshotGenerationSource {
  const resolveArchiveFlag = async (userId: string): Promise<string> =>
    options.archiveAvailable && (await options.archiveAvailable(userId)) ? '1' : '0';
  const hasUnmonitored = async (userId: string): Promise<boolean> =>
    Boolean(options.hasUnmonitoredActiveExecutions && (await options.hasUnmonitoredActiveExecutions(userId)));
  return {
    async readGeneration(userId, context) {
      const signal = context.signal;
      if (signal?.aborted) return null;
      const archiveFlag = await resolveArchiveFlag(userId);
      if (signal?.aborted) return null;
      if (context.details === 'deferred') return `d:${counters.threadGen}:${archiveFlag}`;
      if ((await hasUnmonitored(userId)) || signal?.aborted) return null;
      return `f:${counters.threadGen}:${counters.unreadGen}:${counters.presenceGen}:${archiveFlag}`;
    },
  };
}

export function createSidebarSnapshotGenerationTracker(): SidebarSnapshotGenerationTracker {
  const counters: GenerationCounters = {
    threadGen: 1,
    unreadGen: 1,
    presenceGen: 1,
  };

  const bumpThreads = () => {
    counters.threadGen += 1;
  };
  const bumpUnread = () => {
    counters.unreadGen += 1;
  };
  const bumpPresence = () => {
    counters.presenceGen += 1;
  };

  return {
    observeThreads: (store, options) => {
      if (
        'onRecoveryWrite' in store &&
        typeof (store as { onRecoveryWrite?: unknown }).onRecoveryWrite === 'function'
      ) {
        (store as { onRecoveryWrite: (listener: () => void) => unknown }).onRecoveryWrite(bumpThreads);
      }
      return observeStoreMutations(store, bumpThreads, options);
    },
    observeUnread: (store, options) => observeStoreMutations(store, bumpUnread, options),
    observePresence: (store, options) => observeStoreMutations(store, bumpPresence, options),
    bumpThreads,
    bumpUnread,
    bumpPresence,
    createSource(options = {}) {
      return buildGenerationSource(counters, options);
    },
  };
}

interface CachedEntry {
  readonly generation: string;
  readonly snapshot: PreparedSidebarSnapshot;
}

interface InFlightBuild {
  readonly controller: AbortController;
  readonly promise: Promise<PreparedSidebarSnapshot | undefined>;
  waiters: number;
}

const DEFAULT_MAX_CACHE_ENTRIES = 128;

async function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  return new Promise<T | undefined>((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      resolve(undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        if (signal.aborted) resolve(undefined);
        else reject(error);
      },
    );
  });
}

export interface SidebarSnapshotResolveResult {
  readonly snapshot: PreparedSidebarSnapshot;
  readonly reused?: 'cache' | 'coalesced';
}

export class SidebarSnapshotCoordinator {
  private readonly cache = new Map<string, CachedEntry>();
  private readonly inFlight = new Map<string, InFlightBuild>();

  constructor(private readonly maxEntries = DEFAULT_MAX_CACHE_ENTRIES) {}

  static keyOf(params: {
    userId: string;
    startup: boolean;
    detailsDeferred: boolean;
    activeThreadId?: string;
  }): string {
    return JSON.stringify([
      params.userId,
      params.startup ? 'startup' : 'full',
      params.detailsDeferred ? 'deferred' : 'full',
      params.startup ? (params.activeThreadId ?? '') : '',
    ]);
  }

  private setCached(key: string, generation: string, snapshot: PreparedSidebarSnapshot): void {
    this.cache.delete(key);
    this.cache.set(key, { generation, snapshot });
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  private startFlight(params: {
    key: string;
    generation: string;
    flightKey: string;
    readGenerationAfter: (signal: AbortSignal) => string | null | undefined | Promise<string | null | undefined>;
    build: (signal: AbortSignal) => Promise<PreparedSidebarSnapshot | undefined>;
  }): InFlightBuild {
    const { key, generation, flightKey, readGenerationAfter, build } = params;
    const controller = new AbortController();
    const created: InFlightBuild = {
      controller,
      promise: Promise.resolve(undefined),
      waiters: 1,
    };
    this.inFlight.set(flightKey, created);
    const promise = (async () => {
      try {
        const snapshot = await build(controller.signal);
        if (!snapshot || controller.signal.aborted) return undefined;
        const genAfter = await readGenerationAfter(controller.signal);
        if (!controller.signal.aborted && !snapshot.degraded && genAfter === generation) {
          this.setCached(key, generation, snapshot);
        }
        return snapshot;
      } catch (error) {
        if (controller.signal.aborted) return undefined;
        throw error;
      } finally {
        if (this.inFlight.get(flightKey) === created) {
          this.inFlight.delete(flightKey);
        }
      }
    })();
    void promise.catch(() => {});
    (created as { promise: Promise<PreparedSidebarSnapshot | undefined> }).promise = promise;
    return created;
  }

  async resolve(params: {
    key: string;
    generation: string;
    signal: AbortSignal;
    readGenerationAfter: (signal: AbortSignal) => string | null | undefined | Promise<string | null | undefined>;
    build: (signal: AbortSignal) => Promise<PreparedSidebarSnapshot | undefined>;
  }): Promise<SidebarSnapshotResolveResult | undefined> {
    const { key, generation, signal, readGenerationAfter, build } = params;
    if (signal.aborted) return undefined;

    const cached = this.cache.get(key);
    if (cached && cached.generation === generation) {
      // Refresh LRU recency.
      this.cache.delete(key);
      this.cache.set(key, cached);
      return { snapshot: cached.snapshot, reused: 'cache' };
    }

    const flightKey = `${key}\0${generation}`;
    const existing = this.inFlight.get(flightKey);
    const isFollower = existing !== undefined;
    const flight = existing ?? this.startFlight({ key, generation, flightKey, readGenerationAfter, build });
    if (existing) existing.waiters += 1;

    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      flight.waiters -= 1;
      if (flight.waiters <= 0) {
        if (this.inFlight.get(flightKey) === flight) {
          this.inFlight.delete(flightKey);
        }
        flight.controller.abort();
      }
    };
    signal.addEventListener('abort', detach, { once: true });

    try {
      const snapshot = await awaitWithSignal(flight.promise, signal);
      if (!snapshot || signal.aborted) return undefined;
      return { snapshot, ...(isFollower ? { reused: 'coalesced' as const } : {}) };
    } finally {
      signal.removeEventListener('abort', detach);
      detached = true;
    }
  }
}
