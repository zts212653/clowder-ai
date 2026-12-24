/**
 * Single-flight coalescer for a topic-list refresh.
 *
 * - Concurrent `run()` calls share the in-flight refresh instead of firing another request.
 * - Any `run()` that arrives while one request is in flight schedules exactly one follow-up
 *   refresh after it settles, so repeated bursts (e.g. `message_created` events across many
 *   topics) collapse into one trailing refresh and every caller still resolves after fresh data.
 * - Callers keep their own `onFailure` callback: it is invoked with the error if the refresh
 *   they joined fails.
 */
export interface TopicRefreshWaiter<TFailure extends (error: unknown) => void = (error: unknown) => void> {
  resolve: () => void;
  onFailure?: TFailure;
}

export function createTopicRefreshCoalescer(
  runOnce: (onFailures: Array<((error: unknown) => void) | undefined>) => Promise<void>,
): (onFailure?: (error: unknown) => void) => Promise<void> {
  let inFlight: Promise<void> | null = null;
  let rerun = false;
  let waiters: TopicRefreshWaiter[] = [];

  return (onFailure?: (error: unknown) => void): Promise<void> => {
    if (inFlight) {
      rerun = true;
      return new Promise<void>((resolve) => {
        waiters.push({ resolve, onFailure });
      });
    }
    const run = (async () => {
      await runOnce([onFailure]);
      while (rerun) {
        rerun = false;
        const joined = waiters;
        waiters = [];
        await runOnce([onFailure, ...joined.map((w) => w.onFailure)]);
        for (const waiter of joined) waiter.resolve();
      }
      inFlight = null;
    })();
    inFlight = run;
    return run;
  };
}
