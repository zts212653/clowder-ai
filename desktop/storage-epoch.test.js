const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  POINTER_FILE,
  TARGET_EPOCH_ENV,
  activateFreshEpoch,
  buildStorageEpochEnv,
  consumeFreshEpochRequest,
  dismissLegacySource,
  freshRequestPath,
  pointerPath,
  readStorageEpochPointer,
  requestFreshEpochOnce,
  resolveActiveEpochRoot,
} = require('./storage-epoch');

function makeRoot(t, prefix = 'storage-epoch-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function cleanEnv(overrides = {}) {
  const env = { ...process.env };
  delete env[TARGET_EPOCH_ENV];
  return { ...env, ...overrides };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function seedLegacyRoot(root) {
  const files = [
    ['data/redis/appendonly.aof', 'legacy-aof-fixture'],
    ['data/logs/desktop.log', 'legacy desktop log'],
    ['project/sentinel.txt', 'legacy project state'],
    ['uploads/old-upload.txt', 'legacy upload'],
    ['evidence.sqlite', 'legacy evidence'],
    ['telemetry-salt.txt', 'legacy-salt'],
  ];
  for (const [relative, content] of files) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
  }
  return Object.fromEntries(
    files.map(([relative]) => {
      const file = path.join(root, relative);
      return [relative, { content: fs.readFileSync(file, 'utf8'), mtimeMs: fs.statSync(file).mtimeMs }];
    }),
  );
}

function assertLegacyRootUntouched(root, snapshot) {
  for (const [relative, expected] of Object.entries(snapshot)) {
    const file = path.join(root, relative);
    assert.equal(fs.existsSync(file), true, `${relative} must still exist in place`);
    assert.equal(fs.readFileSync(file, 'utf8'), expected.content, `${relative} content must be untouched`);
    assert.equal(fs.statSync(file).mtimeMs, expected.mtimeMs, `${relative} mtime must be untouched`);
  }
  assert.equal(fs.existsSync(path.join(root, 'epochs', 'v1')), false, 'the legacy root is never moved into epochs/v1');
}

function runChild(script, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(`child exited ${code}: ${stderr}`))));
  });
}

test('genesis install without a pointer keeps using userDataDir itself without writing files', (t) => {
  const root = makeRoot(t);
  seedLegacyRoot(root);
  const result = resolveActiveEpochRoot(root, { env: {} });
  assert.equal(result.userDataDir, root);
  assert.equal(result.activeEpoch, 1);
  assert.equal(result.activeRelativeRoot, '.');
  assert.equal(result.activeRoot, root);
  assert.deepEqual(result.legacySources, []);
  assert.equal(result.pointer.schemaVersion, 1);
  assert.equal(result.activated, false);
  assert.equal(fs.existsSync(pointerPath(root)), false, 'genesis never requires a pointer file');
  assert.equal(fs.existsSync(path.join(root, 'epochs')), false, 'genesis creates no epoch directory');
  assert.equal(fs.existsSync(freshRequestPath(root)), false);
  assertLegacyRootUntouched(root, seedSnapshot(root));

  const read = readStorageEpochPointer(root);
  assert.equal(read.exists, false);
  assert.equal(read.corrupt, false);
  assert.equal(read.pointer, null);
});

function seedSnapshot(root) {
  const files = [
    'data/redis/appendonly.aof',
    'data/logs/desktop.log',
    'project/sentinel.txt',
    'uploads/old-upload.txt',
    'evidence.sqlite',
    'telemetry-salt.txt',
  ];
  return Object.fromEntries(
    files.map((relative) => {
      const file = path.join(root, relative);
      return [relative, { content: fs.readFileSync(file, 'utf8'), mtimeMs: fs.statSync(file).mtimeMs }];
    }),
  );
}

