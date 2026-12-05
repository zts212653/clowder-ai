import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { symbols } from 'pino';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { AcpProcessPool } from '../../dist/domains/cats/services/agents/providers/acp/AcpProcessPool.js';
import {
  AcpChildExitTimeout,
  AcpProviderJobExitTimeout,
  shutdownAcpChild,
} from '../../dist/domains/cats/services/agents/providers/acp/lifecycle/acp-child-shutdown.js';
import { AcpRetirementBarrier } from '../../dist/domains/cats/services/agents/providers/acp/lifecycle/acp-retirement-barrier.js';

import { logger } from '../../dist/infrastructure/logger.js';

const gate = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const tick = () => new Promise((done) => setImmediate(done));

test('cancelling admission to a new pool generation leaves the predecessor fence in place', async () => {
  const exited = gate();
  let spawns = 0;
  const pool = new AcpProcessPool(
    { maxLiveProcesses: 1 },
    { supportsMultiplexing: false },
    () => {
      spawns++;
      return { isAlive: true, isCwdIntact: true, async initialize() {}, async close() {} };
    },
    'synthetic-successor',
    exited.promise,
  );
  const key = { projectPath: '/handoff', providerProfile: 'agy' };
  const cancel = new AbortController();
  const reason = new Error('synthetic admission cancelled');
  const abandoned = pool.acquire(key, { retirementSignal: cancel.signal });
  try {
    await tick();
    cancel.abort(reason);
    await assert.rejects(Promise.race([abandoned, delay(500)]), (error) => error === reason);
    assert.equal(spawns, 0);
    const successor = pool.acquire(key);
    await tick();
    assert.equal(spawns, 0);
    exited.resolve();
    assert.equal(await (await successor).release(), false);
    assert.equal(spawns, 1);
  } finally {
    exited.resolve();
    await abandoned.catch(() => {});
    await pool.closeAll();
  }
});

test('cancelling a same-pool Job retirement wait leaves its late proof available', async () => {
  const late = gate();
  const barrier = new AcpRetirementBarrier();
  const stopError = new AcpProviderJobExitTimeout(late.promise, 43036, 'synthetic_job_pending');
  await assert.rejects(
    barrier.track('synthetic-agy', async () => {
      throw stopError;
    }),
    (error) => error === stopError,
  );
  const cancelled = new AbortController();
  const waiting = barrier.wait('synthetic-agy', cancelled.signal);
  const reason = new Error('synthetic retirement admission cancelled');
  cancelled.abort(reason);
  await assert.rejects(waiting, (error) => error === reason);

  let passed = false;
  const next = barrier.wait('synthetic-agy', new AbortController().signal).then(() => {
    passed = true;
  });
  await tick();
  assert.equal(passed, false);
  late.resolve();
  await next;
  assert.equal(passed, true);
});

test('a same-pool Job wait without a signal reports the close timeout and can retry after proof', async () => {
  const late = gate();
  const barrier = new AcpRetirementBarrier();
  const stopError = new AcpProviderJobExitTimeout(late.promise, 43036, 'synthetic_job_pending');
  await assert.rejects(
    barrier.track('synthetic-agy', async () => {
      throw stopError;
    }),
    (error) => error === stopError,
  );
  await assert.rejects(barrier.wait('synthetic-agy'), (error) => error === stopError);
  late.resolve();
  await tick();
  await barrier.wait('synthetic-agy');
});

test('cancelling during LRU retirement prevents a cold carrier from starting', async () => {
  const retiring = gate();
  const late = gate();
  const cancel = new AbortController();
  const reason = new Error('synthetic cancellation during eviction');
  let spawns = 0;
  const pool = new AcpProcessPool({ maxLiveProcesses: 1, idleTtlMs: 60_000 }, { supportsMultiplexing: false }, () => {
    const first = ++spawns === 1;
    return {
      isAlive: true,
      isCwdIntact: true,
      async initialize() {},
      async close() {
        if (!first) return;
        retiring.resolve();
        await late.promise;
      },
    };
  });
  const key = { projectPath: '/handoff', providerProfile: 'agy' };
  const replacement = { ...key, projectPath: '/cold-replacement' };
  try {
    const first = await pool.acquire(key);
    await first.release();
    const abandoned = pool.acquire(replacement, { retirementSignal: cancel.signal });
    void abandoned.catch(() => {});
    await retiring.promise;
    cancel.abort(reason);
    assert.equal(spawns, 1);
    assert.equal(pool.getMetrics().liveProcessCount, 1, 'retirement keeps the reserved slot');
    late.resolve();
    await assert.rejects(abandoned, (error) => error === reason);
    assert.equal(spawns, 1);
    const next = await pool.acquire(replacement);
    assert.equal(spawns, 2);
    await next.release();
  } finally {
    late.resolve();
    await pool.closeAll();
  }
});

