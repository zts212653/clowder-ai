const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

// Module initialization creates its log directory before any instance constructor.
const moduleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'service-manager-epoch-module-'));
const envKeys = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'CAT_CAFE_DESKTOP_INSTANCE_ROOT'];
const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
for (const key of envKeys.slice(0, 4)) process.env[key] = moduleRoot;
delete process.env.CAT_CAFE_DESKTOP_INSTANCE_ROOT;
delete process.env.CAT_CAFE_TARGET_STORAGE_EPOCH;
const ServiceManager = require('./service-manager');
for (const [key, value] of Object.entries(previousEnv)) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
const { activateFreshEpoch, pointerPath, requestFreshEpochOnce } = require('./storage-epoch');

after(() => fs.rmSync(moduleRoot, { recursive: true, force: true }));

function makeRoot(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function seedMirrorSource(root, name, probeFile = '.keep') {
  const dir = path.join(root, name);
  fs.mkdirSync(path.dirname(path.join(dir, probeFile)), { recursive: true });
  fs.writeFileSync(path.join(dir, probeFile), `${name}\n`, 'utf-8');
}

function makeInstall(t, { mirrors = false } = {}) {
  const root = makeRoot(t, 'service-manager-epoch-install-');
  fs.mkdirSync(path.join(root, 'packages', 'api', 'dist'), { recursive: true });
  fs.mkdirSync(path.join(root, 'packages', 'api', 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(root, 'packages', 'api', 'dist', 'index.js'), '');
  const nodeRelative = process.platform === 'win32' ? 'node/node.exe' : 'node/bin/node';
  fs.mkdirSync(path.dirname(path.join(root, nodeRelative)), { recursive: true });
  fs.writeFileSync(path.join(root, nodeRelative), '');
  if (mirrors) {
    for (const name of ['.claude', 'assets', 'guides', 'packages', 'scripts']) seedMirrorSource(root, name);
    seedMirrorSource(root, 'docs', path.join('harness-feedback', 'eval-domains', 'eval-design-gate.yaml'));
    seedMirrorSource(root, 'cat-cafe-skills', path.join('refs', 'shared-rules.md'));
    seedMirrorSource(root, 'cat-cafe-skills', path.join('custody-recognition', 'SKILL.md'));
    seedMirrorSource(root, 'plugins', path.join('github', 'plugin.yaml'));
  }
  return root;
}

function seedOldRoot(root) {
  const legacyAof = path.join(root, 'data', 'redis', 'appendonly.aof');
  fs.mkdirSync(path.dirname(legacyAof), { recursive: true });
  fs.writeFileSync(legacyAof, 'legacy-aof');
  const sentinel = path.join(root, 'project', 'sentinel.txt');
  fs.mkdirSync(path.dirname(sentinel), { recursive: true });
  fs.writeFileSync(sentinel, 'legacy-project');
  return { legacyAof, sentinel, aofMtimeMs: fs.statSync(legacyAof).mtimeMs };
}

function stubManager(manager, calls) {
  manager._getUserDataDir = () => calls.userRoot;
  manager._ensureUserDataDir = (baseDir, userDataDir) => calls.ensure.push([baseDir, userDataDir]);
  manager._waitForProjectMirrors = async (baseDir) => calls.mirrors.push(baseDir);
  manager._startRedis = async (baseDir) => calls.redis.push(baseDir);
  manager._startApiWithFallback = async (_node, baseDir) => calls.api.push(baseDir);
  manager._startNextJs = () => {};
  manager._waitForHttpReady = async () => {};
  manager.assertStartupProcessesRunning = () => {};
  manager._isPortOpen = async () => false;
  manager._startPluginNetworkBridge = async () => {};
}

function makeCalls(userRoot) {
  return { userRoot, ensure: [], mirrors: [], redis: [], api: [] };
}

test('startAll resolves a pending fresh epoch first and passes the active root to Redis, API and mirrors', async (t) => {
  const installRoot = makeInstall(t);
  const userRoot = makeRoot(t, 'service-manager-epoch-user-');
  const legacy = seedOldRoot(userRoot);
  requestFreshEpochOnce(userRoot);
  const calls = makeCalls(userRoot);
  const manager = new ServiceManager(installRoot, { frontendPort: 5200, apiPort: 3200, redisPort: 6300 });
  stubManager(manager, calls);

  await manager.startAll();
  const activeRoot = path.join(userRoot, 'epochs', 'v2');
  assert.deepEqual(calls.redis, [activeRoot], 'Redis --dir must use the active epoch root');
  assert.deepEqual(calls.api, [activeRoot], 'the API env must be built for the active epoch root');
  assert.deepEqual(calls.mirrors, [activeRoot], 'project mirrors must be materialized in the active epoch root');
  assert.deepEqual(calls.ensure, [[activeRoot, userRoot]], 'layout goes to the epoch root, never the legacy root');
  assert.equal(manager.activeStorageRoot, activeRoot);
  assert.equal(manager.storageEpoch.activeEpoch, 2);
  assert.equal(manager.storageEpoch.activeRelativeRoot, 'epochs/v2');
  assert.equal(fs.existsSync(pointerPath(userRoot)), true, 'startAll persists the activated epoch pointer');
  assert.equal(fs.readFileSync(legacy.legacyAof, 'utf8'), 'legacy-aof', 'old Redis AOF is not renamed or modified');
  assert.equal(fs.statSync(legacy.legacyAof).mtimeMs, legacy.aofMtimeMs);
  assert.equal(fs.existsSync(path.join(userRoot, 'epochs', 'v1')), false);

  const env = manager._buildApiEnv(activeRoot);
  assert.equal(env.CAT_CAFE_STORAGE_EPOCH, '2');
  assert.equal(env.CAT_CAFE_STORAGE_EPOCH_FILE, pointerPath(userRoot));
  const legacyRoots = JSON.parse(env.CAT_CAFE_LEGACY_STORAGE_ROOTS);
  assert.equal(legacyRoots.length, 1);
  assert.equal(legacyRoots[0].id, 'legacy-epoch-1');
  assert.equal(legacyRoots[0].epoch, 1);
  assert.equal(legacyRoots[0].relativeRoot, '.');
  assert.equal(legacyRoots[0].root, userRoot);
  assert.equal(legacyRoots[0].dismissed, false);
  assert.equal(typeof legacyRoots[0].detectedAt, 'number');
  assert.ok(Number.isFinite(legacyRoots[0].detectedAt));
  assert.equal(env.CAT_CAFE_STATE_ROOT, path.join(activeRoot, 'project'));
  assert.equal(env.UPLOAD_DIR, path.join(activeRoot, 'uploads'));
  assert.equal(env.EVIDENCE_DB, path.join(activeRoot, 'evidence.sqlite'));
  assert.equal(env.LOG_DIR, path.join(activeRoot, 'data', 'logs', 'api'));
  assert.equal(env.TRANSCRIPT_DATA_DIR, path.join(activeRoot, 'data', 'transcripts'));
  assert.equal(env.CONNECTOR_MEDIA_DIR, path.join(activeRoot, 'data', 'connector-media'));
  assert.equal(manager._buildApiEnv(activeRoot, userRoot).CAT_CAFE_STORAGE_EPOCH, '2');
  assert.equal(manager._ownedRedisStopContext().expectedDataDir, path.join(activeRoot, 'data', 'redis'));

  // The next launch has no pending request: it stays on the same epoch and does not
  // allocate another slot.
  await manager.startAll();
  assert.equal(calls.redis[1], activeRoot);
  assert.equal(calls.api[1], activeRoot);
  assert.equal(fs.existsSync(path.join(userRoot, 'epochs', 'v3')), false);
  assert.equal(manager.storageEpoch.activeEpoch, 2);
});

test('CAT_CAFE_TARGET_STORAGE_EPOCH activates a new slot during startAll and is reported in the API env', async (t) => {
  const installRoot = makeInstall(t);
  const userRoot = makeRoot(t, 'service-manager-epoch-target-');
  const legacy = seedOldRoot(userRoot);
  const calls = makeCalls(userRoot);
  const manager = new ServiceManager(installRoot, { frontendPort: 5200, apiPort: 3200, redisPort: 6300 });
  stubManager(manager, calls);
  const previousTarget = process.env.CAT_CAFE_TARGET_STORAGE_EPOCH;
  try {
    process.env.CAT_CAFE_TARGET_STORAGE_EPOCH = '2';
    await manager.startAll();
  } finally {
    if (previousTarget === undefined) delete process.env.CAT_CAFE_TARGET_STORAGE_EPOCH;
    else process.env.CAT_CAFE_TARGET_STORAGE_EPOCH = previousTarget;
  }
  const activeRoot = path.join(userRoot, 'epochs', 'v2');
  assert.equal(manager.storageEpoch.activeEpoch, 2);
  assert.deepEqual(calls.redis, [activeRoot]);
  assert.deepEqual(calls.api, [activeRoot]);
  const env = manager._buildApiEnv(activeRoot);
  assert.equal(env.CAT_CAFE_STORAGE_EPOCH, '2');
  assert.equal(JSON.parse(env.CAT_CAFE_LEGACY_STORAGE_ROOTS)[0].root, userRoot);
  assert.equal(fs.readFileSync(legacy.legacyAof, 'utf8'), 'legacy-aof');
  assert.equal(fs.existsSync(path.join(userRoot, 'project', 'pnpm-workspace.yaml')), false);
});

test('_buildApiEnv can recover the pointer owner from an epoch slot without a cached startAll state', (t) => {
  const installRoot = makeInstall(t);
  const userRoot = makeRoot(t, 'service-manager-epoch-env-');
  seedOldRoot(userRoot);
  activateFreshEpoch(userRoot, { now: Date.parse('2026-06-01T00:00:00.000Z') });
  const epochRoot = path.join(userRoot, 'epochs', 'v2');
  const manager = new ServiceManager(installRoot, { frontendPort: 5200, apiPort: 3200, redisPort: 6300 });
  const env = manager._buildApiEnv(epochRoot);
  assert.equal(env.CAT_CAFE_STORAGE_EPOCH, '2');
  assert.equal(env.CAT_CAFE_STORAGE_EPOCH_FILE, pointerPath(userRoot));
  const legacyRoots = JSON.parse(env.CAT_CAFE_LEGACY_STORAGE_ROOTS);
  assert.equal(legacyRoots[0].root, userRoot);
  assert.equal(legacyRoots[0].relativeRoot, '.');
  assert.equal(legacyRoots[0].detectedAt, Date.parse('2026-06-01T00:00:00.000Z'));
  assert.equal(env.CAT_CAFE_STATE_ROOT, path.join(epochRoot, 'project'));
  assert.equal(env.UPLOAD_DIR, path.join(epochRoot, 'uploads'));
  assert.equal(env.EVIDENCE_DB, path.join(epochRoot, 'evidence.sqlite'));
  assert.equal(env.LOG_DIR, path.join(epochRoot, 'data', 'logs', 'api'));
  assert.equal(env.TRANSCRIPT_DATA_DIR, path.join(epochRoot, 'data', 'transcripts'));
  assert.equal(env.CAT_CAFE_RUNTIME_ROOT, installRoot);
});

test('_buildApiEnv keeps genesis behavior for a root with no pointer', (t) => {
  const installRoot = makeInstall(t);
  const userRoot = makeRoot(t, 'service-manager-epoch-genesis-');
  const manager = new ServiceManager(installRoot, { frontendPort: 5200, apiPort: 3200, redisPort: 6300 });
  const env = manager._buildApiEnv(userRoot);
  assert.equal(env.CAT_CAFE_STORAGE_EPOCH, '1');
  assert.equal(env.CAT_CAFE_STORAGE_EPOCH_FILE, pointerPath(userRoot));
  assert.deepEqual(JSON.parse(env.CAT_CAFE_LEGACY_STORAGE_ROOTS), []);
  assert.equal(env.CAT_CAFE_STATE_ROOT, path.join(userRoot, 'project'));
  assert.equal(env.UPLOAD_DIR, path.join(userRoot, 'uploads'));
  assert.equal(fs.existsSync(pointerPath(userRoot)), false, 'reading the env must not create a pointer');
});

test('_ensureUserDataDir materializes the epoch layout under the new slot and leaves the legacy root alone', (t) => {
  const installRoot = makeInstall(t, { mirrors: true });
  const userRoot = makeRoot(t, 'service-manager-epoch-layout-');
  const legacy = seedOldRoot(userRoot);
  activateFreshEpoch(userRoot);
  const activeRoot = path.join(userRoot, 'epochs', 'v2');
  const manager = new ServiceManager(installRoot, { frontendPort: 5200, apiPort: 3200, redisPort: 6300 });
  manager._ensureUserDataDir(activeRoot, userRoot);

  for (const relative of [
    'data/redis',
    'data/logs/api',
    'data/transcripts',
    'data/connector-media',
    'uploads',
    'project',
    'project/.cat-cafe',
    'project/pnpm-workspace.yaml',
    'project/plugins/github/plugin.yaml',
    'project/docs/harness-feedback/eval-domains/eval-design-gate.yaml',
  ]) {
    assert.equal(fs.existsSync(path.join(activeRoot, relative)), true, `${relative} must exist in the new epoch slot`);
  }
  assert.equal(
    fs.existsSync(path.join(activeRoot, 'data', 'redis', 'appendonly.aof')),
    false,
    'the new slot has no old data',
  );
  // The old root's data and project tree are not recreated or modified by the epoch layout.
  assert.equal(fs.readFileSync(legacy.legacyAof, 'utf8'), 'legacy-aof');
  assert.equal(fs.statSync(legacy.legacyAof).mtimeMs, legacy.aofMtimeMs);
  assert.equal(fs.readFileSync(legacy.sentinel, 'utf8'), 'legacy-project');
  assert.equal(fs.existsSync(path.join(userRoot, 'project', 'pnpm-workspace.yaml')), false);
  assert.equal(fs.existsSync(path.join(userRoot, 'project', '.cat-cafe')), false);
  assert.equal(fs.existsSync(path.join(userRoot, 'uploads')), false);
  assert.equal(fs.existsSync(path.join(userRoot, 'data', 'logs')), false);
});

test('_buildApiEnv points shadow Redis at the active slot temp dir and bundled portable binary', (t) => {
  const installRoot = makeInstall(t);
  const userRoot = makeRoot(t, 'service-manager-epoch-migration-env-');
  const activeRoot = path.join(userRoot, 'epochs', 'v2');
  const platformSeg = process.platform === 'win32' ? 'windows' : `darwin-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;
  const portableRedis = path.join(
    installRoot,
    '.cat-cafe',
    'redis',
    platformSeg,
    process.platform === 'win32' ? 'redis-server.exe' : 'redis-server',
  );
  const manager = new ServiceManager(installRoot, { frontendPort: 5200, apiPort: 3200, redisPort: 6300 });
  const previousExplicit = process.env.CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER;
  delete process.env.CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER;
  try {
    const expectedTmp = path.join(activeRoot, 'data', 'legacy-migration', 'shadow-tmp');
    // Without a bundled binary the env still gets the slot-local temp root but
    // never advertises a redis-server path that does not exist.
    const withoutBinary = manager._buildApiEnv(activeRoot);
    assert.equal(withoutBinary.CAT_CAFE_LEGACY_MIGRATION_TMPDIR, expectedTmp);
    assert.equal(
      Object.hasOwn(withoutBinary, 'CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER'),
      false,
      'no bundled binary means no injected redis-server override',
    );

    fs.mkdirSync(path.dirname(portableRedis), { recursive: true });
    fs.writeFileSync(portableRedis, '');
    const withBinary = manager._buildApiEnv(activeRoot);
    assert.equal(withBinary.CAT_CAFE_LEGACY_MIGRATION_TMPDIR, expectedTmp);
    assert.equal(withBinary.CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER, portableRedis);
    assert.equal(manager._portableRedisLocation().portableRedis, portableRedis);
    assert.equal(manager._portableRedisLocation().redisDir, path.dirname(portableRedis));

    // An external explicit override wins: _buildApiEnv must not inject/replace it.
    process.env.CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER = path.join(userRoot, 'custom-redis-server');
    const overridden = manager._buildApiEnv(activeRoot);
    assert.equal(Object.hasOwn(overridden, 'CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER'), false);
    assert.equal(overridden.CAT_CAFE_LEGACY_MIGRATION_TMPDIR, expectedTmp);
  } finally {
    if (previousExplicit === undefined) delete process.env.CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER;
    else process.env.CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER = previousExplicit;
  }
});

test('_startRedis and _buildApiEnv resolve the same platform portable Redis location', (t) => {
  const installRoot = makeInstall(t);
  const userRoot = makeRoot(t, 'service-manager-epoch-redis-location-');
  const manager = new ServiceManager(installRoot, { frontendPort: 5200, apiPort: 3200, redisPort: 6300 });
  const { redisDir, portableRedis } = manager._portableRedisLocation();
  const platformSeg = process.platform === 'win32' ? 'windows' : `darwin-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;
  assert.equal(redisDir, path.join(installRoot, '.cat-cafe', 'redis', platformSeg));
  assert.equal(
    portableRedis,
    path.join(
      installRoot,
      '.cat-cafe',
      'redis',
      platformSeg,
      process.platform === 'win32' ? 'redis-server.exe' : 'redis-server',
    ),
  );
  fs.mkdirSync(redisDir, { recursive: true });
  fs.writeFileSync(portableRedis, '');
  const previousExplicit = process.env.CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER;
  delete process.env.CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER;
  try {
    assert.equal(manager._buildApiEnv(userRoot).CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER, portableRedis);
  } finally {
    if (previousExplicit === undefined) delete process.env.CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER;
    else process.env.CAT_CAFE_LEGACY_MIGRATION_REDIS_SERVER = previousExplicit;
  }
});
