import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import { currentPluginOwnerRequestContext } from '../../domains/plugin/carrier/plugin-owner-request-context.js';
import type { WorktreeOwnerState } from './run-worktree-quarantine.js';

const id = z.string().uuid();
const command = z.discriminatedUnion('action', [
  z.object({ action: z.literal('restore'), id }).strict(),
  z.object({ action: z.literal('purge'), id, confirmItemId: id }).strict(),
  z.object({ action: z.literal('preview'), retain: z.number().int().min(0).max(1000) }).strict(),
]);
const item = z.object({
  id,
  name: z.string(),
  originalPath: z.string(),
  quarantinedAt: z.string(),
  purgeAfter: z.string(),
});
const result = z.union([
  z.object({ items: z.array(item) }),
  z.object({ state: z.enum(['restored', 'purged']) }),
  z.object({ reason: z.string() }),
  z.object({
    retain: z.number(),
    projects: z.array(
      z.object({
        projectPath: z.string(),
        decisions: z.array(
          z.object({
            path: z.string(),
            name: z.string(),
            decision: z.enum(['missing', 'verify', 'keep', 'isolate']),
            reason: z.string(),
            lastActivityAt: z.number().optional(),
          }),
        ),
      }),
    ),
  }),
]);
const message = z.discriminatedUnion('type', [
  z.object({ type: z.literal('result'), result }),
  z.object({
    type: z.literal('owner-state'),
    threadId: z.string(),
    userId: z.string(),
    repo: z.string(),
    path: z.string().optional(),
  }),
]);
type Action = z.infer<typeof command> | { action: 'list' };
export type WorktreeRetentionPort = { request(rawBody?: string): Promise<z.infer<typeof result>> };
export type WorktreeRetentionFactory = (instanceId: string, current: () => Promise<void>) => WorktreeRetentionPort;

export function createWorktreeRetentionFactory(options: {
  readonly scriptRoot: string;
  readonly repoRoots: () => Promise<string[]>;
  readonly readOwnerState: (
    threadId: string,
    userId: string,
    repo: string,
    path?: string,
  ) => Promise<WorktreeOwnerState | null>;
}): WorktreeRetentionFactory {
  return (instanceId, current) => ({
    async request(rawBody) {
      const owner = currentPluginOwnerRequestContext(instanceId);
      const identity = owner?.requestIdentity;
      if (
        !owner ||
        !identity ||
        identity.pluginId !== 'official.storage-governance' ||
        identity.pluginInstanceId !== instanceId ||
        identity.contributionId !== 'storage-governance.retention' ||
        identity.declaredPath !== 'retention' ||
        identity.path !== 'retention'
      )
        throw new Error('Worktree retention requires its declared owner request');
      const assertCurrent = async () => {
        await current();
        await owner.assertCurrent();
      };
      await assertCurrent();
      let action: Action = { action: 'list' };
      if (identity.method === 'POST' && owner.operation === 'write') {
        if (
          typeof rawBody !== 'string' ||
          Buffer.byteLength(rawBody) > 1024 ||
          createHash('sha256').update(rawBody).digest('hex') !== identity.bodyDigest
        )
          return { reason: 'invalid-request' };
        const input = command.safeParse(JSON.parse(rawBody));
        if (!input.success || (input.data.action === 'purge' && input.data.confirmItemId !== input.data.id))
          return { reason: 'confirm-item' };
        action = input.data;
      } else if (identity.method !== 'GET' || owner.operation !== 'read' || rawBody !== undefined)
        return { reason: 'invalid-request' };
      const repos = await options.repoRoots();
      await assertCurrent();
      const worker = new Worker(join(options.scriptRoot, 'scripts/worktree-owner-retention.mjs'), {
        workerData: { mode: 'owner-retention', options: { repos, userId: owner.userId, action } },
        execArgv: [],
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      });
      return new Promise<z.infer<typeof result>>((resolve, reject) => {
        worker.on('message', async (raw: unknown) => {
          try {
            const next = message.parse(raw);
            await assertCurrent();
            if (next.type === 'result') {
              resolve(next.result);
              return;
            }
            const state =
              next.userId === owner.userId && repos.includes(next.repo)
                ? await options.readOwnerState(next.threadId, owner.userId, next.repo, next.path)
                : null;
            await assertCurrent();
            worker.postMessage(state && { ...state, userId: owner.userId });
          } catch (error) {
            void worker.terminate();
            reject(error);
          }
        });
        worker.once('error', reject);
        worker.once('exit', () => reject(new Error('Worktree inspection stopped before its receipt')));
      });
    },
  });
}
