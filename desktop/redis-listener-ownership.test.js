const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { test, after } = require('node:test');
const {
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
