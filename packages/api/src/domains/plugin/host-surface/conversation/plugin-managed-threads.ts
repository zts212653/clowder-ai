import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { currentPluginCallContext, type PluginCallContext } from '../../carrier/plugin-call-context.js';
import { currentScheduledAction } from '../../carrier/plugin-schedule-context.js';

export interface ScheduledMemberDeliveryGrant {
  readonly grantId: string;
  readonly targetCatId: string;
  readonly threadId: string;
}

export interface ScheduledMemberCandidate {
  readonly catId: string;
  readonly roles: readonly string[];
  readonly lead: boolean;
  readonly scarce: boolean;
}

export interface PluginManagedThreadsHost {
  listScheduledMemberCandidates?(input: { readonly channel: string }): Promise<readonly ScheduledMemberCandidate[]>;
  prepareScheduledMemberDelivery?(input: {
    readonly channel: string;
    readonly targetCatId?: string;
  }): Promise<ScheduledMemberDeliveryGrant | null>;
  deliverScheduledMember?(input: {
    readonly grantId: string;
    readonly content: string;
    readonly idempotencyKey: string;
  }): Promise<{ readonly messageId: string }>;

  get(input: { readonly channel: string }): Promise<string>;
  ensure(input: { readonly channel: string }): Promise<string>;
  publishScheduledNotice(input: {
    readonly channel: string;
    readonly content: string;
    readonly idempotencyKey: string;
  }): Promise<string>;
}

export interface ManagedThreadRegistration {
  readonly threadId: string;
  ensure(): Promise<void>;
}

export interface ManagedThreadMemberDelivery {
  readonly channel: string;
  readonly idempotencyNamespace: string;
  selectMember?(): string | null;
  listCandidates?(): readonly ScheduledMemberCandidate[];
  admitMember(catId: string): Promise<boolean>;
}

export interface ManagedThreadProfile {
  readonly scheduledMembers?: ReadonlyMap<string, ManagedThreadMemberDelivery>;
  readonly channels: ReadonlyMap<string, ManagedThreadRegistration>;
  readonly schedules: ReadonlyMap<string, string>;
  authorizeOwnerEnsure?(channel: string, caller: PluginCallContext): boolean;
}

const channelInput = z.object({ channel: z.string().min(1).max(100) }).strict();
const memberRequest = channelInput.extend({ targetCatId: z.string().trim().min(1).max(100).optional() }).strict();
const noticeInput = channelInput.extend({
  content: z.string().min(1),
  idempotencyKey: z.string().min(1).max(250),
});

const memberDeliveryInput = z
  .object({
    grantId: z.string().uuid(),
    content: z.string().min(1),
    idempotencyKey: z.string().min(1).max(512),
  })
  .strict();

