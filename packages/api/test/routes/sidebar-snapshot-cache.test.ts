import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { InvocationTracker } from '../../src/domains/cats/services/agents/invocation/InvocationTracker.js';
import { InvocationRecordStore } from '../../src/domains/cats/services/stores/ports/InvocationRecordStore.js';
import { ThreadStore } from '../../src/domains/cats/services/stores/ports/ThreadStore.js';
import {
  createSidebarSnapshotGenerationTracker,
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
});
