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
const LEGACY_ARCHIVE = /^desktop\.log\.legacy-[0-9TZ-]+-[0-9a-f-]{36}\.bak$/;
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

function legacyArchivePaths(directory) {
  return fs
    .readdirSync(directory)
    .filter((name) => LEGACY_ARCHIVE.test(name))
    .sort()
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

test('adopts a pre-existing unmanaged active log into a preserved archive and bounds the new segment', (t) => {
  const { active, directory } = logFixture(t);
  const legacy = 'preserved startup and exits\n'.repeat(200);
  const line = `${TIMESTAMP} [redis] ready\n`;
  const options = { maxBytes: 400 };
  const diagnostics = [];
  assert.ok(Buffer.byteLength(legacy) > options.maxBytes);
  fs.writeFileSync(active, legacy);
  const writer = createDesktopLogWriter(active, {
    ...options,
    reportDiagnostic: (message) => diagnostics.push(message),
  });
  writer(line);

  const [legacyArchive] = legacyArchivePaths(directory);
  assert.ok(legacyArchive, 'the legacy active file is renamed to a non-managed archive');
  assert.equal(fs.readFileSync(legacyArchive, 'utf8'), legacy, 'the archived bytes are identical');
  assert.deepEqual(archivePaths(directory), [], 'the legacy archive is not a managed archive');
  const firstRecords = records(active);
  assert.match(
    firstRecords,
    /Warning: desktop\.log rotation adopted unmanaged history \(archived as desktop\.log\.legacy-.*\.bak\)\n/,
  );
  assert.ok(firstRecords.endsWith(line));
  assert.ok(fs.statSync(active).size <= options.maxBytes);
  assert.equal(diagnostics.filter((message) => /adopted unmanaged history/.test(message)).length, 1);
  assert.ok(diagnostics.some((message) => message.includes(path.basename(legacyArchive))));

  for (let index = 0; index < 40; index += 1) {
    writer(line.replace('ready', `ready ${index}`));
    assert.ok(fs.statSync(active).size <= options.maxBytes, 'the active segment stays bounded across writes');
  }
  assert.ok(archivePaths(directory).length > 0, 'later writes rotate into managed archives');
  assert.equal(fs.readFileSync(legacyArchive, 'utf8'), legacy, 'the legacy archive is never rewritten');
  assert.deepEqual(legacyArchivePaths(directory), [legacyArchive], 'a single legacy archive is kept');
});

test('bounds an unmanaged active log when its preserving rename fails and recovers after release', (t) => {
  const line = `${TIMESTAMP} [api] ready\n`;
  const options = { maxBytes: 150 };
  const rename = fs.renameSync;
  const near = logFixture(t);
  const nearLegacy = 'legacy diagnostic\n'.repeat(8);
  assert.ok(Buffer.byteLength(nearLegacy) < options.maxBytes);
  assert.ok(Buffer.byteLength(nearLegacy) + Buffer.byteLength(line) > options.maxBytes);
  fs.writeFileSync(near.active, nearLegacy);
  const huge = logFixture(t);
  const hugeLegacy = 'old diagnostic evidence\n'.repeat(300);
  assert.ok(Buffer.byteLength(hugeLegacy) > options.maxBytes * 10);
  fs.writeFileSync(huge.active, hugeLegacy);

  const diagnostics = { near: [], huge: [] };
  const blockRename = t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === near.active || from === huge.active) {
      throw Object.assign(new Error('fixture legacy log locked'), { code: 'EPERM' });
    }
    return rename(from, to);
  });
  const writers = {
    near: createDesktopLogWriter(near.active, {
      ...options,
      reportDiagnostic: (message) => diagnostics.near.push(message),
    }),
    huge: createDesktopLogWriter(huge.active, {
      ...options,
      reportDiagnostic: (message) => diagnostics.huge.push(message),
    }),
  };
  for (let index = 0; index < 10; index += 1) {
    writers.near(line);
    writers.huge(line);
  }

  assert.equal(fs.readFileSync(near.active, 'utf8'), nearLegacy, 'no incoming line reaches the blocked log');
  assert.ok(fs.statSync(near.active).size <= options.maxBytes, 'the unmanaged log never crosses the bound');
  assert.equal(fs.readFileSync(huge.active, 'utf8'), hugeLegacy, 'existing oversized history is untouched');
  for (const fixture of [near, huge]) {
    assert.deepEqual(legacyArchivePaths(fixture.directory), []);
    assert.deepEqual(archivePaths(fixture.directory), []);
  }
  for (const messages of Object.values(diagnostics)) {
    assert.equal(messages.length, 1, 'the blocked state is reported once, not on every write');
    assert.match(messages[0], /Warning: desktop\.log rotation blocked \(EPERM\); unmanaged active log preserved/);
  }

  blockRename.mock.restore();
  writers.near(line);
  writers.huge(line);
  for (const [fixture, legacy, messages] of [
    [near, nearLegacy, diagnostics.near],
    [huge, hugeLegacy, diagnostics.huge],
  ]) {
    const [legacyArchive] = legacyArchivePaths(fixture.directory);
    assert.ok(legacyArchive, 'the unmanaged log is archived once it becomes adoptable');
    assert.equal(fs.readFileSync(legacyArchive, 'utf8'), legacy, 'the preserved bytes remain recoverable');
    assert.ok(fs.statSync(fixture.active).size <= options.maxBytes);
    assert.ok(records(fixture.active).endsWith(line));
    assert.equal(messages.filter((message) => /adopted unmanaged history/.test(message)).length, 1);
  }
  for (const fixture of [near, huge]) {
    for (let index = 0; index < 6; index += 1) {
      writers[fixture === near ? 'near' : 'huge'](line);
      assert.ok(fs.statSync(fixture.active).size <= options.maxBytes, 'logging stays bounded after recovery');
    }
  }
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

