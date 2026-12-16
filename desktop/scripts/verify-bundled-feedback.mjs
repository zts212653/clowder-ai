import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const AGENT_RECEIPT = 'bundled-agent-archive-inputs.json';
const FEATURE_RECEIPT = 'bundled-feature-archive-inputs.json';
const PUBLIC_FEEDBACK = { pluginId: 'official.feedback', packageName: '@clowder-ai/feedback' };
const CATALOG_ID = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/u;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const EXPECTED_AGENTS = 7;
const EXPECTED_FEATURES = 6;
const EXPECTED_PACKAGES = EXPECTED_AGENTS + EXPECTED_FEATURES;

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
};

const isDirectory = (target) => fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory();
const isFile = (target) => fs.lstatSync(target, { throwIfNoEntry: false })?.isFile();

const digest = (bytes, algorithm, encoding) => createHash(algorithm).update(bytes).digest(encoding);
const sri = (bytes) => `sha512-${digest(bytes, 'sha512', 'base64')}`;
const matches = (row, expected) => row?.pluginId === expected.pluginId && row?.packageName === expected.packageName;
const isFeedback = (row) => matches(row, PUBLIC_FEEDBACK);

/** Tracked source receipts are the origin of the bytes/SRI baked into a deployment. */
function readSourcePackages(sourceRoot, fail) {
  const pluginRoot = path.join(sourceRoot, 'packages/api/src/domains/plugin');
  const agentReceipt = readJson(path.join(pluginRoot, AGENT_RECEIPT));
  const featureReceipt = readJson(path.join(pluginRoot, FEATURE_RECEIPT));
  if (!Array.isArray(agentReceipt?.packages)) {
    fail(`missing or invalid source agent receipt: ${AGENT_RECEIPT}`);
    return undefined;
  }
  if (!Array.isArray(featureReceipt?.packages)) {
    fail(`missing or invalid source feature receipt: ${FEATURE_RECEIPT}`);
    return undefined;
  }
  if (agentReceipt.packages.length !== EXPECTED_AGENTS)
    fail(`source agent receipt must contain ${EXPECTED_AGENTS} packages; found ${agentReceipt.packages.length}`);
  if (featureReceipt.packages.length !== EXPECTED_FEATURES)
    fail(`source feature receipt must contain ${EXPECTED_FEATURES} packages; found ${featureReceipt.packages.length}`);

  const feedback = featureReceipt.packages.filter(isFeedback);
  if (feedback.length !== 1)
    fail(`source feature receipt must contain exactly one public feedback package; found ${feedback.length}`);
  return {
    agents: agentReceipt.packages,
    features: featureReceipt.packages,
    feedback: feedback.length === 1 ? feedback[0] : undefined,
  };
}

function verifyIndexRow({ apiRoot, bundledRoot, index, row, fail }) {
  if (!CATALOG_ID.test(row.pluginId ?? '') || !VERSION.test(row.version ?? '')) {
    fail(`invalid package identity: ${row.pluginId}@${row.version}`);
    return;
  }
  const entry = index[row.pluginId];
  if (!entry || typeof entry !== 'object') {
    fail(`missing bundled package index entry: ${row.pluginId}`);
    return;
  }
  if (entry.catalogId !== row.pluginId) fail(`index catalogId mismatch: ${row.pluginId}`);
  if (entry.pluginId !== row.pluginId) fail(`index pluginId mismatch: ${row.pluginId}`);
  if (entry.version !== row.version)
    fail(`index version mismatch for ${row.pluginId}: ${entry.version} != ${row.version}`);
  const archivePath = `${row.pluginId}/${row.version}/package.tgz`;
  if (entry.archivePath !== archivePath) fail(`index archivePath mismatch for ${row.pluginId}: ${entry.archivePath}`);
  if (entry.archiveUrl !== `builtin://${row.pluginId}/${row.version}`)
    fail(`index archiveUrl mismatch for ${row.pluginId}`);

  const archive = path.join(bundledRoot, archivePath);
  if (!isFile(archive)) {
    fail(`missing package archive: ${path.relative(apiRoot, archive)}`);
  } else {
    const bytes = fs.readFileSync(archive);
    if (bytes.length !== row.size) fail(`package size mismatch: ${path.relative(apiRoot, archive)}`);
    if (digest(bytes, 'sha256', 'hex') !== row.sha256)
      fail(`package SHA-256 mismatch: ${path.relative(apiRoot, archive)}`);
    const integrity = sri(bytes);
    if (integrity !== row.sri) fail(`package SRI mismatch: ${path.relative(apiRoot, archive)}`);
    if (entry.packageDigest !== integrity) fail(`index packageDigest mismatch: ${path.relative(apiRoot, archive)}`);
  }

  const manifestPath = path.join(bundledRoot, row.pluginId, row.version, 'manifest.json');
  if (!isFile(manifestPath)) {
    fail(`missing package manifest: ${path.relative(apiRoot, manifestPath)}`);
  } else {
    const manifest = readJson(manifestPath);
    if (!manifest || manifest.pluginId !== row.pluginId || manifest.version !== row.version)
      fail(`package manifest identity mismatch: ${path.relative(apiRoot, manifestPath)}`);
  }
}