test('requestFreshEpochOnce writes only a marker; the next resolve consumes it once and seals the old root', (t) => {
  const root = makeRoot(t);
  seedLegacyRoot(root);
  const snapshot = seedSnapshot(root);
  const request = requestFreshEpochOnce(root, { now: Date.parse('2026-02-03T04:05:06.000Z') });
  assert.equal(request.baseEpoch, 1);
  assert.equal(request.scope, 'single-launch');
  assert.equal(fs.existsSync(freshRequestPath(root)), true);
  assert.equal(fs.existsSync(pointerPath(root)), false, 'the request itself does not activate an epoch');
  assert.equal(fs.existsSync(path.join(root, 'epochs')), false, 'the request moves no directory');

  const first = resolveActiveEpochRoot(root, {
    env: {},
    now: Date.parse('2026-02-03T04:05:07.000Z'),
  });
  assert.equal(first.activeEpoch, 2);
  assert.equal(first.activeRelativeRoot, 'epochs/v2');
  assert.equal(first.activeRoot, path.join(root, 'epochs', 'v2'));
  assert.equal(first.activated, true);
  assert.equal(first.appliedRequest, true);
  assert.equal(first.consumedRequest, true);
  assert.equal(fs.existsSync(path.join(root, 'epochs', 'v2')), true);
  assert.equal(fs.existsSync(freshRequestPath(root)), false, 'the one-shot marker is consumed');
  assertLegacyRootUntouched(root, snapshot);

  const pointer = readJson(pointerPath(root));
  assert.deepEqual(
    { ...pointer, legacySources: pointer.legacySources.map(({ detectedAt, ...rest }) => rest) },
    {
      schemaVersion: 1,
      currentEpoch: 2,
      activeEpoch: 2,
      activeRelativeRoot: 'epochs/v2',
      legacySources: [
        {
          id: 'legacy-epoch-1',
          epoch: 1,
          relativeRoot: '.',
          dismissed: false,
        },
      ],
    },
  );
  assert.equal(pointer.legacySources[0].detectedAt, Date.parse('2026-02-03T04:05:07.000Z'));
  assert.equal(first.legacySources[0].root, root);
  assert.equal(first.pointerFile, pointerPath(root));

  const second = resolveActiveEpochRoot(root, { env: {} });
  assert.equal(second.activeEpoch, 2, 'a consumed request must not advance another epoch');
  assert.equal(second.activated, false);
  assert.equal(fs.existsSync(path.join(root, 'epochs', 'v3')), false);
  assert.equal(readJson(pointerPath(root)).legacySources.length, 1);
  assertLegacyRootUntouched(root, snapshot);
});

test('consumeFreshEpochRequest is single-use and tolerate an unreadable marker', (t) => {
  const root = makeRoot(t);
  requestFreshEpochOnce(root);
  const consumed = consumeFreshEpochRequest(root);
  assert.equal(consumed.scope, 'single-launch');
  assert.equal(fs.existsSync(freshRequestPath(root)), false);
  assert.equal(consumeFreshEpochRequest(root), null);

  fs.writeFileSync(freshRequestPath(root), '{not-json', 'utf8');
  assert.equal(consumeFreshEpochRequest(root), null);
  assert.equal(fs.existsSync(freshRequestPath(root)), false, 'a corrupt marker is removed instead of retrying forever');
  assert.equal(resolveActiveEpochRoot(root, { env: {} }).activeEpoch, 1);
});