test('preserves restored historical contents in a non-managed archive after rotation and stays bounded', (t) => {
  const { active, directory } = logFixture(t);
  const line = `${TIMESTAMP} [redis] ready\n`;
  const options = { maxBytes: 150 };
  const diagnostics = [];
  const writer = createDesktopLogWriter(active, {
    ...options,
    reportDiagnostic: (message) => diagnostics.push(message),
  });
  Array.from({ length: 8 }, () => writer(line));
  const archives = archivePaths(directory).sort();
  const archiveContents = archives.map((file) => fs.readFileSync(file, 'utf8'));
  const legacy = 'unique historical diagnostic\n'.repeat(8);
  fs.writeFileSync(active, legacy);
  Array.from({ length: 8 }, () => writer(line));

  const [legacyArchive] = legacyArchivePaths(directory);
  assert.ok(legacyArchive, 'restored historical contents are archived without being overwritten');
  assert.equal(fs.readFileSync(legacyArchive, 'utf8'), legacy);
  assert.ok(
    archives.every((file, index) => fs.readFileSync(file, 'utf8') === archiveContents[index]),
    'existing managed archives stay intact',
  );
  const activeContents = fs.readFileSync(active, 'utf8');
  assert.match(activeContents, HEADER);
  assert.equal(activeContents.replace(HEADER, ''), line, 'the active segment is managed, current and bounded');
  assert.ok(fs.statSync(active).size <= options.maxBytes);
  assert.ok(archivePaths(directory).length > archives.length, 'later rotations create managed archives');
  assert.doesNotMatch(activeContents, /rotation deferred/);
  assert.ok(diagnostics.some((message) => /adopted unmanaged history/.test(message)));
});

test('never prunes or deletes the preserved unmanaged legacy archive', (t) => {
  const { active, directory } = logFixture(t);
  let now = Math.floor(Date.now() / 1000) * 1000;
  t.mock.method(Date, 'now', () => now);
  const line = `${TIMESTAMP} [api] ready\n`;
  const legacy = 'legacy history\n'.repeat(40);
  fs.writeFileSync(active, legacy);
  const oldTime = new Date(now - 100 * DAY_MS);
  fs.utimesSync(active, oldTime, oldTime);
  const writer = createDesktopLogWriter(active, { maxBytes: 150 });
  writer(line);
  const [legacyArchive] = legacyArchivePaths(directory);
  assert.ok(legacyArchive);
  assert.deepEqual(archivePaths(directory), []);

  writer(line);
  const [firstManaged] = archivePaths(directory);
  assert.ok(firstManaged);
  fs.utimesSync(firstManaged, oldTime, oldTime);
  now += 60 * 60 * 1000;
  writer(line);
  assert.equal(fs.existsSync(firstManaged), false, 'expired managed archives are still pruned');
  assert.ok(fs.existsSync(legacyArchive), 'the legacy archive is evidence and is never pruned');
  assert.equal(fs.readFileSync(legacyArchive, 'utf8'), legacy);
});

test('preserves a non-regular active path, drops writes and recovers once it is a regular file', (t) => {
  const { active, directory } = logFixture(t);
  const line = `${TIMESTAMP} [api] ready\n`;
  const diagnostics = [];
  const writer = createDesktopLogWriter(active, {
    maxBytes: 150,
    reportDiagnostic: (message) => diagnostics.push(message),
  });
  fs.mkdirSync(active);
  for (let index = 0; index < 5; index += 1) writer(line);
  assert.ok(fs.lstatSync(active).isDirectory(), 'the directory at the active path is left in place');
  assert.deepEqual(fs.readdirSync(active), []);
  assert.deepEqual(legacyArchivePaths(directory), []);
  assert.deepEqual(archivePaths(directory), []);
  assert.equal(diagnostics.length, 1, 'the non-regular state is reported once');
  assert.match(diagnostics[0], /active path is not a regular file/);

  fs.rmdirSync(active);
  writer(line);
  assert.ok(fs.lstatSync(active).isFile());
  assert.ok(fs.statSync(active).size <= 150);
  assert.ok(records(active).endsWith(line));
  assert.equal(diagnostics.length, 1);
});

