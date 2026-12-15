const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { test, after } = require('node:test');
const {
  prepareRedisAofLayout,
  probeRedisListener,
  waitForRedisReady,
  windowsRedisListenerPid,
} = require('./redis-listener-ownership');
const { recoverPortArguments, withRecoveryPorts } = require('./startup-port-recovery');
const { createNativeStartupRecovery } = require('./startup-state');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-redis-owner-'));
const other = path.join(root, 'external project');
const own = path.join(root, 'ours', 'data', 'redis');
fs.mkdirSync(own, { recursive: true });
fs.mkdirSync(other);
process.env.LOCALAPPDATA = root;
process.env.USERPROFILE = root;
process.env.HOME = root;
delete process.env.CAT_CAFE_DESKTOP_INSTANCE_ROOT;
const ServiceManager = require('./service-manager');
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('Windows TCP table attests only one matching loopback listener PID', () => {
  const table = [
    '  TCP    127.0.0.1:6399      0.0.0.0:0         LISTENING      71',
    '  TCP    [::]:6399          [::]:0            LISTENING      71',
    '  TCP    127.0.0.1:6399      127.0.0.1:50000   ESTABLISHED    72',
    '  TCP    127.0.0.1:16399     0.0.0.0:0         LISTENING      73',
    '  TCP    192.0.2.1:6399      0.0.0.0:0         LISTENING      74',
    '  UDP    0.0.0.0:6399        *:*                              75',
  ].join('\r\n');
  assert.equal(windowsRedisListenerPid(table, 6399), '71');
  assert.equal(windowsRedisListenerPid(table, 6400), undefined);
  assert.equal(
    windowsRedisListenerPid(`${table}\r\n  TCP    0.0.0.0:6399    0.0.0.0:0   LISTENING   76`, 6399),
    undefined,
  );
});

test('a listener that becomes ready after a failed spawn still needs ownership verification', async () => {
  const manager = new ServiceManager(root, { frontendPort: 1, apiPort: 2, redisPort: 3 });
  manager._isPortOpen = async () => false;
  manager._commandExists = async () => true;
  manager._startProcess = () => {};
  manager._waitForPortWithFallback = async () => true;
  manager._probeRedisListener = async () => 'external';
  await assert.rejects(manager._startRedis(path.join(root, 'ours')), (error) => {
    assert.equal(error.failedService, 'redis');
    assert.equal(error.conflictingPorts, undefined);
    return true;
  });
});

test('a freshly spawned live Redis child is accepted without an ownership probe', async (t) => {
  const base = fs.mkdtempSync(path.join(root, 'spawned-'));
  fs.mkdirSync(path.join(base, 'data'), { recursive: true });
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const manager = new ServiceManager(root, { frontendPort: 1, apiPort: 2, redisPort: 6399 });
  const fakeChild = { pid: 43210, exitCode: null, signalCode: null, killed: false };
  let probes = 0;
  manager._isPortOpen = async () => false;
  manager._commandExists = async () => true;
  manager._probeRedisListener = async () => {
    probes += 1;
    return 'external';
  };
  manager._startProcess = () => {
    manager.procs.redis = fakeChild;
  };
  manager._waitForPortWithFallback = async () => true;
  manager._waitForRedisReady = async () => ({
    ready: true,
    reason: 'ready',
    attempts: 1,
    loadingSeen: false,
    elapsedMs: 1,
  });
  await manager._startRedis(base);
  assert.equal(probes, 0, 'the just-spawned child must not be probed as an external listener');
  assert.equal(manager.procs.redis, fakeChild);
});

test('probe capability missing fails with a distinct message and does not claim or stop the listener', async () => {
  const manager = new ServiceManager(root, { frontendPort: 1, apiPort: 2, redisPort: 6399 });
  manager._isPortOpen = async () => true;
  manager._probeRedisListener = async () => 'probe-unavailable';
  const events = [];
  manager.onStartupService = (...args) => events.push(args);
  await assert.rejects(manager._startRedis(path.join(root, 'ours')), (error) => {
    assert.equal(error.failedService, 'redis');
    assert.equal(error.conflictingPorts, undefined);
    assert.match(error.message, /CONFIG GET dir|探测/);
    assert.match(error.message, /未停止/);
    assert.doesNotMatch(error.message, /无法确认占用方/);
    return true;
  });
  assert.equal(manager.procs.redis, undefined);
  assert.equal(events.at(-1)[0], 'Redis');
  assert.equal(events.at(-1)[1], 'failed');
  assert.match(events.at(-1)[2], /CONFIG GET dir|探测/);
  assert.doesNotMatch(events.at(-1)[2], /无法确认占用方/);
});

