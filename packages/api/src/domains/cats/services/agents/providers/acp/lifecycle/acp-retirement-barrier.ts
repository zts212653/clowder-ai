import { AcpChildExitTimeout } from './acp-child-shutdown.js';

/** A removed pool entry is not proof that its process (or native writer) has exited. */
export class AcpRetirementBarrier {
  private readonly pending = new Map<string, Set<Promise<void>>>();

  track(key: string, close: () => Promise<void>): Promise<void> {
    const entries = this.pending.get(key) ?? new Set<Promise<void>>();
    this.pending.set(key, entries);
    const clear = () => {
      entries.delete(finished);
      if (entries.size === 0) this.pending.delete(key);
    };
    const finished = close().then(clear, (error: unknown) => {
      if (error instanceof AcpChildExitTimeout) void error.lateExit.then(clear);
      throw error;
    });
    entries.add(finished);
    // Keep failed retirement as a barrier. Ignoring it could admit a second native writer.
    void finished.catch(() => {});
    return finished;
  }

  async wait(key: string, retirementSignal?: AbortSignal): Promise<void> {
    retirementSignal?.throwIfAborted();
    let entries = this.pending.get(key);
    while (entries) {
      if (retirementSignal) {
        // Only direct child timeouts carry proof that can arrive after close() rejects.
        const pending = Promise.all(
          [...entries].map((entry) =>
            entry.catch((error: unknown) => {
              if (error instanceof AcpChildExitTimeout) return error.lateExit;
              throw error;
            }),
          ),
        );
        const listener = new AbortController();
        const aborted = new Promise<never>((_, reject) => {
          retirementSignal.addEventListener('abort', () => reject(retirementSignal.reason), {
            once: true,
            signal: listener.signal,
          });
        });
        await Promise.race([pending, aborted]).finally(() => listener.abort());
        retirementSignal.throwIfAborted();
      } else {
        await Promise.all(entries);
      }
      entries = this.pending.get(key);
    }
  }

  async drain(): Promise<void> {
    await Promise.all([...this.pending.values()].flatMap((entries) => [...entries]));
  }
}
