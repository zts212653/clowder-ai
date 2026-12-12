import { INDEX_THREADS_OBSERVE } from '@clowder-ai/plugin-memory-contract/maintenance';
import { z } from 'zod';
import { callMemoryOwner, type MemoryPluginHost } from './memory-plugin-host.js';

export type ThreadIndexObserver = (input: {
  readonly threadId: string;
  readonly userId: string;
  readonly messageId?: string;
  readonly immediate?: true;
}) => Promise<void>;

export function createThreadIndexObserver(provider: MemoryPluginHost, ownerUserId: string): ThreadIndexObserver {
  return async ({ userId, threadId, messageId, immediate }) => {
    if (userId !== ownerUserId || !provider.isReady()) return;
    await callMemoryOwner(
      provider,
      { operation: INDEX_THREADS_OBSERVE, input: { threadId, messageId, immediate } },
      z.null(),
      userId,
      { threadId, ownerAuthProvenance: 'strict', signal: AbortSignal.timeout(5_000) },
    );
  };
}
