import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { launchPlatformAgentAdapterProcess } from '../dist/domains/plugin/declared/agent-adapter/launch/agent-adapter-platform-process.js';
import { prepareWindowsProviderHost } from '../dist/utils/windows-provider-host.js';

function startupFixture(reasons) {
  const starts = [];
  const spawns = [];
  const spawnHost = (command, args, options) => {
    spawns.push({ command, args, options });
    const previous = starts.at(-1);
    if (previous) assert.equal(previous.exitCode, 1, 'wait for the failed Host to exit before replacing it');
    assert.ok(starts.length < reasons.length, 'unexpected Host start');
    const reason = reasons[starts.length];
    const host = Object.assign(new EventEmitter(), {
      pid: 20 + starts.length,
      exitCode: null,
      signalCode: null,
      launches: [],
      kill() {
        setImmediate(() => {
          this.exitCode = 1;
          this.emit('exit', 1);
        });
        return true;
      },
      send(message) {
        this.launches.push(message);
      },
    });
    starts.push(host);
    setImmediate(() =>
      host.emit(
        'message',
        reason
          ? { type: 'failed', reason }
          : {
              type: 'ready',
              path: 'unused-owner-record.json',
              record: {
                v: 1,
                jobName: 'Local\\ClowderProviderJob-test',
                apiPid: host.pid,
                helperPid: 42,
                sessionId: 1,
                createdAt: 1,
                controller: { pid: process.pid, createdAt: '2026-11-27T10:00:00.0000000Z' },
              },
            },
      ),
    );
    return host;
  };
  return { spawnHost, starts, spawns };
}

test('the surrogate provider Host never inherits the Host Node permission fence', async () => {
  const previous = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS =
    '--require="C:/uat/isolate-real.cjs" --permission --allow-addons --allow-child-process --allow-inspector --allow-worker';
  const { spawnHost, spawns } = startupFixture([null]);
  try {
    const ready = await prepareWindowsProviderHost({ spawnHost });
    assert.equal(ready.job.apiPid, 20);
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].command, process.execPath);
    assert.equal(
      spawns[0].options.env.NODE_OPTIONS,
      '--require="C:/uat/isolate-real.cjs"',
      'the surrogate Host must not re-enter the API permission fence or print SecurityWarnings',
    );
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
  }
});

test('a Windows Job helper timeout is retried once with a fresh, separately owned Host', async () => {
  const { spawnHost, starts } = startupFixture(['JOB_FAILED_TIMEOUT:stage=target_identity', null]);
  const ready = await prepareWindowsProviderHost({ spawnHost });

  assert.equal(starts.length, 2);
  assert.equal(ready.job.apiPid, starts[1].pid);
  ready.launch({ command: 'provider', args: [] });
  assert.equal(starts[0].launches.length, 0);
  assert.equal(starts[1].launches.length, 1);
});

test('a cold Host missing its overall readiness deadline is replaced only after exit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { spawnHost, starts } = startupFixture([null, null]);
  const pending = prepareWindowsProviderHost({ spawnHost });
  starts[0].removeAllListeners('message');
  t.mock.timers.tick(20_000);
  const ready = await pending;
  assert.equal(starts.length, 2);
  assert.equal(starts[0].exitCode, 1);
  assert.equal(starts[0].launches.length, 0);
  assert.equal(ready.job.apiPid, starts[1].pid);
});

test('six concurrent providers bound cold ownership setup and release slots on startup failure', async () => {
  const fixtures = Array.from({ length: 6 }, (_, index) =>
    startupFixture(index === 0 ? ['JOB_FAILED_NOT_OUR_PROCESS'] : [null]),
  );
  let preparing = 0;
  let peak = 0;
  const results = await Promise.allSettled(
    fixtures.map(({ spawnHost }) =>
      prepareWindowsProviderHost({
        spawnHost(...args) {
          const host = spawnHost(...args);
          peak = Math.max(peak, ++preparing);
          host.once('message', () => preparing--);
          return host;
        },
      }),
    ),
  );
  assert.equal(peak, 2, 'only ownership handshakes share the cold-start limit');
  assert.equal(preparing, 0);
  assert.equal(results[0].status, 'rejected');
  assert.match(results[0].reason.message, /JOB_FAILED_NOT_OUR_PROCESS/);
  assert.ok(results.slice(1).every(({ status }) => status === 'fulfilled'));
});

test('a second timeout fails preparation without starting a provider or a third Host', async () => {
  const { spawnHost, starts } = startupFixture(['JOB_FAILED_TIMEOUT', 'JOB_FAILED_TIMEOUT:stage=membership']);
  await assert.rejects(prepareWindowsProviderHost({ spawnHost }), /JOB_FAILED_TIMEOUT:stage=membership/);

  assert.equal(starts.length, 2);
  assert.ok(starts.every((host) => host.launches.length === 0));
});

test('a failed Windows ownership check is never retried', async () => {
  const { spawnHost, starts } = startupFixture(['JOB_FAILED_NOT_OUR_PROCESS']);
  await assert.rejects(prepareWindowsProviderHost({ spawnHost }), /JOB_FAILED_NOT_OUR_PROCESS/);

  assert.equal(starts.length, 1);
  assert.equal(starts[0].launches.length, 0);
});

test('the shared adapter keeps the API alive when the provider Host pipe closes during a write', async () => {
  const { spawnHost, starts } = startupFixture([null]);
  const stdin = new Writable({
    write(_chunk, _encoding, done) {
      done(Object.assign(new Error('fixture provider Host stdin closed'), { code: 'EPIPE' }));
    },
  });
  const stdinClosed = new Promise((resolve) => stdin.once('close', resolve));
  const ready = await prepareWindowsProviderHost({
    spawnHost: () =>
      Object.assign(spawnHost(), {
        stdin,
        stdout: Readable.from([]),
        stderr: Readable.from([]),
      }),
  });
  const child = launchPlatformAgentAdapterProcess(ready, { command: 'fixture', args: [] });
  await assert.rejects(child.write(Buffer.from('{}\n')), { code: 'EPIPE' });
  await stdinClosed;
  starts[0].emit('exit', 65, null);
  assert.deepEqual(await child.exit[Symbol.asyncIterator]().next(), {
    done: false,
    value: { code: 65, signal: null },
  });
});
