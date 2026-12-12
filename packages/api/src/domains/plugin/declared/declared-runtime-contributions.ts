import { isDeepStrictEqual } from 'node:util';
import type { RedisClient } from '@cat-cafe/shared/utils';
import type {
  DirectToolContribution,
  LimbContribution,
  ScheduleContribution,
  WebhookContribution,
} from '@clowder-ai/plugin-contract';
import type { TaskExecutionAdmissionOutcome } from '../../../infrastructure/scheduler/TaskRunnerV2.js';
import type { TaskSpec_P1 } from '../../../infrastructure/scheduler/types.js';
import { LimbRegistry } from '../../limb/LimbRegistry.js';
import { loadLimbDeclaration } from '../../limb/limb-yaml-loader.js';
import { type InvokeContext, PluginLimbAdapter } from '../../limb/PluginLimbAdapter.js';
import type { PluginCallContext } from '../carrier/plugin-call-context.js';
import { withPluginOwnerWebhook } from '../carrier/plugin-owner-request-context.js';
import type { PluginRuntimeAdmission } from '../carrier/runtime-carrier.js';
import { ExternalPluginRuntimeError, type VerifiedPluginPackageLocator } from '../external-runtime/types.js';
import { allowsSessionArchiveRead } from '../host-surface/conversation/plugin-session-archives.js';
import { effectivePluginConfigurationValue } from '../manager/plugin-configuration-values.js';
import type { PluginRuntimeConfigurationPort } from '../manifest-configuration-projection.js';
import type { CloudConversationHostLease, CloudConversationHostRegistry } from './cloud-conversation-host-registry.js';
import type { AgentSessionProviderLifecycle } from './declared-agent-session-providers.js';
import {
  admitCloudConversationHosts,
  type DeclaredActionSurface,
  isCloudConversationHost,
  registerCloudConversationHosts,
} from './declared-cloud-conversation-hosts.js';
import {
  type DeclaredPluginTool,
  type DeclaredPluginToolCall,
  directToolSchema,
  invokeDeclaredDirectTool,
} from './declared-direct-tool-call.js';
import { resolvePackageFile } from './declared-resource-paths.js';
import { declaredScheduleTaskId, scheduleTask } from './declared-schedule-task.js';
import { type DeclaredPluginWebhook, resolveDeclaredWebhook, validateDeclaredWebhooks } from './declared-webhooks.js';
import {
  admitLifecycleHooks,
  isLifecycleHook,
  type LifecycleHookRegistry,
} from './lifecycle/declared-lifecycle-hooks.js';

export type { DeclaredPluginTool, DeclaredPluginToolCall } from './declared-direct-tool-call.js';
export type { DeclaredPluginWebhook } from './declared-webhooks.js';

export interface DeclaredScheduleTaskRunner {
  registerPostStart(task: TaskSpec_P1): void;
  unregister(taskId: string): boolean;
  triggerNow?(taskId: string): Promise<TaskExecutionAdmissionOutcome>;
}

export interface DeclaredRuntimeContributionHost {
  readonly agentSessionProviders?: AgentSessionProviderLifecycle;
  readonly memoryProvider?: import('../host-surface/memory/memory-plugin-host.js').MemoryPluginHost;
  readonly registerAgentAdapter?: (admission: PluginRuntimeAdmission) => (() => void) | undefined;
  readonly packages: VerifiedPluginPackageLocator;
  readonly limbRegistry?: LimbRegistry;
  readonly taskRunner?: DeclaredScheduleTaskRunner;
  readonly scheduleTimeZone?: () => string;
  readonly configuration: PluginRuntimeConfigurationPort;
  readonly redis?: RedisClient;
  /** F202 W2-3 h3b: without it, a package declaring `cloud-conversation-host` fails to activate. */
  readonly cloudConversationHosts?: CloudConversationHostRegistry;
  readonly lifecycleHooks?: LifecycleHookRegistry;
}

