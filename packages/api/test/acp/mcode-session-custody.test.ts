import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AcpAgentService } from '../../src/domains/cats/services/agents/providers/acp/AcpAgentService.js';
import { AcpProcessPool } from '../../src/domains/cats/services/agents/providers/acp/AcpProcessPool.js';

const gate = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const tick = () => new Promise(setImmediate);

function fixture(multiplexing: boolean, phase: 'initialize' | 'load' | 'prompt') {
  const entered = gate(),
    resume = gate();
  const calls: string[] = [];
  const pool = new AcpProcessPool(
    { maxLiveProcesses: 4 },
    {
      supportsMultiplexing: multiplexing,
      rejectActiveSessionLease: true,
    },
    () => ({
      isAlive: true,
      isCwdIntact: true,
      async initialize() {
        if (phase === 'initialize') {
          entered.resolve();
          await resume.promise;
        }
      },
      async close() {},
      onCapacity() {},
      offCapacity() {},
      clearRecentCapacitySignal() {},
      async loadSession(id: string) {
        calls.push(`load:${id}`);
        if (phase === 'load') {
          entered.resolve();
          await resume.promise;
        }
        return { sessionId: id };
      },
      async *promptStream(id: string, prompt: string) {
        calls.push(`prompt:${id}:${prompt}`);
        if (phase === 'prompt') {
          entered.resolve();
          await resume.promise;
        }
        yield {
          sessionId: id,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: prompt === '/compact' ? 'Compaction completed.\nMessages: 10 → 2' : 'hello',
            },
          },
        };
        yield { sessionId: id, update: { sessionUpdate: 'usage_update', used: 100, size: 1000 } };
        return 'end_turn';
      },
      cancelSession() {},
    }),
  );
  const service = new AcpAgentService({
    catId: 'mcode-test',
    pool,
    poolKey: { projectPath: '/isolated', providerProfile: 'mcode' },
    projectRoot: '/isolated',
    mcpSupport: false,
    nativeCompaction: 'minimax_code',
  });
  const compact = (timeoutMs = 1000) =>
    service.requestNativeCompaction!({
      sessionId: 'same-native',
      invocationId: 'control',
      timeoutMs,
    });
  const invoke = async () => {
    const events = [];
    for await (const event of service.invoke('hello', { sessionId: 'same-native' })) events.push(event);
    return events;
  };
  return { pool, entered, resume, calls, compact, invoke };
}

for (const multiplexing of [false, true]) {
  for (const phase of ['initialize', 'load', 'prompt'] as const) {
    for (const first of ['compact', 'invoke'] as const) {
      test(
        `mcode ${multiplexing ? 'multiplex' : 'single'} ${phase}: ${first} excludes the other writer before affinity`,
        { timeout: 3000 },
        async () => {
          const f = fixture(multiplexing, phase);
          const active = f[first]();
          let other: Promise<unknown> | undefined;
          try {
            await f.entered.promise;
            if (first === 'invoke') {
              other = f.compact().then(
                () => 'unexpected success',
                (error) => error.message,
              );
              assert.match(
                (await Promise.race([other, tick().then(() => 'still acquiring')])) as string,
                /active.*lease/i,
              );
            } else {
              const rejected = f.invoke();
              other = rejected;
              const events = await Promise.race([rejected, tick().then(() => [])]);
              assert.match(events.find((event) => event.type === 'error')?.error ?? '', /active.*lease/i);
            }
            assert.equal(f.calls.filter((call) => call.startsWith('load:')).length, phase === 'initialize' ? 0 : 1);
          } finally {
            f.resume.resolve();
            const result = await active;
            if (Array.isArray(result))
              assert.equal(
                result.some((event) => event.type === 'error'),
                false,
              );
            await Promise.allSettled([other]);
            await f.pool.closeAll();
          }
        },
      );
    }
  }
  test(`mcode ${multiplexing ? 'multiplex' : 'single'} load timeout keeps custody until the late load drains, then permits reentry`, async () => {
    const f = fixture(multiplexing, 'load');
    try {
      await assert.rejects(f.compact(20), /timeout/);
      await assert.rejects(f.compact(), /active.*lease/i);
      f.resume.resolve();
      await tick();
      await f.compact();
      const continued = await f.invoke();
      assert.equal(
        continued.some((event) => event.type === 'error'),
        false,
      );
      assert.equal(f.calls.filter((call) => call === 'prompt:same-native:/compact').length, 1);
      assert.equal(f.pool.getMetrics().activeLeaseCount, 0);
    } finally {
      f.resume.resolve();
      await f.pool.closeAll();
    }
  });
}

test('failed initial acquisition releases strict session custody for a retry', async () => {
  let fail = true;
  const key = { projectPath: '/isolated', providerProfile: 'mcode' };
  const pool = new AcpProcessPool({ maxLiveProcesses: 1 }, { rejectActiveSessionLease: true }, () => ({
    isAlive: true,
    isCwdIntact: true,
    async initialize() {
      if (fail) throw Error('initialize failed');
    },
    async close() {},
  }));
  try {
    await assert.rejects(pool.acquire(key, { sessionId: 'retry' }), /initialize failed/);
    fail = false;
    const lease = await pool.acquire(key, { sessionId: 'retry' });
    lease.release();
    lease.release();
    const retry = await pool.acquire(key, { sessionId: 'retry' });
    retry.release();
    assert.equal(pool.getMetrics().activeLeaseCount, 0);
  } finally {
    await pool.closeAll();
  }
});

test('strict multiplex custody is per session, allowing unrelated warm sessions on one carrier', async () => {
  const key = { projectPath: '/isolated', providerProfile: 'mcode' };
  const pool = new AcpProcessPool(
    { maxLiveProcesses: 1 },
    {
      supportsMultiplexing: true,
      rejectActiveSessionLease: true,
    },
    () => ({ isAlive: true, isCwdIntact: true, async initialize() {}, async close() {} }),
  );
  try {
    const initial = await pool.acquire(key);
    pool.rememberSession(key, 'A', initial);
    initial.release();
    const b = await pool.acquire(key, { sessionId: 'B' });
    pool.rememberSession(key, 'B', b);
    const a = await pool.acquire(key, { sessionId: 'A' });
    assert.equal(a.client, b.client);
    await assert.rejects(pool.acquire(key, { sessionId: 'A' }), /active.*lease/i);
    a.release();
    b.release();
    assert.equal(pool.getMetrics().activeLeaseCount, 0);
  } finally {
    await pool.closeAll();
  }
});
