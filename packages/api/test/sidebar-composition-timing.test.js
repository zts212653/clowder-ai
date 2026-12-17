import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { get } from 'node:http';
import { test } from 'node:test';
import Fastify from 'fastify';

const { registerConnectionDiagnostics } = await import('../dist/routes/connection-diagnostics.js');
const { threadsRoutes } = await import('../dist/routes/threads.js');
const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');

test('sidebar separates real read/presence intervals and preserves conditional fresh composition', async (t) => {
  let clock = 0;
  const entries = [];
  t.mock.method(performance, 'now', () => clock);
  const threadStore = new ThreadStore();
  const thread = threadStore.create('alice', 'private-title-canary', '/private-path-canary');
  const list = threadStore.list.bind(threadStore);
  t.mock.method(threadStore, 'list', (...args) => {
    clock += 11;
    return list(...args);
  });
  const app = Fastify({
    logger: {
      stream: {
        write(line) {
          entries.push(JSON.parse(line));
        },
      },
    },
  });
  t.after(() => app.close());
  let unreadCalls = 0;
  await app.register(threadsRoutes, {
    threadStore,
    messageStore: {},
    readStateStore: {
      async getUnreadSummaries() {
        unreadCalls++;
        clock += 13;
        return [{ threadId: thread.id, unreadCount: 2, hasUserMention: true }];
      },
    },
    presenceSource: {
      async getPresence() {
        clock += 17;
        return new Map([[thread.id, { status: 'working', cats: ['codex-sol'] }]]);
      },
    },
  });
  const first = await app.inject({
    method: 'GET',
    url: '/api/threads?view=sidebar',
    headers: { 'x-cat-cafe-user': 'alice' },
  });
  assert.equal(first.statusCode, 200);
  const row = JSON.parse(first.body).threads[0];
  assert.equal(row.unreadCount, 2);
  assert.equal(row.presence.status, 'working');
  const second = await app.inject({
    method: 'GET',
    url: '/api/threads?view=sidebar',
    headers: { 'x-cat-cafe-user': 'alice', 'if-none-match': first.headers.etag },
  });
  assert.equal(second.statusCode, 304);
  assert.equal(second.body, '');
  assert.equal(unreadCalls, 2);
  const stages = entries.filter((x) => x.measurement === 'sidebar_snapshot' && x.stage === 'composition');
  assert.equal(stages.length, 2);
  for (const entry of stages) {
    assert.equal(entry.phases?.listMs, 11);
    assert.equal(entry.phases?.unreadReadMs, 13);
    assert.equal(entry.phases?.presenceMs, 17);
    for (const key of ['conciergeMs', 'pathMigrationMs', 'unreadProjectMs', 'dtoProjectMs']) {
      assert.ok(Number.isFinite(entry.phases?.[key]), key);
    }
    assert.doesNotMatch(JSON.stringify(entry), /private-title-canary|private-path-canary/);
  }
});

for (const [phase, stage] of [
  ['companion lookup', 'sidebar_concierge'],
  ['thread list', 'sidebar_thread_list'],
  ['unread read', 'sidebar_unread_read'],
]) {
  test(
    `closing a sidebar response aborts its ${phase} while a concurrent sidebar still completes`,
    { timeout: 15_000 },
    async (t) => {
      const threadStore = new ThreadStore();
      const thread = threadStore.create('alice', 'fixture-sidebar');
      const entries = [Promise.withResolvers(), Promise.withResolvers()];
      const releases = [Promise.withResolvers(), Promise.withResolvers()];
      const clientRequestId = randomUUID();
      const pending = Promise.withResolvers();
      const aborted = Promise.withResolvers();
      const releaseReads = () => {
        for (const release of releases) release.resolve();
      };
      let waiting = 0;
      let presenceReads = 0;
      const app = Fastify({
        logger: {
          stream: {
            write(line) {
              const record = JSON.parse(line);
              if (record.event !== 'connection_diagnostic' || record.clientRequestId !== clientRequestId) return;
              if (record.state === 'pending' && waiting > 0) pending.resolve(record);
              if (record.state === 'aborted') aborted.resolve(record);
            },
          },
        },
      });
      registerConnectionDiagnostics(app, 20);

      async function hold(options) {
        const index = waiting++;
        entries[index].resolve(options?.signal);
        await releases[index].promise;
        options?.signal?.throwIfAborted();
      }
      if (phase === 'thread list') {
        const list = threadStore.list.bind(threadStore);
        t.mock.method(threadStore, 'list', async (userId, options) => {
          await hold(options);
          return list(userId, options);
        });
      }
      await app.register(threadsRoutes, {
        threadStore,
        conciergeThreadService: {
          async findThreadId(_userId, options) {
            if (phase === 'companion lookup') await hold(options);
            return null;
          },
        },
        messageStore: {},
        readStateStore: {
          async getUnreadSummaries(_userId, _threads, _store, _measure, options) {
            if (phase === 'unread read') await hold(options);
            return [{ threadId: thread.id, unreadCount: 2, hasUserMention: true }];
          },
        },
        presenceSource: {
          async getPresence() {
            presenceReads++;
            return new Map();
          },
        },
      });
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const url = '/api/threads?view=sidebar&scope=startup';
      const headers = { 'x-cat-cafe-user': 'alice' };
      const client = get(address + url, { headers: { ...headers, 'x-clowder-client-request': clientRequestId } });
      client.on('error', () => {});
      t.after(async () => {
        client.destroy();
        releaseReads();
        await app.close();
      });

      const signal = await entries[0].promise;
      const live = fetch(address + url, { headers });
      const liveSignal = await entries[1].promise;
      const pendingRecord = await pending.promise;
      client.destroy();
      const abortedRecord = await aborted.promise;
      releaseReads();
      const response = await live;
      for (const record of [pendingRecord, abortedRecord]) {
        assert.equal(record.stages?.current?.name, stage, record.state);
        assert.ok(Number.isFinite(record.stages.current.elapsedMs));
        assert.doesNotMatch(JSON.stringify(record.stages), /alice|fixture-sidebar/);
      }
      assert.equal(signal?.aborted, true);
      assert.equal(liveSignal?.aborted, false);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).threads[0].unreadCount, 2);
      assert.equal(presenceReads, 1);
    },
  );
}
