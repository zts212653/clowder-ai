const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const { existsSync, mkdirSync, rmSync, writeFileSync } = fs;
const { mkdtemp } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

const moduleHome = path.join(tmpdir(), `service-manager-module-${process.pid}`);
mkdirSync(moduleHome, { recursive: true });
process.env.HOME = moduleHome;
process.env.LOCALAPPDATA = moduleHome;
process.env.USERPROFILE = moduleHome;

const ServiceManager = require('./service-manager');
const { probeStartupResponse } = require('./startup-services');

after(() => {
  rmSync(moduleHome, { recursive: true, force: true });
});

function seedMirrorSource(root, name, probeFile = '.keep') {
  const dir = path.join(root, name);
  mkdirSync(path.dirname(path.join(dir, probeFile)), { recursive: true });
  writeFileSync(path.join(dir, probeFile), `${name}\n`, 'utf-8');
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

test('macOS API can launch an fnm CLI with a Finder PATH', { skip: process.platform !== 'darwin' }, async () => {
  const bin = path.join(moduleHome, '.local', 'share', 'fnm', 'aliases', 'default', 'bin');
  mkdirSync(bin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const cli = 'clowder-fnm-test-cli';
  writeFileSync(path.join(bin, cli), '#!/usr/bin/env node\nprocess.stdout.write(process.env.PATH);\n', { mode: 0o755 });

  const manager = new ServiceManager(moduleHome, { frontendPort: 3003, apiPort: 3004 });
  const originalPath = process.env.PATH;
  const finderPath = '/usr/bin:/bin:/usr/sbin:/sbin';
  try {
    process.env.PATH = finderPath;
    manager._startProcess('api', cli, []);
    const child = manager.procs.api;
    let childPath = '';
    child.stdout.on('data', (chunk) => {
      childPath += chunk;
    });
    const [code] = await once(child, 'close');
    assert.equal(code, 0);
    assert.ok(childPath.startsWith(`${finderPath}:`));
    assert.equal(childPath.split(':').filter((entry) => entry === bin).length, 1);
    assert.equal(process.env.PATH, finderPath);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

test('declares the packaged Web frontend ready only after an HTTP response', async () => {
  const tcpOnly = net.createServer((socket) => socket.destroy());
  const web = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html', 'x-clowder-desktop-startup-id': 'our-child' });
    response.end('<!doctype html><title>Clowder AI</title>');
  });

  try {
    const tcpPort = await listen(tcpOnly);
    assert.equal(await probeStartupResponse('127.0.0.1', tcpPort, '/', 'our-child'), 'unavailable');
    await close(tcpOnly);

    const webPort = await listen(web);
    assert.equal(await probeStartupResponse('127.0.0.1', webPort, '/', 'our-child'), 'ready');
    assert.equal(await probeStartupResponse('127.0.0.1', webPort, '/', 'other-child'), 'foreign');
  } finally {
    if (tcpOnly.listening) await close(tcpOnly);
    if (web.listening) await close(web);
  }
});

test('settles the packaged Web readiness probe when the HTTP response stalls', async () => {
  const originalGet = http.get;
  const stalledRequest = new EventEmitter();
  stalledRequest.setTimeout = (_timeout, onTimeout) => {
    setImmediate(onTimeout);
    return stalledRequest;
  };
  stalledRequest.destroy = () => setImmediate(() => stalledRequest.emit('close'));
  http.get = () => stalledRequest;

  try {
    const result = await Promise.race([
      probeStartupResponse('127.0.0.1', 3003, '/', 'our-child'),
      new Promise((resolve) => setTimeout(() => resolve('still-pending'), 100)),
    ]);

    assert.equal(result, 'unavailable', 'a timeout followed only by close must release the outer startup deadline');
  } finally {
    http.get = originalGet;
  }
});

test('mirrors bundled plugins into the writable API project root', async () => {
  const installRoot = await mkdtemp(path.join(tmpdir(), 'service-manager-install-'));
  const userDataRoot = await mkdtemp(path.join(tmpdir(), 'service-manager-user-'));
  try {
    for (const name of ['.claude', 'assets', 'docs', 'guides', 'packages', 'scripts']) {
      seedMirrorSource(installRoot, name);
    }
    seedMirrorSource(installRoot, 'cat-cafe-skills', path.join('refs', 'shared-rules.md'));
    seedMirrorSource(installRoot, 'plugins', path.join('github', 'plugin.yaml'));

    const manager = new ServiceManager(installRoot, { frontendPort: 3003, apiPort: 3004 });

    manager._ensureUserDataDir(userDataRoot);

    assert.equal(existsSync(path.join(userDataRoot, 'project', 'plugins', 'github', 'plugin.yaml')), true);
  } finally {
    rmSync(installRoot, { recursive: true, force: true });
    rmSync(userDataRoot, { recursive: true, force: true });
  }
});

test('recovers a reader failure without repeatedly rebuilding a correct junction', async () => {
  const installRoot = await mkdtemp(path.join(tmpdir(), 'service-manager-install-'));
  const userDataRoot = await mkdtemp(path.join(tmpdir(), 'service-manager-user-'));
  try {
    for (const name of ['.claude', 'assets', 'guides', 'packages', 'scripts']) {
      seedMirrorSource(installRoot, name);
    }
    seedMirrorSource(installRoot, 'docs', path.join('harness-feedback', 'eval-domains', 'eval-design-gate.yaml'));
    seedMirrorSource(installRoot, 'cat-cafe-skills', path.join('refs', 'shared-rules.md'));
    seedMirrorSource(installRoot, 'cat-cafe-skills', path.join('custody-recognition', 'SKILL.md'));
    seedMirrorSource(installRoot, 'plugins', path.join('github', 'plugin.yaml'));

    const pluginProbePath = path.join(userDataRoot, 'project', 'cat-cafe-skills', 'refs', 'shared-rules.md');
    const pluginMirrorPath = path.join(userDataRoot, 'project', 'cat-cafe-skills');
    const originalReadFileSync = fs.readFileSync;
    const originalSymlinkSync = fs.symlinkSync;
    let pluginProbeReads = 0;
    let pluginMirrorLinks = 0;
    fs.symlinkSync = function symlinkSyncWithProbeCount(src, dst, type) {
      if (dst === pluginMirrorPath) pluginMirrorLinks += 1;
      return originalSymlinkSync.call(this, src, dst, type);
    };
    fs.readFileSync = function readFileSyncWithOnePluginProbeFailure(filePath, ...args) {
      if (filePath === pluginProbePath) {
        pluginProbeReads += 1;
        throw Object.assign(new Error('simulated unreadable mirror in parent reader'), { code: 'UNKNOWN' });
      }
      return originalReadFileSync.call(this, filePath, ...args);
    };

    try {
      const manager = new ServiceManager(installRoot, { frontendPort: 3003, apiPort: 3004 });

      manager._ensureUserDataDir(userDataRoot);
      await manager._waitForProjectMirrors(userDataRoot, 2_000, process.execPath);
    } finally {
      fs.readFileSync = originalReadFileSync;
      fs.symlinkSync = originalSymlinkSync;
    }

    assert.ok(pluginProbeReads >= 1, 'startup must observe the failing parent reader');
    assert.ok(pluginMirrorLinks <= 2, 'recovery must not repeatedly recreate the junction');
    assert.equal(existsSync(pluginProbePath), true);
  } finally {
    rmSync(installRoot, { recursive: true, force: true });
    rmSync(userDataRoot, { recursive: true, force: true });
  }
});

test('waits for all startup-critical mirror files before spawning services', async () => {
  const installRoot = await mkdtemp(path.join(tmpdir(), 'service-manager-install-'));
  const userDataRoot = await mkdtemp(path.join(tmpdir(), 'service-manager-user-'));
  try {
    for (const name of ['.claude', 'assets', 'guides', 'packages', 'scripts']) {
      seedMirrorSource(installRoot, name);
    }
    seedMirrorSource(installRoot, 'docs', path.join('harness-feedback', 'eval-domains', 'eval-design-gate.yaml'));
    seedMirrorSource(installRoot, 'cat-cafe-skills', path.join('refs', 'shared-rules.md'));
    seedMirrorSource(installRoot, 'cat-cafe-skills', path.join('custody-recognition', 'SKILL.md'));
    seedMirrorSource(installRoot, 'plugins', path.join('github', 'plugin.yaml'));

    const manager = new ServiceManager(installRoot, { frontendPort: 3003, apiPort: 3004 });
    manager._ensureUserDataDir(userDataRoot);
    await manager._waitForProjectMirrors(userDataRoot, 1_000);
  } finally {
    rmSync(installRoot, { recursive: true, force: true });
    rmSync(userDataRoot, { recursive: true, force: true });
  }
});
