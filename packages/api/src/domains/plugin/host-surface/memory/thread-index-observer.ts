import { INDEX_THREADS_OBSERVE } from '@clowder-ai/plugin-memory-contract/maintenance';
import { z } from 'zod';
import { createTimelineChanges } from '../../../cats/services/stores/shared/timeline-changes.js';
import { callMemoryOwner, type MemoryPluginHost } from './memory-plugin-host.js';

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
  async function deliver(threadId: string, revision: string, messageId?: string, immediate?: true) {
    const active = provider.activationSignal();
    if (!active || active.aborted) return;
    // MemoryPluginHost combines this deadline with the binding's cancellation signal.
    await callMemoryOwner(
      provider,
      { operation: INDEX_THREADS_OBSERVE, input: { threadId, messageId, immediate } },
      z.null(),
      ownerUserId,
      { threadId, ownerAuthProvenance: 'strict', signal: AbortSignal.timeout(5_000) },
    );
    if (!active.aborted) await changes.acknowledge(threadId, revision);
  }

  const observe: ThreadIndexObserver = async ({ userId, threadId, messageId, immediate }) => {
    if (userId !== ownerUserId || !threadId) return;
    const revision = await changes.mark(threadId);
    await deliver(threadId, revision, messageId, immediate);
  };

  async function replay() {
    const active = provider.activationSignal();
    if (!active) return;
    let failures = 0;
    for await (const [threadId, revision] of changes.pending()) {
      if (active.aborted) return;
      try {
        // Fetch the current authorized timeline, including edits and withdrawals.
        await deliver(threadId, revision, undefined, true);
      } catch {
        failures++;
      }
    }
    if (failures && !active.aborted) throw new Error(`${failures} timeline changes still pending`);
  }

  return Object.assign(observe, { replay });
}
