import { INDEX_THREADS_WRITE, memoryThreadIndexWriteResult } from '@clowder-ai/plugin-memory-contract/maintenance';
import { callMemoryOwner, type MemoryPluginHost } from '../memory-plugin-host.js';

/** Notify the Plugin of a canonical append or publication after the store commits it. */
export async function publishThreadSummaryDelta(
  provider: MemoryPluginHost,
  ownerUserId: string,
  threadId: string,
  content: string,
): Promise<void> {
  let signals = 0;
  const lower = content.toLowerCase();
  if (/(?:决定|agreed|kd-|decided|confirmed)/i.test(lower)) signals |= 1;
  if (/(?:\.ts|\.js|\.tsx|pr\s*#|commit|merge|diff)/i.test(lower)) signals |= 2;
  if (/(?:fix|bug|error|修复|报错)/i.test(lower)) signals |= 4;

  await callMemoryOwner(
    provider,
    {
      operation: INDEX_THREADS_WRITE,
      input: { kind: 'delta', threadId, tokens: Math.ceil(content.length / 4), signals },
    },
    memoryThreadIndexWriteResult,
    ownerUserId,
    { threadId },
  );
}
