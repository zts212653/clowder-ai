// Opt-in, offline cross-repository acceptance. Pass a built provider .tgz.
// The only substitutions are Electron, the installer process and the tiny
// runtime served on a test-owned loopback socket.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { requestClientUpdate } from '../client-update-channel.js';
import { createClientUpdateController } from '../client-update-controller.js';
import { createRestartResume } from '../restart-resume.js';
import { createRuntimeSlots } from '../runtime-slots.js';
import { spawnInstaller } from '../update-installer.js';
import { run } from './create-client-update.mjs';

const snapshot = {
  threadId: 'pending-work',
  draft: { text: '下一次发送的草稿' },
  workbench: { open: true, active: 'files', tabs: ['files', 'console'] },
  reading: { messageId: 'message-7' },
  queue: { pending: 1, running: 1 },
};
const shellVersion = '1.9.0';
const version = '1.10.0';
const channel = 'stable';
const key = 'win32-x64';
const prefix = '/zts212653/clowder-ai/releases/download/v' + version + '/';

async function listen(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return 'http://127.0.0.1:' + server.address().port;
}

async function provider(t, directory) {
  const startupId = randomUUID();
  const child = fork(
    new URL('./client-update-api-fixture.mjs', import.meta.url),
    [directory, resolve(process.argv[2])],
    {
      env: { ...process.env, CAT_CAFE_DESKTOP_STARTUP_ID: startupId },
      windowsHide: true,
    },
  );
  t.after(async () => {
    if (!child.connected) return;
    const done = once(child, 'exit');
    child.disconnect();
    assert.equal((await done)[0], 0);
  });
  async function ready(type) {
    const [message] = await once(child, 'message', { signal: AbortSignal.timeout(45_000) });
    assert.equal(message.type, type);
  }
  await ready('fixture:ready');
  return {
    request: (...args) => requestClientUpdate(child, startupId, ...args),
    async configure(config) {
      child.send({ type: 'fixture:configure', config });
      await ready('fixture:configured');
    },
  };
}

function desktop(directory, request, current = shellVersion) {
  const userDataRoot = join(directory, 'user');
  const installRoot = join(directory, 'app');
  fs.mkdirSync(installRoot, { recursive: true });
  fs.mkdirSync(join(userDataRoot, '.cat-cafe'), { recursive: true });
  fs.writeFileSync(join(userDataRoot, '.cat-cafe/desktop-config.json'), '{"installType":"installer"}');
  const handlers = new Map();
  const views = [];
  const calls = [];
  const logs = [];
  const trustedOrigin = 'https://client.invalid';
  const sender = {
    mainFrame: { url: trustedOrigin + '/workspace' },
    send(name, value) {
      assert.equal(name, 'client-update:status');
      if (value) views.push(value);
    },
  };
  const slots = createRuntimeSlots({ userDataRoot, installRoot, shellVersion: current });
  const controller = createClientUpdateController({
    userDataRoot,
    slots,
    request,
    trustedOrigin,
    platform: 'win32',
    arch: 'x64',
    getMainWindow: () => ({ webContents: sender }),
    app: {
      isPackaged: true,
      getAppPath: () => join(installRoot, 'desktop-dist/resources/app.asar'),
      getVersion: () => current,
      relaunch: () => calls.push('relaunch'),
    },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn), removeHandler: (name) => handlers.delete(name) },
    net: {
      // Electron 35 net.fetch cancels manual redirects without exposing Location.
      // Only the embedded Node fetch allows Desktop to verify each manifest hop.
      fetch: () => assert.fail('Cannot authorize manifest redirects using Electron net.fetch'),
      request: (options) => http.request(typeof options === 'string' ? options : options.url),
    },
    dbg: (line) => logs.push(line),
    onReady: () => {},
    startupReady: Promise.resolve(),
    stopServices() {
      assert.ok(fs.existsSync(join(userDataRoot, 'restart-resume.json')));
      calls.push('stop');
    },
    spawnInstaller(file, log) {
      return spawnInstaller(
        (exe, args) => {
          assert.equal(exe, file);
          assert.ok(args.includes('/SILENT'));
          calls.push('installer');
          const child = new EventEmitter();
          queueMicrotask(() => child.emit('close', 0));
          return child;
        },
        'win32',
        assert.fail,
        file,
        log,
      );
    },
    quitApp: () => calls.push('quit'),
  });
  const invoke = (op, ...args) =>
    handlers.get('client-update:' + op)({ sender, senderFrame: sender.mainFrame }, ...args);
  return {
    ...controller,
    userDataRoot,
    views,
    calls,
    logs,
    slots,
    invoke,
    act: (action) => invoke('action', action, snapshot),
    expect(action) {
      assert.equal(views.at(-1)?.action, action, JSON.stringify({ logs, last: views.at(-1) }));
    },
  };
}

