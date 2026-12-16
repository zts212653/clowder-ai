import assert from 'node:assert/strict';
import bundledInputs from '../../src/domains/plugin/bundled-agent-archive-inputs.json' with { type: 'json' };

export function officialAgentArchiveFixture(pluginId, contributionId) {
  const record = bundledInputs.packages.find((entry) => entry.pluginId === pluginId);
  assert.ok(record, `missing official Agent archive ${pluginId}`);
  const entry = resolveOfficialAgentContribution(record, pluginId, contributionId);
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

/**
 * Resolve an official contribution by exact id first. Only when no exact id exists,
 * accept a unique adapter in the same official archive whose legacyRefs contains
 * the complete `plugin:<pluginId>/<contributionId>` reference.
 */
export function resolveOfficialAgentContribution(record, pluginId, contributionId) {
  const adapters = record.adapterDeclaration.adapters;
  const exact = adapters.find(({ id }) => id === contributionId);
  if (exact) return exact;
  const legacyRef = `plugin:${pluginId}/${contributionId}`;
  const legacyMatches = adapters.filter(
    ({ legacyRefs }) => Array.isArray(legacyRefs) && legacyRefs.includes(legacyRef),
  );
  assert.ok(legacyMatches.length <= 1, `ambiguous official Agent contribution ${pluginId}/${contributionId}`);
  return legacyMatches[0];
}
