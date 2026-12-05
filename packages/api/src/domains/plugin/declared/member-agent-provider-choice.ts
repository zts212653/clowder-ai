import type { CatCarrier } from '@cat-cafe/shared';
import { sessionImplementationKey } from '../../cats/services/agents/session-contract/implementation-registry.js';
import { parsePluginAgentRef } from '../../cats/services/agents/session-contract/plugin-agent-provider.js';
import { openCodeV2CanaryRole } from './agent-adapter-native/opencode-run-json-role.js';
import {
  agyAdapter,
  claudeV2CanaryPluginId,
  codexAdapter,
  codexV2CanaryPluginId,
  kimiAdapter,
} from './agent-adapter-official-clients.js';

const choices: readonly {
  clientId: string;
  carriers: readonly CatCarrier[];
  ref: { pluginId: string; contributionId: string };
  version: 1 | 2;
}[] = [
  {
    clientId: 'anthropic',
    carriers: ['cli'],
    ref: { pluginId: 'official.agent-claude-code', contributionId: 'claude-code' },
    version: 1,
  },
  {
    clientId: 'anthropic',
    carriers: ['sdk'],
    ref: { pluginId: claudeV2CanaryPluginId, contributionId: 'claude-sdk' },
    version: 2,
  },
  { clientId: 'openai', carriers: ['cli'], ref: codexAdapter, version: 1 },
  {
    clientId: 'openai',
    carriers: ['app_server'],
    ref: { pluginId: codexV2CanaryPluginId, contributionId: 'codex-app-server' },
    version: 2,
  },
  { clientId: 'google', carriers: ['cli', 'acp'], ref: agyAdapter, version: 1 },
  { clientId: 'kimi', carriers: ['cli', 'acp'], ref: kimiAdapter, version: 1 },
  { clientId: 'opencode', carriers: ['cli'], ref: openCodeV2CanaryRole, version: 2 },
  {
    clientId: 'opencode',
    carriers: ['acp'],
    ref: { pluginId: 'official.agent-opencode', contributionId: 'opencode' },
    version: 1,
  },
  { clientId: 'acp', carriers: ['acp'], ref: { pluginId: 'official.agent-dsh', contributionId: 'dsh' }, version: 1 },
];

export function officialV1MemberAdapter(pluginId: string) {
  return choices.find(({ ref, version }) => version === 1 && ref.pluginId === pluginId)?.ref;
}

const choiceFor = (provider: string | null | undefined) => {
  const ref = parsePluginAgentRef(provider);
  return (
    ref &&
    choices.find((choice) => choice.ref.pluginId === ref.pluginId && choice.ref.contributionId === ref.contributionId)
  );
};

/** Select the active default for the exact pair without disturbing an unrelated edit or generic ACP binding. */
export function resolveMemberAgentProvider(input: {
  clientId: string;
  carrier: CatCarrier;
  requested?: string | null;
  current?: { clientId?: string; carrier?: CatCarrier; agentProvider?: string | null };
  isRegistered?: (ref: string) => boolean;
  strict: boolean;
}): { provider?: string | null; blocked?: true } {
  const { clientId, carrier, requested, current, isRegistered, strict } = input;
  const canonical =
    clientId !== 'acp' && choices.find((choice) => choice.clientId === clientId && choice.carriers.includes(carrier));
  if (requested === undefined && current?.clientId === clientId && current.carrier === carrier) return {};
  if (requested) {
    const selected = canonical && choiceFor(requested);
    if (!selected) return { provider: requested };
    const registered = requested === current?.agentProvider || isRegistered?.(requested) !== false;
    return selected !== canonical || !registered ? { blocked: true } : { provider: requested };
  }
  if (requested === null && (!strict || !canonical)) return { provider: null };

  const previous = choiceFor(current?.agentProvider);
  if (previous?.clientId === clientId && previous.carriers.includes(carrier))
    return { provider: requested === null ? current?.agentProvider : undefined };
  if (canonical) {
    const key = sessionImplementationKey(canonical.ref);
    if (isRegistered?.(key)) return { provider: key };
    if (strict && isRegistered) return { provider: key, blocked: true };
  }
  return previous ? { provider: null } : {};
}
