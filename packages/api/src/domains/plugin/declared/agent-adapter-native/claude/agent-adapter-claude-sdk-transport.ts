import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import type { ResolveAgentAdapterV2Transport } from '../../agent-adapter/agent-adapter-access.js';
import { isVerifiedAgentArchive } from '../../agent-adapter/verified-agent-archive.js';
import { grantClaudeLocalSessions } from './agent-adapter-claude-v2-import.js';
import { claudeV2CanaryRoleRef } from './agent-adapter-claude-v2-process.js';

export const claudeV2CatalogRef = Object.freeze({
  pluginId: 'official.agent-claude-code',
  contributionId: 'claude-sdk',
});

function rejected(reason: string): never {
  throw new HostProviderLaunchRejected(`Claude SDK adapter: ${reason}`);
}

/** Provide the remaining Claude SDK history and session metadata. */
export function createClaudeSdkTransport(): ResolveAgentAdapterV2Transport {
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
        case 'listLocalSessions':
        case 'inspectLocalSession':
          if (context?.action !== action || !context.roleId) rejected('local history is outside the selected member');
          return invokeModule(action, params, signal, {
            localSessions: grantClaudeLocalSessions(context.roleId, context.localSession),
          });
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
