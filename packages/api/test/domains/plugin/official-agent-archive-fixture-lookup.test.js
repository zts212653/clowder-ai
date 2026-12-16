import assert from 'node:assert/strict';
import { test } from 'node:test';
import bundledInputs from '../../../src/domains/plugin/bundled-agent-archive-inputs.json' with { type: 'json' };
import {
  officialAgentArchiveFixture,
  resolveOfficialAgentContribution,
} from '../../helpers/official-agent-archive-fixture.js';

const groups = [
  {
    pluginId: 'official.agent-codex',
    canonicalId: 'codex',
    legacyContributionId: 'codex-app-server',
    legacyRef: 'plugin:official.agent-codex/codex-app-server',
    localRef: 'plugin:local.agent-codex-app-server-candidate/codex-app-server',
    carriers: ['app_server', 'cli'],
  },
  {
    pluginId: 'official.agent-claude-code',
    canonicalId: 'claude-code',
    legacyContributionId: 'claude-sdk',
    legacyRef: 'plugin:official.agent-claude-code/claude-sdk',
    localRef: 'plugin:local.agent-claude-code-sdk-candidate/claude-sdk',
    carriers: ['sdk', 'cli'],
  },
  {
    pluginId: 'official.agent-opencode',
    canonicalId: 'opencode',
    legacyContributionId: 'opencode-run-json',
    legacyRef: 'plugin:official.agent-opencode/opencode-run-json',
    localRef: 'plugin:local.agent-opencode-run-json-candidate/opencode-run-json',
    carriers: ['acp', 'cli'],
  },
];

test('official Agent archive fixture resolves real exact and complete legacyRefs metadata without forging declarations', () => {
  for (const group of groups) {
    const record = bundledInputs.packages.find(({ pluginId }) => pluginId === group.pluginId);
    assert.ok(record, group.pluginId);
    const realAdapter = record.adapterDeclaration.adapters.find(({ id }) => id === group.canonicalId);
    assert.ok(realAdapter, `${group.pluginId} canonical adapter`);
    assert.deepEqual([...realAdapter.carriers].sort(), [...group.carriers].sort());
    assert.ok(realAdapter.legacyRefs?.includes(group.legacyRef));
    assert.ok(realAdapter.legacyRefs?.includes(group.localRef));
    assert.equal(
      record.adapterDeclaration.adapters.filter(({ legacyRefs = [] }) => legacyRefs.includes(group.legacyRef)).length,
      1,
    );

    const exact = officialAgentArchiveFixture(group.pluginId, group.canonicalId);
    const legacy = officialAgentArchiveFixture(group.pluginId, group.legacyContributionId);
    assert.equal(exact.declaration.id, group.canonicalId);
    assert.equal(legacy.declaration.id, group.canonicalId);
    assert.deepEqual(legacy.declaration.legacyRefs, realAdapter.legacyRefs);
    assert.deepEqual(legacy.declaration.carriers, realAdapter.carriers);
    assert.deepEqual(legacy.declaration, exact.declaration);
    assert.deepEqual(legacy.admission.instance, {
      pluginId: group.pluginId,
      pluginInstanceId: 'admitted-official-agent',
      packageDigest: record.sri,
      lifecycleState: 'installed',
      activationState: 'enabled',
      runtimeState: 'healthy',
      lifecycleRevision: 1,
    });
    assert.deepEqual(legacy.admission.packageRecord, {
      pluginId: group.pluginId,
      packageDigest: record.sri,
      version: record.version,
      packageState: 'installed',
      contractVersion: record.manifest.contractVersion,
      manifest: record.manifest,
      provenance: { kind: 'catalog', catalogId: group.pluginId, packageName: record.packageName },
    });
    assert.deepEqual(legacy.admission, exact.admission);
  }
});

test('official Agent archive fixture rejects invalid, near and cross-plugin legacy lookups', () => {
  assert.throws(
    () => officialAgentArchiveFixture('official.agent-missing', 'codex'),
    /missing official Agent archive official\.agent-missing/,
  );
  for (const group of groups) {
    for (const contributionId of [group.legacyContributionId, group.canonicalId]) {
      assert.doesNotThrow(() => officialAgentArchiveFixture(group.pluginId, contributionId));
    }
    for (const contributionId of [
      'missing',
      `${group.legacyContributionId}-extra`,
      `x${group.legacyContributionId}`,
      group.legacyRef,
      `${group.legacyContributionId}/`,
      `${group.legacyContributionId} `,
      'Claude-SDK',
      'local.agent-codex-app-server-candidate/codex-app-server',
    ]) {
      assert.throws(
        () => officialAgentArchiveFixture(group.pluginId, contributionId),
        /missing official Agent contribution/,
        `${group.pluginId}/${contributionId}`,
      );
    }
  }
  for (const [pluginId, contributionId] of [
    ['official.agent-codex', 'claude-sdk'],
    ['official.agent-claude-code', 'opencode-run-json'],
    ['official.agent-opencode', 'codex-app-server'],
    ['official.agent-agy', 'codex-app-server'],
    ['official.agent-missing', 'claude-sdk'],
  ]) {
    assert.throws(
      () => officialAgentArchiveFixture(pluginId, contributionId),
      /missing official Agent (?:archive|contribution)/,
      `${pluginId}/${contributionId}`,
    );
  }
});

test('official Agent contribution lookup keeps exact priority and rejects ambiguous legacy metadata', () => {
  const exact = { id: 'canonical', carriers: ['cli'], legacyRefs: [] };
  const legacy = { id: 'other', carriers: ['sdk'], legacyRefs: ['plugin:official.fixture/canonical'] };
  assert.equal(
    resolveOfficialAgentContribution(
      { adapterDeclaration: { adapters: [legacy, exact] } },
      'official.fixture',
      'canonical',
    ),
    exact,
  );

  const first = { id: 'first', carriers: ['cli'], legacyRefs: ['plugin:official.fixture/old'] };
  const second = { id: 'second', carriers: ['cli'], legacyRefs: ['plugin:official.fixture/old'] };
  assert.throws(
    () =>
      resolveOfficialAgentContribution(
        { adapterDeclaration: { adapters: [first, second] } },
        'official.fixture',
        'old',
      ),
    /ambiguous official Agent contribution official\.fixture\/old/,
  );
  assert.equal(
    resolveOfficialAgentContribution(
      { adapterDeclaration: { adapters: [{ id: 'near', legacyRefs: ['plugin:other.fixture/old'] }] } },
      'official.fixture',
      'old',
    ),
    undefined,
  );
});
