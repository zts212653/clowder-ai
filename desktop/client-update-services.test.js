'use strict';

// Client update services: real download -> verified fast runtime slot -> the
// ServiceManager/project-mirror layout the next launch would actually use.
// Test-owned HTTP, loopback and temp directories only. No fixed service ports.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { test } = require('node:test');

const moduleHome = fs.mkdtempSync(path.join(os.tmpdir(), 'client-update-services-module-'));
const homeKeys = ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA'];
const previousHome = Object.fromEntries(homeKeys.map((key) => [key, process.env[key]]));
for (const key of homeKeys) process.env[key] = moduleHome;
delete process.env.CAT_CAFE_DESKTOP_INSTANCE_ROOT;

const ServiceManager = require('./service-manager');
const { describeClient } = require('./client-update-policy');
const { createClientUpdatePrimitives } = require('./client-update-primitives');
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

function setupInstall() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'client-update-services-'));
  const installRoot = path.join(root, 'install');
  const userDataRoot = path.join(root, 'user-data');
  fs.mkdirSync(installRoot, { recursive: true });
  fs.mkdirSync(userDataRoot, { recursive: true });
  seedBaseline(installRoot);
  write(userDataRoot, '.cat-cafe/desktop-config.json', JSON.stringify({ installType: 'installer' }));
  return { root, installRoot, userDataRoot };
}

