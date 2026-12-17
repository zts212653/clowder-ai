const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { test, after } = require('node:test');
const { windowsRedisListenerPid } = require('./redis-listener-ownership');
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
