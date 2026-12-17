import assert from 'node:assert/strict';
import bundledInputs from '../../src/domains/plugin/bundled-agent-archive-inputs.json' with { type: 'json' };

export function officialAgentArchiveFixture(pluginId, contributionId) {
  const record = bundledInputs.packages.find((entry) => entry.pluginId === pluginId);
  assert.ok(record, `missing official Agent archive ${pluginId}`);
  const entry = record.adapterDeclaration.adapters.find(({ id }) => id === contributionId);
  assert.ok(entry, `missing official Agent contribution ${pluginId}/${contributionId}`);
  return {
    admission: {
      instance: {
        pluginId,
        pluginInstanceId: 'admitted-official-agent',
        packageDigest: record.sri,
        lifecycleState: 'installed',
        activationState: 'enabled',
        runtimeState: 'healthy',
        lifecycleRevision: 1,
      },
      packageRecord: {
        pluginId,
        packageDigest: record.sri,
        version: record.version,
        packageState: 'installed',
        contractVersion: record.manifest.contractVersion,
        manifest: record.manifest,
        provenance: { kind: 'catalog', catalogId: pluginId, packageName: record.packageName },
      },
    },
    declaration: { ...entry, protocolVersion: record.adapterDeclaration.protocolVersion },
  };
}
