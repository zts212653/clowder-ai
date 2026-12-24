/**
 * Single-flight coalescer for a topic-list refresh.
 *
 * - Concurrent `run()` calls share the in-flight refresh instead of firing another request.
 * - Any `run()` that arrives while a round is in flight joins a single pending follow-up round,
 *   which starts after the current round settles.
 * - Each round settles only its own callers as soon as its request finishes: a caller never waits
 *   for follow-up rounds triggered by later events, and its `onFailure` callback fires only if the
 *   round it joined fails.
 */
export function createTopicRefreshCoalescer(
  runOnce: (onFailures: Array<((error: unknown) => void) | undefined>) => Promise<void>,
): (onFailure?: (error: unknown) => void) => Promise<void> {
  let active = false;
  let pending: Array<{ resolve: () => void; onFailure?: (error: unknown) => void }> = [];

  const drain = async () => {
    while (pending.length > 0) {
      const batch = pending;
      pending = [];
      try {
        await runOnce(batch.map((caller) => caller.onFailure));
      } catch (error) {
        for (const caller of batch) caller.onFailure?.(error);
      } finally {
        for (const caller of batch) caller.resolve();
      }
    }
    active = false;
  };

  return (onFailure?: (error: unknown) => void): Promise<void> => {
    return new Promise<void>((resolve) => {
      pending.push({ resolve, onFailure });
      if (active) return;
      active = true;
      void drain();
    });
  };
}
