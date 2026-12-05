const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const net = require('node:net');
const { requestOwnedServiceStop } = require('./owned-service-shutdown');

test('a private parent channel runs the existing application shutdown handler on Windows', async (t) => {
  const program = `const active = setInterval(()=>{},60000);
    process.once('SIGTERM', () => { clearInterval(active); process.send('flushed',()=>process.disconnect()); });
    require('./owned-service-shutdown').listenForDesktopStop(); process.send('ready');`;
  const child = spawn(process.execPath, ['-e', program], {
    cwd: __dirname,
    windowsHide: true,
    env: { ...process.env, CAT_CAFE_DESKTOP_STARTUP_ID: 'test-owns-this-child' },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  assert.deepEqual(await once(child, 'message'), ['ready', undefined]);
  const exited = once(child, 'exit');
  const flushed = once(child, 'message');
  await requestOwnedServiceStop('api', child, 'test-owns-this-child');
  assert.deepEqual(await flushed, ['flushed', undefined]);
  assert.deepEqual(await exited, [0, null]);
});

test('Redis only receives SHUTDOWN SAVE on a connection that returned the spawned instance marker', async (t) => {
  for (const same of [true, false]) {
    const commands = [];
    const tag = same ? 'clowder-owned-fixture' : 'different-instance';
    const server = net.createServer((socket) =>
      socket.on('data', (data) => {
        commands.push(data.toString());
        if (commands.length === 1) socket.write('*2\r\n$12\r\nsyslog-ident\r\n$' + tag.length + '\r\n' + tag + '\r\n');
        else socket.end();
      }),
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const result = requestOwnedServiceStop('redis', {}, 'clowder-owned-fixture', server.address().port);
    if (same) await result;
    else await assert.rejects(result, /identity/);
    assert.deepEqual(
      commands,
      same ? ['CONFIG GET syslog-ident\r\n', 'SHUTDOWN SAVE\r\n'] : ['CONFIG GET syslog-ident\r\n'],
    );
  }
});
