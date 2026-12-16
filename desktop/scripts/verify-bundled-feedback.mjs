import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const AGENT_RECEIPT = 'bundled-agent-archive-inputs.json';
const FEATURE_RECEIPT = 'bundled-feature-archive-inputs.json';
const PUBLIC_FEEDBACK = { pluginId: 'official.feedback', packageName: '@clowder-ai/feedback' };
const INTERN_FEEDBACK = { pluginId: 'official.feedback-intern', packageName: '@clowder-ai/feedback-intern' };
const RSI_PACKAGE = /^(?:official\.rsi(?:-|$)|@clowder-ai\/rsi(?:-|$))/u;
const CATALOG_ID = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/u;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const EXPECTED_AGENTS = 8;
const EXPECTED_FEATURES = 7;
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
const isPublicFeedback = (row) => matches(row, PUBLIC_FEEDBACK);
const isInternFeedback = (row) => matches(row, INTERN_FEEDBACK);
const isFeedback = (row) => isPublicFeedback(row) || isInternFeedback(row);
const isRsi = (row) => RSI_PACKAGE.test(row?.pluginId ?? '') || RSI_PACKAGE.test(row?.packageName ?? '');
const normalizeVariant = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase();

/** Mirror the compiled selector: variant overrides change only the first-install default. */
function applyVariantDefaults(row, variant, fail) {
  if (row?.defaultEnabled !== undefined && typeof row.defaultEnabled !== 'boolean')
    fail(`source feature ${row?.pluginId ?? 'unknown'} has an invalid defaultEnabled flag`);
  const overrides = row?.defaultEnabledByVariant;
  if (overrides === undefined) return row;
  if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
    fail(`source feature ${row?.pluginId ?? 'unknown'} has invalid defaultEnabledByVariant metadata`);
    return row;
  }
  for (const [name, value] of Object.entries(overrides)) {
    if ((name !== 'public' && name !== 'intern') || typeof value !== 'boolean')
      fail(`source feature ${row?.pluginId ?? 'unknown'} has an invalid defaultEnabledByVariant entry`);
  }
  const override = overrides[variant];
  return typeof override === 'boolean' ? { ...row, defaultEnabled: override } : row;
}

/** The intern build swaps only the single public feedback receipt; shared features stay put. */
function selectFeedbackVariant(featureReceipt, variant, fail) {
  const packages = featureReceipt.packages;
  const intern = featureReceipt.feedbackIntern;
  if (packages.length !== EXPECTED_FEATURES)
    fail(
      `source feature receipt must contain ${EXPECTED_FEATURES} packages before intern selection; ` +
        `found ${packages.length}`,
    );
  if (packages.some(isInternFeedback)) fail('source feature packages already embed the intern feedback package');
  const publicFeedback = packages.filter(isPublicFeedback);
  if (publicFeedback.length !== 1)
    fail(`source feature receipt must contain exactly one public feedback package; found ${publicFeedback.length}`);
  if (!matches(intern, INTERN_FEEDBACK)) fail('source feedbackIntern receipt has an unexpected package identity');
  if (variant === 'public') return packages.map((row) => applyVariantDefaults(row, variant, fail));
  if (publicFeedback.length !== 1 || !matches(intern, INTERN_FEEDBACK)) return undefined;
  return packages.map((row) => applyVariantDefaults(row === publicFeedback[0] ? intern : row, variant, fail));
}

