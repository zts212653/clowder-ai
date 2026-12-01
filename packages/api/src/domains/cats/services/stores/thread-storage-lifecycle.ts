import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { IThreadStore } from './ports/ThreadStore.js';

const threadId = z.string().min(1).max(200);
const identity = z.string().uuid();
const intent = z.enum(['archive', 'unarchive']);
const request = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list-archived') }).strict(),
  z.object({ action: z.literal('plan'), threadId, intent }).strict(),
  z.object({ action: z.literal('apply'), planId: identity, operationId: identity, selectedIds: z.tuple([]) }).strict(),
]);
const planSchema = z.object({
  threadId,
  intent,
  owner: z.string(),
  instanceId: z.string(),
  archiveOperationId: identity.nullable(),
  issuedAt: z.number().int(),
  expiresAt: z.number().int(),
});
const receiptSchema = z.object({
  state: z.literal('applied'),
  planId: identity,
  operationId: identity,
  threadId,
  archivedAt: z.number().int().nullable(),
});
const pendingSchema = z.object({ state: z.literal('pending'), planId: identity });

export function createThreadStorageLifecycle(
  threads: Pick<IThreadStore, 'get' | 'list' | 'atomicMergeThreadMetadata'>,
  journal: {
    get(namespace: string, key: string): Promise<{ revision: number; value: unknown } | undefined>;
    compareAndSet(
      namespace: string,
      key: string,
      revision: number | null,
      value: unknown,
    ): Promise<{ applied: boolean }>;
  },
  now = Date.now,
) {
  const applying = new Set<string>();
  const namespace = 'host.conversation-lifecycle';
  return async (raw: unknown, scope: { owner: string; instanceId: string; assertCurrent(): Promise<void> }) => {
    const parsed = request.safeParse(raw);
    if (!parsed.success) return { reason: 'invalid-request' };
    const action = parsed.data;
    const scopeKey = createHash('sha256')
      .update(JSON.stringify([scope.owner, scope.instanceId]))
      .digest('hex');
    const key = (kind: string, id: string) => `${kind}:${scopeKey}:${id}`;
    await scope.assertCurrent();
    if (action.action === 'list-archived') {
      const rows = await threads.list(scope.owner);
      await scope.assertCurrent();
      return {
        archived: rows
          .filter((thread) => thread.createdBy === scope.owner && thread.threadMetadata?.storageArchive?.at)
          .slice(0, 50)
          .map((thread) => ({ threadId: thread.id, title: thread.title })),
      };
    }
    if (action.action === 'plan') {
      const thread = await threads.get(action.threadId);
      if (
        !thread ||
        thread.createdBy !== scope.owner ||
        thread.deletedAt ||
        thread.systemKind ||
        thread.connectorHubState
      )
        return { reason: 'thread-unavailable' };
      const issuedAt = now();
      const id = randomUUID();
      const plan = {
        threadId: thread.id,
        intent: action.intent,
        owner: scope.owner,
        instanceId: scope.instanceId,
        archiveOperationId: thread.threadMetadata?.storageArchive?.operationId ?? null,
        issuedAt,
        expiresAt: issuedAt + 300_000,
      };
      await scope.assertCurrent();
      const saved = await journal.compareAndSet(namespace, key('plan', id), null, plan);
      return saved.applied
        ? { planId: id, title: thread.title, intent: plan.intent, selectedIds: [], expiresAt: plan.expiresAt }
        : { reason: 'plan-unavailable' };
    }

    const receiptKey = key('receipt', action.operationId);
    let stored = await journal.get(namespace, receiptKey);
    if (stored) {
      const receipt = z.union([receiptSchema, pendingSchema]).parse(stored.value);
      await scope.assertCurrent();
      if (receipt.planId !== action.planId) return { reason: 'operation-conflict' };
      if (receipt.state === 'applied') return receipt;
    }
    const match = planSchema.safeParse((await journal.get(namespace, key('plan', action.planId)))?.value);
    if (!match.success || match.data.owner !== scope.owner || match.data.instanceId !== scope.instanceId)
      return { reason: 'plan-unavailable' };
    const plan = match.data;
    if (applying.has(plan.threadId)) return { reason: 'operation-running' };
    applying.add(plan.threadId);
    try {
      const thread = await threads.get(plan.threadId);
      if (
        !thread ||
        thread.createdBy !== scope.owner ||
        thread.deletedAt ||
        thread.systemKind ||
        thread.connectorHubState
      )
        return { reason: 'thread-unavailable' };
      const old = thread.threadMetadata?.storageArchive;
      const archivedAt = plan.intent === 'archive' ? plan.issuedAt : null;
      const applied = old?.operationId === action.operationId && old.at === archivedAt;
      if (!applied && plan.expiresAt <= now()) return { reason: 'plan-expired' };
      if (!applied && (old?.operationId ?? null) !== plan.archiveOperationId) return { reason: 'thread-changed' };
      await scope.assertCurrent();
      if (!stored) {
        const reserved = await journal.compareAndSet(namespace, receiptKey, null, {
          state: 'pending',
          planId: action.planId,
        });
        if (!reserved.applied) return { reason: 'operation-running' };
        stored = await journal.get(namespace, receiptKey);
        if (!stored) return { reason: 'operation-unavailable' };
        await scope.assertCurrent();
      }
      if (!applied) {
        await threads.atomicMergeThreadMetadata(thread.id, {
          storageArchive: { at: archivedAt, operationId: action.operationId },
        });
      }
      const receipt = {
        state: 'applied' as const,
        planId: action.planId,
        operationId: action.operationId,
        threadId: thread.id,
        archivedAt,
      };
      await journal.compareAndSet(namespace, receiptKey, stored.revision, receipt);
      await scope.assertCurrent();
      return receipt;
    } finally {
      applying.delete(plan.threadId);
    }
  };
}

export type ThreadStorageLifecycle = ReturnType<typeof createThreadStorageLifecycle>;
