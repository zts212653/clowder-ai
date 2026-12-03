import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ManagedTranscriptTrash } from './managed-transcript-trash.js';
import { DEFAULT_THREAD_ID, type IThreadStore, type Thread } from './ports/ThreadStore.js';

function isStorageSystemThread(thread: Thread) {
  // New Hosts normalize v1 Hub records to systemKind. Older Runtime builds still return the field.
  return Boolean(thread.systemKind || ('connectorHubState' in thread && thread.connectorHubState));
}

const threadId = z.string().min(1).max(200);
const identity = z.string().uuid();
const intent = z.enum(['archive', 'unarchive', 'trash', 'restore']);
const request = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('list-archived'),
      query: z.string().trim().max(200).optional(),
      project: z.string().trim().max(500).optional(),
      offset: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z.object({ action: z.literal('list-trash'), offset: z.number().int().nonnegative().optional() }).strict(),
  z.object({ action: z.literal('plan'), threadId, intent }).strict(),
  z.object({ action: z.literal('apply'), planId: identity, operationId: identity, selectedIds: z.tuple([]) }).strict(),
]);
const planSchema = z.object({
  threadId,
  intent,
  owner: z.string(),
  instanceId: z.string(),
  lease: identity.optional(),
  archiveOperationId: identity.nullable(),
  deletedAt: z.number().int().nullable(),
  trashRevision: z.number().int().nullable(),
  transcriptIdentity: z.string().nullable(),
  issuedAt: z.number().int(),
  expiresAt: z.number().int(),
});
const receiptSchema = z.object({
  state: z.literal('applied'),
  planId: identity,
  operationId: identity,
  threadId,
  archivedAt: z.number().int().nullable(),
  deletedAt: z.number().int().nullable().optional(),
});
const pendingSchema = z.object({ state: z.literal('pending'), planId: identity });
const trashSchema = z.object({
  phase: z.enum(['staging', 'trashed', 'restoring', 'restored']),
  operationId: identity,
  planId: identity,
  instanceId: z.string(),
  archiveId: identity,
  transcriptIdentity: z.string().nullable(),
});

type Scope = { owner: string; instanceId: string; lease?: string; assertCurrent(): Promise<void> };
type Action = z.infer<typeof request>;

