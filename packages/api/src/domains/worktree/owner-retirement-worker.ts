import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { RetirementEntry } from './owner-retirement-admission.js';

async function qualifyGuard(
  entry: RetirementEntry | undefined,
  signal: SharedArrayBuffer,
  guard?: (entry: RetirementEntry) => Promise<void>,
) {
  let failure: Error | undefined;
  try {
    if (!guard || !entry) throw new Error('owner retirement guard missing');
    await guard(entry);
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
  }
  Atomics.store(new Int32Array(signal), 0, failure ? 2 : 1);
  Atomics.notify(new Int32Array(signal), 0);
  return failure;
}

/** Keep archive hashing and Git off the API event loop; recheck Host authority at native guards. */
export function runOwnerRetirementWorker(
  scriptRoot: string,
  data: Record<string, unknown>,
  guard?: (entry: RetirementEntry) => Promise<void>,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const signal = new SharedArrayBuffer(4);
    const worker = new Worker(join(scriptRoot, 'scripts/worktree-owner-retirement-worker.mjs'), {
      workerData: { ...data, signal },
      execArgv: [],
    });
    let finished = false;
    let guardFailure: Error | undefined;
    const finish = (error?: Error, result?: unknown) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      void worker.terminate();
      if (error) reject(error);
      else resolve(result);
    };
    const timeout = setTimeout(
      () => finish(new Error('owner retirement timed out; inspect the native receipt before retrying')),
      15 * 60_000,
    );
    worker.on(
      'message',
      async (message: {
        kind: string;
        entry?: RetirementEntry;
        result?: unknown;
        error?: string;
        recovery?: unknown;
      }) => {
        if (message.kind === 'guard') {
          guardFailure = await qualifyGuard(message.entry, signal, guard);
        } else if (message.kind === 'error') {
          const error = new Error(guardFailure?.message ?? message.error ?? 'native owner retirement failed');
          finish(Object.assign(error, message.recovery ? { recovery: message.recovery } : {}));
        } else if (message.kind === 'result') finish(undefined, message.result);
        else finish(new Error('invalid native retirement response'));
      },
    );
    worker.on('error', (error) => finish(error));
    worker.on('exit', (code) => {
      if (!finished) finish(new Error(`native retirement exited without a receipt (${code})`));
    });
  });
}
