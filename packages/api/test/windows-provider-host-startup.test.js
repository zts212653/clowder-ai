import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { launchPlatformAgentAdapterProcess } from '../dist/domains/plugin/declared/agent-adapter/launch/agent-adapter-platform-process.js';
import { prepareWindowsProviderHost } from '../dist/utils/windows-provider-host.js';

const isWindows = process.platform === 'win32';
const DIST_DIR = fileURLToPath(new URL('../dist/', import.meta.url));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function killOwned(pid) {
  if (!pid || !alive(pid)) return;
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } catch {
    // Already gone.
  }
}

/**
 * A real host with a deliberately unloadable interop: copying the built output and corrupting the
 * precompiled assembly makes adoption fail with INTEROP_LOAD_FAILURE, the exact #DEF-002 route into
 * degraded mode. No production test hook is added for it.
 */
function degradedHostFixture(t) {
  // Inside the package so the copied utils still resolve this package's node_modules.
  const root = mkdtempSync(join(process.cwd(), '.tmp-degraded-host-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dist = join(root, 'dist');
  cpSync(DIST_DIR, dist, { recursive: true });
  mkdirSync(join(dist, 'native'), { recursive: true });
  writeFileSync(join(dist, 'native', 'ClowderJobInterop.dll'), 'not a managed assembly');
  return { root, hostScript: join(dist, 'utils', 'windows-provider-host.js'), dataDir: join(root, 'data') };
}

/** Point the seam at the copied host, and keep the real ChildProcess so its exit is observable. */
function copiedHostSpawn(hostScript) {
  let child;
  return {
    spawnHost: (command, args, options) => {
      child = spawn(command, [hostScript, ...args.slice(1)], options);
      return child;
    },
    child: () => child,
  };
}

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

test('a degraded host close() reaps the provider it launched', { skip: !isWindows, timeout: 60_000 }, async (t) => {
  const { root, hostScript, dataDir } = degradedHostFixture(t);
  const providerPidFile = join(root, 'provider.pid');
  const provider = join(root, 'provider.cjs');
  writeFileSync(
    provider,
    [
      "const fs = require('node:fs');",
      `fs.writeFileSync(${JSON.stringify(providerPidFile)}, String(process.pid));`,
      'setInterval(() => {}, 1000);',
    ].join('\n'),
  );
  const { spawnHost, child } = copiedHostSpawn(hostScript);
  const host = await prepareWindowsProviderHost({ dataDir, spawnHost });
  let providerPid;
  t.after(() => {
    killOwned(providerPid);
    killOwned(child()?.pid);
  });
  assert.equal(host.job, undefined, 'the unloadable interop must degrade, not fail, the host');
  assert.match(host.degradedReason ?? '', /JOB_FAILED_INTEROP/);

  host.launch({ command: process.execPath, args: [provider], env: { ...process.env } });
  providerPid = Number(
    await waitFor(() => existsSync(providerPidFile) && readFileSync(providerPidFile, 'utf8'), 15_000, 'provider pid'),
  );
  assert.equal(alive(providerPid), true);

  const evidence = await host.close();
  assert.equal(evidence.verdict, 'absent');
  assert.match(evidence.reason, /windows_provider_job_unavailable/);
  await waitFor(() => !alive(providerPid), 5_000, 'provider reaped by the degraded host');
});

test(
  'a degraded host exits 65 when hold-cwd cannot enter the directory',
  { skip: !isWindows, timeout: 60_000 },
  async (t) => {
    const { root, hostScript, dataDir } = degradedHostFixture(t);
    const { spawnHost, child } = copiedHostSpawn(hostScript);
    const host = await prepareWindowsProviderHost({ dataDir, spawnHost });
    t.after(() => killOwned(child()?.pid));
    assert.equal(host.job, undefined);
    const controller = new AbortController();
    const exit = once(child(), 'exit');
    const holding = host
      .holdWorkingDirectory({ path: join(root, 'missing-directory'), volume: '0', file: '0' }, controller.signal)
      .catch(() => undefined);
    const [code] = await exit;
    controller.abort();
    await holding;
    assert.equal(code, 65);
  },
);
