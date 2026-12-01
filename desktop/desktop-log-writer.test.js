const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createDesktopLogWriter } = require('./desktop-log-writer');
const { createDesktopLogger } = require('./runtime-config');

const TIMESTAMP = '[2026-11-28T19:58:00.000Z]';
const HEADER = /^\[[^\]\r\n]{24}\] \[desktop\] Managed desktop\.log segment [0-9a-f-]{36}\n/;
const HEADER_BYTES = Buffer.byteLength(`${TIMESTAMP} [desktop] Managed desktop.log segment ${'0'.repeat(36)}\n`);
const ARCHIVE = /^desktop\.log\.\d+\.[0-9a-f-]{36}\.log$/;

function logFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clowder-desktop-log-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'data', 'logs');
  fs.mkdirSync(directory, { recursive: true });
  const active = path.join(directory, 'desktop.log');
  return { active, oldArchiveDirectory: `${active}.archive`, root, directory };
}

function archivePaths(directory) {
  return fs
    .readdirSync(directory)
    .filter((name) => ARCHIVE.test(name))
    .map((name) => path.join(directory, name));
}

function records(filename) {
  const content = fs.readFileSync(filename, 'utf8');
  assert.match(content, HEADER);
  return content.replace(HEADER, '');
}

test('rolls on UTF-8 bytes and retains the newest managed segments across restart', (t) => {
  const { active, directory } = logFixture(t);
  const lines = ['甲', '乙', '丙', '丁', '戊', '己', '庚'].map((word) => `${TIMESTAMP} [api] 警告 ${word}\n`);
  const maxBytes = HEADER_BYTES + lines[0].length * 2;
  const options = { maxBytes };
  assert.ok(HEADER_BYTES + Buffer.byteLength(lines[0] + lines[1]) > maxBytes);

  const firstWriter = createDesktopLogWriter(active, options);
  firstWriter(lines[0]);
  assert.equal(records(active), lines[0]);
  firstWriter(lines[1]);
  assert.equal(records(active), lines[1], 'the active filename must expose the newest record');

  const original = path.join(directory, 'desktop.log.1');
  const userFile = path.join(directory, 'user-history.log');
  const foreignArchive = path.join(directory, 'desktop.log.99.00000000-0000-0000-0000-000000000000.log');
  fs.writeFileSync(original, 'old diagnostic evidence');
  fs.writeFileSync(userFile, 'user notes');
  fs.writeFileSync(foreignArchive, 'foreign archive');
  const nextWriter = createDesktopLogWriter(active, options);
  lines.slice(2).forEach(nextWriter);

  assert.equal(records(active), lines.at(-1));
  const retained = archivePaths(directory).filter((name) => name !== foreignArchive);
  assert.deepEqual(retained.map(records).sort(), lines.slice(-5, -1).sort());
  assert.ok([active, ...retained].every((name) => fs.statSync(name).size <= maxBytes));
  assert.equal(fs.readFileSync(original, 'utf8'), 'old diagnostic evidence');
  assert.equal(fs.readFileSync(userFile, 'utf8'), 'user notes');
  assert.equal(fs.readFileSync(foreignArchive, 'utf8'), 'foreign archive');
});

test('preserves a pre-existing active history until it is moved in a maintenance window', (t) => {
  const { active, directory } = logFixture(t);
  const legacy = 'preserved startup and exits\n'.repeat(8);
  const line = `${TIMESTAMP} [redis] ready\n`;
  const options = { maxBytes: 150, archiveCount: 1 };
  fs.writeFileSync(active, legacy);
  createDesktopLogWriter(active, options)(line);
  const priorContents = fs.readFileSync(active, 'utf8');
  assert.ok(priorContents.startsWith(legacy));
  assert.ok(priorContents.endsWith(line));
  assert.match(priorContents, /rotation deferred.*unmanaged/);
  assert.deepEqual(archivePaths(directory), []);

  const historical = path.join(directory, 'preserved-desktop.log');
  fs.renameSync(active, historical);
  const writer = createDesktopLogWriter(active, options);
  writer(line);
  writer(line);
  assert.equal(records(active), line);
  assert.equal(fs.readFileSync(historical, 'utf8'), priorContents);
});

