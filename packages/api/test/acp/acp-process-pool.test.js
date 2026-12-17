import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAcpStdioLeases } from '../../dist/domains/cats/services/agents/session-contract/acp-stdio-leases.js';

function fixture(t, { multiplex = false, maxProcesses = 1, construct = () => ({}) } = {}) {
  const clients = [];
  const pool = createAcpStdioLeases({
    createClient() {
      const child = {
        isAlive: true,
        isCwdIntact: true,
        initialize: async () => {},
        async close() {
          this.isAlive = false;
        },
        isSessionSafeForReuse: () => true,
        ...construct(),
      };
      clients.push(child);
      return child;
    },
    lifetime: t.signal,
    idleTtlMs: 60_000,
    maxProcesses,
    multiplex,
  });
  const acquire = (sessionId, signal = t.signal) => pool.acquire(sessionId, signal);
  t.after(() => pool.stop());
  return { pool, acquire, clients };
}

test('single-flight capacity can be reused after the owned lease releases', async (t) => {
  const { pool, acquire } = fixture(t);
  const first = await acquire();
  first.remember('saved');
  await assert.rejects(acquire(), /at capacity/);
  assert.equal(pool.getMetrics().activeLeaseCount, 1);
  await first.release();
  await first.release();
  const replay = await acquire('saved');
  assert.equal(replay.resumeAvailable, true);
  assert.equal(replay.client, first.client);
  assert.equal(pool.getMetrics().activeLeaseCount, 1);
  await replay.release();
});

test('multiplexing keeps siblings on one carrier and rejects a duplicate active native ID', async (t) => {
  const { pool, acquire } = fixture(t, { multiplex: true });
  const first = await acquire();
  first.remember('first');
  const second = await acquire();
  second.remember('second');
  assert.equal(second.client, first.client);
  await assert.rejects(acquire('first'), /active or closing turn/);
  await first.release();
  assert.equal(pool.getMetrics().activeLeaseCount, 1);
  const resumed = await acquire('first');
  assert.equal(resumed.client, first.client);
  await resumed.release();
  await second.release();
});

test('cancelled non-quiescent logical sessions remain sealed without harming a multiplex sibling', async (t) => {
  const { pool, acquire } = fixture(t, {
    multiplex: true,
    construct: () => ({ isSessionSafeForReuse: (id) => id !== 'unsafe' }),
  });
  const first = await acquire();
  const sibling = await acquire();
  first.remember('unsafe');
  sibling.remember('sibling');
  await first.release();
  const next = await acquire('unsafe');
  assert.equal(next.resumeAvailable, false);
  assert.equal(next.client, sibling.client);
  assert.equal(pool.getMetrics().liveProcessCount, 1);
  await next.release();
  await sibling.release();
});

test('single-flight unsafe release waits for close and creates a clean carrier', async (t) => {
  const { acquire, clients } = fixture(t, { construct: () => ({ isSessionSafeForReuse: () => false }) });
  const first = await acquire();
  first.remember('unsafe');
  assert.equal(await first.release(), true);
  assert.equal(clients[0].isAlive, false);
  const second = await acquire('unsafe');
  assert.equal(second.resumeAvailable, false);
  assert.equal(clients.length, 2);
  await second.release();
});

test('startup cancellation of one multiplex waiter preserves the other waiter', async (t) => {
  const start = Promise.withResolvers();
  const mayFinish = Promise.withResolvers();
  const cancelled = new AbortController();
  const { acquire, clients } = fixture(t, {
    multiplex: true,
    construct: () => ({
      async initialize(signal) {
        start.resolve();
        await mayFinish.promise;
        signal.throwIfAborted();
      },
    }),
  });
  const first = acquire(undefined, cancelled.signal);
  void first.catch(() => {});
  await start.promise;
  const second = acquire();
  cancelled.abort();
  mayFinish.resolve();
  await assert.rejects(first, { name: 'AbortError' });
  await (await second).release();
  assert.equal(clients.length, 1);
  assert.equal(clients[0].isAlive, true);
});

test('the next cold start retires an unhealthy idle carrier first', async (t) => {
  const { acquire, clients } = fixture(t);
  const first = await acquire();
  await first.release();
  clients[0].isCwdIntact = false;
  const second = await acquire();
  assert.equal(first.client.isAlive, false);
  assert.equal(clients.length, 2);
  await second.release();
});
