import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { stringify } from 'yaml';
import { tarArchive } from '../../scripts/bundled-plugin-artifacts.mjs';

const api = process.env.CAT_CAFE_TEST_API_BUILD_ROOT ?? fileURLToPath(new URL('../..', import.meta.url));
const PRODUCTION_DEFINITIONS_MODULE = './production-definitions/bundled-plugin-definitions.js';

export async function copyBundledBuildDependencies(root, fromSource = false, options = {}) {
  const mode = fromSource ? 'src' : 'dist';
  const extension = fromSource ? 'ts' : 'js';
  const realDefinitionsDir = options.realDefinitionsDir ?? join(api, mode, 'domains/plugin');
  await mkdir(join(root, mode, 'domains/plugin'), { recursive: true });
  // The synthetic local selection below is the only artifact transform scope. The
  // real production definitions are copied from the same repository's src/dist and
  // receipts so full Agent/Feature catalog validation still runs without side effects.
  await writeFile(join(root, mode, 'domains/plugin/bundled-agent-archive-inputs.json'), '{"packages":[]}\n');
  const productionDefinitionsDir = join(root, mode, 'domains/plugin/production-definitions');
  await mkdir(productionDefinitionsDir, { recursive: true });
  for (const name of [
    `bundled-plugin-definitions.${extension}`,
    'bundled-agent-archive-inputs.json',
    'bundled-feature-archive-inputs.json',
  ]) {
    await cp(join(realDefinitionsDir, name), join(productionDefinitionsDir, name));
  }
  for (const name of ['bundled-plugin-definitions', 'package-capability-admission']) {
    await cp(
      join(api, mode, 'domains/plugin', `${name}.${extension}`),
      join(root, mode, 'domains/plugin', `${name}.${extension}`),
    );
  }
  await symlink(
    join(api, mode, 'domains/cats'),
    join(root, mode, 'domains/cats'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
}

/** Synthetic bundled plugin: Host ships no bundled package of its own, so the generic producer is exercised here. */
export const BUNDLED_FIXTURE_CATALOG_ID = 'bundled-fixture';
export const BUNDLED_FIXTURE_PLUGIN_ID = 'fixture.bundled-build';
export const BUNDLED_FIXTURE_ICON = 'fixture.svg';
const FIXTURE_VERSION = '1.0.0';
const FIXTURE_ENTRYPOINT = 'dist/plugin-entrypoint.js';
export const BUNDLED_FIXTURE_ICON_BYTES = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>\n');

function fixtureManifest(description) {
  // Already in validateManifest's normalized form, so input, archive and projection compare equal.
  return {
    pluginId: BUNDLED_FIXTURE_PLUGIN_ID,
    version: FIXTURE_VERSION,
    contractVersion: '0.3.3-candidate.1',
    name: 'Bundled build fixture',
    description,
    icon: { type: 'svg', src: `assets/${BUNDLED_FIXTURE_ICON}` },
    features: [{ id: 'fixture', name: 'Fixture', resources: [] }],
    runtime: { transport: 'builtin', entrypoint: FIXTURE_ENTRYPOINT },
  };
}

function definitionsSource(selection) {
  return `import { BUNDLED_FIXTURE_MANIFEST } from './bundled-fixture-manifest.js';
export {
  BUNDLED_AGENT_DEFINITIONS,
  BUNDLED_FEATURE_DEFINITIONS,
} from '${PRODUCTION_DEFINITIONS_MODULE}';

export const BUNDLED_PLUGIN_DEFINITIONS = [
  {
    catalogId: '${BUNDLED_FIXTURE_CATALOG_ID}',
    manifest: BUNDLED_FIXTURE_MANIFEST,
    ${selection}
  },
];
`;
}

export async function bundledBuildFixture(
  t,
  description = 'Bundled build fixture',
  fromSource = false,
  { prebuilt = false, realDefinitionsDir } = {},
) {
  const workspace = await mkdtemp(join(tmpdir(), 'bundled-build-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  // Preserve the native script's packages/api -> workspace dependency layout.
  const root = join(workspace, 'packages/api');
  const pluginRoot = join(root, 'dist/domains/plugin');
  await mkdir(pluginRoot, { recursive: true });
  await cp(join(api, 'scripts'), join(root, 'scripts'), { recursive: true });
  await symlink(
    join(api, 'node_modules'),
    join(root, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  await symlink(
    resolve(api, '../../node_modules'),
    join(workspace, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  await writeFile(join(root, 'package.json'), '{"type":"module"}\n');
  await copyBundledBuildDependencies(root, fromSource, { realDefinitionsDir });
  const version = FIXTURE_VERSION;
  const manifest = fixtureManifest(description);
  const manifestImport = `bundled-packages/${BUNDLED_FIXTURE_CATALOG_ID}/${version}/manifest.json`;
  const moduleRoot = fromSource ? join(root, 'src/domains/plugin') : pluginRoot;
  const extension = fromSource ? 'ts' : 'js';
  const producerPath = join(moduleRoot, `bundled-fixture-manifest.${extension}`);
  await mkdir(moduleRoot, { recursive: true });
  await writeFile(
    producerPath,
    `import { validateManifest } from '@clowder-ai/plugin-contract';
import manifestJson from './${manifestImport}' with { type: 'json' };

const validated = validateManifest(manifestJson);
if (!validated.valid) throw new TypeError('Bundled fixture manifest is invalid');
export const BUNDLED_FIXTURE_MANIFEST = validated.manifest;
`,
  );
  const definitionsPath = join(moduleRoot, `bundled-plugin-definitions.${extension}`);
  const externalRuntimeRoot = join(moduleRoot, 'external-runtime');
  await mkdir(externalRuntimeRoot, { recursive: true });
  for (const file of fromSource ? ['archive-preflight.ts', 'types.ts'] : ['archive-preflight.js', 'types.js']) {
    await cp(
      join(api, fromSource ? 'src/domains/plugin/external-runtime' : 'dist/domains/plugin/external-runtime', file),
      join(externalRuntimeRoot, file),
    );
  }
  const manifestPath = join(dirname(producerPath), manifestImport);
  const sourcePackage = join(root, 'src/domains/plugin/bundled-packages', BUNDLED_FIXTURE_CATALOG_ID, version);
  await mkdir(sourcePackage, { recursive: true });
  await mkdir(dirname(manifestPath), { recursive: true });
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(join(sourcePackage, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const assets = join(sourcePackage, 'assets');
  const writeDefinitions = (selection) => writeFile(definitionsPath, definitionsSource(selection));
  if (prebuilt) {
    // A frozen release: plugin.yaml, its declared icon and its entrypoint, admitted only by its exact SHA256.
    const archive = gzipSync(
      tarArchive([
        { name: 'package/plugin.yaml', bytes: Buffer.from(stringify(manifest)) },
        { name: `package/assets/${BUNDLED_FIXTURE_ICON}`, bytes: BUNDLED_FIXTURE_ICON_BYTES },
        { name: `package/${FIXTURE_ENTRYPOINT}`, bytes: Buffer.from('export const fixture = true;\n') },
      ]),
    );
    await writeFile(join(sourcePackage, 'package.tgz'), archive);
    await writeDefinitions(`prebuilt: { sha256: '${createHash('sha256').update(archive).digest('hex')}' },`);
  } else {
    await writeDefinitions(`files: ${JSON.stringify([`assets/${BUNDLED_FIXTURE_ICON}`, FIXTURE_ENTRYPOINT])},`);
    await mkdir(assets);
    await writeFile(join(assets, BUNDLED_FIXTURE_ICON), BUNDLED_FIXTURE_ICON_BYTES);
    const entrypoint = join(sourcePackage, FIXTURE_ENTRYPOINT);
    await mkdir(dirname(entrypoint), { recursive: true });
    await writeFile(entrypoint, 'export const fixture = true;\n');
  }
  return {
    root,
    assets,
    pluginRoot,
    producerPath,
    manifestPath,
    version,
    catalogId: BUNDLED_FIXTURE_CATALOG_ID,
    pluginId: BUNDLED_FIXTURE_PLUGIN_ID,
    iconPath: join(assets, BUNDLED_FIXTURE_ICON),
    sourceArchivePath: join(sourcePackage, 'package.tgz'),
    productionDefinitionsImport: PRODUCTION_DEFINITIONS_MODULE,
    replacePrebuiltArchive: async (bytes) => {
      assert.equal(prebuilt, true, 'only a prebuilt fixture has a frozen archive');
      await writeFile(join(sourcePackage, 'package.tgz'), bytes);
      await writeDefinitions(`prebuilt: { sha256: '${createHash('sha256').update(bytes).digest('hex')}' },`);
    },
    build: (...args) =>
      spawnSync(
        process.execPath,
        [
          ...(fromSource ? ['--import', new URL('../../node_modules/tsx/dist/loader.mjs', import.meta.url).href] : []),
          join(root, 'scripts/copy-bundled-plugin-packages.mjs'),
          ...(fromSource ? ['--source'] : []),
          ...args,
        ],
        {
          cwd: tmpdir(),
          encoding: 'utf8',
          windowsHide: true,
        },
      ),
  };
}
