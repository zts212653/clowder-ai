import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { crc32 } from 'node:zlib';
import cookie from '@fastify/cookie';
import Fastify, { type FastifyInstance } from 'fastify';
import { parse, stringify } from 'yaml';
import { readZip, writeZip } from '../../src/domains/console-themes/zip.js';
import { securityHeadersPlugin } from '../../src/infrastructure/security-headers.js';
import { sessionAuthPlugin, sessionRoute } from '../../src/infrastructure/session-auth.js';
import { configRoutes } from '../../src/routes/config.js';

const url = '/api/console-themes/packages';
const owner = 'theme-package-owner';
const headers = { 'x-cat-cafe-user': owner };
const localOrigin = { host: 'localhost:3112', origin: 'http://localhost:5112' };
const theme = {
  id: 'night',
  name: '夜色',
  version: '1',
  contractVersion: '0.4.0',
  uses: ['cards'],
  pdl: { palette: { ink: '#123456' }, views: {} },
};
const manifest = (value: unknown) => Buffer.from(stringify(value));
const files = () => ({
  'theme.yaml': manifest(theme),
  'components/cards/z.js': Buffer.from('register("last");'),
  'components/cards/a.js': Buffer.from('register("first");'),
  'components/cards/style.css': Buffer.from('.card {}'),
  'components/unused/other.js': Buffer.from('unused'),
  'i18n/zh/z.json': Buffer.from('{"label":"最后","second":2}'),
  'i18n/zh/a.json': Buffer.from('{"label":"最初","first":1}'),
  'i18n/en/text.json': Buffer.from('{"label":"Night"}'),
  'assets/moon.png': Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  'assets/text.woff2': Buffer.from('font bytes'),
  'licenses/OFL-Text.txt': Buffer.from('SIL Open Font License'),
});

// A stored, data-descriptor ZIP independent of the production writer.
function storedZip(name: string, data: Buffer): Buffer {
  const filename = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 6);
  local.writeUInt16LE(filename.length, 26);
  const descriptor = Buffer.alloc(16);
  descriptor.writeUInt32LE(0x08074b50);
  descriptor.writeUInt32LE(crc32(data), 4);
  descriptor.writeUInt32LE(data.length, 8);
  descriptor.writeUInt32LE(data.length, 12);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 8);
  central.writeUInt32LE(crc32(data), 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(filename.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + filename.length, 12);
  end.writeUInt32LE(local.length + filename.length + data.length + descriptor.length, 16);
  return Buffer.concat([local, filename, data, descriptor, central, filename, end]);
}

