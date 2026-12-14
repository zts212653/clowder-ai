'use strict';

// Runtime trial integration: real runtime-slots, ServiceManager runtime root and
// project mirrors. No Electron, no fixed ports, no real services or database.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');

const moduleHome = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-trial-module-'));
const homeKeys = ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA'];
const previousHome = Object.fromEntries(homeKeys.map((key) => [key, process.env[key]]));
for (const key of homeKeys) process.env[key] = moduleHome;
delete process.env.CAT_CAFE_DESKTOP_INSTANCE_ROOT;

const ServiceManager = require('./service-manager');
const { createRuntimeTrial } = require('./runtime-trial');
const { createRuntimeSlots } = require('./runtime-slots');
const { prepareProjectMirrors } = require('./project-mirrors');
const { createRestartResume, RESTART_RESUME_FILE } = require('./restart-resume');
const { createFastRuntimeArchive } = require('./scripts/fast-runtime-archive.cjs');

const npmCli = path.join(
  path.dirname(process.execPath),
  process.platform === 'win32' ? 'node_modules/npm/bin/npm-cli.js' : '../lib/node_modules/npm/bin/npm-cli.js',
);
const tar = createRequire(npmCli)('tar');

function restoreHome() {
  for (const key of homeKeys) {
    if (previousHome[key] === undefined) delete process.env[key];
    else process.env[key] = previousHome[key];
  }
  fs.rmSync(moduleHome, { recursive: true, force: true });
}

process.once('exit', restoreHome);