test('cancelling one request during shared ACP startup leaves the other request admitted', async () => {
  const entered = gate();
  const initialized = gate();
  const cancel = new AbortController();
  let spawns = 0;
  const client = {
    isAlive: true,
    isCwdIntact: true,
    async initialize(startupSignal) {
      entered.resolve();
      await initialized.promise;
      startupSignal?.throwIfAborted();
    },
    async close() {},
  };
  const pool = new AcpProcessPool({ maxLiveProcesses: 1 }, { supportsMultiplexing: true }, () => {
    spawns++;
    return client;
  });
  const key = { projectPath: '/handoff', providerProfile: 'shared' };
  const first = pool.acquire(key, { retirementSignal: cancel.signal });
  void first.catch(() => {});
  try {
    await entered.promise;
    const second = pool.acquire(key);
    void second.catch(() => {});
    await tick();
    cancel.abort(new Error('synthetic cancellation during shared startup'));
    initialized.resolve();
    const lease = await second;
    assert.equal(lease.client, client);
    assert.equal(spawns, 1);
    await lease.release();
    const abandonedLease = await first.catch(() => undefined);
    await abandonedLease?.release();
  } finally {
    initialized.resolve();
    await first.catch(() => {});
    await pool.closeAll();
  }
});

function captureWaitReceipts(t, invocationPrefix) {
  const receipts = [];
  const stream = logger[symbols.streamSym];
  const write = stream.write;
  t.mock.method(stream, 'write', function (line) {
    if (line.includes(invocationPrefix) && line.includes('acp_retirement_wait')) receipts.push(JSON.parse(line));
    return write.call(this, line);
  });
  return receipts;
}

test(
  'admission receipts identify retiring carriers and preserve deadline, cancel and exit decisions',
  { timeout: 5000 },
  async (t) => {
    const carrierPids = [56288, 53132];
    const closing = carrierPids.map(() => gate());
    const exits = carrierPids.map(() => gate());
    let spawned = 0;
    const pool = new AcpProcessPool({ maxLiveProcesses: 2, idleTtlMs: 1 }, {}, () => {
      const index = spawned++;
      return {
        pid: carrierPids[index],
        isAlive: true,
        isCwdIntact: true,
        async initialize() {},
        async close() {
          this.isAlive = false;
          if (!closing[index]) return;
          closing[index].resolve();
          throw new AcpChildExitTimeout(exits[index].promise, this.pid);
        },
      };
    });
    const key = { projectPath: '/handoff-receipt', providerProfile: 'dsh' };
    const deadline = new AbortController();
    const caller = new AbortController();
    const open = new AbortController();
    const invocationPrefix = 'handoff-receipt-';
    const receipts = captureWaitReceipts(t, invocationPrefix);
    const acquire = (name, clock, callerSignal) =>
      pool.acquire(key, {
        retirementSignal: callerSignal ? AbortSignal.any([callerSignal, clock.signal]) : clock.signal,
        retirementObservation: { invocationId: invocationPrefix + name, deadline: clock.signal },
      });

    try {
      const first = await pool.acquire(key);
      const peer = await pool.acquire(key);
      await first.release();
      await peer.release();
      await Promise.all(closing.map((entry) => entry.promise));

      const timedOut = assert.rejects(acquire('deadline', deadline), { name: 'TimeoutError' });
      const canceled = assert.rejects(acquire('cancel', open, caller.signal), { name: 'TimeoutError' });
      let continued = 0;
      const waiting = acquire('exit', open).then((lease) => {
        continued++;
        return lease;
      });
      await tick();
      exits[1].resolve();
      await tick();
      assert.equal(continued, 0, 'the peer exit must not clear the original carrier');
      assert.equal(spawned, 2);

      deadline.abort(new DOMException('test admission deadline', 'TimeoutError'));
      caller.abort(new DOMException('caller-supplied timeout', 'TimeoutError'));
      await Promise.all([timedOut, canceled]);
      assert.equal(spawned, 2);

      exits[0].resolve();
      const replacement = await waiting;
      assert.equal(continued, 1);
      assert.equal(spawned, 3);
      await replacement.release();

      assert.deepEqual(
        receipts.map(({ outcome }) => outcome),
        ['deadline', 'canceled', 'cleared'],
      );
      assert.deepEqual(
        receipts.map(({ invocationId }) => invocationId),
        ['deadline', 'cancel', 'exit'].map((name) => invocationPrefix + name),
      );
      const retirementIds = new Map(
        receipts[0].retirements.map(({ childPid, retirementId }) => [childPid, retirementId]),
      );
      assert.equal(new Set(retirementIds.values()).size, 2);
      for (const receipt of receipts) {
        assert.equal(receipt.apiPid, process.pid);
        assert.equal(receipt.apiProcessStartedAt, performance.timeOrigin);
        assert.equal(receipt.poolKey, '/handoff-receipt::dsh');
        assert.ok(receipt.elapsedMs >= 0);
        assert.deepEqual(
          receipt.retirements.map(({ childPid }) => childPid),
          carrierPids,
        );
        for (const retirement of receipt.retirements) {
          assert.equal(retirement.retirementId, retirementIds.get(retirement.childPid));
          assert.ok(retirement.retirementStartedAt <= receipt.waitStartedAt);
        }
      }
    } finally {
      for (const exit of exits) exit.resolve();
      await tick();
      await pool.closeAll();
    }
  },
);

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