interface ActiveRuntimeContributions {
  readonly releaseAgentProvider?: () => Promise<void>;
  readonly unregisterAgentAdapter?: () => void;
  readonly lifetime: AbortController;
  readonly releaseLifecycleHooks?: () => void;
  readonly pluginId: string;
  readonly pluginInstanceId: string;
  readonly packageDigest: string;
  readonly limbNodeIds: readonly string[];
  readonly scheduleTaskIds: readonly string[];
  readonly tools: readonly DirectToolContribution[];
  readonly webhooks: readonly WebhookContribution[];
  readonly cloudHostLeases: readonly CloudConversationHostLease[];
  readonly invoke: InvokePluginAction;
  readonly webhook: DeliverPluginWebhook;
}

type InvokePluginAction = (pluginInstanceId: string, method: string, params: unknown) => Promise<unknown>;
type DeliverPluginWebhook = (
  pluginInstanceId: string,
  contributionId: string,
  request: Readonly<Record<string, unknown>>,
) => Promise<unknown>;

/**
 * Runtime-only declarations live exactly as long as the package activation. Static resources
 * (skill/MCP) deliberately live outside this registry because Host shutdown must not remove them.
 */
export class DeclaredRuntimeContributions {
  readonly #active = new Map<string, ActiveRuntimeContributions>();

  constructor(
    private readonly host: DeclaredRuntimeContributionHost,
    private readonly resolveAdmission?: (id: string) => Promise<PluginRuntimeAdmission>,
  ) {}