test('recovers for empty files and bypasses abandoned, foreign and linked archive directories', (t) => {
  const line = `${TIMESTAMP} [api] ready\n`;
  const options = { maxBytes: 150, archiveCount: 1 };
  const abandoned = logFixture(t);
  fs.mkdirSync(abandoned.oldArchiveDirectory);
  fs.writeFileSync(abandoned.active, '');
  const foreign = logFixture(t);
  fs.mkdirSync(foreign.oldArchiveDirectory);
  const original = path.join(foreign.oldArchiveDirectory, 'desktop.1.log');
  fs.writeFileSync(original, 'user file');

  const linked = logFixture(t);
  const target = path.join(linked.root, 'user-archive');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'evidence.log'), 'preserve exactly');
  fs.symlinkSync(target, linked.oldArchiveDirectory, process.platform === 'win32' ? 'junction' : 'dir');
  [abandoned, foreign, linked].forEach(({ active, directory }) => {
    const writer = createDesktopLogWriter(active, options);
    Array.from({ length: 8 }, () => writer(line));
    assert.ok(fs.statSync(active).size <= options.maxBytes, 'new active segment stays bounded');
    assert.deepEqual(archivePaths(directory).map(records), [line]);
  });
  assert.deepEqual(fs.readdirSync(abandoned.oldArchiveDirectory), []);
  assert.equal(fs.readFileSync(original, 'utf8'), 'user file');
  assert.equal(fs.readFileSync(path.join(target, 'evidence.log'), 'utf8'), 'preserve exactly');
});

test('preserves restored historical contents after rotation and makes the blocked state visible', (t) => {
  const { active, directory } = logFixture(t);
  const line = `${TIMESTAMP} [redis] ready\n`;
  const options = { maxBytes: 150, archiveCount: 1 };
  const writer = createDesktopLogWriter(active, options);
  Array.from({ length: 8 }, () => writer(line));
  const archives = archivePaths(directory);
  const legacy = 'unique historical diagnostic\n'.repeat(8);
  fs.writeFileSync(active, legacy);
  Array.from({ length: 8 }, () => writer(line));
  createDesktopLogWriter(active, options)(line);
  const preserved = fs.readFileSync(active, 'utf8');
  assert.ok(preserved.startsWith(legacy));
  assert.match(preserved, /Warning: desktop\.log rotation deferred.*unmanaged/);
  assert.deepEqual(archivePaths(directory), archives);
});

test('keeps previous segments if opening the new active file fails and reports it to main.log', (t) => {
  const { active, directory, root } = logFixture(t);
  const line = `${TIMESTAMP} [api] ready\n`;
  const writer = createDesktopLogWriter(active, {
    maxBytes: 150,
    archiveCount: 1,
    reportDiagnostic: createDesktopLogger(root),
  });
  writer(line);
  writer(line);
  const append = fs.appendFileSync;
  const blocked = Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' });
  const blockedAppend = t.mock.method(fs, 'appendFileSync', (filename, ...args) => {
    if (filename === active && !fs.existsSync(active)) throw blocked;
    return append(filename, ...args);
  });

  writer(line);
  assert.equal(fs.existsSync(active), false);
  assert.deepEqual(archivePaths(directory).map(records), [line, line]);
  assert.match(
    fs.readFileSync(path.join(directory, 'main.log'), 'utf8'),
    /Warning: desktop\.log append failed \(ENOSPC\)/,
  );

  blockedAppend.mock.restore();
  writer(line);
  assert.equal(records(active), line);
  assert.deepEqual(archivePaths(directory).map(records), [line]);
});

test(
  'continues recording while a Windows reader denies renaming and recovers after release',
  {
    skip: process.platform !== 'win32',
    timeout: 15_000,
  },
  async (t) => {
    const { active, directory } = logFixture(t);
    const line = `${TIMESTAMP} [api] warning\n`;
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const writer = createDesktopLogWriter(active, { maxBytes: 150, archiveCount: 1 });
    writer(line);

    const script = [
      '$ErrorActionPreference = "Stop"',
      '$file = [IO.File]::Open($env:CLOWDER_TEST_ACTIVE_LOG, "Open", "Read", "ReadWrite")',
      '[Console]::WriteLine("ready")',
      'try { [void][Console]::ReadLine() } finally { $file.Dispose() }',
    ].join('\n');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { env: { ...process.env, CLOWDER_TEST_ACTIVE_LOG: active }, windowsHide: true },
    );
    const closed = once(child, 'close');
    let retainedRecords;
    try {
      const signal = await Promise.race([
        once(child.stdout, 'data').then(([chunk]) => chunk.toString()),
        closed.then(([code]) => `reader exited ${code}`),
      ]);
      assert.match(signal, /^ready/);
      writer(line);
      writer(line);
      retainedRecords = records(active);
      const warning = /^.*Warning: desktop\.log rotation deferred.*\n/gm;
      assert.equal([...retainedRecords.matchAll(warning)].length, 1);
      assert.equal(retainedRecords.replace(warning, ''), line.repeat(3));
      assert.deepEqual(archivePaths(directory), []);
    } finally {
      child.stdin.end();
      assert.deepEqual(await closed, [0, null]);
    }

    now += 6_000;
    writer(line);
    assert.equal(records(active), line);
    assert.deepEqual(archivePaths(directory).map(records), [retainedRecords]);
  },
);
