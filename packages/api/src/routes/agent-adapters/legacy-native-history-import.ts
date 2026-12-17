import { realpath } from 'node:fs/promises';
import {
  codexGatewayCredentialVersion,
  codexGatewayLegacyProfile,
  resolveCodexLegacyHistoryScope,
} from '../../config/codex-execution-account.js';
import { resolveCodexV2Gateway } from '../../config/native-accounts/codex-gateway-session.js';
import type {
  captureImportedSessionBinding,
  ImportedSessionPreparation,
} from '../../domains/cats/services/agents/invocation/import-execution-boundary.js';
import type { LocalSessionMetadata } from '../../domains/cats/services/types.js';
import {
  type InspectHistorySnapshot,
  inspectedLegacyHistorySource,
  type LegacyHistorySource,
  prepareLegacyHistoryImport,
} from '../../domains/plugin/declared/agent-adapter/history/declared-history-snapshot.js';
import {
  codexAdapterRef,
  codexAppServerClientId,
  codexV2OAuthRoleRef as codexV2F322RoleRef,
  matchesRuntimeOfficialAgentCarrier,
  resolveTrustedExecutionCarrier,
  type TrustedExecutionCarrier,
} from '../../domains/plugin/declared/agent-adapter-official-clients.js';
import { pathsEqual } from '../../utils/project-path.js';

export { codexV2F322RoleRef };

type ImportedBinding = Awaited<ReturnType<typeof captureImportedSessionBinding>>;
type FrozenGateway = Pick<
  ImportedBinding,
  | 'catConfig'
  | 'executionAccount'
  | 'executionPreferences'
  | 'codexAccountLaunch'
  | 'resolvedAccount'
  | 'workspace'
  | 'projectRoot'
  | 'implementation'
> & { readonly hostExecutionBoundary?: ImportedBinding['hostExecutionBoundary'] };

/** Workspace and account coordinates are supplied by Host execution binding, including for the read-only preview. */
export function resolveCodexV2F322Gateway(binding: FrozenGateway, durableSessionId: string) {
  const {
    catConfig,
    workspace,
    projectRoot,
    executionAccount,
    executionPreferences,
    codexAccountLaunch,
    resolvedAccount,
    implementation,
  } = binding;
  const cwd = workspace.workingDirectory;
  const carrier = resolveTrustedExecutionCarrier({
    executionPreferences: binding.executionPreferences,
    catConfig: binding.catConfig,
    boundary: binding.hostExecutionBoundary,
  });
  if (
    !catConfig ||
    !carrier.ok ||
    !matchesRuntimeOfficialAgentCarrier(catConfig.agentProvider, codexAdapterRef, carrier.carrier, 'app_server') ||
    !implementation ||
    !matchesRuntimeOfficialAgentCarrier(implementation.key, codexAdapterRef, carrier.carrier, 'app_server') ||
    !cwd ||
    !resolvedAccount?.baseUrl ||
    !resolvedAccount.apiKey
  )
    throw new Error('Codex import has no admitted execution scope');
  return resolveCodexV2Gateway(
    {
      action: 'openSession',
      cwd,
      executionAccount,
      nativeLaunch: {
        catId: catConfig.id,
        descriptor: codexAccountLaunch,
        durableSessionId,
        projectRoot,
        credentialVersion: codexGatewayCredentialVersion(resolvedAccount.baseUrl, resolvedAccount.apiKey),
        workingDirectory: cwd,
        executionPreferences,
        reasoningEffortOverride: undefined,
        beforeProviderLaunch: undefined,
        unsupportedFeatures: Boolean(catConfig.cliConfigArgs?.length),
      },
    },
    executionPreferences?.model,
  );
}

export function isCodexAppServerHistoryImport(
  agentProvider: string | null | undefined,
  metadata: LocalSessionMetadata,
  carrier?: TrustedExecutionCarrier | string | null,
): boolean {
  const resolution =
    carrier !== null && typeof carrier === 'object'
      ? carrier
      : resolveTrustedExecutionCarrier(carrier === undefined || carrier === null ? {} : { boundary: { carrier } });
  const matches =
    metadata.clientId === codexAppServerClientId &&
    resolution.ok &&
    matchesRuntimeOfficialAgentCarrier(agentProvider, codexAdapterRef, resolution.carrier, 'app_server');
  if (Object.hasOwn(metadata, inspectedLegacyHistorySource) && !matches) {
    throw new Error('Codex App Server import role changed after inspection');
  }
  return matches;
}

/** Called by the owner-authorized bind route with the exact metadata selected during native inspection. */
export async function prepareCodexV2F322Import(
  binding: ImportedBinding,
  metadata: LocalSessionMetadata,
  readCurrentImplementation: () => ImportedBinding['implementation'],
  inspect: InspectHistorySnapshot,
): Promise<ImportedSessionPreparation> {
  const { catConfig, implementation, hostExecutionBoundary: boundary, executionAccount } = binding;
  const carrier = resolveTrustedExecutionCarrier({
    executionPreferences: binding.executionPreferences,
    catConfig: binding.catConfig,
    boundary: binding.hostExecutionBoundary,
  });
  if (!isCodexAppServerHistoryImport(catConfig?.agentProvider, metadata, carrier) || !catConfig) return boundary;
  const { sessionId } = metadata;
  const source = (metadata as LocalSessionMetadata & { [inspectedLegacyHistorySource]?: LegacyHistorySource })[
    inspectedLegacyHistorySource
  ];
  if (
    !source ||
    !carrier.ok ||
    !implementation ||
    !matchesRuntimeOfficialAgentCarrier(implementation.key, codexAdapterRef, carrier.carrier, 'app_server') ||
    !matchesRuntimeOfficialAgentCarrier(boundary.implementationKey, codexAdapterRef, carrier.carrier, 'app_server') ||
    !executionAccount ||
    boundary.accountRef !== executionAccount.accountRef
  )
    throw new Error('Codex import has no admitted execution scope');

  const gateway = resolveCodexV2F322Gateway(binding, sessionId);
  const cwd = await realpath(gateway.workingDirectory);
  if (!pathsEqual(await realpath(metadata.projectPath), cwd)) throw new Error('Codex import workspace changed');

  return {
    boundary,
    async prepareNativeHistory(record, assertOwner) {
      if (record.catId !== catConfig.id || record.cliSessionId !== sessionId)
        throw new Error('Codex import no longer owns the selected native session');
      const assertCurrent = async () => {
        await assertOwner();
        const current = readCurrentImplementation();
        if (current?.key !== implementation.key || current.generation !== implementation.generation)
          throw new Error('Codex import session adapter changed');
      };
      const ready =
        record.externalImport?.cliSessionId === sessionId &&
        record.externalImport.clientId === codexAppServerClientId &&
        pathsEqual(record.externalImport.projectPath, cwd);
      await prepareLegacyHistoryImport({
        sessionId,
        source,
        ready,
        assertOwner: assertCurrent,
        inspect,
        profile: codexGatewayLegacyProfile,
        readScope: () => resolveCodexLegacyHistoryScope(resolveCodexV2F322Gateway(binding, record.id)),
      });
    },
  };
}
