const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

const moduleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-safe-mode-'));
const envKeys = [
  'HOME',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'CAT_CAFE_DESKTOP_INSTANCE_ROOT',
  'CAT_CAFE_SAFE_MODE',
  'MEMORY_STORE',
];
const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
for (const key of ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA']) process.env[key] = moduleRoot;
delete process.env.CAT_CAFE_DESKTOP_INSTANCE_ROOT;
delete process.env.CAT_CAFE_SAFE_MODE;
delete process.env.MEMORY_STORE;

class FakeProc extends EventEmitter {
  constructor() {
    super();
    this.killed = false;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
  }
  kill() {
    this.killed = true;
  }
}

// Capture the env ServiceManager hands to its children instead of spawning them:
// this sandbox cannot create piped stdio, and the contract under test is the env.
const spawned = [];
const childProcess = require('node:child_process');
const realSpawn = childProcess.spawn;
childProcess.spawn = (_cmd, _args, options) => {
  spawned.push({ env: { ...(options?.env || {}) } });
  return new FakeProc();
};
const ServiceManager = require('./service-manager');
const windowsUserPath = require('./windows-user-path');
const { requestSafeModeOnce, safeModeConsentPath } = require('./safe-mode-consent');
childProcess.spawn = realSpawn;

after(() => {
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    fs.rmSync(moduleRoot, { recursive: true, force: true });
  } catch {}
});

function tempRoot(label) {
  return fs.mkdtempSync(path.join(moduleRoot, `${label}-`));
}

function managerFor(root, options = {}) {
  const userDataDir = path.join(root, 'userdata');
  fs.mkdirSync(userDataDir, { recursive: true });
  const manager = new ServiceManager(root, {
    frontendPort: 3970,
    apiPort: 3971,
    redisPort: 3972,
    ...options,
  });
  manager._getUserDataDir = () => userDataDir;
  manager._ensureUserDataDir = () => {};
  manager._isPortOpen = async () => false;
  manager._commandExists = async () => false;
  return manager;
}

function apiChildEnv(manager, root) {
  const userDataDir = path.join(root, 'userdata');
  manager._startProcess('api', process.execPath, ['-e', ''], {
    cwd: root,
    envOverrides: manager._buildApiEnv(userDataDir),
  });
  return spawned.at(-1).env;
}

function desktopLog() {
  return fs.readFileSync(path.join(ServiceManager.USER_DATA_DIR, 'data', 'logs', 'desktop.log'), 'utf8');
}

test('a one-launch safe-mode marker enables the API flag exactly once and is logged', () => {
  const root = tempRoot('once');
  const userDataDir = path.join(root, 'userdata');
  fs.mkdirSync(userDataDir, { recursive: true });
  requestSafeModeOnce(userDataDir);

  const first = managerFor(root);
  assert.equal(first.safeMode, false, 'a marker alone does not define the constructor default');
  assert.equal(first._consumeSafeModeRequest(userDataDir), true);
  assert.equal(first.safeMode, true);
  assert.equal(fs.existsSync(safeModeConsentPath(userDataDir)), false);
  assert.match(desktopLog(), /safe mode/i);
  assert.match(desktopLog(), /safeMode=true/);

  const built = first._buildApiEnv(userDataDir);
  assert.equal(built.CAT_CAFE_SAFE_MODE, '1');
  const env = apiChildEnv(first, root);
  assert.equal(env.CAT_CAFE_SAFE_MODE, '1');
  assert.equal(env.MEMORY_STORE, undefined, 'safe mode must not switch storage to memory');
  assert.equal(env.REDIS_URL, 'redis://localhost:3972', 'safe mode keeps the ordinary Redis path');
  assert.equal(first.memoryMode, false);

  const second = managerFor(root);
  assert.equal(second._consumeSafeModeRequest(userDataDir), false);
  assert.equal(second.safeMode, false);
  assert.equal(Object.hasOwn(second._buildApiEnv(userDataDir), 'CAT_CAFE_SAFE_MODE'), false);
  const laterEnv = apiChildEnv(second, root);
  assert.equal(laterEnv.CAT_CAFE_SAFE_MODE, undefined);
  assert.equal(laterEnv.MEMORY_STORE, undefined);
  assert.equal(laterEnv.REDIS_URL, 'redis://localhost:3972');
});

