import type {
  SessionRecord,
  SessionUsageSnapshot,
  WatcherSealingDecision,
  WatcherSealingReset,
} from '@cat-cafe/shared';
import type { ISessionChainStore } from '../../../cats/services/stores/ports/SessionChainStore.js';

/** Frozen when the natural round is admitted; controls affect the next round. */
export type { WatcherSealingDecision, WatcherSealingReset } from '@cat-cafe/shared';

export async function prepareWatcherSessionSealing(
  sessions: ISessionChainStore,
  session: SessionRecord,
  decision: WatcherSealingDecision | undefined,
  observedInput: number | null | undefined,
): Promise<{ session: SessionRecord; reset?: WatcherSealingReset }> {
  const tokens = observedInput;
  if (
    decision?.group !== 'sealing' ||
    decision.admittedAt >= decision.endsAt ||
    session.sessionPurpose !== 'watcher' ||
    !session.cliSessionId ||
    typeof tokens !== 'number' ||
    !Number.isSafeInteger(tokens) ||
    tokens < decision.thresholdTokens
  )
    return { session };
  const sealedAt = Date.now();
  const sealed = await sessions.update(session.id, { status: 'sealed' });
  if (!sealed || sealed.status !== 'sealed') throw new Error('watcher_threshold_seal_not_durable');
  const fresh = await sessions.getOrCreateActive({
    userId: session.userId,
    catId: session.catId,
    threadId: session.threadId,
    sessionPurpose: 'watcher',
    chainKey: session.chainKey,
  });
  if (fresh.id === session.id) throw new Error('watcher_threshold_seal_reused_old_session');
  return {
    session: fresh,
    reset: {
      fromSessionId: session.id,
      thresholdTokens: decision.thresholdTokens,
      observedInputTokens: tokens,
      sealedAt,
    },
  };
}

/** Run only after the provider stream, preserving the existing first-next launch boundary. */
export async function persistWatcherLastInput(
  sessions: ISessionChainStore,
  session: SessionRecord,
  observed: number | undefined,
): Promise<SessionRecord> {
  if (observed === undefined && session.lastUsage?.lastTurnInputTokens === undefined) return session;
  const lastUsage: SessionUsageSnapshot = { ...session.lastUsage };
  delete lastUsage.lastTurnInputTokens;
  if (observed !== undefined) lastUsage.lastTurnInputTokens = observed;
  const updated = await sessions.update(session.id, { lastUsage });
  if (!updated) throw new Error('watcher_context_usage_not_durable');
  return updated;
}
