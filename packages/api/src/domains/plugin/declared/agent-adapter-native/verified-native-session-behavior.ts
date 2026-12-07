import { BUNDLED_PACKAGE_ARCHIVES } from '../../bundled-package-index.js';
import { BUNDLED_AGENT_DEFINITIONS } from '../../bundled-plugin-definitions.js';
import type { PluginRuntimeAdmission } from '../../carrier/runtime-carrier.js';
import type { PluginPackageProvenance, PluginPackageRecord } from '../../host-inventory/types.js';
import {
  type AgentAdapterEntry,
  agentAdapterDeclaration,
  agentAdapterEntries,
} from '../agent-adapter/agent-adapter-contract.js';
import { isVerifiedAgentArchive } from '../agent-adapter/verified-agent-archive.js';

declare const officialNativeSession: unique symbol;
export type OfficialNativeSessionProof = { readonly [officialNativeSession]: true };

type NativeSessionCoordinates = {
  readonly pluginId: string;
  readonly contributionId: string;
  readonly packageDigest: string;
  readonly packageProvenance?: PluginPackageProvenance;
};

const verifiedSessions = new WeakMap<
  OfficialNativeSessionProof,
  NativeSessionCoordinates & { readonly pluginInstanceId: string }
>();

/** Mint Host-only evidence from the installed catalog record and the admitted Worker declaration. */
export function verifyOfficialNativeSession(
  {
    instance,
    packageRecord,
  }: Pick<PluginRuntimeAdmission, 'instance'> & {
    packageRecord: Pick<
      PluginPackageRecord,
      'pluginId' | 'packageDigest' | 'packageState' | 'version' | 'provenance' | 'manifest'
    >;
  },
  entry: AgentAdapterEntry,
): OfficialNativeSessionProof | undefined {
  if (
    instance.lifecycleState !== 'installed' ||
    packageRecord.packageState !== 'installed' ||
    packageRecord.manifest?.pluginId !== instance.pluginId ||
    packageRecord.manifest.version !== packageRecord.version ||
    !/^sha512-[A-Za-z0-9+/]{86}==$/.test(packageRecord.packageDigest) ||
    !isVerifiedAgentArchive({ instance, packageRecord }, entry)
  ) {
    return;
  }
  const signedDeclaration = BUNDLED_AGENT_DEFINITIONS.find(({ manifest }) => manifest.pluginId === instance.pluginId)
    ?.producer.adapterDeclaration;
  const contract = signedDeclaration
    ? agentAdapterEntries(agentAdapterDeclaration.parse(signedDeclaration)).find(({ id }) => id === entry.id)
    : undefined;
  const operations = new Set<string>(entry.operations);
  if (!contract?.operations.every((action) => operations.has(action))) {
    return;
  }
  const proof = Object.freeze({}) as OfficialNativeSessionProof;
  verifiedSessions.set(proof, {
    pluginId: instance.pluginId,
    contributionId: entry.id,
    packageDigest: instance.packageDigest,
    packageProvenance: packageRecord.provenance && { ...packageRecord.provenance },
    pluginInstanceId: instance.pluginInstanceId,
  });
  return proof;
}

/** A grant receives this proof privately. A changed instance, contribution or catalog cannot reuse it. */
export function matchesOfficialNativeSession(
  request: NativeSessionCoordinates & {
    readonly pluginInstanceId: string;
    readonly officialNativeSessionProof?: OfficialNativeSessionProof;
  },
): boolean {
  const source = request.packageProvenance;
  if (source?.kind !== 'catalog') return false;
  const admitted = request.officialNativeSessionProof && verifiedSessions.get(request.officialNativeSessionProof);
  if (admitted) {
    const admittedSource = admitted.packageProvenance;
    return (
      admitted.pluginId === request.pluginId &&
      admitted.pluginInstanceId === request.pluginInstanceId &&
      admitted.contributionId === request.contributionId &&
      admitted.packageDigest === request.packageDigest &&
      admittedSource?.kind === 'catalog' &&
      admittedSource.catalogId === source.catalogId &&
      admittedSource.packageName === source.packageName
    );
  }
  // Exact bundled fixtures and the existing in-process grant may check the shipped bytes directly.
  if (request.officialNativeSessionProof) return false;
  const archive = BUNDLED_PACKAGE_ARCHIVES[source.catalogId];
  if (archive?.pluginId !== request.pluginId || archive.packageDigest !== request.packageDigest) return false;
  return BUNDLED_AGENT_DEFINITIONS.some(
    ({ catalogId, producer }) =>
      catalogId === source.catalogId &&
      producer.packageName === source.packageName &&
      producer.adapterDeclaration.adapters.some(({ id }) => id === request.contributionId),
  );
}