test('activateFreshEpoch creates sequential slots and keeps every earlier root readable in place', (t) => {
  const root = makeRoot(t);
  seedLegacyRoot(root);
  const snapshot = seedSnapshot(root);

  const first = activateFreshEpoch(root, { env: {}, now: Date.parse('2026-03-01T00:00:00.000Z') });
  assert.equal(first.activeEpoch, 2);
  assert.equal(first.activeRoot, path.join(root, 'epochs', 'v2'));
  assert.equal(fs.existsSync(path.join(root, 'epochs', 'v2')), true);
  assert.equal(first.legacySources.length, 1);
  assert.equal(first.legacySources[0].relativeRoot, '.');
  assert.equal(first.legacySources[0].root, root);

  // Simulate the v2 slot having its own data; the next activation must seal v2 too.
  fs.mkdirSync(path.join(root, 'epochs', 'v2', 'data', 'redis'), { recursive: true });
  fs.writeFileSync(path.join(root, 'epochs', 'v2', 'data', 'redis', 'appendonly.aof'), 'epoch-2-data');
  const second = activateFreshEpoch(root, { env: {}, now: Date.parse('2026-03-02T00:00:00.000Z') });
  assert.equal(second.activeEpoch, 3);
  assert.equal(second.activeRoot, path.join(root, 'epochs', 'v3'));
  assert.deepEqual(
    second.legacySources.map(({ relativeRoot, epoch }) => ({ relativeRoot, epoch })),
    [
      { relativeRoot: '.', epoch: 1 },
      { relativeRoot: 'epochs/v2', epoch: 2 },
    ],
  );
  assert.equal(second.legacySources[1].root, path.join(root, 'epochs', 'v2'));
  assert.equal(
    fs.readFileSync(path.join(root, 'epochs', 'v2', 'data', 'redis', 'appendonly.aof'), 'utf8'),
    'epoch-2-data',
  );
  assertLegacyRootUntouched(root, snapshot);
  assert.equal(readJson(pointerPath(root)).activeEpoch, 3);
});

test('activateFreshEpoch is idempotent for a retried intent via fromEpoch', (t) => {
  const root = makeRoot(t);
  const first = activateFreshEpoch(root, { fromEpoch: 1 });
  assert.equal(first.activeEpoch, 2);
  const retried = activateFreshEpoch(root, { fromEpoch: 1 });
  assert.equal(retried.activeEpoch, 2);
  assert.equal(retried.activated, false);
  assert.equal(retried.alreadyActive, true);
  assert.equal(fs.existsSync(path.join(root, 'epochs', 'v3')), false);
  assert.equal(readJson(pointerPath(root)).legacySources.length, 1);

  // A new intent after activation still allocates exactly one more epoch.
  const third = activateFreshEpoch(root, { fromEpoch: 2 });
  assert.equal(third.activeEpoch, 3);
  assert.equal(third.activated, true);
});

test('CAT_CAFE_TARGET_STORAGE_EPOCH creates and seals only when above the active epoch', (t) => {
  const root = makeRoot(t);
  seedLegacyRoot(root);
  const snapshot = seedSnapshot(root);
  const env = { [TARGET_EPOCH_ENV]: '2' };
  const first = resolveActiveEpochRoot(root, { env });
  assert.equal(first.activeEpoch, 2);
  assert.equal(first.activeRoot, path.join(root, 'epochs', 'v2'));
  assert.equal(first.activeRelativeRoot, 'epochs/v2');
  assert.equal(first.activated, true);
  assert.equal(first.appliedTargetEpoch, 2);
  assert.equal(first.appliedRequest, false);
  assert.equal(first.legacySources.length, 1);
  assert.equal(first.legacySources[0].relativeRoot, '.');
  assertLegacyRootUntouched(root, snapshot);

  const repeated = resolveActiveEpochRoot(root, { env });
  assert.equal(repeated.activeEpoch, 2);
  assert.equal(repeated.activated, false);
  assert.equal(fs.existsSync(path.join(root, 'epochs', 'v3')), false);

  const lower = resolveActiveEpochRoot(root, { env: { [TARGET_EPOCH_ENV]: '1' } });
  assert.equal(lower.activeEpoch, 2);
  assert.equal(lower.activated, false);

  const invalid = resolveActiveEpochRoot(root, { env: { [TARGET_EPOCH_ENV]: 'not-a-number' } });
  assert.equal(invalid.activeEpoch, 2);
  assert.equal(invalid.activated, false);
  assert.ok(invalid.warnings.some((warning) => warning.includes(TARGET_EPOCH_ENV)));

  // Target above the active epoch and above existing slots: honored as requested.
  const third = resolveActiveEpochRoot(root, { env: { [TARGET_EPOCH_ENV]: '4' } });
  assert.equal(third.activeEpoch, 4);
  assert.equal(third.activeRoot, path.join(root, 'epochs', 'v4'));
  assert.deepEqual(
    third.legacySources.map((source) => source.relativeRoot),
    ['.', 'epochs/v2'],
  );
});

