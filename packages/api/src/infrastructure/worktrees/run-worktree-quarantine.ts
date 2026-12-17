import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';

const receiptSchema = z.object({
  kind: z.literal('merged-quarantined'),
  key: z.string().regex(/^worktree:[0-9a-f]{64}$/),
  path: z.string(),
  head: z.string(),
  sourceRef: z.string(),
  owner: z.string(),
  userId: z.string(),
  threadId: z.string(),
  archivePath: z.string(),
  restore: z.string(),
});
const messageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('owner-state') }),
  z.object({ type: z.literal('result'), result: z.union([receiptSchema, z.object({ reason: z.string() })]) }),
]);
export type WorktreeOwnerState = {
  owned: boolean;
  pinned: boolean;
  working: boolean;
  lastActiveAt?: number;
  shared?: boolean;
};
type Subject = Pick<
  z.infer<typeof receiptSchema>,
  'key' | 'path' | 'head' | 'sourceRef' | 'owner' | 'userId' | 'threadId'
>;
export async function runWorktreeQuarantine(
  repo: string,
  scriptRoot: string,
  notice: Subject,
  readOwnerState: () => Promise<WorktreeOwnerState | null>,
  signal: AbortSignal,
  queryEnv?: NodeJS.ProcessEnv,
) {
  const worker = new Worker(join(scriptRoot, 'scripts/worktree-notice-quarantine.mjs'), {
    workerData: { mode: 'quarantine-merged-notice', options: { repo, notice } },
    env: { ...process.env, ...queryEnv, GIT_OPTIONAL_LOCKS: '0' },
    execArgv: [],
  });
  return new Promise<z.infer<typeof receiptSchema> | { reason: string }>((resolve, reject) => {
    let settled = false;
    worker.on('message', async (raw: unknown) => {
      if (settled) return;
      try {
        const message = messageSchema.parse(raw);
        if (message.type === 'owner-state') {
          const state = signal.aborted ? null : await readOwnerState();
          worker.postMessage(signal.aborted ? null : state);
        } else {
          settled = true;
          resolve(message.result);
        }
      } catch (error) {
        settled = true;
        void worker.terminate();
        reject(error);
      }
    });
    worker.once('error', reject);
    worker.once('exit', () => {
      if (!settled) reject(new Error('quarantine inspection stopped before returning a receipt'));
    });
  });
}
