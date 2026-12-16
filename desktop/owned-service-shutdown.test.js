const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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

// An old Redis build answers -ERR for CONFIG GET syslog-ident, so the owned child has to be
// proven by its data directory plus PID evidence before any SHUTDOWN is sent.
async function legacyListener(t, { reportedDir, commands, dropOnShutdown = false }) {
  const server = net.createServer((socket) =>
    socket.on('data', (data) => {
      const command = data.toString().trim();
      commands.push(command);
      if (command === 'CONFIG GET syslog-ident') socket.write('-ERR Unsupported CONFIG parameter: syslog-ident\r\n');
      else if (command === 'CONFIG GET dir')
        socket.write(`*2\r\n$3\r\ndir\r\n$${Buffer.byteLength(reportedDir)}\r\n${reportedDir}\r\n`);
      else if (command === 'SHUTDOWN SAVE') {
        if (dropOnShutdown) socket.destroy();
        else socket.end();
      }
    }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

test('an owned Redis behind an old build is stopped after dir + PID verification, not before', async (t) => {
  const expectedDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-service-shutdown-'));
  t.after(() => fs.rmSync(expectedDataDir, { recursive: true, force: true }));
  const commands = [];
  const port = await legacyListener(t, { reportedDir: expectedDataDir, commands });
  await requestOwnedServiceStop('redis', { pid: 4321 }, 'clowder-owned-fixture', port, {
    expectedDataDir,
    verifyListenerOwnership: async ({ port: probedPort, childPid }) => {
      assert.equal(probedPort, port);
      assert.equal(childPid, 4321);
      return 'owned';
    },
  });
  assert.deepEqual(commands, ['CONFIG GET syslog-ident', 'CONFIG GET dir', 'SHUTDOWN SAVE']);
});

test('a listener that does not serve the expected data directory never receives SHUTDOWN SAVE', async (t) => {
  const expectedDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-service-shutdown-external-'));
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-service-shutdown-other-'));
  t.after(() => {
    fs.rmSync(expectedDataDir, { recursive: true, force: true });
    fs.rmSync(otherDir, { recursive: true, force: true });
  });
  for (const [reportedDir, evidence] of [
    [otherDir, async () => 'owned'],
    [expectedDataDir, async () => 'foreign'],
    [expectedDataDir, async () => 'inconclusive'],
  ]) {
    const commands = [];
    const port = await legacyListener(t, { reportedDir, commands });
    await assert.rejects(
      requestOwnedServiceStop('redis', { pid: 4321 }, 'clowder-owned-fixture', port, {
        expectedDataDir,
        verifyListenerOwnership: evidence,
      }),
      /unverified listener|owned child/,
    );
    assert.equal(commands.includes('SHUTDOWN SAVE'), false);
  }
});

test('a listener that drops the connection right after SHUTDOWN SAVE still counts as stopped', async (t) => {
  const expectedDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-service-shutdown-drop-'));
  t.after(() => fs.rmSync(expectedDataDir, { recursive: true, force: true }));
  const commands = [];
  const port = await legacyListener(t, { reportedDir: expectedDataDir, commands, dropOnShutdown: true });
  // The caller confirms the actual child exit; the dropped connection is not a failed request.
  await requestOwnedServiceStop('redis', { pid: 4321 }, 'clowder-owned-fixture', port, {
    expectedDataDir,
    verifyListenerOwnership: async () => 'owned',
  });
  assert.deepEqual(commands, ['CONFIG GET syslog-ident', 'CONFIG GET dir', 'SHUTDOWN SAVE']);
});
