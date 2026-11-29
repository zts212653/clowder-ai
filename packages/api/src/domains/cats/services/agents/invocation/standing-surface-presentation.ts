/**
 * F296 AC-B6 for standing per-turn surfaces (L0 staging body, matter directory
 * entries).
 *
 * These are re-rendered every turn and, before this module, re-sent every turn:
 * one measured session carried 53 identical staging copies and 40 directory
 * bodies whose pages had mostly not changed. Within one proven context epoch
 * the provider already holds the earlier copy, so an unchanged body only adds
 * history.
 *
 * The decision is the ledger's atomic `reserve`, never a read-then-write:
 *   - `reserved`                      → present it; commit only after provider acceptance;
 *   - `already_delivered_this_epoch`  → on a hot epoch, omit the body;
 *   - anything else                   → present it without a reservation.
 * Every uncertain branch presents. Omission requires a delivered record in the
 * current epoch AND a hot verdict; a new epoch (fresh, replaced, unknown,
 * authoritative compaction) has an empty generation and re-sends everything.
 *
 * Reservations are bound to one build of the final generation
 * (`standing:<invocationId>:<n>`), not to the prompt hash: the omission decision
 * changes the bytes, so the hash cannot exist before the decision. Each rebuild
 * releases the previous build first, and the receipt is minted only from the
 * same provider-acceptance point that confirms the rest of the generation.
 *
 * Dedupe is optional: a ledger failure presents everything and is logged, and
 * never fails the turn or skips the original presentation delivery.
 */
import { createHash } from 'node:crypto';
import { mapToPresentation } from '../../session/context/context-presentation.js';
import { mintDeliveryReceipt } from '../../session/context/delivery-receipt.js';
import type { PresentationLedger, PresentationScope } from '../../session/context/PresentationLedger.js';

export interface StandingSurfaceCandidate {
  /** Caller-local identity used to look the decision up while rendering. */
  readonly key: string;
  readonly subjectKey: string;
  /** Content-derived: any byte change is a new version and is presented again. */
  readonly version: string;
  readonly requested: 'state' | 'pointer';
}

export interface StandingSurfaceDecision {
  /** Keys whose unchanged body was already delivered in this hot epoch. */
  readonly omittedKeys: ReadonlySet<string>;
  confirm(input: { readonly providerReceivedAt: number; readonly providerAdapterId: string }): Promise<void>;
  release(): Promise<void>;
}

export const PRESENT_ALL_STANDING_SURFACES: StandingSurfaceDecision = Object.freeze({
  omittedKeys: Object.freeze(new Set<string>()),
  confirm: async () => {},
  release: async () => {},
});

export function standingSurfaceVersion(content: string): string {
  return `sha256:${createHash('sha256').update(content).digest('hex').slice(0, 32)}`;
}

interface StandingSurfaceLog {
  warn(obj: unknown, msg?: string): void;
}

/**
 * Optional by contract: any ledger failure degrades to presenting everything.
 * A partial reserve is released before falling back, and terminal ledger errors
 * are logged, never thrown, so the reply and the original presentation delivery
 * always proceed.
 */
export async function decideStandingSurfaces(input: {
  readonly ledger: Pick<PresentationLedger, 'reserve' | 'commit' | 'release'>;
  readonly scope: PresentationScope;
  readonly hot: boolean;
  readonly generationId: string;
  readonly candidates: readonly StandingSurfaceCandidate[];
  readonly log?: StandingSurfaceLog;
}): Promise<StandingSurfaceDecision> {
  const outcomes = await Promise.allSettled(
    input.candidates.map((candidate) =>
      input.ledger.reserve(
        mapToPresentation({
          subjectKey: candidate.subjectKey,
          asOf: { kind: 'version', value: candidate.version },
          sourceTier: 'T0',
          requested: candidate.requested,
        }),
        input.scope,
        { promptGenerationId: input.generationId },
      ),
    ),
  );
  const reservations = outcomes.flatMap((outcome) =>
    outcome.status === 'fulfilled' && outcome.value.admitted ? [outcome.value.reservation] : [],
  );
  const releaseAll = async (reason: string) => {
    const results = await Promise.allSettled(
      reservations.map((reservation) => input.ledger.release(reservation, reason)),
    );
    for (const result of results)
      if (result.status === 'rejected') input.log?.warn({ err: result.reason }, 'F296 standing surface release failed');
  };
  const failed = outcomes.find((outcome) => outcome.status === 'rejected');
  if (failed) {
    input.log?.warn({ err: failed.reason }, 'F296 standing surface reserve failed; presenting every body');
    await releaseAll('standing_surface_reserve_failed');
    return PRESENT_ALL_STANDING_SURFACES;
  }
  const omittedKeys = new Set<string>();
  outcomes.forEach((outcome, index) => {
    if (outcome.status !== 'fulfilled' || outcome.value.admitted) return;
    if (input.hot && outcome.value.reason === 'already_delivered_this_epoch')
      omittedKeys.add(input.candidates[index]!.key);
  });
  let terminal = false;
  return {
    omittedKeys,
    async confirm({ providerReceivedAt, providerAdapterId }) {
      if (terminal) return;
      terminal = true;
      if (reservations.length === 0) return;
      try {
        const receipt = mintDeliveryReceipt({
          promptGenerationId: input.generationId,
          providerReceivedAt,
          providerAdapterId,
        });
        const results = await Promise.allSettled(
          reservations.map((reservation) => input.ledger.commit(reservation, receipt)),
        );
        // An unrecorded delivery only costs one extra copy next turn.
        for (const result of results)
          if (result.status === 'rejected')
            input.log?.warn({ err: result.reason }, 'F296 standing surface commit failed');
      } catch (err) {
        input.log?.warn({ err }, 'F296 standing surface receipt unavailable');
      }
    },
    async release() {
      if (terminal) return;
      terminal = true;
      await releaseAll('standing_surface_not_delivered');
    },
  };
}
