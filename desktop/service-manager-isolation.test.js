const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// Module initialization creates its log directory before any instance constructor.
const moduleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-module-'));
const keys = ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'CAT_CAFE_DESKTOP_INSTANCE_ROOT'];
const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
for (const key of keys.slice(0, 4)) process.env[key] = moduleRoot;
delete process.env.CAT_CAFE_DESKTOP_INSTANCE_ROOT;
const ServiceManager = require('./service-manager');
for (const [key, value] of Object.entries(original)) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
after(() => fs.rmSync(moduleRoot, { recursive: true, force: true }));

test('isolated desktop Redis probing, spawn and API env all use the same owned port', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-isolation-'));
  const manager = new ServiceManager(base, { frontendPort: 5158, apiPort: 3158, redisPort: 6367 });
  const probes = [],
    starts = [];
  const spawnProcess = manager._startProcess.bind(manager);
  manager._isPortOpen = async (port) => {
    probes.push(port);
    return false;
  };
  manager._commandExists = async () => true;
  manager._startProcess = (...args) => starts.push(args);
  manager._probeRedisListener = async () => 'owned';
  manager._waitForPortWithFallback = async (port) => {
    probes.push(port);
    return true;
  };
  const workspace = process.env.CAT_CAFE_WORKSPACE_ROOT;
  try {
    delete process.env.CAT_CAFE_WORKSPACE_ROOT;
    await manager._startRedis(base);
    const apiEnv = manager._buildApiEnv(base);
    assert.equal(Object.hasOwn(apiEnv, 'PREVIEW_GATEWAY_PORT'), false);
    assert.equal(apiEnv.CAT_CAFE_RUNTIME_ROOT, base);
    // The API refuses a default workspace under CAT_CAFE_RUNTIME_ROOT (this test sets the runtime
    // root to `base`), so the launcher falls back to a writable user folder instead of the old
    // in-runtime `<userData>/project`.
    assert.equal(apiEnv.CAT_CAFE_WORKSPACE_ROOT, path.join(os.homedir(), 'clowder-workspace'));
    assert.equal(apiEnv.CAT_CAFE_WORKSPACE_ROOT.startsWith(base + path.sep), false);
    assert.deepEqual(probes, [6367, 6367]);
    assert.equal(starts[0][2][1], '6367');
    const redisArgs = starts[0][2];
    const savePairs = [];
    for (let i = 0; i < redisArgs.length; i += 1) {
      if (redisArgs[i] === '--save') savePairs.push([redisArgs[i + 1], redisArgs[i + 2]]);
    }
    assert.deepEqual(
      savePairs,
      process.platform === 'win32'
        ? [
            ['3600', '1'],
            ['300', '100'],
            ['60', '10000'],
          ]
        : [['60', '1']],
    );
    assert.equal(redisArgs[redisArgs.indexOf('--appendonly') + 1], 'yes');
    // Observe the env received by a real, test-owned Node child; no API/Redis starts.
    const resultPath = path.join(base, 'env.json');
    spawnProcess(
      'probe',
      process.execPath,
      [
        '-e',
        `require('node:fs').writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({redis:process.env.REDIS_URL,runtimeRoot:process.env.CAT_CAFE_RUNTIME_ROOT}))`,
      ],
      { envOverrides: apiEnv },
    );
    await new Promise((resolve) => manager.procs.probe.once('exit', resolve));
    assert.equal(JSON.parse(fs.readFileSync(resultPath, 'utf8')).redis, 'redis://localhost:6367');
    assert.equal(JSON.parse(fs.readFileSync(resultPath, 'utf8')).runtimeRoot, base);
    assert.ok(ServiceManager.USER_DATA_DIR.startsWith(moduleRoot + path.sep));
    assert.ok(fs.existsSync(path.join(ServiceManager.USER_DATA_DIR, 'data/logs/desktop.log')));
  } finally {
    if (workspace === undefined) delete process.env.CAT_CAFE_WORKSPACE_ROOT;
    else process.env.CAT_CAFE_WORKSPACE_ROOT = workspace;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('ordinary API env preserves an explicit owner workspace outside the runtime root', () => {
  const workspace = process.env.CAT_CAFE_WORKSPACE_ROOT;
  const base = path.join(moduleRoot, 'explicit-workspace');
  const ownerWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-owner-workspace-'));
  try {
    process.env.CAT_CAFE_WORKSPACE_ROOT = ownerWorkspace;
    const manager = new ServiceManager(base, { frontendPort: 5158, apiPort: 3158, redisPort: 6367 });
    assert.equal(manager._buildApiEnv(base).CAT_CAFE_WORKSPACE_ROOT, ownerWorkspace);
  } finally {
    if (workspace === undefined) delete process.env.CAT_CAFE_WORKSPACE_ROOT;
    else process.env.CAT_CAFE_WORKSPACE_ROOT = workspace;
    fs.rmSync(ownerWorkspace, { recursive: true, force: true });
  }
});

test('a packaged data root inside the runtime root never becomes the default workspace', () => {
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-packaged-runtime-'));
  const packagedDataRoot = path.join(runtimeRoot, 'user-state', 'S-1-5-21-test');
  fs.mkdirSync(packagedDataRoot, { recursive: true });
  const workspaceBackup = process.env.CAT_CAFE_WORKSPACE_ROOT;
  try {
    delete process.env.CAT_CAFE_WORKSPACE_ROOT;
    const manager = new ServiceManager(runtimeRoot, { frontendPort: 5158, apiPort: 3158, redisPort: 6367 });
    const apiEnv = manager._buildApiEnv(packagedDataRoot);
    assert.equal(apiEnv.CAT_CAFE_RUNTIME_ROOT, runtimeRoot);
    assert.equal(apiEnv.CAT_CAFE_WORKSPACE_ROOT.startsWith(runtimeRoot + path.sep), false);
  } finally {
    if (workspaceBackup === undefined) delete process.env.CAT_CAFE_WORKSPACE_ROOT;
    else process.env.CAT_CAFE_WORKSPACE_ROOT = workspaceBackup;
    fs.rmSync(runtimeRoot, { recursive: true, force: true });
  }
});

test('ordinary API child explicitly reuses existing host client homes', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-host-clients-'));
  const hostHome = path.join(base, 'host');
  const claude = path.join(hostHome, '.claude');
  const codex = path.join(hostHome, '.codex');
  fs.mkdirSync(claude, { recursive: true });
  fs.mkdirSync(codex, { recursive: true });
  const previous = Object.fromEntries(
    ['USERPROFILE', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'].map((key) => [key, process.env[key]]),
  );
  process.env.USERPROFILE = hostHome;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CODEX_HOME;
  try {
    const manager = new ServiceManager(base, { frontendPort: 5158, apiPort: 3158, redisPort: 6367 });
    const resultPath = path.join(base, 'host-client-env.json');
    manager._startProcess(
      'api',
      process.execPath,
      [
        '-e',
        `require('node:fs').writeFileSync(${JSON.stringify(resultPath)},JSON.stringify(Object.fromEntries(['CLAUDE_CONFIG_DIR','CODEX_HOME'].map(k=>[k,process.env[k]]))))`,
      ],
      { envOverrides: manager._buildApiEnv(base) },
    );
    await new Promise((resolve) => manager.procs.api.once('exit', resolve));
    assert.deepEqual(JSON.parse(fs.readFileSync(resultPath, 'utf8')), {
      CLAUDE_CONFIG_DIR: fs.realpathSync.native(claude),
      CODEX_HOME: fs.realpathSync.native(codex),
    });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('ordinary API child preserves explicit client homes instead of guessing they are stale', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-host-client-reset-'));
  const hostHome = path.join(base, 'host');
  const customHome = path.join(base, 'custom-clients');
  fs.mkdirSync(path.join(hostHome, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(hostHome, '.codex'), { recursive: true });
  const bindings = Object.fromEntries(
    ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'DSH_HOME', 'KIMI_CODE_HOME', 'PI_CODING_AGENT_DIR', 'npm_config_cache'].map(
      (key) => [key, path.join(customHome, key)],
    ),
  );
  for (const directory of Object.values(bindings)) fs.mkdirSync(directory, { recursive: true });
  const previous = Object.fromEntries(['USERPROFILE', ...Object.keys(bindings)].map((key) => [key, process.env[key]]));
  process.env.USERPROFILE = hostHome;
  Object.assign(process.env, bindings);
  try {
    const manager = new ServiceManager(base, { frontendPort: 5158, apiPort: 3158, redisPort: 6367 });
    const resultPath = path.join(base, 'host-client-env-reset.json');
    manager._startProcess(
      'api',
      process.execPath,
      [
        '-e',
        `require('node:fs').writeFileSync(${JSON.stringify(resultPath)},JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(bindings))}.map(k=>[k,process.env[k]]))))`,
      ],
      { envOverrides: manager._buildApiEnv(base) },
    );
    await new Promise((resolve) => manager.procs.api.once('exit', resolve));
    assert.deepEqual(
      JSON.parse(fs.readFileSync(resultPath, 'utf8')),
      Object.fromEntries(Object.entries(bindings).map(([key, directory]) => [key, fs.realpathSync.native(directory)])),
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
});

for (const contamination of [
  {
    TASK_OUTCOME_DB: '/sentinel/tasks.sqlite',
    GLOBAL_KNOWLEDGE_DB: '/sentinel/knowledge.sqlite',
    CODEX_HOME: '/sentinel/codex',
    OPENAI_API_KEY: 'fake-sentinel',
  },
  { MEMORY_STORE: '1' },
  { CAT_CAFE_WORKSPACE_ROOT: '/sentinel/parent-owner-workspace' },
])
  test(`isolated child rejects inherited ${Object.keys(contamination).join(', ')}`, async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-env-'));
    const input = {
      ...contamination,
      CAT_CAFE_DESKTOP_INSTANCE_ROOT: base,
      FRONTEND_PORT: '5158',
      API_SERVER_PORT: '3158',
      REDIS_PORT: '6367',
    };
    const previous = Object.fromEntries(Object.keys(input).map((key) => [key, process.env[key]]));
    try {
      Object.assign(process.env, input);
      const manager = new ServiceManager(base, { frontendPort: 5158, apiPort: 3158, redisPort: 6367 });
      const resultPath = path.join(base, 'capture.json');
      manager._startProcess(
        'probe',
        process.execPath,
        [
          '-e',
          `require('node:fs').writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify(Object.fromEntries(${JSON.stringify(['TASK_OUTCOME_DB', 'GLOBAL_KNOWLEDGE_DB', 'MEMORY_STORE', 'OPENAI_API_KEY', 'CODEX_HOME', 'REDIS_URL', 'CAT_CAFE_RUNTIME_ROOT', 'CAT_CAFE_WORKSPACE_ROOT', 'ALLOWED_WORKSPACE_DIRS', 'PREVIEW_GATEWAY_PORT'])}.map(k=>[k,process.env[k]]))))`,
        ],
        { envOverrides: manager._buildApiEnv(base) },
      );
      await new Promise((resolve) => manager.procs.probe.once('exit', resolve));
      const captured = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
      const isolatedWorkspace = manager._buildApiEnv(base).CAT_CAFE_WORKSPACE_ROOT;
      assert.deepEqual(captured, {
        CODEX_HOME: path.join(base, 'home', '.codex'),
        REDIS_URL: 'redis://localhost:6367',
        CAT_CAFE_RUNTIME_ROOT: base,
        // The default workspace must stay outside the runtime root even for an isolated instance.
        CAT_CAFE_WORKSPACE_ROOT: isolatedWorkspace,
        ALLOWED_WORKSPACE_DIRS: isolatedWorkspace,
        PREVIEW_GATEWAY_PORT: '0',
      });
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

test('isolated API does not inherit host client bindings without a client-homes mapping', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-client-deny-'));
  const clientKeys = [
    'CLAUDE_CONFIG_DIR',
    'CODEX_HOME',
    'DSH_HOME',
    'KIMI_CODE_HOME',
    'PI_CODING_AGENT_DIR',
    'CAT_CAFE_OPENCODE_DATA_HOME',
    'npm_config_cache',
  ];
  const input = {
    CAT_CAFE_DESKTOP_INSTANCE_ROOT: base,
    FRONTEND_PORT: '5158',
    API_SERVER_PORT: '3158',
    REDIS_PORT: '6367',
    ...Object.fromEntries(clientKeys.map((key) => [key, path.join(base, 'host-owned')])),
  };
  fs.mkdirSync(path.join(base, 'host-owned'));
  const previous = Object.fromEntries(Object.keys(input).map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, input);
    const manager = new ServiceManager(base, { frontendPort: 5158, apiPort: 3158, redisPort: 6367 });
    const result = path.join(base, 'capture.json');
    manager._startProcess(
      'api',
      process.execPath,
      [
        '-e',
        `require('node:fs').writeFileSync(${JSON.stringify(result)},JSON.stringify(Object.fromEntries(${JSON.stringify([...clientKeys, 'HOME'])}.map(k=>[k,process.env[k]]))))`,
      ],
      { envOverrides: manager._buildApiEnv(base) },
    );
    await new Promise((resolve) => manager.procs.api.once('exit', resolve));
    assert.deepEqual(JSON.parse(fs.readFileSync(result, 'utf8')), { HOME: path.join(base, 'home') });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('explicit client homes reach the real API child while persistence and ordinary children remain isolated', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-client-reuse-'));
  const realClient = path.join(base, 'local-client');
  fs.mkdirSync(realClient);
  fs.writeFileSync(
    path.join(base, 'client-homes.json'),
    JSON.stringify({
      claude: realClient,
      codex: realClient,
      dsh: realClient,
      kimi: realClient,
      pi: realClient,
      opencode: realClient,
    }),
  );
  const parentXdgDataHome = path.join(base, 'parent-xdg-data');
  fs.mkdirSync(parentXdgDataHome);
  const input = {
    CAT_CAFE_DESKTOP_INSTANCE_ROOT: base,
    FRONTEND_PORT: '5158',
    API_SERVER_PORT: '3158',
    REDIS_PORT: '6367',
    XDG_DATA_HOME: parentXdgDataHome,
  };
  const previous = Object.fromEntries(Object.keys(input).map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, input);
    assert.equal(process.env.XDG_DATA_HOME, parentXdgDataHome, 'parent XDG_DATA_HOME must be a non-empty temp path');
    const manager = new ServiceManager(base, { frontendPort: 5158, apiPort: 3158, redisPort: 6367 });
    for (const name of ['api', 'probe']) {
      const result = path.join(base, `${name}.json`);
      const keys = [
        'HOME',
        'CODEX_HOME',
        'CLAUDE_CONFIG_DIR',
        'DSH_HOME',
        'KIMI_CODE_HOME',
        'PI_CODING_AGENT_DIR',
        'CAT_CAFE_OPENCODE_DATA_HOME',
        'XDG_DATA_HOME',
        'REDIS_URL',
        'CAT_CAFE_DATA_DIR',
      ];
      manager._startProcess(
        name,
        process.execPath,
        [
          '-e',
          `require('node:fs').writeFileSync(${JSON.stringify(result)},JSON.stringify(Object.fromEntries(${JSON.stringify(keys)}.map(k=>[k,process.env[k]]))))`,
        ],
        { envOverrides: manager._buildApiEnv(base) },
      );
      await new Promise((resolve) => manager.procs[name].once('exit', resolve));
      const env = JSON.parse(fs.readFileSync(result, 'utf8'));
      assert.equal(env.HOME, path.join(base, 'home'));
      assert.equal(env.XDG_DATA_HOME, undefined, 'isolated child must not inherit parent XDG_DATA_HOME');
      assert.equal(env.REDIS_URL, 'redis://localhost:6367');
      assert.equal(env.CAT_CAFE_DATA_DIR, path.join(base, 'data'));
      assert.equal(
        env.CODEX_HOME,
        name === 'api' ? fs.realpathSync.native(realClient) : path.join(base, 'home', '.codex'),
      );
      if (name === 'api') {
        for (const key of keys.slice(1, 7)) assert.equal(env[key], fs.realpathSync.native(realClient));
      } else {
        assert.equal(env.KIMI_CODE_HOME, undefined);
        assert.equal(env.CAT_CAFE_OPENCODE_DATA_HOME, undefined);
      }
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('external profile paths and client homes reach the real API child', async (t) => {
  if (process.platform !== 'win32') return t.skip('Requires a Windows external profile');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-persistent-child-'));
  const install = path.join(base, 'app');
  const payload = path.join(install, 'desktop-dist');
  const profile = path.join(base, 'profile');
  const host = path.join(base, 'native');
  const codex = path.join(host, '.codex');
  fs.mkdirSync(payload, { recursive: true });
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(codex, { recursive: true });
  const canonicalProfile = fs.realpathSync.native(profile);
  const { execFileSync } = require('node:child_process');
  const system32 = path.join(process.env.SystemRoot, 'System32');
  const sid = execFileSync(path.join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
  }).match(/,"(S-1-\d+(?:-\d+)+)"/)?.[1];
  assert.ok(sid);
  execFileSync(path.join(system32, 'icacls.exe'), [profile, '/setowner', `*${sid}`], { stdio: 'pipe' });
  const marker = path.join(install, 'desktop-data-root.json');
  fs.writeFileSync(marker, JSON.stringify({ dataRoot: profile }));
  const clientHome = fs.realpathSync.native(codex);
  fs.writeFileSync(path.join(profile, 'client-homes.json'), JSON.stringify({ codex, gemini: codex }));
  const execPath = process.execPath;
  const stale = {
    CAT_CAFE_WORKSPACE_ROOT: host,
    CAT_CAFE_CONFIG_ROOT: host,
    CAT_CAFE_GLOBAL_CONFIG_ROOT: host,
    USERPROFILE: host,
    HOME: host,
    LOCALAPPDATA: host,
    CODEX_HOME: host,
    DSH_HOME: host,
    GEMINI_CLI_HOME: host,
  };
  const envKeys = [...Object.keys(stale), 'CAT_CAFE_DESKTOP_INSTANCE_ROOT'];
  const previous = new Map(envKeys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, stale);
  delete process.env.CAT_CAFE_DESKTOP_INSTANCE_ROOT;
  process.execPath = path.join(payload, 'Clowder AI.exe');
  try {
    const manager = new ServiceManager(install, { frontendPort: 3003, apiPort: 3004, redisPort: 6399 });
    const business = manager._getUserDataDir();
    assert.equal(business, path.join(canonicalProfile, 'Clowder AI'));
    fs.mkdirSync(business);
    const result = path.join(base, 'env.json');
    const sample = [
      'HOME',
      'LOCALAPPDATA',
      'CAT_CAFE_DATA_DIR',
      'EVIDENCE_DB',
      'CODEX_HOME',
      'REDIS_URL',
      'CAT_CAFE_WORKSPACE_ROOT',
      'CAT_CAFE_CONFIG_ROOT',
      'CAT_CAFE_GLOBAL_CONFIG_ROOT',
      'DSH_HOME',
      'GEMINI_CLI_HOME',
    ];
    manager._startProcess(
      'api',
      execPath,
      [
        '-e',
        `const keys = ${JSON.stringify(sample)}; require('node:fs').writeFileSync(${JSON.stringify(result)}, JSON.stringify(Object.fromEntries(keys.map(k => [k, process.env[k]]))))`,
      ],
      { envOverrides: manager._buildApiEnv(business) },
    );
    const exitCode = await new Promise((resolve) => manager.procs.api.once('exit', resolve));
    assert.equal(exitCode, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(result, 'utf8')), {
      HOME: canonicalProfile,
      LOCALAPPDATA: canonicalProfile,
      CAT_CAFE_DATA_DIR: path.join(canonicalProfile, '.cat-cafe'),
      EVIDENCE_DB: path.join(business, 'evidence.sqlite'),
      CODEX_HOME: clientHome,
      REDIS_URL: 'redis://localhost:6399',
      CAT_CAFE_WORKSPACE_ROOT: path.join(business, 'project'),
      GEMINI_CLI_HOME: clientHome,
    });
    manager._isPortOpen = async (port) => port === manager.redisPort;
    manager._probeRedisListener = async (_port, dir) => {
      assert.equal(dir, path.join(business, 'data', 'redis'));
      return 'same';
    };
    await assert.rejects(
      manager._startRedis(business),
      (error) => error.failedService === 'redis' && !error.conflictingPorts && /本实例数据目录/.test(error.message),
    );
    manager._probeRedisListener = async (_port, dir) => {
      assert.equal(dir, path.join(business, 'data', 'redis'));
      return 'external';
    };
    await assert.rejects(manager.startAll(), (error) => {
      assert.equal(error.code, 'DESKTOP_PORT_CONFLICT');
      assert.deepEqual(error.conflictingPorts, ['redisPort']);
      return true;
    });

    fs.writeFileSync(marker, JSON.stringify({ dataRoot: profile, ownerSid: `${sid}-1` }));
    const unattachedBusiness = manager._getUserDataDir();
    assert.equal(unattachedBusiness, path.join(host, 'Clowder AI'));
    fs.mkdirSync(unattachedBusiness);
    const unattachedEnv = manager._buildApiEnv(unattachedBusiness);
    assert.equal(unattachedEnv.UPLOAD_DIR, path.join(unattachedBusiness, 'uploads'));
    assert.equal(unattachedEnv.TRANSCRIPT_DATA_DIR, path.join(unattachedBusiness, 'data', 'transcripts'));
    manager._probeRedisListener = async (_port, dir) => {
      assert.equal(dir, path.join(unattachedBusiness, 'data', 'redis'));
      return 'protected';
    };
    await assert.rejects(
      manager.startAll(),
      (error) => error.failedService === 'redis' && !error.conflictingPorts && /无法确认其数据目录/.test(error.message),
    );
  } finally {
    process.execPath = execPath;
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test(
  'new Windows installation keeps Redis and API state in its per-user folder',
  {
    skip: process.platform !== 'win32',
  },
  async () => {
    const install = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-selected-drive-'));
    const client = path.join(install, 'existing-native-home');
    const geminiClient = path.join(install, 'existing-gemini-home');
    const execPath = process.execPath;
    const previousCodex = process.env.CODEX_HOME;
    const previousGemini = process.env.GEMINI_CLI_HOME;
    const previousInstance = process.env.CAT_CAFE_DESKTOP_INSTANCE_ROOT;
    process.execPath = path.join(install, 'desktop-dist', 'Clowder AI.exe');
    delete process.env.CAT_CAFE_DESKTOP_INSTANCE_ROOT;
    process.env.CODEX_HOME = client;
    process.env.GEMINI_CLI_HOME = geminiClient;
    try {
      fs.mkdirSync(client);
      fs.mkdirSync(geminiClient);
      fs.mkdirSync(path.join(install, 'user-state'));
      fs.writeFileSync(path.join(install, 'desktop-data-root.json'), '{"mode":"install"}');
      const manager = new ServiceManager(install, { frontendPort: 3003, apiPort: 3004, redisPort: 6399 });
      const business = manager._getUserDataDir();
      const base = fs.realpathSync.native(path.join(install, 'user-state'));
      const profile = path.dirname(business);
      assert.equal(path.dirname(profile), base);
      fs.mkdirSync(business, { recursive: true });
      const capture = path.join(install, 'api.json');
      const keys = [
        'CAT_CAFE_DATA_DIR',
        'TRANSCRIPT_DATA_DIR',
        'UPLOAD_DIR',
        'EVIDENCE_DB',
        'CODEX_HOME',
        'GEMINI_CLI_HOME',
      ];
      manager._startProcess(
        'api',
        execPath,
        [
          '-e',
          `const keys = ${JSON.stringify(keys)}; require('node:fs').writeFileSync(${JSON.stringify(capture)}, JSON.stringify(keys.map(key => process.env[key])))`,
        ],
        { envOverrides: manager._buildApiEnv(business) },
      );
      assert.equal(await new Promise((resolve) => manager.procs.api.once('exit', resolve)), 0);
      assert.deepEqual(JSON.parse(fs.readFileSync(capture, 'utf8')), [
        path.join(profile, '.cat-cafe'),
        path.join(business, 'data', 'transcripts'),
        path.join(business, 'uploads'),
        path.join(business, 'evidence.sqlite'),
        fs.realpathSync.native(client),
        fs.realpathSync.native(geminiClient),
      ]);
      const starts = [];
      manager._isPortOpen = async () => false;
      manager._commandExists = async () => true;
      manager._waitForPortWithFallback = async () => true;
      manager._startProcess = (...args) => starts.push(args);
      manager._probeRedisListener = async (_port, dir) => {
        assert.equal(dir, path.join(business, 'data', 'redis'));
        return 'owned';
      };
      await manager._startRedis(business);
      const [name, , args] = starts[0];
      assert.equal(name, 'redis');
      assert.equal(args[args.indexOf('--dir') + 1], path.join(business, 'data', 'redis'));
    } finally {
      process.execPath = execPath;
      if (previousCodex === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodex;
      if (previousGemini === undefined) delete process.env.GEMINI_CLI_HOME;
      else process.env.GEMINI_CLI_HOME = previousGemini;
      if (previousInstance !== undefined) process.env.CAT_CAFE_DESKTOP_INSTANCE_ROOT = previousInstance;
      fs.rmSync(install, { recursive: true, force: true });
    }
  },
);

test(
  'new Windows installation discovers Gemini from the original profile when its env is unset',
  {
    skip: process.platform !== 'win32',
  },
  async () => {
    const install = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-gemini-default-'));
    const originalProfile = path.join(install, 'original-profile');
    const gemini = path.join(originalProfile, '.gemini');
    const execPath = process.execPath;
    const previousGemini = process.env.GEMINI_CLI_HOME;
    const previousProfile = process.env.USERPROFILE;
    const previousInstance = process.env.CAT_CAFE_DESKTOP_INSTANCE_ROOT;
    process.execPath = path.join(install, 'desktop-dist', 'Clowder AI.exe');
    delete process.env.CAT_CAFE_DESKTOP_INSTANCE_ROOT;
    delete process.env.GEMINI_CLI_HOME;
    process.env.USERPROFILE = originalProfile;
    try {
      fs.mkdirSync(gemini, { recursive: true });
      fs.mkdirSync(path.join(install, 'user-state'));
      fs.writeFileSync(path.join(install, 'desktop-data-root.json'), '{"mode":"install"}');
      const manager = new ServiceManager(install, { frontendPort: 3003, apiPort: 3004, redisPort: 6399 });
      const business = manager._getUserDataDir();
      fs.mkdirSync(business, { recursive: true });
      const capture = path.join(install, 'gemini.json');
      manager._startProcess(
        'api',
        execPath,
        [
          '-e',
          `require('node:fs').writeFileSync(${JSON.stringify(capture)}, JSON.stringify(process.env.GEMINI_CLI_HOME || null))`,
        ],
        { envOverrides: manager._buildApiEnv(business) },
      );
      assert.equal(await new Promise((resolve) => manager.procs.api.once('exit', resolve)), 0);
      assert.equal(JSON.parse(fs.readFileSync(capture, 'utf8')), fs.realpathSync.native(originalProfile));
    } finally {
      process.execPath = execPath;
      if (previousGemini === undefined) delete process.env.GEMINI_CLI_HOME;
      else process.env.GEMINI_CLI_HOME = previousGemini;
      if (previousProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousProfile;
      if (previousInstance !== undefined) process.env.CAT_CAFE_DESKTOP_INSTANCE_ROOT = previousInstance;
      fs.rmSync(install, { recursive: true, force: true });
    }
  },
);