function appFor(installRoot) {
  return {
    isPackaged: true,
    getVersion: () => '1.0.0',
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

async function makeArtifact(root, version) {
  const source = writeRuntimeSource(root, version);
  const archive = path.join(root, `fast-runtime-${version}-${crypto.randomBytes(4).toString('hex')}.tar.gz`);
  await createFastRuntimeArchive({ runtimeDir: source, file: archive, tar, includeNodeModules: true });
  const bytes = fs.readFileSync(archive);
  return {
    bytes,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    size: bytes.length,
    assetName: `fast-runtime-${version}.tar.gz`,
  };
}

function targetFor(version, artifact, url) {
  return {
    targetVersion: version,
    kind: 'fast-runtime',
    url,
    sha256: artifact.sha256,
    size: artifact.size,
    assetName: artifact.assetName,
    shellVersion: '1.0.0',
    minShellVersion: '1.0.0',
    maxShellVersion: '1.5.0',
    entry: 'packages/api/dist/index.js',
  };
}

function startAssetServer(artifact) {
  const server = http.createServer((request, response) => {
    if (request.url !== '/fast-runtime.tar.gz') {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, {
      'content-type': 'application/gzip',
      'content-length': artifact.bytes.length,
      etag: '"runtime-v1"',
    });
    response.end(artifact.bytes);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        origin: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function startHealthServer() {
  const server = http.createServer((request, response) => {
    const healthy = request.url === '/health';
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

// Minimal Electron net adapter over real node sockets; the update primitive
// keeps its real request/redirect/response handling.
function electronNetAdapter() {
  return {
    request(options) {
      const rawUrl = typeof options === 'string' ? options : options.url;
      const request = new EventEmitter();
      const headers = {};
      let follow = false;
      let aborted = false;
      request.setHeader = (name, value) => {
        headers[name] = value;
      };
      request.removeHeader = () => {
        throw new Error('removeHeader must not run after send');
      };
      request.abort = () => {
        aborted = true;
      };
      request.followRedirect = () => {
        follow = true;
      };
      request.end = () => send(rawUrl);

      function send(url) {
        if (aborted) return;
        const target = new URL(url);
        const transport = target.protocol === 'http:' ? http : https;
        const native = transport.request(target, { method: 'GET', headers }, (response) => {
          if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
            const next = new URL(response.headers.location, target).href;
            response.resume();
            follow = false;
            request.emit('redirect', response.statusCode, 'GET', next, response.headers);
            if (follow) send(next);
            else request.emit('error', new Error('redirect was not followed'));
            return;
          }
          response.url = target.href;
          request.emit('response', response);
        });
        native.on('error', (error) => request.emit('error', error));
        native.end();
      }

      return request;
    },
  };
}

function noop() {}

function resumeSnapshot(threadId) {
  return { threadId, route: { pathname: `/threads/${threadId}`, search: '', hash: '' }, draft: { text: 'resume me' } };
}

function readApiLaunches(manager, userDataRoot) {
  const calls = [];
  manager._startProcess = (name, command, args, options = {}) => calls.push({ name, command, args, options });
  manager._waitForHttpReady = async () => {};
  return {
    calls,
    async start() {
      fs.mkdirSync(path.join(userDataRoot, 'project'), { recursive: true });
      await manager._startApi(process.execPath, userDataRoot);
      manager._startNextJs();
      const api = calls.find((call) => call.name === 'api');
      const web = calls.find((call) => call.name === 'web');
      return { api, web, env: api.options.envOverrides ?? {} };
    },
  };
}

test('a verified fast runtime download applies to B and the next launch uses slot API/Web/MCP with the original workspace', async () => {
  const context = setupInstall();
  const artifact = await makeArtifact(context.root, '1.1.0');
  const assets = await startAssetServer(artifact);
  const health = await startHealthServer();
  try {
    let runtimeVersion = '1.0.0';
    const resume = createRestartResume({ userDataRoot: context.userDataRoot });
    const slots = createRuntimeSlots({
      userDataRoot: context.userDataRoot,
      installRoot: context.installRoot,
      shellVersion: '1.0.0',
    });
    const progress = [];
    const order = [];
    const primitive = createClientUpdatePrimitives({
      info: () => ({
        appVersion: runtimeVersion,
        shellVersion: '1.0.0',
        runtimeVersion,
        platform: 'win32',
        arch: 'x64',
        installKind: 'installed',
        capabilities: { fastRuntime: true, fullInstaller: true },
        failedVersions: [],
      }),
      userDataRoot: context.userDataRoot,
      net: electronNetAdapter(),
      platform: 'win32',
      arch: 'x64',
      slots,
      saveResume: (snapshot) => {
        order.push('saveResume');
        return resume.save(snapshot);
      },
      clearResume: () => {
        order.push('clearResume');
        resume.clear();
      },
      stopServices: async () => {
        order.push('stop');
      },
      startServices: async () => {
        order.push('start');
      },
      relaunch: async () => {
        order.push('relaunch');
      },
      quitApp: async () => {
        order.push('quit');
      },
      onProgress: (state) => progress.push(state.phase),
      dbg: noop,
    });

    const policy = { allowedOrigins: [assets.origin], allowInsecureOrigins: [assets.origin] };
    const downloaded = await primitive.downloadAndStage(
      targetFor('1.1.0', artifact, `${assets.origin}/fast-runtime.tar.gz`),
      policy,
    );
    assert.equal(downloaded.ok, true);
    assert.ok(progress.includes('downloading'));
    assert.ok(progress.includes('verifying'));
    assert.ok(progress.includes('ready'));
    assert.equal(slots.read().activeKind, 'install', 'a download must only stage the inactive slot');

    const applied = await primitive.applyAndRestart(resumeSnapshot('thread-update'));
    assert.equal(applied.ok, true);
    assert.deepEqual(order, ['saveResume', 'stop', 'relaunch', 'quit']);
    const active = slots.read();
    assert.equal(active.activeSlot, 'b');
    assert.equal(active.version, '1.1.0');
    assert.equal(active.pendingTrial, true);
    assert.equal(fs.existsSync(path.join(context.userDataRoot, RESTART_RESUME_FILE)), true);

    runtimeVersion = '1.1.0';
    const result = primitive.getLastUpgradeResult();
    assert.equal(result.status, 'success');
    assert.equal(result.version, '1.1.0');

    const trial = createRuntimeTrial({
      app: appFor(context.installRoot),
      installRoot: context.installRoot,
      userDataRoot: context.userDataRoot,
      getServices: () => ({ probeRuntimeHealth: () => health.probe(), stopAll: async () => true }),
      onUnexpectedExit: noop,
      dbg: noop,
    });
    const slotRoot = path.join(context.userDataRoot, 'runtime-slots', 'slot-b');
    assert.equal(trial.serviceOptions.runtimeRoot, slotRoot);

    const manager = new ServiceManager(context.installRoot, {
      frontendPort: 0,
      apiPort: 0,
      redisPort: 0,
      runtimeRoot: trial.serviceOptions.runtimeRoot,
    });
    const launch = readApiLaunches(manager, context.userDataRoot);
    const selected = await launch.start();
    assert.equal(selected.api.args.at(-1), path.join(slotRoot, 'packages', 'api', 'dist', 'index.desktop.js'));
    assert.equal(selected.web.args[1], path.join(slotRoot, 'packages', 'web'));
    assert.equal(selected.env.CAT_CAFE_RUNTIME_ROOT, context.installRoot, 'shell assets stay installed');
    const mcpEntry = selected.env.CAT_CAFE_MCP_SERVER_PATH;
    assert.equal(mcpEntry, path.join(slotRoot, 'packages', 'mcp-server', 'dist', 'index.js'));
    assert.equal(fs.readFileSync(mcpEntry, 'utf8'), "console.log('mcp 1.1.0');\n");
    assert.equal(selected.env.CAT_CAFE_WORKSPACE_ROOT, path.join(context.userDataRoot, 'project'));

    const projectDir = selected.env.CAT_CAFE_WORKSPACE_ROOT;
    write(projectDir, 'cat-config.json', '{"workspace":"owner-original"}');
    write(projectDir, '.claude/settings.json', '{"owned":true}');
    prepareProjectMirrors({
      installRoot: context.installRoot,
      runtimeRoot: manager.runtimeRoot,
      projectDir,
      log: noop,
    });
    assert.equal(
      fs.realpathSync.native(path.join(projectDir, 'packages')).toLowerCase(),
      fs.realpathSync.native(path.join(slotRoot, 'packages')).toLowerCase(),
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
    await trial.bindings.startupReady;
    assert.equal(resume.consume()?.threadId, 'thread-update');
    assert.equal(fs.existsSync(path.join(context.userDataRoot, RESTART_RESUME_FILE)), false);
  } finally {
    await assets.close();
    if (health.server.listening) await health.close();
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});

test('tampering after services stop blocks the slot flip, restores services and keeps the installed runtime', async () => {
  const context = setupInstall();
  const artifact = await makeArtifact(context.root, '1.2.0');
  const assets = await startAssetServer(artifact);
  try {
    const resume = createRestartResume({ userDataRoot: context.userDataRoot });
    const slots = createRuntimeSlots({
      userDataRoot: context.userDataRoot,
      installRoot: context.installRoot,
      shellVersion: '1.0.0',
    });
    const calls = [];
    let tampered = false;
    let stagedPath;
    const primitive = createClientUpdatePrimitives({
      info: () => ({
        appVersion: '1.0.0',
        shellVersion: '1.0.0',
        runtimeVersion: '1.0.0',
        platform: 'win32',
        arch: 'x64',
        installKind: 'installed',
        capabilities: { fastRuntime: true, fullInstaller: true },
        failedVersions: [],
      }),
      userDataRoot: context.userDataRoot,
      net: electronNetAdapter(),
      platform: 'win32',
      arch: 'x64',
      slots,
      saveResume: (snapshot) => resume.save(snapshot),
      clearResume: () => {
        calls.push('clearResume');
        resume.clear();
      },
      stopServices: async () => {
        calls.push('stop');
        fs.appendFileSync(stagedPath, Buffer.from('tampered-after-stop'));
        tampered = true;
      },
      startServices: async () => {
        calls.push('start');
      },
      relaunch: async () => {
        calls.push('relaunch');
      },
      quitApp: async () => {
        calls.push('quit');
      },
      dbg: noop,
    });

    const staged = await primitive.downloadAndStage(
      targetFor('1.2.0', artifact, `${assets.origin}/fast-runtime.tar.gz`),
      { allowedOrigins: [assets.origin], allowInsecureOrigins: [assets.origin] },
    );
    stagedPath = staged.path;
    const applied = await primitive.applyAndRestart(resumeSnapshot('thread-tamper')).then(
      () => null,
      (error) => error,
    );
    assert.match(applied?.message ?? '', /Execution-adjacent.*verification failed/);
    assert.equal(tampered, true);
    assert.equal(calls.includes('start'), true, 'services stopped by the apply must be restored');
    assert.equal(calls.includes('clearResume'), true);
    assert.equal(calls.includes('relaunch'), false);
    assert.equal(fs.existsSync(path.join(context.userDataRoot, RESTART_RESUME_FILE)), false);
    assert.equal(slots.read().activeKind, 'install');
    assert.equal(slots.read().pendingTrial, false);
    assert.equal(primitive.getLastUpgradeResult().status, 'failed');

    const trial = createRuntimeTrial({
      app: appFor(context.installRoot),
      installRoot: context.installRoot,
      userDataRoot: context.userDataRoot,
      getServices: () => ({ probeRuntimeHealth: async () => true, stopAll: async () => true }),
      onUnexpectedExit: noop,
      dbg: noop,
    });
    assert.equal(trial.serviceOptions.runtimeRoot, context.installRoot);

    const manager = new ServiceManager(context.installRoot, {
      frontendPort: 0,
      apiPort: 0,
      redisPort: 0,
      runtimeRoot: trial.serviceOptions.runtimeRoot,
    });
    const launch = readApiLaunches(manager, context.userDataRoot);
    const selected = await launch.start();
    assert.equal(selected.api.args.at(-1), path.join(context.installRoot, 'packages', 'api', 'dist', 'index.js'));
    assert.equal(selected.web.args[1], path.join(context.installRoot, 'packages', 'web'));
    assert.equal(selected.env.CAT_CAFE_RUNTIME_ROOT, context.installRoot);

    const projectDir = selected.env.CAT_CAFE_WORKSPACE_ROOT;
    prepareProjectMirrors({
      installRoot: context.installRoot,
      runtimeRoot: manager.runtimeRoot,
      projectDir,
      log: noop,
    });
    assert.equal(
      fs.realpathSync.native(path.join(projectDir, 'packages')).toLowerCase(),
      fs.realpathSync.native(path.join(context.installRoot, 'packages')).toLowerCase(),
      'a rolled-back update must not keep the workspace package mirror pointed at the failed slot',
    );
  } finally {
    await assets.close();
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});

for (const failedStep of ['relaunch', 'quitApp']) {
  test(`failed ${failedStep} undoes the slot flip before restoring services`, async (t) => {
    const { root, installRoot, userDataRoot } = setupInstall();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const artifact = await makeArtifact(root, '1.2.0');
    const assets = await startAssetServer(artifact);
    t.after(() => assets.close());
    const resume = createRestartResume({ userDataRoot });
    const settings = { installRoot, userDataRoot, shellVersion: '1.0.0' };
    const slots = createRuntimeSlots(settings);
    let restartedFrom;
    const client = { slots, userDataRoot, platform: 'win32', arch: 'x64', app: appFor(installRoot) };
    const primitive = createClientUpdatePrimitives({
      ...client,
      info: () => describeClient(client),
      net: electronNetAdapter(),
      saveResume: resume.save,
      clearResume: resume.clear,
      stopServices: noop,
      startServices: () => {
        restartedFrom = slots.resolveRoot();
      },
      relaunch: noop,
      quitApp: noop,
      [failedStep]() {
        assert.equal(slots.read().activeSlot, 'b');
        throw new Error('simulated restart failure');
      },
    });
    await primitive.downloadAndStage(targetFor('1.2.0', artifact, `${assets.origin}/fast-runtime.tar.gz`), {
      allowedOrigins: [assets.origin],
      allowInsecureOrigins: [assets.origin],
    });
    await assert.rejects(primitive.applyAndRestart(resumeSnapshot('failed-restart')), /simulated restart failure/);
    assert.equal(restartedFrom, installRoot);
    const next = createRuntimeSlots(settings).read();
    assert.equal(next.activeSlot, 'a');
    assert.equal(next.pendingTrial, false);
    assert.deepEqual(next.failedVersions, ['1.2.0']);
    assert.equal(resume.consume(), null);
    assert.equal(primitive.getLastUpgradeResult().status, 'failed');
  });
}