test('a pending fresh request takes precedence over the target floor and is consumed with it', (t) => {
  const root = makeRoot(t);
  // Request at genesis + target 3: effective epoch is max(target, current + 1) = 3.
  requestFreshEpochOnce(root);
  const combined = resolveActiveEpochRoot(root, { env: { [TARGET_EPOCH_ENV]: '3' } });
  assert.equal(combined.activeEpoch, 3);
  assert.equal(combined.appliedRequest, true);
  assert.equal(combined.appliedTargetEpoch, 3);
  assert.equal(combined.consumedRequest, true);
  assert.equal(fs.existsSync(freshRequestPath(root)), false);
  assert.equal(combined.legacySources.length, 1);

  // A later request with a target that is already satisfied still advances one epoch.
  requestFreshEpochOnce(root);
  assert.equal(readJson(freshRequestPath(root)).baseEpoch, 3);
  const next = resolveActiveEpochRoot(root, { env: { [TARGET_EPOCH_ENV]: '2' } });
  assert.equal(next.activeEpoch, 4);
  assert.equal(next.appliedRequest, true);
  assert.equal(next.appliedTargetEpoch, null);
  assert.equal(fs.existsSync(freshRequestPath(root)), false);
});

test('a request whose base epoch is already past (crashed/concurrent activation) is consumed without another epoch', (t) => {
  const root = makeRoot(t);
  requestFreshEpochOnce(root); // baseEpoch 1
  activateFreshEpoch(root); // pointer now epoch 2, request marker still present
  assert.equal(fs.existsSync(freshRequestPath(root)), true);
  const resolved = resolveActiveEpochRoot(root, { env: {} });
  assert.equal(resolved.activeEpoch, 2);
  assert.equal(resolved.activated, false);
  assert.equal(resolved.requestAlreadyApplied, true);
  assert.equal(resolved.consumedRequest, true);
  assert.equal(fs.existsSync(freshRequestPath(root)), false);
  assert.equal(fs.existsSync(path.join(root, 'epochs', 'v3')), false);
});

test('readOnly resolution never consumes a request or applies the target env', (t) => {
  const root = makeRoot(t);
  requestFreshEpochOnce(root);
  const state = resolveActiveEpochRoot(root, { env: { [TARGET_EPOCH_ENV]: '5' }, readOnly: true });
  assert.equal(state.activeEpoch, 1);
  assert.equal(state.activeRoot, root);
  assert.equal(state.activated, false);
  assert.equal(fs.existsSync(freshRequestPath(root)), true);
  assert.equal(fs.existsSync(pointerPath(root)), false);
  assert.equal(fs.existsSync(path.join(root, 'epochs')), false);

  const applied = resolveActiveEpochRoot(root, { env: { [TARGET_EPOCH_ENV]: '5' } });
  assert.equal(applied.activeEpoch, 5);
  assert.equal(applied.appliedRequest, true);
});

