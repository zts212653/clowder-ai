import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { FilesystemBuiltinPluginPackageMaterializer } from '../../../dist/domains/plugin/manager/package-assets/builtin-package-materializer.js';
import { publishPluginPackageArchive } from '../../../dist/domains/plugin/official-package-archive.js';
import { tarArchive } from '../../../scripts/bundled-plugin-artifacts.mjs';

test('a shipped closure missing from an admitted archive fails before dependency installation', async (t) => {
  const packagesRoot = await mkdtemp(join(tmpdir(), 'bundled-dependency-'));
  t.after(() => rm(packagesRoot, { recursive: true, force: true }));
  const name = '@test/offline-plugin';
  const version = '1.0.0';
  const dependencies = { zod: '4.4.3' };
  const archive = gzipSync(
    tarArchive([
      { name: 'package/package.json', bytes: Buffer.from(JSON.stringify({ name, version, dependencies })) },
      {
        name: 'package/plugin.yaml',
        bytes: Buffer.from(
          [
            'pluginId: test.offline-plugin',
            'version: 1.0.0',
            'contractVersion: 0.1.0',
            'name: Offline Test',
            'features:',
            '  - id: fixture',
            '    name: Fixture',
            '    resources: []',
            '    capabilities: []',
            'runtime:',
            '  transport: builtin',
            '',
          ].join('\n'),
        ),
      },
      {
        name: 'package/npm-shrinkwrap.json',
        bytes: Buffer.from(
          JSON.stringify({
            name,
            version,
            lockfileVersion: 3,
            requires: true,
            packages: {
              '': { name, version, dependencies },
              'node_modules/zod': {
                version: dependencies.zod,
                resolved: 'https://registry.npmjs.org/zod/-/zod-4.4.3.tgz',
                integrity: `sha512-${Buffer.alloc(64).toString('base64')}`,
              },
            },
          }),
        ),
      },
    ]),
  );
  const packageDigest = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
  await publishPluginPackageArchive(packagesRoot, packageDigest, archive);
  let attempts = 0;
  const materializer = new FilesystemBuiltinPluginPackageMaterializer({
    packagesRoot,
    installDependencies: async () => {
      attempts += 1;
    },
  });
  await assert.rejects(
    materializer.resolve({
      pluginInstanceId: 'test-instance',
      pluginId: 'test.offline-plugin',
      packageDigest,
      packageName: name,
      sourceKind: 'catalog',
      dependencyClosure: 'shipped',
    }),
    { code: 'INVALID_PACKAGE_METADATA' },
  );
  assert.equal(attempts, 0);
});