/** Reject extra catalogues, stale versions and leftover .tgz files beside the expected set. */
function inspectBundledTree({ apiRoot, bundledRoot, expectedById, fail }) {
  if (!isDirectory(bundledRoot)) {
    fail(`missing bundled package directory: ${path.relative(apiRoot, bundledRoot)}`);
    return;
  }
  for (const entry of fs.readdirSync(bundledRoot, { withFileTypes: true })) {
    if (entry.name === 'index.json') {
      if (!entry.isFile()) fail('bundled package index.json is not a regular file');
      continue;
    }
    if (!entry.isDirectory()) {
      fail(`unexpected bundled package entry: ${entry.name}`);
      continue;
    }
    const row = expectedById.get(entry.name);
    if (!row) {
      fail(`unexpected bundled package directory: ${entry.name}`);
      continue;
    }
    const packageRoot = path.join(bundledRoot, entry.name);
    const children = fs.readdirSync(packageRoot, { withFileTypes: true });
    const versions = children.filter((child) => child.isDirectory()).map((child) => child.name);
    const loose = children.filter((child) => !child.isDirectory()).map((child) => child.name);
    if (loose.length > 0) fail(`unexpected files in bundled package ${entry.name}: ${loose.join(', ')}`);
    if (versions.length !== 1 || versions[0] !== row.version) {
      fail(
        `bundled package ${entry.name} must contain only version ${row.version}; ` +
          `found ${versions.join(', ') || 'none'}`,
      );
      continue;
    }
    const versionRoot = path.join(packageRoot, row.version);
    for (const file of fs.readdirSync(versionRoot, { withFileTypes: true })) {
      if (!file.isFile() || !['manifest.json', 'package.tgz'].includes(file.name))
        fail(`stale package entry: ${path.relative(apiRoot, path.join(versionRoot, file.name))}`);
    }
  }
}

function buildResult({ apiRoot, failures, agents = 0, features = 0, feedback }) {
  return {
    apiRoot,
    ok: failures.length === 0,
    packages: agents + features,
    agents,
    features,
    feedback: feedback?.pluginId ?? null,
    failures,
  };
}

/**
 * Verifies the packaged API entity against the tracked selection receipts:
 * exactly 7 Agent + 6 Feature packages, one public feedback archive,
 * no leftover source archives, and matching bytes/SRI.
 */
