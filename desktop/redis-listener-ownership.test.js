const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { test, after } = require('node:test');
const {
  classifySpawnedListenerOwnership,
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

test('listener attribution treats the spawned child and its descendants as owned', () => {
  assert.equal(classifySpawnedListenerOwnership(['71'], 71, null), 'owned');
  assert.equal(
    classifySpawnedListenerOwnership(['72'], 71, { chain: ['72', '71', '10'], name: 'redis-server.exe' }),
    'owned',
  );
  assert.equal(
    classifySpawnedListenerOwnership(['72'], 71, { chain: ['72', '10'], name: 'redis-server.exe' }),
    'foreign',
  );
  // A descendant in our tree is still our spawn tree, but a non-Redis executable there is not.
  assert.equal(
    classifySpawnedListenerOwnership(
      ['72'],
      71,
      { chain: ['72', '71'], name: 'node.exe' },
      'C:\\redis\\redis-server.exe',
    ),
    'foreign',
  );
  // Ambiguous or unavailable lookups stay inconclusive instead of guessing an owner.
  assert.equal(classifySpawnedListenerOwnership(['72', '73'], 71, { chain: [] }), 'inconclusive');
  assert.equal(classifySpawnedListenerOwnership(['72'], 71, null), 'inconclusive');
  assert.equal(classifySpawnedListenerOwnership([], 71, { chain: [] }), 'inconclusive');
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

function aofFixture(name, { rootMtime, dirMtime, dirEntries = ['appendonly.aof.1.incr.aof'] } = {}) {
  const dataDir = path.join(root, name);
  fs.mkdirSync(path.join(dataDir, 'appendonlydir'), { recursive: true });
  const rootFile = path.join(dataDir, 'appendonly.aof');
  fs.writeFileSync(rootFile, 'root-bytes');
  for (const entry of dirEntries) fs.writeFileSync(path.join(dataDir, 'appendonlydir', entry), `dir-bytes:${entry}`);
  if (rootMtime !== undefined) fs.utimesSync(rootFile, new Date(rootMtime), new Date(rootMtime));
  if (dirMtime !== undefined) {
    for (const entry of dirEntries)
      fs.utimesSync(path.join(dataDir, 'appendonlydir', entry), new Date(dirMtime), new Date(dirMtime));
    fs.utimesSync(path.join(dataDir, 'appendonlydir'), new Date(dirMtime), new Date(dirMtime));
  }
  return { dataDir, rootFile, multipartDir: path.join(dataDir, 'appendonlydir') };
}

function listFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  const entries = [];
  for (const name of fs.readdirSync(directory)) {
    const full = path.join(directory, name);
    if (fs.statSync(full).isDirectory()) entries.push(...listFiles(full).map((child) => `${name}/${child}`));
    else entries.push(`${name}:${fs.readFileSync(full, 'utf8')}`);
  }
  return entries.sort();
}

test('AOF layout: a clearly newer root AOF archives the stale appendonlydir (nothing deleted)', () => {
  const { dataDir, rootFile } = aofFixture('aof-root-newer', { rootMtime: 2_000_000, dirMtime: 1_000_000 });
  const logs = [];
  const result = prepareRedisAofLayout(dataDir, { log: (line) => logs.push(line), now: 7 });
  assert.equal(result.layout, 'legacy-root');
  assert.equal(result.rootAof, rootFile);
  assert.equal(path.basename(result.archivedMultipart), 'appendonlydir.stale-7.bak');
  assert.equal(fs.readFileSync(rootFile, 'utf8'), 'root-bytes');
  assert.equal(fs.existsSync(path.join(dataDir, 'appendonlydir')), false);
  // Everything the old multipart directory held is preserved under the archived name.
  assert.deepEqual(listFiles(result.archivedMultipart), [
    'appendonly.aof.1.incr.aof:dir-bytes:appendonly.aof.1.incr.aof',
  ]);
  assert.ok(
    logs.some((line) =>
      line.startsWith(`[redis-aof] layout=legacy-root archived-stale-multipart=${result.archivedMultipart}`),
    ),
    logs.join('\n'),
  );
  assert.ok(
    logs.some((line) => /rootMtime=2000000 dirMtime=1000000/.test(line)),
    logs.join('\n'),
  );
  // Idempotent: only the root AOF remains, so the next start is a plain legacy-root layout.
  assert.equal(prepareRedisAofLayout(dataDir).layout, 'legacy-root');
});

test('AOF layout: an empty appendonlydir is archived even when it is newer than the root AOF', () => {
  const { dataDir, rootFile } = aofFixture('aof-empty-dir', {
    rootMtime: 1_000_000,
    dirMtime: 3_000_000,
    dirEntries: [],
  });
  const logs = [];
  const result = prepareRedisAofLayout(dataDir, { log: (line) => logs.push(line), now: 9 });
  assert.equal(result.layout, 'legacy-root');
  assert.equal(fs.readFileSync(rootFile, 'utf8'), 'root-bytes');
  assert.equal(fs.existsSync(result.archivedMultipart), true);
  assert.ok(
    logs.some((line) =>
      line.startsWith(`[redis-aof] layout=legacy-root archived-stale-multipart=${result.archivedMultipart}`),
    ),
  );
  assert.ok(logs.some((line) => /dirEmpty=true/.test(line)));
});

test('AOF layout: ambiguous write times fail closed in both directions without touching files', () => {
  for (const [label, rootMtime, dirMtime] of [
    ['root-newer-within-margin', 2_000_500, 2_000_000],
    ['dir-newer-within-margin', 2_000_000, 2_000_500],
  ]) {
    const { dataDir } = aofFixture(`aof-ambiguous-${label}`, { rootMtime, dirMtime });
    const before = listFiles(dataDir);
    const logs = [];
    assert.throws(
      () => prepareRedisAofLayout(dataDir, { log: (line) => logs.push(line) }),
      (error) => {
        assert.equal(error.code, 'AOF_LAYOUT_CONFLICT');
        assert.equal(error.reason, 'ambiguous-mtimes');
        // Actionable recovery: back up first, then rename exactly one side.
        assert.match(error.message, /备份 data\/redis/);
        assert.match(error.message, /appendonlydir\.manual\.bak/);
        assert.match(error.message, /appendonly\.aof\.manual\.bak/);
        return true;
      },
    );
    assert.ok(logs.some((line) => /layout=conflict reason=ambiguous-mtimes/.test(line) && /hint=/.test(line)));
    assert.deepEqual(listFiles(dataDir), before, `${label} must leave every file untouched`);
  }
});

test('AOF layout: a failing archive rename fails closed and leaves the source untouched', () => {
  for (const [name, rootMtime, dirMtime] of [
    ['aof-rename-fails-dir-stale', 2_000_000, 1_000_000],
    ['aof-rename-fails-root-stale', 1_000_000, 3_000_000],
  ]) {
    const { dataDir } = aofFixture(name, { rootMtime, dirMtime });
    const before = listFiles(dataDir);
    const logs = [];
    assert.throws(
      () =>
        prepareRedisAofLayout(dataDir, {
          log: (line) => logs.push(line),
          now: 11,
          rename: () => {
            const error = new Error('EPERM: operation not permitted');
            error.code = 'EPERM';
            throw error;
          },
        }),
      (error) => error.code === 'AOF_LAYOUT_CONFLICT' && /archive-stale-(multipart|root)-failed/.test(error.reason),
    );
    assert.deepEqual(listFiles(dataDir), before, `${name} must leave every file untouched`);
    assert.ok(logs.some((line) => /layout=conflict reason=archive-stale-/.test(line)));
  }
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
