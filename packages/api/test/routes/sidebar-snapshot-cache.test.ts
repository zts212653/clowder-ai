import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { RedisClient } from '@cat-cafe/shared/utils';
import Fastify from 'fastify';
import { InvocationTracker } from '../../src/domains/cats/services/agents/invocation/InvocationTracker.js';
import { createSidebarPresenceSource } from '../../src/domains/cats/services/agents/invocation/sidebar-presence-source.js';
import { InvocationRecordStore } from '../../src/domains/cats/services/stores/ports/InvocationRecordStore.js';
import { ThreadStore } from '../../src/domains/cats/services/stores/ports/ThreadStore.js';
import { RedisThreadStore } from '../../src/domains/cats/services/stores/redis/RedisThreadStore.js';
import type { DurableManagedGateJob } from '../../src/domains/managed-job/durable-managed-gate-job.js';
import { terminalResult } from '../../src/domains/managed-job/durable-managed-gate-job-store.js';
import { CURRENT_DURABLE_GATE_SUPERVISOR_EPOCH } from '../../src/domains/managed-job/durable-managed-gate-supervisor.js';
import { ManagedJobService } from '../../src/domains/managed-job/ManagedJobService.js';
import {
  closeSupervisorStore,
  openSupervisorStore,
  transaction,
} from '../../src/domains/managed-job/managed-job-database.js';
import {
  hasNonTerminalManagedJobInLedger,
  writeManagedJobLedger,
} from '../../src/domains/managed-job/managed-job-ledger.js';
import {
  createSidebarSnapshotGenerationTracker,
  hasUnmonitoredSidebarExecutions,
  SidebarSnapshotCoordinator,
} from '../../src/routes/sidebar/sidebar-snapshot-cache.js';
import { serializeCanonicalSidebarSnapshot } from '../../src/routes/sidebar-snapshot-http.js';
import { threadsRoutes } from '../../src/routes/threads.js';

interface CounterSet {
  list: number;
  unread: number;
  presence: number;
  stringify: number;
}