export function verifyBundledFeedback(apiRootArgument, { sourceRoot = repositoryRoot } = {}) {
  const failures = [];
  const fail = (message) => failures.push(message);
  const apiRoot = path.resolve(apiRootArgument ?? '');
  if (!apiRootArgument) fail('usage: verify-bundled-feedback.mjs <deployed-api-root>');
  if (!isDirectory(apiRoot)) fail(`deployed api root is not a directory: ${apiRoot}`);
  if (failures.length > 0) return buildResult({ apiRoot, failures });

  const distPluginRoot = path.join(apiRoot, 'dist/domains/plugin');
  const bundledRoot = path.join(distPluginRoot, 'bundled-packages');
  const index = readJson(path.join(bundledRoot, 'index.json'));
  const deployedAgents = readJson(path.join(distPluginRoot, AGENT_RECEIPT));
  const deployedFeatures = readJson(path.join(distPluginRoot, FEATURE_RECEIPT));

  // Deployed runtime uses only the built dist package set, never source residue.
  const deployedSourceRoot = path.join(apiRoot, 'src');
  for (const residue of [
    path.join(deployedSourceRoot, 'domains/plugin/bundled-packages'),
    path.join(deployedSourceRoot, 'domains/plugin/bundled-feature-archive-inputs.json'),
  ]) {
    if (fs.existsSync(residue)) fail(`legacy deployed source residue: ${path.relative(apiRoot, residue)}`);
  }

  if (!Array.isArray(deployedAgents?.packages)) fail(`missing deployed agent receipt: ${AGENT_RECEIPT}`);
  else if (deployedAgents.packages.length !== EXPECTED_AGENTS)
    fail(`deployed agent receipt must contain ${EXPECTED_AGENTS} packages; found ${deployedAgents.packages.length}`);
  if (!Array.isArray(deployedFeatures?.packages)) fail(`missing deployed feature receipt: ${FEATURE_RECEIPT}`);
  else if (deployedFeatures.packages.length !== EXPECTED_FEATURES)
    fail(
      `deployed feature receipt must contain ${EXPECTED_FEATURES} packages; ` +
        `found ${deployedFeatures.packages.length}`,
    );

  const selected = readSourcePackages(sourceRoot, fail);
  if (selected !== undefined) {
    if (Array.isArray(deployedAgents?.packages) && !isDeepStrictEqual(deployedAgents.packages, selected.agents))
      fail('deployed agent receipt differs from the source agent receipt');
    if (Array.isArray(deployedFeatures?.packages) && !isDeepStrictEqual(deployedFeatures.packages, selected.features))
      fail('deployed feature receipt differs from the selected source feature receipt');
  }

  if (!selected) return buildResult({ apiRoot, failures });
  const expectedRows = [...selected.agents, ...selected.features];
  const expectedById = new Map(expectedRows.map((row) => [row.pluginId, row]));
  if (expectedById.size !== expectedRows.length) fail('deployed selection contains a duplicate package identity');
  const feedback = expectedRows.filter(isFeedback);
  if (expectedRows.length !== EXPECTED_PACKAGES)
    fail(`expected ${EXPECTED_PACKAGES} bundled packages; found ${expectedRows.length}`);
  if (feedback.length !== 1) fail(`expected exactly one public feedback package; found ${feedback.length}`);

  if (!index || typeof index !== 'object' || Array.isArray(index)) {
    fail(`missing or invalid bundled package index: ${path.relative(apiRoot, path.join(bundledRoot, 'index.json'))}`);
  } else {
    for (const id of expectedById.keys()) {
      if (!Object.hasOwn(index, id)) fail(`missing bundled package: ${id}`);
    }
    for (const id of Object.keys(index)) {
      if (!expectedById.has(id)) fail(`unexpected bundled package: ${id}`);
    }
    for (const row of expectedRows) {
      if (typeof row.pluginId === 'string' && typeof row.version === 'string')
        verifyIndexRow({ apiRoot, bundledRoot, index, row, fail });
    }
  }
  inspectBundledTree({ apiRoot, bundledRoot, expectedById, fail });

  return buildResult({
    apiRoot,
    failures,
    agents: selected.agents.length,
    features: selected.features.length,
    feedback: feedback.length === 1 ? feedback[0] : undefined,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = verifyBundledFeedback(process.argv[2]);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, failures: [error instanceof Error ? error.message : String(error)] }, null, 2)}\n`,
    );
    process.exitCode = 1;
  }
}
