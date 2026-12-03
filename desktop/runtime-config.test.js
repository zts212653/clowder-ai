const assert = require('node:assert/strict');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { resolveDesktopRuntime, rewriteDesktopLoopbackUrl, readPackagedApiPort } = require('./runtime-config');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

test('keeps normal desktop defaults and ignores unrelated shell port overrides', () => {
  assert.deepEqual(resolveDesktopRuntime({ FRONTEND_PORT: '5158' }), {
    frontendPort: 3003,
    apiPort: 3004,
    redisPort: 6399,
    instanceRoot: null,
  });
});

test('installed instance survives an environment-free upgrade and rejects corrupt identity', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'installed-runtime-'));
  const executable = path.join(root, 'Clowder AI.exe');
  const marker = path.join(root, 'desktop-instance.json');
  const saved = {
    CAT_CAFE_DESKTOP_INSTANCE_ROOT: root,
    FRONTEND_PORT: '5158',
    API_SERVER_PORT: '3158',
    REDIS_PORT: '6367',
  };
  try {
    fs.writeFileSync(marker, JSON.stringify(saved));
    const restored = fs.statSync(resolveDesktopRuntime({}, executable).instanceRoot, { bigint: true });
    const expected = fs.statSync(root, { bigint: true });
    assert.deepEqual([restored.dev, restored.ino], [expected.dev, expected.ino]);
    assert.equal(resolveDesktopRuntime({}, executable).redisPort, 6367);
    fs.writeFileSync(marker, '{}');
    assert.throws(() => resolveDesktopRuntime({}, executable), /identify its root/);
    fs.writeFileSync(marker, JSON.stringify({ ...saved, REDIS_PORT: '6399' }));
    assert.throws(() => resolveDesktopRuntime({}, executable), /isolated.*port/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('recognizes the packaged API port without treating arbitrary loopback services as the API', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-rewrites-'));
  const manifest = path.join(root, 'packages/web/.next/routes-manifest.json');
  fs.mkdirSync(path.dirname(manifest), { recursive: true });
  try {
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        rewrites: { afterFiles: [{ source: '/api/:path*', destination: 'http://localhost:3152/api/:path*' }] },
      }),
    );
    const config = {
      instanceRoot: root,
      frontendPort: 5158,
      apiPort: 3158,
      packagedApiPort: readPackagedApiPort(root),
    };
    assert.equal(rewriteDesktopLoopbackUrl('http://localhost:3152/api/cats', config), 'http://localhost:3158/api/cats');
    assert.equal(rewriteDesktopLoopbackUrl('http://localhost:7123/index.html', config), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('isolated renderer redirects packaged loopback defaults without touching other origins', () => {
  const config = { instanceRoot: '/owned', frontendPort: 5158, apiPort: 3158 };
  assert.equal(
    rewriteDesktopLoopbackUrl('http://localhost:3004/api/cats?x=1', config),
    'http://localhost:3158/api/cats?x=1',
  );
  assert.equal(
    rewriteDesktopLoopbackUrl('http://127.0.0.1:3003/uploads/avatar.png', config),
    'http://127.0.0.1:5158/uploads/avatar.png',
  );
  assert.equal(rewriteDesktopLoopbackUrl('http://outside.invalid:3004/api/cats', config), undefined);
  assert.equal(rewriteDesktopLoopbackUrl('http://localhost:3004/api/cats', { instanceRoot: null }), undefined);
});
test('never redirects its own page or API when the packaged API uses that same port', () => {
  const config = { instanceRoot: '/owned', frontendPort: 3152, apiPort: 3158, packagedApiPort: 3152 };
  assert.deepEqual(
    {
      page: rewriteDesktopLoopbackUrl('http://localhost:3152/?shell=v2', config),
      api: rewriteDesktopLoopbackUrl('http://localhost:3158/api/cats', { ...config, packagedApiPort: 3158 }),
    },
    { page: undefined, api: undefined },
  );
});
test('requires an explicit absolute instance root and three safe distinct ports', () => {
  const env = {
    CAT_CAFE_DESKTOP_INSTANCE_ROOT: path.join(os.tmpdir(), 'isolated-desktop'),
    FRONTEND_PORT: '5158',
    API_SERVER_PORT: '3158',
    REDIS_PORT: '6367',
  };
  assert.equal(resolveDesktopRuntime(env).redisPort, 6367);
  for (const key of ['FRONTEND_PORT', 'API_SERVER_PORT', 'REDIS_PORT']) {
    for (const value of ['', 'abc', '0', '65536', '3001', '3002', '3003', '3004', '6399'])
      assert.throws(() => resolveDesktopRuntime({ ...env, [key]: value }), /isolated.*port/i);
  }
  assert.throws(() => resolveDesktopRuntime({ ...env, API_SERVER_PORT: env.FRONTEND_PORT }), /distinct/);
  assert.throws(() => resolveDesktopRuntime({ ...env, CAT_CAFE_DESKTOP_INSTANCE_ROOT: '../production' }), /absolute/);
});

test('persistent data root survives a packaged upgrade while retaining ordinary ports', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-persistent-'));
  const install = path.join(root, 'app');
  const payload = path.join(install, 'desktop-dist');
  const data = path.join(root, 'state');
  fs.mkdirSync(payload, { recursive: true });
  fs.mkdirSync(data);
  try {
    const executable = path.join(payload, 'Clowder AI.exe');
    const marker = path.join(install, 'desktop-data-root.json');
    const sid = 'S-1-5-21-111-222-333-1001';
    const configPath = require.resolve('./runtime-config');
    const originalModule = require.cache[configPath];
    t.mock.method(require('node:child_process'), 'execFileSync', (executablePath) =>
      path.basename(executablePath) === 'whoami.exe' ? `"fixture-A","${sid}"` : sid,
    );
    delete require.cache[configPath];
    const runtime = require('./runtime-config');
    t.after(() => {
      require.cache[configPath] = originalModule;
    });
    fs.writeFileSync(marker, JSON.stringify({ dataRoot: data, ownerSid: sid }));
    const resolve = () => runtime.resolveDesktopRuntime({ API_SERVER_PORT: '15888' }, executable);
    assert.deepEqual(resolve(), {
      frontendPort: 3003,
      apiPort: 3004,
      redisPort: 6399,
      instanceRoot: null,
      dataRoot: fs.realpathSync.native(data),
    });
    const setters = [];
    require('./runtime-config').prepareDesktopInstance({ setPath: (...args) => setters.push(args) }, resolve());
    assert.deepEqual(setters, [['userData', path.join(fs.realpathSync.native(data), 'electron')]]);
    fs.rmSync(payload, { recursive: true });
    fs.mkdirSync(payload);
    assert.equal(resolve().dataRoot, fs.realpathSync.native(data));
    const legacyMarker = path.join(payload, 'desktop-instance.json');
    fs.writeFileSync(legacyMarker, '{}');
    assert.throws(resolve, /choose either isolated instance or persistent data root/i);
    fs.unlinkSync(legacyMarker);
    assert.throws(
      () => resolveDesktopRuntime({ CAT_CAFE_DESKTOP_INSTANCE_ROOT: data }, executable),
      /choose either isolated instance or persistent data root/i,
    );
    fs.writeFileSync(marker, JSON.stringify({ dataRoot: install }));
    assert.throws(resolve, /outside the installation/);
    fs.writeFileSync(marker, JSON.stringify({ dataRoot: 'relative' }));
    assert.throws(resolve, /absolute/);
    fs.writeFileSync(marker, JSON.stringify({ dataRoot: path.join(root, 'missing'), ownerSid: sid }));
    assert.throws(resolve, /existing directory/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a different Windows account stays on its legacy profile without touching the attached directory', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-external-account-'));
  const executable = path.join(root, 'desktop-dist', 'Clowder AI.exe');
  const marker = path.join(root, 'desktop-data-root.json');
  const accountA = 'S-1-5-21-111-222-333-1001';
  const accountB = 'S-1-5-21-111-222-333-1002';
  const configPath = require.resolve('./runtime-config');
  const originalModule = require.cache[configPath];
  const systemCall = t.mock.method(require('node:child_process'), 'execFileSync', (executablePath) => {
    assert.equal(path.basename(executablePath), 'whoami.exe', 'foreign roots must not be probed');
    return `"fixture-B","${accountB}"`;
  });
  try {
    delete require.cache[configPath];
    const runtime = require('./runtime-config');
    const contents = JSON.stringify({ dataRoot: path.join(root, 'unavailable-a'), ownerSid: accountA });
    fs.writeFileSync(marker, contents);
    const config = runtime.resolveDesktopRuntime({}, executable);
    assert.equal(config.dataRoot, undefined);
    assert.equal(config.rejectExistingRedis, true);
    runtime.prepareDesktopInstance({ setPath: () => assert.fail('must keep its default Electron profile') }, config);
    assert.equal(systemCall.mock.callCount(), 1);
    assert.equal(fs.readFileSync(marker, 'utf8'), contents);
  } finally {
    require.cache[configPath] = originalModule;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an unbound legacy external marker follows the directory owner and stays unchanged', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-legacy-external-owner-'));
  const install = path.join(root, 'install');
  const external = path.join(root, 'external');
  const marker = path.join(install, 'desktop-data-root.json');
  const program = path.join(install, 'desktop-dist', 'Clowder AI.exe');
  const owner = 'S-1-5-21-111-222-333-1001';
  const other = 'S-1-5-21-111-222-333-1002';
  let current = owner;
  const configPath = require.resolve('./runtime-config');
  const originalModule = require.cache[configPath];
  t.mock.method(require('node:child_process'), 'execFileSync', (file) =>
    path.basename(file) === 'whoami.exe' ? `"fixture","${current}"` : owner,
  );
  const readAs = (account) => {
    current = account;
    delete require.cache[configPath];
    return require('./runtime-config').resolveDesktopRuntime({}, program);
  };
  try {
    fs.mkdirSync(install);
    fs.mkdirSync(external);
    const original = JSON.stringify({ dataRoot: external });
    fs.writeFileSync(marker, original);
    assert.equal(readAs(owner).dataRoot, fs.realpathSync.native(external));
    assert.throws(() => readAs(other), /owned by another account/);
    assert.equal(fs.readFileSync(marker, 'utf8'), original);

    fs.writeFileSync(marker, JSON.stringify({ dataRoot: external, ownerSid: other }));
    assert.throws(() => readAs(other), /owned by another account/);
  } finally {
    require.cache[configPath] = originalModule;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an explicit legacy marker fails closed when the external drive is unavailable', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-legacy-missing-'));
  try {
    const marker = path.join(root, 'desktop-data-root.json');
    const contents = JSON.stringify({ dataRoot: path.join(root, 'unavailable') });
    fs.writeFileSync(marker, contents);
    assert.throws(
      () => resolveDesktopRuntime({}, path.join(root, 'desktop-dist', 'Clowder AI.exe')),
      /existing directory/,
    );
    assert.equal(fs.readFileSync(marker, 'utf8'), contents);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('desktop startup shows a recovery prompt before loading services for a broken data binding', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-data-root-startup-'));
  try {
    const marker = path.join(root, 'desktop-data-root.json');
    const program = path.join(root, 'desktop-dist', 'Clowder AI.exe');
    const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
    const startup = runInNewContext(`(function(require, __dirname) {${source}\n})`, { process });
    const exited = new Error('desktop exited');
    const exit = t.mock.method(process, 'exit', () => {
      throw exited;
    });
    const dataRoot = path.join(root, 'unavailable');
    const invalid = [
      '{"dataRoot":',
      JSON.stringify({ dataRoot }),
      JSON.stringify({ dataRoot, ownerSid: 'S-1-5-32-544' }),
      JSON.stringify({ dataRoot, mode: 'install' }),
    ];
    for (const contents of invalid) {
      fs.writeFileSync(marker, contents);
      const dialogs = [];
      const launch = () =>
        startup((id) => {
          if (id === 'electron') {
            return {
              app: {
                setAppUserModelId: () => {},
                setPath: () => assert.fail('must not initialize a profile'),
              },
              dialog: { showErrorBox: (_title, message) => dialogs.push(message) },
            };
          }
          if (id === './runtime-config') {
            const runtime = require(id);
            return {
              ...runtime,
              prepareDesktopStorage: (app, dialog) => runtime.prepareDesktopStorage(app, dialog, {}, program),
            };
          }
          assert.notEqual(id, './service-manager', 'must not load profile and Redis services');
          return require(id);
        }, __dirname);
      assert.throws(launch, exited);
      assert.equal(dialogs.length, 1);
      assert.match(dialogs[0], /Reconnect the original drive/);
      assert.match(dialogs[0], /desktop-data-root\.json/);
      assert.equal(exit.mock.callCount(), 1);
      assert.deepEqual(exit.mock.calls[0].arguments, [1]);
      exit.mock.resetCalls();
      assert.equal(fs.readFileSync(marker, 'utf8'), contents);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an Administrators-owned legacy root requires a private grant to the current Windows account', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-legacy-administrators-'));
  const install = path.join(root, 'install');
  const dataRoot = path.join(root, 'external');
  const marker = path.join(install, 'desktop-data-root.json');
  const executable = path.join(install, 'desktop-dist', 'Clowder AI.exe');
  const admins = 'S-1-5-32-544';
  const owner = 'S-1-5-21-111-222-333-1001';
  const other = 'S-1-5-21-111-222-333-1002';
  let current = owner;
  let rules = [
    { sid: admins, allow: true, fullProfileAccess: true },
    { sid: owner, allow: true, fullProfileAccess: true },
    { sid: other, allow: true, fullProfileAccess: false, attributesOnly: true },
  ];
  const configPath = require.resolve('./runtime-config');
  const originalModule = require.cache[configPath];
  t.mock.method(require('node:child_process'), 'execFileSync', (file, _args, options) => {
    if (path.basename(file) === 'whoami.exe') return `"fixture","${current}"`;
    if (options.env.SG_ACL_PATH) return JSON.stringify({ owner: admins, protected: false, rules });
    return admins;
  });
  const resolve = () => {
    delete require.cache[configPath];
    return require('./runtime-config').resolveDesktopRuntime({}, executable);
  };
  try {
    fs.mkdirSync(install);
    fs.mkdirSync(dataRoot);
    const contents = JSON.stringify({ dataRoot });
    fs.writeFileSync(marker, contents);
    assert.equal(resolve().dataRoot, fs.realpathSync.native(dataRoot));
    assert.equal(fs.readFileSync(marker, 'utf8'), contents);
    fs.writeFileSync(marker, JSON.stringify({ dataRoot, ownerSid: owner }));
    assert.equal(resolve().dataRoot, fs.realpathSync.native(dataRoot));
    current = other;
    assert.equal(resolve().rejectExistingRedis, true);
    fs.writeFileSync(marker, contents);
    assert.throws(resolve, /private access/);
    current = owner;
    rules = [...rules, { sid: 'S-1-5-32-545', allow: true, fullProfileAccess: false }];
    assert.throws(resolve, /private access/);
  } finally {
    require.cache[configPath] = originalModule;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
