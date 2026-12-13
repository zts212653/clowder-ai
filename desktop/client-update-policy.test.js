const assert = require('node:assert/strict');
const { test } = require('node:test');
const { authorizeUpdate, describeClient } = require('./client-update-policy');
const { createClientUpdateController } = require('./client-update-controller');

const info = {
  platform: 'win32',
  arch: 'x64',
  shellVersion: '1.0.0',
  runtimeVersion: '1.1.0',
  capabilities: { fullInstaller: true, fastRuntime: true },
};
const fixture = (origin = 'https://github.com', generic = false) => {
  const base = origin + (generic ? '/downloads/' : '/zts212653/clowder-ai/releases/download/v1.2.0/');
  const manifestUrl = base + 'update-manifest.json';
  const asset = { url: base + 'Setup.exe', size: 1234, sha256: 'a'.repeat(64), assetName: 'Setup.exe' };
  const manifest = {
    version: '1.2.0',
    publishedAt: '2026-12-14T00:00:00Z',
    releaseNotes: '',
    channel: 'stable',
    fullInstaller: { 'win32-x64': asset },
  };
  const target = { ...asset, targetVersion: manifest.version, kind: 'full-installer', shellVersion: '1.0.0' };
  const source = generic ? { source: 'generic-manifest', manifestUrl } : {};
  return { manifest, selection: { source, plan: { target, manifestUrl } }, fetch: async () => Response.json(manifest) };
};

test('desktop independently pins repository, release, version, arch, URL and all integrity fields', async () => {
  const { selection, fetch } = fixture();
  const result = await authorizeUpdate(selection, info, fetch);
  assert.equal(result.target.kind, 'full-installer');
  assert.equal(result.fallback, null);
  for (const [key, value] of Object.entries({
    url: 'https://github.com/untrusted/binary',
    size: 1,
    sha256: 'b'.repeat(64),
    assetName: 'Other.exe',
    shellVersion: '0.1.0',
    targetVersion: '1.0.5',
    kind: 'fast-runtime',
  })) {
    const plan = { ...selection.plan, target: { ...selection.plan.target, [key]: value } };
    await assert.rejects(authorizeUpdate({ ...selection, plan }, info, fetch), undefined, key);
  }
  await assert.rejects(authorizeUpdate(selection, { ...info, arch: 'arm64' }, fetch));
  for (const bad of [
    'https://evil.test/update-manifest.json',
    selection.plan.manifestUrl.replace('zts212653', 'another'),
  ]) {
    const plan = { ...selection.plan, manifestUrl: bad };
    await assert.rejects(
      authorizeUpdate({ ...selection, plan }, info, () => assert.fail('unexpected fetch')),
      /manifest/i,
    );
  }
});

test('only a pinned GitHub release can redirect manifest reads to an HTTPS asset CDN', async () => {
  const { selection, manifest } = fixture();
  const cdn = 'https://release-assets.githubusercontent.com/asset';
  const calls = [];
  await authorizeUpdate(selection, info, async (url, options) => {
    calls.push(url);
    assert.equal(options.redirect, 'manual');
    return url === cdn ? Response.json(manifest) : Response.redirect(cdn);
  });
  assert.deepEqual(calls, [selection.plan.manifestUrl, cdn]);
  await assert.rejects(
    authorizeUpdate(selection, info, async () => Response.redirect('https://evil.test/')),
    /redirect/,
  );
  await assert.rejects(
    authorizeUpdate(selection, info, async () => new Response('x'.repeat(524289))),
    /too large/,
  );
});

test('generic origin is an owner grant and cannot be widened by the plan', async () => {
  const { selection, manifest } = fixture('http://127.0.0.1:55671', true);
  selection.source.headers = JSON.stringify({ Authorization: 'Bearer fixture' });
  await assert.rejects(
    authorizeUpdate(selection, info, () => assert.fail()),
    /trust/,
  );
  selection.source.allowInsecureOrigin = 'http://127.0.0.1:55671';
  const approved = await authorizeUpdate(selection, info, async (url, { headers }) => {
    assert.equal(url, selection.source.manifestUrl);
    assert.equal(headers.Authorization, 'Bearer fixture');
    return Response.json(manifest);
  });
  assert.deepEqual(approved.policy.allowedOrigins, [selection.source.allowInsecureOrigin]);
  await assert.rejects(
    authorizeUpdate(selection, info, async () => Response.redirect('https://evil.test/')),
    /redirect/,
  );
  const external = fixture('http://public.example', true);
  external.selection.source.allowInsecureOrigin = 'http://public.example';
  await assert.rejects(
    authorizeUpdate(external.selection, info, () => assert.fail()),
    /trust/,
  );
});

