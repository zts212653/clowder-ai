import type { IInvocationRecordStore } from './ports/InvocationRecordStore.js';
import { DEFAULT_THREAD_ID, type IThreadStore } from './ports/ThreadStore.js';
import type { ITurnExecutionStore } from './ports/TurnExecutionStore.js';

export type InvocationOwnership = { kind: 'owned'; threadId: string } | { kind: 'foreign' } | { kind: 'unverified' };

export async function resolveInvocationOwner(
  invocationRecords: Pick<IInvocationRecordStore, 'get'>,
  turnExecutions: Pick<ITurnExecutionStore, 'get'>,
  ownerUserId: string,
  invocationId: string,
): Promise<InvocationOwnership> {
  const invocation = await invocationRecords.get(invocationId);
  if (invocation)
    return invocation.userId === ownerUserId ? { kind: 'owned', threadId: invocation.threadId } : { kind: 'foreign' };
  const child = await turnExecutions.get(invocationId);
  if (!child) return { kind: 'unverified' };
  if (child.userId !== ownerUserId) return { kind: 'foreign' };
  const parent = await invocationRecords.get(child.parentInvocationId);
  return parent?.userId === ownerUserId && parent.threadId === child.threadId
    ? { kind: 'owned', threadId: child.threadId }
    : { kind: 'unverified' };
}

export interface InvocationReaders {
  invocationRecordStore?: Pick<IInvocationRecordStore, 'get'>;
  turnExecutionStore?: Pick<ITurnExecutionStore, 'get'>;
}
export type InvocationReadFailure = { status: 403 | 404 | 409 | 503; error: string };
export type InvocationAdmission = { status: 200; consumerCatIds: readonly string[] } | InvocationReadFailure;

export async function admitInvocationThread(
  threadStore: Pick<IThreadStore, 'get' | 'list'> | undefined,
  userId: string,
  threadId: string,
): Promise<InvocationReadFailure | null> {
  if (!threadStore) return { status: 503, error: 'Thread store unavailable' };
  const thread = await threadStore.get(threadId);
  if (!thread || thread.deletedAt) return { status: 404, error: 'Thread not found' };
  if (thread.createdBy === userId) return null;
  if (
    thread.createdBy === 'system' &&
    (thread.id === DEFAULT_THREAD_ID || (await threadStore.list(userId)).some((item) => item.id === threadId))
  )
    return null;
  return { status: 403, error: 'Forbidden' };
}

/** Parent and per-cat child invocations share this canonical owner/thread fence. */
export async function admitOwnedInvocation(
  readers: InvocationReaders,
  userId: string,
  threadId: string,
  invocationId: string,
): Promise<InvocationAdmission> {
  if (!readers.invocationRecordStore || !readers.turnExecutionStore)
    return { status: 503, error: 'Invocation resolver unavailable' };
  const invocation = await readers.invocationRecordStore.get(invocationId);
  const child = invocation ? null : await readers.turnExecutionStore.get(invocationId);
  const scope = invocation ?? child;
  if (!scope) return { status: 404, error: 'Invocation not found' };
  if (scope.userId !== userId) return { status: 403, error: 'Forbidden' };
  if (scope.threadId !== threadId) return { status: 404, error: 'Invocation not found in thread' };
  if (child) {
    const parent = await readers.invocationRecordStore.get(child.parentInvocationId);
    if (!parent) return { status: 404, error: 'Invocation parent not found' };
    if (parent.userId !== userId) return { status: 403, error: 'Forbidden' };
    if (parent.threadId !== threadId) return { status: 409, error: 'Invocation parent scope mismatch' };
  }
  return { status: 200, consumerCatIds: invocation?.targetCats ?? (child ? [child.catId] : []) };
}
