import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import {
  FilesystemBuiltinPluginPackageMaterializer,
} from '../../../src/domains/plugin/manager/package-assets/builtin-package-materializer.ts';
import { publishPluginPackageArchive } from '../../../src/domains/plugin/official-package-archive.ts';

const execFileAsync = promisify(execFile);

async function createArchive(sourceRoot: string, version: string, marker: string) {
  const packageRoot = join(sourceRoot, 'package');
  await mkdir(join(packageRoot, 'dist'), { recursive: true });
  await writeFile(
    join(packageRoot, 'package.json'),
    `${JSON.stringify({ name: '@test/retained-package', version, type: 'module' })}\n`,
  );
  await writeFile(
    join(packageRoot, 'plugin.yaml'),
    [
      'pluginId: test.retained-package',
      `version: ${version}`,
      'contractVersion: 0.1.0',
      'name: Retained Package',
      'features:',
      '  - id: retained',
      '    name: Retained',
      '    resources: []',
      '    capabilities: []',
      'runtime:',
      '  transport: builtin',
      '  entrypoint: dist/entry.js',
      '',
    ].join('\n'),
  );
  await writeFile(join(packageRoot, 'dist/entry.js'), `export const marker = ${JSON.stringify(marker)};\n`);
  for (let index = 0; index < 12; index++) {
    await mkdir(join(packageRoot, 'dist/chunks'), { recursive: true });
    await writeFile(join(packageRoot, 'dist/chunks', `${index}.js`), `export const chunk = ${index};\n`);
  }
  const archivePath = join(sourceRoot, 'package.tgz');
  await execFileAsync('tar', ['czf', archivePath, '-C', sourceRoot, 'package']);
  const bytes = await readFile(archivePath);
  return {
    bytes,
    digest: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
  };
}

test('retains a verified builtin package across disable/enable and revalidates digest or tree changes', async () => {
  const packagesRoot = await mkdtemp(join(tmpdir(), 'retained-builtin-cache-'));
  const sourceRoot = await mkdtemp(join(tmpdir(), 'retained-builtin-source-'));
  try {
    const firstArchive = await createArchive(sourceRoot, '1.0.0', 'one');
    await publishPluginPackageArchive(packagesRoot, firstArchive.digest, firstArchive.bytes);
    const materializer = new FilesystemBuiltinPluginPackageMaterializer({ packagesRoot });
    const input = {
      pluginInstanceId: 'pi_retained',
      pluginId: 'test.retained-package',
      packageDigest: firstArchive.digest,
      packageName: '@test/retained-package',
      sourceKind: 'local-archive' as const,
      retain: true,
    };

    const first = await materializer.resolve(input);
    const firstRoot = first.rootDir;
    await first.release();
    const second = await materializer.resolve(input);
    assert.equal(second.rootDir, firstRoot, 'disable/enable reuses the verified stage');
    await second.verifyIntegrity();
    assert.equal(await readFile(join(second.rootDir, 'dist/entry.js'), 'utf8'), 'export const marker = "one";\n');
    await second.release();

    // A changed file in the retained directory must fail closed and be re-staged from the archive.
    await writeFile(join(firstRoot, 'dist/entry.js'), 'export const marker = "tampered";\n');
    const restored = await materializer.resolve(input);
    assert.notEqual(restored.rootDir, firstRoot);
    assert.equal(await readFile(join(restored.rootDir, 'dist/entry.js'), 'utf8'), 'export const marker = "one";\n');
    await restored.release();

    // A new package generation must never reuse the old tree.
    const secondArchive = await createArchive(sourceRoot, '1.0.1', 'two');
    await publishPluginPackageArchive(packagesRoot, secondArchive.digest, secondArchive.bytes);
    const next = await materializer.resolve({ ...input, packageDigest: secondArchive.digest });
    assert.notEqual(next.rootDir, restored.rootDir);
    await next.release();

    // Explicit uninstall invalidation drops the idle stage.
    await materializer.invalidateRetained(input.pluginInstanceId, firstArchive.digest);
    const afterInvalidate = await materializer.resolve(input);
    assert.notEqual(afterInvalidate.rootDir, restored.rootDir);
    await afterInvalidate.release();

    // A missing archive cannot be revived from a retained stage.
    await rm(join(packagesRoot, createHash('sha256').update(firstArchive.digest).digest('hex')), {
      recursive: true,
      force: true,
    });
    await assert.rejects(materializer.resolve(input));
  } finally {
    await Promise.all([
      rm(packagesRoot, { recursive: true, force: true }),
      rm(sourceRoot, { recursive: true, force: true }),
    ]);
  }
});
