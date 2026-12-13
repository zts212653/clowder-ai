// Client update primitives — policy, real HTTP transport, and apply lifecycle.

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const { describe, test, beforeEach, afterEach } = require('node:test');

const { createClientUpdatePrimitives } = require('./client-update-primitives');
const { createRestartResume } = require('./restart-resume');

// ── Real local HTTP transport ──────────────────────────────────────────

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, origin: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function stopServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

/**
 * Minimal Electron `net` adapter over node:http(s). It preserves the real
 * network path (including redirect events, Range headers, and removeHeader)
 * so tests exercise actual sockets instead of a canned response.
 */
function electronNetAdapter() {
  return {
    request(options) {
      const rawUrl = typeof options === 'string' ? options : options.url;
      const req = new EventEmitter();
      const headers = {};
      let follow = false;
      let aborted = false;
      let native = null;
      req.setHeader = (name, value) => {
        headers[name] = value;
      };
      req.removeHeader = () => {
        throw new Error('removeHeader must not be used after send');
      };
      req.abort = () => {
        aborted = true;
        native?.destroy();
      };
      req.followRedirect = () => {
        follow = true;
      };
      req.end = () => send(rawUrl);

      function send(url) {
        if (aborted) return;
        const target = new URL(url);
        const mod = target.protocol === 'http:' ? http : https;
        native = mod.request(target, { method: 'GET', headers }, (res) => {
          if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
            const next = new URL(res.headers.location, target).href;
            res.resume();
            follow = false;
            req.emit('redirect', res.statusCode, 'GET', next, res.headers);
            if (follow) send(next);
            else req.emit('error', new Error('redirect was not followed'));
            return;
          }
          res.url = target.href;
          req.emit('response', res);
        });
        native.on('error', (error) => req.emit('error', error));
        native.end();
      }

      return req;
    },
  };
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function makeAssetServer(asset, { etag = '"asset-v1"', state } = {}) {
  return (req, res) => {
    state?.requests.push({ url: req.url, headers: req.headers });
    if (req.url === '/redirect-same') {
      res.writeHead(302, { location: '/asset.exe' });
      res.end();
      return;
    }
    if (req.url === '/asset.exe' && req.headers.range && req.headers['if-range'] === etag) {
      const start = Number(/bytes=(\d+)-/.exec(req.headers.range)[1]);
      res.writeHead(206, {
        'content-range': `bytes ${start}-${asset.length - 1}/${asset.length}`,
        etag,
      });
      res.end(asset.subarray(start));
      return;
    }
    if (req.url === '/asset.exe') {
      res.writeHead(200, { etag, 'content-length': asset.length });
      if (asset.length > 1) {
        res.write(asset.subarray(0, Math.floor(asset.length / 2)));
        setTimeout(() => res.end(asset.subarray(Math.floor(asset.length / 2))), 5);
      } else {
        res.end(asset);
      }
      return;
    }
    res.writeHead(404);
    res.end();
  };
}

// ── Fixture ────────────────────────────────────────────────────────────

