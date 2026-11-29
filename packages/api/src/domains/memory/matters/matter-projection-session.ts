import { resolveThreadAccess } from '../../cats/services/session/thread-access-policy.js';
import type { StoredMessage } from '../../cats/services/stores/ports/MessageStore.js';
import type { Thread } from '../../cats/services/stores/ports/ThreadStore.js';
import { type MatterActor, type MatterSourceReaders, validateLoadedMatterMessage } from './matter-source.js';

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

export interface MatterProjectionStorageReads {
  pagesProjected: number;
  entriesQueries: number;
  threadReads: number;
  threadBatches: number;
  threadListReads: number;
  messageReads: number;
  messageBatches: number;
}

export interface MatterCatalogReadStats {
  activeEntryCount: number;
  totalEntryCount: number;
  storageReads: MatterProjectionStorageReads;
}

export function emptyMatterStorageReads(): MatterProjectionStorageReads {
  return {
    pagesProjected: 0,
    entriesQueries: 0,
    threadReads: 0,
    threadBatches: 0,
    threadListReads: 0,
    messageReads: 0,
    messageBatches: 0,
  };
}

export function combineMatterStorageReads(
  first: MatterProjectionStorageReads,
  second?: MatterProjectionStorageReads,
): MatterProjectionStorageReads {
  if (!second) return { ...first };
  return {
    pagesProjected: first.pagesProjected + second.pagesProjected,
    entriesQueries: first.entriesQueries + second.entriesQueries,
    threadReads: first.threadReads + second.threadReads,
    threadBatches: first.threadBatches + second.threadBatches,
    threadListReads: first.threadListReads + second.threadListReads,
    messageReads: first.messageReads + second.messageReads,
    messageBatches: first.messageBatches + second.messageBatches,
  };
}

function uniqueMissingIds<T>(ids: readonly string[], present: ReadonlyMap<string, T>): string[] {
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!seen.has(id) && !present.has(id)) {
      seen.add(id);
      missing.push(id);
    }
  }
  return missing;
}

async function fetchMissingThreads(
  readers: MatterSourceReaders,
  actor: MatterActor,
  missing: readonly string[],
): Promise<Map<string, Outcome<Thread | null>>> {
  const rawThreads = new Map<string, Outcome<Thread | null>>();
  const opts = actor.signal ? { signal: actor.signal } : undefined;
  if (readers.threadStore.getMatterAccessThreads) {
    try {
      const fetched = await readers.threadStore.getMatterAccessThreads(missing, opts);
      if (actor.signal?.aborted) return rawThreads;
      for (const id of missing) rawThreads.set(id, { ok: true, value: fetched.get(id) ?? null });
    } catch (error) {
      if (actor.signal?.aborted) return rawThreads;
      for (const id of missing) rawThreads.set(id, { ok: false, error });
    }
    return rawThreads;
  }

  const settled = await Promise.allSettled(
    missing.map((id) => Promise.resolve().then(() => readers.threadStore.get(id, opts))),
  );
  if (actor.signal?.aborted) return rawThreads;
  for (const [index, id] of missing.entries()) {
    const res = settled[index];
    if (!res) continue;
    rawThreads.set(id, res.status === 'fulfilled' ? { ok: true, value: res.value } : { ok: false, error: res.reason });
  }
  return rawThreads;
}

interface CoalescedStore<T> {
  resolved: Map<string, Outcome<T | null>>;
  inflight: Map<string, Promise<void>>;
  queued: { ids: string[]; promise: Promise<void> } | undefined;
}

