import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';

import {
  FilesystemBuiltinPluginPackageMaterializer,
  publishPluginPackageArchive,
} from '../dist/domains/plugin/index.js';
import { installEnvironment } from '../dist/domains/plugin/manager/package-assets/builtin-package-materializer.js';

const execFileAsync = promisify(execFile);
const roots = [];

after(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function archivedPackage({
  dependencies = { zod: '4.4.3' },
  includeShrinkwrap = true,
  includeDependencyClosure = false,
  dependencyRegistry = 'https://registry.npmjs.org/',
  lockfileVersion = 3,
} = {}) {
  const sourceRoot = await mkdtemp(join(tmpdir(), 'cat-cafe-f202-builtin-source-'));
  roots.push(sourceRoot);
  const packageRoot = join(sourceRoot, 'package');
  await mkdir(join(packageRoot, 'dist'), { recursive: true });
  await writeFile(
    join(packageRoot, 'package.json'),
    `${JSON.stringify({
      name: '@clowder-ai/video-analysis',
      version: '0.1.0-alpha.0',
      type: 'module',
      dependencies,
    })}\n`,
  );
  if (includeShrinkwrap) {
    const packages = {
      '': {
        name: '@clowder-ai/video-analysis',
        version: '0.1.0-alpha.0',
        dependencies,
      },
    };
    for (const [name, version] of Object.entries(dependencies)) {
      packages[`node_modules/${name}`] = {
        version,
        resolved: `${dependencyRegistry}${name}/-/${name.split('/').at(-1)}-${version}.tgz`,
        integrity: `sha512-${Buffer.alloc(64, 3).toString('base64')}`,
      };
    }
    await writeFile(
      join(packageRoot, 'npm-shrinkwrap.json'),
      `${JSON.stringify({
        name: '@clowder-ai/video-analysis',
        version: '0.1.0-alpha.0',
        lockfileVersion,
        requires: true,
        packages,
      })}\n`,
    );
  }
  await writeFile(
    join(packageRoot, 'plugin.yaml'),
    [
      'pluginId: dev.clowder.video-analysis',
      'version: 0.1.0-alpha.0',
      'contractVersion: 0.1.0',
      'name: Video Analysis',
      'features:',
      '  - id: analyze-video',
      '    name: Analyze video',
      '    resources: []',
      '    capabilities: []',
      'runtime:',
      '  transport: builtin',
      '',
    ].join('\n'),
  );
  await writeFile(join(packageRoot, 'dist/mcp-entrypoint.js'), '// fixture\n');
  if (includeDependencyClosure) {
    await mkdir(join(packageRoot, 'node_modules', 'zod'), { recursive: true });
    await writeFile(join(packageRoot, 'node_modules', 'zod', 'package.json'), '{"version":"4.4.3"}\n');
  }
  const archivePath = join(sourceRoot, 'package.tgz');
  await execFileAsync('tar', ['czf', archivePath, '-C', sourceRoot, 'package']);
  const bytes = await readFile(archivePath);
  const digest = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  return { bytes, digest };
}

test('materializes a verified builtin package with a closed, script-free npm dependency install', async () => {
  const packagesRoot = await mkdtemp(join(tmpdir(), 'cat-cafe-f202-builtin-cache-'));
  roots.push(packagesRoot);
  const archive = await archivedPackage();
  await publishPluginPackageArchive(packagesRoot, archive.digest, archive.bytes);
  const installs = [];
  const materializer = new FilesystemBuiltinPluginPackageMaterializer({
    packagesRoot,
    installDependencies: async (input) => {
      installs.push(structuredClone(input));
      await mkdir(join(input.cwd, 'node_modules', 'zod'), { recursive: true });
      await writeFile(join(input.cwd, 'node_modules', 'zod', 'package.json'), '{"version":"4.4.3"}\n');
    },
  });

  const materialized = await materializer.resolve({
    pluginInstanceId: 'pi_video',
    pluginId: 'dev.clowder.video-analysis',
    packageDigest: archive.digest,
    packageName: '@clowder-ai/video-analysis',
    sourceKind: 'catalog',
  });

  assert.equal(installs.length, 1);
  assert.deepEqual(installs[0].dependencies, { zod: '4.4.3' });
  assert.equal(installs[0].env.HOME.startsWith(installs[0].cwd), true);
  assert.equal(installs[0].env.npm_config_ignore_scripts, 'true');
  assert.equal(installs[0].env.npm_config_registry, 'https://registry.npmjs.org/');
  assert.equal('NPM_TOKEN' in installs[0].env, false);
  assert.equal(JSON.parse(await readFile(join(installs[0].cwd, 'npm-shrinkwrap.json'), 'utf8')).lockfileVersion, 3);
  assert.deepEqual(JSON.parse(await readFile(join(installs[0].cwd, 'package.json'), 'utf8')).dependencies, {
    zod: '4.4.3',
  });
  assert.equal((await stat(join(materialized.rootDir, 'dist/mcp-entrypoint.js'))).isFile(), true);
  assert.equal(materialized.dependencyRoot, join(installs[0].cwd, 'node_modules'));
  assert.equal((await stat(join(materialized.dependencyRoot, 'zod', 'package.json'))).isFile(), true);
  await materialized.verifyIntegrity();

  const rootDir = materialized.rootDir;
  await materialized.release();
  await assert.rejects(stat(rootDir), (error) => error?.code === 'ENOENT');
});

test('registry-only dependency installs keep only the Windows runtime and proxy allowlist', () => {
  // Windows environment keys are case-insensitive and Node preserves their original casing,
  // so assertions must not depend on whether the host spells this as SystemRoot or SYSTEMROOT.
  const envValue = (env, name) => {
    const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    return key === undefined ? undefined : env[key];
  };
  const hasEnv = (env, name) => Object.keys(env).some((candidate) => candidate.toLowerCase() === name.toLowerCase());
  const names = ['SystemRoot', 'ComSpec', 'TEMP', 'TMP', 'HTTPS_PROXY', 'NPM_TOKEN', 'npm_config_registry'];
  const saved = new Map(names.map((name) => [name, process.env[name]]));
  try {
    process.env.SystemRoot = 'C:\\Windows';
    process.env.ComSpec = 'C:\\Windows\\System32\\cmd.exe';
    process.env.TEMP = 'C:\\Temp';
    process.env.TMP = 'C:\\Temp';
    process.env.HTTPS_PROXY = 'http://proxy.example:8080';
    process.env.NPM_TOKEN = 'host-secret';
    process.env.npm_config_registry = 'https://mirror.example/';

    const registryOnly = installEnvironment('/srv/plugin', true);
    assert.equal(envValue(registryOnly, 'SystemRoot'), 'C:\\Windows');
    assert.equal(envValue(registryOnly, 'ComSpec'), 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(envValue(registryOnly, 'TEMP'), 'C:\\Temp');
    assert.equal(envValue(registryOnly, 'TMP'), 'C:\\Temp');
    assert.equal(envValue(registryOnly, 'HTTPS_PROXY'), 'http://proxy.example:8080');
    assert.equal(envValue(registryOnly, 'npm_config_registry'), 'https://registry.npmjs.org/');
    assert.equal(hasEnv(registryOnly, 'NPM_TOKEN'), false);

    const ownerSource = installEnvironment('/srv/plugin', false);
    assert.equal(envValue(ownerSource, 'NPM_TOKEN'), 'host-secret');
    assert.equal(envValue(ownerSource, 'npm_config_registry'), 'https://mirror.example/');
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('rejects non-registry dependency specs before invoking npm', async () => {
  const packagesRoot = await mkdtemp(join(tmpdir(), 'cat-cafe-f202-builtin-reject-'));
  roots.push(packagesRoot);
  const archive = await archivedPackage({ dependencies: { unsafe: 'file:../outside' } });
  await publishPluginPackageArchive(packagesRoot, archive.digest, archive.bytes);
  let installs = 0;
  const materializer = new FilesystemBuiltinPluginPackageMaterializer({
    packagesRoot,
    installDependencies: async () => {
      installs += 1;
    },
  });

  await assert.rejects(
    materializer.resolve({
      pluginInstanceId: 'pi_video',
      pluginId: 'dev.clowder.video-analysis',
      packageDigest: archive.digest,
      packageName: '@clowder-ai/video-analysis',
      sourceKind: 'catalog',
    }),
    (error) => error?.code === 'UNSAFE_DEPENDENCY_SPEC',
  );
  assert.equal(installs, 0);
});

test('rejects a dependency-bearing runtime package without a publisher-owned shrinkwrap', async () => {
  const packagesRoot = await mkdtemp(join(tmpdir(), 'cat-cafe-f202-builtin-unlocked-'));
  roots.push(packagesRoot);
  const archive = await archivedPackage({ includeShrinkwrap: false });
  await publishPluginPackageArchive(packagesRoot, archive.digest, archive.bytes);
  let installs = 0;
  const materializer = new FilesystemBuiltinPluginPackageMaterializer({
    packagesRoot,
    installDependencies: async () => {
      installs += 1;
    },
  });

  await assert.rejects(
    materializer.resolve({
      pluginInstanceId: 'pi_video',
      pluginId: 'dev.clowder.video-analysis',
      packageDigest: archive.digest,
      packageName: '@clowder-ai/video-analysis',
      sourceKind: 'catalog',
    }),
    (error) => error?.code === 'DEPENDENCY_LOCK_REQUIRED',
  );
  assert.equal(installs, 0);
});

test('rejects shrinkwrap entries that leave the canonical npm registry boundary', async () => {
  const packagesRoot = await mkdtemp(join(tmpdir(), 'cat-cafe-f202-builtin-lock-origin-'));
  roots.push(packagesRoot);
  const archive = await archivedPackage({ dependencyRegistry: 'https://packages.example.invalid/' });
  await publishPluginPackageArchive(packagesRoot, archive.digest, archive.bytes);
  let installs = 0;
  const materializer = new FilesystemBuiltinPluginPackageMaterializer({
    packagesRoot,
    installDependencies: async () => {
      installs += 1;
    },
  });

  await assert.rejects(
    materializer.resolve({
      pluginInstanceId: 'pi_video',
      pluginId: 'dev.clowder.video-analysis',
      packageDigest: archive.digest,
      packageName: '@clowder-ai/video-analysis',
      sourceKind: 'catalog',
    }),
    (error) => error?.code === 'UNSAFE_DEPENDENCY_LOCK',
  );
  assert.equal(installs, 0);
});

test('rejects shrinkwrap entries whose host only prefixes the canonical registry hostname', async () => {
  const packagesRoot = await mkdtemp(join(tmpdir(), 'cat-cafe-f202-builtin-lock-spoof-'));
  roots.push(packagesRoot);
  const archive = await archivedPackage({ dependencyRegistry: 'https://registry.npmjs.org.evil.invalid/' });
  await publishPluginPackageArchive(packagesRoot, archive.digest, archive.bytes);
  let installs = 0;
  const materializer = new FilesystemBuiltinPluginPackageMaterializer({
    packagesRoot,
    installDependencies: async () => {
      installs += 1;
    },
  });

  await assert.rejects(
    materializer.resolve({
      pluginInstanceId: 'pi_video',
      pluginId: 'dev.clowder.video-analysis',
      packageDigest: archive.digest,
      packageName: '@clowder-ai/video-analysis',
      sourceKind: 'catalog',
    }),
    (error) => error?.code === 'UNSAFE_DEPENDENCY_LOCK',
  );
  assert.equal(installs, 0);
});

test('rejects lockfile v2 instead of accepting its second unvalidated dependency tree', async () => {
  const packagesRoot = await mkdtemp(join(tmpdir(), 'cat-cafe-f202-builtin-lock-v2-'));
  roots.push(packagesRoot);
  const archive = await archivedPackage({ lockfileVersion: 2 });
  await publishPluginPackageArchive(packagesRoot, archive.digest, archive.bytes);
  let installs = 0;
  const materializer = new FilesystemBuiltinPluginPackageMaterializer({
    packagesRoot,
    installDependencies: async () => {
      installs += 1;
    },
  });

  await assert.rejects(
    materializer.resolve({
      pluginInstanceId: 'pi_video',
      pluginId: 'dev.clowder.video-analysis',
      packageDigest: archive.digest,
      packageName: '@clowder-ai/video-analysis',
      sourceKind: 'catalog',
    }),
    (error) => error?.code === 'UNSAFE_DEPENDENCY_LOCK',
  );
  assert.equal(installs, 0);
});

test('uses an admitted shipped dependency closure instead of an accompanying shrinkwrap', async () => {
  const packagesRoot = await mkdtemp(join(tmpdir(), 'cat-cafe-f202-builtin-owner-closure-'));
  roots.push(packagesRoot);
  const archive = await archivedPackage({ includeShrinkwrap: true, includeDependencyClosure: true });
  await publishPluginPackageArchive(packagesRoot, archive.digest, archive.bytes);
  let installs = 0;
  const materializer = new FilesystemBuiltinPluginPackageMaterializer({
    packagesRoot,
    installDependencies: async () => {
      installs += 1;
    },
  });

  const materialized = await materializer.resolve({
    pluginInstanceId: 'pi_video',
    pluginId: 'dev.clowder.video-analysis',
    packageDigest: archive.digest,
    packageName: '@clowder-ai/video-analysis',
    sourceKind: 'local-archive',
    dependencyClosure: 'shipped',
  });

  assert.equal(installs, 0);
  assert.equal(materialized.dependencyRoot, join(materialized.rootDir, 'node_modules'));
  assert.equal((await stat(join(materialized.dependencyRoot, 'zod', 'package.json'))).isFile(), true);
  await materialized.release();
});

test('uses a Host-admitted bundled catalog dependency closure without registry installation', async () => {
  const packagesRoot = await mkdtemp(join(tmpdir(), 'cat-cafe-f202-builtin-bundled-closure-'));
  roots.push(packagesRoot);
  const archive = await archivedPackage({ includeShrinkwrap: false, includeDependencyClosure: true });
  await publishPluginPackageArchive(packagesRoot, archive.digest, archive.bytes);
  let installs = 0;
  const materializer = new FilesystemBuiltinPluginPackageMaterializer({
    packagesRoot,
    installDependencies: async () => {
      installs += 1;
    },
  });

  const materialized = await materializer.resolve({
    pluginInstanceId: 'pi_video',
    pluginId: 'dev.clowder.video-analysis',
    packageDigest: archive.digest,
    packageName: '@clowder-ai/video-analysis',
    sourceKind: 'catalog',
    dependencyClosure: 'shipped',
  });

  assert.equal(installs, 0);
  assert.equal(materialized.dependencyRoot, join(materialized.rootDir, 'node_modules'));
  assert.equal((await stat(join(materialized.dependencyRoot, 'zod', 'package.json'))).isFile(), true);
  await materialized.release();
});

test('allows an owner source to install a locked dependency closure from its configured mirror', async () => {
  const packagesRoot = await mkdtemp(join(tmpdir(), 'cat-cafe-f202-builtin-owner-mirror-'));
  roots.push(packagesRoot);
  const archive = await archivedPackage({ dependencyRegistry: 'https://packages.example.invalid/' });
  await publishPluginPackageArchive(packagesRoot, archive.digest, archive.bytes);
  const installs = [];
  const materializer = new FilesystemBuiltinPluginPackageMaterializer({
    packagesRoot,
    installDependencies: async (input) => {
      installs.push(structuredClone(input));
      await mkdir(join(input.cwd, 'node_modules', 'zod'), { recursive: true });
    },
  });

  const materialized = await materializer.resolve({
    pluginInstanceId: 'pi_video',
    pluginId: 'dev.clowder.video-analysis',
    packageDigest: archive.digest,
    packageName: '@clowder-ai/video-analysis',
    sourceKind: 'git',
  });

  assert.equal(installs.length, 1);
  assert.equal(installs[0].env.npm_config_registry, process.env.npm_config_registry);
  assert.equal(installs[0].env.npm_config_ignore_scripts, 'true');
  await materialized.release();
});

test('the real dependency installer runs an npm JS entrypoint with Node, preserving its locked ci contract', async () => {
  const packagesRoot = await mkdtemp(join(tmpdir(), 'cat-cafe-f330-npm entry-'));
  roots.push(packagesRoot);
  const cli = join(packagesRoot, 'npm-cli.cjs');
  // A CLI JavaScript file is deliberately not executable. It must be passed to
  // Node as argv, never handed to execFile as a launcher or interpreted by a shell.
  await writeFile(
    cli,
    `const fs = require('node:fs');
const path = require('node:path');
fs.mkdirSync(path.join(process.cwd(), 'node_modules/zod'), {recursive:true});
fs.writeFileSync(path.join(process.cwd(), 'node_modules/zod/package.json'), '{"version":"4.4.3"}');
fs.writeFileSync('.ci-invocation.json', JSON.stringify({
  args:process.argv.slice(2), ignoreScripts:process.env.npm_config_ignore_scripts,
  registry:process.env.npm_config_registry, cwd:process.cwd()
}));
`,
    { mode: 0o600 },
  );
  const archive = await archivedPackage();
  await publishPluginPackageArchive(packagesRoot, archive.digest, archive.bytes);
  const materializer = new FilesystemBuiltinPluginPackageMaterializer({ packagesRoot, npmBin: cli });
  const materialized = await materializer.resolve({
    pluginInstanceId: 'pi_npm_cli',
    pluginId: 'dev.clowder.video-analysis',
    packageDigest: archive.digest,
    packageName: '@clowder-ai/video-analysis',
    sourceKind: 'catalog',
  });
  try {
    const root = join(materialized.dependencyRoot, '..');
    const invocation = JSON.parse(await readFile(join(root, '.ci-invocation.json'), 'utf8'));
    assert.deepEqual(invocation.args, ['ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund']);
    assert.equal(invocation.ignoreScripts, 'true');
    assert.equal(invocation.registry, 'https://registry.npmjs.org/');
    assert.equal(await realpath(invocation.cwd), await realpath(root));
    assert.equal((await stat(join(materialized.dependencyRoot, 'zod/package.json'))).isFile(), true);
    await materialized.verifyIntegrity();
  } finally {
    await materialized.release();
  }
});
