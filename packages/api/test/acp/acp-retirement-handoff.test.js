import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { AcpProcessPool } from '../../dist/domains/cats/services/agents/providers/acp/AcpProcessPool.js';
import {
  AcpChildExitTimeout,
  shutdownAcpChild,
} from '../../dist/domains/cats/services/agents/providers/acp/lifecycle/acp-child-shutdown.js';

const gate = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const tick = () => new Promise((done) => setImmediate(done));

test('stale and duplicate release do not observe another carrier retirement', { timeout: 5000 }, async () => {
  const closing = gate();
  const lateExit = gate();
  const retirementError = new AcpChildExitTimeout(lateExit.promise, 43036);
  let creates = 0;
  let sessionCloses = 0;
  const pool = new AcpProcessPool({ idleTtlMs: 1 }, { supportsMultiplexing: false }, () => {
    const id = ++creates;
    return {
      isAlive: true,
      isCwdIntact: true,
      agentCapabilities: { sessionCapabilities: { close: {} } },
      async initialize() {},
      async closeSession() {
        sessionCloses++;
      },
      async close() {
        this.isAlive = false;
        if (id === 2) {
          closing.resolve();
          throw retirementError;
        }
      },
    };
  });
  const key = { projectPath: '/handoff', providerProfile: 'dsh' };
  try {
    const old = await pool.acquire(key);
    pool.rememberSession(key, 'stale-session', old);
    const current = await pool.acquire(key, { sessionId: 'stale-session' });
    assert.equal(current.client, old.client);
    const peer = await pool.acquire(key);
    assert.equal(await peer.release(), false);
    await closing.promise;
    await assert.rejects(pool.acquire(key), (error) => error === retirementError);
    assert.equal(await old.release(), false);
    assert.equal(await peer.release(), false);
    await old.closeTurn('stale-session');
    assert.equal(sessionCloses, 0, 'an expired lease cannot close the replacement lease session');
    assert.equal(pool.getMetrics().activeLeaseCount, 1);
    assert.equal(current.client.isAlive, true);
    await current.release();
  } finally {
    lateExit.resolve();
    await tick();
    await pool.closeAll();
  }
});

test('a lease waits only for the carrier it retired', { timeout: 5000 }, async () => {
  const closing = gate();
  const unrelatedExit = gate();
  const ownExit = gate();
  const foreignError = new AcpChildExitTimeout(unrelatedExit.promise, 43036);
  let creates = 0;
  const pool = new AcpProcessPool({ idleTtlMs: 1 }, { supportsMultiplexing: false }, () => {
    const id = ++creates;
    return {
      isAlive: true,
      isCwdIntact: true,
      isSafeForSingleFlightReuse: id !== 1,
      async initialize() {},
      async close() {
        this.isAlive = false;
        if (id === 1) return ownExit.promise;
        closing.resolve();
        throw foreignError;
      },
    };
  });
  const key = { projectPath: '/handoff', providerProfile: 'dsh' };
  try {
    const own = await pool.acquire(key);
    const unrelated = await pool.acquire(key);
    assert.equal(await unrelated.release(), false);
    await closing.promise;
    await assert.rejects(pool.acquire(key), (error) => error === foreignError);
    let settled = false;
    const result = own.release().finally(() => (settled = true));
    void result.catch(() => {});
    await tick();
    assert.equal(settled, false);
    ownExit.resolve();
    assert.equal(await result, true);
    await assert.rejects(pool.acquire(key), (error) => error === foreignError);
  } finally {
    ownExit.resolve();
    unrelatedExit.resolve();
    await tick();
    await pool.closeAll();
  }
});

