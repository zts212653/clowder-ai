import {
  type CliEffortPreset,
  getSelfEffortOptionsForProvider,
  type SelfEffortChoice,
  type ThreadMemberNextEffort,
} from '@cat-cafe/shared';
import type { IThreadStore } from '../stores/ports/ThreadStore.js';
import type { SelfEffortSettingsService } from './SelfEffortSettingsService.js';

export type SelfEffortSource = 'thread_override' | 'cat_self' | 'member_default';
export type SelfEffortDropReason = 'human_override' | 'switch_off' | 'not_offered_for_model';

export interface SelfEffortAdmission {
  /** The raw override to hand the provider: the human's, the cat's own, or none (member default). */
  effort: CliEffortPreset | undefined;
  source: SelfEffortSource;
}

interface Logger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface SelfEffortAdmissionInput {
  threadStore: Pick<IThreadStore, 'claimMemberNextEffort' | 'restoreMemberNextEffort'> | undefined;
  settings: Pick<SelfEffortSettingsService, 'isEnabled'> | undefined;
  userId: string;
  threadId: string;
  catId: string;
  provider: string | undefined;
  model: string | null | undefined;
  /** What the human set for this thread × cat, as the admission read AND validated it. */
  humanOverride: CliEffortPreset | undefined;
  /** Bounded, abortable I/O: the admission's own preflight guard bound to its AbortSignal. */
  guard: <T>(work: Promise<T>, label: string) => Promise<T>;
  /**
   * Bounded but NOT abortable: for the compensation after a failed admission, which may well run because the
   * admission was cancelled. Its deadline is independent of the cancelled signal, so a hung store can neither hang the
   * failing admission nor be waited on forever.
   */
  compensate: <T>(work: Promise<T>, label: string) => Promise<T>;
  signal?: AbortSignal;
  log: Logger;
}

/** Phase 1 result: whether this start can use a cat one-shot at all, and the owner's switch. */
export type SelfEffortGate =
  | { kind: 'off' }
  | { kind: 'unreadable' }
  | { kind: 'ready'; enabled: boolean; options: readonly SelfEffortChoice[] };

/** What a claim took out of the store, with the slot revision it left behind: the credential for undoing it. */
export interface SelfEffortConsumed {
  next: ThreadMemberNextEffort;
  revision: number;
}

/**
 * Phase 2 result. `consumed` is the pending one-shot this claim took out of the store (whether applied or dropped);
 * if admission fails after that, hand it to restoreSelfEffortClaim so a retry still gets it.
 */
export type SelfEffortClaimResult =
  | { kind: 'resolved'; admission: SelfEffortAdmission; consumed?: SelfEffortConsumed }
  | { kind: 'conflict' };

const where = (input: SelfEffortAdmissionInput) => ({
  threadId: input.threadId,
  catId: input.catId,
  model: input.model ?? null,
});

function fallbackOf(input: SelfEffortAdmissionInput): SelfEffortAdmission {
  return input.humanOverride
    ? { effort: input.humanOverride, source: 'thread_override' }
    : { effort: undefined, source: 'member_default' };
}

/**
 * Cancellation always propagates; any other failure of an optional read must not fail the start. The caller
 * proceeds on the human override or the member default and the failure is logged, never silent.
 */
function rethrowIfAborted(input: SelfEffortAdmissionInput, err: unknown): void {
  if (input.signal?.aborted) throw err;
}

/**
 * F262 Phase C, phase 1 of execution admission. It runs BEFORE the admission's currentness checks, so a human change
 * made while it waits is caught by those checks. It only reads the owner's switch; it never consumes anything.
 */
export async function readSelfEffortGate(input: SelfEffortAdmissionInput): Promise<SelfEffortGate> {
  const options = input.provider ? getSelfEffortOptionsForProvider(input.provider, input.model) : null;
  if (!options || !input.threadStore) return { kind: 'off' };
  if (!input.settings) return { kind: 'ready', enabled: false, options };
  const settings = input.settings;
  try {
    const enabled = await input.guard(
      Promise.resolve().then(() => settings.isEnabled(input.userId, input.catId)),
      'selfEffort.isEnabled',
    );
    return { kind: 'ready', enabled, options };
  } catch (err) {
    rethrowIfAborted(input, err);
    input.log.warn(
      { evt: 'self_effort_resolved', ...where(input), err, outcome: 'switch_unreadable' },
      '[F262] self effort switch unreadable; the pending one-shot is left untouched',
    );
    return { kind: 'unreadable' };
  }
}

/**
 * Phase 2: the one consuming step of admission, a single atomic conditional claim. It sits INSIDE the admission's
 * watched window (before the synchronous currentness checks), so a thread change made while it waits is seen by
 * those checks. The claim itself only proceeds if the human override still equals the one admission validated;
 * otherwise nothing is consumed and the admission is rejected for retry, so a newer cat choice is never destroyed by
 * a rejected attempt. Human > cat one-shot > member default.
 */
