import type { SessionSealedPayload } from '@clowder-ai/plugin-contract';
import type { LifecycleHookRegistry } from './declared-lifecycle-hooks.js';
import { dispatchLifecycleNotification } from './dispatch-lifecycle-notification.js';

/** Post-seal delivery is best-effort and has no effect on the persisted session result. */
export async function dispatchSessionSealed(
  registry: LifecycleHookRegistry,
  event: SessionSealedPayload,
  onFailure: (pluginId: string, error: unknown) => void,
) {
  await dispatchLifecycleNotification(registry, 'session.sealed', event, onFailure);
}
