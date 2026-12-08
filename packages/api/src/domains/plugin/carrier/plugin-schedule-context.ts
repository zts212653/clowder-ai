import { AsyncLocalStorage } from 'node:async_hooks';

interface PluginScheduleContext {
  readonly pluginInstanceId: string;
  readonly contributionId: string;
  readonly occurrenceId: string;
  readonly scheduledAt?: string;
  readonly assignedCatId?: string | null;
  readonly signal: AbortSignal;
}

const executions = new AsyncLocalStorage<PluginScheduleContext>();

export function withPluginScheduleContext<T>(context: PluginScheduleContext, work: () => Promise<T>): Promise<T> {
  context.signal.throwIfAborted();
  return executions.run(Object.freeze(context), work);
}

export function currentPluginScheduleContext(pluginInstanceId: string): PluginScheduleContext | undefined {
  const context = executions.getStore();
  return context?.pluginInstanceId === pluginInstanceId ? context : undefined;
}
