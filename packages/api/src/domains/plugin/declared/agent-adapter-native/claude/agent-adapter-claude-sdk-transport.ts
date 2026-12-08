import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import type { ResolveAgentAdapterV2Transport } from '../../agent-adapter/agent-adapter-access.js';
import { isVerifiedAgentArchive } from '../../agent-adapter/verified-agent-archive.js';
import { readClaudeCatalogConfiguration } from './agent-adapter-claude-catalog-settings.js';
import { inspectClaudeExecutable } from './agent-adapter-claude-executable.js';
import { grantClaudeLocalSessions } from './agent-adapter-claude-v2-import.js';
import { claudeV2CanaryRoleRef, withClaudeV2CatalogProcess } from './agent-adapter-claude-v2-process.js';

export const claudeV2CatalogRef = Object.freeze({
  pluginId: 'official.agent-claude-code',
  contributionId: 'claude-sdk',
});

function rejected(reason: string): never {
  throw new HostProviderLaunchRejected(`Claude SDK adapter: ${reason}`);
}

/** The package owns the SDK; the Host only vets the configured role and one native spawn. */
export function createClaudeSdkTransport(nativeProfile?: { owner: string }): ResolveAgentAdapterV2Transport {
  return (admission, declaration, invokeModule) => {
    if (!isVerifiedAgentArchive(admission, declaration, claudeV2CanaryRoleRef)) return;
    const transport: NonNullable<ReturnType<ResolveAgentAdapterV2Transport>> = async (
      action,
      params,
      signal,
      context,
    ) => {
      switch (action) {
        case 'describe':
          return invokeModule(action, { initialReadReceipt: true }, signal);
        case 'openSession':
          rejected('session requires an admitted launch plan');
        case 'startTurn':
          rejected('turn requires an admitted launch plan');
        case 'input':
          if (Array.isArray(params.images) && params.images.length)
            return { status: 'rejected', reason: 'invalid_input' };
          break;
        case 'detect':
          return invokeModule(action, params, signal, { inspect: inspectClaudeExecutable });
        case 'listLocalSessions':
        case 'inspectLocalSession':
          if (context?.action !== action || !context.roleId) rejected('local history is outside the selected member');
          return invokeModule(action, params, signal, {
            localSessions: grantClaudeLocalSessions(context.roleId, context.localSession),
          });
        case 'catalog': {
          if (context?.action !== 'catalog') rejected('catalog request is outside its authorized scope');
          const requestId = randomUUID();
          const workspace = await realpath(context.cwd);
          const configuration = await readClaudeCatalogConfiguration(workspace);
          return withClaudeV2CatalogProcess(context.command, requestId, signal, (openProcess, privateCwd) =>
            invokeModule(
              'catalog',
              {
                requestId,
                cwd: nativeProfile ? privateCwd : workspace,
                ...(typeof params.model === 'string' && { requestedModel: params.model }),
                ...configuration,
              },
              signal,
              { openProcess },
            ),
          );
        }
      }
      return invokeModule(action, params, signal);
    };
    return Object.assign(transport, {
      contextIdentity: { provider: 'anthropic', carrier: 'agent_sdk' } as const,
      sessionLifetime: 'turn' as const,
      windowsProviderHosts: true as const,
      acceptsNativeImages: true as const,
      negotiatesInitialReadReceipt: true as const,
      usesSessionInstructions: true as const,
    });
  };
}
