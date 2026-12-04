import { realpath } from 'node:fs/promises';
import { codexGatewayCredentialVersion } from '../../../../../config/codex-execution-account.js';
import { pathsEqual } from '../../../../../utils/project-path.js';
import type {
  captureImportedSessionBinding,
  ImportedSessionPreparation,
} from '../../../../cats/services/agents/invocation/import-execution-boundary.js';
import type { LocalSessionMetadata } from '../../../../cats/services/types.js';
import { resolveCodexV2Gateway } from './agent-adapter-codex-v2-canary.js';
import { codexV2InspectedLegacyRollout, prepareCodexV2CustomImport } from './agent-adapter-codex-v2-import.js';

export const codexV2F322RoleRef = 'plugin:local.agent-codex-app-server-candidate/codex-app-server';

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
>;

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
  if (
    process.platform !== 'win32' ||
    catConfig?.agentProvider !== codexV2F322RoleRef ||
    implementation?.key !== codexV2F322RoleRef ||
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

/** Called by the owner-authorized bind route with the exact metadata selected during native inspection. */
export async function prepareCodexV2F322Import(
  binding: ImportedBinding,
  metadata: LocalSessionMetadata,
  readCurrentImplementation: () => ImportedBinding['implementation'],
): Promise<ImportedSessionPreparation> {
  const { catConfig, implementation, hostExecutionBoundary: boundary, executionAccount } = binding;
  if (process.platform !== 'win32' || metadata.clientId !== 'openai' || catConfig?.agentProvider !== codexV2F322RoleRef)
    return boundary;
  const { sessionId } = metadata;
  const source = (metadata as LocalSessionMetadata & { [codexV2InspectedLegacyRollout]?: string })[
    codexV2InspectedLegacyRollout
  ];
  if (
    !source ||
    implementation?.key !== codexV2F322RoleRef ||
    boundary.implementationKey !== codexV2F322RoleRef ||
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
        record.externalImport.clientId === 'openai' &&
        pathsEqual(record.externalImport.projectPath, cwd);
      await prepareCodexV2CustomImport({
        sessionId,
        source,
        ready,
        assertOwner: assertCurrent,
        readGateway: () => resolveCodexV2F322Gateway(binding, record.id),
      });
    },
  };
}
