import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const buildScript = fs.readFileSync(path.join(import.meta.dirname, 'scripts/build-desktop.ps1'), 'utf8');
const verifier = path.join(import.meta.dirname, 'scripts/verify-bundled-feedback.mjs');
const parameterBlock = buildScript.slice(buildScript.indexOf('param('), buildScript.indexOf('$ErrorActionPreference'));

const agents = [
  ['official.agent-a2a', '@clowder-ai/agent-a2a', '0.2.0-alpha.8'],
  ['official.agent-agy', '@clowder-ai/agent-agy', '0.2.0-alpha.20'],
  ['official.agent-claude-code', '@clowder-ai/agent-claude-code', '0.2.0-alpha.16'],
  ['official.agent-codeagent', '@clowder-ai/agent-codeagent', '0.2.0-alpha.6'],
  ['official.agent-codex', '@clowder-ai/agent-codex', '0.2.0-alpha.19'],
  ['official.agent-dsh', '@clowder-ai/agent-dsh', '0.2.0-alpha.16'],
  ['official.agent-kimi', '@clowder-ai/agent-kimi', '0.2.0-alpha.19'],
  ['official.agent-opencode', '@clowder-ai/agent-opencode', '0.2.0-alpha.14'],
];
const sharedFeatures = [
  ['dev.clowder.genoffice-docx', '@clowder-ai/genoffice-docx', '0.1.0-alpha.12'],
  ['official.github-operations', '@clowder-ai/github-operations', '0.1.0-alpha.51'],
  ['official.memory', '@clowder-ai/memory', '0.1.0-candidate.68'],
  ['official.quick-phrases', '@clowder-ai/quick-phrases', '0.1.1-alpha.3'],
  ['official.storage-governance', '@clowder-ai/storage-governance', '0.1.0-alpha.27'],
  ['official.paas-easter-egg', '@clowder-ai/paas-easter-egg', '0.1.0-alpha.5'],
];
const rsiFeature = ['official.rsi-lab-portal', '@clowder-ai/rsi-lab-portal', '1.0.0'];
const feedbackFeature = {
  public: ['official.feedback', '@clowder-ai/feedback', '0.1.1-alpha.2'],
  intern: ['official.feedback-intern', '@clowder-ai/feedback-intern', '0.1.0-alpha.1'],
};
const featureDefaults = {
  'official.github-operations': {
    defaultEnabled: true,
    defaultEnabledByVariant: { intern: false },
  },
};

function digest(bytes) {
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    sri: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
  };
}

function writePackage(packagesRoot, [pluginId, packageName, version]) {
  const bytes = Buffer.from(`${pluginId}@${version}`, 'utf8');
  const hashes = digest(bytes);
  const directory = path.join(packagesRoot, pluginId, version);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.tgz'), bytes);
  fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify({ pluginId, version }));
  return { pluginId, packageName, version, bytes, ...hashes };
}

function receiptRow({ pluginId, packageName, version, bytes, sha256, sri }) {
  return {
    packageName,
    pluginId,
    version,
    filename: `clowder-ai-${packageName.replace('@clowder-ai/', '')}-${version}.tgz`,
    sha256,
    sri,
    contentSri: sri,
    size: bytes.byteLength,
    manifest: { pluginId, version },
    target: { platform: 'win32', arch: 'x64' },
  };
}

function featureRow(row) {
  const defaults = featureDefaults[row.pluginId];
  return defaults ? { ...row, ...defaults } : row;
}

function projectVariant(row, variant) {
  const override = row.defaultEnabledByVariant?.[variant];
  return override === undefined ? row : { ...row, defaultEnabled: override };
}

