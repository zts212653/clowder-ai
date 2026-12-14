import { AsyncLocalStorage } from 'node:async_hooks';

interface ScheduledAction {
  readonly pluginInstanceId: string;
  readonly method: string;
  readonly contributionId: string;
  readonly occurrenceId: string;
  readonly scheduledAt?: string;
  readonly timeZone: string;
  readonly signal: AbortSignal;
  readonly deliver?: import('../../../infrastructure/scheduler/types.js').ExecuteContext['deliver'];
}

const occurrences = new AsyncLocalStorage<ScheduledAction>();

export function withScheduledAction<T>(action: ScheduledAction, invoke: () => Promise<T>): Promise<T> {
  action.signal.throwIfAborted();
  return occurrences.run(action, invoke);
}

export function currentScheduledAction(instanceId: string, method?: string) {
  const action = occurrences.getStore();
  return action?.pluginInstanceId === instanceId && (method === undefined || action.method === method)
    ? action
    : undefined;
}