test('a malformed marker never enables safe mode', () => {
  const root = tempRoot('malformed');
  const userDataDir = path.join(root, 'userdata');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(safeModeConsentPath(userDataDir), '{not json');
  const manager = managerFor(root);
  assert.equal(manager._consumeSafeModeRequest(userDataDir), false);
  assert.equal(manager.safeMode, false);
  assert.equal(fs.existsSync(safeModeConsentPath(userDataDir)), false);
  assert.equal(Object.hasOwn(manager._buildApiEnv(userDataDir), 'CAT_CAFE_SAFE_MODE'), false);
});

test('the safeMode constructor option sets the API flag without changing Redis or storage semantics', () => {
  const root = tempRoot('option');
  const manager = managerFor(root, { safeMode: true });
  assert.equal(manager.safeMode, true);
  assert.equal(manager._buildApiEnv(path.join(root, 'userdata')).CAT_CAFE_SAFE_MODE, '1');
  const env = apiChildEnv(manager, root);
  assert.equal(env.CAT_CAFE_SAFE_MODE, '1');
  assert.equal(env.MEMORY_STORE, undefined);
  assert.equal(env.CAT_CAFE_INVOCATION_REGISTRY, undefined);
  assert.equal(env.REDIS_URL, 'redis://localhost:3972');
  assert.equal(manager.memoryMode, false);
});

test('a non-safe launch never passes a stray parent CAT_CAFE_SAFE_MODE to children', () => {
  const root = tempRoot('plain');
  const manager = managerFor(root);
  process.env.CAT_CAFE_SAFE_MODE = '1';
  try {
    assert.equal(Object.hasOwn(manager._buildApiEnv(path.join(root, 'userdata')), 'CAT_CAFE_SAFE_MODE'), false);
    const env = apiChildEnv(manager, root);
    assert.equal(env.CAT_CAFE_SAFE_MODE, undefined);
  } finally {
    delete process.env.CAT_CAFE_SAFE_MODE;
  }
});

test('--safe-mode enables safe mode for that launch without a marker file', () => {
  const root = tempRoot('argv');
  const userDataDir = path.join(root, 'userdata');
  fs.mkdirSync(userDataDir, { recursive: true });
  const manager = managerFor(root);
  process.argv.push('--safe-mode');
  try {
    assert.equal(manager._consumeSafeModeRequest(userDataDir), true);
  } finally {
    process.argv.pop();
  }
  assert.equal(manager.safeMode, true);
  assert.equal(fs.existsSync(safeModeConsentPath(userDataDir)), false, 'the argument launch writes no marker');
  assert.equal(apiChildEnv(manager, root).CAT_CAFE_SAFE_MODE, '1');

  const later = managerFor(root);
  assert.equal(later._consumeSafeModeRequest(userDataDir), false, 'a later ordinary launch is not safe mode');
  assert.equal(later.safeMode, false);
});

test('startAll consumes a safe-mode marker before service preflight', async () => {
  const root = tempRoot('startall');
  const userDataDir = path.join(root, 'userdata');
  fs.mkdirSync(userDataDir, { recursive: true });
  requestSafeModeOnce(userDataDir);
  const manager = managerFor(root);
  const originalReadWindowsPath = windowsUserPath.readWindowsPath;
  windowsUserPath.readWindowsPath = async () => null;
  manager._isPortOpen = async () => {
    throw new Error('controlled preflight stop');
  };
  try {
    await assert.rejects(manager.startAll(), /controlled preflight stop/);
  } finally {
    windowsUserPath.readWindowsPath = originalReadWindowsPath;
  }
  assert.equal(manager.safeMode, true);
  assert.equal(fs.existsSync(safeModeConsentPath(userDataDir)), false);
  assert.match(desktopLog(), /safe mode/i);
});