for (const shell of [undefined, true, 'cmd.exe', 'bash.exe']) {
  test(
    `late ACP ${shell ?? 'direct child'} exit ${shell ? 'keeps' : 'clears'} the retirement barrier`,
    { skip: Boolean(shell) && process.platform !== 'win32', timeout: 10_000 },
    async (t) => {
      const child = Object.assign(new EventEmitter(), {
        pid: 12345,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: () => true,
      });
      t.after(() => {
        child.stdout.end();
        child.stderr.end();
      });
      child.stdin.on('data', (chunk) => {
        const request = JSON.parse(chunk.toString());
        child.stdout.write(JSON.stringify({ id: request.id, result: { agentInfo: { name: 'fixture' } } }) + '\n');
      });
      const client = new AcpClient({
        command: 'fixture',
        args: [],
        cwd: process.cwd(),
        preparedSpawn: { command: 'fixture', args: [], shell },
        spawnFn(_command, _args, options) {
          assert.equal(options.shell, shell);
          return child;
        },
      });
      await client.initialize();
      const barrier = new AcpRetirementBarrier();
      const closeError = await barrier.track('carrier', () => client.close()).catch((error) => error);
      assert.ok(closeError instanceof Error);
      assert.match(closeError.message, /did not exit after forced shutdown/);
      child.emit('exit', 0, null);
      await tick();

      if (shell) {
        await assert.rejects(barrier.wait('carrier'), (error) => error === closeError);
        assert.equal(closeError.nativeExit, undefined);
        assert.ok(!(closeError instanceof AcpChildExitTimeout));
        return;
      }
      await barrier.wait('carrier');
      assert.ok(closeError instanceof AcpChildExitTimeout);
      assert.equal(client.ownsShutdownTimeout(closeError), true);
      assert.ok(closeError.nativeExit);
      const proof = await closeError.nativeExit;
      assert.equal(proof.code, 0);
      assert.equal(proof.signal, null);
      assert.ok(proof.carrierGeneration);
    },
  );
}

for (const shell of ['cmd.exe', 'bash.exe']) {
  for (const timing of ['before close', 'during Stop']) {
    test(
      `Windows ACP ${shell} exit ${timing} cannot confirm native retirement`,
      { skip: process.platform !== 'win32', timeout: 10_000 },
      async (t) => {
        const signals = [];
        let released = 0;
        const child = Object.assign(new EventEmitter(), {
          pid: 12345,
          exitCode: null,
          signalCode: null,
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill(signal) {
            signals.push(signal);
            return true;
          },
        });
        t.after(() => {
          child.stdout.end();
          child.stderr.end();
        });
        child.stdin.on('data', (chunk) => {
          const request = JSON.parse(chunk.toString());
          child.stdout.write(JSON.stringify({ id: request.id, result: { agentInfo: { name: 'fixture' } } }) + '\n');
        });
        const client = new AcpClient({
          command: 'fixture',
          args: [],
          cwd: process.cwd(),
          preparedSpawn: { command: 'fixture', args: [], shell },
          spawnFn: () => child,
          acquireCarrierLease: async () => async () => {
            released += 1;
          },
        });
        await client.initialize();
        const exitShell = () => {
          child.signalCode = 'SIGTERM';
          child.emit('exit', null, child.signalCode);
        };
        const barrier = new AcpRetirementBarrier();
        if (timing === 'before close') exitShell();
        const closing = barrier.track('carrier', () => client.close());
        assert.deepEqual(signals, timing === 'during Stop' ? ['SIGTERM'] : []);
        if (timing === 'during Stop') exitShell();
        const error = await closing.catch((cause) => cause);
        assert.ok(error instanceof Error, 'wrapper exit alone cannot make close succeed');
        assert.match(error.message, /native retirement is unconfirmed/);
        assert.equal(client.hasExited, false);
        assert.ok(!(error instanceof AcpChildExitTimeout));
        await assert.rejects(barrier.wait('carrier'), (cause) => cause === error);
        assert.equal(released, 0, 'wrapper exit alone cannot release the native carrier lease');
      },
    );
  }
}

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
