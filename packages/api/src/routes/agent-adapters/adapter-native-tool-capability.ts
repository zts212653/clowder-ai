import type { CatAdapterNativeToolCapability } from '@cat-cafe/shared';
import { agentAdapterEntries } from '@clowder-ai/agent-contract';
import type { createAgentAdapterV2Access } from '../../domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import { parsePluginAgentRef } from '../../domains/cats/services/agents/session-contract/plugin-agent-provider.js';
import { sessionImplementationKey } from '../../domains/cats/services/agents/session-contract/implementation-registry.js';

type CapabilityAdapters = Pick<
  ReturnType<typeof createAgentAdapterV2Access>,
  'list' | 'declaration' | 'detectWithBinding'
>;

/**
 * Read the same detect result the Agent access surface shows, plus the adapter's
 * declared client identity. Creation validation uses this instead of a
 * per-plugin branch: one installed, active declaration answers both surfaces.
 */
export function createAdapterNativeToolCapabilityReader(adapters: CapabilityAdapters) {
  return async (provider: string): Promise<CatAdapterNativeToolCapability | undefined> => {
    const ref = parsePluginAgentRef(provider);
    if (!ref) return undefined;
    const binding = (await adapters.list()).find((listed) => listed.ref === sessionImplementationKey(ref));
    if (!binding) return undefined;
    const declaration = adapters.declaration(binding.pluginInstanceId, binding.packageDigest);
    const entry = declaration && agentAdapterEntries(declaration).find(({ id }) => id === ref.contributionId);
    if (!entry) return undefined;
    const detection = await adapters
      .detectWithBinding(ref, { refresh: false })
      .catch(() => undefined);
    if (!detection) return undefined;
    const { status, onboardingEligible, requiresSetup, defaultCarrier, supportedCarriers, supportsNativeTool } =
      detection;
    const clientId = 'clientId' in entry ? entry.clientId : undefined;
    return {
      status,
      ...(onboardingEligible === undefined ? {} : { onboardingEligible }),
      ...(requiresSetup === undefined ? {} : { requiresSetup }),
      ...(defaultCarrier === undefined ? {} : { defaultCarrier }),
      ...(supportedCarriers === undefined ? {} : { supportedCarriers }),
      ...(supportsNativeTool === undefined ? {} : { supportsNativeTool }),
      ...(clientId === undefined ? {} : { clientId }),
    };
  };
}