function write(root, relative, contents) {
  const file = path.join(root, ...relative.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

function seedBaseline(installRoot) {
  write(installRoot, 'cat-template.json', JSON.stringify({ breeds: [], roster: { owner: {} } }));
  write(installRoot, 'packages/api/dist/index.js', "console.log('installed api');\n");
  write(installRoot, 'packages/api/node_modules/runtime-dep/index.js', 'module.exports = 0;\n');
  write(installRoot, 'packages/web/.next/BUILD_ID', 'installed-web-build');
  write(installRoot, 'packages/web/server.js', '// installed web\n');
  write(installRoot, 'packages/mcp-server/dist/index.js', "console.log('installed mcp');\n");
  write(installRoot, 'docs/harness-feedback/eval-domains/eval-design-gate.yaml', 'installed-docs\n');
  write(installRoot, 'cat-cafe-skills/refs/shared-rules.md', 'installed-rules\n');
  write(installRoot, 'cat-cafe-skills/custody-recognition/SKILL.md', 'installed-custody\n');
  write(installRoot, 'assets/icon.txt', 'installed-assets\n');
  write(installRoot, 'guides/readme.md', 'installed-guides\n');
  write(installRoot, 'plugins/github/plugin.yaml', 'installed-plugin\n');
  write(installRoot, 'scripts/run.js', '// installed scripts\n');
  write(installRoot, '.claude/hooks/user-level/hook.mjs', '// installed hooks\n');
}

function setupInstall({ installer = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-trial-'));
  const installRoot = path.join(root, 'install');
  const userDataRoot = path.join(root, 'user-data');
  fs.mkdirSync(installRoot, { recursive: true });
  fs.mkdirSync(userDataRoot, { recursive: true });
  seedBaseline(installRoot);
  if (installer) {
    write(userDataRoot, '.cat-cafe/desktop-config.json', JSON.stringify({ installType: 'installer' }));
  }
  return { root, installRoot, userDataRoot };
}

function appFor(installRoot, { packaged = true, version = '1.0.0' } = {}) {
  return {
    isPackaged: packaged,
    getVersion: () => version,
    getAppPath: () => path.join(installRoot, 'ClowderAI.exe'),
  };
}

function writeRuntimeSource(root, version) {
  const source = path.join(root, `runtime-${version}-${crypto.randomBytes(4).toString('hex')}`);
  write(source, 'packages/api/dist/index.js', `console.log(${JSON.stringify(version)});\n`);
  write(source, 'packages/api/dist/index.desktop.js', `console.log('desktop ${version}');\n`);
  write(source, 'packages/api/node_modules/runtime-dep/index.js', `module.exports = ${JSON.stringify(version)};\n`);
  write(source, 'packages/web/.next/BUILD_ID', `${version}-build`);
  write(source, 'packages/web/server.js', `// web ${version}\n`);
  write(source, 'packages/mcp-server/dist/index.js', `console.log('mcp ${version}');\n`);
  write(source, 'node_modules/runtime-dependency/index.js', 'module.exports = true;\n');
  return source;
}

async function makeArchive(root, version) {
  const source = writeRuntimeSource(root, version);
  const archive = path.join(root, `fast-runtime-${version}-${crypto.randomBytes(4).toString('hex')}.tar.gz`);
  await createFastRuntimeArchive({ runtimeDir: source, file: archive, tar, includeNodeModules: true });
  const bytes = fs.readFileSync(archive);
  return {
    archive,
    bytes,
    size: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  };
}

function targetFor(version, artifact, overrides = {}) {
  return {
    targetVersion: version,
    kind: 'fast-runtime',
    url: 'https://updates.invalid/fast-runtime.tar.gz',
    sha256: artifact.sha256,
    size: artifact.size,
    assetName: `fast-runtime-${version}.tar.gz`,
    shellVersion: '1.0.0',
    minShellVersion: '1.0.0',
    maxShellVersion: '1.5.0',
    entry: 'packages/api/dist/index.js',
    ...overrides,
  };
}

async function activateFastRuntime(context, version) {
  const artifact = await makeArchive(context.root, version);
  const slots = createRuntimeSlots({
    userDataRoot: context.userDataRoot,
    installRoot: context.installRoot,
    shellVersion: '1.0.0',
  });
  const receipt = await slots.stage(artifact.archive, targetFor(version, artifact));
  await slots.verify(receipt);
  await slots.activate(receipt);
  return { artifact, receipt, slots };
}

function startHealthServer(status = 200) {
  const server = http.createServer((request, response) => {
    const healthy = status === 200 && request.url === '/health';
    response.writeHead(healthy ? 200 : 503, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: healthy }));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        probe: () =>
          new Promise((done) => {
            const request = http.get(
              `http://127.0.0.1:${server.address().port}/health`,
              { timeout: 1_000 },
              (response) => {
                response.resume();
                done(response.statusCode === 200);
              },
            );
            request.on('error', () => done(false));
            request.on('timeout', () => {
              request.destroy();
              done(false);
            });
          }),
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

async function closeHealth(health) {
  if (health?.server.listening) await health.close();
}

function resumeSnapshot(threadId = 'thread-trial') {
  return { threadId, route: { pathname: `/threads/${threadId}`, search: '', hash: '' }, draft: { text: 'resume me' } };
}

function noop() {}

test('first packaged launch without an installer marker keeps the installed baseline', async () => {
  const context = setupInstall({ installer: false });
  const resume = createRestartResume({ userDataRoot: context.userDataRoot });
  try {
    assert.equal(resume.save(resumeSnapshot()), true);
    const trial = createRuntimeTrial({
      app: appFor(context.installRoot, { packaged: true }),
      installRoot: context.installRoot,
      userDataRoot: context.userDataRoot,
      getServices: () => ({ probeRuntimeHealth: async () => true, stopAll: async () => true }),
      onUnexpectedExit: noop,
      dbg: noop,
    });
    assert.equal(trial.bindings.slots, undefined);
    assert.equal(trial.serviceOptions.runtimeRoot, context.installRoot);

    const pending = await Promise.race([
      trial.bindings.startupReady.then(() => 'resolved'),
      new Promise((resolve) => setTimeout(() => resolve('pending'), 50)),
    ]);
    assert.equal(pending, 'pending', 'startupReady must not resolve before launch');

    let starts = 0;
    assert.equal(
      await trial.launch(async () => {
        starts += 1;
      }),
      true,
    );
    assert.equal(starts, 1);
    await trial.bindings.startupReady;
    assert.equal(resume.consume()?.threadId, 'thread-trial');
  } finally {
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});

test('installer baseline without a pending trial starts immediately and passes exits through', async () => {
  const context = setupInstall();
  try {
    const exits = [];
    const trial = createRuntimeTrial({
      app: appFor(context.installRoot),
      installRoot: context.installRoot,
      userDataRoot: context.userDataRoot,
      getServices: () => ({ probeRuntimeHealth: async () => true, stopAll: async () => true }),
      onUnexpectedExit: (event) => exits.push(event),
      dbg: noop,
    });
    assert.ok(trial.bindings.slots, 'the writable installer profile owns a slot pointer');
    assert.equal(trial.bindings.slots.read().activeKind, 'install');
    assert.equal(trial.bindings.slots.read().pendingTrial, false);
    assert.equal(trial.serviceOptions.runtimeRoot, context.installRoot);

    let starts = 0;
    assert.equal(
      await trial.launch(async () => {
        starts += 1;
      }),
      true,
    );
    assert.equal(starts, 1);
    trial.serviceOptions.onUnexpectedExit({ service: 'api', code: 1 });
    assert.deepEqual(exits, [{ service: 'api', code: 1 }], 'a non-trial service exit is delegated to the shell');
    await trial.bindings.startupReady;
  } finally {
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});

test('pending trial confirms only after live health and first paint, then consumes the resume snapshot', async () => {
  const context = setupInstall();
  const health = await startHealthServer(200);
  try {
    await activateFastRuntime(context, '1.1.0');
    const resume = createRestartResume({ userDataRoot: context.userDataRoot });
    assert.equal(resume.save(resumeSnapshot()), true);

    const trial = createRuntimeTrial({
      app: appFor(context.installRoot),
      installRoot: context.installRoot,
      userDataRoot: context.userDataRoot,
      getServices: () => ({
        probeRuntimeHealth: () => health.probe(),
        stopAll: async () => true,
      }),
      onUnexpectedExit: noop,
      dbg: noop,
    });
    const slotRoot = path.join(context.userDataRoot, 'runtime-slots', 'slot-b');
    assert.equal(trial.serviceOptions.runtimeRoot, slotRoot);
    assert.equal(trial.serviceOptions.runtimeVersion, '1.1.0');
    assert.equal(trial.bindings.slots.read().pendingTrial, true);

    const manager = new ServiceManager(context.installRoot, {
      frontendPort: 0,
      apiPort: 0,
      redisPort: 0,
      ...trial.serviceOptions,
    });
    assert.equal(manager.root, context.installRoot);
    assert.equal(manager.runtimeRoot, slotRoot);
    assert.equal(manager.runtimeVersion, '1.1.0');

    const projectDir = path.join(context.userDataRoot, 'project');
    fs.mkdirSync(projectDir, { recursive: true });
    write(projectDir, 'cat-config.json', '{"workspace":"owner-original"}');
    write(projectDir, '.claude/settings.json', '{"owned":true}');
    prepareProjectMirrors({
      installRoot: context.installRoot,
      runtimeRoot: manager.runtimeRoot,
      projectDir,
      log: noop,
    });
    const packagesTarget = fs.realpathSync.native(path.join(projectDir, 'packages'));
    assert.equal(
      packagesTarget.toLowerCase(),
      fs.realpathSync.native(path.join(slotRoot, 'packages')).toLowerCase(),
      'the workspace package mirror must follow the active runtime slot',
    );
    assert.equal(fs.readFileSync(path.join(projectDir, 'cat-config.json'), 'utf8'), '{"workspace":"owner-original"}');
    assert.equal(fs.readFileSync(path.join(projectDir, '.claude/settings.json'), 'utf8'), '{"owned":true}');

    let started = false;
    assert.equal(
      await trial.launch(async () => {
        started = true;
        trial.bindings.onClientReady();
      }),
      true,
    );
    assert.equal(started, true);
    assert.equal(trial.bindings.slots.read().pendingTrial, false);
    assert.equal(trial.bindings.slots.read().version, '1.1.0');
    assert.deepEqual(trial.bindings.slots.read().failedVersions, []);

    await trial.bindings.startupReady;
    const restored = resume.consume();
    assert.equal(restored?.threadId, 'thread-trial');
    assert.equal(fs.existsSync(path.join(context.userDataRoot, RESTART_RESUME_FILE)), false);
  } finally {
    await closeHealth(health);
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});

test('a failed API launch is recorded as startup failure, not a failed first render', async () => {
  const context = setupInstall();
  try {
    await activateFastRuntime(context, '1.1.1');
    const trial = createRuntimeTrial({
      app: appFor(context.installRoot),
      installRoot: context.installRoot,
      userDataRoot: context.userDataRoot,
      getServices: () => assert.fail('should not probe an API that failed to start'),
      onUnexpectedExit: noop,
      dbg: noop,
    });
    const started = await trial.launch(async () => {
      throw new Error('Missing runtime asset');
    });
    assert.equal(started, false);
    const { activeSlot, lastRollback } = trial.bindings.slots.read();
    assert.equal(activeSlot, 'a');
    assert.equal(lastRollback.reason, 'startup_failed');
  } finally {
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});

test('an unexpected service exit rolls back the trial and leaves the one-shot snapshot unconsumed', async () => {
  const context = setupInstall();
  const health = await startHealthServer(200);
  try {
    await activateFastRuntime(context, '1.1.1');
    const resume = createRestartResume({ userDataRoot: context.userDataRoot });
    assert.equal(resume.save(resumeSnapshot('thread-crash')), true);

    const trial = createRuntimeTrial({
      app: appFor(context.installRoot),
      installRoot: context.installRoot,
      userDataRoot: context.userDataRoot,
      getServices: () => ({ probeRuntimeHealth: () => health.probe(), stopAll: async () => true }),
      onUnexpectedExit: noop,
      dbg: noop,
    });
    assert.equal(trial.bindings.slots.read().pendingTrial, true);

    const ready = await trial.launch(async () => {
      trial.serviceOptions.onUnexpectedExit({ service: 'api', code: 1 });
    });
    assert.equal(ready, false, 'a pending trial must not report startup success after a crash');
    const state = trial.bindings.slots.read();
    assert.equal(state.activeSlot, 'a');
    assert.equal(state.version, null);
    assert.equal(state.pendingTrial, false);
    assert.deepEqual(state.failedVersions, ['1.1.1']);
    assert.equal(trial.bindings.slots.resolveRoot(), context.installRoot);

    const pending = await Promise.race([
      trial.bindings.startupReady.then(() => 'resolved'),
      new Promise((resolve) => setTimeout(() => resolve('pending'), 50)),
    ]);
    assert.equal(pending, 'pending', 'a rolled-back trial must not release the startup gate');
    assert.equal(
      fs.existsSync(path.join(context.userDataRoot, RESTART_RESUME_FILE)),
      true,
      'the failed launch must not consume the snapshot intended for the next good start',
    );
    assert.equal(resume.consume()?.threadId, 'thread-crash');

    const next = createRuntimeTrial({
      app: appFor(context.installRoot),
      installRoot: context.installRoot,
      userDataRoot: context.userDataRoot,
      getServices: () => ({ probeRuntimeHealth: async () => true, stopAll: async () => true }),
      onUnexpectedExit: noop,
      dbg: noop,
    });
    assert.equal(
      next.serviceOptions.runtimeRoot,
      context.installRoot,
      'the next start falls back to the installed runtime',
    );
    assert.equal(next.bindings.slots.read().pendingTrial, false);
  } finally {
    await closeHealth(health);
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});