for (const [kind, dir, expected, explicitRoot] of [
  ['PONG external on a legacy profile', other, 'preserve'],
  ['PONG external on an explicitly isolated copy', other, 'move', true],
  ['PONG same directory', own, 'block'],
  ['PONG without a known directory', undefined, 'block'],
  ['HTTP listener on a legacy profile', undefined, 'move'],
  ['protected unverifiable', undefined, 'block'],
  ['protected external startup directory on an isolated copy', other, 'move', true],
  ['protected same directory', own, 'block'],
]) {
  test(kind + ' never accepts the occupied endpoint for business writes', async (t) => {
    const commands = [];
    const server = net.createServer((socket) =>
      socket.on('data', (chunk) => {
        const cmd = chunk.toString().trim();
        commands.push(cmd);
        if (cmd === 'PING') {
          if (kind.startsWith('HTTP')) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
          else socket.write(kind.startsWith('PONG') ? '+PONG\r\n' : '-NOAUTH Authentication required.\r\n');
        } else if (cmd === 'CONFIG GET dir') {
          socket.write('*2\r\n$3\r\ndir\r\n$' + Buffer.byteLength(dir || '') + '\r\n' + (dir || '') + '\r\n');
        }
      }),
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const runtime = { apiPort: 3102, frontendPort: 5102, redisPort: server.address().port };
    if (explicitRoot) {
      process.env.CAT_CAFE_DESKTOP_INSTANCE_ROOT = path.join(root, 'ours');
      process.env.API_SERVER_PORT = String(runtime.apiPort);
      process.env.FRONTEND_PORT = String(runtime.frontendPort);
      process.env.REDIS_PORT = String(runtime.redisPort);
      t.after(() => {
        delete process.env.CAT_CAFE_DESKTOP_INSTANCE_ROOT;
      });
    }
    const manager = new ServiceManager(root, runtime);
    manager._protectedRedisDirectory = async () => dir;
    assert.ok(await manager._isPortOpen(manager.redisPort));
    const result = manager._startRedis(path.join(root, 'ours'));
    await assert.rejects(result, (error) =>
      expected === 'move'
        ? error.conflictingPorts?.[0] === 'redisPort'
        : !error.conflictingPorts && /数据目录|归属/.test(error.message),
    );
    if (expected === 'preserve') {
      const error = await result.catch((failure) => failure);
      const userDataRoot = path.join(root, 'ours');
      const recovery = createNativeStartupRecovery({
        app: { relaunch: () => assert.fail('must not switch databases'), exit: () => assert.fail('unexpected exit') },
        dialog: {
          async showMessageBox({ detail, cancelId }) {
            assert.match(detail, /历史/);
            return { response: cancelId };
          },
        },
        runtime,
        userDataRoot,
      });
      assert.equal(await recovery.showFailure(error.message, error, true), 'quit');
      assert.deepEqual(fs.readdirSync(own), []);

      // An already redirected launch must not bypass the legacy endpoint either.
      const args = await recoverPortArguments(runtime, ['redisPort'], []);
      const redirected = new ServiceManager(root, withRecoveryPorts(runtime, args));
      redirected._startProcess = () => assert.fail('must not start against an empty directory');
      await assert.rejects(redirected._startRedis(userDataRoot), /历史/);
    }
    assert.equal(manager.memoryMode, false);
    assert.deepEqual(manager.procs, {});
    assert.ok(commands.every((command) => command === 'PING' || command === 'CONFIG GET dir'));
  });
}

function redisStub(handler) {
  let hits = 0;
  const server = net.createServer((socket) => {
    hits += 1;
    socket.on('data', () => handler(socket, hits));
  });
  return {
    server,
    async listen() {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      return server.address().port;
    },
    close: () => server.close(),
  };
}

test('waitForRedisReady retries a delayed -LOADING reply until +PONG', async (t) => {
  let loadingPings = 0;
  const stub = redisStub((socket, hit) => {
    if (hit <= 2) {
      loadingPings += 1;
      socket.write('-LOADING Redis is loading the dataset in memory\r\n');
    } else socket.write('+PONG\r\n');
  });
  t.after(() => stub.close());
  const port = await stub.listen();
  const result = await waitForRedisReady(port, {
    deadlineMs: 3_000,
    attemptTimeoutMs: 300,
    retryDelayMs: 20,
    onLoading: () => {},
  });
  assert.equal(result.ready, true);
  assert.equal(result.loadingSeen, true);
  assert.equal(loadingPings, 2);
});

test('waitForRedisReady retries a silent timeout while the child is alive (path B)', async (t) => {
  const sockets = [];
  const stub = redisStub((socket, hit) => {
    if (hit === 1) sockets.push(socket);
    else socket.write('+PONG\r\n');
  });
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    stub.close();
  });
  const port = await stub.listen();
  const result = await waitForRedisReady(port, {
    deadlineMs: 3_000,
    attemptTimeoutMs: 150,
    retryDelayMs: 20,
    isChildExited: () => false,
  });
  assert.equal(result.ready, true);
  assert.ok(result.attempts >= 2);
});