describe('owner console theme packages', () => {
  let app: FastifyInstance;
  let projectRoot: string;
  let builtinRoot: string;
  let writeHeaders: Record<string, string>;
  let previousOwner: string | undefined;
  const upload = (zip: Buffer, request?: { headers: Record<string, string>; remoteAddress: string }) => {
    const boundary = 'theme-package-boundary';
    const payload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="theme.zip"\r\nContent-Type: application/zip\r\n\r\n`,
      ),
      zip,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return app.inject({
      method: 'POST',
      url,
      remoteAddress: request?.remoteAddress,
      headers: { ...(request?.headers ?? writeHeaders), 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload,
    });
  };
  const install = (entries = files()) => upload(writeZip(entries));
  const get = (path = '') => app.inject({ method: 'GET', url: url + path, headers });
  async function reject(zip: Buffer, reason: RegExp) {
    const result = await upload(zip);
    assert.equal(result.statusCode, 400, result.payload);
    assert.match(result.json().error, reason);
    assert.deepEqual((await get()).json(), { packages: [] });
  }

  beforeEach(async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'console-theme-packages-'));
    builtinRoot = join(projectRoot, 'builtin');
    await mkdir(builtinRoot);
    previousOwner = process.env.DEFAULT_OWNER_USER_ID;
    process.env.DEFAULT_OWNER_USER_ID = owner;
    app = Fastify();
    await app.register(securityHeadersPlugin);
    await app.register(cookie);
    await app.register(sessionAuthPlugin);
    await app.register(sessionRoute, { ownerUserId: owner });
    await app.register(configRoutes, { projectRoot, builtinThemesRoot: builtinRoot });
    const session = await app.inject({ method: 'GET', url: '/api/session', headers: { host: localOrigin.host } });
    assert.equal(session.statusCode, 200, session.payload);
    assert.equal(session.json().userId, owner);
    const sessionCookie = session.cookies[0];
    assert.ok(sessionCookie);
    writeHeaders = { ...localOrigin, cookie: sessionCookie.name + '=' + sessionCookie.value };
  });
  afterEach(async () => {
    await app.close();
    if (previousOwner === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
    else process.env.DEFAULT_OWNER_USER_ID = previousOwner;
    await rm(projectRoot, { recursive: true, force: true });
  });

  it('keeps other bundled themes visible and reads a bundled manifest again after repair', async () => {
    const changing = join(builtinRoot, 'changing');
    const stable = join(builtinRoot, 'stable');
    await mkdir(changing);
    await mkdir(stable);
    const initial = { ...theme, id: 'changing', uses: [] };
    const changingManifest = join(changing, 'theme.yaml');
    await writeFile(changingManifest, manifest(initial));
    await writeFile(join(stable, 'theme.yaml'), manifest({ ...initial, id: 'stable' }));

    const [firstList, firstDetail] = await Promise.all([get(), get('/changing')]);
    assert.equal(firstList.statusCode, 200, firstList.payload);
    assert.deepEqual(
      firstList.json().packages.map((item: { id: string }) => item.id),
      ['changing', 'stable'],
    );
    assert.equal(firstDetail.statusCode, 200, firstDetail.payload);
    assert.equal(firstDetail.json().version, '1');

    await writeFile(changingManifest, 'pdl: [');
    const invalidList = await get();
    assert.equal(invalidList.statusCode, 200, invalidList.payload);
    assert.deepEqual(
      invalidList.json().packages.map((item: { id: string }) => item.id),
      ['stable'],
    );
    assert.equal((await get('/changing')).statusCode, 503);

    const repaired = { ...initial, version: '2', pdl: { palette: { ink: '#ffffff' } } };
    await writeFile(changingManifest, manifest(repaired));
    const [repairedList, repairedDetail] = await Promise.all([get(), get('/changing')]);
    assert.equal(repairedList.statusCode, 200, repairedList.payload);
    assert.equal(repairedList.json().packages[0].version, '2');
    assert.equal(repairedDetail.statusCode, 200, repairedDetail.payload);
    assert.deepEqual(repairedDetail.json().pdl, repaired.pdl);
  });

  it('installs, lists, reads, serves assets and round trips the original package through export', async () => {
    assert.deepEqual((await get()).json(), { packages: [] });
    const result = await install();
    assert.equal(result.statusCode, 200, result.payload);
    assert.deepEqual(result.json(), { id: 'night' });
    assert.deepEqual((await get()).json(), {
      packages: [{ id: 'night', name: '夜色', version: '1', contractVersion: '0.4.0' }],
    });
    const original = (await get('/night')).json();
    assert.deepEqual(original, {
      ...theme,
      components: { cards: { js: ['register("first");', 'register("last");'], css: ['.card {}'] } },
      i18n: { zh: { label: '最后', first: 1, second: 2 }, en: { label: 'Night' } },
      assets: {
        moon: { type: 'image', mime: 'image/png', src: `${url}/night/assets/moon.png` },
        text: { type: 'font', mime: 'font/woff2', src: `${url}/night/assets/text.woff2` },
      },
    });
    for (const file of ['moon.png', 'text.woff2']) {
      const asset = await get(`/night/assets/${file}`);
      assert.equal(asset.statusCode, 200);
      assert.equal(asset.headers['content-type'], file.endsWith('png') ? 'image/png' : 'font/woff2');
      assert.deepEqual(asset.rawPayload, files()[`assets/${file}` as keyof ReturnType<typeof files>]);
    }
    const exported = await get('/night/export');
    assert.equal(exported.statusCode, 200);
    assert.equal(exported.headers['content-type'], 'application/zip');
    assert.equal(exported.headers['content-disposition'], 'attachment; filename="night.theme.zip"');
    assert.deepEqual({ ...readZip(exported.rawPayload) }, files());
    await app.inject({ method: 'DELETE', url: `${url}/night`, headers: writeHeaders });
    assert.deepEqual((await upload(exported.rawPayload)).json(), { id: 'night' });
    assert.deepEqual((await get('/night')).json(), original);
    await app.close();
    app = Fastify();
    await app.register(configRoutes, { projectRoot, builtinThemesRoot: builtinRoot });
    assert.deepEqual((await get('/night')).json(), original);
  });

  it('reads built-in packages with the same rule, lists them as builtin and never imports over or deletes them', async () => {
    const base = join(builtinRoot, 'base');
    await mkdir(join(base, 'assets'), { recursive: true });
    await mkdir(join(base, 'components/cards'), { recursive: true });
    await writeFile(
      join(base, 'theme.yaml'),
      stringify({
        id: 'base',
        name: '系统主题',
        version: '1',
        contractVersion: '0.4.0',
        uses: ['cards'],
        assets: { 'font.text': { family: 'Inter', weight: '100 900' } },
        pdl: { views: {} },
      }),
    );
    await writeFile(join(base, 'assets/font.text.woff2'), 'font bytes');
    await writeFile(join(base, 'components/cards/a.js'), 'register("base");');
    assert.deepEqual((await get()).json(), {
      packages: [{ id: 'base', name: '系统主题', version: '1', contractVersion: '0.4.0', builtin: true }],
    });
    const read = (await get('/base')).json();
    assert.deepEqual(read.assets['font.text'], {
      family: 'Inter',
      weight: '100 900',
      type: 'font',
      mime: 'font/woff2',
      src: '/api/console-themes/packages/base/assets/font.text.woff2',
    });
    assert.equal((await get('/base/assets/font.text.woff2')).payload, 'font bytes');
    // an owner package may use the built-in package's components
    const user = { ...files(), 'theme.yaml': manifest({ ...theme, uses: ['cards'] }) };
    for (const name of Object.keys(user)) if (name.startsWith('components/')) delete user[name as keyof typeof user];
    assert.equal((await install(user)).statusCode, 200);
    assert.deepEqual((await get('/night')).json().components.cards, { js: ['register("base");'], css: [] });
    const over = await install({ ...files(), 'theme.yaml': manifest({ ...theme, id: 'base' }) });
    assert.equal(over.statusCode, 400, over.payload);
    assert.match(over.json().error, /Built-in theme id/);
    const removed = await app.inject({ method: 'DELETE', url: `${url}/base`, headers: writeHeaders });
    assert.equal(removed.statusCode, 400, removed.payload);
    assert.equal((await get('/base')).statusCode, 200);
  });

  it('updates the same id with a directory replacement and deletes the package', async () => {
    await install();
    assert.deepEqual((await install({ 'theme.yaml': manifest({ ...theme, version: '2', uses: [] }) })).json(), {
      id: 'night',
    });
    const updated = (await get('/night')).json();
    assert.equal(updated.version, '2');
    assert.deepEqual(updated.assets, {});
    assert.deepEqual(updated.components, {});
    assert.equal((await get()).json().packages.length, 1);
    assert.deepEqual(await readdir(join(projectRoot, '.cat-cafe/console-themes')), ['night']);
    assert.equal((await app.inject({ method: 'DELETE', url: `${url}/night`, headers: writeHeaders })).statusCode, 204);
    assert.deepEqual((await get()).json(), { packages: [] });
    for (const path of ['/night', '/night/assets/moon.png', '/night/export'])
      assert.equal((await get(path)).statusCode, 404);
  });

  it('resolves used components from another installed package, preferring its own files', async () => {
    await install();
    await install({ 'theme.yaml': manifest({ ...theme, id: 'shared' }) });
    assert.deepEqual((await get('/shared')).json().components, (await get('/night')).json().components);
    const own = { 'theme.yaml': manifest({ ...theme, id: 'shared' }), 'components/cards/own.js': Buffer.from('own') };
    assert.equal((await install(own)).statusCode, 200);
    assert.deepEqual((await get('/shared')).json().components, { cards: { js: ['own'], css: [] } });
  });

  it('rejects an update relying on components removed from that same package, preserving the installed version', async () => {
    await install();
    const result = await install({ 'theme.yaml': manifest({ ...theme, version: '2' }) });
    assert.equal(result.statusCode, 400);
    assert.match(result.json().error, /Missing used component/);
    assert.equal((await get('/night')).json().version, '1');
  });

  it('returns custom themes without storage and exports them as a theme.yaml zip', async () => {
    const custom = {
      ...theme,
      id: 'custom',
      extends: 'night',
      pdl: { doc: { tree: [] }, base: { tree: [] }, palette: {} },
    };
    const result = await install({ 'theme.yaml': manifest(custom) });
    assert.equal(result.statusCode, 200, result.payload);
    assert.deepEqual(result.json(), { custom });
    assert.deepEqual((await get()).json(), { packages: [] });
    await assert.rejects(readdir(join(projectRoot, '.cat-cafe/console-themes')), { code: 'ENOENT' });
    const exported = await app.inject({
      method: 'POST',
      url: '/api/console-themes/export',
      headers,
      payload: { theme: custom },
    });
    assert.equal(exported.statusCode, 200, exported.payload);
    assert.equal(exported.headers['content-type'], 'application/zip');
    assert.equal(exported.headers['content-disposition'], 'attachment; filename="custom.theme.zip"');
    const entries = readZip(exported.rawPayload);
    assert.deepEqual(Object.keys(entries), ['theme.yaml']);
    assert.deepEqual(parse(entries['theme.yaml'].toString()), custom);
    assert.deepEqual((await upload(exported.rawPayload)).json(), { custom });
  });

  it('lets an authorised LAN session manage packages and restore theme backups like the local owner', async () => {
    const previousPrivateNetwork = process.env.CORS_ALLOW_PRIVATE_NETWORK;
    const previousHost = process.env.API_SERVER_HOST;
    process.env.CORS_ALLOW_PRIVATE_NETWORK = 'true';
    process.env.API_SERVER_HOST = '0.0.0.0';
    delete process.env.DEFAULT_OWNER_USER_ID;
    try {
      const remoteAddress = '192.168.1.20';
      const origin = 'http://192.168.1.5:5112';
      const session = await app.inject({ method: 'GET', url: '/api/session', remoteAddress, headers: { origin } });
      assert.equal(session.statusCode, 200, session.payload);
      const cookie = session.cookies[0];
      assert.ok(cookie);
      const request = { remoteAddress, headers: { origin, cookie: `${cookie.name}=${cookie.value}` } };

      const custom = { ...theme, id: 'custom', pdl: { doc: { tree: [] }, base: { tree: [] }, palette: {} } };
      const backup = await app.inject({
        method: 'POST',
        url: '/api/console-themes/export',
        ...request,
        payload: { theme: custom },
      });
      assert.equal(backup.statusCode, 200, backup.payload);
      const restored = await upload(backup.rawPayload, request);
      assert.equal(restored.statusCode, 200, restored.payload);
      assert.deepEqual(restored.json(), { custom });

      const installed = await upload(writeZip(files()), request);
      assert.equal(installed.statusCode, 200, installed.payload);
      assert.deepEqual(installed.json(), { id: 'night' });
      const removed = await app.inject({ method: 'DELETE', url: `${url}/night`, ...request });
      assert.equal(removed.statusCode, 204, removed.payload);

      // The local owner keeps working on the same network listener.
      assert.equal((await install()).statusCode, 200);
      const localRemove = await app.inject({ method: 'DELETE', url: `${url}/night`, headers: writeHeaders });
      assert.equal(localRemove.statusCode, 204, localRemove.payload);

      // A browser request without a session is still not an identity.
      assert.equal((await upload(backup.rawPayload, { remoteAddress, headers: { origin } })).statusCode, 401);
    } finally {
      if (previousPrivateNetwork === undefined) delete process.env.CORS_ALLOW_PRIVATE_NETWORK;
      else process.env.CORS_ALLOW_PRIVATE_NETWORK = previousPrivateNetwork;
      if (previousHost === undefined) delete process.env.API_SERVER_HOST;
      else process.env.API_SERVER_HOST = previousHost;
    }
  });

  it('reads stored archives with data descriptors and explicit directory entries', async () => {
    assert.equal((await upload(storedZip('theme.yaml', manifest({ ...theme, uses: [] })))).statusCode, 200);
    const result = await install({
      ...files(),
      'components/': Buffer.alloc(0),
      'components/cards/': Buffer.alloc(0),
      'i18n/': Buffer.alloc(0),
      'i18n/zh/': Buffer.alloc(0),
      'assets/': Buffer.alloc(0),
    });
    assert.equal(result.statusCode, 200, result.payload);
  });

  it('installs a folder compressed by Finder or Explorer (one top folder, OS files ignored)', async () => {
    const inner = files();
    const zip = writeZip({
      ...Object.fromEntries(Object.entries(inner).map(([name, data]) => [`night/${name}`, data])),
      'night/': Buffer.alloc(0),
      'night/.DS_Store': Buffer.from('x'),
      '__MACOSX/night/._theme.yaml': Buffer.from('x'),
      'night/assets/Thumbs.db': Buffer.from('x'),
    });
    const result = await upload(zip);
    assert.equal(result.statusCode, 200, result.payload);
  });
  it('rejects files outside the one top folder', async () => {
    const inner = files();
    await reject(
      writeZip({
        ...Object.fromEntries(Object.entries(inner).map(([name, data]) => [`night/${name}`, data])),
        'other/theme.yaml': Buffer.from('x'),
      }),
      /Invalid zip path/,
    );
  });
  for (const path of [
    '../theme.yaml',
    '/theme.yaml',
    'C:/theme.yaml',
    'assets/../escape.png',
    'assets\\escape.png',
    'other/file.js',
    'components/code.js',
    'components/cards/code.ts',
    'i18n/en/text.yaml',
    'assets/file.exe',
    'assets/sub/file.png',
    'assets/./file.png',
    'assets//file.png',
    'assets/null\0.png',
  ]) {
    it(`rejects forbidden zip path ${JSON.stringify(path)}`, async () => {
      await reject(writeZip({ ...files(), [path]: Buffer.from('x') }), /Invalid zip path/);
    });
  }
  it('rejects more than 2000 entries', async () => {
    const entries: Record<string, Buffer> = { 'theme.yaml': manifest({ ...theme, uses: [] }) };
    for (let i = 0; i < 2000; i++) entries[`assets/${i}.png`] = Buffer.alloc(0);
    await reject(writeZip(entries), /Too many zip entries/);
  });
  it('rejects a file over 8 MB', async () => {
    await reject(writeZip({ ...files(), 'assets/large.png': Buffer.alloc(8 * 1024 * 1024 + 1) }), /exceeds 8 MB/);
  });
  it('rejects total uncompressed content over 64 MB', async () => {
    const entries: Record<string, Buffer> = { 'theme.yaml': manifest({ ...theme, uses: [] }) };
    for (let i = 0; i < 8; i++) entries[`assets/${i}.png`] = Buffer.alloc(8 * 1024 * 1024);
    await reject(writeZip(entries), /exceeds 64 MB/);
  });
  it('enforces the 32 MB upload limit', async () => {
    assert.equal((await upload(Buffer.alloc(32 * 1024 * 1024 + 1))).statusCode, 413);
  });
  for (const id of ['Bad', '../escape', '', 'a'.repeat(65), '-bad']) {
    it(`rejects invalid theme id ${JSON.stringify(id)}`, async () => {
      await reject(writeZip({ 'theme.yaml': manifest({ ...theme, id, uses: [] }) }), /Invalid theme/);
    });
  }
  for (const pdl of [null, [], 'invalid']) {
    it(`rejects non-object pdl ${JSON.stringify(pdl)}`, async () => {
      await reject(writeZip({ 'theme.yaml': manifest({ ...theme, uses: [], pdl }) }), /Invalid theme/);
    });
  }
  it('rejects missing identity fields and malformed uses', async () => {
    for (const field of ['name', 'version', 'contractVersion']) {
      const value: Record<string, unknown> = { ...theme, uses: [] };
      delete value[field];
      await reject(writeZip({ 'theme.yaml': manifest(value) }), /Invalid theme/);
    }
    await reject(writeZip({ 'theme.yaml': manifest({ ...theme, uses: 'cards' }) }), /Invalid theme/);
  });
  it('rejects a missing used component package', async () => {
    await reject(writeZip({ 'theme.yaml': manifest(theme) }), /Missing used component/);
  });
  it('rejects a missing manifest', async () => {
    await reject(writeZip({}), /Missing theme.yaml/);
  });
  it('rejects invalid YAML and invalid i18n JSON at import', async () => {
    await reject(writeZip({ 'theme.yaml': Buffer.from('pdl: [') }), /Invalid theme.yaml/);
    await reject(writeZip({ ...files(), 'i18n/en/text.json': Buffer.from('{') }), /Invalid i18n JSON/);
    await reject(writeZip({ ...files(), 'i18n/en/text.json': Buffer.from('[]') }), /Invalid i18n JSON/);
  });
  it('rejects invalid custom exports and non-zip imports', async () => {
    for (const payload of [{}, { theme }, { theme: { ...theme, id: '../escape', pdl: { doc: {} } } }]) {
      assert.equal(
        (await app.inject({ method: 'POST', url: '/api/console-themes/export', headers, payload })).statusCode,
        400,
      );
    }
    assert.equal(
      (await app.inject({ method: 'POST', url, headers: writeHeaders, payload: { theme } })).statusCode,
      400,
    );
  });
  it('rejects invalid route ids and asset paths, never serving another package directory', async () => {
    await install();
    for (const path of [
      '/Bad',
      '/night/assets/..%2Ftheme.yaml',
      '/night/assets/..%5Ctheme.yaml',
      '/night/assets/theme.yaml',
    ]) {
      assert.equal((await get(path)).statusCode, 400, path);
    }
    assert.equal((await get('/missing/assets/moon.png')).statusCode, 404);
  });
  it('rejects malformed, unsupported, corrupt and deceptively sized zip entries', async () => {
    for (const bytes of [Buffer.alloc(0), Buffer.from('not a zip'), writeZip(files()).subarray(0, -1)]) {
      await reject(bytes, /Invalid zip/);
    }
    for (const change of ['method', 'encrypted', 'crc', 'size', 'offset', 'length', 'bomb']) {
      const zip = writeZip({ 'theme.yaml': manifest({ ...theme, uses: [] }) });
      const central = zip.readUInt32LE(zip.length - 6);
      if (change === 'method') zip.writeUInt16LE(99, central + 10);
      if (change === 'encrypted') zip.writeUInt16LE(1, central + 8);
      if (change === 'crc') zip.writeUInt32LE(0, central + 16);
      if (change === 'size') zip.writeUInt32LE(1, central + 24);
      if (change === 'offset') zip.writeUInt32LE(0xffffffff, central + 42);
      if (change === 'length') zip.writeUInt16LE(65535, central + 28);
      if (change === 'bomb') {
        const large = writeZip({ 'assets/large.png': Buffer.alloc(8 * 1024 * 1024 + 1) });
        large.writeUInt32LE(1, large.readUInt32LE(large.length - 6) + 24);
        await reject(large, /Invalid zip/);
      } else await reject(zip, /Invalid zip|Unsupported zip compression/);
    }
  });

  it('applies the owner identity gate to every package route', async () => {
    await install();
    for (const identity of [undefined, 'someone-else']) {
      for (const [method, path] of [
        ['GET', url],
        ['GET', `${url}/night`],
        ['GET', `${url}/night/assets/moon.png`],
        ['GET', `${url}/night/export`],
        ['POST', '/api/console-themes/export'],
        ['POST', url],
        ['DELETE', `${url}/night`],
      ] as const) {
        const result = await app.inject({
          method,
          url: path,
          headers: identity ? { 'x-cat-cafe-user': identity } : {},
        });
        assert.equal(result.statusCode, identity ? 403 : 401, `${method} ${path}: ${result.payload}`);
        assert.deepEqual(result.json(), { error: 'Owner identity required' });
      }
    }
    assert.equal((await get('/night')).statusCode, 200);
  });

  it('does not mutate packages when the built-in catalogue is unavailable', async () => {
    await rm(builtinRoot, { recursive: true });
    const result = await install();
    assert.equal(result.statusCode, 503, result.payload);
    assert.deepEqual(result.json(), { error: 'Theme packages are temporarily unavailable' });
  });

  it('returns a stable service error for a filesystem failure during import', async () => {
    const state = join(projectRoot, '.cat-cafe');
    await mkdir(state, { recursive: true });
    await writeFile(join(state, 'console-themes'), 'storage temporarily unavailable');
    const result = await install();
    assert.equal(result.statusCode, 503, result.payload);
    assert.deepEqual(result.json(), { error: 'Theme packages are temporarily unavailable' });
  });

  it('serves SVG theme assets under a restricted policy', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path d="M0 0h1v1z"/></svg>');
    assert.equal((await install({ ...files(), 'assets/mark.svg': svg })).statusCode, 200);
    const asset = await get('/night/assets/mark.svg');
    assert.equal(asset.statusCode, 200, asset.payload);
    assert.equal(asset.headers['content-type'], 'image/svg+xml');
    assert.equal(asset.headers['x-content-type-options'], 'nosniff');
    assert.match(String(asset.headers['content-security-policy']), /default-src 'none'/);
    assert.match(String(asset.headers['content-security-policy']), /\bsandbox\b/);
    assert.deepEqual(asset.rawPayload, svg);
  });

  it('rejects case collisions before writing theme files', async () => {
    await reject(writeZip({ ...files(), 'assets/Moon.png': Buffer.from('another image') }), /Duplicate zip path/);
  });

  it('keeps healthy packages visible beside an incomplete or invalid locally stored theme', async () => {
    assert.equal((await install()).statusCode, 200);
    const root = join(projectRoot, '.cat-cafe/console-themes');
    await mkdir(join(root, 'incomplete'));
    await mkdir(join(root, 'invalid'));
    await writeFile(join(root, 'invalid', 'theme.yaml'), 'pdl: [');
    const result = await get();
    assert.equal(result.statusCode, 200, result.payload);
    assert.deepEqual(result.json(), {
      packages: [{ id: 'night', name: '夜色', version: '1', contractVersion: '0.4.0' }],
    });
  });

  it('keeps a component provider while another installed theme depends on it', async () => {
    assert.equal((await install()).statusCode, 200);
    assert.equal((await install({ 'theme.yaml': manifest({ ...theme, id: 'shared' }) })).statusCode, 200);
    const remove = () => app.inject({ method: 'DELETE', url: url + '/night', headers: writeHeaders });
    const blocked = await remove();
    assert.equal(blocked.statusCode, 409, blocked.payload);
    const update = await install({ 'theme.yaml': manifest({ ...theme, version: '2', uses: [] }) });
    assert.equal(update.statusCode, 409, update.payload);
    assert.equal((await get('/night')).json().version, '1');
    assert.equal((await get('/shared')).statusCode, 200);

    const replacement = {
      'theme.yaml': manifest({ ...theme, id: 'alternate' }),
      'components/cards/cards.css': Buffer.from('.card {}'),
    };
    assert.equal((await install(replacement)).statusCode, 200);
    assert.equal((await remove()).statusCode, 204);
    assert.deepEqual((await get('/shared')).json().components.cards.css, ['.card {}']);
  });

  it('keeps the catalogue consistent when a provider deletion and dependent import overlap', async () => {
    assert.equal((await install()).statusCode, 200);
    const [removed, imported] = await Promise.all([
      app.inject({ method: 'DELETE', url: url + '/night', headers: writeHeaders }),
      install({ 'theme.yaml': manifest({ ...theme, id: 'shared' }) }),
    ]);
    if (removed.statusCode === 204) {
      assert.equal(imported.statusCode, 400, imported.payload);
      assert.deepEqual((await get()).json(), { packages: [] });
    } else {
      assert.equal(removed.statusCode, 409, removed.payload);
      assert.equal(imported.statusCode, 200, imported.payload);
      assert.equal((await get('/shared')).statusCode, 200);
    }
  });

  it('uses the existing local single-user owner gate behavior', async () => {
    delete process.env.DEFAULT_OWNER_USER_ID;
    assert.equal(
      (await app.inject({ method: 'GET', url, headers: { 'x-cat-cafe-user': 'local-user' } })).statusCode,
      200,
    );
    assert.equal((await app.inject({ method: 'GET', url })).statusCode, 401);
  });
});
