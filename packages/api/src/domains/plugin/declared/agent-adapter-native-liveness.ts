import { PassThrough } from 'node:stream';
import type { LivenessWarningEvent } from '../../../utils/ProcessLivenessProbe.js';
import { mergeStreams } from '../../cats/services/agents/invocation/stream-merge.js';

/** Host-local tag. A serialized Worker event cannot supply it. */
export const nativeLivenessSignal = Symbol('nativeLivenessSignal');

export function createNativeLivenessStream(signal: AbortSignal | undefined) {
  const owner = new AbortController();
  const workerSignal = signal ? AbortSignal.any([signal, owner.signal]) : owner.signal;
  const warnings = new PassThrough({ objectMode: true });
  return {
    workerSignal,
    report({
      level,
      state,
      silenceDurationMs,
      cpuTimeMs,
      processAlive,
      firstEventAt,
      lastEventAt,
    }: LivenessWarningEvent) {
      if (workerSignal.aborted || warnings.destroyed || warnings.writableEnded) return;
      const content = JSON.stringify({
        type: 'liveness_warning',
        level,
        state,
        silenceDurationMs,
        cpuTimeMs,
        processAlive,
        firstEventAt,
        lastEventAt,
      });
      warnings.write({ [nativeLivenessSignal]: content });
    },
    merge(worker: AsyncIterable<unknown>) {
      const workerEvents = (async function* () {
        try {
          yield* worker;
        } finally {
          warnings.end();
        }
      })();
      return mergeStreams(
        [workerEvents, warnings],
        (_index, error) => {
          throw error;
        },
        // Only returning from the merge aborts and awaits this owned iterator. Caller abort still drains its terminal.
        { ownedControllerForIndex: (index) => (index === 0 ? owner : undefined) },
      );
    },
    dispose() {
      owner.abort();
      warnings.destroy();
    },
  };
}