test('does not follow a symlinked active path and recovers after the link is removed', (t) => {
  const { active, directory, root } = logFixture(t);
  const target = path.join(root, 'outside-desktop.log');
  const targetContent = 'outside evidence that must not grow\n'.repeat(10);
  fs.writeFileSync(target, targetContent);
  try {
    fs.symlinkSync(target, active, 'file');
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') {
      t.skip('file symlinks are not permitted for this user');
      return;
    }
    throw error;
  }
  const line = `${TIMESTAMP} [api] ready\n`;
  const diagnostics = [];
  const writer = createDesktopLogWriter(active, {
    maxBytes: 150,
    reportDiagnostic: (message) => diagnostics.push(message),
  });
  for (let index = 0; index < 6; index += 1) writer(line);
  assert.ok(fs.lstatSync(active).isSymbolicLink(), 'the symlink at the active path is left in place');
  assert.equal(fs.readFileSync(target, 'utf8'), targetContent, 'the symlink target is never written');
  assert.equal(fs.statSync(target).size, Buffer.byteLength(targetContent));
  assert.deepEqual(legacyArchivePaths(directory), []);
  assert.deepEqual(archivePaths(directory), []);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0], /active path is not a regular file/);

  fs.unlinkSync(active);
  writer(line);
  assert.ok(fs.lstatSync(active).isFile());
  assert.ok(fs.statSync(active).size <= 150);
  assert.ok(records(active).endsWith(line));
  assert.equal(fs.readFileSync(target, 'utf8'), targetContent, 'the symlink target stays untouched');
  assert.equal(diagnostics.length, 1);
});

test('bounds an oversized incoming line and truncates on a UTF-8 code point boundary', (t) => {
  const { active, directory } = logFixture(t);
  const maxBytes = 200;
  const line = `${TIMESTAMP} [api] ${'日志'.repeat(400)}\n`;
  const writer = createDesktopLogWriter(active, { maxBytes });
  writer(line);
  const content = fs.readFileSync(active, 'utf8');
  assert.match(content, HEADER);
  assert.ok(Buffer.byteLength(content) <= maxBytes, 'the active file stays within the budget');
  assert.ok(content.endsWith('… [truncated]\n'));
  assert.ok(content.includes('日志日志'));
  assert.ok(!content.includes('\uFFFD'), 'truncation keeps valid UTF-8');
  assert.ok(!content.includes('日志'.repeat(400)));

  for (let index = 0; index < 12; index += 1) {
    writer(`${TIMESTAMP} [api] entry ${index}\n`);
    assert.ok(fs.statSync(active).size <= maxBytes);
  }
  const archives = archivePaths(directory);
  assert.ok(archives.length > 0);
  for (const file of [active, ...archives]) {
    assert.ok(fs.statSync(file).size <= maxBytes, `${path.basename(file)} stays within the budget`);
  }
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

test('service-manager writes desktop.log through the bounded writer on every platform', (t) => {
  const { active, directory, root } = logFixture(t);
  const limit = 32 * 1024 * 1024;
  const legacySize = limit + 1024 * 1024;
  fs.writeFileSync(active, '');
  fs.truncateSync(active, legacySize);
  const env = {
    CAT_CAFE_DESKTOP_INSTANCE_ROOT: root,
    FRONTEND_PORT: '41551',
    API_SERVER_PORT: '41552',
    REDIS_PORT: '41553',
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const serviceManagerModule = require.resolve('./service-manager');
  delete require.cache[serviceManagerModule];
  t.after(() => {
    delete require.cache[serviceManagerModule];
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const ServiceManager = require(serviceManagerModule);
  assert.equal(ServiceManager.USER_DATA_DIR, root);
  assert.equal(ServiceManager.desktopLogRetention.setDays(10), true, 'retention is wired on every platform');

  const [legacyArchive] = legacyArchivePaths(directory);
  assert.ok(legacyArchive, 'an unmanaged oversized desktop.log is archived instead of appended to');
  assert.equal(fs.statSync(legacyArchive).size, legacySize, 'the archived history keeps every byte');
  assert.deepEqual(archivePaths(directory), []);
  const firstSegment = records(active);
  assert.match(firstSegment, /Warning: desktop\.log rotation adopted unmanaged history/);
  assert.match(firstSegment, /\[desktop\] Log retention set to 10 days/);
  assert.ok(fs.statSync(active).size < 64 * 1024, 'the replacement managed segment is small');

  // Fill the managed segment to the default 32 MiB budget; the next real log
  // line must rotate it into a managed archive instead of growing the active file.
  fs.truncateSync(active, limit - 4);
  assert.equal(ServiceManager.desktopLogRetention.setDays(30), true);
  const archives = archivePaths(directory);
  assert.equal(archives.length, 1, 'the full managed segment rotated into a managed archive');
  const archived = records(archives[0]);
  assert.match(archived, /Log retention set to 10 days/);
  assert.match(archived, /Warning: desktop\.log rotation adopted unmanaged history/);
  assert.match(records(active), /\[desktop\] Log retention set to 30 days/);
  assert.ok(fs.statSync(active).size < 64 * 1024);
  assert.equal(fs.statSync(legacyArchive).size, legacySize, 'the legacy archive is untouched by rotation');
});