function makeDeployment(t, { variant = 'public', feedback = [variant], features = sharedFeatures } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feedback-variant-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const api = path.join(root, 'api');
  const pluginRoot = path.join(api, 'dist', 'domains', 'plugin');
  const packagesRoot = path.join(pluginRoot, 'bundled-packages');
  fs.mkdirSync(packagesRoot, { recursive: true });
  const agentRows = agents.map((agent) => writePackage(packagesRoot, agent));
  const featureRows = [...feedback.map((name) => feedbackFeature[name]), ...features].map((feature) =>
    projectVariant(featureRow(receiptRow(writePackage(packagesRoot, feature))), variant),
  );
  const index = {};
  for (const row of [...agentRows, ...featureRows]) {
    index[row.pluginId] = {
      catalogId: row.pluginId,
      pluginId: row.pluginId,
      version: row.version,
      archiveUrl: `builtin://${row.pluginId}/${row.version}`,
      packageDigest: row.sri,
      archivePath: `${row.pluginId}/${row.version}/package.tgz`,
    };
  }
  fs.writeFileSync(path.join(packagesRoot, 'index.json'), JSON.stringify(index, null, 2));
  fs.writeFileSync(
    path.join(pluginRoot, 'bundled-agent-archive-inputs.json'),
    JSON.stringify({ packages: agentRows.map(receiptRow) }),
  );
  fs.writeFileSync(
    path.join(pluginRoot, 'bundled-feature-archive-inputs.json'),
    JSON.stringify({ packages: featureRows }),
  );
  // Give the CLI its own source receipts. Production always reads them relative to the script.
  const inputs = path.join(root, 'packages/api/src/domains/plugin');
  fs.mkdirSync(inputs, { recursive: true });
  fs.mkdirSync(path.join(root, 'desktop/scripts'), { recursive: true });
  fs.copyFileSync(verifier, path.join(root, 'desktop/scripts/verify-bundled-feedback.mjs'));
  fs.copyFileSync(
    path.join(pluginRoot, 'bundled-agent-archive-inputs.json'),
    path.join(inputs, 'bundled-agent-archive-inputs.json'),
  );
  const sourcePackage = (entry) => featureRow(receiptRow(writePackage(path.join(inputs, 'bundled-packages'), entry)));
  fs.writeFileSync(
    path.join(inputs, 'bundled-feature-archive-inputs.json'),
    JSON.stringify({
      packages: [feedbackFeature.public, ...sharedFeatures].map(sourcePackage),
      feedbackIntern: sourcePackage(feedbackFeature.intern),
    }),
  );
  return { root, api };
}

function runVerifier(api, variant) {
  return spawnSync(process.execPath, [path.join(api, '../desktop/scripts/verify-bundled-feedback.mjs'), api, variant], {
    encoding: 'utf8',
    windowsHide: true,
  });
}

test('build-desktop exposes a validated feedback variant whose default is public', () => {
  assert.match(parameterBlock, /\$FeedbackVariant/);
  assert.match(parameterBlock, /\$FeedbackVariant\s*=\s*['"]public['"]/i);
  assert.match(parameterBlock, /['"]public['"]/i);
  assert.match(parameterBlock, /['"]intern['"]/i);
});

test('build-desktop exports the selected feedback variant before the frozen runtime is produced', () => {
  const exportIndex = buildScript.search(/(?:\$env:)?CLOWDER_FEEDBACK_VARIANT\s*=/);
  assert.ok(exportIndex >= 0, 'build-desktop must pass CLOWDER_FEEDBACK_VARIANT to child build steps');
  const deployIndex = buildScript.indexOf('frozen-runtime-deploy.mjs');
  assert.ok(deployIndex > exportIndex, 'the variant must be selected before the frozen API/Web build');
});

test('build manifest records the effective feedback variant', () => {
  const manifest = buildScript.slice(
    buildScript.indexOf('$manifest = [ordered]@{'),
    buildScript.indexOf('$manifestPath ='),
  );
  assert.match(manifest, /feedbackVariant\s*=/);
});

for (const variant of ['public', 'intern']) {
  test(`verify-bundled-feedback accepts a ${variant} deployment with 8 agents and 7 features`, (t) => {
    const { api } = makeDeployment(t, { variant });
    const result = runVerifier(api, variant);
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });
}

test('verify-bundled-feedback rejects the other feedback variant', (t) => {
  const { api } = makeDeployment(t, { variant: 'public' });
  const result = runVerifier(api, 'intern');
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /feedback|variant|public|intern|mismatch/i);
});

test('verify-bundled-feedback rejects an intern deployment that ignored the default-enabled override', (t) => {
  const { api } = makeDeployment(t, { variant: 'intern' });
  const receiptPath = path.join(api, 'dist/domains/plugin/bundled-feature-archive-inputs.json');
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  const github = receipt.packages.find((row) => row.pluginId === 'official.github-operations');
  assert.equal(github.defaultEnabled, false);
  github.defaultEnabled = true;
  fs.writeFileSync(receiptPath, JSON.stringify(receipt));
  const result = runVerifier(api, 'intern');
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /feature receipt differs|default|intern/i);
});

test('verify-bundled-feedback rejects a deployment carrying both feedback packages', (t) => {
  const { api } = makeDeployment(t, { variant: 'public', feedback: ['public', 'intern'] });
  const result = runVerifier(api, 'public');
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /feedback|variant|15|count|exactly/i);
});

test('verify-bundled-feedback rejects an RSI package', (t) => {
  const { api } = makeDeployment(t, { variant: 'public', features: [rsiFeature, ...sharedFeatures.slice(0, 5)] });
  const result = runVerifier(api, 'public');
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /rsi/i);
});

test('verify-bundled-feedback rejects a deployment without the full 15-package set', (t) => {
  const { api } = makeDeployment(t, { variant: 'public', features: sharedFeatures.slice(0, 5) });
  const result = runVerifier(api, 'public');
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /15|7|count|package/i);
});