function createSyntheticFixture(threadCount = 256) {
  const tracker = createSidebarSnapshotGenerationTracker();
  const rawThreadStore = new ThreadStore({ maxThreads: Math.max(512, threadCount + 16) });
  const threadStore = tracker.observeThreads(rawThreadStore);
  const invocationTracker = tracker.observePresence(new InvocationTracker());
  const invocationRecordStore = tracker.observePresence(new InvocationRecordStore());

  const now = Date.now();
  const aliceThreads = Array.from({ length: threadCount }, (_, index) => {
    const thread = rawThreadStore.create('alice', `Conversation ${index}`, `/projects/app-${index % 4}`);
    thread.lastActiveAt = now - index * 1_000;
    return thread;
  });
  const bobThread = rawThreadStore.create('bob', 'Bob private thread', '/projects/bob');
  bobThread.lastActiveAt = now;

  let unreadCount = 2;
  let hasUserMention = false;
  let presenceStatus: 'idle' | 'working' | 'done' | 'error' = 'idle';
  let archiveAvailable = true;
  let unmonitoredActive = false;

  const counters: CounterSet = { list: 0, unread: 0, presence: 0, stringify: 0 };

  let listGate: PromiseWithResolvers<void> | null = null;
  let listEntered: PromiseWithResolvers<AbortSignal | undefined> | null = null;

  const baseList = threadStore.list.bind(threadStore);
  const instrumentedThreadStore = new Proxy(threadStore, {
    get(target, prop) {
      if (prop === 'list') {
        return async (userId: string, options?: { signal?: AbortSignal }) => {
          counters.list += 1;
          if (listEntered) {
            const entered = listEntered;
            listEntered = null;
            entered.resolve(options?.signal);
          }
          if (listGate) {
            await listGate.promise;
            options?.signal?.throwIfAborted();
          }
          return baseList(userId, options);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const readStateStore = tracker.observeUnread({
    get: () => null,
    ack: (_userId: string, _threadId: string, _messageId: string) => {
      unreadCount = 0;
      hasUserMention = false;
      return true;
    },
    deleteByThread: () => {},
    async getUnreadSummaries(_userId: string, threadIds: string[]) {
      counters.unread += 1;
      return threadIds.map((threadId, idx) => ({
        threadId,
        unreadCount: idx === 0 ? unreadCount : 0,
        hasUserMention: idx === 0 ? hasUserMention : false,
      }));
    },
  });

  const presenceSource = {
    async getPresence(threadIds: readonly string[]) {
      counters.presence += 1;
      const map = new Map<string, { status: 'idle' | 'working' | 'done' | 'error'; cats?: string[] }>();
      if (threadIds.includes(aliceThreads[0].id) && presenceStatus !== 'idle') {
        map.set(aliceThreads[0].id, { status: presenceStatus, cats: ['codex-sol'] });
      }
      return map;
    },
  };

  const sidebarSnapshotGeneration = tracker.createSource({
    archiveAvailable: async () => archiveAvailable,
    hasUnmonitoredActiveExecutions: async () => unmonitoredActive,
  });

  return {
    tracker,
    rawThreadStore,
    threadStore,
    instrumentedThreadStore,
    readStateStore,
    presenceSource,
    invocationTracker,
    invocationRecordStore,
    sidebarSnapshotGeneration,
    aliceThreads,
    bobThread,
    counters,
    resetCounters: () => {
      counters.list = 0;
      counters.unread = 0;
      counters.presence = 0;
      counters.stringify = 0;
    },
    setUnread: (count: number, mention: boolean) => {
      unreadCount = count;
      hasUserMention = mention;
      tracker.bumpUnread();
    },
    setPresence: (status: 'idle' | 'working' | 'done' | 'error') => {
      presenceStatus = status;
      if (status === 'working') {
        invocationTracker.start(aliceThreads[0].id, 'codex-sol', 'alice');
      } else {
        invocationRecordStore.create({
          threadId: aliceThreads[0].id,
          userId: 'alice',
          targetCats: ['codex-sol'],
          intent: 'execute',
          actionLeaseCarrier: { kind: 'none' },
          idempotencyKey: `idem-${status}-${Date.now()}`,
        });
      }
    },
    setArchiveAvailable: (next: boolean) => {
      archiveAvailable = next;
    },
    setUnmonitoredActive: (next: boolean) => {
      unmonitoredActive = next;
    },
    holdNextList: () => {
      listGate = Promise.withResolvers<void>();
      listEntered = Promise.withResolvers<AbortSignal | undefined>();
      return {
        entered: listEntered.promise,
        release: () => {
          const gate = listGate;
          listGate = null;
          gate?.resolve();
        },
      };
    },
  };
}

describe('canonical sidebar snapshot cache and coalescing (#2317)', () => {
  it('avoids rebuilding and re-serializing on unchanged 304 and warm 200 reads for a 256-thread directory', async (t) => {
    const fixture = createSyntheticFixture(256);
    const app = Fastify();
    t.after(() => app.close());
    await app.register(threadsRoutes, {
      threadStore: fixture.instrumentedThreadStore,
      messageStore: {} as never,
      readStateStore: fixture.readStateStore,
      presenceSource: fixture.presenceSource,
      archiveAvailable: async () => true,
      sidebarSnapshotGeneration: fixture.sidebarSnapshotGeneration,
    });

    const originalStringify = JSON.stringify;
    t.mock.method(JSON, 'stringify', ((value: unknown, ...rest: unknown[]) => {
      if (value && typeof value === 'object' && 'threads' in value) {
        fixture.counters.stringify += 1;
      }
      return (originalStringify as (...args: unknown[]) => string)(value, ...rest);
    }) as typeof JSON.stringify);

    // 1. Cold full-scope read: builds and serializes once.
    const first = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(first.statusCode, 200);
    const firstBytes = Buffer.byteLength(first.body);
    assert.ok(firstBytes > 15_000, `expected large synthetic payload, got ${firstBytes} bytes`);
    assert.equal(JSON.parse(first.body).threads.length, 256);
    assert.deepEqual(fixture.counters, { list: 1, unread: 1, presence: 1, stringify: 1 });

    // 2. Unchanged conditional read: returns 304 with 0 response bytes, 0 rebuilds, 0 serialization.
    fixture.resetCounters();
    const unchanged = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice', 'if-none-match': first.headers.etag as string },
    });
    assert.equal(unchanged.statusCode, 304);
    assert.equal(Buffer.byteLength(unchanged.body), 0);
    assert.equal(unchanged.headers.etag, first.headers.etag);
    assert.equal(unchanged.headers['cache-control'], 'private, no-cache');
    assert.deepEqual(fixture.counters, { list: 0, unread: 0, presence: 0, stringify: 0 });

    // 3. Unchanged non-conditional read (e.g., second tab): reuses pre-serialized bytes with 0 rebuilds/stringify.
    fixture.resetCounters();
    const warm200 = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(warm200.statusCode, 200);
    assert.equal(Buffer.byteLength(warm200.body), firstBytes);
    assert.equal(warm200.headers.etag, first.headers.etag);
    assert.deepEqual(fixture.counters, { list: 0, unread: 0, presence: 0, stringify: 0 });
  });

  it('coalesces concurrent reads at the same generation into a single build and serialization', async (t) => {
    const fixture = createSyntheticFixture(128);
    const app = Fastify();
    t.after(() => app.close());
    await app.register(threadsRoutes, {
      threadStore: fixture.instrumentedThreadStore,
      messageStore: {} as never,
      readStateStore: fixture.readStateStore,
      presenceSource: fixture.presenceSource,
      sidebarSnapshotGeneration: fixture.sidebarSnapshotGeneration,
    });

    const originalStringify = JSON.stringify;
    t.mock.method(JSON, 'stringify', ((value: unknown, ...rest: unknown[]) => {
      if (value && typeof value === 'object' && 'threads' in value) {
        fixture.counters.stringify += 1;
      }
      return (originalStringify as (...args: unknown[]) => string)(value, ...rest);
    }) as typeof JSON.stringify);

    const hold = fixture.holdNextList();
    const req1 = app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    await hold.entered;
    const req2 = app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    const req3 = app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    // Let followers attach to the in-flight build before releasing.
    await new Promise((resolve) => setTimeout(resolve, 10));
    hold.release();

    const [r1, r2, r3] = await Promise.all([req1, req2, req3]);
    assert.equal(r1.statusCode, 200);
    assert.equal(r2.statusCode, 200);
    assert.equal(r3.statusCode, 200);
    assert.equal(r1.headers.etag, r2.headers.etag);
    assert.equal(r2.headers.etag, r3.headers.etag);
    assert.deepEqual(fixture.counters, { list: 1, unread: 1, presence: 1, stringify: 1 });
  });

  it('invalidates immediately on title, read-status, lifecycle/presence, and archive-availability updates', async (t) => {
    const fixture = createSyntheticFixture(64);
    const archived = fixture.threadStore.create('alice', 'Archived thread');
    await fixture.threadStore.atomicMergeThreadMetadata(archived.id, {
      storageArchive: { at: Date.now(), operationId: 'archive-test' },
    });

    let archiveFlag = true;
    const app = Fastify();
    t.after(() => app.close());
    await app.register(threadsRoutes, {
      threadStore: fixture.instrumentedThreadStore,
      messageStore: {} as never,
      readStateStore: fixture.readStateStore,
      presenceSource: fixture.presenceSource,
      archiveAvailable: async () => archiveFlag,
      sidebarSnapshotGeneration: fixture.tracker.createSource({
        archiveAvailable: async () => archiveFlag,
      }),
    });

    const getSidebar = (etag?: string) =>
      app.inject({
        method: 'GET',
        url: '/api/threads?view=sidebar',
        headers: {
          'x-cat-cafe-user': 'alice',
          ...(etag ? { 'if-none-match': etag } : {}),
        },
      });

    let res = await getSidebar();
    assert.equal(res.statusCode, 200);
    let etag = res.headers.etag as string;
    assert.equal(
      JSON.parse(res.body).threads.some((row: { id: string }) => row.id === archived.id),
      false,
    );

    // 1. Title update invalidates immediately.
    await fixture.threadStore.updateTitle(fixture.aliceThreads[0].id, 'Renamed headline');
    res = await getSidebar(etag);
    assert.equal(res.statusCode, 200);
    assert.notEqual(res.headers.etag, etag);
    assert.equal(JSON.parse(res.body).threads[0].title, 'Renamed headline');
    etag = res.headers.etag as string;

    // 2. Read-status ack invalidates unread count immediately.
    await fixture.readStateStore.ack('alice', fixture.aliceThreads[0].id, 'msg-1');
    res = await getSidebar(etag);
    assert.equal(res.statusCode, 200);
    assert.notEqual(res.headers.etag, etag);
    assert.equal(JSON.parse(res.body).threads[0].unreadCount, 0);
    etag = res.headers.etag as string;

    // 3. Lifecycle/presence transitions invalidate immediately.
    fixture.setPresence('working');
    res = await getSidebar(etag);
    assert.equal(res.statusCode, 200);
    assert.notEqual(res.headers.etag, etag);
    assert.equal(JSON.parse(res.body).threads[0].presence.status, 'working');
    etag = res.headers.etag as string;

    fixture.setUnread(1, false);
    fixture.setPresence('done');
    res = await getSidebar(etag);
    assert.equal(res.statusCode, 200);
    assert.notEqual(res.headers.etag, etag);
    assert.equal(JSON.parse(res.body).threads[0].presence.status, 'done');
    etag = res.headers.etag as string;

    // 4. Archive availability change invalidates immediately.
    archiveFlag = false;
    res = await getSidebar(etag);
    assert.equal(res.statusCode, 200);
    assert.notEqual(res.headers.etag, etag);
    assert.equal(
      JSON.parse(res.body).threads.some((row: { id: string }) => row.id === archived.id),
      true,
    );
  });

  it('fences post-receipt reads from stale in-flight builds and never caches overwritten generations', async (t) => {
    const fixture = createSyntheticFixture(40);
    const app = Fastify();
    t.after(() => app.close());
    await app.register(threadsRoutes, {
      threadStore: fixture.instrumentedThreadStore,
      messageStore: {} as never,
      readStateStore: fixture.readStateStore,
      presenceSource: fixture.presenceSource,
      sidebarSnapshotGeneration: fixture.sidebarSnapshotGeneration,
    });

    // Start Request 1 and pause it mid-list at generation G1.
    const hold = fixture.holdNextList();
    const staleReq = app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    await hold.entered;

    // Mutate title while Request 1 is still in-flight (command receipt completed).
    await fixture.threadStore.updateTitle(fixture.aliceThreads[0].id, 'Post-receipt title');

    // Request 2 arrives after the mutation; it must NOT join Request 1's stale flight.
    // Release gate only after checking Request 2 completes independently once list is not held.
    // Wait: our single listGate gates all list calls while held — release it after verifying Request 2
    // starts its own list call (list count reaches 2).
    const postReceiptReq = app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(fixture.counters.list, 2, 'post-receipt read must start a fresh build for the new generation');
    hold.release();

    const [staleRes, freshRes] = await Promise.all([staleReq, postReceiptReq]);
    assert.equal(staleRes.statusCode, 200);
    assert.equal(freshRes.statusCode, 200);
    assert.equal(JSON.parse(freshRes.body).threads[0].title, 'Post-receipt title');

    // A subsequent read with freshRes's ETag must hit the fresh cache (not overwritten by staleRes).
    fixture.resetCounters();
    const verified = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice', 'if-none-match': freshRes.headers.etag as string },
    });
    assert.equal(verified.statusCode, 304);
    assert.deepEqual(fixture.counters, { list: 0, unread: 0, presence: 0, stringify: 0 });
  });

  it('keeps startup/full scope, details=deferred, activeThreadId, owner identity, and fail-closed reads distinct', async (t) => {
    const fixture = createSyntheticFixture(80);
    const app = Fastify();
    t.after(() => app.close());
    await app.register(threadsRoutes, {
      threadStore: fixture.instrumentedThreadStore,
      messageStore: {} as never,
      readStateStore: fixture.readStateStore,
      presenceSource: fixture.presenceSource,
      sidebarSnapshotGeneration: fixture.sidebarSnapshotGeneration,
    });

    const deepA = fixture.aliceThreads[70].id;
    const deepB = fixture.aliceThreads[75].id;

    // Startup scope with activeThreadId=deepA vs deepB
    const startupA = await app.inject({
      method: 'GET',
      url: `/api/threads?view=sidebar&scope=startup&activeThreadId=${deepA}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    const startupB = await app.inject({
      method: 'GET',
      url: `/api/threads?view=sidebar&scope=startup&activeThreadId=${deepB}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    const bodyA = JSON.parse(startupA.body);
    const bodyB = JSON.parse(startupB.body);
    assert.equal(bodyA.hasOlderThreads, true);
    assert.equal(bodyA.totalThreadCount, 80);
    assert.equal(bodyA.olderThreadCount, 80 - bodyA.threads.length);
    assert.equal(
      bodyA.threads.some((row: { id: string }) => row.id === deepA),
      true,
    );
    assert.equal(
      bodyA.threads.some((row: { id: string }) => row.id === deepB),
      false,
    );
    assert.equal(
      bodyB.threads.some((row: { id: string }) => row.id === deepB),
      true,
    );
    assert.equal(
      bodyB.threads.some((row: { id: string }) => row.id === deepA),
      false,
    );

    // Startup deferred directory skips unread/presence and stays cached across unread/presence-only writes
    fixture.resetCounters();
    const deferred1 = await app.inject({
      method: 'GET',
      url: `/api/threads?view=sidebar&scope=startup&details=deferred&activeThreadId=${deepA}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(deferred1.statusCode, 200);
    assert.equal(JSON.parse(deferred1.body).detailsDeferred, true);
    assert.deepEqual(
      { list: fixture.counters.list, unread: fixture.counters.unread, presence: fixture.counters.presence },
      {
        list: 1,
        unread: 0,
        presence: 0,
      },
    );

    fixture.setUnread(5, true);
    fixture.resetCounters();
    const deferred2 = await app.inject({
      method: 'GET',
      url: `/api/threads?view=sidebar&scope=startup&details=deferred&activeThreadId=${deepA}`,
      headers: { 'x-cat-cafe-user': 'alice', 'if-none-match': deferred1.headers.etag as string },
    });
    assert.equal(deferred2.statusCode, 304);
    assert.equal(fixture.counters.list, 0);

    // Owner identity isolation: bob never receives alice's cached snapshot or ETag
    const aliceFull = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    const bobFull = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'bob', 'if-none-match': aliceFull.headers.etag as string },
    });
    assert.equal(bobFull.statusCode, 200);
    assert.deepEqual(
      JSON.parse(bobFull.body).threads.map((row: { id: string }) => row.id),
      [fixture.bobThread.id],
    );

    // Fail-closed when unmonitored active executions exist (readGeneration returns null): ETag alone never skips validation
    fixture.setUnmonitoredActive(true);
    fixture.resetCounters();
    const failClosed = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice', 'if-none-match': aliceFull.headers.etag as string },
    });
    assert.equal(failClosed.statusCode, 304);
    assert.equal(fixture.counters.list, 1, 'must validate source truth when generation is unavailable');
    assert.equal(fixture.counters.unread, 1);
    assert.equal(fixture.counters.presence, 1);
  });

  it('handles disconnect cancellation cleanly for single and coalesced waiters and preserves store instanceof', async () => {
    const tracker = createSidebarSnapshotGenerationTracker();
    const observedStore = tracker.observeThreads(new ThreadStore());
    assert.equal(observedStore instanceof ThreadStore, true);

    const coordinator = new SidebarSnapshotCoordinator();
    const key = SidebarSnapshotCoordinator.keyOf({ userId: 'alice', startup: false, detailsDeferred: false });

    // 1. Single waiter cancels -> underlying build AbortSignal aborts immediately.
    let singleBuildSignal: AbortSignal | undefined;
    const singleGate = Promise.withResolvers<void>();
    const singleWaiter = new AbortController();
    const singlePromise = coordinator.resolve({
      key,
      generation: 'g1',
      signal: singleWaiter.signal,
      readGenerationAfter: () => 'g1',
      build: async (signal) => {
        singleBuildSignal = signal;
        await singleGate.promise;
        return serializeCanonicalSidebarSnapshot({ threads: [] }, performance.now());
      },
    });
    singleWaiter.abort();
    assert.equal(await singlePromise, undefined);
    assert.equal(singleBuildSignal?.aborted, true);
    singleGate.resolve();

    // 2. Two coalesced waiters: aborting waiter 1 does NOT abort build; waiter 2 still succeeds with 1 build.
    let buildCount = 0;
    let sharedSignal: AbortSignal | undefined;
    const sharedGate = Promise.withResolvers<void>();
    const waiter1 = new AbortController();
    const waiter2 = new AbortController();
    const p1 = coordinator.resolve({
      key,
      generation: 'g2',
      signal: waiter1.signal,
      readGenerationAfter: () => 'g2',
      build: async (signal) => {
        buildCount += 1;
        sharedSignal = signal;
        await sharedGate.promise;
        return serializeCanonicalSidebarSnapshot({ threads: [{ id: 't1' }] }, performance.now());
      },
    });
    const p2 = coordinator.resolve({
      key,
      generation: 'g2',
      signal: waiter2.signal,
      readGenerationAfter: () => 'g2',
      build: async () => {
        buildCount += 1;
        throw new Error('follower must coalesce instead of starting a second build');
      },
    });
    waiter1.abort();
    assert.equal(await p1, undefined);
    assert.equal(sharedSignal?.aborted, false, 'shared build must continue while another waiter is active');
    sharedGate.resolve();
    const r2 = await p2;
    assert.ok(r2);
    assert.equal(r2.reused, 'coalesced');
    assert.equal(buildCount, 1);

    // 3. Both coalesced waiters abort -> underlying build AbortSignal aborts immediately.
    let bothSignal: AbortSignal | undefined;
    const bothGate = Promise.withResolvers<void>();
    const wA = new AbortController();
    const wB = new AbortController();
    const pA = coordinator.resolve({
      key,
      generation: 'g3',
      signal: wA.signal,
      readGenerationAfter: () => 'g3',
      build: async (signal) => {
        bothSignal = signal;
        await bothGate.promise;
        return serializeCanonicalSidebarSnapshot({ threads: [] }, performance.now());
      },
    });
    const pB = coordinator.resolve({
      key,
      generation: 'g3',
      signal: wB.signal,
      readGenerationAfter: () => 'g3',
      build: async () => {
        throw new Error('should coalesce');
      },
    });
    wA.abort();
    assert.equal(bothSignal?.aborted, false);
    wB.abort();
    assert.equal(bothSignal?.aborted, true, 'shared build must abort once the last waiter disconnects');
    assert.equal(await pA, undefined);
    assert.equal(await pB, undefined);
    bothGate.resolve();
  });

  it('invalidates sidebar cache when RedisThreadStore.get recovers a legacy thread from messages without bumping on normal reads', async (t) => {
    const now = Date.now();
    const hashes = new Map<string, Record<string, string>>([
      [
        'thread:default',
        {
          id: 'default',
          projectPath: 'default',
          title: '',
          createdBy: 'system',
          lastActiveAt: String(now - 5_000),
          createdAt: String(now - 10_000),
        },
      ],
      [
        'thread:thread_existing',
        {
          id: 'thread_existing',
          projectPath: '/projects/app',
          title: 'Existing thread',
          createdBy: 'alice',
          lastActiveAt: String(now - 2_000),
          createdAt: String(now - 8_000),
        },
      ],
      [
        'msg:msg_legacy_1',
        {
          id: 'msg_legacy_1',
          userId: 'alice',
          catId: 'codex-sol',
          content: 'Recovered legacy thread hello',
          timestamp: String(now - 1_000),
        },
      ],
    ]);
    const sets = new Map<string, Set<string>>();
    const zsets = new Map<string, Map<string, number>>([
      ['threads:user:alice', new Map([['thread_existing', now - 2_000]])],
      ['msg:thread:thread_legacy_msgs', new Map([['msg_legacy_1', now - 1_000]])],
    ]);
    const strings = new Map<string, string>();

    const zsorted = (key: string, rev: boolean, start: number, stop: number): string[] => {
      const entries = [...(zsets.get(key)?.entries() ?? [])].sort((a, b) => (rev ? b[1] - a[1] : a[1] - b[1]));
      const end = stop < 0 ? entries.length + stop + 1 : stop + 1;
      return entries.slice(start, end).map(([member]) => member);
    };

    let listZrevrangeCalls = 0;
    const fakeRedis = {
      options: { keyPrefix: '' },
      async get(key: string) {
        return strings.get(key) ?? null;
      },
      async hgetall(key: string) {
        return { ...(hashes.get(key) ?? {}) };
      },
      async smembers(key: string) {
        return [...(sets.get(key) ?? [])];
      },
      async zrange(key: string, start: number, stop: number) {
        return zsorted(key, false, start, stop);
      },
      async zrevrange(key: string, start: number, stop: number) {
        if (key === 'threads:user:alice') listZrevrangeCalls += 1;
        return zsorted(key, true, start, stop);
      },
      async scan() {
        return ['0', []];
      },
      multi() {
        const ops: Array<() => unknown> = [];
        const batch = {
          hgetall(key: string) {
            ops.push(() => ({ ...(hashes.get(key) ?? {}) }));
            return batch;
          },
          smembers(key: string) {
            ops.push(() => [...(sets.get(key) ?? [])]);
            return batch;
          },
          hset(key: string, fields: Record<string, string>) {
            ops.push(() => {
              hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
              return Object.keys(fields).length;
            });
            return batch;
          },
          zadd(key: string, ...args: string[]) {
            ops.push(() => {
              const zset = zsets.get(key) ?? new Map<string, number>();
              for (let i = 0; i < args.length; i += 2) {
                zset.set(args[i + 1], Number(args[i]));
              }
              zsets.set(key, zset);
              return args.length / 2;
            });
            return batch;
          },
          sadd(key: string, ...members: string[]) {
            ops.push(() => {
              const set = sets.get(key) ?? new Set<string>();
              for (const member of members) set.add(member);
              sets.set(key, set);
              return members.length;
            });
            return batch;
          },
          persist() {
            ops.push(() => 1);
            return batch;
          },
          expire() {
            ops.push(() => 1);
            return batch;
          },
          async exec() {
            return ops.map((op) => [null, op()] as [null, unknown]);
          },
        };
        return batch;
      },
    };

    const tracker = createSidebarSnapshotGenerationTracker();
    const rawRedisStore = new RedisThreadStore(fakeRedis as unknown as RedisClient, { ttlSeconds: 0 });
    const threadStore = tracker.observeThreads(rawRedisStore);
    const app = Fastify();
    t.after(() => app.close());
    await app.register(threadsRoutes, {
      threadStore,
      messageStore: {} as never,
      presenceSource: {
        async getPresence() {
          return new Map();
        },
      },
      sidebarSnapshotGeneration: tracker.createSource(),
    });

    // 1. Prime sidebar cache before legacy thread is recovered.
    const initial = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(initial.statusCode, 200);
    const initialEtag = initial.headers.etag as string;
    assert.equal(
      JSON.parse(initial.body).threads.some((row: { id: string }) => row.id === 'thread_legacy_msgs'),
      false,
    );

    // 2. Normal read-only get() calls (existing thread + truly absent thread) must NOT invalidate cache.
    listZrevrangeCalls = 0;
    const existingRead = await app.inject({
      method: 'GET',
      url: '/api/threads/thread_existing',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(existingRead.statusCode, 200);
    const missingRead = await app.inject({
      method: 'GET',
      url: '/api/threads/thread_truly_missing',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(missingRead.statusCode, 404);
    const stillCached = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice', 'if-none-match': initialEtag },
    });
    assert.equal(stillCached.statusCode, 304);
    assert.equal(listZrevrangeCalls, 0, 'normal get() reads must not bump sidebar generation');

    // 3. Opening the legacy thread triggers RedisThreadStore.recoverThreadFromMessages() write.
    const recoveredDetail = await app.inject({
      method: 'GET',
      url: '/api/threads/thread_legacy_msgs',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(recoveredDetail.statusCode, 200);

    // 4. Re-reading sidebar with the pre-recovery ETag must return 200 (not 304) with the recovered thread.
    const afterRecovery = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice', 'if-none-match': initialEtag },
    });
    assert.equal(afterRecovery.statusCode, 200, 'legacy thread recovery write must invalidate cached sidebar snapshot');
    assert.notEqual(afterRecovery.headers.etag, initialEtag);
    assert.equal(
      JSON.parse(afterRecovery.body).threads.some((row: { id: string }) => row.id === 'thread_legacy_msgs'),
      true,
      'recovered legacy thread must appear in sidebar snapshot',
    );

    // 5. Tombstoned legacy thread get() returns null without writing and must NOT invalidate cache.
    const postRecoveryEtag = afterRecovery.headers.etag as string;
    strings.set('thread:thread_tombstoned:tombstone', '1');
    zsets.set('msg:thread:thread_tombstoned', new Map([['msg_legacy_1', now - 500]]));
    listZrevrangeCalls = 0;
    assert.equal(await threadStore.get('thread_tombstoned'), null);
    const afterTombstone = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice', 'if-none-match': postRecoveryEtag },
    });
    assert.equal(afterTombstone.statusCode, 304);
    assert.equal(listZrevrangeCalls, 0, 'tombstoned get() with no write must not invalidate cache');

    // 6. getMany() internally calling this.get() to recover a second legacy thread MUST invalidate cache.
    hashes.set('msg:msg_legacy_2', {
      id: 'msg_legacy_2',
      userId: 'alice',
      catId: 'opus5',
      content: 'Second recovered legacy thread',
      timestamp: String(now),
    });
    zsets.set('msg:thread:thread_legacy_many', new Map([['msg_legacy_2', now]]));
    const batchResult = await threadStore.getMany?.(['thread_legacy_many']);
    assert.equal(batchResult?.get('thread_legacy_many')?.id, 'thread_legacy_many');
    const afterBatchRecovery = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice', 'if-none-match': postRecoveryEtag },
    });
    assert.equal(afterBatchRecovery.statusCode, 200);
    assert.equal(
      JSON.parse(afterBatchRecovery.body).threads.some((row: { id: string }) => row.id === 'thread_legacy_many'),
      true,
    );
  });

  it('does not cache degraded presence fallback snapshots and recovers at the same generation', async (t) => {
    const fixture = createSyntheticFixture(8);
    let throwOnPresence = true;
    let presenceCalls = 0;
    const app = Fastify();
    t.after(() => app.close());
    await app.register(threadsRoutes, {
      threadStore: fixture.instrumentedThreadStore,
      messageStore: {} as never,
      readStateStore: fixture.readStateStore,
      presenceSource: {
        async getPresence(threadIds) {
          presenceCalls += 1;
          if (throwOnPresence) throw new Error('transient redis presence timeout');
          return new Map(
            threadIds.includes(fixture.aliceThreads[0].id)
              ? [[fixture.aliceThreads[0].id, { status: 'working' as const, cats: ['codex-sol'] }]]
              : [],
          );
        },
      },
      sidebarSnapshotGeneration: fixture.sidebarSnapshotGeneration,
    });

    // 1. Transient error during first read returns degraded idle fallback (200) and must not be cached.
    const degraded = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(degraded.statusCode, 200);
    assert.equal(JSON.parse(degraded.body).threads[0].presence.status, 'idle');

    // 1b. Repeated read while STILL degraded with If-None-Match must NOT answer 304 against degraded snapshot.
    const stillDegraded = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: {
        'x-cat-cafe-user': 'alice',
        ...(degraded.headers.etag ? { 'if-none-match': degraded.headers.etag as string } : {}),
      },
    });
    assert.equal(stillDegraded.statusCode, 200, 'degraded snapshot must never return 304');
    assert.equal(stillDegraded.headers['cache-control'], 'private, no-store');

    // 2. Presence source recovers with NO write (same generation). Next read must return 200 working.
    throwOnPresence = false;
    const recovered = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: {
        'x-cat-cafe-user': 'alice',
        ...(degraded.headers.etag ? { 'if-none-match': degraded.headers.etag as string } : {}),
      },
    });
    assert.equal(recovered.statusCode, 200, 'recovered presence at same generation must not hit stale degraded cache');
    assert.equal(JSON.parse(recovered.body).threads[0].presence.status, 'working');
    assert.equal(degraded.headers['cache-control'], 'private, no-store');
    assert.equal(recovered.headers['cache-control'], 'private, no-cache');
    assert.equal(presenceCalls, 3);

    // 3. Subsequent read with the healthy ETag hits cache and returns 304 without rebuilding.
    const cached = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice', 'if-none-match': recovered.headers.etag as string },
    });
    assert.equal(cached.statusCode, 304);
    assert.equal(presenceCalls, 3);

    // 3b. Concurrent coalesced requests during degradation must not poison cache.
    const fixtureCoalesce = createSyntheticFixture(8);
    let coalesceThrow = true;
    const appCoalesce = Fastify();
    t.after(() => appCoalesce.close());
    await appCoalesce.register(threadsRoutes, {
      threadStore: fixtureCoalesce.instrumentedThreadStore,
      messageStore: {} as never,
      readStateStore: fixtureCoalesce.readStateStore,
      presenceSource: {
        async getPresence(threadIds) {
          if (coalesceThrow) throw new Error('transient concurrent failure');
          return new Map(
            threadIds.includes(fixtureCoalesce.aliceThreads[0].id)
              ? [[fixtureCoalesce.aliceThreads[0].id, { status: 'working' as const, cats: ['codex-sol'] }]]
              : [],
          );
        },
      },
      sidebarSnapshotGeneration: fixtureCoalesce.sidebarSnapshotGeneration,
    });
    const hold = fixtureCoalesce.holdNextList();
    const c1 = appCoalesce.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    await hold.entered;
    const c2 = appCoalesce.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    hold.release();
    const [cr1, cr2] = await Promise.all([c1, c2]);
    assert.equal(cr1.statusCode, 200);
    assert.equal(cr2.statusCode, 200);
    assert.equal(cr1.headers['cache-control'], 'private, no-store');
    assert.equal(cr2.headers['cache-control'], 'private, no-store');
    coalesceThrow = false;
    const afterCoalesce = await appCoalesce.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: {
        'x-cat-cafe-user': 'alice',
        ...(cr1.headers.etag ? { 'if-none-match': cr1.headers.etag as string } : {}),
      },
    });
    assert.equal(afterCoalesce.statusCode, 200);
    assert.equal(JSON.parse(afterCoalesce.body).threads[0].presence.status, 'working');

    // 4. Also verify real createSidebarPresenceSource internal degradation (buildSnapshot failure & terminal failure).
    const fixture2 = createSyntheticFixture(4);
    let snapshotMode: 'throw' | 'incomplete' | 'terminal-throw' | 'healthy' = 'throw';
    const realPresenceSource = createSidebarPresenceSource({
      async buildSnapshot() {
        if (snapshotMode === 'throw') throw new Error('redis discovery failure');
        if (snapshotMode === 'incomplete') return { threadIds: [], complete: false };
        return { threadIds: [fixture2.aliceThreads[0].id], complete: true };
      },
      async resolveWorkingPresence(threadId) {
        if (snapshotMode === 'terminal-throw') return { catIds: [], complete: true };
        return {
          catIds: threadId === fixture2.aliceThreads[0].id ? ['opus5'] : [],
          complete: true,
        };
      },
      listLatestTerminalExecutions() {
        if (snapshotMode === 'terminal-throw') throw new Error('terminal index unavailable');
        return new Map();
      },
    });
    const app2 = Fastify();
    t.after(() => app2.close());
    await app2.register(threadsRoutes, {
      threadStore: fixture2.instrumentedThreadStore,
      messageStore: {} as never,
      readStateStore: fixture2.readStateStore,
      presenceSource: realPresenceSource,
      sidebarSnapshotGeneration: fixture2.sidebarSnapshotGeneration,
    });

    for (const mode of ['throw', 'incomplete', 'terminal-throw'] as const) {
      snapshotMode = mode;
      const deg = await app2.inject({
        method: 'GET',
        url: '/api/threads?view=sidebar',
        headers: { 'x-cat-cafe-user': 'alice' },
      });
      assert.equal(deg.statusCode, 200);
      assert.equal(JSON.parse(deg.body).threads[0].presence.status, 'idle');
      assert.equal(deg.headers['cache-control'], 'private, no-store', `mode=${mode} must be marked uncacheable`);
    }

    snapshotMode = 'healthy';
    const recovered2 = await app2.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(recovered2.statusCode, 200);
    assert.equal(JSON.parse(recovered2.body).threads[0].presence.status, 'working');
    assert.equal(recovered2.headers['cache-control'], 'private, no-cache');
  });

  it('avoids synchronous ManagedJobService.activeExecutions ledger scans on warm full-sidebar cache hits while still detecting active managed jobs', async (t) => {
    const tempDataDir = mkdtempSync(join(tmpdir(), 'sidebar-managed-job-cache-'));
    t.after(() => rmSync(tempDataDir, { recursive: true, force: true }));

    const makeJob = (suffix: string): DurableManagedGateJob => {
      const jobId = `managed-job-${suffix.padStart(40, '0')}`;
      return {
        kind: 'command',
        recordStorage: 'sqlite_v1',
        jobId,
        originTaskId: `task-${suffix}`,
        supervisorEpoch: CURRENT_DURABLE_GATE_SUPERVISOR_EPOCH,
        recordPath: join(tempDataDir, 'managed-jobs', `${jobId}.json`),
        gateReceiptPath: join(tempDataDir, 'managed-jobs', `${jobId}.gate.json`),
        logPath: join(tempDataDir, 'managed-jobs', `${jobId}.log`),
        executionSlaMs: 60_000,
        wallSlaMs: 60_000,
        wakeTarget: { userId: 'alice', threadId: 'thread-1', catId: 'codex-sol' },
        definition: {
          principal: { userId: 'alice', threadId: 'thread-1', catId: 'codex-sol' },
          command: 'echo ok',
          cwd: tempDataDir,
          idempotencyKey: `idem-${suffix}`,
          retryPolicy: 'never',
          retryEpoch: 0,
          maxConcurrent: 4,
        },
      };
    };

    const writeLedgerRow = (job: DurableManagedGateJob, record: Record<string, unknown>, exclusive: boolean) => {
      const db = openSupervisorStore(job);
      try {
        transaction(db, () => writeManagedJobLedger(db, job, record, exclusive));
      } finally {
        closeSupervisorStore(db);
      }
    };

    // Missing ledger returns false with 0 SQLite probes.
    let probeCalls = 0;
    const countingProbe = (dbPath: string) => {
      probeCalls += 1;
      return hasNonTerminalManagedJobInLedger(dbPath);
    };
    assert.equal(await hasUnmonitoredSidebarExecutions(tempDataDir, { probeManagedJobLedger: countingProbe }), false);
    assert.equal(probeCalls, 0);

    // Populate supervisor.sqlite with terminal jobs so the ledger exists on disk with 0 active jobs.
    const now = Date.now();
    for (let i = 1; i <= 10; i++) {
      const job = makeJob(String(i));
      writeLedgerRow(
        job,
        {
          version: 1,
          kind: job.kind,
          jobId: job.jobId,
          originTaskId: job.originTaskId,
          supervisorEpoch: job.supervisorEpoch,
          supervisorFence: 1,
          state: 'terminal',
          terminalStatus: 'green',
          result: terminalResult('green'),
          createdAt: now - 10_000 + i,
          updatedAt: now - 5_000 + i,
        },
        true,
      );
    }

    const activeExecutionsSpy = t.mock.method(ManagedJobService.prototype, 'activeExecutions');

    const fixture = createSyntheticFixture(32);
    const app = Fastify();
    t.after(() => app.close());
    await app.register(threadsRoutes, {
      threadStore: fixture.instrumentedThreadStore,
      messageStore: {} as never,
      readStateStore: fixture.readStateStore,
      presenceSource: fixture.presenceSource,
      sidebarSnapshotGeneration: fixture.tracker.createSource({
        hasUnmonitoredActiveExecutions: () =>
          hasUnmonitoredSidebarExecutions(tempDataDir, { probeManagedJobLedger: countingProbe }),
      }),
    });

    // Cold read opens SQLite once (to seed fingerprint); 20 warm 304 cache hits open SQLite 0 additional times.
    const cold = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(cold.statusCode, 200);
    assert.equal(probeCalls, 1, 'cold read should run at most 1 bounded SQLite existence check');
    const etag = cold.headers.etag as string;
    fixture.resetCounters();

    for (let i = 0; i < 20; i++) {
      const hit = await app.inject({
        method: 'GET',
        url: '/api/threads?view=sidebar',
        headers: { 'x-cat-cafe-user': 'alice', 'if-none-match': etag },
      });
      assert.equal(hit.statusCode, 304);
    }
    assert.deepEqual(fixture.counters, { list: 0, unread: 0, presence: 0, stringify: 0 });
    assert.equal(probeCalls, 1, 'warm full-sidebar cache hits must perform 0 SQLite ledger opens when unchanged');
    assert.equal(
      activeExecutionsSpy.mock.callCount(),
      0,
      'full-sidebar cache hits must not call synchronous ManagedJobService.activeExecutions()',
    );

    // Insert a new active managed job AND restore mtime/atime to prove SQLite change counter catches
    // same-millisecond / same-size mutations without relying on mtime alone.
    const dbPath = join(tempDataDir, 'managed-jobs', 'supervisor.sqlite');
    const statBefore = statSync(dbPath);
    const activeJob = makeJob('99');
    writeLedgerRow(
      activeJob,
      {
        version: 1,
        kind: activeJob.kind,
        jobId: activeJob.jobId,
        originTaskId: activeJob.originTaskId,
        supervisorEpoch: activeJob.supervisorEpoch,
        supervisorFence: 1,
        admissionMessageId: 'msg-admit-99',
        state: 'running',
        terminalStatus: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      true,
    );
    utimesSync(dbPath, statBefore.atime, statBefore.mtime);

    assert.equal(
      await hasUnmonitoredSidebarExecutions(tempDataDir, { probeManagedJobLedger: countingProbe }),
      true,
      'must immediately detect newly active managed job in ledger even when mtime is unchanged',
    );
    assert.equal(probeCalls, 2);
    fixture.resetCounters();
    const bypassed = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice', 'if-none-match': etag },
    });
    assert.equal(bypassed.statusCode, 304);
    assert.equal(fixture.counters.list, 1, 'active managed job must bypass sidebar cache');

    // Once that job reaches terminal, quiet ledger detection recovers and caching resumes with 0 warm probes.
    writeLedgerRow(
      activeJob,
      {
        state: 'terminal',
        terminalStatus: 'green',
        result: terminalResult('green'),
        updatedAt: Date.now(),
      },
      false,
    );
    assert.equal(await hasUnmonitoredSidebarExecutions(tempDataDir, { probeManagedJobLedger: countingProbe }), false);
    const probesAfterSettle = probeCalls;
    fixture.resetCounters();
    const afterSettle = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice', 'if-none-match': etag },
    });
    assert.equal(afterSettle.statusCode, 304);
    assert.equal(fixture.counters.list, 0, 'sidebar cache must resume after managed job settles to terminal');
    assert.equal(probeCalls, probesAfterSettle, 'warm hit after settle must not re-open SQLite');

    // Adversarial: WAL-mode database bypasses page-1 header cache and detects uncheckpointed active job.
    const walDb = openSupervisorStore(activeJob);
    try {
      walDb.pragma('journal_mode = WAL');
      const walJob = makeJob('100');
      transaction(walDb, () =>
        writeManagedJobLedger(
          walDb,
          walJob,
          {
            version: 1,
            kind: walJob.kind,
            jobId: walJob.jobId,
            originTaskId: walJob.originTaskId,
            supervisorEpoch: walJob.supervisorEpoch,
            supervisorFence: 1,
            admissionMessageId: 'msg-admit-100',
            state: 'running',
            terminalStatus: null,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          true,
        ),
      );
    } finally {
      closeSupervisorStore(walDb);
    }
    assert.equal(
      await hasUnmonitoredSidebarExecutions(tempDataDir),
      true,
      'WAL-mode ledger with active row must fail closed without relying on page-1 header cache',
    );

    // Adversarial: corrupt 0-byte ledger fails closed, and CLI manifest short-circuits without touching ledger.
    const corruptDir = mkdtempSync(join(tmpdir(), 'sidebar-corrupt-ledger-'));
    t.after(() => rmSync(corruptDir, { recursive: true, force: true }));
    mkdirSync(join(corruptDir, 'managed-jobs'), { recursive: true });
    writeFileSync(join(corruptDir, 'managed-jobs', 'supervisor.sqlite'), '');
    assert.equal(await hasUnmonitoredSidebarExecutions(corruptDir), true, 'corrupt 0-byte ledger must fail closed');

    mkdirSync(join(corruptDir, 'cli-process-owners'), { recursive: true });
    writeFileSync(join(corruptDir, 'cli-process-owners', 'owner.json'), '{}');
    let shortCircuitProbes = 0;
    assert.equal(
      await hasUnmonitoredSidebarExecutions(corruptDir, {
        probeManagedJobLedger: () => {
          shortCircuitProbes += 1;
          return false;
        },
      }),
      true,
    );
    assert.equal(shortCircuitProbes, 0, 'active CLI owner manifest must short-circuit before probing ledger');
  });
});
