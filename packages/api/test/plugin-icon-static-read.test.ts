import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, mock, test } from 'node:test';
import { promisify } from 'node:util';
import { validateManifest } from '@clowder-ai/plugin-contract';
import Fastify, { type FastifyRequest } from 'fastify';
import { FilesystemVerifiedPluginPackageLocator } from '../src/domains/plugin/external-runtime/filesystem-package-locator.js';
import type { PluginInventorySnapshot } from '../src/domains/plugin/host-inventory/types.js';
import {
  type PluginManagerInstalledIcon,
  type PluginManagerPackageAsset,
  PluginManagerPackageAssetError,
  PluginManagerPackageAssetService,
} from '../src/domains/plugin/manager/plugin-package-assets.js';
import { registerPluginManagerReadRoutes } from '../src/routes/plugin-manager-read-routes.js';
import type { PluginManagerRouteOptions } from '../src/routes/plugin-manager-routes.js';

const roots: string[] = [];
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><path d="M0 0h8v8H0z"/></svg>');
const validateMetadata = (value: unknown) => {
  if (!value || typeof value !== 'object') return validateManifest(value);
  const { icon: _icon, description: _description, ...legacy } = value as Record<string, unknown>;
  const result = validateManifest(legacy);
  return result.valid ? { ...result, manifest: structuredClone(value) as typeof result.manifest } : result;
};