test('a corrupt pointer falls back to genesis without deleting or rewriting the file, then is preserved as a backup before activation', (t) => {
  const root = makeRoot(t);
  seedLegacyRoot(root);
  const snapshot = seedSnapshot(root);
  const corrupt = '{"schemaVersion":1,"activeEpoch":2, "activeRelativeRoot": "../outside"';
  fs.writeFileSync(pointerPath(root), corrupt, 'utf8');

  const fallback = resolveActiveEpochRoot(root, {
    env: {},
    log: () => {},
    now: Date.parse('2026-04-01T00:00:00.000Z'),
  });
  assert.equal(fallback.activeEpoch, 1);
  assert.equal(fallback.activeRoot, root);
  assert.equal(fallback.activated, false);
  assert.ok(fallback.warnings.length > 0);
  assert.equal(fs.readFileSync(pointerPath(root), 'utf8'), corrupt, 'corrupt pointer is left exactly as found');
  assertLegacyRootUntouched(root, snapshot);

  const read = readStorageEpochPointer(root);
  assert.equal(read.exists, true);
  assert.equal(read.corrupt, true);
  assert.equal(read.pointer, null);

  const activated = activateFreshEpoch(root, { env: {}, log: () => {} });
  assert.equal(activated.activeEpoch, 2);
  assert.equal(activated.activeRoot, path.join(root, 'epochs', 'v2'));
  const backups = fs
    .readdirSync(root)
    .filter((name) => name.startsWith(`${POINTER_FILE}.corrupt-`) && name.endsWith('.bak'));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(root, backups[0]), 'utf8'), corrupt, 'the corrupt pointer is preserved');
  const pointer = readJson(pointerPath(root));
  assert.equal(pointer.schemaVersion, 1);
  assert.equal(pointer.activeEpoch, 2);
  assert.equal(pointer.legacySources.length, 1);
  assert.equal(pointer.legacySources[0].relativeRoot, '.');
  assertLegacyRootUntouched(root, snapshot);

  // Unsupported schemaVersion is treated as corrupt too, and path escapes are rejected.
  const other = makeRoot(t);
  fs.writeFileSync(
    pointerPath(other),
    JSON.stringify({
      schemaVersion: 99,
      currentEpoch: 7,
      activeEpoch: 7,
      activeRelativeRoot: 'epochs/v7',
      legacySources: [],
    }),
  );
  const unsupported = resolveActiveEpochRoot(other, { env: {}, log: () => {} });
  assert.equal(unsupported.activeEpoch, 1);
  assert.equal(unsupported.activeRoot, other);
  assert.ok(unsupported.warnings.length > 0);
  assert.equal(readJson(pointerPath(other)).schemaVersion, 99, 'unsupported pointer is not rewritten by a read');

  const escapeRoot = makeRoot(t);
  const escapeContent = JSON.stringify({
    schemaVersion: 1,
    currentEpoch: 2,
    activeEpoch: 2,
    activeRelativeRoot: '../outside',
    legacySources: [{ id: 'evil', epoch: 1, relativeRoot: '../outside' }],
  });
  fs.writeFileSync(pointerPath(escapeRoot), escapeContent, 'utf8');
  const escaped = resolveActiveEpochRoot(escapeRoot, { env: {}, log: () => {} });
  assert.equal(escaped.activeEpoch, 1);
  assert.equal(escaped.activeRoot, escapeRoot);
  assert.deepEqual(escaped.legacySources, []);
  assert.equal(fs.readFileSync(pointerPath(escapeRoot), 'utf8'), escapeContent);
});