export function createThreadStorageLifecycle(
  threads: Pick<IThreadStore, 'get' | 'list' | 'listDeleted' | 'softDelete' | 'restore' | 'atomicMergeThreadMetadata'>,
  journal: {
    get(namespace: string, key: string): Promise<{ revision: number; value: unknown } | undefined>;
    compareAndSet(
      namespace: string,
      key: string,
      revision: number | null,
      value: unknown,
    ): Promise<{ applied: boolean; revision?: number }>;
  },
  recycle?: {
    transcripts: ManagedTranscriptTrash;
    guard(threadId: string, userId: string): Promise<(() => void) | undefined>;
    onTrashed?(thread: Thread, owner: string, operationId: string): void;
  },
  now = Date.now,
) {
  const applying = new Set<string>();
  const namespace = 'host.conversation-lifecycle';
  const trashKey = (owner: string, id: string) =>
    'trash:' +
    createHash('sha256')
      .update(JSON.stringify([owner, id]))
      .digest('hex');
  const run = async (raw: unknown, scope: Scope) => {
    const parsed = request.safeParse(raw);
    if (!parsed.success) return { reason: 'invalid-request' };
    const action = parsed.data;
    await scope.assertCurrent();
    if (action.action === 'list-trash') {
      const retained = await threads.listDeleted(scope.owner);
      await scope.assertCurrent();
      const owned = retained.filter((thread) => thread.createdBy === scope.owner && !isStorageSystemThread(thread));
      const offset = action.offset ?? 0;
      const end = offset + 50;
      return {
        trash: owned
          .slice(offset, end)
          .map((thread) => ({ threadId: thread.id, title: thread.title, deletedAt: thread.deletedAt })),
        nextOffset: end < owned.length ? end : null,
      };
    }
    if (action.action === 'list-archived') {
      const rows = await threads.list(scope.owner);
      await scope.assertCurrent();
      const query = action.query?.toLowerCase() ?? '';
      const project = action.project?.toLowerCase() ?? '';
      const offset = action.offset ?? 0;
      const archived = rows.filter(
        (thread) =>
          thread.createdBy === scope.owner &&
          thread.threadMetadata?.storageArchive?.at &&
          (thread.title ?? '').toLowerCase().includes(query) &&
          thread.projectPath.toLowerCase().includes(project),
      );
      const end = offset + 50;
      return {
        archived: archived
          .slice(offset, end)
          .map((thread) => ({ threadId: thread.id, title: thread.title, projectPath: thread.projectPath })),
        nextOffset: end < archived.length ? end : null,
      };
    }
    return action.action === 'plan' ? prepare(action, scope) : apply(action, scope);
  };

  function scopeKey(scope: Scope, kind: string, id: string) {
    const ownerInstance = createHash('sha256')
      .update(JSON.stringify([scope.owner, scope.instanceId]))
      .digest('hex');
    return `${kind}:${ownerInstance}:${id}`;
  }

  async function prepare(action: Extract<Action, { action: 'plan' }>, scope: Scope) {
    const thread = await threads.get(action.threadId);
    if (!thread || thread.id === DEFAULT_THREAD_ID || thread.createdBy !== scope.owner || isStorageSystemThread(thread))
      return { reason: 'thread-unavailable' };
    const moves = action.intent === 'trash' || action.intent === 'restore';
    if (moves && !recycle) return { reason: 'lifecycle-unavailable' };
    const trash = moves ? await journal.get(namespace, trashKey(scope.owner, thread.id)) : undefined;
    const previous = trash ? trashSchema.parse(trash.value) : undefined;
    const undoInterruptedTrash = previous?.phase === 'staging' && action.intent === 'restore';
    if (!undoInterruptedTrash && (previous?.phase === 'staging' || previous?.phase === 'restoring')) {
      const resuming = action.intent === (previous.phase === 'staging' ? 'trash' : 'restore');
      if (!resuming) return { reason: 'operation-running' };
      let planId = previous.planId;
      if (previous.instanceId !== scope.instanceId) {
        const priorScope = { ...scope, instanceId: previous.instanceId };
        const prior = planSchema.safeParse((await journal.get(namespace, scopeKey(priorScope, 'plan', planId)))?.value);
        if (!prior.success) return { reason: 'plan-unavailable' };
        planId = randomUUID();
        await scope.assertCurrent();
        const saved = await journal.compareAndSet(namespace, scopeKey(scope, 'plan', planId), null, {
          ...prior.data,
          instanceId: scope.instanceId,
          lease: scope.lease,
        });
        if (!saved.applied) return { reason: 'plan-unavailable' };
      }
      await scope.assertCurrent();
      return {
        planId,
        operationId: previous.operationId,
        title: thread.title,
        intent: action.intent,
        selectedIds: [],
        transcript: previous.transcriptIdentity !== null,
        worktrees: thread.threadMetadata?.worktrees ?? [],
      };
    }
    if (!undoInterruptedTrash && Boolean(thread.deletedAt) !== (action.intent === 'restore'))
      return { reason: 'thread-unavailable' };
    const transcript =
      action.intent === 'trash'
        ? await recycle?.transcripts.inspect(thread.id)
        : previous?.phase === 'trashed' || undoInterruptedTrash
          ? previous.transcriptIdentity
          : null;
    if (transcript === false) return { reason: 'transcript-unavailable' };
    const issuedAt = now();
    const id = randomUUID();
    const plan = {
      threadId: thread.id,
      intent: action.intent,
      owner: scope.owner,
      instanceId: scope.instanceId,
      lease: scope.lease,
      archiveOperationId: thread.threadMetadata?.storageArchive?.operationId ?? null,
      deletedAt: thread.deletedAt ?? null,
      trashRevision: trash?.revision ?? null,
      transcriptIdentity: transcript ?? null,
      issuedAt,
      expiresAt: issuedAt + 300_000,
    };
    await scope.assertCurrent();
    const saved = await journal.compareAndSet(namespace, scopeKey(scope, 'plan', id), null, plan);
    return saved.applied
      ? {
          planId: id,
          title: thread.title,
          intent: plan.intent,
          selectedIds: [],
          expiresAt: plan.expiresAt,
          ...(moves
            ? { transcript: plan.transcriptIdentity !== null, worktrees: thread.threadMetadata?.worktrees ?? [] }
            : {}),
        }
      : { reason: 'plan-unavailable' };
  }

  async function apply(action: Extract<Action, { action: 'apply' }>, scope: Scope) {
    const receiptKey = scopeKey(scope, 'receipt', action.operationId);
    let stored = await journal.get(namespace, receiptKey);
    if (stored) {
      const receipt = z.union([receiptSchema, pendingSchema]).parse(stored.value);
      await scope.assertCurrent();
      if (receipt.planId !== action.planId) return { reason: 'operation-conflict' };
      if (receipt.state === 'applied') return receipt;
    }
    const match = planSchema.safeParse((await journal.get(namespace, scopeKey(scope, 'plan', action.planId)))?.value);
    if (!match.success || match.data.owner !== scope.owner || match.data.instanceId !== scope.instanceId)
      return { reason: 'plan-unavailable' };
    const plan = match.data;
    const moves = plan.intent === 'trash' || plan.intent === 'restore';
    if (moves && !recycle) return { reason: 'lifecycle-unavailable' };
    if (applying.has(plan.threadId)) return { reason: 'operation-running' };
    applying.add(plan.threadId);
    let release: (() => void) | undefined;
    try {
      const thread = await threads.get(plan.threadId);
      if (
        !thread ||
        thread.id === DEFAULT_THREAD_ID ||
        thread.createdBy !== scope.owner ||
        (!moves && thread.deletedAt) ||
        isStorageSystemThread(thread)
      )
        return { reason: 'thread-unavailable' };
      const old = thread.threadMetadata?.storageArchive;
      const archivedAt = moves ? (old?.at ?? null) : plan.intent === 'archive' ? plan.issuedAt : null;
      const trashAddress = trashKey(scope.owner, thread.id);
      const trash = moves ? await journal.get(namespace, trashAddress) : undefined;
      const marking = trash ? trashSchema.parse(trash.value) : undefined;
      const resumed = moves
        ? marking?.operationId === action.operationId &&
          (plan.intent === 'trash'
            ? marking.phase === 'staging' || marking.phase === 'trashed'
            : marking.phase === 'restoring' || marking.phase === 'restored')
        : old?.operationId === action.operationId && old.at === archivedAt;
      if (!resumed && plan.expiresAt <= now()) return { reason: 'plan-expired' };
      if (!resumed && plan.lease !== scope.lease) return { reason: 'plan-revoked' };
      if (
        !resumed &&
        ((old?.operationId ?? null) !== plan.archiveOperationId ||
          (thread.deletedAt ?? null) !== plan.deletedAt ||
          (trash?.revision ?? null) !== plan.trashRevision)
      )
        return { reason: 'thread-changed' };
      if (moves) {
        release = await recycle?.guard(thread.id, scope.owner);
        if (!release) return { reason: 'thread-working' };
      }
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
      let deletedAt = thread.deletedAt ?? null;
      if (recycle && (plan.intent === 'trash' || plan.intent === 'restore')) {
        const result = await moveRetainedThread(
          recycle,
          plan.intent,
          action,
          scope,
          plan,
          thread,
          trash,
          marking,
          resumed,
        );
        if (result.reason) return { reason: result.reason };
        deletedAt = result.deletedAt ?? null;
      } else if (!resumed) {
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
        ...(moves ? { deletedAt } : {}),
      };
      await journal.compareAndSet(namespace, receiptKey, stored.revision, receipt);
      await scope.assertCurrent();
      return receipt;
    } finally {
      release?.();
      applying.delete(plan.threadId);
    }
  }

  async function moveRetainedThread(
    managed: NonNullable<typeof recycle>,
    direction: 'trash' | 'restore',
    action: Extract<Action, { action: 'apply' }>,
    scope: Scope,
    plan: z.infer<typeof planSchema>,
    thread: NonNullable<Awaited<ReturnType<IThreadStore['get']>>>,
    trash: Awaited<ReturnType<typeof journal.get>>,
    marking: z.infer<typeof trashSchema> | undefined,
    resumed: boolean,
  ) {
    const trashAddress = trashKey(scope.owner, thread.id);
    let deletedAt = thread.deletedAt ?? null;
    const trashing = direction === 'trash';
    const completed = trashing ? 'trashed' : 'restored';
    if (!(resumed && marking?.phase === completed)) {
      if (trashing && !resumed && (await managed.transcripts.inspect(thread.id)) !== plan.transcriptIdentity)
        return { reason: 'transcript-changed' };
      const inProgress = {
        phase: trashing ? 'staging' : 'restoring',
        operationId: action.operationId,
        planId: action.planId,
        instanceId: scope.instanceId,
        archiveId: trashing ? action.operationId : (marking?.archiveId ?? action.operationId),
        transcriptIdentity: plan.transcriptIdentity,
      };
      const staged = await journal.compareAndSet(namespace, trashAddress, trash?.revision ?? null, inProgress);
      if (!staged.applied || staged.revision === undefined) return { reason: 'operation-running' };
      if (inProgress.transcriptIdentity) {
        const reason = await managed.transcripts.move(
          thread.id,
          {
            operationId: inProgress.archiveId,
            identity: inProgress.transcriptIdentity,
          },
          direction,
          scope.assertCurrent,
        );
        if (reason) {
          if (!resumed)
            await journal.compareAndSet(
              namespace,
              trashAddress,
              staged.revision,
              marking ?? { ...inProgress, phase: 'restored', transcriptIdentity: null },
            );
          return { reason };
        }
      }
      await scope.assertCurrent();
      if (trashing && !thread.deletedAt) await threads.softDelete(thread.id);
      if (!trashing && thread.deletedAt) await threads.restore(thread.id);
      const updated = await threads.get(thread.id);
      if (!updated || Boolean(updated.deletedAt) !== trashing) return { reason: 'thread-changed' };
      deletedAt = updated.deletedAt ?? null;
      const finished = await journal.compareAndSet(namespace, trashAddress, staged.revision, {
        ...inProgress,
        phase: completed,
      });
      if (!finished.applied) return { reason: 'operation-running' };
      if (trashing) managed.onTrashed?.(thread, scope.owner, action.operationId);
    }
    return { deletedAt };
  }

  return Object.assign(run, {
    async retainedTranscriptPath(owner: string, threadId: string) {
      const entry = await journal.get(namespace, trashKey(owner, threadId));
      if (!entry || !recycle) return undefined;
      const item = trashSchema.parse(entry.value);
      if (item.phase === 'restored' || !item.transcriptIdentity) return undefined;
      return recycle.transcripts.lookup(item.archiveId, item.transcriptIdentity);
    },
    async restoreLinked(threadId: string, owner: string, requester: string) {
      const stored = await journal.get(namespace, trashKey(owner, threadId));
      if (!stored) return null;
      const item = trashSchema.parse(stored.value);
      if (item.phase === 'restored') return null;
      if (owner !== requester) return { reason: 'thread-unavailable' };
      const scope = {
        owner,
        instanceId: item.phase === 'restoring' ? item.instanceId : 'host-thread-route',
        assertCurrent: async () => {},
      };
      const plan = await prepare({ action: 'plan', threadId, intent: 'restore' }, scope);
      if (!plan.planId) return { reason: plan.reason ?? 'plan-unavailable' };
      const receipt = await apply(
        { action: 'apply', planId: plan.planId, operationId: plan.operationId ?? plan.planId, selectedIds: [] },
        scope,
      );
      return 'state' in receipt ? {} : { reason: receipt.reason };
    },
  });
}

export type ThreadStorageLifecycle = ReturnType<typeof createThreadStorageLifecycle>;
