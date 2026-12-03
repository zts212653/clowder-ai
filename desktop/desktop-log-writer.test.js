const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createDesktopLogRetentionPreference, createDesktopLogWriter } = require('./desktop-log-writer');
const { createNativeDesktopTrayResult } = require('./desktop-update-menu');
const { createDesktopLogger } = require('./runtime-config');

const TIMESTAMP = '[2026-11-28T19:58:00.000Z]';
const HEADER = /^\[[^\]\r\n]{24}\] \[desktop\] Managed desktop\.log segment [0-9a-f-]{36}\n/;
const HEADER_BYTES = Buffer.byteLength(`${TIMESTAMP} [desktop] Managed desktop.log segment ${'0'.repeat(36)}\n`);
const ARCHIVE = /^desktop\.log\.\d+\.[0-9a-f-]{36}\.log$/;
const DAY_MS = 86_400_000;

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

test('defaults to seven days and prunes only expired archives owned by the writer', (t) => {
  const { active, directory } = logFixture(t);
  const now = Math.floor(Date.now() / 1000) * 1000;
  t.mock.method(Date, 'now', () => now);
  const line = `${TIMESTAMP} [api] ready\n`;
  const options = { maxBytes: 150 };
  const writer = createDesktopLogWriter(active, options);
  for (const word of ['old', 'edge', 'fresh']) writer(line.replace('ready', word));
  const [expired, boundary] = archivePaths(directory).sort();
  const setAge = (file, age) => fs.utimesSync(file, new Date(now - age), new Date(now - age));
  setAge(expired, 7 * DAY_MS + 1000);
  setAge(boundary, 7 * DAY_MS);

  const impostor = path.join(directory, 'desktop.log.16.00000000-0000-0000-0000-000000000000.log');
  fs.copyFileSync(expired, impostor);
  setAge(impostor, 100 * DAY_MS);
  const linked = path.join(directory, path.basename(expired).replace('.1.', '.21.'));
  fs.linkSync(impostor, linked);
  const linkedRoot = path.join(directory, 'outside');
  fs.mkdirSync(linkedRoot);
  const linkedArchive = path.join(directory, path.basename(boundary).replace('.2.', '.22.'));
  fs.symlinkSync(linkedRoot, linkedArchive, process.platform === 'win32' ? 'junction' : 'dir');
  for (const name of ['main.log', 'crash.dmp', 'auth.json', 'dump.rdb', 'user.log', 'desktop.log.1']) {
    const protectedFile = path.join(directory, name);
    fs.writeFileSync(protectedFile, name);
    setAge(protectedFile, 100 * DAY_MS);
  }
  const activeBefore = records(active);
  createDesktopLogWriter(active)(line);

  assert.equal(fs.existsSync(expired), false);
  assert.equal(records(boundary), line.replace('ready', 'edge'));
  assert.equal(records(active), activeBefore + line);
  assert.equal(records(impostor), line.replace('ready', 'old'));
  assert.equal(records(linked), line.replace('ready', 'old'));
  assert.ok(fs.lstatSync(linkedArchive).isSymbolicLink());
  for (const name of ['main.log', 'crash.dmp', 'auth.json', 'dump.rdb', 'user.log', 'desktop.log.1']) {
    assert.equal(fs.readFileSync(path.join(directory, name), 'utf8'), name);
  }
});