test('built provider, private IPC, both release sources and real Desktop staging', async (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), 'client-update-e2e-'));
  const worker = await provider(t, root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const seen = [];
  let manifest;
  let generic;
  let brokenArchive = false;
  const out = join(root, 'out');
  const respond = async (req, res) => {
    const url = req.url;
    seen.push([url, req.headers.authorization]);
    if (url === '/repos/zts212653/clowder-ai/releases?per_page=10') {
      return res.end(
        JSON.stringify(
          ['1.9.2', '1.11.0-beta.1', version].map((v) => ({
            tag_name: 'v' + v,
            assets: [
              {
                name: 'update-manifest.json',
                browser_download_url: github + prefix.replace(version, v) + 'update-manifest.json',
              },
            ],
          })),
        ),
      );
    }
    if (url === prefix + 'update-manifest.json') return res.end(JSON.stringify(manifest));
    if (url === '/update-manifest.json') {
      res.writeHead(302, { Location: '/internal/update-manifest.json' });
      return res.end();
    }
    if (url === '/internal/update-manifest.json') return res.end(JSON.stringify(generic));
    if (url === '/offline.json') {
      res.writeHead(503);
      return res.end('test service unavailable');
    }
    const full = manifest.fullInstaller[key];
    const fast = manifest.fastRuntime[key];
    if (![prefix + fast.assetName, prefix + full.assetName, '/' + full.assetName].includes(url)) {
      res.writeHead(404);
      return res.end();
    }
    const bytes = fs.readFileSync(join(out, url.split('/').at(-1)));
    if (brokenArchive && url.endsWith('.tar.gz')) bytes[0] ^= 1;
    res.writeHead(200, { 'Content-Length': bytes.length, ETag: '"test"' });
    const split = Math.round(bytes.length * 0.48);
    res.write(bytes.subarray(0, split));
    await delay(160);
    res.end(bytes.subarray(split));
  };
  const github = await listen(t, respond);
  const mirror = await listen(t, respond);
  const gh = { githubBase: github, githubToken: 'listing-only', allowInsecureOrigin: github };
  const internal = {
    source: 'generic-manifest',
    manifestUrl: mirror + '/update-manifest.json',
    allowInsecureOrigin: mirror,
    headers: '{"Authorization":"Bearer mirror-only"}',
  };
  const runtime = join(root, 'runtime');
  const installer = join(root, 'ClowderAI-Setup-' + version + '.exe');
  fs.writeFileSync(installer, Buffer.alloc(50_000, 0x78));
  for (const [name, content] of Object.entries({
    'api/dist/index.js':
      'module.exports = (req, res) => { res.statusCode = req.url === "/health" && !require("node:fs").existsSync(__dirname + "/broken") ? 200 : 503; res.end() };',
    'api/node_modules/example/index.js': 'module.exports = true;',
    'web/.next/BUILD_ID': version,
    'mcp-server/dist/index.js': 'module.exports = {};',
  })) {
    const file = join(runtime, 'packages', name);
    fs.mkdirSync(join(file, '..'), { recursive: true });
    fs.writeFileSync(file, content);
  }
  await run([
    '--runtime-dir',
    runtime,
    '--installer',
    installer,
    '--out-dir',
    out,
    '--version',
    version,
    '--channel',
    channel,
    '--min-shell',
    shellVersion,
    '--max-shell',
    shellVersion,
    '--platform',
    'win32',
    '--arch',
    'x64',
    '--base-url',
    github + prefix,
    '--copy-installer',
  ]);
  manifest = JSON.parse(fs.readFileSync(join(out, 'update-manifest.json'), 'utf8'));
  generic = structuredClone(manifest);
  delete generic.fastRuntime;
  generic.fullInstaller[key].url = mirror + '/' + generic.fullInstaller[key].assetName;
  await t.test(
    'switch sources, reject revoked download, show 48%, reject same-size tamper, install and resume once',
    async (t) => {
      const dir = join(root, 'full');
      const client = desktop(dir, worker.request);
      await worker.configure({ ...gh, autoDownload: false });
      await client.check({ manual: false });
      client.expect('download');
      await worker.configure(internal);
      await client.act('download');
      client.expect('retry');
      await client.act('retry');
      client.expect('restart');
      const progress = client.views.find((view) => view.progress === 0.48);
      assert.equal(progress?.text, '正在更新 v1.10.0 · 48%');
      const web = createRequire(new URL('../../packages/web/package.json', import.meta.url));
      // The Node TSX loader uses classic JSX, while Next supplies its own runtime.
      const React = web('react');
      globalThis.React = React;
      t.after(() => {
        delete globalThis.React;
      });
      const { DesktopUpdateStatus } = web('tsx/cjs/api').require(
        web.resolve('./src/pdl/DesktopUpdateStatus.tsx'),
        import.meta.url,
      );
      const render = (status) =>
        web('react-dom/server').renderToStaticMarkup(React.createElement(DesktopUpdateStatus, { status }));
      const line = render(progress);
      assert.ok(line.includes(progress.text) && line.includes('white-space:nowrap'));
      assert.match(line, /role="progressbar"[^>]*aria-valuenow="48"/);
      assert.match(render(client.views.at(-1)), /data-desktop-update-action="restart"/);
      const downloads = join(client.userDataRoot, 'updates');
      const exe = fs.readdirSync(downloads).find((name) => name.endsWith('.exe'));
      fs.writeFileSync(join(downloads, exe), Buffer.alloc(50_000, 0x79));
      await client.act('restart');
      client.expect('retry');
      assert.deepEqual(client.calls, []);
      assert.equal(fs.existsSync(join(client.userDataRoot, 'restart-resume.json')), false);
      await client.act('retry');
      client.expect('restart');
      await client.act('restart');
      assert.deepEqual(client.calls, ['stop', 'installer', 'quit']);
      assert.doesNotMatch(JSON.stringify([client.views, client.logs]), /listing-only|mirror-only/);
      client.dispose();
      const next = desktop(dir, worker.request, version);
      assert.equal((await next.invoke('result')).status, 'success');
      assert.equal(await next.invoke('result'), null);
      const restored = await next.invoke('resume');
      for (const key of Object.keys(snapshot)) assert.deepEqual(restored[key], snapshot[key]);
      assert.equal(await next.invoke('resume'), null);
      const start = Date.now();
      const expired = createRestartResume({ userDataRoot: client.userDataRoot, now: () => start - 900_001 });
      assert.ok(expired.save(snapshot));
      assert.equal(await next.invoke('resume'), null);
      assert.equal(fs.existsSync(join(client.userDataRoot, 'restart-resume.json')), false);
      next.dispose();
    },
  );

  await t.test('manual checks replace a previously staged release after changing the source', async () => {
    const client = desktop(join(root, 'new-source'), worker.request);
    await worker.configure(internal);
    await client.check({ manual: true });
    client.expect('restart');
    await worker.configure({ ...gh, autoDownload: false });
    await client.check({ manual: true });
    client.expect('download');
    await assert.rejects(client.act('restart'), /Unavailable update action/);
    assert.deepEqual(client.calls, []);
    client.dispose();
  });

  await t.test('an unreachable source stays quiet on startup and offers a safe manual retry', async () => {
    const client = desktop(join(root, 'offline'), worker.request);
    await worker.configure({ ...internal, manifestUrl: mirror + '/offline.json' });
    await client.check({ manual: false });
    assert.deepEqual(client.views, []);
    await client.check({ manual: true });
    client.expect('retry');
    assert.equal(client.views.at(-1).text, '无法读取更新源 · 重试');
    assert.doesNotMatch(JSON.stringify([client.views, client.logs]), /mirror-only|offline\.json|test service/);
    await worker.configure(internal);
    await client.act('retry');
    client.expect('restart');
    assert.deepEqual(client.calls, []);
    client.dispose();
  });

  await worker.configure(gh);
  for (const bad of [false, true]) {
    await t.test(
      bad
        ? 'bad B returns 503, rolls back to A, then selects full installer'
        : 'B serves /health, confirms and resumes',
      async (t) => {
        const dir = join(root, bad ? 'bad' : 'good');
        const client = desktop(dir, worker.request);
        await client.check({ manual: false });
        client.expect('restart');
        assert.equal(client.slots.read().activeSlot, 'a');
        assert.ok(fs.existsSync(join(client.userDataRoot, 'runtime-slots/slot-b/packages/api/dist/index.js')));
        await client.act('restart');
        assert.deepEqual(client.calls, ['stop', 'relaunch', 'quit']);
        assert.equal(client.slots.read().pendingTrial, true);
        client.dispose();

        const next = desktop(dir, worker.request);
        next.slots.beginTrial();
        assert.equal(next.slots.read().activeSlot, 'b');
        const api = join(next.slots.resolveRoot(), 'packages/api/dist');
        if (bad) fs.writeFileSync(join(api, 'broken'), 'simulate unavailable API');
        const entry = await import(pathToFileURL(join(api, 'index.js')).href);
        const server = await listen(t, entry.default);
        const statuses = [];
        const trial = await next.slots.confirmTrial({
          probeHealth: async () => {
            const res = await fetch(server + '/health');
            statuses.push(res.status);
            return res.ok;
          },
          rendererReady: Promise.resolve(true),
          timeoutMs: 800,
        });
        assert.equal(statuses[0], bad ? 503 : 200);
        assert.equal(trial.confirmed, !bad);
        assert.equal(next.slots.read().activeSlot, bad ? 'a' : 'b');
        assert.equal(next.slots.read().pendingTrial, false);
        assert.equal(next.slots.read().failedVersions.includes(version), bad);
        const restored = bad ? desktop(dir, worker.request) : next;
        assert.equal((await restored.invoke('result')).status, bad ? 'failed' : 'success');
        assert.equal((await restored.invoke('resume')).threadId, snapshot.threadId);
        await restored.check({ manual: false });
        if (bad) {
          restored.expect('restart');
          assert.equal(seen.at(-1)[0], prefix + manifest.fullInstaller[key].assetName);
        } else assert.deepEqual(restored.views, []);
        restored.dispose();
        next.dispose();
      },
    );
  }

  await t.test('corrupted fast download falls back to a separately verified installer', async () => {
    brokenArchive = true;
    const client = desktop(join(root, 'fallback'), worker.request);
    await client.check({ manual: false });
    client.expect('restart');
    assert.equal(seen.at(-1)[0], prefix + manifest.fullInstaller[key].assetName);
    assert.equal(client.slots.read().activeSlot, 'a');
    assert.ok(!client.slots.read().pendingTrial);
    client.dispose();
  });
  assert.ok(seen.some(([url, auth]) => url.startsWith('/repos/') && auth === 'Bearer listing-only'));
  assert.ok(seen.some(([url, auth]) => url === '/update-manifest.json' && auth === 'Bearer mirror-only'));
  const redirected = seen.filter(([url]) => url === '/internal/update-manifest.json');
  assert.ok(redirected.length >= 2 && redirected.every(([, auth]) => auth === 'Bearer mirror-only'));
  assert.ok(seen.every(([url, auth]) => !url.startsWith(prefix) || !auth));
});
