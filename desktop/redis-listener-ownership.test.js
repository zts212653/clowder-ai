const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { test, after } = require('node:test');
const { windowsRedisListenerPid } = require('./redis-listener-ownership');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-redis-owner-'));
const other = path.join(root, 'external project');
const own = path.join(root, 'ours', 'data', 'redis');
fs.mkdirSync(own, { recursive: true });
fs.mkdirSync(other);
process.env.LOCALAPPDATA = root;
process.env.USERPROFILE = root;
process.env.HOME = root;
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
  await assert.rejects(manager._startRedis(path.join(root, 'ours')), (e) => e.conflictingPorts?.[0] === 'redisPort');
});

for (const [kind, dir, expected] of [
  ['PONG external', other, 'move'],
  ['PONG same directory', own, 'block'],
  ['protected unverifiable', undefined, 'block'],
  ['protected external startup directory', other, 'move'],
  ['protected same directory', own, 'block'],
]) {
  test(kind + ' never accepts the occupied endpoint for business writes', async (t) => {
    const commands = [];
    const server = net.createServer((socket) =>
      socket.on('data', (chunk) => {
        const cmd = chunk.toString().trim();
        commands.push(cmd);
        if (cmd === 'PING')
          socket.write(kind.startsWith('PONG') ? '+PONG\r\n' : '-NOAUTH Authentication required.\r\n');
        else if (cmd === 'CONFIG GET dir') {
          socket.write('*2\r\n$3\r\ndir\r\n$' + Buffer.byteLength(dir || '') + '\r\n' + (dir || '') + '\r\n');
        }
      }),
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const manager = new ServiceManager(root, { apiPort: 1, frontendPort: 2, redisPort: server.address().port });
    manager._protectedRedisDirectory = async () => dir;
    assert.ok(await manager._isPortOpen(manager.redisPort));
    await assert.rejects(manager._startRedis(path.join(root, 'ours')), (e) =>
      expected === 'move'
        ? e.conflictingPorts?.[0] === 'redisPort'
        : !e.conflictingPorts && /数据目录|归属/.test(e.message),
    );
    assert.equal(manager.memoryMode, false);
    assert.deepEqual(manager.procs, {});
    assert.ok(commands.every((command) => command === 'PING' || command === 'CONFIG GET dir'));
  });
}