/** Tracked source receipts are the origin of the bytes/SRI baked into a deployment. */
function selectSourcePackages(sourceRoot, variant, fail) {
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
  if (agentReceipt.packages.some(isRsi)) fail('source agent receipt contains an RSI package');

  const features = selectFeedbackVariant(featureReceipt, variant, fail);
  if (features === undefined) return undefined;
  if (features.length !== EXPECTED_FEATURES)
    fail(`source feature selection must contain ${EXPECTED_FEATURES} packages; found ${features.length}`);

  const feedback = features.filter(isFeedback);
  const wanted = variant === 'intern' ? INTERN_FEEDBACK : PUBLIC_FEEDBACK;
  const unwanted = variant === 'intern' ? PUBLIC_FEEDBACK : INTERN_FEEDBACK;
  if (feedback.length !== 1)
    fail(`source feature selection must contain exactly one feedback package; found ${feedback.length}`);
  if (feedback.length === 1 && !matches(feedback[0], wanted))
    fail(`source feature selection does not contain the ${variant} feedback package`);
  if (features.some((row) => matches(row, unwanted)))
    fail(`source feature selection contains the ${variant === 'intern' ? 'public' : 'intern'} feedback package`);
  if (features.some(isRsi)) fail('source feature selection contains an RSI package');
  return { agents: agentReceipt.packages, features, feedback: feedback.length === 1 ? feedback[0] : undefined };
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

/** Reject extra catalogues, stale versions and leftover .tgz files beside the selected set. */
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

function buildResult({ apiRoot, variant, failures, agents = 0, features = 0, feedback }) {
  return {
    apiRoot,
    variant,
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
 * exactly 8 Agent + 7 Feature packages, one feedback archive for the requested
 * variant, no RSI, no legacy source archives, and matching bytes/SRI.
 */
export function verifyBundledFeedback(apiRootArgument, variantArgument, { sourceRoot = repositoryRoot } = {}) {
  const failures = [];
  const fail = (message) => failures.push(message);
  const variant = normalizeVariant(variantArgument);
  const apiRoot = path.resolve(apiRootArgument ?? '');
  if (!apiRootArgument) fail('usage: verify-bundled-feedback.mjs <deployed-api-root> <public|intern>');
  if (variant !== 'public' && variant !== 'intern')
    fail(`variant must be exactly public or intern; received "${variantArgument ?? ''}"`);
  if (!isDirectory(apiRoot)) fail(`deployed api root is not a directory: ${apiRoot}`);
  if (failures.length > 0) return buildResult({ apiRoot, variant, failures });

  const distPluginRoot = path.join(apiRoot, 'dist/domains/plugin');
  const bundledRoot = path.join(distPluginRoot, 'bundled-packages');
  const index = readJson(path.join(bundledRoot, 'index.json'));
  const deployedAgents = readJson(path.join(distPluginRoot, AGENT_RECEIPT));
  const deployedFeatures = readJson(path.join(distPluginRoot, FEATURE_RECEIPT));

  // A pre-selection deployment shipped both tracked source archives under
  // api/src. Only the selected dist package set may exist in a deployment.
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
  else {
    if (deployedFeatures.feedbackIntern !== undefined)
      fail('deployed feature receipt still embeds feedbackIntern; rebuild the selected dist');
    if (deployedFeatures.packages.length !== EXPECTED_FEATURES)
      fail(
        `deployed feature receipt must contain ${EXPECTED_FEATURES} packages; ` +
          `found ${deployedFeatures.packages.length}`,
      );
  }

  const selected = selectSourcePackages(sourceRoot, variant, fail);
  if (selected !== undefined) {
    if (Array.isArray(deployedAgents?.packages) && !isDeepStrictEqual(deployedAgents.packages, selected.agents))
      fail('deployed agent receipt differs from the source agent receipt');
    if (Array.isArray(deployedFeatures?.packages) && !isDeepStrictEqual(deployedFeatures.packages, selected.features))
      fail('deployed feature receipt differs from the selected source feature receipt');
  }

  if (!selected) return buildResult({ apiRoot, variant, failures });
  const expectedRows = [...selected.agents, ...selected.features];
  const expectedById = new Map(expectedRows.map((row) => [row.pluginId, row]));
  if (expectedById.size !== expectedRows.length) fail('deployed selection contains a duplicate package identity');
  const feedback = expectedRows.filter(isFeedback);
  const wanted = variant === 'intern' ? INTERN_FEEDBACK : PUBLIC_FEEDBACK;
  const unwanted = variant === 'intern' ? PUBLIC_FEEDBACK : INTERN_FEEDBACK;
  if (expectedRows.length !== EXPECTED_PACKAGES)
    fail(`expected ${EXPECTED_PACKAGES} bundled packages; found ${expectedRows.length}`);
  if (feedback.length !== 1) fail(`expected exactly one feedback package; found ${feedback.length}`);
  else if (!matches(feedback[0], wanted))
    fail(`deployed feedback package is not the ${variant} variant: ${feedback[0].pluginId}`);
  if (expectedRows.some((row) => matches(row, unwanted)))
    fail(`deployed selection contains the ${variant === 'intern' ? 'public' : 'intern'} feedback package`);
  if (expectedRows.some(isRsi)) fail('deployed selection contains an RSI package');

  if (!index || typeof index !== 'object' || Array.isArray(index)) {
    fail(`missing or invalid bundled package index: ${path.relative(apiRoot, path.join(bundledRoot, 'index.json'))}`);
  } else {
    for (const id of expectedById.keys()) {
      if (!Object.hasOwn(index, id)) fail(`missing bundled package: ${id}`);
    }
    for (const id of Object.keys(index)) {
      if (!expectedById.has(id)) fail(`unexpected bundled package: ${id}`);
      if (RSI_PACKAGE.test(id)) fail(`RSI must not be bundled: ${id}`);
    }
    for (const row of expectedRows) {
      if (typeof row.pluginId === 'string' && typeof row.version === 'string')
        verifyIndexRow({ apiRoot, bundledRoot, index, row, fail });
    }
  }
  inspectBundledTree({ apiRoot, bundledRoot, expectedById, fail });

  return buildResult({
    apiRoot,
    variant,
    failures,
    agents: selected.agents.length,
    features: selected.features.length,
    feedback: feedback.length === 1 ? feedback[0] : undefined,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = verifyBundledFeedback(process.argv[2], process.argv[3]);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, failures: [error instanceof Error ? error.message : String(error)] }, null, 2)}\n`,
    );
    process.exitCode = 1;
  }
}
