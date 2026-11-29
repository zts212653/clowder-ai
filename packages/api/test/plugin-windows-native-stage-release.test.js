import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { stageVerifiedPackageContent } from '../dist/domains/plugin/external-runtime/package-staging.js';

const thisFile = fileURLToPath(import.meta.url);
const require = createRequire(import.meta.url);

if (process.argv[2] === '--exercise-stage') {
  const [parent, operation, artifactRoot] = process.argv.slice(3);
  const bytes = await readFile(join(artifactRoot, 'package.tgz'));
  const packageDigest = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  const packagesRoot = await mkdtemp(join(parent, '.builtin-'));
  const stage = await stageVerifiedPackageContent({
    artifactRoot,
    packagesRoot,
    packageDigest,
    tarBin: 'tar',
    ownsPackagesRoot: true,
  });
  if (operation === 'pin') {
    require(join(stage.rootDir, 'fixture.node'));
  }
  await stage.release();
  await assert.rejects(stage.verifyIntegrity(), /staged package was released/);
  await assert.rejects(access(packagesRoot), { code: 'ENOENT' });
} else {
  test(
    'loaded Windows native package leaves its active stage and is reclaimed by a later Host',
    { skip: process.platform !== 'win32' || process.arch !== 'x64' || process.versions.modules !== '137' },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'native-package-stage-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      const parent = join(root, 'stages');
      const artifactRoot = join(root, 'archive');
      const packageDir = join(artifactRoot, 'package');
      await mkdir(parent);
      await mkdir(packageDir, { recursive: true });
      const dependency = dirname(require.resolve('better-sqlite3/package.json'));
      await copyFile(join(dependency, 'build', 'Release', 'better_sqlite3.node'), join(packageDir, 'fixture.node'));
      const options = { timeout: 30_000 };
      const runHost = promisify(execFile);
      await runHost('tar', ['-czf', 'package.tgz', 'package'], { ...options, cwd: artifactRoot });
      const preload = process.execArgv.filter((arg) => arg.startsWith('--import='));
      const childArgs = [...preload, thisFile, '--exercise-stage', parent];
      await runHost(process.execPath, [...childArgs, 'pin', artifactRoot], options);
      const retired = await readdir(parent);
      assert.equal(retired.length, 1);
      assert.match(retired[0], /^\.native-retired-.+-\.builtin-/);
      assert.equal((await lstat(join(parent, retired[0]))).isDirectory(), true);
      await mkdir(join(parent, 'unrelated'));
      await runHost(process.execPath, [...childArgs, 'reap', artifactRoot], options);
      assert.deepEqual(await readdir(parent), ['unrelated']);
    },
  );
}
