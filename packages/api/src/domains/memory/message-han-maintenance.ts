import { tryRunMessageHanBatch } from './MemoryProcess.js';
import { maintainMessageHanBatch } from './message-han-index.js';
import type { SqliteEvidenceStore } from './SqliteEvidenceStore.js';

interface IndexLog {
  info(fields: object, message: string): void;
  warn(fields: object, message: string): void;
}

/** Only the primary message store installs this projection. Its writers get the queue back between batches. */
export function startMessageHanMaintenance(store: SqliteEvidenceStore, log: IndexLog): () => Promise<void> {
  const controller = new AbortController();
  const signal = controller.signal;
  let caughtUp = false;
  let announced = false;
  let timer: NodeJS.Timeout;
  let running: Promise<void> | undefined;
  const report = (level: 'info' | 'warn', fields: object, message: string) => {
    try {
      log[level](fields, message);
    } catch {
      /* The committed ready time is independently recoverable. */
    }
  };
  function schedule(ms: number) {
    if (!signal.aborted)
      timer = setTimeout(() => {
        running = tick();
      }, ms).unref();
  }
  async function tick() {
    try {
      const db = store.getDb();
      if (caughtUp && !db.prepare('SELECT 1 FROM message_han_pending LIMIT 1').get()) {
        schedule(1000);
        return;
      }
      const result = await store.runExclusive(async () => {
        signal.throwIfAborted();
        return store.usesIsolatedProcesses() ? tryRunMessageHanBatch(db.name, signal) : maintainMessageHanBatch(db);
      });
      if (!result) {
        schedule(100);
        return;
      }
      if (result.readyAt && !announced) {
        // readyAt survives restart. This log line's own time identifies this API's observation.
        report(
          'info',
          { readyAt: result.readyAt, segments: result.segments },
          result.newlyReady ? 'Chinese bigram index ready' : 'Chinese bigram index already ready',
        );
        announced = true;
      }
      caughtUp = !result.more;
      schedule(caughtUp ? 1000 : 25);
    } catch (error) {
      if (!signal.aborted) {
        report(
          'warn',
          { errorName: error instanceof Error ? error.name : 'unknown' },
          'Chinese bigram index batch will retry',
        );
        schedule(1000);
      }
    }
  }
  schedule(25);
  return async () => {
    clearTimeout(timer);
    controller.abort();
    await running;
  };
}