export function createPluginManagedThreads(options: {
  readonly pluginInstanceId: string;
  readonly ownerUserId: string;
  readonly assertCurrent: () => Promise<void>;
  readonly profile: ManagedThreadProfile;
}): PluginManagedThreadsHost {
  const { pluginInstanceId, ownerUserId, profile } = options;
  const schedule = () => {
    const occurrence = currentScheduledAction(pluginInstanceId);
    return occurrence && profile.schedules.get(occurrence.contributionId) === occurrence.method
      ? occurrence
      : undefined;
  };
  const channel = (key: string) => {
    const registration = profile.channels.get(key);
    if (!registration) throw new Error('Managed thread channel is unavailable');
    return registration;
  };
  type ActiveSchedule = NonNullable<ReturnType<typeof schedule>>;
  type MemberGrant = {
    readonly public: ScheduledMemberDeliveryGrant;
    readonly policy: ManagedThreadMemberDelivery;
    delivery?: {
      readonly content: string;
      readonly idempotencyKey: string;
      readonly receipt: Promise<{ messageId: string }>;
    };
  };
  const memberGrants = new WeakMap<
    ActiveSchedule,
    {
      readonly requestedTarget?: string;
      readonly result: Promise<MemberGrant | null>;
    }
  >();
  const admittedChannel = (key: string) => {
    const occurrence = schedule();
    const policy = occurrence && profile.scheduledMembers?.get(occurrence.contributionId);
    if (!occurrence?.deliver || policy?.channel !== key)
      throw new Error('Managed member requires a registered declared schedule');
    occurrence.signal.throwIfAborted();
    return { occurrence, policy };
  };
  const supportsCandidates = [...(profile.scheduledMembers?.values() ?? [])].some((policy) => policy.listCandidates);
  const memberDelivery: Pick<
    PluginManagedThreadsHost,
    'listScheduledMemberCandidates' | 'prepareScheduledMemberDelivery' | 'deliverScheduledMember'
  > = {
    ...(supportsCandidates && {
      async listScheduledMemberCandidates(value) {
        const { channel: key } = channelInput.parse(value);
        const { occurrence, policy } = admittedChannel(key);
        await options.assertCurrent();
        occurrence.signal.throwIfAborted();
        return policy.listCandidates?.() ?? [];
      },
    }),
    async prepareScheduledMemberDelivery(value) {
      const { channel: key, targetCatId: requestedTarget } = memberRequest.parse(value);
      const { occurrence, policy } = admittedChannel(key);
      await options.assertCurrent();
      occurrence.signal.throwIfAborted();
      const registration = channel(key);
      const existing = memberGrants.get(occurrence);
      if (existing) {
        if (existing.requestedTarget !== requestedTarget)
          throw new Error('Managed member was already selected for this occurrence');
        return (await existing.result)?.public ?? null;
      }
      const result = (async () => {
        if (requestedTarget && !policy.listCandidates) return null;
        const targetCatId = requestedTarget ?? policy.selectMember?.();
        if (!targetCatId || !(await policy.admitMember(targetCatId))) return null;
        await options.assertCurrent();
        occurrence.signal.throwIfAborted();
        await registration.ensure();
        await options.assertCurrent();
        occurrence.signal.throwIfAborted();
        return {
          public: Object.freeze({ grantId: randomUUID(), targetCatId, threadId: registration.threadId }),
          policy,
        };
      })();
      memberGrants.set(occurrence, { requestedTarget, result });
      return (await result)?.public ?? null;
    },
    async deliverScheduledMember(value) {
      const { grantId, content, idempotencyKey } = memberDeliveryInput.parse(value);
      const occurrence = schedule();
      const deliver = occurrence?.deliver;
      const grant = occurrence && (await memberGrants.get(occurrence)?.result);
      if (
        !occurrence ||
        !deliver ||
        grant?.public.grantId !== grantId ||
        !idempotencyKey.startsWith(grant.policy.idempotencyNamespace) ||
        idempotencyKey.length === grant.policy.idempotencyNamespace.length
      )
        throw new Error('Managed member delivery grant is unavailable');
      if (grant.delivery && (grant.delivery.content !== content || grant.delivery.idempotencyKey !== idempotencyKey))
        throw new Error('Managed member delivery grant has different input');

      grant.delivery ??= {
        content,
        idempotencyKey,
        receipt: (async () => {
          occurrence.signal.throwIfAborted();
          await options.assertCurrent();
          const { targetCatId, threadId } = grant.public;
          if (!(await grant.policy.admitMember(targetCatId)))
            throw new Error('Managed member admission is no longer current');
          await options.assertCurrent();
          occurrence.signal.throwIfAborted();
          const messageId = await deliver({
            threadId,
            userId: ownerUserId,
            targetCatId,
            content,
            idempotencyKey,
            sourceCategory: 'scheduled',
          });
          if (!messageId) throw new Error('Managed member delivery did not return a durable message');
          // The admitted message still exists if the occurrence expires during the atomic write.
          return Object.freeze({ messageId });
        })(),
      };
      return grant.delivery.receipt;
    },
  };
  return {
    ...(profile.scheduledMembers?.size ? memberDelivery : {}),
    async get(value) {
      const { channel: key } = channelInput.parse(value);
      await options.assertCurrent();
      return channel(key).threadId;
    },
    async ensure(value) {
      const { channel: key } = channelInput.parse(value);
      const registration = channel(key);
      const occurrence = schedule();
      let assertOwnerWrite: (() => void) | undefined;
      if (occurrence) occurrence.signal.throwIfAborted();
      else {
        const caller = currentPluginCallContext(pluginInstanceId);
        if (
          !caller?.assertWriteCurrent ||
          caller.userId !== ownerUserId ||
          !profile.authorizeOwnerEnsure?.(key, caller)
        )
          throw new Error('Managed thread requires an admitted owner or declared schedule');
        await caller.assertCurrent();
        assertOwnerWrite = caller.assertWriteCurrent.bind(caller);
      }
      await options.assertCurrent();
      occurrence?.signal.throwIfAborted();
      assertOwnerWrite?.();
      await registration.ensure();
      return registration.threadId;
    },
    async publishScheduledNotice(value) {
      const { channel: key, content, idempotencyKey } = noticeInput.parse(value);
      const occurrence = schedule();
      if (!occurrence?.deliver || profile.scheduledMembers?.has(occurrence.contributionId))
        throw new Error('Managed thread notice requires an admitted schedule delivery');
      occurrence.signal.throwIfAborted();
      await options.assertCurrent();
      const registration = channel(key);
      await registration.ensure();
      await options.assertCurrent();
      occurrence.signal.throwIfAborted();
      return occurrence.deliver({
        threadId: registration.threadId,
        content,
        userId: 'scheduler',
        idempotencyKey: 'plugin:' + pluginInstanceId + ':' + occurrence.occurrenceId + ':' + idempotencyKey,
      });
    },
  };
}