test(
  'Windows tray saves retention for the real log path and applies each choice',
  { skip: process.platform !== 'win32' },
  (t) => {
    const { active, directory, root } = logFixture(t);
    const env = {
      CAT_CAFE_DESKTOP_INSTANCE_ROOT: root,
      FRONTEND_PORT: '41551',
      API_SERVER_PORT: '41552',
      REDIS_PORT: '41553',
    };
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    const serviceManagerModule = require.resolve('./service-manager');
    t.after(() => {
      delete require.cache[serviceManagerModule];
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    const line = `${TIMESTAMP} [api] ready\n`;
    const writer = createDesktopLogWriter(active, { maxBytes: 150 });
    for (let index = 0; index < 5; index += 1) writer(line);
    const archives = archivePaths(directory).sort();
    assert.equal(archives.length, 4);
    const now = Date.now();
    for (const [index, days] of [8, 20, 45, 91].entries()) {
      const mtime = new Date(now - days * DAY_MS);
      fs.utimesSync(archives[index], mtime, mtime);
    }

    let options;
    const errors = [];
    const openTray = () => {
      const ServiceManager = require(serviceManagerModule);
      assert.equal(ServiceManager.USER_DATA_DIR, root);
      const { status } = createNativeDesktopTrayResult({
        electron: {
          Menu: { buildFromTemplate: (template) => template },
          dialog: { showErrorBox: (_title, message) => errors.push(message) },
          Tray: class {
            setToolTip() {}
            setContextMenu(menu) {
              options = menu.find(({ label }) => label === '桌面日志保留').submenu;
            }
            on() {}
          },
        },
        desktopLogRetention: ServiceManager.desktopLogRetention,
      });
      assert.equal(status, 'created');
      assert.deepEqual(
        options.map(({ label }) => label),
        ['7 天（默认）', '10 天', '30 天', '90 天'],
      );
      assert.ok(options.every(({ type }) => type === 'radio'));
      return ServiceManager.desktopLogRetention;
    };
    const preference = path.join(root, 'desktop-log-retention.json');
    fs.writeFileSync(preference, '91');
    const retention = openTray();
    assert.equal(
      options.findIndex(({ checked }) => checked),
      0,
    );
    assert.equal(retention.setDays(91), false);
    options[3].click();
    assert.deepEqual(archivePaths(directory).sort(), archives.slice(0, 3));
    assert.equal(JSON.parse(fs.readFileSync(preference, 'utf8')), 90);

    delete require.cache[serviceManagerModule];
    openTray();
    assert.equal(
      options.findIndex(({ checked }) => checked),
      3,
    );
    const rename = fs.renameSync;
    const blocked = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === preference) throw Object.assign(new Error('fixture preference locked'), { code: 'EPERM' });
      return rename(from, to);
    });
    options[0].click();
    assert.equal(errors.length, 1);
    assert.equal(
      options.findIndex(({ checked }) => checked),
      3,
    );
    assert.equal(JSON.parse(fs.readFileSync(preference, 'utf8')), 90);
    assert.deepEqual(archivePaths(directory).sort(), archives.slice(0, 3));
    blocked.mock.restore();

    for (const index of [2, 1, 0]) {
      options[index].click();
      assert.deepEqual(archivePaths(directory).sort(), archives.slice(0, index));
    }
    delete require.cache[serviceManagerModule];
    openTray();
    assert.equal(
      options.findIndex(({ checked }) => checked),
      0,
    );
    assert.match(records(active), /Log retention set to 7 days/);
  },
);

test('retries expired archive cleanup hourly on log traffic without repeated warnings', (t) => {
  const { active, directory } = logFixture(t);
  const line = `${TIMESTAMP} [api] ready\n`;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const diagnostics = [];
  const writer = createDesktopLogWriter(active, {
    maxBytes: 150,
    reportDiagnostic: (message) => diagnostics.push(message),
  });
  writer(line);
  writer(line);
  const [archive] = archivePaths(directory);
  const expired = new Date(now - 8 * DAY_MS);
  fs.utimesSync(archive, expired, expired);
  const unlink = fs.unlinkSync;
  const busy = t.mock.method(fs, 'unlinkSync', (filename) => {
    if (filename === archive) throw Object.assign(new Error('fixture archive locked'), { code: 'EPERM' });
    return unlink(filename);
  });

  writer(line);
  assert.deepEqual(diagnostics, []);
  now += 60 * 60 * 1000;
  writer(line);
  writer(line);
  assert.deepEqual(diagnostics, ['Warning: desktop.log archive cleanup deferred (EPERM)']);
  assert.equal(records(archive), line);
  busy.mock.restore();
  now += 60 * 60 * 1000;
  writer(line);
  assert.equal(fs.existsSync(archive), false);
});

test('rolls on UTF-8 bytes and retains more than four young archives across restart', (t) => {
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
  assert.deepEqual(retained.map(records).sort(), lines.slice(0, -1).sort());
  assert.ok([active, ...retained].every((name) => fs.statSync(name).size <= maxBytes));
  assert.equal(fs.readFileSync(original, 'utf8'), 'old diagnostic evidence');
  assert.equal(fs.readFileSync(userFile, 'utf8'), 'user notes');
  assert.equal(fs.readFileSync(foreignArchive, 'utf8'), 'foreign archive');
});

