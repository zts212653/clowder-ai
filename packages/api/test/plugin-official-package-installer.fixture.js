import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import {
  HostInventoryControlPlane,
  MemoryPluginInventoryStore,
  OfficialPluginInstallError,
  OfficialPluginPackageInstaller,
} from '../dist/domains/plugin/index.js';

const execFileAsync = promisify(execFile);

export function manifest(overrides = {}) {
  return {
    pluginId: 'official.test-source',
    version: '0.1.0-alpha.1',
    contractVersion: '0.1.0',
    name: 'Official Test Source',
    features: [
      {
        id: 'source',
        name: 'Source',
        resources: [],
        capabilities: ['messaging.send'],
      },
    ],
    signals: {
      provides: [
        {
          type: 'official.test.v1',
          schemaRef: 'schemas/official.test.v1.schema.json',
          epistemicStatus: 'observation',
          privacyClass: 'content-adjacent',
          sourceClass: 'remote-service',
        },
      ],
    },
    runtime: { transport: 'stdio', entrypoint: 'dist/entrypoint.js' },
    ...overrides,
  };
}

export async function packageArchive({
  packageManifest = manifest(),
  includeSchema = true,
  manifestFilename = 'manifest.json',
  extraFiles = {},
  extraDirectories = [],
} = {}) {
  const sourceRoot = await mkdtemp(join(tmpdir(), 'cat-cafe-f292-official-package-'));
  const packageRoot = join(sourceRoot, 'package');
  await mkdir(join(packageRoot, 'dist'), { recursive: true });
  await mkdir(join(packageRoot, 'schemas'), { recursive: true });
  await writeFile(
    join(packageRoot, 'package.json'),
    `${JSON.stringify({
      name: '@clowder-ai/official-test-source',
      version: packageManifest.version,
      type: 'module',
    })}\n`,
    'utf8',
  );
  await writeFile(join(packageRoot, manifestFilename), `${JSON.stringify(packageManifest)}\n`, 'utf8');
  await writeFile(join(packageRoot, 'dist/entrypoint.js'), '// official fixture\n', 'utf8');
  if (includeSchema) {
    await writeFile(
      join(packageRoot, 'schemas/official.test.v1.schema.json'),
      `${JSON.stringify({
        type: 'object',
        properties: { payload: { type: 'object' }, source: { type: 'object' } },
        required: ['payload', 'source'],
      })}\n`,
      'utf8',
    );
  }
  for (const relativePath of extraDirectories) await mkdir(join(packageRoot, relativePath), { recursive: true });
  for (const [relativePath, contents] of Object.entries(extraFiles)) {
    const target = join(packageRoot, relativePath);
    await mkdir(join(target, '..'), { recursive: true });
    await writeFile(target, contents);
  }
  const archivePath = join(sourceRoot, 'package.tgz');
  // Keep the archive operand free of a Windows drive colon; GNU tar can parse
  // `D:\...` as a remote host. The Host-owned fixture root is the cwd.
  await execFileAsync('tar', ['czf', 'package.tgz', '-C', '.', 'package'], { cwd: sourceRoot });
  const bytes = await readFile(archivePath);
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  return { bytes, integrity };
}

export function catalogEntry(integrity, overrides = {}) {
  return {
    catalogId: 'feishu-meeting-intake',
    packageName: '@clowder-ai/official-test-source',
    version: '0.1.0-alpha.1',
    pluginId: 'official.test-source',
    distribution: 'registry',
    archiveUrl: 'https://registry.npmjs.org/@clowder-ai/official-test-source/-/official-test-source-0.1.0-alpha.1.tgz',
    packageDigest: integrity,
    ...overrides,
  };
}

export function releaseFence(entry) {
  return { version: entry.version, packageDigest: entry.packageDigest };
}

export async function harness(archive, entry = catalogEntry(archive.integrity)) {
  const packagesRoot = await mkdtemp(join(tmpdir(), 'cat-cafe-f292-official-cache-'));
  const store = new MemoryPluginInventoryStore();
  const inventory = new HostInventoryControlPlane(store, {
    createInstanceId: () => 'pi_official',
    now: () => 10_000,
  });
  const installer = new OfficialPluginPackageInstaller({
    inventory,
    packagesRoot,
    catalog: [entry],
    fetchArchive: async () => archive.bytes,
  });
  return { packagesRoot, store, inventory, installer };
}

export function isInstallError(code) {
  return (error) => error instanceof OfficialPluginInstallError && error.code === code;
}
