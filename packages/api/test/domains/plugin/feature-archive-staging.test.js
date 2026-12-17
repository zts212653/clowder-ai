import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { stringify } from 'yaml';
import { prepareInitialPluginInstallation } from '../../../dist/domains/plugin/manager/initial-plugin-installation.js';
import { tarArchive } from '../../../scripts/bundled-plugin-artifacts.mjs';
import { bundledBuildFixture } from '../../helpers/bundled-plugin-build-fixture.js';

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function featureFixture(index) {
  const pluginId = `test.feature-${index}`;
  const packageName = `@clowder-ai/fixture-feature-${index}`;
  const version = '1.0.0';
  const manifest = {
    pluginId,
    version,
    contractVersion: '0.4.0-candidate.0',
    name: `Feature fixture ${index}`,
    features: [{ id: 'fixture', name: 'Fixture', resources: [] }],
    runtime: { transport: 'builtin', entrypoint: 'dist/index.js' },
  };
  const files = {
    'plugin.yaml': stringify(manifest),
    'package.json': JSON.stringify({ name: packageName, version, dependencies: { 'fixture-dep': version } }),
    'dist/index.js': 'export default {};',
    'node_modules/fixture-dep/package.json': JSON.stringify({ name: 'fixture-dep', version }),
    'node_modules/fixture-dep/index.js': 'module.exports = {};',
  };
  const bytes = gzipSync(
    tarArchive(
      Object.entries(files).map(([path, data]) => ({
        name: `package/${path}`,
        bytes: Buffer.from(data),
      })),
    ),
  );
  const sri = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  const receipt = {
    pluginId,
    packageName,
    version,
    filename: `clowder-ai-fixture-feature-${index}-${version}.tgz`,
    size: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    sri,
    contentSri: sri,
    manifest,
    target: { platform: 'win32', arch: 'x64' },
  };
  return { receipt, bytes };
}