test('preserves a pre-existing active history until it is moved in a maintenance window', (t) => {
  const { active, directory } = logFixture(t);
  const legacy = 'preserved startup and exits\n'.repeat(8);
  const line = `${TIMESTAMP} [redis] ready\n`;
  const options = { maxBytes: 150 };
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
  const options = { maxBytes: 150 };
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
    assert.deepEqual(archivePaths(directory).map(records), Array(7).fill(line));
  });
  assert.deepEqual(fs.readdirSync(abandoned.oldArchiveDirectory), []);
  assert.equal(fs.readFileSync(original, 'utf8'), 'user file');
  assert.equal(fs.readFileSync(path.join(target, 'evidence.log'), 'utf8'), 'preserve exactly');
});

test('preserves restored historical contents after rotation and makes the blocked state visible', (t) => {
  const { active, directory } = logFixture(t);
  const line = `${TIMESTAMP} [redis] ready\n`;
  const options = { maxBytes: 150 };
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
  assert.deepEqual(archivePaths(directory).map(records), [line, line]);
});

test('keeps archives while the saved retention tier is temporarily unreadable and adopts it after recovery', (t) => {
  const now = Math.floor(Date.now() / 1000) * 1000;
  t.mock.method(Date, 'now', () => now);
  const line = `${TIMESTAMP} [api] ready\n`;
  const age = (file, days) => fs.utimesSync(file, new Date(now - days * DAY_MS), new Date(now - days * DAY_MS));
  const buildArchives = ({ active, directory }) => {
    const writer = createDesktopLogWriter(active, { maxBytes: 150 });
    Array.from({ length: 5 }, () => writer(line));
    const [oldest, ...younger] = archivePaths(directory).sort();
    age(oldest, 91);
    for (const archive of younger) age(archive, 20);
    return { oldest, younger };
  };

  const { active, directory, root } = logFixture(t);
  const preferencePath = path.join(root, 'desktop-log-retention.json');
  assert.equal(createDesktopLogRetentionPreference(root, () => {}).setDays(90), true);
  const { oldest, younger } = buildArchives({ active, directory });

  const diagnostics = [];
  const preference = createDesktopLogRetentionPreference(root, (message) => diagnostics.push(message));
  const readFileSync = fs.readFileSync;
  let denied = true;
  t.mock.method(fs, 'readFileSync', (filename, ...rest) => {
    if (filename === preferencePath && denied) {
      denied = false;
      throw Object.assign(new Error('fixture preference denied'), { code: 'EACCES' });
    }
    return readFileSync(filename, ...rest);
  });
  const writer = createDesktopLogWriter(active, { maxBytes: 150, getRetentionDays: preference.getDays });

  writer(line);
  assert.ok(
    younger.every((archive) => fs.existsSync(archive)),
    'archives inside the saved 90-day tier survive',
  );
  assert.equal(fs.existsSync(oldest), true);
  assert.match(diagnostics.at(-1), /desktop log retention preference unreadable \(EACCES\)/);

  assert.equal(preference.getDays(), 90, 'a later successful read adopts the saved tier');
  writer(line);
  assert.ok(younger.every((archive) => fs.existsSync(archive)));
  assert.equal(fs.existsSync(oldest), false, 'cleanup uses the reopened 90-day tier');

  const missing = logFixture(t);
  const { oldest: missingOldest, younger: missingYounger } = buildArchives(missing);
  const missingPreference = createDesktopLogRetentionPreference(missing.root, () => {});
  const missingWriter = createDesktopLogWriter(missing.active, {
    maxBytes: 150,
    getRetentionDays: missingPreference.getDays,
  });
  missingWriter(line);
  assert.equal(missingPreference.getDays(), 7);
  assert.equal(fs.existsSync(missingOldest), false, 'a truly missing preference keeps the documented 7-day default');
  assert.ok(missingYounger.every((archive) => fs.existsSync(archive) === false));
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
    const writer = createDesktopLogWriter(active, { maxBytes: 150 });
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