describe('client update primitives', () => {
  let tempDir;
  let origin;
  let server;
  let state;
  let asset;
  let net;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cup-'));
    asset = Buffer.from(`installer-bytes-${Math.random()}`);
    state = { requests: [] };
    ({ server, origin } = await startServer(makeAssetServer(asset, { state })));
    net = electronNetAdapter();
  });

  afterEach(async () => {
    await stopServer(server);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function policy(extra = {}) {
    return { allowedOrigins: [origin], allowInsecureOrigins: [origin], ...extra };
  }

  function fullTarget(overrides = {}) {
    return {
      targetVersion: '1.1.0',
      kind: 'full-installer',
      url: `${origin}/asset.exe`,
      sha256: sha256(asset),
      size: asset.length,
      assetName: 'ClowderAI-Setup-1.1.0.exe',
      shellVersion: '1.0.0',
      ...overrides,
    };
  }

  function fastTarget(overrides = {}) {
    return {
      targetVersion: '1.1.0',
      kind: 'fast-runtime',
      url: `${origin}/asset.exe`,
      sha256: sha256(asset),
      size: asset.length,
      assetName: 'runtime-1.1.0.tar.gz',
      shellVersion: '1.0.0',
      minShellVersion: '1.0.0',
      maxShellVersion: '2.0.0',
      entry: 'packages/api/dist/index.js',
      ...overrides,
    };
  }

  function makePrimitive(overrides = {}) {
    const calls = [];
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
      userDataRoot: tempDir,
      net,
      netSession: null,
      platform: 'win32',
      arch: 'x64',
      stopServices: async () => calls.push('stop'),
      startServices: async () => calls.push('start'),
      quitApp: async () => calls.push('quit'),
      relaunch: async () => calls.push('relaunch'),
      saveResume: async (snapshot) => calls.push(['saveResume', snapshot]),
      clearResume: async () => calls.push('clearResume'),
      slots: {
        stage: async (file, target) => {
          calls.push(['stage', file, target.targetVersion]);
          return { slot: 'b', token: 1 };
        },
        verify: async (receipt) => calls.push(['verify', receipt]),
        activate: async (receipt) => calls.push(['activate', receipt]),
      },
      onProgress: (event) => calls.push(['progress', event]),
      openPath: async (targetPath) => {
        calls.push(['openPath', targetPath]);
        return '';
      },
      dbg: () => {},
      ...overrides,
    });
    return { primitive, calls };
  }

  function updatesRoot() {
    return path.join(tempDir, 'updates');
  }

  async function rejectWith(promise, pattern) {
    await assert.rejects(promise, (error) => {
      assert.match(error.message, pattern);
      return true;
    });
  }

  test('clientInfo normalizes installed state and slot capability', () => {
    const { primitive } = makePrimitive();
    const info = primitive.clientInfo();
    assert.equal(info.appVersion, '1.0.0');
    assert.equal(info.installKind, 'installed');
    assert.equal(info.capabilities.fastRuntime, true);
    assert.equal(info.capabilities.fullInstaller, true);

    const noSlots = makePrimitive({ slots: undefined });
    assert.equal(noSlots.primitive.clientInfo().capabilities.fastRuntime, false);
    const dev = makePrimitive({
      info: () => ({ appVersion: '1.0.0', installKind: 'dev' }),
    });
    assert.equal(dev.primitive.clientInfo().installKind, 'dev');
  });

  test('downloadAndStage downloads over real HTTP, verifies, and reports neutral progress', async () => {
    const { primitive, calls } = makePrimitive();
    const result = await primitive.downloadAndStage(fullTarget(), policy());

    assert.equal(result.ok, true);
    assert.equal(result.kind, 'full-installer');
    const stagedFile = path.join(updatesRoot(), `1.1.0-${sha256(asset).slice(0, 12)}-ClowderAI-Setup-1.1.0.exe`);
    assert.deepEqual(fs.readFileSync(stagedFile), asset);
    assert.ok(!fs.existsSync(`${stagedFile}.meta`));

    const phases = calls.filter((call) => call[0] === 'progress').map((call) => call[1].phase);
    assert.ok(phases.includes('downloading'));
    assert.ok(phases.includes('verifying'));
    assert.ok(phases.includes('ready'));
    for (const call of calls.filter((entry) => entry[0] === 'progress')) {
      assert.ok(call[1].progress >= 0 && call[1].progress <= 1);
      assert.equal(call[1].version, '1.1.0');
    }
    assert.ok(state.requests.length >= 1);
    assert.match(state.requests[0].headers['user-agent'], /^ClowderAI\/1\.0\.0/);
    assert.equal(primitive.getLastUpgradeResult(), null);
  });

  test('rejects unsafe targets and policies before any network request', async () => {
    const { primitive } = makePrimitive();
    await rejectWith(
      primitive.downloadAndStage(fullTarget(), {
        allowedOrigins: [origin],
      }),
      /plaintext HTTP/,
    );
    await rejectWith(
      primitive.downloadAndStage(fullTarget({ url: 'https://not-allowed.example/asset.exe' }), {
        allowedOrigins: [origin],
        allowInsecureOrigins: [origin],
      }),
      /origin not allowed/,
    );
    await rejectWith(
      primitive.downloadAndStage(fullTarget(), {
        allowedOrigins: [origin],
        allowInsecureOrigins: ['http://public.example.com'],
      }),
      /local or private/,
    );
    await rejectWith(
      primitive.downloadAndStage(fullTarget(), policy({ headers: { 'X-Test': 'a\r\nb' } })),
      /invalid request header value/,
    );
    await rejectWith(primitive.downloadAndStage(fullTarget({ sha256: undefined }), policy()), /sha256 is required/);
    await rejectWith(primitive.downloadAndStage(fullTarget({ size: undefined }), policy()), /size is required/);
    await rejectWith(primitive.downloadAndStage(fullTarget({ assetName: '../evil.exe' }), policy()), /safe basename/);
    await rejectWith(primitive.downloadAndStage(fullTarget({ targetVersion: '1.0.0' }), policy()), /not an upgrade/);
    const dev = makePrimitive({
      info: () => ({ appVersion: '1.0.0', shellVersion: '1.0.0', installKind: 'dev' }),
    });
    await rejectWith(dev.primitive.downloadAndStage(fullTarget(), policy()), /development builds/);

    const fast = makePrimitive();
    await rejectWith(
      fast.primitive.downloadAndStage(fastTarget({ maxShellVersion: '0.9.0', minShellVersion: '0.1.0' }), policy()),
      /outside the compatible range/,
    );
    await rejectWith(
      fast.primitive.downloadAndStage(fastTarget({ entry: '../index.js' }), policy()),
      /unsupported runtime entry/,
    );
    const failed = makePrimitive({
      info: () => ({
        appVersion: '1.0.0',
        shellVersion: '1.0.0',
        runtimeVersion: '1.0.0',
        installKind: 'installed',
        capabilities: { fastRuntime: true, fullInstaller: true },
        failedVersions: ['1.1.0'],
      }),
    });
    await rejectWith(failed.primitive.downloadAndStage(fastTarget(), policy()), /previously failed/);

    assert.equal(state.requests.length, 0, 'invalid targets must not reach the network');
  });

  test('requires the real shell version and a strict runtime upgrade', async () => {
    const { primitive } = makePrimitive();
    await rejectWith(
      primitive.downloadAndStage(fullTarget({ shellVersion: undefined }), policy()),
      /shellVersion is required/,
    );
    await rejectWith(
      primitive.downloadAndStage(fullTarget({ shellVersion: '0.9.0' }), policy()),
      /does not match the current shell/,
    );
    await rejectWith(primitive.downloadAndStage(fullTarget({ targetVersion: '0.9.0' }), policy()), /not an upgrade/);
  });

  test('allows only archive/installer extensions and never .zip', async () => {
    const { primitive } = makePrimitive();
    await rejectWith(
      primitive.downloadAndStage(fastTarget({ assetName: 'runtime-1.1.0.zip' }), policy()),
      /extension does not match/,
    );
    await rejectWith(
      primitive.downloadAndStage(fullTarget({ assetName: 'ClowderAI-Setup-1.1.0.zip' }), policy()),
      /extension does not match/,
    );
    const tgz = makePrimitive();
    await tgz.primitive.downloadAndStage(fastTarget({ assetName: 'runtime-1.1.0.tgz' }), policy());
    assert.equal(
      tgz.calls.some((call) => Array.isArray(call) && call[0] === 'stage'),
      true,
    );
  });

  test('checks installKind and live capabilities instead of trusting the caller', async () => {
    const portable = makePrimitive({
      info: () => ({
        appVersion: '1.0.0',
        shellVersion: '1.0.0',
        runtimeVersion: '1.0.0',
        installKind: 'portable',
        capabilities: { fastRuntime: true, fullInstaller: true },
        failedVersions: [],
      }),
    });
    await rejectWith(portable.primitive.downloadAndStage(fastTarget(), policy()), /fast runtime capability/);
    await rejectWith(portable.primitive.downloadAndStage(fullTarget(), policy()), /full installer capability/);

    const noFull = makePrimitive({
      info: () => ({
        appVersion: '1.0.0',
        shellVersion: '1.0.0',
        runtimeVersion: '1.0.0',
        installKind: 'installed',
        capabilities: { fastRuntime: true, fullInstaller: false },
        failedVersions: [],
      }),
    });
    await rejectWith(noFull.primitive.downloadAndStage(fullTarget(), policy()), /full installer capability/);
  });

  test('resumes a partial download with real Range/If-Range and completes verification', async () => {
    const { primitive } = makePrimitive();
    const target = fullTarget();
    fs.mkdirSync(updatesRoot(), { recursive: true });
    const filePath = path.join(updatesRoot(), `1.1.0-${target.sha256.slice(0, 12)}-${target.assetName}`);
    const half = Math.floor(asset.length / 2);
    fs.writeFileSync(filePath, asset.subarray(0, half));
    fs.writeFileSync(`${filePath}.meta`, JSON.stringify({ etag: '"asset-v1"' }));

    await primitive.downloadAndStage(target, policy());

    assert.deepEqual(fs.readFileSync(filePath), asset);
    const resumed = state.requests.find((request) => request.headers.range);
    assert.ok(resumed, 'resume request must carry a Range header');
    assert.equal(resumed.headers['if-range'], '"asset-v1"');
  });

  test('keeps headers on same-origin redirects and refuses them across origins', async () => {
    const sameState = { requests: [] };
    const { server: sameServer, origin: sameOrigin } = await startServer(makeAssetServer(asset, { state: sameState }));
    const otherState = { requests: [] };
    const otherAsset = Buffer.from('other-installer-bytes');
    const { server: otherServer, origin: otherOrigin } = await startServer(
      makeAssetServer(otherAsset, { state: otherState }),
    );
    const crossServer = await startServer((req, res) => {
      if (req.url === '/cross') {
        res.writeHead(302, { location: `${otherOrigin}/asset.exe` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      const { primitive } = makePrimitive({
        net: electronNetAdapter(),
      });
      const target = fullTarget({
        url: `${sameOrigin}/redirect-same`,
        sha256: sha256(asset),
        size: asset.length,
      });
      await primitive.downloadAndStage(target, {
        allowedOrigins: [sameOrigin, otherOrigin],
        allowInsecureOrigins: [sameOrigin, otherOrigin],
        headers: { 'X-Api-Key': 'same-origin-secret' },
      });
      const sameRequest = sameState.requests.find((request) => request.url === '/asset.exe');
      assert.equal(sameRequest.headers['x-api-key'], 'same-origin-secret');

      const crossTarget = {
        ...target,
        url: `${crossServer.origin}/cross`,
        sha256: sha256(otherAsset),
        size: otherAsset.length,
        assetName: 'ClowderAI-Setup-1.2.0.exe',
        targetVersion: '1.2.0',
      };
      await rejectWith(
        primitive.downloadAndStage(crossTarget, {
          allowedOrigins: [crossServer.origin, otherOrigin],
          allowInsecureOrigins: [crossServer.origin, otherOrigin],
          headers: { 'X-Api-Key': 'cross-origin-secret' },
        }),
        /Cross-origin redirect/,
      );
      assert.deepEqual(otherState.requests, [], 'a secret-bearing hop must not reach the other origin');

      await rejectWith(
        primitive.downloadAndStage(
          { ...crossTarget, targetVersion: '1.3.0', url: `${crossServer.origin}/cross` },
          {
            allowedOrigins: [crossServer.origin],
            allowInsecureOrigins: [crossServer.origin],
          },
        ),
        /origin not allowed/,
      );
    } finally {
      await stopServer(sameServer);
      await stopServer(otherServer);
      await stopServer(crossServer.server);
    }
  });

  test('applies a fast runtime through in-memory receipt and reports success after restart', async () => {
    let currentVersion = '1.0.0';
    const order = [];
    const orderedPrimitive = makePrimitive({
      info: () => ({
        appVersion: currentVersion,
        shellVersion: '1.0.0',
        runtimeVersion: currentVersion,
        platform: 'win32',
        arch: 'x64',
        installKind: 'installed',
        capabilities: { fastRuntime: true, fullInstaller: true },
        failedVersions: [],
      }),
      slots: {
        stage: async () => ({ slot: 'b', token: 1 }),
        verify: async (receiptArg) => order.push(['verify', receiptArg]),
        activate: async (receiptArg) => order.push(['activate', receiptArg]),
      },
      stopServices: async () => order.push('stop'),
      startServices: async () => order.push('start'),
      saveResume: async (snapshot) => order.push(['saveResume', snapshot]),
      clearResume: async () => order.push('clearResume'),
      relaunch: async () => order.push('relaunch'),
      quitApp: async () => order.push('quit'),
    }).primitive;
    await orderedPrimitive.downloadAndStage(fastTarget(), policy());
    const result = await orderedPrimitive.applyAndRestart({ threadId: 'thread-1' });
    assert.equal(result.ok, true);
    assert.deepEqual(
      order.map((entry) => (Array.isArray(entry) ? entry[0] : entry)),
      ['verify', 'saveResume', 'stop', 'activate', 'relaunch', 'quit'],
    );
    const snapshot = order.find((entry) => Array.isArray(entry) && entry[0] === 'saveResume')[1];
    assert.deepEqual(snapshot, { threadId: 'thread-1' });

    currentVersion = '1.1.0';
    const upgradeResult = orderedPrimitive.getLastUpgradeResult();
    assert.equal(upgradeResult.status, 'success');
    assert.equal(upgradeResult.version, '1.1.0');
    assert.ok(upgradeResult.logTail.includes('Applied v1.1.0'));
    assert.equal(orderedPrimitive.getLastUpgradeResult(), null);
  });

  test('passes the snapshot through the strict Host resume schema unchanged', async () => {
    const resume = createRestartResume({ userDataRoot: tempDir });
    const { primitive } = makePrimitive({
      saveResume: resume.save,
      clearResume: resume.clear,
      spawnInstaller: async () => {},
    });
    const snapshot = {
      threadId: 'thread-1',
      route: { pathname: '/chat/thread-1', search: '', hash: '' },
      draft: { text: 'draft text' },
      queue: { pending: 1, running: 0 },
    };
    await primitive.downloadAndStage(fullTarget(), policy());
    await primitive.applyAndRestart(snapshot);
    const restored = resume.consume();
    assert.equal(restored.threadId, 'thread-1');
    assert.equal(restored.draft.text, 'draft text');
    assert.equal(restored.queue.pending, 1);
    assert.ok(restored.savedAt);
  });

  test('TOCTOU before service stop aborts without touching services', async () => {
    const { primitive, calls } = makePrimitive();
    await primitive.downloadAndStage(fullTarget(), policy());
    const stagedFile = path.join(updatesRoot(), `1.1.0-${sha256(asset).slice(0, 12)}-ClowderAI-Setup-1.1.0.exe`);
    fs.writeFileSync(stagedFile, Buffer.from('tampered'.padEnd(asset.length, 'x')));

    await rejectWith(primitive.applyAndRestart({}), /Pre-apply.*verification failed/);
    assert.ok(!calls.some((call) => call === 'stop' || call[0] === 'stage' || call[0] === 'activate'));
    assert.ok(!calls.some((call) => Array.isArray(call) && call[0] === 'saveResume'));
  });

  test('TOCTOU after service stop restores services, clears resume, and records failure', async () => {
    let tampered = false;
    const { primitive, calls } = makePrimitive({
      stopServices: async () => {
        calls.push('stop');
        const stagedFile = path.join(updatesRoot(), `1.1.0-${sha256(asset).slice(0, 12)}-ClowderAI-Setup-1.1.0.exe`);
        fs.writeFileSync(stagedFile, Buffer.from('tampered'.padEnd(asset.length, 'y')));
        tampered = true;
      },
      startServices: async () => calls.push('start'),
    });
    await primitive.downloadAndStage(fullTarget(), policy());

    await rejectWith(primitive.applyAndRestart({}), /Execution-adjacent.*verification failed/);
    assert.equal(tampered, true);
    assert.ok(calls.includes('start'));
    assert.ok(calls.includes('clearResume'));
    assert.ok(!calls.some((call) => Array.isArray(call) && call[0] === 'activate'));
    const result = primitive.getLastUpgradeResult();
    assert.equal(result.status, 'failed');
    assert.match(result.error, /verification failed/);
    assert.equal(primitive.getLastUpgradeResult(), null);
  });

  test('locks apply before its first await so duplicate clicks cannot race', async () => {
    let releaseStop;
    const gate = new Promise((resolve) => {
      releaseStop = resolve;
    });
    let shellVersion = '1.0.0';
    const spawnCalls = [];
    const { primitive } = makePrimitive({
      info: () => ({
        appVersion: '1.0.0',
        shellVersion,
        runtimeVersion: '1.0.0',
        platform: 'win32',
        arch: 'x64',
        installKind: 'installed',
        capabilities: { fastRuntime: true, fullInstaller: true },
        failedVersions: [],
      }),
      stopServices: async () => {
        await gate;
      },
      spawnInstaller: async () => {
        spawnCalls.push('spawn');
      },
    });
    await primitive.downloadAndStage(fullTarget(), policy());

    const first = primitive.applyAndRestart({});
    await rejectWith(primitive.applyAndRestart({}), /already in progress/);
    releaseStop();
    await first;
    shellVersion = '1.1.0';
    assert.equal(spawnCalls.length, 1);
    assert.equal(primitive.getLastUpgradeResult().status, 'success');
  });

  test('saveResume false or throw blocks stopping services and applying', async () => {
    for (const saveResume of [
      async () => false,
      async () => {
        throw new Error('resume store unavailable');
      },
    ]) {
      const { primitive, calls } = makePrimitive({
        saveResume,
        spawnInstaller: async () => calls.push('spawn'),
      });
      await primitive.downloadAndStage(fullTarget(), policy());
      await rejectWith(primitive.applyAndRestart({}), /resume/i);
      assert.ok(!calls.includes('stop'));
      assert.ok(!calls.includes('start'));
      assert.ok(!calls.includes('spawn'));
      const result = primitive.getLastUpgradeResult();
      assert.equal(result.status, 'failed');
      assert.equal(primitive.getLastUpgradeResult(), null);
    }
  });

  test('does not stop or launch when the pending result cannot be persisted', async () => {
    const { primitive, calls } = makePrimitive({ spawnInstaller: async () => calls.push('spawn') });
    await primitive.downloadAndStage(fullTarget(), policy());
    fs.mkdirSync(path.join(updatesRoot(), 'upgrade-result.json'));
    await rejectWith(primitive.applyAndRestart({}), /persist|rename|EPERM|EISDIR|EACCES/i);
    assert.ok(calls.includes('clearResume'));
    assert.ok(!calls.includes('stop') && !calls.includes('spawn'));
  });

  test('does not start a second service set when stopping fails', async () => {
    const { primitive, calls } = makePrimitive({
      stopServices: async () => {
        calls.push('stop');
        throw new Error('service stop failed');
      },
      startServices: async () => calls.push('start'),
      spawnInstaller: async () => calls.push('spawn'),
    });
    await primitive.downloadAndStage(fullTarget(), policy());
    await rejectWith(primitive.applyAndRestart({}), /service stop failed/);
    assert.ok(calls.includes('stop'));
    assert.ok(!calls.includes('start'), 'a failed stop must not spawn a duplicate service set');
    assert.ok(!calls.includes('spawn'));
    assert.equal(primitive.getLastUpgradeResult().status, 'failed');
  });

  test('refuses to start a full installer after the stop completes but file changes', async () => {
    const { primitive, calls } = makePrimitive({
      stopServices: async () => {
        calls.push('stop');
        const stagedFile = path.join(updatesRoot(), `1.1.0-${sha256(asset).slice(0, 12)}-ClowderAI-Setup-1.1.0.exe`);
        fs.writeFileSync(stagedFile, Buffer.from('tampered-after-stop'.padEnd(asset.length, 'z')));
      },
      startServices: async () => calls.push('start'),
      spawnInstaller: async () => calls.push('spawn'),
    });
    await primitive.downloadAndStage(fullTarget(), policy());
    await rejectWith(primitive.applyAndRestart({}), /Execution-adjacent.*verification failed/);
    assert.ok(calls.includes('stop'));
    assert.ok(calls.includes('start'), 'services stopped by us must be restored');
    assert.ok(!calls.includes('spawn'));
  });

  test('fast-track results are resolved from runtimeVersion only', () => {
    const pending = { status: 'pending', version: '1.1.0', kind: 'fast-runtime' };
    const writePending = () => {
      fs.mkdirSync(updatesRoot(), { recursive: true });
      fs.writeFileSync(path.join(updatesRoot(), 'upgrade-result.json'), JSON.stringify(pending));
    };
    const stale = makePrimitive({
      info: () => ({
        appVersion: '1.2.0',
        shellVersion: '1.0.0',
        runtimeVersion: '1.0.0',
        installKind: 'installed',
        capabilities: { fastRuntime: true, fullInstaller: true },
        failedVersions: [],
      }),
    });
    writePending();
    assert.equal(stale.primitive.getLastUpgradeResult().status, 'failed');

    const advanced = makePrimitive({
      info: () => ({
        appVersion: '1.2.0',
        shellVersion: '1.0.0',
        runtimeVersion: '1.1.0',
        installKind: 'installed',
        capabilities: { fastRuntime: true, fullInstaller: true },
        failedVersions: [],
      }),
    });
    writePending();
    assert.equal(advanced.primitive.getLastUpgradeResult().status, 'success');
  });

  test('an unreadable result is reported once and never replayed', () => {
    const { primitive } = makePrimitive();
    fs.mkdirSync(updatesRoot(), { recursive: true });
    fs.writeFileSync(path.join(updatesRoot(), 'upgrade-result.json'), '{not json');
    const result = primitive.getLastUpgradeResult();
    assert.equal(result.status, 'failed');
    assert.match(result.error, /unreadable/);
    assert.equal(primitive.getLastUpgradeResult(), null);
    assert.equal(fs.existsSync(path.join(updatesRoot(), 'upgrade-result.json')), false);
  });

  test('refuses disk-only staged state and launches a verified full installer', async () => {
    const { primitive } = makePrimitive();
    const stagedFile = path.join(updatesRoot(), `1.1.0-${sha256(asset).slice(0, 12)}-ClowderAI-Setup-1.1.0.exe`);
    fs.mkdirSync(path.dirname(stagedFile), { recursive: true });
    fs.writeFileSync(stagedFile, asset);
    await rejectWith(primitive.applyAndRestart({}), /No in-memory staged update/);

    const spawnCalls = [];
    const fullFixture = makePrimitive({
      spawnInstaller: async (installerPath, logPath, target) => {
        spawnCalls.push({ installerPath, logPath, target });
      },
    });
    await fullFixture.primitive.downloadAndStage(fullTarget(), policy());
    const result = await fullFixture.primitive.applyAndRestart({});
    assert.equal(result.kind, 'full-installer');
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].installerPath, stagedFile);
    assert.match(spawnCalls[0].logPath, /install\.log$/);
    assert.equal(spawnCalls[0].target.kind, 'full-installer');
    assert.ok(fullFixture.calls.includes('stop'));
    assert.ok(fullFixture.calls.includes('quit'));
    assert.ok(!fullFixture.calls.includes('relaunch'));
  });

  test('reports full-installer success from the shell version, not the runtime pointer', async () => {
    let shellVersion = '1.0.0';
    const { primitive } = makePrimitive({
      info: () => ({
        appVersion: '1.0.0',
        shellVersion,
        runtimeVersion: '1.0.0',
        platform: 'win32',
        arch: 'x64',
        installKind: 'installed',
        capabilities: { fastRuntime: true, fullInstaller: true },
        failedVersions: [],
      }),
      spawnInstaller: async () => {},
    });
    await primitive.downloadAndStage(fullTarget(), policy());
    await primitive.applyAndRestart({});
    shellVersion = '1.1.0';
    const result = primitive.getLastUpgradeResult();
    assert.equal(result.status, 'success');
    assert.equal(result.version, '1.1.0');
  });

  test('consumes a pending result as failed when the version did not advance', () => {
    const { primitive } = makePrimitive();
    fs.mkdirSync(updatesRoot(), { recursive: true });
    fs.writeFileSync(
      path.join(updatesRoot(), 'upgrade-result.json'),
      JSON.stringify({ status: 'pending', version: '1.2.0', kind: 'full-installer' }),
    );
    const result = primitive.getLastUpgradeResult();
    assert.equal(result.status, 'failed');
    assert.match(result.error, /previous version is still active/);
    assert.equal(fs.existsSync(path.join(updatesRoot(), 'upgrade-result.json')), false);
  });

  test('openUpdatesFolder creates the directory and delegates to openPath', async () => {
    const { primitive, calls } = makePrimitive();
    const result = await primitive.openUpdatesFolder();
    assert.equal(result, '');
    assert.ok(fs.statSync(updatesRoot()).isDirectory());
    assert.ok(calls.some((call) => Array.isArray(call) && call[0] === 'openPath'));
  });
});