test('a forged fallback is rejected even when the fast archive is compatible', async () => {
  const { selection, manifest, fetch } = fixture();
  const fast = {
    url: new URL('Runtime.tar.gz', selection.plan.manifestUrl).href,
    size: 1111,
    sha256: 'b'.repeat(64),
    assetName: 'Runtime.tar.gz',
    entry: 'packages/api/dist/index.js',
    minShellVersion: '1.0.0',
    maxShellVersion: '1.0.0',
  };
  manifest.fastRuntime = { 'win32-x64': fast };
  const fallback = selection.plan.target;
  selection.plan.target = { ...fallback, ...fast, kind: 'fast-runtime' };
  await assert.rejects(authorizeUpdate(selection, info, fetch), /fallback/);
  for (const bad of [{ size: 0 }, { sha256: 'abc' }, { assetName: 'setup.txt' }]) {
    selection.plan.fallback = { ...fallback, ...bad };
    manifest.fullInstaller['win32-x64'] = { ...fallback, ...bad };
    await assert.rejects(authorizeUpdate(selection, info, fetch));
  }
  manifest.fullInstaller['win32-x64'] = fallback;
  selection.plan.fallback = { ...fallback, size: 1 };
  await assert.rejects(authorizeUpdate(selection, info, fetch));
  selection.plan.fallback = fallback;
  const result = await authorizeUpdate(selection, info, fetch);
  assert.equal(result.target.kind, 'fast-runtime');
  assert.equal(result.fallback.kind, 'full-installer');
});

test('development builds expose no apply capability', () => {
  const client = describeClient({
    app: { getVersion: () => '1.0.0', isPackaged: false },
    platform: 'win32',
    arch: 'x64',
  });
  assert.equal(client.installKind, 'dev');
  assert.deepEqual(client.capabilities, { fastRuntime: false, fullInstaller: false });
});

test('manifest requests reject transport headers and plaintext LAN credentials before fetching', async () => {
  const { selection } = fixture('http://192.168.1.1', true);
  selection.source.allowInsecureOrigin = 'http://192.168.1.1';
  selection.source.headers = JSON.stringify({ Authorization: 'test-only' });
  await assert.rejects(
    authorizeUpdate(selection, info, () => assert.fail('network access')),
    /credentials/,
  );
  const secure = fixture('https://updates.example', true);
  for (const header of ['range', 'te', 'keep-alive', 'proxy-connection', 'host', 'cookie', 'trailer']) {
    secure.selection.source.headers = JSON.stringify({ [header]: 'override' });
    await assert.rejects(
      authorizeUpdate(secure.selection, info, () => assert.fail('network access')),
      /headers/,
    );
  }
});

test('a removed provider clears stale prompts before yielding to the legacy scheduler', async () => {
  const views = [];
  const origin = 'https://client.invalid';
  const sender = { mainFrame: { url: origin }, send: (_name, value) => views.push(value) };
  let selection = fixture().selection;
  const controller = createClientUpdateController({
    getMainWindow: () => ({ webContents: sender }),
    trustedOrigin: origin,
    ipcMain: { handle() {}, removeHandler() {} },
    userDataRoot: require('node:path').join(require('node:os').tmpdir(), require('node:crypto').randomUUID()),
    app: { getVersion: () => '1.0.0', isPackaged: false },
    request: async (op) => (op === 'check' ? selection : { text: 'Download' }),
    dbg: assert.fail,
  });
  assert.equal(await controller.check({ manual: false }), true);
  assert.equal(views.at(-1).action, 'download');
  selection = null;
  assert.equal(await controller.check({ manual: true }), false);
  assert.equal(views.at(-1), null);
});

test('manual source failures offer retry without forwarding raw provider diagnostics', async () => {
  const views = [];
  const origin = 'https://client.invalid';
  const sender = { mainFrame: { url: origin }, send: (_name, value) => views.push(value) };
  const plan = { target: null, failure: 'source', message: 'sensitive string' };
  const controller = createClientUpdateController({
    getMainWindow: () => ({ webContents: sender }),
    trustedOrigin: origin,
    ipcMain: { handle() {}, removeHandler() {} },
    userDataRoot: require('node:path').join(require('node:os').tmpdir(), require('node:crypto').randomUUID()),
    app: { getVersion: () => '1.0.0', isPackaged: false },
    request: async () => ({ plan }),
    dbg: (line) => assert.doesNotMatch(line, /sensitive/),
  });
  await controller.check({ manual: false });
  assert.equal(views.at(-1), null);
  await controller.check({ manual: true });
  assert.deepEqual(views.at(-1), { text: '无法读取更新源 · 重试', action: 'retry' });
  plan.failure = 'configuration';
  await controller.check({ manual: true });
  assert.deepEqual(views.at(-1), { text: '请检查更新源配置 · 重试', action: 'retry' });
  delete plan.failure;
  await controller.check({ manual: true });
  assert.equal(views.at(-1), null);
  controller.dispose();
});