  async activate(
    admission: PluginRuntimeAdmission,
    invoke: InvokePluginAction,
    actions?: DeclaredActionSurface,
    webhook: DeliverPluginWebhook = async () => {
      throw new ExternalPluginRuntimeError('DELIVERY_REJECTED', 'Host fixed webhook surface is unavailable');
    },
  ): Promise<void> {
    const pluginInstanceId = admission.instance.pluginInstanceId;
    if (this.#active.has(pluginInstanceId)) {
      throw new ExternalPluginRuntimeError(
        'RUNTIME_ALREADY_ACTIVE',
        `${pluginInstanceId} already has declared runtime contributions`,
      );
    }
    const { manifest, provenance } = admission.packageRecord;
    const catalogVerified = provenance?.kind === 'catalog';
    const contributions = manifest.contributions ?? [];
    const limbs = contributions.filter((value): value is LimbContribution => value.type === 'limb');
    const schedules = contributions.filter((value): value is ScheduleContribution => value.type === 'schedule');
    const tools = contributions.filter((value): value is DirectToolContribution => value.type === 'tool');
    const webhooks = contributions.filter((value): value is WebhookContribution => value.type === 'webhook');
    const cloudHosts = contributions.filter(isCloudConversationHost);
    const lifecycleHooks = contributions.filter(isLifecycleHook);
    if (
      lifecycleHooks.some(({ hook }) => hook === 'session.sealed') &&
      !allowsSessionArchiveRead(admission.packageRecord)
    ) {
      throw new ExternalPluginRuntimeError(
        'DELIVERY_REJECTED',
        'Session seal hooks require an admitted archive declaration',
      );
    }
    if (lifecycleHooks.some(({ hook }) => hook === 'message.admitted')) {
      if (!catalogVerified || !('messageAdmissionRead' in manifest) || manifest.messageAdmissionRead !== true) {
        throw new ExternalPluginRuntimeError(
          'DELIVERY_REJECTED',
          'Message admission hooks require an admitted input declaration',
        );
      }
    }
    if (lifecycleHooks.some(({ hook }) => hook === 'invocation.observed')) {
      if (
        !catalogVerified ||
        !('invocationObservationRead' in manifest) ||
        manifest.invocationObservationRead !== true
      ) {
        throw new ExternalPluginRuntimeError(
          'DELIVERY_REJECTED',
          'Invocation observation hooks require an admitted diagnostic declaration',
        );
      }
    }
    // Track every activation, including packages with only static MCP/skill resources.
    // An active package with no direct tools is distinct from an inactive package.
    if (limbs.length > 0 && !this.host.limbRegistry) {
      throw new ExternalPluginRuntimeError('UNSUPPORTED_TRANSPORT', 'Host limb registry is unavailable');
    }
    const lifetime = new AbortController();
    const limbNodeIds: string[] = [];
    const scheduleTaskIds: string[] = [];
    const cloudHostLeases: CloudConversationHostLease[] = [];
    const cloudHostRegistry = this.host.cloudConversationHosts;
    let releaseAgentProvider: (() => Promise<void>) | undefined;
    let unregisterAgentAdapter: (() => void) | undefined;
    try {
      await this.host.memoryProvider?.admit(admission, actions);
      if (schedules.length > 0 && !this.host.taskRunner) {
        throw new ExternalPluginRuntimeError('UNSUPPORTED_TRANSPORT', 'Host task runner is unavailable');
      }
      for (const tool of tools) directToolSchema(tool);
      validateDeclaredWebhooks(webhooks);
      await admitCloudConversationHosts(admission, cloudHosts, cloudHostRegistry, actions);
      const invokeLifecycleHook = await admitLifecycleHooks(
        pluginInstanceId,
        lifecycleHooks,
        this.host.lifecycleHooks,
        actions,
      );
      if (limbs.length > 0) {
        await this.#activateLimbs(admission, limbs, limbNodeIds, invoke);
      }
      for (const contribution of schedules) {
        const task = scheduleTask(admission, contribution, invoke, lifetime.signal, this.host.scheduleTimeZone);
        this.host.taskRunner?.registerPostStart(task);
        scheduleTaskIds.push(task.id);
      }
      registerCloudConversationHosts(admission, cloudHosts, cloudHostRegistry, actions, cloudHostLeases);
      releaseAgentProvider = await this.host.agentSessionProviders?.activate(admission);
      unregisterAgentAdapter = this.host.registerAgentAdapter?.(admission);
      const releaseLifecycleHooks = invokeLifecycleHook
        ? this.host.lifecycleHooks?.register(
            { pluginId: admission.packageRecord.pluginId, pluginInstanceId },
            lifecycleHooks,
            invokeLifecycleHook,
            lifetime.signal,
            {
              catalogVerified,
              sessionIdentityWrite: catalogVerified && manifest.sessionIdentityWrite === true,
            },
          )
        : undefined;
      this.#active.set(pluginInstanceId, {
        releaseAgentProvider,
        unregisterAgentAdapter,
        lifetime,
        releaseLifecycleHooks,
        pluginId: admission.packageRecord.pluginId,
        pluginInstanceId,
        packageDigest: admission.instance.packageDigest,
        limbNodeIds,
        scheduleTaskIds,
        tools,
        webhooks,
        cloudHostLeases,
        invoke,
        webhook,
      });
    } catch (error) {
      lifetime.abort();
      this.host.memoryProvider?.deactivate(pluginInstanceId);
      unregisterAgentAdapter?.();
      await releaseAgentProvider?.();
      this.#remove({ limbNodeIds, scheduleTaskIds, cloudHostLeases });
      throw error;
    }
  }

  async deactivate(pluginInstanceId: string): Promise<void> {
    this.host.memoryProvider?.deactivate(pluginInstanceId);
    const active = this.#active.get(pluginInstanceId);
    if (!active) return;
    this.#active.delete(pluginInstanceId);
    active.releaseLifecycleHooks?.();
    active.lifetime.abort();
    active.unregisterAgentAdapter?.();
    this.#remove(active);
    await active.releaseAgentProvider?.();
  }

  revokeLifecycleHooks(pluginInstanceId: string): void {
    this.#active.get(pluginInstanceId)?.releaseLifecycleHooks?.();
  }

  revokeAllLifecycleHooks(): void {
    for (const contribution of this.#active.values()) contribution.releaseLifecycleHooks?.();
  }

  async refreshAgentSessionProviders(admission: PluginRuntimeAdmission): Promise<void> {
    const id = admission.instance.pluginInstanceId;
    const active = this.#active.get(id);
    if (!active) return;
    const pending = { ...active, releaseAgentProvider: undefined };
    this.#active.set(id, pending);
    await active.releaseAgentProvider?.();
    const releaseAgentProvider = await this.host.agentSessionProviders?.activate(admission);
    if (this.#active.get(id) === pending && !active.lifetime.signal.aborted) {
      this.#active.set(id, { ...pending, releaseAgentProvider });
    } else await releaseAgentProvider?.();
  }

  async deactivateAll(): Promise<void> {
    await Promise.all([...this.#active.keys()].map((id) => this.deactivate(id)));
  }

  triggerSchedule(pluginInstanceId: string, packageDigest: string, contributionId: string) {
    const active = this.#active.get(pluginInstanceId);
    const runner = this.host.taskRunner;
    if (!active || active.packageDigest !== packageDigest || active.lifetime.signal.aborted || !runner?.triggerNow)
      throw new ExternalPluginRuntimeError('DELIVERY_REJECTED', 'Plugin schedule activation is unavailable');
    const taskId = declaredScheduleTaskId(active.pluginId, contributionId);
    if (!active.scheduleTaskIds.includes(taskId))
      throw new ExternalPluginRuntimeError('DELIVERY_REJECTED', 'Schedule is not declared by this installation');
    return runner.triggerNow(taskId);
  }

  listPluginTools(pluginId: string): readonly DeclaredPluginTool[] | undefined {
    const active = this.#activeForPlugin(pluginId);
    if (!active) return undefined;
    return active.tools.map((tool) => ({
      contributionId: tool.id,
      name: tool.name,
      ...(tool.description === undefined ? {} : { description: tool.description }),
      inputSchema: structuredClone(directToolSchema(tool)),
    }));
  }

  async callPluginTool(
    pluginId: string,
    contributionId: string,
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    caller?: PluginCallContext,
  ): Promise<DeclaredPluginToolCall> {
    const active = this.#activeForPlugin(pluginId);
    if (!active) return { handled: false };
    const tool = active.tools.find((candidate) => candidate.id === contributionId && candidate.name === toolName);
    if (!tool) {
      throw new ExternalPluginRuntimeError(
        'DELIVERY_REJECTED',
        `${pluginId}/${contributionId}/${toolName} is not a declared direct tool`,
      );
    }
    return {
      handled: true,
      value: await invokeDeclaredDirectTool({
        binding: active,
        isCurrent: () => this.#active.get(active.pluginInstanceId) === active,
        invoke: () =>
          active.invoke(active.pluginInstanceId, tool.action.method, { ...args, ...(tool.action.params ?? {}) }),
        caller,
        resolveAdmission: this.resolveAdmission,
      }),
    };
  }

  resolvePluginWebhook(pluginId: string, path: string, method?: string): DeclaredPluginWebhook | undefined {
    return resolveDeclaredWebhook(this.#activeForPlugin(pluginId)?.webhooks ?? [], path, method);
  }

  /** True once admission registered this plugin's runtime webhook surface. */
  isPluginWebhookActive(pluginId: string): boolean {
    return this.#activeForPlugin(pluginId) !== undefined;
  }

  async callPluginWebhook(
    pluginId: string,
    contributionId: string,
    request: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    return this.#callPluginWebhook(pluginId, contributionId, request);
  }

  async #callPluginWebhook(
    pluginId: string,
    contributionId: string,
    request: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    const active = this.#activeForPlugin(pluginId);
    const contribution = active?.webhooks.find((candidate) => candidate.id === contributionId);
    if (!active || !contribution) {
      throw new ExternalPluginRuntimeError(
        'DELIVERY_REJECTED',
        `${pluginId}/${contributionId} is not an active webhook`,
      );
    }
    return withPluginOwnerWebhook(
      pluginId,
      contributionId,
      active.pluginInstanceId,
      Boolean(contribution.verificationSecretRef),
      () => {
        if (this.#active.get(active.pluginInstanceId) !== active) {
          throw new ExternalPluginRuntimeError(
            'DELIVERY_REJECTED',
            'Plugin owner request activation is no longer current',
          );
        }
      },
      () =>
        contribution.action === undefined
          ? active.webhook(active.pluginInstanceId, contribution.id, request)
          : active.invoke(active.pluginInstanceId, contribution.action.method, {
              ...(contribution.action.params ?? {}),
              request,
            }),
      active.lifetime.signal,
    );
  }

  #activeForPlugin(pluginId: string): ActiveRuntimeContributions | undefined {
    for (const active of this.#active.values()) {
      if (active.pluginId === pluginId) return active;
    }
    return undefined;
  }

  async #activateLimbs(
    admission: PluginRuntimeAdmission,
    limbs: readonly LimbContribution[],
    registered: string[],
    invoke: InvokePluginAction,
  ): Promise<void> {
    const located = await this.host.packages.resolveInstalledPackage(
      admission.packageRecord.packageDigest,
      undefined,
      undefined,
      undefined,
      { retain: true },
    );
    try {
      if (!isDeepStrictEqual(located.manifest, admission.packageRecord.manifest)) {
        throw new ExternalPluginRuntimeError(
          'PACKAGE_AUTHORITY_MISMATCH',
          'located package manifest differs from the admitted package record',
        );
      }
      await located.verifyIntegrity();
      const pluginConfig = await configurationSnapshot(admission, this.host.configuration);
      for (const contribution of limbs) {
        const manifestPath = await resolvePackageFile(located.rootDir, contribution.manifestPath, 'Limb manifest');
        const declaration = loadLimbDeclaration(manifestPath);
        const handlers = Object.fromEntries(
          Object.values(declaration.commands)
            .map((command) => command.handler)
            .filter((handler): handler is string => Boolean(handler) && handler !== 'builtin:health_check')
            .map((handler) => [
              handler,
              async (params: Record<string, unknown>, ctx: InvokeContext) =>
                limbResult(
                  await invoke(admission.instance.pluginInstanceId, handler, {
                    params,
                    ...(ctx.invocation === undefined ? {} : { invocation: ctx.invocation }),
                  }),
                  handler,
                ),
            ]),
        );
        const node = new PluginLimbAdapter({
          declaration,
          pluginConfig,
          handlers,
          ...(this.host.redis === undefined ? {} : { redis: this.host.redis }),
        });
        await this.host.limbRegistry?.register(node);
        registered.push(node.nodeId);
      }
    } finally {
      await located.release();
    }
  }

  #remove(active: Pick<ActiveRuntimeContributions, 'limbNodeIds' | 'scheduleTaskIds' | 'cloudHostLeases'>): void {
    for (const lease of [...active.cloudHostLeases].reverse()) this.host.cloudConversationHosts?.unregister(lease);
    for (const taskId of [...active.scheduleTaskIds].reverse()) this.host.taskRunner?.unregister(taskId);
    for (const nodeId of [...active.limbNodeIds].reverse()) this.host.limbRegistry?.deregister(nodeId);
  }
}

async function configurationSnapshot(
  admission: PluginRuntimeAdmission,
  configuration: PluginRuntimeConfigurationPort,
): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  for (const field of admission.packageRecord.manifest.configuration ?? []) {
    const raw =
      field.kind === 'secret'
        ? await configuration.readSecret(admission.instance.pluginInstanceId, field.key)
        : await configuration.readConfig(admission.instance.pluginInstanceId, field.key);
    const value = effectivePluginConfigurationValue(field, raw);
    if (value !== undefined) values[field.key] = value;
  }
  return values;
}

function limbResult(value: unknown, method: string) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    typeof (value as { success?: unknown }).success !== 'boolean'
  ) {
    throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', `Limb action ${method} returned an invalid result`);
  }
  return value as { success: boolean; data?: unknown; error?: string; artifactUri?: string };
}
