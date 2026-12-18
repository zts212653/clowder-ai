import { setImmediate } from 'node:timers/promises';
import { INDEX_THREADS_OBSERVE, type MemoryThreadIndexObserve } from '@clowder-ai/plugin-memory-contract/maintenance';
import { z } from 'zod';
import { createTimelineChanges } from '../../../cats/services/stores/shared/timeline-changes.js';
import { callMemoryOwner, type MemoryPluginHost } from './memory-plugin-host.js';

const LIVE_TIMEOUT_MS = 5_000;
// Match the memory plugin's thread-index maintenance budget for a background refresh.
const REPLAY_TIMEOUT_MS = 120_000;

export type ThreadIndexObserver = (input: {
  readonly threadId: string;
  readonly userId: string;
  readonly messageId?: string;
  readonly immediate?: true;
}) => Promise<void>;

export function createThreadIndexObserver(
  provider: MemoryPluginHost,
  ownerUserId: string,
  changes = createTimelineChanges(ownerUserId),
) {
  function activeReader() {
    return provider.supportsThreadObservation() ? provider.activationSignal() : undefined;
  }

  async function deliver(input: MemoryThreadIndexObserve['input'], revision: string, timeoutMs: number) {
    const active = activeReader();
    if (!active || active.aborted) return;
    const { threadId } = input;
    // MemoryPluginHost combines this deadline with the binding's cancellation signal.
    await callMemoryOwner(provider, { operation: INDEX_THREADS_OBSERVE, input }, z.null(), ownerUserId, {
      threadId,
      ownerAuthProvenance: 'strict',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!active.aborted) await changes.acknowledge(threadId, revision);
  }

  const observe: ThreadIndexObserver = async ({ userId, threadId, messageId, immediate }) => {
    if (userId !== ownerUserId || !threadId || provider.supportsThreadObservation() === false) return;
    const revision = await changes.mark(threadId);
    await deliver({ threadId, messageId, immediate }, revision, LIVE_TIMEOUT_MS);
  };

  async function replay() {
    const active = activeReader();
    if (!active) return;
    let failures = 0;
    for await (const [threadId, revision] of changes.pending()) {
      // Yield between threads so startup and live work can proceed. A stopped activation must not resume.
      await setImmediate();
      if (active.aborted) return;
      try {
        // A scheduled tick has no owner context for stored messages. Refresh while the scoped call is live.
        await deliver({ threadId, immediate: true }, revision, REPLAY_TIMEOUT_MS);
      } catch {
        failures++;
      }
    }
    if (failures && !active.aborted) throw new Error(`${failures} timeline changes still pending`);
  }

  return Object.assign(observe, { replay });
}