async function prefetchCoalesced<T>(
  store: CoalescedStore<T>,
  ids: readonly string[],
  signal: AbortSignal | undefined,
  flush: (batchIds: readonly string[]) => Promise<void>,
): Promise<void> {
  while (true) {
    const missing = uniqueMissingIds(ids, store.resolved);
    if (missing.length === 0) return;
    signal?.throwIfAborted();

    const waitFor = new Set<Promise<void>>();
    for (const id of missing) {
      const pending = store.inflight.get(id);
      if (pending) {
        waitFor.add(pending);
        continue;
      }
      if (!store.queued) {
        const batchIds: string[] = [];
        const promise = new Promise<void>((resolve) => {
          queueMicrotask(() => {
            store.queued = undefined;
            void flush(batchIds).finally(() => {
              for (const queuedId of batchIds) store.inflight.delete(queuedId);
              resolve();
            });
          });
        });
        store.queued = { ids: batchIds, promise };
      }
      store.queued.ids.push(id);
      store.inflight.set(id, store.queued.promise);
      waitFor.add(store.queued.promise);
    }

    await Promise.all(waitFor);
    signal?.throwIfAborted();
  }
}

/**
 * Single-pass, single-actor deduplication & batching scope for Matter source projection.
 * Each session is bound to one `actor` (single `actor.userId` via `projectRaw` or
 * `bindMatterDiscoverySource`), and is never shared across pass 1 (discovery) and
 * pass 2 (final revalidation).
 */
export class MatterProjectionSession {
  readonly stats: MatterProjectionStorageReads = emptyMatterStorageReads();
  /** Keyed by `threadId` alone because a session is scoped to a single `actor.userId`. */
  private readonly threadStoreState: CoalescedStore<Thread> = {
    resolved: new Map(),
    inflight: new Map(),
    queued: undefined,
  };
  private readonly visibleUserThreads = new Map<string, Promise<Thread[]>>();
  private readonly messageStoreState: CoalescedStore<StoredMessage> = {
    resolved: new Map(),
    inflight: new Map(),
    queued: undefined,
  };
  private readonly pageCounts = new Map<string, { active: number; total: number }>();

  private get threadAccess(): Map<string, Outcome<Thread | null>> {
    return this.threadStoreState.resolved;
  }

  private get messages(): Map<string, Outcome<StoredMessage | null>> {
    return this.messageStoreState.resolved;
  }

  recordPageEntryCounts(matterId: string, active: number, total: number): void {
    this.pageCounts.set(matterId, { active, total });
  }

  entryCountsForPages(matterIds: readonly string[]): { activeEntryCount: number; totalEntryCount: number } {
    let activeEntryCount = 0;
    let totalEntryCount = 0;
    for (const id of matterIds) {
      const counts = this.pageCounts.get(id);
      if (counts) {
        activeEntryCount += counts.active;
        totalEntryCount += counts.total;
      }
    }
    return { activeEntryCount, totalEntryCount };
  }

  private listUserThreadsOnce(readers: MatterSourceReaders, actor: MatterActor, userId: string): Promise<Thread[]> {
    let cached = this.visibleUserThreads.get(userId);
    if (!cached) {
      this.stats.threadListReads++;
      cached = Promise.resolve().then(() =>
        readers.threadStore.list(userId, actor.signal ? { signal: actor.signal } : undefined),
      );
      this.visibleUserThreads.set(userId, cached);
    }
    return cached;
  }

  private async resolveFetchedThread(
    outcome: Outcome<Thread | null>,
    actor: MatterActor,
    listOnce: (userId: string) => Promise<Thread[]>,
  ): Promise<Outcome<Thread | null> | 'aborted'> {
    if (!outcome.ok) return outcome;
    const thread = outcome.value;
    if (!thread || thread.deletedAt) return { ok: true, value: null };
    try {
      const decision = await resolveThreadAccess({
        threadStore: { list: listOnce },
        thread,
        userId: actor.userId,
        request: { resource: 'transcript', action: 'read' },
      });
      if (actor.signal?.aborted) return 'aborted';
      return { ok: true, value: decision.status === 200 ? thread : null };
    } catch (error) {
      if (actor.signal?.aborted) return 'aborted';
      return { ok: false, error };
    }
  }