test('legacy sources from the pointer are sanitized, resolved absolutely and readable by the API env', (t) => {
  const root = makeRoot(t);
  const active = activateFreshEpoch(root, { now: Date.parse('2026-05-01T00:00:00.000Z') });
  const dismissed = dismissLegacySource(root, 'legacy-epoch-1');
  assert.equal(dismissed.changed, true);
  assert.equal(dismissed.legacySources[0].dismissed, true);
  assert.equal(readJson(pointerPath(root)).legacySources[0].dismissed, true);

  const state = resolveActiveEpochRoot(root, { env: {} });
  const env = buildStorageEpochEnv(state);
  assert.equal(env.CAT_CAFE_STORAGE_EPOCH, '2');
  assert.equal(env.CAT_CAFE_STORAGE_EPOCH_FILE, pointerPath(root));
  const legacyRoots = JSON.parse(env.CAT_CAFE_LEGACY_STORAGE_ROOTS);
  assert.equal(legacyRoots.length, 1);
  assert.deepEqual(legacyRoots[0], {
    id: 'legacy-epoch-1',
    epoch: 1,
    relativeRoot: '.',
    root,
    detectedAt: active.legacySources[0].detectedAt,
    dismissed: true,
  });

  const broken = JSON.parse(
    JSON.stringify({
      ...state.pointer,
      legacySources: [
        { id: 'legacy-epoch-1', epoch: 1, relativeRoot: '.', detectedAt: null, dismissed: false },
        { id: 'dup', epoch: 1, relativeRoot: '.', detectedAt: null, dismissed: false },
        { id: 'escape', epoch: 1, relativeRoot: '../../etc', detectedAt: null, dismissed: false },
        'not-an-object',
      ],
    }),
  );
  fs.writeFileSync(pointerPath(root), JSON.stringify(broken), 'utf8');
  const sanitized = readStorageEpochPointer(root);
  assert.equal(sanitized.corrupt, false);
  assert.equal(sanitized.pointer.legacySources.length, 1, 'duplicates and escapes are ignored');
  assert.ok(sanitized.warnings.length >= 3);
});

test('concurrent launches consuming one fresh request activate exactly one new epoch', async (t) => {
  const root = makeRoot(t);
  requestFreshEpochOnce(root);
  const modulePath = path.join(__dirname, 'storage-epoch.js');
  const script = [
    `const { resolveActiveEpochRoot } = require(${JSON.stringify(modulePath)});`,
    `const result = resolveActiveEpochRoot(${JSON.stringify(root)}, { env: {} });`,
    `process.stdout.write(JSON.stringify({ activeEpoch: result.activeEpoch, activeRoot: result.activeRoot, activated: result.activated, legacy: result.legacySources.length }));`,
  ].join('\n');
  const env = cleanEnv();
  const outputs = await Promise.all(Array.from({ length: 4 }, () => runChild(script, env)));
  const results = outputs.map((output) => JSON.parse(output));
  for (const result of results) {
    assert.equal(result.activeEpoch, 2);
    assert.equal(result.activeRoot, path.join(root, 'epochs', 'v2'));
    assert.equal(result.legacy, 1);
  }
  assert.equal(results.filter((result) => result.activated).length, 1, 'only one launch owns the activation');
  assert.equal(fs.existsSync(path.join(root, 'epochs', 'v3')), false);
  assert.equal(fs.existsSync(path.join(root, 'epochs', 'v4')), false);
  assert.equal(fs.existsSync(freshRequestPath(root)), false);
  assert.deepEqual(fs.readdirSync(path.join(root, 'epochs')), ['v2']);
  assert.equal(readJson(pointerPath(root)).activeEpoch, 2);
});

test('concurrent launches with the same target epoch converge on one slot', async (t) => {
  const root = makeRoot(t);
  const modulePath = path.join(__dirname, 'storage-epoch.js');
  const script = [
    `const { resolveActiveEpochRoot } = require(${JSON.stringify(modulePath)});`,
    `const result = resolveActiveEpochRoot(${JSON.stringify(root)}, { env: { CAT_CAFE_TARGET_STORAGE_EPOCH: '2' } });`,
    `process.stdout.write(JSON.stringify({ activeEpoch: result.activeEpoch, activeRoot: result.activeRoot, activated: result.activated }));`,
  ].join('\n');
  const env = cleanEnv({ [TARGET_EPOCH_ENV]: '2' });
  const outputs = await Promise.all(Array.from({ length: 3 }, () => runChild(script, env)));
  const results = outputs.map((output) => JSON.parse(output));
  for (const result of results) {
    assert.equal(result.activeEpoch, 2);
    assert.equal(result.activeRoot, path.join(root, 'epochs', 'v2'));
  }
  assert.equal(results.filter((result) => result.activated).length, 1);
  assert.deepEqual(fs.readdirSync(path.join(root, 'epochs')), ['v2']);
  assert.equal(readJson(pointerPath(root)).legacySources.length, 1);
});
