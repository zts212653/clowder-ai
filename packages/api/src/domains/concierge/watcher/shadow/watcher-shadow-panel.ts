import type { TurnExecutionRecord, WatcherPanelRound } from '@cat-cafe/shared';
import type { InvocationRecord } from '../../../cats/services/agents/invocation/InvocationRegistry.js';
import type { IMessageStore, StoredMessage } from '../../../cats/services/stores/ports/MessageStore.js';
import { WatcherShadowInactive, WatcherShadowUnverified } from './watcher-shadow-effect.js';
import { shadowIntentMaterial } from './watcher-shadow-material.js';
import { type WatcherShadowChannel, watcherShadowSilences } from './watcher-shadow-policy.js';
import type { LockedShadowCapture, ShadowCaptureDecision, WatcherShadowStudy } from './watcher-shadow-study.js';

export interface ShadowPanelContext {
  round: WatcherPanelRound;
  source: TurnExecutionRecord;
  cutoff: StoredMessage;
  save(): Promise<void>;
  isCurrent?(): boolean;
  interrupt?(reason: unknown): void;
  frozen?: readonly StoredMessage[];
  seenOriginals?: readonly StoredMessage[];
}

/** No group appears in the member's prompt. Only its first tool result can disclose sealing. */
export async function captureWatcherShadowPanel(input: {
  study?: WatcherShadowStudy;
  messages: IMessageStore;
  auth: InvocationRecord;
  channel: WatcherShadowChannel;
  route: string;
  payload: unknown;
  context?: ShadowPanelContext;
  capture?: LockedShadowCapture;
}): Promise<ShadowCaptureDecision> {
  const { study, auth, context } = input;
  if (!context || context.round.userId !== auth.userId || context.round.threadId !== auth.threadId) {
    const state = await study?.store.read(auth.userId);
    if (study && watcherShadowSilences(state ?? null, auth.threadId, study.currentTime()))
      return { sealed: true, caseId: state?.assignments[auth.threadId]?.first?.caseId };
    throw new WatcherShadowInactive();
  }
  const current = () => context.round.status === 'running' && (context.isCurrent?.() ?? true);
  if (!current()) throw new WatcherShadowInactive();
  if (context.round.shadowCaseId) return { sealed: true, caseId: context.round.shadowCaseId };
  if (!study) return { sealed: false };
  const capture: LockedShadowCapture =
    input.capture ?? ((intent, current) => study.capture(auth.userId, auth.threadId, intent, current));
  try {
    const result = await capture(
      async () => ({
        roundId: context.round.roundId,
        invocationId: auth.invocationId,
        memberCatId: auth.catId,
        guidanceDigest: context.round.guidanceDigest,
        channel: input.channel,
        route: input.route,
        payload: input.payload,
        material: {
          ...(await shadowIntentMaterial(
            input.messages,
            context.source,
            context.cutoff,
            input.payload,
            context.frozen,
          )),
          watcherPromptBodyCapChars: 12000,
          watcherReadReceipt: 'unverified',
          watcherPromptMessageIds: context.seenOriginals?.map((message) => message.id) ?? null,
          watcherExposureBasis: context.seenOriginals
            ? 'host-assembled prompt originals; this is not a provider read receipt'
            : 'not observed in this fixture',
          configRevision: context.round.configRevision,
          quiet: context.round.quiet ?? null,
        },
      }),
      current,
    );
    if (!result.sealed && !current()) throw new WatcherShadowInactive();
    if (result.sealed && result.caseId) {
      context.round.shadowCaseId = result.caseId;
      await context.save();
    }
    return result;
  } catch (error) {
    if (error instanceof WatcherShadowInactive) throw error;
    // The study may already have committed. Off can restore future rounds, never this uncertain one.
    context.round.status = 'interrupted';
    context.interrupt?.(error);
    throw new WatcherShadowUnverified(error, context.round.shadowCaseId);
  }
}
