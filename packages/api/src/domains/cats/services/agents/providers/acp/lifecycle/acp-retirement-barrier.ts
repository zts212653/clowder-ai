import { AcpChildExitTimeout } from './acp-child-shutdown.js';

interface RetirementIdentity {
  retirementId: number;
  childPid?: number;
  retirementStartedAt: number;
}

interface RetirementWaitReceipt {
  waitStartedAt: number;
  elapsedMs: number;
  retirements: RetirementIdentity[];
  outcome: 'cleared' | 'aborted' | 'unconfirmed';
}

let nextRetirementId = 0;

/** Cancel this admission wait without cancelling the proof shared by other callers. */
export async function waitForAcpRetirement<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  signal.throwIfAborted();
  const listener = new AbortController();
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true, signal: listener.signal });
  });
  return await Promise.race([pending, aborted]).finally(() => listener.abort());
}

/** A removed pool entry is not proof that its process (or native writer) has exited. */
export class AcpRetirementBarrier {
  private readonly pending = new Map<string, Map<Promise<void>, RetirementIdentity>>();

  track(key: string, close: () => Promise<void>, childPid?: number): Promise<void> {
    const entries = this.pending.get(key) ?? new Map<Promise<void>, RetirementIdentity>();
    this.pending.set(key, entries);
    const identity = { retirementId: ++nextRetirementId, childPid, retirementStartedAt: Date.now() };
    const clear = () => {
      entries.delete(finished);
      if (entries.size === 0) this.pending.delete(key);
    };
    const finished = close().then(clear, (error: unknown) => {
      if (error instanceof AcpChildExitTimeout) void error.lateExit.then(clear, () => {});
      throw error;
    });
    entries.set(finished, identity);
    // Keep failed retirement as a barrier. Ignoring it could admit a second native writer.
    void finished.catch(() => {});
    return finished;
  }

  async wait(
    key: string,
    retirementSignal?: AbortSignal,
    observe?: (receipt: RetirementWaitReceipt) => void,
  ): Promise<void> {
    retirementSignal?.throwIfAborted();
    let entries = this.pending.get(key);
    if (!entries) return;
    const waitStartedAt = Date.now();
    const start = performance.now();
    const observed = new Set<RetirementIdentity>();
    let outcome: RetirementWaitReceipt['outcome'] = 'unconfirmed';
    try {
      while (entries) {
        entries.forEach((identity) => {
          observed.add(identity);
        });
        if (retirementSignal) {
          // Native stop timeouts carry proof that can arrive after close() rejects.
          const pending = Promise.all(
            [...entries.keys()].map((entry) =>
              entry.catch((error: unknown) => {
                if (error instanceof AcpChildExitTimeout) return error.lateExit;
                throw error;
              }),
            ),
          );
          await waitForAcpRetirement(pending, retirementSignal);
          retirementSignal.throwIfAborted();
        } else {
          await Promise.all(entries.keys());
        }
        entries = this.pending.get(key);
      }
      outcome = 'cleared';
    } catch (error) {
      if (retirementSignal?.aborted && error === retirementSignal.reason) outcome = 'aborted';
      throw error;
    } finally {
      observe?.({
        waitStartedAt,
        elapsedMs: Math.round(performance.now() - start),
        retirements: [...observed],
        outcome,
      });
    }
  }

  async drain(): Promise<void> {
    await Promise.all([...this.pending.values()].flatMap((entries) => [...entries.keys()]));
  }
}
