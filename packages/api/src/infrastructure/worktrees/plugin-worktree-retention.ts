import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import { currentPluginOwnerRequestContext } from '../../domains/plugin/carrier/plugin-owner-request-context.js';
import type { PluginPrivateStoragePort } from '../../domains/plugin/host-surface/plugin-private-storage.js';
import type { WorktreeOwnerState } from './run-worktree-quarantine.js';

const id = z.string().uuid();
const isolationId = z.string().regex(/^worktree:[0-9a-f]{64}$/);
const candidate = z.object({
  repo: z.string(),
  itemId: isolationId,
  notice: z.object({
    kind: z.literal('merged-unfinished'),
    key: isolationId,
    threadId: z.string(),
    userId: z.string(),
    owner: z.string(),
    path: z.string(),
    head: z.string(),
    sourceRef: z.string(),
  }),
});
const settings = z
  .object({
    retain: z.number().int().min(0).max(1000),
    automatic: z.boolean(),
    promptManual: z.boolean(),
  })
  .strict();
const defaultSettings = { retain: 15, automatic: false, promptManual: true };
const storedSettings = z.object({ value: settings, revision: z.number().int().positive() });
const policyNamespace = 'host.worktree-governance';
export function createWorktreePolicyStore(storage: PluginPrivateStoragePort) {
  return {
    async get(userId: string) {
      const raw = await storage.get(policyNamespace, createHash('sha256').update(userId).digest('hex'));
      if (!raw) return { value: defaultSettings, revision: null };
      return storedSettings.parse(raw);
    },
    async set(userId: string, revision: number | null, value: z.infer<typeof settings>) {
      return storage.compareAndSet(policyNamespace, createHash('sha256').update(userId).digest('hex'), revision, value);
    },
  };
}