test('seven Agents and six staged features verify both digests and one public feedback before building thirteen archives', async (t) => {
  const source = new URL('../../../src/domains/plugin/', import.meta.url);
  const dist = new URL('../../../dist/domains/plugin/', import.meta.url);
  const fixture = await bundledBuildFixture(t);
  const stagedSource = join(fixture.root, 'src/domains/plugin');
  const agentInput = 'bundled-agent-archive-inputs.json';
  const featureInput = 'bundled-feature-archive-inputs.json';
  const agentReceipt = JSON.parse(await readFile(new URL(agentInput, source), 'utf8'));
  await cp(new URL('bundled-plugin-definitions.js', dist), join(fixture.pluginRoot, 'bundled-plugin-definitions.js'));
  await cp(new URL(agentInput, source), join(fixture.pluginRoot, agentInput));
  // Start with no staged feature inputs: the production build must reject this public release state.
  await writeFile(join(fixture.pluginRoot, featureInput), JSON.stringify({ packages: [] }));
  await writeFile(join(stagedSource, featureInput), JSON.stringify({ packages: [] }));
  const { packages: agents } = agentReceipt;
  for (const { pluginId, version } of agents) {
    const relative = `bundled-packages/${pluginId}/${version}`;
    await cp(new URL(relative, source), join(stagedSource, relative), { recursive: true });
  }
  const indexPath = join(fixture.pluginRoot, 'bundled-packages/index.json');
  const build = () => {
    const result = fixture.build();
    assert.equal(result.status, 0, result.stderr);
  };
  const bundled = async () => JSON.parse(await readFile(indexPath, 'utf8'));

  const missingFeatures = fixture.build();
  assert.notEqual(missingFeatures.status, 0);
  assert.match(missingFeatures.stderr, /bundled feature selection must contain exactly 6 packages/);
  assert.equal(await exists(indexPath), false, 'rejected build must not publish bundled artifacts');
  assert.deepEqual(JSON.parse(await readFile(join(stagedSource, featureInput), 'utf8')).packages, []);
  assert.deepEqual(JSON.parse(await readFile(join(fixture.pluginRoot, featureInput), 'utf8')).packages, []);
  assert.equal(agents.length, 7);

  // Use the real public release feature packages and their production receipts.
  const productionFeatureReceipts = JSON.parse(await readFile(new URL(featureInput, source), 'utf8'));
  const receipts = productionFeatureReceipts.packages;
  assert.equal(receipts.length, 6);
  assert.equal(
    receipts.filter(
      ({ pluginId, packageName }) => pluginId === 'official.feedback' && packageName === '@clowder-ai/feedback',
    ).length,
    1,
  );
  const features = await Promise.all(
    receipts.map(async (receipt) => ({
      receipt,
      bytes: await readFile(new URL(`bundled-packages/${receipt.pluginId}/${receipt.version}/package.tgz`, source)),
    })),
  );
  const incoming = join(fixture.root, 'incoming');
  await mkdir(incoming);
  for (const { receipt, bytes } of features) await writeFile(join(incoming, receipt.filename), bytes);

  const receiptPath = join(incoming, 'feature-archives.json');
  const writeReceipts = (packages) => writeFile(receiptPath, JSON.stringify({ packages }));
  const stage = () =>
    spawnSync(
      process.execPath,
      [join(fixture.root, 'scripts/stage-bundled-agent-archives.mjs'), incoming, '--features'],
      { windowsHide: true, encoding: 'utf8' },
    );
  const assertNoPartialStaging = async (attemptedReceipts) => {
    assert.deepEqual(JSON.parse(await readFile(join(stagedSource, featureInput), 'utf8')).packages, []);
    for (const { pluginId, version } of attemptedReceipts) {
      assert.equal(
        await exists(join(stagedSource, 'bundled-packages', pluginId, version)),
        false,
        `rejected staging must not write ${pluginId}`,
      );
    }
  };
  const realPluginIds = receipts.map(({ pluginId }) => pluginId);

  // Wrong count: fewer and more than six feature receipts.
  await writeReceipts(receipts.slice(0, 5));
  const tooFew = stage();
  assert.notEqual(tooFew.status, 0);
  assert.match(tooFew.stderr, /invalid feature archive count/);
  await assertNoPartialStaging(receipts);

  const extra = featureFixture('extra');
  await writeFile(join(incoming, extra.receipt.filename), extra.bytes);
  await writeReceipts([...receipts, extra.receipt]);
  const excess = stage();
  assert.notEqual(excess.status, 0);
  assert.match(excess.stderr, /invalid feature archive count/);
  await assertNoPartialStaging([...receipts, extra.receipt]);

  // Six valid feature packages without the public feedback identity must be rejected.
  const replacement = featureFixture('replacement');
  await writeFile(join(incoming, replacement.receipt.filename), replacement.bytes);
  const withoutFeedback = [replacement.receipt, ...receipts.filter(({ pluginId }) => pluginId !== 'official.feedback')];
  assert.equal(withoutFeedback.length, 6);
  assert.equal(
    withoutFeedback.some(({ pluginId }) => pluginId === 'official.feedback'),
    false,
  );
  await writeReceipts(withoutFeedback);
  const missingFeedback = stage();
  assert.notEqual(missingFeedback.status, 0);
  assert.match(missingFeedback.stderr, /feature packages must contain exactly one public feedback package/);
  await assertNoPartialStaging(withoutFeedback);

  // Tampered producer digests in receipts must be rejected before any staged writes.
  for (const [key, digest, message] of [
    ['sha256', '0'.repeat(64), /producer SHA-256/],
    ['sri', `sha512-${Buffer.alloc(64).toString('base64')}`, /producer SRI/],
  ]) {
    await writeReceipts([{ ...receipts[0], [key]: digest }, ...receipts.slice(1)]);
    const rejected = stage();
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, message);
    await assertNoPartialStaging(receipts);
  }

  // Tampered archive bytes with an unchanged receipt must also be rejected without partial writes.
  await writeFile(
    join(incoming, receipts[0].filename),
    Buffer.concat([features[0].bytes.subarray(0, -1), Buffer.from([features[0].bytes.at(-1) ^ 0xff])]),
  );
  await writeReceipts(receipts);
  const tamperedIncoming = stage();
  assert.notEqual(tamperedIncoming.status, 0);
  assert.match(tamperedIncoming.stderr, /producer SHA-256/);
  await assertNoPartialStaging(receipts);
  await writeFile(join(incoming, receipts[0].filename), features[0].bytes);

  await writeReceipts(receipts);
  const result = stage();
  assert.equal(result.status, 0, result.stderr);
  const stagedReceipts = JSON.parse(await readFile(join(stagedSource, featureInput), 'utf8'));
  assert.deepEqual(stagedReceipts.packages, receipts);
  for (const { receipt, bytes } of features) {
    const target = join(stagedSource, 'bundled-packages', receipt.pluginId, receipt.version, 'package.tgz');
    assert.equal(
      createHash('sha256')
        .update(await readFile(target))
        .digest('hex'),
      receipt.sha256,
    );
    assert.equal(await exists(target), true);
    assert.deepEqual(await readFile(target), bytes);
  }

  // TypeScript copies the staged source receipt into the distribution.
  await cp(join(stagedSource, featureInput), join(fixture.pluginRoot, featureInput));
  build();
  const index = await bundled();
  assert.equal(Object.keys(index).length, 13);
  assert.deepEqual(Object.keys(index).sort(), [...agents, ...receipts].map(({ pluginId }) => pluginId).sort());
  for (const { receipt, bytes } of features) {
    const entry = index[receipt.pluginId];
    assert.equal(entry.catalogId, receipt.pluginId);
    assert.equal(entry.pluginId, receipt.pluginId);
    assert.equal(entry.version, receipt.version);
    assert.equal(entry.archivePath, `${receipt.pluginId}/${receipt.version}/package.tgz`);
    assert.equal(entry.packageDigest, receipt.sri);
    assert.deepEqual(await readFile(join(fixture.pluginRoot, 'bundled-packages', entry.archivePath)), bytes);
  }
  const selections = [
    ...receipts.map(({ pluginId }) => ({ pluginId, enabled: true })),
    { pluginId: 'test.mac-only', enabled: true, platforms: ['darwin'] },
  ];
  for (const mode of ['source', 'windows-package']) {
    const installed = new Map();
    const installedFrom = { local: [], remote: [] };
    const enabled = [];
    const archiveEntries = Object.values(index).map((entry) => ({ ...entry, distribution: 'bundled' }));
    const bundled =
      mode === 'source'
        ? archiveEntries.filter(({ pluginId }) => agents.some((agent) => agent.pluginId === pluginId))
        : archiveEntries;
    const ready = await prepareInitialPluginInstallation({
      platform: 'win32',
      statePath: join(fixture.root, mode + '.json'),
      bundledDefaults: bundled,
      // Exercise the startup pool used by the Host, including optional discovery after local admission.
      priorityBundledIds: new Set(agents.map(({ pluginId }) => pluginId)),
      inventory: {
        read: {
          instances: {
            list: async (pluginId) => (installed.has(pluginId) ? [installed.get(pluginId)] : []),
            get: async (pluginId) => installed.get(pluginId),
          },
        },
      },
      loadSelection: async () => ({ schemaVersion: 1, plugins: selections }),
      catalog: {
        snapshot: async () => {
          assert.equal(mode, 'source', 'the packaged distribution must not need registry discovery');
          return {
            status: 'fresh',
            entries: receipts.map(({ pluginId }) => ({ ...index[pluginId], distribution: 'registry' })),
          };
        },
      },
      installer: {
        async installFromSnapshot(snapshot, id, release) {
          const entry = snapshot.entries.find((candidate) => candidate.catalogId === id);
          assert.equal(entry.version, release.version);
          const isLocal = entry.distribution === 'bundled';
          const receipt = receipts.find(({ pluginId }) => pluginId === entry.pluginId);
          const bytes = await readFile(
            isLocal
              ? join(fixture.pluginRoot, 'bundled-packages', entry.archivePath)
              : join(incoming, receipt.filename),
          );
          assert.equal(`sha512-${createHash('sha512').update(bytes).digest('base64')}`, release.packageDigest);
          installedFrom[isLocal ? 'local' : 'remote'].push(entry.pluginId);
          installed.set(entry.pluginId, {
            pluginInstanceId: entry.pluginId,
            lifecycleRevision: 1,
            lifecycleState: 'installed',
            configReadiness: 'ready',
            packageDigest: release.packageDigest,
          });
          return { pluginInstanceId: entry.pluginId };
        },
      },
      activate: async (id) => enabled.push(id),
      onFailure: (_id, error) => assert.fail(error),
    });
    await ready.activate();
    assert.equal(installedFrom.local.length, mode === 'source' ? 7 : 13);
    assert.equal(installedFrom.remote.length, mode === 'source' ? 6 : 0);
    assert.deepEqual(enabled.sort(), Object.keys(index).sort());
  }

  const [feature] = features;
  await writeFile(
    join(stagedSource, 'bundled-packages', feature.receipt.pluginId, feature.receipt.version, 'package.tgz'),
    Buffer.concat([feature.bytes.subarray(0, -1), Buffer.from([feature.bytes.at(-1) ^ 0xff])]),
  );
  const tampered = fixture.build();
  assert.notEqual(tampered.status, 0);
  assert.match(tampered.stderr, /prebuilt archive SHA256 drift/);
});
