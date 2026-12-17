import type { ScheduleContribution } from '@clowder-ai/plugin-contract';
import type { PluginPackageRecord } from '../../host-inventory/types.js';
import type { ManagedThreadMemberDelivery, ScheduledMemberCandidate } from './plugin-managed-threads.js';

interface CatalogMemberDeliveryGrant {
  readonly packageName: string;
  /** Only channels and policies explicitly approved by Host for this catalog publisher. */
  readonly channels: ReadonlyMap<string, ManagedThreadMemberDelivery>;
  readonly effects?: ReadonlySet<NonNullable<ScheduleContribution['policy']['runtimeEffects']>[number]>;
}

/** Read the permission from the admitted manifest, independent of action arguments. */
export function admitDeclaredManagedMemberSchedules(
  pkg: PluginPackageRecord,
  grants: ReadonlyMap<string, CatalogMemberDeliveryGrant>,
) {
  const schedules = new Map<string, string>();
  const scheduledMembers = new Map<string, ManagedThreadMemberDelivery>();
  const effects = {
    memberRuns: new Map<string, string>(),
    managedThreads: schedules,
    documentEncoder: new Map<string, string>(),
  };
  const admittedSchedules = {
    schedules,
    scheduledMembers,
    memberRuns: effects.memberRuns,
    documentEncoder: effects.documentEncoder,
  };
  const origin = pkg.provenance;
  if (
    pkg.packageState !== 'installed' ||
    origin?.kind !== 'catalog' ||
    origin.catalogId !== pkg.pluginId ||
    pkg.manifest?.runtime?.transport !== 'builtin'
  )
    return admittedSchedules;
  const grant = grants.get(origin.catalogId);
  if (grant?.packageName !== origin.packageName) return admittedSchedules;
  for (const contribution of pkg.manifest.contributions ?? []) {
    if (contribution.type !== 'schedule') continue;
    const { id, action } = contribution;
    for (const effect of contribution.policy.runtimeEffects ?? []) {
      if (grant.effects?.has(effect)) effects[effect].set(id, action.method);
    }
    const channel = contribution.policy.managedMemberDelivery?.channel;
    const admitted = channel && grant.channels.get(channel);
    if (!admitted || admitted.channel !== channel) continue;
    schedules.set(id, action.method);
    scheduledMembers.set(id, admitted);
  }
  return admittedSchedules;
}

/** A provider or its route can change while preflight is in flight. Recheck only the runtime eligibility. */
export function createRoutedManagedMemberDelivery(options: {
  channel: string;
  idempotencyNamespace: string;
  select?(eligible: (catId: string) => boolean): string | null;
  candidates?(): readonly ScheduledMemberCandidate[];
  eligible(catId: string): boolean;
  admitRoute(catId: string): Promise<boolean>;
}): ManagedThreadMemberDelivery {
  const { candidates, eligible, select } = options;
  const canAdmit = (catId: string) =>
    eligible(catId) && (!candidates || candidates().some((member) => member.catId === catId && !member.scarce));
  return {
    channel: options.channel,
    idempotencyNamespace: options.idempotencyNamespace,
    ...(select && { selectMember: () => select(canAdmit) }),
    ...(candidates && { listCandidates: () => candidates().filter((member) => eligible(member.catId)) }),
    admitMember: async (catId) => canAdmit(catId) && (await options.admitRoute(catId)) && canAdmit(catId),
  };
}