export async function claimSelfEffortAtAdmission(
  input: SelfEffortAdmissionInput,
  gate: SelfEffortGate,
): Promise<SelfEffortClaimResult> {
  const fallback = fallbackOf(input);
  if (gate.kind !== 'ready' || !input.threadStore) return { kind: 'resolved', admission: fallback };
  const store = input.threadStore;

  let claim: Awaited<ReturnType<IThreadStore['claimMemberNextEffort']>>;
  try {
    claim = await input.guard(
      Promise.resolve().then(() =>
        store.claimMemberNextEffort(input.threadId, input.catId as never, input.humanOverride),
      ),
      'threadStore.claimMemberNextEffort',
    );
  } catch (err) {
    rethrowIfAborted(input, err);
    // The Lua may have run and the reply been lost (timeout/transport): the pending MAY be consumed, outcome unknown.
    input.log.warn(
      { evt: 'self_effort_resolved', ...where(input), err, outcome: 'read_failed', pendingState: 'unknown' },
      '[F262] self effort claim failed; the pending one-shot may or may not have been consumed',
    );
    return { kind: 'resolved', admission: fallback };
  }

  if (claim.conflict) {
    input.log.info(
      {
        evt: 'self_effort_resolved',
        ...where(input),
        outcome: 'conflict',
        validated: input.humanOverride ?? null,
        now: claim.humanOverride ?? null,
      },
      '[F262] human effort changed during admission; the pending one-shot was left untouched; retrying',
    );
    return { kind: 'conflict' };
  }
  if (!claim.next) {
    input.log.info(
      { evt: 'self_effort_resolved', ...where(input), source: fallback.source, outcome: 'none_pending' },
      '[F262] self effort',
    );
    return { kind: 'resolved', admission: fallback };
  }

  const pending = claim.next;
  const consumed: SelfEffortConsumed = { next: pending, revision: claim.revision };
  let dropped: SelfEffortDropReason | undefined;
  if (input.humanOverride) dropped = 'human_override';
  else if (!gate.enabled) dropped = 'switch_off';
  else if (!gate.options.includes(pending.effort)) dropped = 'not_offered_for_model';

  if (dropped) {
    input.log.info(
      {
        evt: 'self_effort_resolved',
        ...where(input),
        source: fallback.source,
        requested: pending.effort,
        setAt: pending.setAt,
        outcome: 'dropped',
        dropped,
      },
      '[F262] self effort dropped',
    );
    return { kind: 'resolved', admission: fallback, consumed };
  }
  input.log.info(
    {
      evt: 'self_effort_resolved',
      ...where(input),
      source: 'cat_self',
      requested: pending.effort,
      setAt: pending.setAt,
      outcome: 'applied',
    },
    '[F262] self effort applied',
  );
  return { kind: 'resolved', admission: { effort: pending.effort, source: 'cat_self' }, consumed };
}

/**
 * Admission failed after the claim consumed a pending one-shot: put it back so the retry still gets it. Conditional
 * in the store on the claim's own slot revision (plus the human override), so any change made since (a cat re-set or
 * cleared it, the human cleared or replaced it, a later start used a newer one) makes it a no-op: it never overwrites
 * a newer choice and never revives one the human cleared. The revision condition also protects a restore that is still
 * in flight after its deadline. Not abortable on purpose (the admission may already be cancelled) but bounded by
 * `compensate`; never throws, so the original admission error is what the caller sees.
 */
export async function restoreSelfEffortClaim(
  input: SelfEffortAdmissionInput,
  consumed: SelfEffortConsumed | undefined,
): Promise<void> {
  if (!consumed || !input.threadStore) return;
  const store = input.threadStore;
  const { next, revision } = consumed;
  try {
    const wrote = await input.compensate(
      Promise.resolve().then(() =>
        store.restoreMemberNextEffort(input.threadId, input.catId as never, next, input.humanOverride, revision),
      ),
      'threadStore.restoreMemberNextEffort',
    );
    input.log.info(
      {
        evt: 'self_effort_resolved',
        ...where(input),
        requested: next.effort,
        setAt: next.setAt,
        outcome: wrote ? 'restored' : 'restore_skipped',
      },
      wrote
        ? '[F262] admission failed after the claim; the pending one-shot was put back'
        : '[F262] admission failed after the claim; not restored (a newer choice or a human change is in place)',
    );
  } catch (err) {
    // Timeout, transport error or a lost reply: whether it was written is unknown. A write that still lands later is
    // fenced by the revision condition, so it can only ever restore this exact claim.
    input.log.warn(
      {
        evt: 'self_effort_resolved',
        ...where(input),
        err,
        requested: next.effort,
        setAt: next.setAt,
        outcome: 'restore_failed',
        pendingState: 'unknown',
      },
      '[F262] admission failed after the claim and the pending one-shot could not be confirmed put back',
    );
  }
}
