import { z } from 'zod';
import type { IThreadStore } from '../../../cats/services/stores/ports/ThreadStore.js';
import { canAccessThread } from '../../../guides/guide-state-access.js';
import { currentScheduledAction } from '../../carrier/plugin-schedule-context.js';

export interface DetachedMemberRunTarget {
  readonly threadId: string;
  readonly catId: string;
}

export interface DetachedMemberRunInput extends DetachedMemberRunTarget {
  readonly providerIdentity: string;
  readonly prompt: string;
  readonly instructions: string;
  readonly openingContext?: string | null;
  readonly sessionId?: string;
}

export interface DetachedMemberRunResult {
  readonly text: string;
  readonly success: boolean;
  readonly modelId: string;
  readonly sessionId?: string;
  readonly usage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly totalTokens?: number;
    readonly cacheReadTokens?: number;
  };
}

/** Host-approved run profile, bound to a live declared schedule. No tools or chat output. */
export interface PluginMemberRunsHost {
  describe(input: { readonly catId: string }): Promise<{ readonly modelLabel: string; readonly available: boolean }>;
  resolve(input: DetachedMemberRunTarget): Promise<{ readonly identity: string; readonly modelId: string }>;
  run(input: DetachedMemberRunInput): Promise<DetachedMemberRunResult>;
}

export interface DetachedMemberRunProfile {
  readonly schedules: ReadonlyMap<string, string>;
  describe(catId: string): ReturnType<PluginMemberRunsHost['describe']>;
  resolve(
    ownerUserId: string,
    target: DetachedMemberRunTarget,
    assertCurrent: () => Promise<void>,
  ): {
    readonly identity: string;
    readonly modelId: string;
    run(
      input: Omit<DetachedMemberRunInput, keyof DetachedMemberRunTarget | 'providerIdentity'>,
      signal: AbortSignal,
    ): Promise<DetachedMemberRunResult>;
  };
}

const coordinate = z
  .string()
  .min(1)
  .max(500)
  .refine((value) => value === value.trim());
const member = z.object({ catId: coordinate }).strict();
const target = member.extend({ threadId: coordinate });
const runInput = target.extend({
  providerIdentity: z.string().min(1),
  prompt: z.string().min(1),
  instructions: z.string(),
  openingContext: z.string().nullable().optional(),
  sessionId: coordinate.optional(),
});

export function createDetachedMemberRuns(options: {
  readonly pluginInstanceId: string;
  readonly ownerUserId: string;
  readonly activation: AbortSignal;
  readonly assertCurrent: () => Promise<void>;
  readonly threads: Pick<IThreadStore, 'get'>;
  readonly profile: DetachedMemberRunProfile;
}): PluginMemberRunsHost {
  const { pluginInstanceId, ownerUserId, threads, activation, profile } = options;
  async function admit(input: DetachedMemberRunTarget) {
    const scheduled = currentScheduledAction(pluginInstanceId);
    if (!scheduled || profile.schedules.get(scheduled.contributionId) !== scheduled.method)
      throw new Error('Declared member run is outside the authorized schedule');
    const signal = AbortSignal.any([activation, scheduled.signal]);
    const assertCurrent = async () => {
      signal.throwIfAborted();
      await options.assertCurrent();
      const thread = await threads.get(input.threadId);
      if (!thread || thread.deletedAt || thread.systemKind || !canAccessThread(thread, ownerUserId))
        throw new Error('Declared member run source is unavailable');
      signal.throwIfAborted();
    };
    await assertCurrent();
    return { signal, assertCurrent, provider: profile.resolve(ownerUserId, input, assertCurrent) };
  }

  return {
    async describe(value) {
      const { catId } = member.parse(value);
      await options.assertCurrent();
      const result = await profile.describe(catId);
      await options.assertCurrent();
      return result;
    },
    async resolve(value) {
      const input = target.parse(value);
      const { provider } = await admit(input);
      return { identity: provider.identity, modelId: provider.modelId };
    },
    async run(value) {
      const { threadId, catId, providerIdentity, ...draft } = runInput.parse(value);
      const { provider, signal, assertCurrent } = await admit({ threadId, catId });
      if (provider.identity !== providerIdentity) throw new Error('Declared member provider binding changed');
      const result = await provider.run(draft, signal);
      await assertCurrent();
      return result;
    },
  };
}
