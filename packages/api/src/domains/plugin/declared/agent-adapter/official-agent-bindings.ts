import {
  type SessionImplementationRef,
  sessionImplementationKey,
} from '../../../cats/services/agents/session-contract/implementation-registry.js';
import {
  parsePluginAgentRef,
  resolveMemberSessionRef,
  resolveSavedAgentProvider,
} from '../../../cats/services/agents/session-contract/plugin-agent-provider.js';

type PluginRef = Extract<SessionImplementationRef, { pluginId: string }>;
type OfficialContribution = {
  readonly id: string;
  readonly clientId: string;
  readonly carriers: readonly string[];
  readonly legacyRefs?: readonly string[];
  readonly implicitBinding?: boolean;
  readonly capabilities?: Readonly<Record<string, unknown>>;
};
export type OfficialAgentBindingSource = readonly {
  readonly pluginId: string;
  readonly contributions: readonly OfficialContribution[];
}[];

type MemberBinding = {
  readonly clientId?: string;
  readonly carrier?: string;
  readonly agentProvider?: string | null;
};
const invalidRef = { pluginId: '!invalid', contributionId: '!invalid' };
const pairKey = (clientId: string | undefined, carrier: string | undefined) => JSON.stringify([clientId, carrier]);

/** The input is the validated binding projection from the official bundled archives. */
export function createOfficialAgentBindings(source: OfficialAgentBindingSource) {
  const metadata = new Map<
    string,
    {
      ref: PluginRef;
      clientId: string;
      memberCarriers: readonly string[];
      isFirstParty: true;
      remoteHttp?: true;
    }
  >();
  const implicit = new Map<string, PluginRef>();
  const contributions = source.flatMap(({ pluginId, contributions }) =>
    contributions.map((entry) => ({ pluginId, ...entry })),
  );
  for (const { pluginId, id, clientId, carriers, legacyRefs, implicitBinding, capabilities } of contributions) {
    const ref = { pluginId, contributionId: id };
    const entry = {
      ref,
      clientId,
      memberCarriers: carriers,
      isFirstParty: true,
      ...(capabilities?.remoteHttp === true ? { remoteHttp: true as const } : {}),
    } as const;
    for (const key of [sessionImplementationKey(ref), ...(legacyRefs ?? [])]) {
      if (metadata.has(key)) throw new Error(`Duplicate official agent binding: ${key}`);
      metadata.set(key, entry);
    }
    if (implicitBinding === false) continue;
    for (const carrier of carriers) {
      const pair = pairKey(clientId, carrier);
      implicit.set(pair, implicit.has(pair) ? invalidRef : ref);
    }
  }

  function canonicalize(ref: SessionImplementationRef, member: MemberBinding): SessionImplementationRef {
    if ('builtin' in ref) return ref;
    const key = sessionImplementationKey(ref);
    const entry = metadata.get(key);
    if (!entry) return ref;
    return entry.clientId === member.clientId && member.carrier && entry.memberCarriers.includes(member.carrier)
      ? entry.ref
      : invalidRef;
  }

  return {
    implicit(clientId: string | undefined, carrier: string | undefined) {
      return implicit.get(pairKey(clientId, carrier));
    },
    metadata(ref: PluginRef | string | null | undefined) {
      const parsed = typeof ref === 'string' ? parsePluginAgentRef(ref) : ref;
      return parsed ? metadata.get(sessionImplementationKey(parsed)) : undefined;
    },
    normalizeHistory<
      T extends Required<Pick<MemberBinding, 'clientId' | 'carrier'>> & {
        readonly implementationKey: string;
        readonly implementationGeneration: string;
      },
    >(boundary: T): T {
      const previous = parsePluginAgentRef(boundary.implementationKey);
      if (!previous) return boundary;
      const ref = canonicalize(previous, boundary);
      const key = sessionImplementationKey(ref);
      if (key === boundary.implementationKey || ref === invalidRef) return boundary;
      const v2Revision = (value: string) => JSON.stringify([JSON.stringify([value, 2]), value]);
      if (boundary.implementationGeneration !== v2Revision(boundary.implementationKey)) return boundary;
      return { ...boundary, implementationKey: key, implementationGeneration: v2Revision(key) };
    },
    resolve(member: MemberBinding, legacy?: SessionImplementationRef, nested?: unknown) {
      const choice = resolveSavedAgentProvider(member.agentProvider, nested);
      const saved = resolveMemberSessionRef(choice, legacy);
      if (saved) return canonicalize(saved, member);
      return choice === undefined ? implicit.get(pairKey(member.clientId, member.carrier)) : undefined;
    },
  };
}
