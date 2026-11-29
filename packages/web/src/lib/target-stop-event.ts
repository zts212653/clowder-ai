import type { ActiveExecutionProjection } from '@cat-cafe/shared';

const TARGET_STOPPING_EVENT = 'cat-cafe:target-stopping';

export interface TargetStoppingDetail {
  threadId: string;
  catId: string;
}

export function selectSameTargetExecutionSignature(
  executionsByKey: Readonly<Record<string, ActiveExecutionProjection>>,
  cancelPendingByKey: Readonly<Record<string, true>>,
  threadId: string,
  targetId: string,
): string {
  const entries: string[] = [];
  for (const [key, execution] of Object.entries(executionsByKey)) {
    if (execution.kind !== 'live_invocation') continue;
    if (execution.threadId !== threadId) continue;
    if (execution.catId !== targetId) continue;
    const turnId = execution.turnInvocationId ? execution.turnInvocationId : '';
    const canceling = cancelPendingByKey[key] ? ':canceling' : '';
    entries.push(`${execution.executionId}:${turnId}${canceling}`);
  }
  entries.sort();
  return entries.join('|');
}

export function dispatchTargetStoppingEvent(threadId: string, catId: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<TargetStoppingDetail>(TARGET_STOPPING_EVENT, {
      detail: { threadId, catId },
    }),
  );
}

export function notifySocketTargetStopping(msg: {
  type: string;
  threadId?: string;
  catId?: string;
  content?: string;
  errorCode?: string;
}): void {
  if (!msg.threadId || !msg.catId) return;
  if (msg.type === 'status' && msg.content === '正在停止，等待执行状态确认') {
    dispatchTargetStoppingEvent(msg.threadId, msg.catId);
    return;
  }
  if (
    msg.type === 'done' &&
    (msg.errorCode === 'cancelled' || msg.errorCode === 'canceled' || msg.errorCode === 'canceled_by_user')
  ) {
    dispatchTargetStoppingEvent(msg.threadId, msg.catId);
  }
}

export function subscribeTargetStoppingEvent(threadId: string, catId: string, onMatch: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<TargetStoppingDetail>).detail;
    if (!detail) return;
    if (detail.threadId !== threadId) return;
    if (detail.catId !== catId) return;
    onMatch();
  };
  window.addEventListener(TARGET_STOPPING_EVENT, listener);
  return () => window.removeEventListener(TARGET_STOPPING_EVENT, listener);
}
