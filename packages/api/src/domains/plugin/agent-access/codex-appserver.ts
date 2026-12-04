import {
  AGENT_ACCESS_PLUGIN_ID,
  agentAccessCodexAppServerNotificationProjectionSchema,
} from '@clowder-ai/agent-contract';
import type { CodexAppServerNotificationProjection } from '../../cats/services/agents/providers/codex-app-server-notification-projection.js';
import type { PluginRuntimeCarrierRouter } from '../carrier/runtime-carrier.js';
import type { PluginInventoryStore } from '../host-inventory/ports.js';

/**
 * Load the package's static notification method table once per activation.
 *
 * This is deliberately not an event handler: an ordinary turn never calls the
 * Worker per notification. The returned table is pinned to the activation that
 * produced it; a replacement rejects `assertCurrent` instead of mixing tables.
 */
export function createAgentAccessCodexAppServerNotificationProjection(
  inventory: Pick<PluginInventoryStore, 'readCurrentAuthority'>,
  runtime: Pick<PluginRuntimeCarrierRouter, 'invoke' | 'exposesAction'>,
) {
  let cachedKey: string | undefined;
  let cached: Promise<CodexAppServerNotificationProjection | undefined> | undefined;

  return async (): Promise<CodexAppServerNotificationProjection | undefined> => {
    const authority = await inventory.readCurrentAuthority(AGENT_ACCESS_PLUGIN_ID);
    const instance = authority?.instance;
    if (!instance || instance.activationState !== 'enabled' || instance.runtimeState !== 'healthy') return undefined;
    const key = [instance.pluginInstanceId, instance.packageDigest, instance.lifecycleRevision].join(':');
    if (cached && cachedKey === key) return cached;

    const { pluginInstanceId, packageDigest, lifecycleRevision } = instance;
    cachedKey = key;
    const loading = (async (): Promise<CodexAppServerNotificationProjection | undefined> => {
      if (runtime.exposesAction && !(await runtime.exposesAction(pluginInstanceId, 'projectNotifications')))
        return undefined;
      const raw = await runtime.invoke(pluginInstanceId, 'projectNotifications', {});
      const parsed = agentAccessCodexAppServerNotificationProjectionSchema.parse(raw);
      for (const ignored of parsed.ignoredMethods) {
        if (parsed.methods.includes(ignored) || Object.hasOwn(parsed.aliases, ignored))
          throw new Error('codex_notification_ignore_shadows_method');
      }
      for (const [alias, target] of Object.entries(parsed.aliases)) {
        if (parsed.methods.includes(alias)) throw new Error('codex_notification_alias_shadows_method');
        if (target !== 'item/agentMessage/delta') throw new Error('codex_notification_alias_target_forbidden');
        if (!parsed.methods.includes(target)) throw new Error('codex_notification_alias_target_unknown');
      }
      return {
        methods: new Set(parsed.methods),
        ignoredMethods: new Set(parsed.ignoredMethods),
        aliases: new Map(Object.entries(parsed.aliases)),
        async assertCurrent() {
          const current = (await inventory.readCurrentAuthority(AGENT_ACCESS_PLUGIN_ID))?.instance;
          if (
            current?.pluginInstanceId !== pluginInstanceId ||
            current.packageDigest !== packageDigest ||
            current.lifecycleRevision !== lifecycleRevision ||
            current.activationState !== 'enabled' ||
            current.runtimeState !== 'healthy'
          )
            throw new Error('session_implementation_unavailable');
        },
      };
    })().catch((error) => {
      if (cachedKey === key) cached = undefined;
      throw error;
    });
    cached = loading;
    return loading;
  };
}
