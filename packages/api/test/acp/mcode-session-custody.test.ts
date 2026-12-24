import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAcpStdioLeases } from '../../src/domains/cats/services/agents/session-contract/acp-stdio-leases.js';
import { scriptedAcpMember } from '../helpers/configured-acp-member.js';

// The only simulated boundary is the ACP wire. Session custody, leases,
// provider turn and the native compact request are production code.
const gate = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const tick = () => new Promise(setImmediate);
const signal = () => new AbortController().signal;

function fixture(multiplexing: boolean, phase: 'initialize' | 'load' | 'prompt') {
  const entered = gate(),
    resume = gate();
  const calls: string[] = [];
  const client = {
    async initialize() {
      if (phase === 'initialize') {
        entered.resolve();
        await resume.promise;
      }
    },
    async close() {},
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
  };
  const service = scriptedAcpMember({
    config: { id: 'mcode-test', clientId: 'acp', defaultModel: 'fixture', mcpSupport: false },
    client,
    projectRoot: '/tmp',
    multiplex: multiplexing,
    nativeCompaction: true,
  });
  assert.equal(service.contextCapability().nativeCompressionControl, true);
  const compact = (timeoutMs = 1000) =>
    service.requestNativeCompaction({ sessionId: 'same-native', invocationId: 'control', timeoutMs });
  const invoke = async () => {
    const events = [];
    for await (const event of service.invoke('hello', { sessionId: 'same-native' })) events.push(event);
    return events;
  };
  return { service, entered, resume, calls, compact, invoke };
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
                /already has an active/,
              );
            } else {
              const rejected = f.invoke();
              other = rejected;
              const events = await Promise.race([
                rejected,
                new Promise<[]>((resolve) => setTimeout(() => resolve([]), 500)),
              ]);
              assert.match(events.find((event) => event.type === 'error')?.error ?? '', /already has an active/);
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
            await f.service.stop();
          }
        },
      );
    }
  }
  test(`mcode ${multiplexing ? 'multiplex' : 'single'} load timeout keeps custody until the late load drains, then permits reentry`, async () => {
    const f = fixture(multiplexing, 'load');
    try {
      await assert.rejects(f.compact(20), /timeout/);
      await assert.rejects(f.compact(), /already has an active/);
      f.resume.resolve();
      await tick();
      await f.compact();
      const continued = await f.invoke();
      assert.equal(
        continued.some((event) => event.type === 'error'),
        false,
      );
      assert.equal(f.calls.filter((call) => call === 'prompt:same-native:/compact').length, 1);
      assert.equal(f.service.getMetrics().activeLeaseCount, 0);
    } finally {
      f.resume.resolve();
      await f.service.stop();
    }
  });
}

test('a second owner of one session is refused before either side reaches session/load', async () => {
  const loads: string[] = [];
  let release!: () => void;
  const starting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const leases = createAcpStdioLeases({
    lifetime: signal(),
    idleTtlMs: 60_000,
    maxProcesses: 1,
    multiplex: false,
    createClient: () =>
      ({
        isAlive: true,
        isCwdIntact: true,
        initialize: async () => {
          await starting;
        },
        close: async () => {},
        loadSession: async (id: string) => {
          loads.push(id);
          return { sessionId: id };
        },
        isSessionSafeForReuse: () => true,
        get isSafeForSingleFlightReuse() {
          return true;
        },
      }) as never,
  });
  try {
    const owner = leases.acquire('same', signal());
    const contender = leases.acquire('same', signal());
    release();
    const [lease] = await Promise.all([owner, assert.rejects(contender, /already has an active/)]);
    await lease.client.loadSession('same', '/isolated', []);
    assert.deepEqual(loads, ['same'], 'only the admitted owner may touch the native session');
    await lease.release();
    assert.equal(leases.getMetrics().activeLeaseCount, 0);
  } finally {
    await leases.stop();
  }
});

test('failed initial acquisition releases session custody for a retry', async () => {
  let fail = true;
  const leases = createAcpStdioLeases({
    lifetime: signal(),
    idleTtlMs: 60_000,
    maxProcesses: 1,
    multiplex: false,
    createClient: () =>
      ({
        isAlive: true,
        isCwdIntact: true,
        async initialize() {
          if (fail) throw Error('initialize failed');
        },
        async close() {},
        isSessionSafeForReuse: () => true,
        get isSafeForSingleFlightReuse() {
          return true;
        },
      }) as never,
  });
  try {
    await assert.rejects(leases.acquire('retry', signal()), /initialize failed/);
    fail = false;
    const lease = await leases.acquire('retry', signal());
    assert.equal(lease.resumeAvailable, true);
    await lease.release();
    await lease.release();
    const retry = await leases.acquire('retry', signal());
    await retry.release();
    assert.equal(leases.getMetrics().activeLeaseCount, 0);
  } finally {
    await leases.stop();
  }
});

test('multiplex custody is per session, allowing unrelated warm sessions on one carrier', async () => {
  const leases = createAcpStdioLeases({
    lifetime: signal(),
    idleTtlMs: 60_000,
    maxProcesses: 1,
    multiplex: true,
    createClient: () =>
      ({
        isAlive: true,
        isCwdIntact: true,
        initialize: async () => {},
        close: async () => {},
        isSessionSafeForReuse: () => true,
        get isSafeForSingleFlightReuse() {
          return true;
        },
      }) as never,
  });
  try {
    const initial = await leases.acquire(undefined, signal());
    initial.remember('A');
    await initial.release();
    const b = await leases.acquire('B', signal());
    b.remember('B');
    const a = await leases.acquire('A', signal());
    assert.equal(a.client, b.client);
    await assert.rejects(leases.acquire('A', signal()), /already has an active/);
    await a.release();
    await b.release();
    assert.equal(leases.getMetrics().activeLeaseCount, 0);
  } finally {
    await leases.stop();
  }
});