test('waitForRedisReady fails closed at the deadline while -LOADING persists', async (t) => {
  const stub = redisStub((socket) => socket.write('-LOADING still loading\r\n'));
  t.after(() => stub.close());
  const port = await stub.listen();
  const result = await waitForRedisReady(port, {
    deadlineMs: 250,
    attemptTimeoutMs: 80,
    retryDelayMs: 20,
  });
  assert.equal(result.ready, false);
  assert.equal(result.reason, 'timeout');
  assert.equal(result.loadingSeen, true);
});

test('waitForRedisReady fails fast once the spawned child has exited', async (t) => {
  const stub = redisStub((socket) => socket.destroy());
  t.after(() => stub.close());
  const port = await stub.listen();
  const startedAt = Date.now();
  const result = await waitForRedisReady(port, {
    deadlineMs: 5_000,
    attemptTimeoutMs: 100,
    retryDelayMs: 20,
    isChildExited: () => true,
  });
  assert.equal(result.ready, false);
  assert.equal(result.reason, 'child_exited');
  assert.ok(Date.now() - startedAt < 1_000);
});

test('waitForRedisReady stops immediately on -NOAUTH / HTTP protocol refusals', async (t) => {
  const auth = redisStub((socket) => socket.write('-NOAUTH Authentication required.\r\n'));
  const http = redisStub((socket) => socket.write('HTTP/1.1 400 Bad Request\r\n\r\n'));
  t.after(() => {
    auth.close();
    http.close();
  });
  const authResult = await waitForRedisReady(await auth.listen(), {
    deadlineMs: 2_000,
    attemptTimeoutMs: 200,
    retryDelayMs: 20,
  });
  assert.equal(authResult.ready, false);
  assert.equal(authResult.reason, 'protected');
  assert.equal(authResult.attempts, 1);
  const httpResult = await waitForRedisReady(await http.listen(), {
    deadlineMs: 2_000,
    attemptTimeoutMs: 200,
    retryDelayMs: 20,
  });
  assert.equal(httpResult.ready, false);
  assert.equal(httpResult.reason, 'other');
  assert.equal(httpResult.attempts, 1);
});

test('waitForRedisReady honors AbortSignal during a silent cold load', async (t) => {
  const sockets = [];
  const stub = redisStub((socket) => sockets.push(socket));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    stub.close();
  });
  const port = await stub.listen();
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 80);
  const startedAt = Date.now();
  const result = await waitForRedisReady(port, {
    deadlineMs: 5_000,
    attemptTimeoutMs: 1_000,
    retryDelayMs: 20,
    signal: controller.signal,
  });
  assert.equal(result.ready, false);
  assert.equal(result.reason, 'aborted');
  assert.ok(Date.now() - startedAt < 1_000);
});

