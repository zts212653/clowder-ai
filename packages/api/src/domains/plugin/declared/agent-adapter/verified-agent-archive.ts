import type { AgentAdapterEntry, AgentAdapterOperation } from '@clowder-ai/agent-contract';
import { BUNDLED_PACKAGE_ARCHIVES } from '../../bundled-package-index.js';
import { BUNDLED_AGENT_DEFINITIONS } from '../../bundled-plugin-definitions.js';
import type { PluginRuntimeAdmission } from '../../carrier/runtime-carrier.js';
import { compareOfficialPluginVersions } from '../../manager/official-catalog-provider.js';

type AgentArchiveRecord = Pick<
  PluginRuntimeAdmission['packageRecord'],
  'pluginId' | 'packageDigest' | 'version' | 'provenance'
>;
/** Admit an official continuation of a persisted legacy contribution. */
export function isVerifiedAgentArchive(
  {
    instance,
    packageRecord,
  }: {
    instance: Pick<PluginRuntimeAdmission['instance'], 'pluginId' | 'packageDigest'>;
    packageRecord: AgentArchiveRecord;
  },
  contribution: AgentAdapterEntry,
  legacyRef?: string,
): boolean {
  const source = packageRecord.provenance;
  if (
    source?.kind !== 'catalog' ||
    packageRecord.pluginId !== instance.pluginId ||
    packageRecord.packageDigest !== instance.packageDigest ||
    !('clientId' in contribution) ||
    (legacyRef !== undefined && !contribution.legacyRefs?.includes(legacyRef))
  ) {
    return false;
  }
  const definition = BUNDLED_AGENT_DEFINITIONS.find(
    ({ manifest, catalogId, producer }) =>
      manifest.pluginId === instance.pluginId &&
      source.catalogId === catalogId &&
      source.packageName === producer.packageName,
  );
  if (
    !definition?.producer.adapterDeclaration.adapters.some(
      ({ id, clientId, carriers, legacyRefs }) =>
        id === contribution.id &&
        clientId === contribution.clientId &&
        carriers.length === contribution.carriers.length &&
        contribution.carriers.every((carrier) => carriers.includes(carrier)) &&
        (legacyRef === undefined || legacyRefs?.includes(legacyRef)),
    )
  ) {
    return false;
  }
  const comparison = compareOfficialPluginVersions(packageRecord.version, definition.manifest.version);
  return comparison === 0
    ? BUNDLED_PACKAGE_ARCHIVES[definition.catalogId]?.packageDigest === packageRecord.packageDigest
    : comparison === 1;
}

export function handlesVerifiedNativeControl(
  packageRecord: AgentArchiveRecord,
  contribution: AgentAdapterEntry,
  operation: AgentAdapterOperation,
): boolean {
  if (!('nativeControls' in contribution) || !contribution.nativeControls) return false;
  const hasDeclaredHelper =
    'launchPlan' in contribution &&
    contribution.launchPlan?.some(
      ({ action: planAction, executable }) =>
        planAction === operation && executable.source === 'packageNode' && executable.nativeInput !== undefined,
    ) === true;
  return (
    (operation === 'fork' || operation === 'compact') &&
    hasDeclaredHelper &&
    isVerifiedAgentArchive({ instance: packageRecord, packageRecord }, contribution)
  );
}