afterEach(async () => {
  mock.restoreAll();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture({ catalog = false, duplicate = false, missing = false, oversized = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'plugin-static-icon-'));
  roots.push(root);
  const source = join(root, 'source');
  await mkdir(join(source, 'package/assets'), { recursive: true });
  const manifest = {
    pluginId: 'official.static-icon',
    version: '0.1.0',
    contractVersion: '0.1.0',
    name: 'Static icon',
    features: [{ id: 'main', name: 'Main', resources: [], capabilities: [] }],
    runtime: { transport: 'builtin' },
    icon: { type: 'svg', src: 'assets/icon.svg' },
  };
  const validation = validateMetadata(manifest);
  assert.ok(validation.valid, JSON.stringify(validation));
  await writeFile(join(source, 'package/manifest.json'), JSON.stringify(manifest));
  if (!missing)
    await writeFile(join(source, 'package/assets/icon.svg'), oversized ? Buffer.alloc(1024 * 1024 + 1) : svg);
  const { stdout: bytes } = await promisify(execFile)(
    'tar',
    ['-czf', '-', 'package', ...(duplicate ? ['package/assets/icon.svg'] : [])],
    { cwd: source, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 },
  );
  const digest = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  const cache = join(root, 'cache');
  const locator = new FilesystemVerifiedPluginPackageLocator(cache, { validateManifest: validateMetadata });
  if (!catalog) {
    await mkdir(locator.packageRoot(digest), { recursive: true });
    await writeFile(join(locator.packageRoot(digest), 'package.tgz'), bytes);
  }
  const snapshot: PluginInventorySnapshot = {
    schemaVersion: 1,
    grants: [],
    packages: catalog
      ? []
      : [
          {
            packageDigest: digest,
            pluginId: manifest.pluginId,
            version: manifest.version,
            contractVersion: manifest.contractVersion,
            manifest: validation.manifest,
            signalSchemas: {},
            packageState: 'installed',
            verifiedAt: 1,
            updatedAt: 1,
          },
        ],
    instances: catalog
      ? []
      : [
          {
            pluginId: manifest.pluginId,
            pluginInstanceId: 'pi_static',
            packageDigest: digest,
            lifecycleState: 'installed',
            configReadiness: 'ready',
            activationState: 'disabled',
            runtimeState: 'stopped',
            lifecycleRevision: 1,
            installedAt: 1,
            updatedAt: 1,
          },
        ],
  };
  const inventory = { snapshot: async () => structuredClone(snapshot) };
  const repository = { readIcon: async () => undefined, readReadme: async () => undefined };
  const assets = new PluginManagerPackageAssetService({
    inventory,
    packages: locator,
    packagesRoot: cache,
    repositoryAssets: repository,
    catalog: {
      snapshot: async () => ({
        status: 'fresh',
        checkedAt: 1,
        entries: [
          {
            catalogId: 'static-icon',
            pluginId: manifest.pluginId,
            version: manifest.version,
            packageName: '@clowder-ai/static-icon',
            distribution: 'registry',
            archiveUrl: 'https://registry.npmjs.org/@clowder-ai/static-icon/-/static-icon-0.1.0.tgz',
            packageDigest: digest,
            presentation: { displayName: manifest.name, icon: manifest.icon, publisher: 'Clowder AI' },
          },
        ],
      }),
    },
    fetchArchive: async () => bytes,
    validateManifest: validateMetadata,
  });
  return {
    assets,
    inventory,
    repository,
    locator,
    cache,
    snapshot,
    archivePath: join(locator.packageRoot(digest), 'package.tgz'),
    id: manifest.pluginId,
  };
}

test('installed icon reads verified static bytes without preparing an executable package tree', async () => {
  const { assets, locator, id, cache } = await fixture();
  const calls = mock.method(locator, 'resolveInstalledPackage');
  const before = await readdir(cache);
  const asset = await assets.readIcon(id);
  assert.deepEqual(asset.bytes, svg);
  assert.equal(
    calls.mock.callCount(),
    0,
    'a presentation image must not prepare or repeatedly hash an executable tree',
  );
  assert.deepEqual(await readdir(cache), before);
});

test('catalog icon reads verified static bytes without executable staging or publishing', async () => {
  const { assets, id, cache } = await fixture({ catalog: true });
  const calls = mock.method(FilesystemVerifiedPluginPackageLocator.prototype, 'resolvePackageArchiveBytes');
  assert.deepEqual((await assets.readIcon(id)).bytes, svg);
  assert.equal(calls.mock.callCount(), 0, 'catalog images must not prepare an executable tree either');
  assert.deepEqual(await readdir(cache), []);
});

test('ambiguous duplicate icon members are rejected and temporary static reads are released', async () => {
  const { assets, id, cache } = await fixture({ duplicate: true });
  const before = await readdir(cache);
  await assert.rejects(assets.readIcon(id), { code: 'INVALID_ASSET' });
  assert.deepEqual(await readdir(cache), before);
});

test('archive digest changes reject before serving bytes and leave no staging', async () => {
  const { assets, id, cache, archivePath } = await fixture();
  const before = await readdir(cache);
  await appendFile(archivePath, Buffer.from([0]));
  await assert.rejects(assets.readIcon(id), { code: 'INVALID_ASSET' });
  assert.deepEqual(await readdir(cache), before);
});

test('a missing declared icon keeps the explicit asset-not-found response', async () => {
  const { assets, id, cache } = await fixture({ missing: true });
  const before = await readdir(cache);
  await assert.rejects(assets.readIcon(id), { code: 'ASSET_NOT_FOUND' });
  assert.deepEqual(await readdir(cache), before);
});

test('an oversized static output is bounded and its private archive is released', async () => {
  const { assets, id, cache } = await fixture({ oversized: true });
  const before = await readdir(cache);
  await assert.rejects(assets.readIcon(id), { code: 'INVALID_ASSET' });
  assert.deepEqual(await readdir(cache), before);
});

test('current inventory identity still fences the selected archive manifest', async () => {
  const { assets, id, snapshot } = await fixture();
  const record = snapshot.packages[0];
  assert.ok(record?.manifest);
  Object.assign(record.manifest, { version: '0.1.1' });
  await assert.rejects(assets.readIcon(id), { code: 'INVALID_ASSET' });
});

test('a failed static verification never falls back to executable staging', async () => {
  const { assets, id, locator } = await fixture();
  const executions = mock.method(locator, 'resolveInstalledPackage');
  mock.method(locator, 'readInstalledStaticFile', async () => {
    throw new Error('verification refused');
  });
  await assert.rejects(assets.readIcon(id), { code: 'INVALID_ASSET' });
  assert.equal(executions.mock.callCount(), 0);
});

test('returned image buffers do not carry mutable bytes into a later read', async () => {
  const { assets, id } = await fixture();
  const first = await assets.readIcon(id);
  first.bytes.fill(0);
  assert.deepEqual((await assets.readIcon(id)).bytes, svg);
});

test('a listing reuses one verified icon read per package instead of one per image request', async () => {
  const { assets, id, locator } = await fixture();
  const reads = mock.method(locator, 'readInstalledStaticFile');
  const [first, second] = await Promise.all([assets.readIcon(id), assets.readIcon(id)]);
  assert.deepEqual(first.bytes, svg);
  assert.deepEqual(second.bytes, svg);
  await assets.readIcon(id);
  assert.equal(reads.mock.callCount(), 1, 'an immutable package digest is read once');
});

test('a missing icon keeps its 404 answer without retrying the archive read', async () => {
  const { assets, id, locator } = await fixture({ missing: true });
  const reads = mock.method(locator, 'readInstalledStaticFile');
  await assert.rejects(assets.readIcon(id), { code: 'ASSET_NOT_FOUND' });
  await assert.rejects(assets.readIcon(id), { code: 'ASSET_NOT_FOUND' });
  assert.equal(reads.mock.callCount(), 1, 'a definitive missing placeholder must not be retried');
});

test('a transient icon read failure is evicted so the next request can recover', async () => {
  const { assets, id, locator } = await fixture();
  const readStatic = locator.readInstalledStaticFile?.bind(locator);
  assert.ok(readStatic);
  let attempts = 0;
  mock.method(locator, 'readInstalledStaticFile', async (...args: Parameters<typeof readStatic>) => {
    attempts += 1;
    if (attempts === 1) throw new Error('transient archive read');
    return readStatic(...args);
  });
  await assert.rejects(assets.readIcon(id), { code: 'INVALID_ASSET' });
  assert.deepEqual((await assets.readIcon(id)).bytes, svg);
  assert.equal(attempts, 2, 'only definitive answers stay cached');
});

test('a batch icon read uses one inventory snapshot and omits ids that are not installed', async () => {
  const { assets, inventory, id, snapshot } = await fixture();
  const snapshots = mock.method(inventory, 'snapshot');
  const icons = await assets.readInstalledIcons([id, 'official.unknown']);
  assert.equal(snapshots.mock.callCount(), 1, 'a batch resolves installed truth from one snapshot');
  assert.equal(icons.length, 1);
  assert.equal(icons[0]?.pluginId, id);
  assert.equal(icons[0]?.packageDigest, snapshot.packages[0]?.packageDigest);
  assert.deepEqual(icons[0]?.asset.bytes, svg);
});

test('a missing batch icon is dropped and its definitive miss is not retried', async () => {
  const { assets, id, locator } = await fixture({ missing: true });
  const reads = mock.method(locator, 'readInstalledStaticFile');
  assert.deepEqual(await assets.readInstalledIcons([id]), []);
  assert.deepEqual(await assets.readInstalledIcons([id]), []);
  assert.equal(reads.mock.callCount(), 1, 'a missing icon must not be retried by later batches');
});

test('a changed inventory identity invalidates the cached icon instead of serving a stale digest entry', async () => {
  const { assets, id, snapshot, locator } = await fixture();
  const reads = mock.method(locator, 'readInstalledStaticFile');
  await assets.readInstalledIcons([id]);
  const record = snapshot.packages[0];
  assert.ok(record?.manifest);
  Object.assign(record.manifest, { version: '0.1.1' });
  await assert.rejects(assets.readInstalledIcons([id]), { code: 'INVALID_ASSET' });
  assert.equal(reads.mock.callCount(), 2, 'the identity must be re-verified when the inventory changes');
});

test('an unknown plugin id is not retained in the bounded icon cache', async () => {
  const { assets, repository } = await fixture();
  const reads = mock.method(repository, 'readIcon');
  await assert.rejects(assets.readIcon('official.missing'), { code: 'PLUGIN_NOT_FOUND' });
  await assert.rejects(assets.readIcon('official.missing'), { code: 'PLUGIN_NOT_FOUND' });
  assert.equal(reads.mock.callCount(), 2, 'arbitrary unknown ids must not grow the cache');
});

const readHeaders = { 'x-test-session-user': 'owner-user' };

function batchRouteApp(
  readInstalledIcons: (ids: readonly string[]) => Promise<readonly PluginManagerInstalledIcon[]>,
  calls: string[][] = [],
) {
  const app = Fastify();
  app.addHook('preHandler', async (request) => {
    const raw = request.headers['x-test-session-user'];
    if (typeof raw === 'string' && raw.trim())
      (request as FastifyRequest & { sessionUserId?: string }).sessionUserId = raw.trim();
  });
  registerPluginManagerReadRoutes(app, {
    manager: {} as PluginManagerRouteOptions['manager'],
    asset: {
      readIcon: async () => {
        throw new Error('the batch route must not read a single icon');
      },
      readInstalledIcons: async (ids) => {
        calls.push([...ids]);
        return readInstalledIcons(ids);
      },
    },
  });
  return app;
}

const iconPath = '/api/plugin-manager/plugins/_local/icons';

test('the batch icon route requires read access before reading any asset', async () => {
  const calls: string[][] = [];
  const app = batchRouteApp(async () => [], calls);
  try {
    const response = await app.inject({ method: 'GET', url: `${iconPath}?ids=official.static-icon` });
    assert.equal(response.statusCode, 401);
    assert.deepEqual(calls, []);
  } finally {
    await app.close();
  }
});

test('the batch icon route accepts at most 32 valid plugin ids', async () => {
  const calls: string[][] = [];
  const app = batchRouteApp(async () => [], calls);
  const ids = Array.from({ length: 33 }, (_, index) => `official.p${index}`);
  try {
    assert.equal(
      (await app.inject({ method: 'GET', url: `${iconPath}?ids=${ids.join(',')}`, headers: readHeaders })).statusCode,
      400,
    );
    assert.equal(
      (await app.inject({ method: 'GET', url: `${iconPath}?ids=official.ok,Bad.Id`, headers: readHeaders })).statusCode,
      400,
    );
    assert.equal((await app.inject({ method: 'GET', url: iconPath, headers: readHeaders })).statusCode, 400);
    assert.deepEqual(calls, []);
    const accepted = ids.slice(0, 32);
    const response = await app.inject({
      method: 'GET',
      url: `${iconPath}?ids=${accepted.join(',')}`,
      headers: readHeaders,
    });
    assert.equal(response.statusCode, 200, response.payload);
    assert.deepEqual(response.json(), { icons: [] });
    assert.deepEqual(calls, [accepted]);
  } finally {
    await app.close();
  }
});

test('the batch icon route returns verified PNG/SVG data URLs and omits absent icons', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
  const asset = (bytes: Buffer, contentType: PluginManagerPackageAsset['contentType']): PluginManagerPackageAsset => ({
    bytes,
    contentType,
    etag: '"etag"',
  });
  const app = batchRouteApp(async (ids) => {
    assert.deepEqual(ids, ['official.png', 'official.svg']);
    return [
      { pluginId: 'official.png', packageDigest: 'sha512-png', asset: asset(png, 'image/png') },
      { pluginId: 'official.svg', packageDigest: 'sha512-svg', asset: asset(svgBytes, 'image/svg+xml') },
    ];
  });
  try {
    const response = await app.inject({
      method: 'GET',
      url: `${iconPath}?ids=official.png,official.svg`,
      headers: readHeaders,
    });
    assert.equal(response.statusCode, 200, response.payload);
    assert.deepEqual(response.json(), {
      icons: [
        {
          pluginId: 'official.png',
          packageDigest: 'sha512-png',
          src: `data:image/png;base64,${png.toString('base64')}`,
        },
        {
          pluginId: 'official.svg',
          packageDigest: 'sha512-svg',
          src: `data:image/svg+xml;base64,${svgBytes.toString('base64')}`,
        },
      ],
    });
  } finally {
    await app.close();
  }
});

test('the batch icon route does not disguise unexpected or tampered failures as healthy', async () => {
  const unexpected = batchRouteApp(async () => {
    throw new Error('inventory unavailable');
  });
  const tampered = batchRouteApp(async () => {
    throw new PluginManagerPackageAssetError('INVALID_ASSET', 'package digest does not match');
  });
  try {
    const failed = await unexpected.inject({
      method: 'GET',
      url: `${iconPath}?ids=official.one`,
      headers: readHeaders,
    });
    assert.equal(failed.statusCode, 500);
    assert.deepEqual(failed.json(), { error: 'Plugin package asset failed', code: 'ASSET_FAILED' });
    const invalid = await tampered.inject({
      method: 'GET',
      url: `${iconPath}?ids=official.one`,
      headers: readHeaders,
    });
    assert.equal(invalid.statusCode, 422);
    assert.equal(invalid.json().code, 'INVALID_ASSET');
  } finally {
    await unexpected.close();
    await tampered.close();
  }
});