  private async flushThreadBatch(
    readers: MatterSourceReaders,
    actor: MatterActor,
    missing: readonly string[],
  ): Promise<void> {
    if (missing.length === 0 || actor.signal?.aborted) return;

    this.stats.threadBatches++;
    this.stats.threadReads += missing.length;

    const rawThreads = await fetchMissingThreads(readers, actor, missing);
    if (actor.signal?.aborted) return;
    const listOnce = (userId: string) => this.listUserThreadsOnce(readers, actor, userId);

    for (const id of missing) {
      const outcome = rawThreads.get(id);
      if (!outcome) continue;
      const resolved = await this.resolveFetchedThread(outcome, actor, listOnce);
      if (resolved === 'aborted') return;
      this.threadAccess.set(id, resolved);
    }
  }

  async prefetchThreads(readers: MatterSourceReaders, actor: MatterActor, threadIds: readonly string[]): Promise<void> {
    await prefetchCoalesced(this.threadStoreState, threadIds, actor.signal, (batchIds) =>
      this.flushThreadBatch(readers, actor, batchIds),
    );
  }

  private async flushMessageBatch(
    readers: MatterSourceReaders,
    actor: MatterActor,
    missing: readonly string[],
  ): Promise<void> {
    if (missing.length === 0 || actor.signal?.aborted) return;

    this.stats.messageBatches++;
    this.stats.messageReads += missing.length;

    if (readers.messageStore.getMatterSourceMessages) {
      try {
        const fetched = await readers.messageStore.getMatterSourceMessages(missing);
        if (actor.signal?.aborted) return;
        for (const id of missing) this.messages.set(id, { ok: true, value: fetched.get(id) ?? null });
      } catch (error) {
        if (actor.signal?.aborted) return;
        for (const id of missing) this.messages.set(id, { ok: false, error });
      }
      return;
    }

    const settled = await Promise.allSettled(
      missing.map((id) => Promise.resolve().then(() => readers.messageStore.getById(id))),
    );
    if (actor.signal?.aborted) return;
    for (const [index, id] of missing.entries()) {
      const res = settled[index];
      if (!res) continue;
      this.messages.set(
        id,
        res.status === 'fulfilled' ? { ok: true, value: res.value } : { ok: false, error: res.reason },
      );
    }
  }

  async prefetchMessages(
    readers: MatterSourceReaders,
    actor: MatterActor,
    messageIds: readonly string[],
  ): Promise<void> {
    await prefetchCoalesced(this.messageStoreState, messageIds, actor.signal, (batchIds) =>
      this.flushMessageBatch(readers, actor, batchIds),
    );
  }

  peekThreadReadable(threadId: string): boolean | 'error' | 'missing' {
    const entry = this.threadAccess.get(threadId);
    if (!entry) return 'missing';
    return entry.ok ? entry.value !== null : 'error';
  }

  peekLoadedMessage(
    actor: MatterActor,
    coordinate: { threadId: string; messageId: string },
  ): StoredMessage | false | 'error' | 'missing' {
    const threadEntry = this.threadAccess.get(coordinate.threadId);
    if (!threadEntry) return 'missing';
    if (!threadEntry.ok) return 'error';
    if (!threadEntry.value) return false;
    const msg = this.messages.get(coordinate.messageId);
    if (!msg) return 'missing';
    if (!msg.ok) return 'error';
    const validated = validateLoadedMatterMessage(msg.value, actor, coordinate, threadEntry.value);
    return validated ?? false;
  }

  assertReadableThread(threadId: string): Thread | null {
    const entry = this.threadAccess.get(threadId);
    if (!entry) throw new Error(`Missing prefetched thread access for ${threadId}`);
    if (!entry.ok) throw entry.error;
    return entry.value;
  }

  assertCanReadThread(threadId: string): boolean {
    return this.assertReadableThread(threadId) !== null;
  }

  readLoadedMessage(actor: MatterActor, coordinate: { threadId: string; messageId: string }): StoredMessage | null {
    const thread = this.assertReadableThread(coordinate.threadId);
    if (!thread) return null;
    const msg = this.messages.get(coordinate.messageId);
    if (!msg) throw new Error(`Missing prefetched message ${coordinate.messageId}`);
    if (!msg.ok) throw msg.error;
    return validateLoadedMatterMessage(msg.value, actor, coordinate, thread);
  }
}

export function createMatterProjectionSession(): MatterProjectionSession {
  return new MatterProjectionSession();
}
