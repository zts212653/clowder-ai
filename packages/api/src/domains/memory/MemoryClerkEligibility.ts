import type { CatConfig } from '@cat-cafe/shared';
import { providerRequiresThreadWorkspace } from '../../config/account-resolver.js';
import { requiresAgyThreadWorkspace } from '../cats/services/agents/invocation/execution-workspace.js';
import type { AgentRegistry } from '../cats/services/agents/registry/AgentRegistry.js';
import { sessionImplementationKey } from '../cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../cats/services/agents/session-contract/registered-session-agent-service.js';
import { resolveRuntimeMemberSessionRef } from '../plugin/declared/agent-adapter-official-clients.js';

function currentRegisteredContext(service: RegisteredSessionAgentService, config: CatConfig) {
  const ref = resolveRuntimeMemberSessionRef(config);
  if (!ref || service.implementationKey !== sessionImplementationKey(ref)) return;
  const capability = service.contextCapability?.();
  if (capability) return capability;
  const context = service.registeredContextIdentity();
  if (context?.provider === config.clientId) return context;
}

/** Reads the registered implementation, not a cat-name/provider guess. Never starts a model. */
export function createMemoryClerkEligibility(deps: {
  agentRegistry: Pick<AgentRegistry, 'has' | 'get'>;
  getConfig: (catId: string) => CatConfig | undefined;
}): (catId: string) => boolean {
  return (catId) => {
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
      if (declaredClient && declaredClient !== config.clientId) return false;
      return !providerRequiresThreadWorkspace(config.clientId) && !requiresAgyThreadWorkspace(service);
    } catch {
      // An unavailable/refreshed implementation cannot consume a durable receipt.
      return false;
    }
  };
}
