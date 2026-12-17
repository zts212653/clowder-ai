import { addAbortListener } from 'node:events';
import type {
  LifecycleHookRegistry,
  LifecycleNotificationPayloads,
  LifecyclePayloadFor,
} from './declared-lifecycle-hooks.js';

/** Returns success only if every current recipient completed under its activation. */
export async function dispatchLifecycleNotification<Hook extends keyof LifecycleNotificationPayloads>(
  registry: LifecycleHookRegistry,
  hook: Hook,
  event: LifecyclePayloadFor<Hook>,
  onFailure: (pluginId: string, error: unknown) => void,
  lifetime?: AbortSignal,
): Promise<boolean> {
  const bindings = registry.bindings(hook);
  if (!bindings.length) return false;
  const delivered = await Promise.all(
    bindings.map(async (binding) => {
      const timeout = AbortSignal.timeout(Math.min(binding.timeoutMs ?? 5_000, 5_000));
      const signal = AbortSignal.any(lifetime ? [binding.lifetime, lifetime, timeout] : [binding.lifetime, timeout]);
      if (signal.aborted) return false;
      let listener: ReturnType<typeof addAbortListener> | undefined;
      const stopped = new Promise<never>((_resolve, reject) => {
        listener = addAbortListener(signal, () => reject(signal.reason));
      });
      try {
        await Promise.race([binding.invoke(event, signal), stopped]);
        return !signal.aborted;
      } catch (error) {
        if (!binding.lifetime.aborted && !lifetime?.aborted) onFailure(binding.pluginId, error);
        return false;
      } finally {
        listener?.[Symbol.dispose]();
      }
    }),
  );
  return delivered.every(Boolean);
}
