import type { CatCarrier } from '@cat-cafe/shared';
import { sessionImplementationKey } from '../../cats/services/agents/session-contract/implementation-registry.js';
import {
  officialFirstPartyPluginMetadata,
  resolveCanonicalFirstPartyPluginRef,
} from './agent-adapter-official-clients.js';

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
  const canonical = resolveCanonicalFirstPartyPluginRef(clientId, carrier);
  const previous = officialFirstPartyPluginMetadata(current?.agentProvider);
  if (requested === undefined && current?.clientId === clientId && current.carrier === carrier) return {};
  if (requested) {
    const selected = officialFirstPartyPluginMetadata(requested);
    if (!selected) return { provider: requested };
    if (selected.clientId !== clientId || !selected.memberCarriers.includes(carrier)) return { blocked: true };
    const key = sessionImplementationKey(selected.ref);
    const registered = previous === selected || isRegistered?.(key) !== false;
    return registered ? { provider: key } : { blocked: true };
  }
  if (requested === null && (!strict || !canonical)) return { provider: null };
  if (previous?.clientId === clientId && previous.memberCarriers.includes(carrier)) {
    return { provider: requested === null ? sessionImplementationKey(previous.ref) : undefined };
  }
  if (canonical) {
    const key = sessionImplementationKey(canonical);
    if (isRegistered?.(key)) return { provider: key };
    if (strict && isRegistered) return { provider: key, blocked: true };
  }
  return previous ? { provider: null } : {};
}
