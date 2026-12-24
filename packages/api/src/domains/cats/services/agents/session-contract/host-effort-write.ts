/**
 * F262: How long a reply may wait for the thread store to confirm one Host-written thinking tier. The
 * write is a single hash field that answers in milliseconds; past this the store is not answering this
 * turn, and the credential is worth less than the reply and the member's lease.
 */
export const HOST_EFFORT_WRITE_DEADLINE_MS = 3_000;

export type HostEffortWriteOutcome = 'stored' | 'failed' | 'deadline' | 'aborted';

export interface HostEffortWriteResult {
  readonly outcome: HostEffortWriteOutcome;
  /** The store's error, when the write rejected. */
  readonly error?: unknown;
}

/**
 * Wait for one credential write within the turn's own boundaries: its deadline and its abort signal.
 * Never rejects, and never holds the caller past either boundary; the timer and the abort listener are
 * released as soon as the wait ends. A store that answers late still lands on its own — nothing waits
 * for it. Both the provider confirming the tier and the pipeline completing the reply wait through
 * this with the same signal, so neither can outlast the other.
 */
export function awaitHostEffortWrite(
  write: Promise<unknown>,
  signal: AbortSignal | undefined,
  deadlineMs: number = HOST_EFFORT_WRITE_DEADLINE_MS,
): Promise<HostEffortWriteResult> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: HostEffortWriteResult): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = (): void => finish({ outcome: 'aborted' });
    // Attached first, so a write rejected after the wait already ended is still handled.
    write.then(
      () => finish({ outcome: 'stored' }),
      (error: unknown) => finish({ outcome: 'failed', error }),
    );
    if (signal?.aborted) onAbort();
    else {
      timer = setTimeout(() => finish({ outcome: 'deadline' }), deadlineMs);
      signal?.addEventListener('abort', onAbort);
    }
  });
}
