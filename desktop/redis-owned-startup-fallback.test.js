// Regression coverage for the ownership fallback used when a Redis build cannot report the
// --syslog-ident startup marker (e.g. legacy 5.x): our own freshly spawned child must stay
// running, while a pre-existing / foreign listener must still be refused with distinct copy.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { PROBE_DISPOSITIONS, probeRedisOwnership } = require('./redis-listener-ownership');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-redis-owned-'));
process.env.LOCALAPPDATA = root;
process.env.USERPROFILE = root;
process.env.HOME = root;
delete process.env.CAT_CAFE_DESKTOP_INSTANCE_ROOT;
const ServiceManager = require('./service-manager');

after(() => fs.rmSync(root, { recursive: true, force: true }));

const platformSeg = process.platform === 'win32' ? 'windows' : `darwin-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;
const exeSuffix = process.platform === 'win32' ? '.exe' : '';
const redisDataDir = path.join(root, 'ours', 'data', 'redis');
fs.mkdirSync(redisDataDir, { recursive: true });
fs.mkdirSync(path.join(root, '.cat-cafe', 'redis', platformSeg), { recursive: true });
fs.writeFileSync(path.join(root, '.cat-cafe', 'redis', platformSeg, `redis-server${exeSuffix}`), 'fixture');

// A legacy-style RESP listener: it answers PING and CONFIG GET dir, but rejects the
// --syslog-ident parameter (and can be told to ignore CONFIG entirely so the probe times out).
const fakeRedisScript = String.raw`
const fs = require('node:fs');
const net = require('node:net');
const port = Number(process.env.FIXTURE_REDIS_PORT);
const dir = process.env.FIXTURE_REDIS_DIR;
const behavior = process.env.FIXTURE_REDIS_BEHAVIOR;
const server = net.createServer((socket) => {
  socket.on('data', (chunk) => {
    const command = chunk.toString().replace(/\r\n$/, '');
    if (behavior === 'no-config' && command.startsWith('CONFIG')) return;
    if (command === 'PING') return socket.write('+PONG\r\n');
    if (command === 'CONFIG GET dir')
      return socket.write('*2\r\n$3\r\ndir\r\n$' + Buffer.byteLength(dir) + '\r\n' + dir + '\r\n');
    if (command === 'CONFIG GET syslog-ident')
      return socket.write(
        behavior === 'empty-syslog'
          ? '*0\r\n'
          : '-ERR Unsupported CONFIG parameter: syslog-ident\r\n',
      );
    if (command === 'SHUTDOWN SAVE') {
      fs.writeFileSync(process.env.FIXTURE_REDIS_LOG, 'SHUTDOWN SAVE');
      socket.end();
      setTimeout(() => process.exit(0), 20);
    }
  });
});
server.listen(port, '127.0.0.1');
`;

async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function fakeRedisProcess(t, { port, dir, behavior = 'legacy' }) {
  const child = spawn(process.execPath, ['-e', fakeRedisScript], {
    env: {
      ...process.env,
      FIXTURE_REDIS_PORT: String(port),
      FIXTURE_REDIS_DIR: dir,
      FIXTURE_REDIS_BEHAVIOR: behavior,
      FIXTURE_REDIS_LOG: path.join(root, 'unused-shutdown.log'),
    },
    stdio: ['ignore', 'ignore', 'inherit'],
    windowsHide: true,
  });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  });
  await waitForPort(port);
  return child;
}

async function waitForPort(port, deadlineMs = 5_000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const open = await new Promise((resolve) => {
      const socket = net.createConnection({ port, host: '127.0.0.1' });
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    });
    if (open) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`fixture listener did not open port ${port}`);
}

function managerFor(options = {}) {
  const manager = new ServiceManager(root, { frontendPort: 1, apiPort: 2, redisPort: options.redisPort ?? 3 });
  manager._getUserDataDir = () => path.join(root, 'ours');
  manager._testRedisBinary = () => true;
  manager._commandExists = async () => false;
  return manager;
}

/**
 * Drive the real `_startRedis` spawn path with a child process that behaves like an old
 * Redis build. `_isPortOpen` answers "closed" until the child exists so the pre-existing
 * listener branch is skipped without touching the readiness wait.
 */
async function startRedisWithFakeChild(t, { behavior, shutdownLog = path.join(root, 'shutdown.log') }) {
  const redisPort = await freePort();
  const manager = managerFor({ redisPort });
  let spawned = false;
  manager._isPortOpen = async () => spawned;
  manager._startProcess = (name) => {
    const child = spawn(process.execPath, ['-e', fakeRedisScript], {
      env: {
        ...process.env,
        FIXTURE_REDIS_PORT: String(redisPort),
        FIXTURE_REDIS_DIR: redisDataDir,
        FIXTURE_REDIS_BEHAVIOR: behavior,
        FIXTURE_REDIS_LOG: shutdownLog,
      },
      stdio: ['ignore', 'ignore', 'inherit'],
      windowsHide: true,
    });
    spawned = true;
    manager.procs[name] = child;
  };
  t.after(async () => {
    const child = manager.procs.redis;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  });
  await manager._startRedis(path.join(root, 'ours'));
  return { manager, child: manager.procs.redis, redisPort, shutdownLog };
}

test('probe: an old build without syslog-ident is attributed to our spawned child by PID evidence', async (t) => {
  const port = await freePort();
  await fakeRedisProcess(t, { port, dir: redisDataDir });
  const result = await probeRedisOwnership(port, redisDataDir, undefined, 'clowder-fixture', undefined, {
    ownedChildPid: 4321,
    loadingAttempts: 1,
    verifyListenerOwnership: async () => 'owned',
  });
  assert.equal(result.disposition, PROBE_DISPOSITIONS.OWNED);
});

test('probe: a capability-limited probe never claims an external owner when our child is alive', async (t) => {
  for (const evidence of ['owned', 'inconclusive']) {
    const port = await freePort();
    await fakeRedisProcess(t, { port, dir: redisDataDir });
    const result = await probeRedisOwnership(port, redisDataDir, undefined, 'clowder-fixture', undefined, {
      ownedChildPid: 4321,
      loadingAttempts: 1,
      verifyListenerOwnership: async () => evidence,
    });
    // A listener that already proved it uses our data directory is `owned`; without that
    // proof the live child is still kept as `owned-unverified`. Neither is `external`.
    assert.ok(
      [PROBE_DISPOSITIONS.OWNED, PROBE_DISPOSITIONS.OWNED_UNVERIFIED].includes(result.disposition),
      `${evidence}: ${result.disposition}`,
    );
  }
});

test('probe: a slowing directory read plus a live child yields owned-unverified, not external', async (t) => {
  const port = await freePort();
  await fakeRedisProcess(t, { port, dir: redisDataDir, behavior: 'no-config' });
  const result = await probeRedisOwnership(port, redisDataDir, undefined, 'clowder-fixture', undefined, {
    ownedChildPid: 4321,
    loadingAttempts: 1,
    verifyListenerOwnership: async () => 'inconclusive',
  });
  assert.equal(result.disposition, PROBE_DISPOSITIONS.OWNED_UNVERIFIED);
  assert.equal(result.reason, 'probe-timeout');
});

test('probe: an empty syslog-ident reply still attributes the listener through dir + PID', async (t) => {
  const port = await freePort();
  await fakeRedisProcess(t, { port, dir: redisDataDir, behavior: 'empty-syslog' });
  const result = await probeRedisOwnership(port, redisDataDir, undefined, 'clowder-fixture', undefined, {
    ownedChildPid: 4321,
    loadingAttempts: 1,
    verifyListenerOwnership: async () => 'owned',
  });
  assert.equal(result.disposition, PROBE_DISPOSITIONS.OWNED);
});

test('probe: a positive PID mismatch stays probe-limited and is never treated as owned', async (t) => {
  const port = await freePort();
  await fakeRedisProcess(t, { port, dir: redisDataDir, behavior: 'no-config' });
  const result = await probeRedisOwnership(port, redisDataDir, undefined, 'clowder-fixture', undefined, {
    ownedChildPid: 4321,
    loadingAttempts: 1,
    verifyListenerOwnership: async () => 'foreign',
  });
  assert.equal(result.disposition, PROBE_DISPOSITIONS.LIMITED);
  assert.equal(result.reason, 'listener-not-spawned-child');
});

test('probe: a pre-existing capability-limited listener without our child is probe-limited', async (t) => {
  const port = await freePort();
  await fakeRedisProcess(t, { port, dir: redisDataDir, behavior: 'no-config' });
  const result = await probeRedisOwnership(port, redisDataDir, undefined, undefined, undefined, {
    loadingAttempts: 1,
  });
  assert.equal(result.disposition, PROBE_DISPOSITIONS.LIMITED);
});

test('probe: a listener serving another data directory is definitively external', async (t) => {
  const port = await freePort();
  const other = path.join(root, 'previous', 'data', 'redis');
  fs.mkdirSync(other, { recursive: true });
  await fakeRedisProcess(t, { port, dir: other });
  const result = await probeRedisOwnership(port, redisDataDir, undefined, 'clowder-fixture', undefined, {
    ownedChildPid: 4321,
    loadingAttempts: 1,
    verifyListenerOwnership: async () => 'owned',
  });
  assert.equal(result.disposition, PROBE_DISPOSITIONS.EXTERNAL);
});

test('_checkRedisListener: probe-limited and loading report a distinct code and never claim an occupant', async () => {
  const forbidden = [/无法确认占用方/, /端口被占/, /被其他程序占用/];
  for (const [probe, disposition, expectedReason] of [
    [{ disposition: 'probe-limited', reason: 'probe-timeout' }, 'probe-limited', 'probe-timeout'],
    [{ disposition: 'loading' }, 'loading', 'loading'],
  ]) {
    const manager = managerFor();
    manager._probeRedisListener = async () => probe;
    const error = await manager._checkRedisListener(9999, redisDataDir).then(
      () => assert.fail('an inconclusive probe must fail closed'),
      (failure) => failure,
    );
    assert.equal(error.code, 'REDIS_OWNERSHIP_UNVERIFIED');
    assert.equal(error.failedService, 'redis');
    assert.equal(error.disposition, disposition);
    assert.equal(error.reason, expectedReason);
    assert.equal(error.conflictingPorts, undefined, 'never offer automatic port replacement');
    assert.match(error.message, /归属探测/);
    for (const pattern of forbidden) assert.doesNotMatch(error.message, pattern);
  }
});

test('_checkRedisListener: a definitive external owner keeps the existing conflict behavior', async () => {
  const manager = managerFor();
  manager._probeRedisListener = async () => 'external';
  await assert.rejects(manager._checkRedisListener(9999, redisDataDir), (error) => {
    assert.equal(error.conflictingPorts, undefined);
    assert.match(error.message, /另一个数据目录/);
    return true;
  });

  const isolated = managerFor();
  isolated._probeRedisListener = async () => 'external';
  process.env.CAT_CAFE_DESKTOP_INSTANCE_ROOT = path.join(root, 'ours');
  process.env.REDIS_PORT = '9999';
  process.env.API_SERVER_PORT = '3102';
  process.env.FRONTEND_PORT = '5102';
  try {
    await assert.rejects(isolated._checkRedisListener(9999, redisDataDir), (error) => {
      assert.equal(error.code, 'DESKTOP_PORT_CONFLICT');
      assert.deepEqual(error.conflictingPorts, ['redisPort']);
      return true;
    });
  } finally {
    delete process.env.CAT_CAFE_DESKTOP_INSTANCE_ROOT;
    delete process.env.REDIS_PORT;
    delete process.env.API_SERVER_PORT;
    delete process.env.FRONTEND_PORT;
  }
});

test('_checkRedisListener: owned-unverified keeps our live child instead of failing startup', async () => {
  const manager = managerFor();
  manager.procs.redis = { pid: 4321, killed: false, exitCode: null, signalCode: null };
  manager._probeRedisListener = async () => ({ disposition: 'owned-unverified', reason: 'probe-timeout' });
  await manager._checkRedisListener(9999, redisDataDir);
  assert.equal(manager.procs.redis.pid, 4321);
});

test('_startRedis: an old build that cannot report syslog-ident still starts and keeps our child', async (t) => {
  const { manager, child } = await startRedisWithFakeChild(t, { behavior: 'legacy' });
  assert.ok(child?.pid, 'the spawned child must stay owned after startup');
  assert.equal(child.exitCode, null);
  assert.equal(manager.procs.redis, child);
  assert.equal(manager.memoryMode, false);
});

test('_startRedis: a probe timeout with a live owned child is not fatal and keeps the child', async (t) => {
  const { manager, child } = await startRedisWithFakeChild(t, { behavior: 'no-config' });
  assert.ok(child?.pid);
  assert.equal(child.exitCode, null);
  assert.equal(manager.procs.redis, child);
});

test('_startRedis: a pre-existing capability-limited listener fails with REDIS_OWNERSHIP_UNVERIFIED', async (t) => {
  const port = await freePort();
  await fakeRedisProcess(t, { port, dir: redisDataDir, behavior: 'no-config' });
  const manager = managerFor({ redisPort: port });
  manager._isPortOpen = async () => true;
  manager._startProcess = () => assert.fail('a pre-existing listener must never be replaced by a spawn');
  const error = await manager._startRedis(path.join(root, 'ours')).then(
    () => assert.fail('an inconclusive pre-existing listener must fail closed'),
    (failure) => failure,
  );
  assert.equal(error.code, 'REDIS_OWNERSHIP_UNVERIFIED');
  assert.equal(error.conflictingPorts, undefined);
  assert.doesNotMatch(error.message, /无法确认占用方|端口被占|被其他程序占用/);
});

test('graceful stop: the owned child is stopped via the dir + PID fallback when syslog-ident is unsupported', async (t) => {
  const shutdownLog = path.join(root, 'shutdown-fallback.log');
  const { manager, child } = await startRedisWithFakeChild(t, { behavior: 'legacy', shutdownLog });
  assert.ok(child?.pid);
  const stopped = await manager.stopAll({ graceful: true, verifyExit: true });
  assert.equal(stopped, true);
  assert.equal(fs.readFileSync(shutdownLog, 'utf8'), 'SHUTDOWN SAVE');
  assert.deepEqual(manager.procs, {});
});
