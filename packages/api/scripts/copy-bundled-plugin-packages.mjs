import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateManifest } from '@clowder-ai/plugin-contract';
import { generateBundledPluginArtifacts } from './bundled-plugin-artifacts.mjs';

// The build generates bundled outputs from tracked source files and locked prebuilt archives.
assert.ok(
  process.argv.slice(2).every((arg) => ['--check', '--source'].includes(arg)),
  'usage: copy-bundled-plugin-packages.mjs [--check] [--source]',
);
// Prepare dev artifacts from TS before starting the watcher. Production uses
// the just-compiled producer after tsc; both write the same dist layout.
const fromSource = process.argv.includes('--source');
const check = process.argv.includes('--check');
const bundledDefinitions = await import(
  fromSource
    ? '../src/domains/plugin/bundled-plugin-definitions.ts'
    : '../dist/domains/plugin/bundled-plugin-definitions.js'
);
const { packageCapabilityRejection } = await import(
  fromSource
    ? '../src/domains/plugin/package-capability-admission.ts'
    : '../dist/domains/plugin/package-capability-admission.js'
);
const { preflightPluginArchive } = await import(
  fromSource
    ? '../src/domains/plugin/external-runtime/archive-preflight.ts'
    : '../dist/domains/plugin/external-runtime/archive-preflight.js'
);
const featureInputName = 'bundled-feature-archive-inputs.json';
const sourcePluginRoot = new URL('../src/domains/plugin/', import.meta.url);
const distPluginRoot = new URL('../dist/domains/plugin/', import.meta.url);
// Keep formatter discovery independent of the caller's working directory.
const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));
async function readJson(url) {
  try {
    return JSON.parse(await readFile(url, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
}
const sourceInputs = await readJson(new URL(featureInputName, sourcePluginRoot));
const distInputs = await readJson(new URL(featureInputName, distPluginRoot));
let definitions = bundledDefinitions.BUNDLED_PLUGIN_DEFINITIONS;
const hasFeedback = definitions.some(({ catalogId }) =>
  ['official.feedback', 'official.feedback-intern'].includes(catalogId),
);
if (hasFeedback) assert.ok(sourceInputs?.feedbackIntern, 'missing source feedback variant receipt');
const selectionInputs = sourceInputs?.feedbackIntern === undefined ? undefined : sourceInputs;
let selectedFeatureInputs;
if (selectionInputs !== undefined) {
  const { BUNDLED_AGENT_DEFINITIONS, createBundledFeatureDefinitions, selectBundledFeatureArchiveInputs } =
    bundledDefinitions;
  assert.equal(
    typeof selectBundledFeatureArchiveInputs,
    'function',
    'bundled definitions must expose the feedback selector',
  );
  assert.equal(
    typeof createBundledFeatureDefinitions,
    'function',
    'bundled definitions must expose feature definition creation',
  );
  assert.equal(BUNDLED_AGENT_DEFINITIONS.length, 8, 'exactly eight bundled agents required');
  selectedFeatureInputs = selectBundledFeatureArchiveInputs(selectionInputs, process.env.CLOWDER_FEEDBACK_VARIANT);
  assert.equal(selectedFeatureInputs.length, 7, 'bundled feature selection must contain exactly 7 packages');
  assert.equal(
    selectedFeatureInputs.filter(
      ({ pluginId, packageName }) =>
        /^official\.rsi(?:-|$)/u.test(pluginId) || /^@clowder-ai\/rsi(?:-|$)/u.test(packageName),
    ).length,
    0,
    'RSI is not part of the bundled feature selection',
  );
  assert.equal(
    selectedFeatureInputs.filter(
      ({ pluginId, packageName }) =>
        pluginId === 'official.feedback' ||
        pluginId === 'official.feedback-intern' ||
        packageName === '@clowder-ai/feedback' ||
        packageName === '@clowder-ai/feedback-intern',
    ).length,
    1,
    'bundled feature selection must contain exactly one feedback package',
  );
  definitions = [...BUNDLED_AGENT_DEFINITIONS, ...createBundledFeatureDefinitions(selectedFeatureInputs)];
}
for (const { catalogId, manifest, agentProvider, prebuilt } of definitions) {
  assert.equal(validateManifest(manifest).valid, true, `invalid ${catalogId} manifest`);
  if (prebuilt) continue; // checked when the verified archive is installed
  const packageRoot = fileURLToPath(
    new URL(`../src/domains/plugin/bundled-packages/${catalogId}/${manifest.version}/`, import.meta.url),
  );
  if (agentProvider !== undefined)
    assert.ok(
      Buffer.byteLength(`${JSON.stringify(agentProvider, null, 2)}\n`) <= 65536,
      'Agent provider declaration exceeds 64 KiB',
    );
  const rejection = packageCapabilityRejection(manifest, agentProvider, packageRoot);
  assert.equal(rejection, undefined, rejection);
}
// --check must reject a stale or unbaked selection without repairing it. Only a
// normal build writes the selected receipt beside the compiled definitions.
if (selectionInputs !== undefined && check) {
  assert.deepEqual(
    distInputs,
    { packages: selectedFeatureInputs },
    'bundled feature archive source/dist selection mismatch',
  );
}
const biomeBin = fileURLToPath(new URL('../../../node_modules/@biomejs/biome/bin/biome', import.meta.url));
function formatJsonBiome120(value, indent = 0) {
  const pad = ' '.repeat(indent);
  const childPad = ' '.repeat(indent + 2);
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    if (value.every((item) => item === null || typeof item !== 'object')) {
      const inline = `[${value.map((item) => JSON.stringify(item)).join(', ')}]`;
      if (indent + inline.length <= 120) return inline;
    }
    return `[\n${value.map((item) => `${childPad}${formatJsonBiome120(item, indent + 2)}`).join(',\n')}\n${pad}]`;
  }
  const keys = Object.keys(value);
  if (keys.length === 0) return '{}';
  const lines = keys.map((key) => {
    const prefix = `${childPad}${JSON.stringify(key)}: `;
    const entry = value[key];
    if (Array.isArray(entry) && entry.length > 0 && entry.every((item) => item === null || typeof item !== 'object')) {
      const inline = `[${entry.map((item) => JSON.stringify(item)).join(', ')}]`;
      if (prefix.length + inline.length <= 120) return `${prefix}${inline}`;
    }
    return `${prefix}${formatJsonBiome120(entry, indent + 2)}`;
  });
  return `{\n${lines.join(',\n')}\n${pad}}`;
}
const formatWithBiome = (source, stdinFilePath) => {
  try {
    return execFileSync(process.execPath, [biomeBin, 'format', `--stdin-file-path=${stdinFilePath}`], {
      input: source,
      encoding: 'utf8',
      cwd: repositoryRoot,
    });
  } catch (err) {
    // Sandboxed Windows desktops (0xC0000142 STATUS_DLL_INIT_FAILED) cannot launch the native biome.exe binary.
    if (process.platform === 'win32' && (err?.status === 3221225794 || err?.status === -1073741502)) {
      return `${formatJsonBiome120(JSON.parse(source))}\n`;
    }
    throw err;
  }
};
await generateBundledPluginArtifacts(new URL('../dist/domains/plugin/', import.meta.url), definitions, {
  sourceRoot: new URL('../src/domains/plugin/', import.meta.url),
  check,
  validatePrebuiltArchive: async (sourcePath, { manifest, producer }) => {
    if (!producer) {
      await preflightPluginArchive(sourcePath);
      return;
    }
    const agentReceipt = 'adapterDeclaration' in producer;
    const metadataPaths = ['package/plugin.yaml', 'package/package.json'];
    if (agentReceipt) metadataPaths.push('package/agent-adapter-v2.json');
    const runtimeDependencies = /^package\/node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/u;
    const files = await preflightPluginArchive(
      sourcePath,
      undefined,
      (path, isDirectory) =>
        metadataPaths.includes(path) || (!agentReceipt && !isDirectory && runtimeDependencies.test(path)),
    );
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const payloads = metadataPaths.map((path) => {
      const bytes = files.get(path);
      assert.ok(bytes, `${manifest.pluginId} is missing ${path}`);
      return decoder.decode(bytes);
    });
    const { parse } = await import('yaml');
    const [yaml, packageJson, declarationJson] = payloads;
    assert.deepEqual(parse(yaml), producer.manifest, `${manifest.pluginId} manifest differs from producer receipt`);
    const metadata = JSON.parse(packageJson);
    assert.equal(metadata.name, producer.packageName, `${manifest.pluginId} package name differs from receipt`);
    assert.equal(metadata.version, manifest.version, `${manifest.pluginId} package version differs from receipt`);
    if (agentReceipt) {
      assert.deepEqual(
        JSON.parse(declarationJson),
        producer.adapterDeclaration,
        `${manifest.pluginId} adapter declaration differs from producer receipt`,
      );
    } else {
      assert.equal(
        Object.keys(metadata.peerDependencies ?? {}).length,
        0,
        `${manifest.pluginId} declares runtime peers`,
      );
      for (const [name, version] of Object.entries({ ...metadata.optionalDependencies, ...metadata.dependencies })) {
        const dependency = files.get(`package/node_modules/${name}/package.json`);
        assert.ok(dependency, `${manifest.pluginId} does not ship dependency ${name}`);
        const installed = JSON.parse(decoder.decode(dependency));
        assert.equal(installed.name, name, `${manifest.pluginId} ships the wrong package at ${name}`);
        assert.equal(installed.version, version, `${manifest.pluginId} ships the wrong version of ${name}`);
      }
    }
  },
  formatManifest: (source) =>
    formatWithBiome(source, 'packages/api/src/domains/plugin/bundled-packages/plugin/manifest.json'),
});
if (selectionInputs !== undefined && !check) {
  const target = new URL(featureInputName, distPluginRoot);
  await mkdir(dirname(fileURLToPath(target)), { recursive: true });
  await writeFile(target, `${JSON.stringify({ packages: selectedFeatureInputs }, null, 2)}\n`);
}