test('probeRedisListener retries -LOADING briefly and reports loading when it persists', async (t) => {
  const stub = redisStub((socket) => socket.write('-LOADING loading\r\n'));
  t.after(() => stub.close());
  const port = await stub.listen();
  const kind = await probeRedisListener(port, own, undefined, 'id', undefined, {
    loadingAttempts: 2,
    loadingRetryDelayMs: 20,
  });
  assert.equal(kind, 'loading');
});

test('probeRedisListener reports missing CONFIG GET dir capability as probe-unavailable', async (t) => {
  for (const dirReply of ["-ERR unknown command 'CONFIG'\r\n", '*0\r\n']) {
    const commands = [];
    const server = net.createServer((socket) =>
      socket.on('data', (chunk) => {
        const command = chunk.toString().trim();
        commands.push(command);
        if (command === 'PING') socket.write('+PONG\r\n');
        else if (command === 'CONFIG GET dir') socket.write(dirReply);
      }),
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const kind = await probeRedisListener(server.address().port, own, undefined, 'clowder-owned', undefined, {
      loadingAttempts: 1,
    });
    assert.equal(kind, 'probe-unavailable');
    assert.deepEqual(commands, ['PING', 'CONFIG GET dir']);
  }
});

test('probeRedisListener degrades missing, empty or different syslog-ident after a same-dir match', async (t) => {
  for (const identReply of [
    "-ERR unknown command 'CONFIG'\r\n",
    '*0\r\n',
    '*2\r\n$12\r\nsyslog-ident\r\n$0\r\n\r\n',
    '*2\r\n$12\r\nsyslog-ident\r\n$7\r\notherid\r\n',
  ]) {
    const commands = [];
    const server = net.createServer((socket) =>
      socket.on('data', (chunk) => {
        const command = chunk.toString().trim();
        commands.push(command);
        if (command === 'PING') socket.write('+PONG\r\n');
        else if (command === 'CONFIG GET dir') {
          const dir = own;
          socket.write('*2\r\n$3\r\ndir\r\n$' + Buffer.byteLength(dir) + '\r\n' + dir + '\r\n');
        } else if (command === 'CONFIG GET syslog-ident') socket.write(identReply);
      }),
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const kind = await probeRedisListener(server.address().port, own, undefined, 'clowder-owned', undefined, {
      loadingAttempts: 1,
    });
    assert.equal(kind, 'same', JSON.stringify(identReply));
    assert.deepEqual(commands, ['PING', 'CONFIG GET dir', 'CONFIG GET syslog-ident']);
  }
});

test('probeRedisListener reports owned only when the syslog-ident marker matches the startup id', async (t) => {
  const commands = [];
  const server = net.createServer((socket) =>
    socket.on('data', (chunk) => {
      const command = chunk.toString().trim();
      commands.push(command);
      if (command === 'PING') socket.write('+PONG\r\n');
      else if (command === 'CONFIG GET dir') {
        const dir = own;
        socket.write('*2\r\n$3\r\ndir\r\n$' + Buffer.byteLength(dir) + '\r\n' + dir + '\r\n');
      } else if (command === 'CONFIG GET syslog-ident') {
        const id = 'clowder-owned';
        socket.write('*2\r\n$12\r\nsyslog-ident\r\n$' + id.length + '\r\n' + id + '\r\n');
      }
    }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const kind = await probeRedisListener(server.address().port, own, undefined, 'clowder-owned', undefined, {
    loadingAttempts: 1,
  });
  assert.equal(kind, 'owned');
  assert.deepEqual(commands, ['PING', 'CONFIG GET dir', 'CONFIG GET syslog-ident']);
});

test('P98 AOF layout: legacy root and multipart-only are detected and logged', () => {
  const legacy = path.join(root, 'aof-legacy');
  const multipart = path.join(root, 'aof-multipart');
  fs.mkdirSync(legacy, { recursive: true });
  fs.mkdirSync(path.join(multipart, 'appendonlydir'), { recursive: true });
  fs.writeFileSync(path.join(legacy, 'appendonly.aof'), 'legacy');
  fs.writeFileSync(path.join(multipart, 'appendonlydir', 'appendonly.aof.1.incr.aof'), 'incr');
  const logs = [];
  assert.equal(prepareRedisAofLayout(legacy, { log: (line) => logs.push(line) }).layout, 'legacy-root');
  assert.equal(prepareRedisAofLayout(multipart, { log: (line) => logs.push(line) }).layout, 'multipart');
  assert.ok(logs.some((line) => /layout=legacy-root/.test(line)));
  assert.ok(logs.some((line) => /layout=multipart/.test(line)));
});

test('P98 AOF layout: a root AOF newer than appendonlydir fails closed without touching files', () => {
  const dataDir = path.join(root, 'aof-conflict');
  const dir = path.join(dataDir, 'appendonlydir');
  fs.mkdirSync(dir, { recursive: true });
  const rootFile = path.join(dataDir, 'appendonly.aof');
  const incr = path.join(dir, 'appendonly.aof.1.incr.aof');
  fs.writeFileSync(rootFile, 'newer-root');
  fs.writeFileSync(incr, 'older-dir');
  fs.utimesSync(incr, new Date(1_000_000), new Date(1_000_000));
  fs.utimesSync(dir, new Date(1_000_000), new Date(1_000_000));
  fs.utimesSync(rootFile, new Date(2_000_000), new Date(2_000_000));
  assert.throws(
    () => prepareRedisAofLayout(dataDir),
    (error) => error.code === 'AOF_LAYOUT_CONFLICT',
  );
  assert.equal(fs.readFileSync(rootFile, 'utf8'), 'newer-root');
  assert.equal(fs.readFileSync(incr, 'utf8'), 'older-dir');
});

test('P98 AOF layout: an older root AOF is archived, not deleted, before multipart starts', () => {
  const dataDir = path.join(root, 'aof-archive');
  const dir = path.join(dataDir, 'appendonlydir');
  fs.mkdirSync(dir, { recursive: true });
  const rootFile = path.join(dataDir, 'appendonly.aof');
  const incr = path.join(dir, 'appendonly.aof.1.incr.aof');
  fs.writeFileSync(rootFile, 'stale-root');
  fs.writeFileSync(incr, 'current-dir');
  fs.utimesSync(rootFile, new Date(1_000_000), new Date(1_000_000));
  fs.utimesSync(incr, new Date(3_000_000), new Date(3_000_000));
  fs.utimesSync(dir, new Date(3_000_000), new Date(3_000_000));
  const logs = [];
  const result = prepareRedisAofLayout(dataDir, { log: (line) => logs.push(line), now: 42 });
  assert.equal(result.layout, 'multipart');
  assert.equal(fs.existsSync(rootFile), false);
  assert.equal(fs.readFileSync(result.archivedRoot, 'utf8'), 'stale-root');
  assert.ok(logs.some((line) => /archived-stale-root/.test(line)));
  // Idempotent: the next start sees only the multipart directory.
  assert.equal(prepareRedisAofLayout(dataDir).layout, 'multipart');
});

test('P98 AOF layout: equal timestamps fail closed rather than guessing which history is newer', () => {
  const dataDir = path.join(root, 'aof-equal');
  const dir = path.join(dataDir, 'appendonlydir');
  fs.mkdirSync(dir, { recursive: true });
  const rootFile = path.join(dataDir, 'appendonly.aof');
  const incr = path.join(dir, 'appendonly.aof.1.incr.aof');
  fs.writeFileSync(rootFile, 'root');
  fs.writeFileSync(incr, 'dir');
  fs.utimesSync(rootFile, new Date(2_000_000), new Date(2_000_000));
  fs.utimesSync(incr, new Date(2_000_000), new Date(2_000_000));
  fs.utimesSync(dir, new Date(2_000_000), new Date(2_000_000));
  assert.throws(
    () => prepareRedisAofLayout(dataDir),
    (error) => error.code === 'AOF_LAYOUT_CONFLICT',
  );
  assert.equal(fs.existsSync(rootFile), true);
});