for (const mode of ['TTL', 'LRU']) {
  for (const closePool of [false, true]) {
    test(
      `${mode} replacement waits for actual close${closePool ? ' and respects pool shutdown' : ''}`,
      { timeout: 5000 },
      async () => {
        const closing = gate(),
          exited = gate();
        const clients = [];
        const pool = new AcpProcessPool(
          { maxLiveProcesses: 1, idleTtlMs: mode === 'TTL' ? 1 : 60000 },
          { supportsMultiplexing: true },
          () => {
            const first = clients.length === 0;
            const client = {
              isAlive: true,
              isCwdIntact: true,
              async initialize() {},
              async close() {
                this.isAlive = false;
                if (first) {
                  closing.resolve();
                  await exited.promise;
                }
              },
            };
            clients.push(client);
            return client;
          },
        );
        const key = { projectPath: '/handoff', providerProfile: 'pi' };
        try {
          const first = await pool.acquire(key);
          pool.rememberSession(key, 'native-session', first);
          first.release();
          if (mode === 'TTL') await closing.promise;
          const nextKey = mode === 'LRU' ? { ...key, projectPath: '/other-project' } : key;
          const replacement = pool.acquire(nextKey, { sessionId: 'native-session' });
          await closing.promise;
          await tick();
          assert.equal(clients.length, 1, 'a replacement must not spawn while the real writer is retiring');
          if (closePool) {
            const closed = pool.closeAll();
            exited.resolve();
            await assert.rejects(replacement, /closed|retired/i);
            await closed;
            assert.equal(clients.length, 1, 'pool shutdown must not create a late replacement');
            assert.equal(pool.getMetrics().liveProcessCount, 0);
            return;
          }
          exited.resolve();
          const next = await replacement;
          assert.notEqual(next.client, first.client);
          next.release();
        } finally {
          exited.resolve();
          await pool.closeAll();
        }
      },
    );
  }
}

test('AcpClient concurrent close callers wait for the same real process exit', async () => {
  const events = new EventEmitter();
  const child = Object.assign(events, {
    pid: 12345,
    killed: false,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {
      this.killed = true;
      return true;
    },
  });
  child.stdin.on('data', (chunk) => {
    const request = JSON.parse(chunk.toString());
    child.stdout.write(JSON.stringify({ id: request.id, result: { agentInfo: { name: 'test' } } }) + '\n');
  });
  const client = new AcpClient({ command: 'fixture', args: [], cwd: '/fixture', spawnFn: () => child });
  await client.initialize();
  let firstDone = false,
    secondDone = false;
  const first = client.close().then(() => {
    firstDone = true;
  });
  const second = client.close().then(() => {
    secondDone = true;
  });
  try {
    await tick();
    assert.equal(firstDone, false);
    assert.equal(secondDone, false, 'closed/killed flags do not prove exit');
  } finally {
    child.emit('exit', 0, null);
    child.stdout.end();
    child.stderr.end();
    await Promise.all([first, second]);
  }
});

for (const pi of [false, true]) {
  test(`idle eviction after a shutdown timeout ${pi ? 'keeps forced Pi retirement blocked' : 'recovers after real exit'}`, async () => {
    const retiring = gate();
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      kill() {
        return true;
      },
    });
    let spawned = 0;
    const pool = new AcpProcessPool({ maxLiveProcesses: 2, idleTtlMs: 1 }, { supportsMultiplexing: false }, () => {
      const first = ++spawned === 1;
      return {
        isAlive: true,
        async initialize() {},
        async close() {
          if (!first) return;
          retiring.resolve();
          await shutdownAcpChild(child, 1, pi);
        },
      };
    });
    const key = { projectPath: '/handoff', providerProfile: pi ? 'pi' : 'dsh' };
    try {
      const first = await pool.acquire(key);
      const peer = await pool.acquire(key);
      assert.notEqual(peer.client, first.client);
      await first.release();
      await retiring.promise;
      await assert.rejects(pool.acquire(key), /did not exit after forced shutdown/);
      await assert.rejects(pool.acquire(key), /did not exit after forced shutdown/);
      assert.equal(spawned, 2, 'A timeout must not admit a replacement writer');
      assert.equal(await peer.release(), false, 'An unrelated process must not change a normal lease release');

      child.emit('exit', null, 'SIGTERM');
      await tick();
      if (pi) {
        await assert.rejects(
          pool.acquire(key, { retirementSignal: AbortSignal.timeout(500) }),
          /did not exit after forced shutdown/,
        );
        assert.equal(spawned, 2, 'A forced Pi bridge exit does not prove its native writers exited');
        return;
      }
      const next = await pool.acquire(key);
      assert.notEqual(next.client, first.client);
      await next.release();
    } finally {
      await pool.closeAll().catch((error) => assert.match(error.message, /did not exit after forced shutdown/));
    }
  });

  test(`forced shutdown ${pi ? 'rejects unconfirmed Pi retirement' : 'still waits for actual exit'}`, async () => {
    const killed = gate();
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      kill(signal) {
        if (signal === 'SIGKILL') killed.resolve();
        return true;
      },
    });
    let settled = false;
    const closing = shutdownAcpChild(child, 1, pi);
    void closing.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await killed.promise;
    assert.equal(settled, false, 'a kill signal is not an exit acknowledgement');
    child.emit('exit', null, 'SIGKILL');
    if (pi) await assert.rejects(closing, /unconfirmed/);
    else await closing;
  });
}
