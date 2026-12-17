import { useChatStore } from '@/stores/chatStore';

/**
 * A send notice names the attempt that produced it, so the same attempt can take
 * its own notice back. One id rule for every producer and every settler; when
 * publishing and settling drifted apart, a reply could be visible while its
 * "please retry" line stayed behind.
 */
export function sendErrorNoticeId(attemptId: string): string {
  return `err-send-${attemptId}`;
}

/**
 * Admission can arrive before the HTTP rejection that would publish a notice
 * (Queue/delivery Socket events), and a reconnect queue can carry it after the
 * notice already exists. Keep the authority fact independent of the notice so
 * either order settles the same attempt and never a different one.
 *
 * Bounded per thread: the set only needs to cover attempts still in flight or
 * recently failed; older keys are irrelevant and must not grow a session map.
 *
 * History pagination feeds this set too (a delivered user message carries its
 * attempt key). Those pages must never evict an attempt whose HTTP result is
 * still unknown, so eviction only removes keys that are no longer in flight.
 */
const MAX_ADMITTED_ATTEMPTS_PER_THREAD = 256;
const MAX_PENDING_SEND_ATTEMPTS_PER_THREAD = 64;
const admittedSendAttempts = new Map<string, Set<string>>();
/** Attempts whose HTTP result is still unknown: their admission evidence must outlive any page. */
const pendingSendAttempts = new Map<string, Set<string>>();

export function beginSendAttempt(threadId: string, attemptId: string): void {
  let pending = pendingSendAttempts.get(threadId);
  if (!pending) {
    pending = new Set();
    pendingSendAttempts.set(threadId, pending);
  }
  pending.add(attemptId);
  if (pending.size > MAX_PENDING_SEND_ATTEMPTS_PER_THREAD) {
    const oldest = pending.values().next().value;
    if (oldest !== undefined) pending.delete(oldest);
  }
}

/**
 * The request settled: release the in-flight registration only. The admission
 * evidence stays in the bounded set because a same-key retry still needs it;
 * eviction removes it once it is neither in flight nor retrievable.
 */
export function endSendAttempt(threadId: string, attemptId: string): void {
  const pending = pendingSendAttempts.get(threadId);
  if (pending?.delete(attemptId) && pending.size === 0) pendingSendAttempts.delete(threadId);
}

function isAttemptPending(threadId: string, attemptId: string): boolean {
  return pendingSendAttempts.get(threadId)?.has(attemptId) ?? false;
}

function rememberAdmittedAttempt(threadId: string, attemptId: string): void {
  let attempts = admittedSendAttempts.get(threadId);
  if (!attempts) {
    attempts = new Set();
    admittedSendAttempts.set(threadId, attempts);
  }
  attempts.add(attemptId);
  while (attempts.size > MAX_ADMITTED_ATTEMPTS_PER_THREAD) {
    // History pagination keeps feeding old keys. Evict the oldest key that is no
    // longer in flight, so a page cannot push out a pending attempt's evidence
    // before its own HTTP result lands. A late proof still settles its notice
    // without this set, so only pending keys deserve protection.
    const victim = [...attempts].find((candidate) => !isAttemptPending(threadId, candidate));
    if (victim === undefined) break;
    attempts.delete(victim);
  }
}

export function isSendAttemptAdmitted(threadId: string, attemptId: string | null | undefined): boolean {
  if (!attemptId) return false;
  return admittedSendAttempts.get(threadId)?.has(attemptId) ?? false;
}

/**
 * The server holds this attempt after all, so its failure notice no longer
 * describes the conversation. Two timelines arrive here:
 *
 * - a retry under the same attempt key, proven by its own response;
 * - a late commit, where the browser had already abandoned its request — no
 *   response will ever arrive, and only a live projection carries the proof.
 *
 * Both project the attempt key as `clientMessageId` (Queue entry and delivered
 * user message), so the settlement needs no identity the client does not
 * already hold. A different attempt's notice is a separate failure and stays,
 * so a real failure still shows. An event without an attempt key settles
 * nothing: guessing which draft a notice belonged to could clear a real one.
 *
 * Returns whether a notice was actually removed.
 */
export function settleSendErrorNotice(threadId: string, attemptId: string | null | undefined): boolean {
  if (!attemptId) return false;
  const id = sendErrorNoticeId(attemptId);
  const store = useChatStore.getState();
  if (!store.getThreadState(threadId).messages.some((row) => row.id === id)) return false;
  store.removeThreadMessage(threadId, id);
  // Removing records a tombstone so a late server row cannot resurrect the id.
  // A client-only notice is never published by the server, and the same attempt
  // may legitimately fail again later, so the tombstone goes too.
  store.clearThreadMessageDeletion(threadId, id);
  return true;
}

/** Settle every admitted attempt named by a live projection's attempt keys. */
export function settleAdmittedSendNotices(threadId: string, attemptIds: Iterable<string | null | undefined>): number {
  let settled = 0;
  for (const attemptId of attemptIds) {
    if (!attemptId) continue;
    // This entry point is called only for authoritative live projections
    // (Queue/delivery/reconnect /queue), unlike a direct HTTP success.
    rememberAdmittedAttempt(threadId, attemptId);
    if (settleSendErrorNotice(threadId, attemptId)) settled += 1;
  }
  return settled;
}
