import type { RememberItem } from '@cat-cafe/shared';
import type { InvocationRecord } from '../domains/cats/services/agents/invocation/InvocationRegistry.js';
import { messageFrom } from '../domains/cats/services/stores/message-from.js';
import type { IMessageStore } from '../domains/cats/services/stores/ports/MessageStore.js';
import type { ITurnExecutionStore } from '../domains/cats/services/stores/ports/TurnExecutionStore.js';
import { watcherMessageTime } from '../domains/concierge/watcher/panel/watcher-panel-context.js';

export function isWatcherMemoryInvocation(auth: InvocationRecord): boolean {
  return auth.toolExecutionPolicy?.mode === 'watcher' || auth.toolExecutionPolicy?.mode === 'watcher_panel';
}

/** Only the batch can lend a source proven by the actual observer/source execution pair. */
export async function watcherRememberSource(
  auth: InvocationRecord,
  item: RememberItem,
  messages: Pick<IMessageStore, 'getById'>,
  executions: Pick<ITurnExecutionStore, 'get'> | undefined,
): Promise<{ sourceMessageId?: string; error?: string }> {
  if (auth.toolExecutionPolicy?.mode !== 'watcher_panel' || (item.target !== 'profile' && item.target !== 'taste'))
    return {};
  // Exact-origin calls and existing correction commands remain governed by their domain owner.
  const supplied = item.payload.sourceMessageId;
  if (typeof supplied !== 'string' || supplied === (auth.originTriggerMessageId ?? auth.a2aTriggerMessageId)) return {};
  const denied = { error: 'watcher_memory_source_not_eligible' };
  const current = await executions?.get(auth.invocationId);
  const sourceId = current?.causal?.watcherSourceInvocationId;
  if (
    !current ||
    !sourceId ||
    current.invocationId !== auth.invocationId ||
    current.userId !== auth.userId ||
    current.threadId !== auth.threadId ||
    current.catId !== auth.catId ||
    current.executionKind !== 'watcher' ||
    current.status !== 'running' ||
    current.outputFence !== 'open' ||
    current.causal?.watcherPanelRoundId !== `wpr:${sourceId}` ||
    current.parentInvocationId !== `watcher-panel:wpr:${sourceId}:${auth.catId}` ||
    auth.parentInvocationId !== current.parentInvocationId
  )
    return denied;
  const source = await executions?.get(sourceId);
  const cutoffAt = source?.responseSettlement?.settledAt;
  if (
    !source ||
    source.invocationId !== sourceId ||
    source.userId !== auth.userId ||
    source.threadId !== auth.threadId ||
    source.executionKind !== 'ordinary' ||
    cutoffAt === undefined ||
    !Number.isFinite(cutoffAt)
  )
    return denied;
  const original = await messages.getById(supplied);
  if (
    !original ||
    original.userId !== auth.userId ||
    original.threadId !== auth.threadId ||
    original.deletedAt ||
    original._tombstone ||
    original.recall ||
    original.visibility === 'whisper' ||
    watcherMessageTime(original) > cutoffAt
  )
    return denied;
  const author = messageFrom(original);
  return author.kind === 'user' && author.userId === auth.userId ? { sourceMessageId: supplied } : denied;
}