const command = z.discriminatedUnion('action', [
  z.object({ action: z.literal('restore'), id }).strict(),
  z.object({ action: z.literal('purge'), id, confirmItemId: id }).strict(),
  z.object({ action: z.literal('preview'), retain: z.number().int().min(0).max(1000) }).strict(),
  z.object({ action: z.literal('policy') }).strict(),
  z.object({ action: z.literal('isolate'), itemId: isolationId, confirmItemId: isolationId }).strict(),
  z
    .object({
      action: z.literal('save-policy'),
      expectedRevision: z.number().int().positive().nullable(),
      value: settings,
    })
    .strict(),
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
  z.object({ state: z.enum(['restored', 'purged', 'isolated']) }),
  z.object({ reason: z.string() }),
  z.object({ completed: z.array(z.unknown()) }),
  z.object({ value: settings, revision: z.number().int().positive().nullable() }),
  z.object({
    retain: z.number(),
    manual: z.array(candidate),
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
            activitySource: z.enum(['checkout', 'worktree-file', 'conversation']).optional(),
            isolationId: isolationId.optional(),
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
type ReadOwnerState = (
  threadId: string,
  userId: string,
  repo: string,
  path?: string,
) => Promise<WorktreeOwnerState | null>;
export type WorktreeRetentionPort = { request(rawBody?: string): Promise<z.infer<typeof result>> };
export type WorktreeRetentionFactory = (instanceId: string, current: () => Promise<void>) => WorktreeRetentionPort;

export function runOwnerWorktreeRetention(input: {
  scriptRoot: string;
  repos: string[];
  userId: string;
  action:
    | Exclude<Action, { action: 'policy' | 'save-policy' | 'isolate' }>
    | { action: 'isolate-eligible'; retain: number }
    | { action: 'isolate-one'; candidate: z.infer<typeof candidate> };
  readOwnerState: ReadOwnerState;
  assertCurrent: () => Promise<void>;
}) {
  const { scriptRoot, repos, userId, action, readOwnerState, assertCurrent } = input;
  const worker = new Worker(join(scriptRoot, 'scripts/worktree-owner-retention.mjs'), {
    workerData: { mode: 'owner-retention', options: { repos, userId, action } },
    execArgv: [],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  return new Promise<z.infer<typeof result>>((resolve, reject) => {
    let receiptReceived = false;
    worker.on('message', async (raw: unknown) => {
      try {
        const next = message.parse(raw);
        if (next.type === 'result') {
          receiptReceived = true;
          await assertCurrent();
          resolve(next.result);
          return;
        }
        await assertCurrent();
        const state =
          next.userId === userId && repos.includes(next.repo)
            ? await readOwnerState(next.threadId, userId, next.repo, next.path)
            : null;
        await assertCurrent();
        worker.postMessage(state && { ...state, userId });
      } catch (error) {
        void worker.terminate();
        reject(error);
      }
    });
    worker.once('error', reject);
    worker.once('exit', () => {
      if (!receiptReceived) reject(new Error('Worktree inspection stopped before its receipt'));
    });
  });
}

export function createWorktreeRetentionFactory(options: {
  readonly scriptRoot: string;
  readonly repoRoots: () => Promise<string[]>;
  readonly readOwnerState: ReadOwnerState;
  readonly policy?: ReturnType<typeof createWorktreePolicyStore>;
  readonly policyUserId?: string;
}): WorktreeRetentionFactory {
  return (instanceId, current) => {
    const previews = new Map<string, { retain: number; expiresAt: number; items: z.infer<typeof candidate>[] }>();
    return {
      async request(rawBody) {
        const owner = currentPluginOwnerRequestContext(instanceId);
        const identity = owner?.requestIdentity;
        const path = identity?.declaredPath;
        const policyRoute = path === 'worktree-policy';
        if (
          !owner ||
          !identity ||
          identity.pluginId !== 'official.storage-governance' ||
          identity.pluginInstanceId !== instanceId ||
          (!policyRoute && path !== 'retention') ||
          identity.contributionId !== `storage-governance.${path}` ||
          identity.path !== path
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
        if (action.action === 'policy' || action.action === 'save-policy') {
          if (!policyRoute) return { reason: 'invalid-request' };
          const policy = options.policy;
          if (!policy || owner.userId !== options.policyUserId) return { reason: 'policy-unavailable' };
          if (action.action === 'policy') return policy.get(owner.userId);
          const preview = previews.get(owner.userId);
          if (
            action.value.automatic &&
            (!preview || preview.retain !== action.value.retain || preview.expiresAt <= Date.now())
          ) {
            return { reason: 'preview-required' };
          }
          await assertCurrent();
          const saved = await policy.set(owner.userId, action.expectedRevision, action.value);
          return saved.applied ? policy.get(owner.userId) : { reason: 'policy-changed' };
        }
        if (policyRoute !== (action.action === 'isolate')) return { reason: 'invalid-request' };
        const repos = await options.repoRoots();
        await assertCurrent();
        const job = {
          scriptRoot: options.scriptRoot,
          repos,
          userId: owner.userId,
          assertCurrent,
          readOwnerState: options.readOwnerState,
        };
        if (action.action === 'isolate') {
          if (action.itemId !== action.confirmItemId) return { reason: 'confirm-item' };
          const preview = previews.get(owner.userId);
          const selected =
            preview && preview.expiresAt > Date.now()
              ? preview.items.find(({ itemId }) => itemId === action.itemId)
              : undefined;
          if (!selected || !repos.includes(selected.repo)) return { reason: 'preview-required' };
          const receipt = await runOwnerWorktreeRetention({
            ...job,
            action: { action: 'isolate-one', candidate: selected },
          });
          return 'completed' in receipt && receipt.completed.length > 0 ? { state: 'isolated' } : receipt;
        }
        const response = await runOwnerWorktreeRetention({
          ...job,
          action,
        });
        if (action.action === 'preview' && 'projects' in response) {
          previews.set(owner.userId, {
            retain: action.retain,
            expiresAt: Date.now() + 300_000,
            items: response.manual,
          });
          return { ...response, manual: [] };
        }
        return response;
      },
    };
  };
}
