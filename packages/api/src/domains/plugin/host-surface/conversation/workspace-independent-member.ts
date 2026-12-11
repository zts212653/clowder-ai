import type { CatConfig } from '@cat-cafe/shared';
import { providerRequiresThreadWorkspace } from '../../../../config/account-resolver.js';
import { requiresAgyThreadWorkspace } from '../../../cats/services/agents/invocation/execution-workspace.js';
import type { AgentRegistry } from '../../../cats/services/agents/registry/AgentRegistry.js';
import { sessionImplementationKey } from '../../../cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../../../cats/services/agents/session-contract/registered-session-agent-service.js';
import { resolveRuntimeMemberSessionRef } from '../../declared/agent-adapter-official-clients.js';

function currentRegisteredContext(service: RegisteredSessionAgentService, config: CatConfig) {
  const ref = resolveRuntimeMemberSessionRef(config);
  if (!ref || service.implementationKey !== sessionImplementationKey(ref)) return;
  const capability = service.contextCapability?.();
  if (capability) return capability;
  const context = service.registeredContextIdentity();
  if (context?.provider === config.clientId) return context;
}

/** A managed system thread is not a member workspace. Check the active registered implementation. */
export function createWorkspaceIndependentMemberEligibility(deps: {
  agentRegistry: Pick<AgentRegistry, 'has' | 'get'>;
  getConfig(catId: string): CatConfig | undefined;
}) {
  return (catId: string): boolean => {
    try {
      const config = deps.getConfig(catId);
      if (!config || !deps.agentRegistry.has(catId)) return false;
      const service = deps.agentRegistry.get(catId);
      const context =
        service instanceof RegisteredSessionAgentService
          ? currentRegisteredContext(service, config)
          : service.contextCapability?.();
      if (
        !context?.provider ||
        !context.carrier ||
        ['unknown', 'other'].includes(context.provider) ||
        ['unknown', 'other'].includes(context.carrier)
      )
        return false;
      const declaredClient = service.implementationSnapshot?.().clientId;
      return (
        (!declaredClient || declaredClient === config.clientId) &&
        !providerRequiresThreadWorkspace(config.clientId) &&
        !requiresAgyThreadWorkspace(service)
      );
    } catch {
      return false;
    }
  };
}
