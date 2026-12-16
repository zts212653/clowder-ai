import {
  isPluginDeliveryInput,
  isPluginDeliveryReceipt,
  type PluginDeliveryInput,
  type PluginDeliveryReceipt,
} from '@clowder-ai/plugin-contract';
import { createModuleLogger } from '../../../infrastructure/logger.js';
import type { ToolExecutionPolicy } from '../../cats/services/types.js';
import { activateDeclaredMcp } from '../declared/declared-mcp-resources.js';
import {
  type DeclaredPluginTool,
  type DeclaredPluginWebhook,
  type DeclaredRuntimeContributionHost,
  DeclaredRuntimeContributions,
} from '../declared/declared-runtime-contributions.js';
import {
  activateDeclaredStaticResources,
  captureDeclaredSkillPolicy,
  type DeclaredStaticResourceHost,
  removeDeclaredStaticResources,
  restoreDeclaredSkillPolicy,
} from '../declared/declared-static-resources.js';
import type { LifecycleHookInvoker } from '../declared/lifecycle/declared-lifecycle-hooks.js';
import { inspectPluginMcpSchema } from '../declared/mcp-schema-admission.js';
import { NativeMcpLaunches, type NativeMcpServer } from '../declared/native-mcp-launches.js';
import { NativePluginActions } from '../declared/native-plugin-actions.js';
import type { SharedMcpFactory } from '../declared/shared-mcp-factory.js';
import { safeErrorProjection } from '../diagnostics/safe-error-projection.js';
import {
  PLUGIN_OWNER_DISABLED_REASON,
  type PluginRuntimeLifecyclePort,
  removesPluginOwnedResources,
} from '../external-plugin-lifecycle-types.js';
import { ExternalPluginRuntimeError, type VerifiedPluginPackageLocator } from '../external-runtime/types.js';
import type { PluginInventoryStore } from '../host-inventory/ports.js';
import { assertExecutablePackage } from '../host-inventory/stored-manifest.js';
import type { ExecutablePluginPackageRecord, PluginInstanceRecord } from '../host-inventory/types.js';
import type { PluginProjectOutputs } from '../outputs/project-output-actions.js';
import {
  attemptPluginAction,
  invocationNotStarted,
  type PluginInvocationOutcome,
  reportedPluginInvocation,
  settlePluginInvocation,
} from './host-invocation.js';
import type { PluginCallContext } from './plugin-call-context.js';

/** Optional shared-MCP projection budget; a stuck factory probe must not hold plugin activation. */
const SHARED_MCP_PROBE_BUDGET_MS = 4_000;
const SHARED_MCP_SCHEMA_BUDGET_MS = 3_000;

function boundedProbe<T>(promise: Promise<T> | undefined, ms: number): Promise<T> {
  if (!promise) return Promise.resolve(undefined as T);
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('shared MCP factory probe timed out')), ms);
    timer.unref?.();
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/**
 * F202 Train C1 — the Host's single runtime-carrier boundary.
 *
 * A *carrier* is how an admitted package runs: inside the Host process, or as a child
 * process speaking the broker protocol. The C1 terminal contract makes that an
 * implementation detail the package declares (clause 1), so callers ask for a lifecycle
 * action on an instance and never choose a carrier (clause 2), and no selection rule may
 * name a specific pluginId (clause 6) — a bundled runtime declares which package it
 * implements instead.
 */
export interface PluginRuntimeAdmission {
  readonly instance: PluginInstanceRecord;
  readonly packageRecord: ExecutablePluginPackageRecord;
}

export interface PluginRuntimeCarrier {
  resolveMcpFactory?(pluginInstanceId: string, contributionId: string): Promise<SharedMcpFactory | undefined>;
  /** Derived from the admitted package alone. Carrier selection has no other input. */
  claims(admission: PluginRuntimeAdmission): boolean;
  /** In-process carriers join Host contribution admission before publishing runtime health. */
  start(
    pluginInstanceId: string,
    admitContributions?: () => Promise<void>,
    onRuntimeExit?: () => Promise<void> | void,
  ): Promise<unknown>;
  stop(pluginInstanceId: string, reason: string): Promise<void>;
  readStream?(
    pluginInstanceId: string,
    reference: string,
    options?: { signal?: AbortSignal },
  ): AsyncIterable<Uint8Array>;
  /** Fixed Host-owned message delivery boundary; addressed calls and subscriptions share it. */
  deliver?(pluginInstanceId: string, input: PluginDeliveryInput): Promise<PluginDeliveryReceipt>;
  /** Fixed Host-owned external request boundary; the access token selects the instance before this call. */
  handle?(pluginInstanceId: string, request: Readonly<Record<string, unknown>>): Promise<unknown>;
  /** Fixed Host-owned webhook boundary; contribution ids select declared routes. */
  handleWebhook?(
    pluginInstanceId: string,
    contributionId: string,
    request: Readonly<Record<string, unknown>>,
  ): Promise<unknown>;
  stopAll(reason: string): Promise<void>;
  configRefresh?(pluginInstanceId: string): Promise<void>;
  /** Carriers that survive a Host restart report how many sessions they recovered. */
  recoverAfterRestart?(): Promise<number>;
  /** Only carriers with a Host→package invocation surface implement this. */
  invoke?(pluginInstanceId: string, method: string, params: unknown): Promise<unknown>;
  /**
   * F202 W2-3 h3b: invoke, also saying whether the package's action was entered when it fails.
   * A carrier without it cannot tell, so its failures are `unknown`.
   */
  attemptInvoke?(pluginInstanceId: string, method: string, params: unknown): Promise<PluginInvocationOutcome>;
  /** F202 W2-3 h3b: whether the active package exposes `method`; a carrier without it never does. */
  exposesAction?(pluginInstanceId: string, method: string): boolean;
}

export class PluginRuntimeCarrierRouter implements PluginRuntimeLifecyclePort {
  readonly nativeActions: NativePluginActions;
  readonly #nativeMcpLaunches: NativeMcpLaunches;
  readonly #carriers: PluginRuntimeCarrier[] = [];
  readonly #runtimeContributions: DeclaredRuntimeContributions;
  readonly #memoryProvider: DeclaredRuntimeContributionHost['memoryProvider'];

  constructor(
    private readonly inventory: Pick<
      PluginInventoryStore,
      'snapshot' | 'read' | 'readAuthority' | 'readCurrentAuthority'
    >,
    private readonly resources?: DeclaredStaticResourceHost,
    runtimeContributions?: DeclaredRuntimeContributionHost,
    private readonly beforeStop?: (instanceId: string, reason: string) => Promise<void>,
    private readonly projectOutputs?: PluginProjectOutputs,
    private readonly afterStart?: (instanceId: string) => void,
    private readonly beforeStart?: (instanceId: string) => void,
    private readonly invokeLifecycleHook?: LifecycleHookInvoker,
  ) {
    this.#memoryProvider = runtimeContributions?.memoryProvider;
    this.nativeActions = new NativePluginActions((id) => this.#admission(id));
    this.#nativeMcpLaunches = new NativeMcpLaunches((id) => this.#admission(id), this.nativeActions);
    this.#runtimeContributions = new DeclaredRuntimeContributions(
      runtimeContributions ?? {
        packages: resources?.packages ?? unsupportedPackageLocator,
        configuration: resources?.configuration ?? unsupportedConfiguration,
      },
      (id) => this.#admission(id),
    );
  }

  /**
   * Registration order is selection order — the first claim wins, so a carrier that
   * claims a narrower set of manifests must be registered before a broader one.
   * Registration is open because some carriers are only assembled once the Plugin
   * Manager exists; selection stays closed to this class either way.
   */
  register(carrier: PluginRuntimeCarrier): void {
    this.#carriers.push(carrier);
  }

  async start(pluginInstanceId: string): Promise<unknown> {
    const generation = this.nativeActions.generation(pluginInstanceId);
    const admission = await this.#admission(pluginInstanceId);
    const carrier = this.#selectAdmission(admission);
    const previousSkillPolicy = await captureDeclaredSkillPolicy(admission.packageRecord.pluginId, this.resources);
    this.beforeStart?.(pluginInstanceId);
    let admitted: Promise<void> | undefined;
    const admitContributions = () =>
      (admitted ??= (async () => {
        await this.nativeActions.activate(admission, generation, (method, input) =>
          this.invoke(pluginInstanceId, method, input),
        );
        const launches = await activateDeclaredStaticResources(
          admission,
          this.resources && {
            ...this.resources,
            nativeActionEnvironment: (contributionId) =>
              this.nativeActions.environment(pluginInstanceId, contributionId),
            nativeActionEnvironmentReferences: (id) => this.nativeActions.environmentReferences(pluginInstanceId, id),
            onSkillPublicationFailure: (pluginId, error) => {
              // A skill mount is a consumer-facing projection. Keep the runtime alive and log
              // the real denial (Node permission-model messages, syscall and path are kept).
              createModuleLogger('plugin/static-resources').warn(
                { pluginId, pluginInstanceId, error: safeErrorProjection(error) },
                'declared plugin skill publication failed; runtime stays active',
              );
            },
          },
        );
        await this.#runtimeContributions.activate(
          admission,
          (instanceId, method, params) => this.invoke(instanceId, method, params),
          {
            attempt: (instanceId, method, params) => this.attemptInvoke(instanceId, method, params),
            exposes: (instanceId, method) => this.exposesAction(instanceId, method),
            ...(admission.packageRecord.manifest.runtime?.transport === 'builtin' && this.invokeLifecycleHook
              ? { invokeLifecycleHook: this.invokeLifecycleHook }
              : {}),
          },
          (instanceId, contributionId, request) => this.handleWebhook(instanceId, contributionId, request),
        );
        const shared = await this.#sharedFactories(admission, carrier);
        this.#nativeMcpLaunches.activate(admission, generation, launches, shared.factories, shared.unavailable);
      })());
    try {
      const result = await carrier.start(pluginInstanceId, admitContributions, async () => {
        if (this.nativeActions.generation(pluginInstanceId) !== generation) return;
        // The generation fence invalidates captured views immediately. Keep the MCP
        // slot so a failed same-plugin instance cannot silently elect another source.
        this.nativeActions.deactivate(pluginInstanceId);
        await this.#runtimeContributions.deactivate(pluginInstanceId);
      });
      // External and legacy carriers may not publish a separate Host-ready state.
      // Joining the same promise preserves one admission and its original rollback boundary.
      await admitContributions();
      // stop/stopAll invalidate this admission even after carrier readiness.
      if (this.nativeActions.generation(pluginInstanceId) === generation) {
        this.afterStart?.(pluginInstanceId);
      }
      return result;
    } catch (error) {
      if (!admitted) {
        await this.beforeStop?.(pluginInstanceId, 'start_failed');
        throw error;
      }
      await this.#rollbackStartedRuntime(error, carrier, admission, previousSkillPolicy);
    }
  }

  async stop(pluginInstanceId: string, reason = 'host_stop'): Promise<void> {
    this.#nativeMcpLaunches.deactivate(pluginInstanceId);
    this.nativeActions.deactivate(pluginInstanceId);
    const authority = await this.inventory.readAuthority(pluginInstanceId);
    const instance = authority?.instance;
    const pkg = authority?.packageRecord;
    if (pkg?.manifest === null) {
      await this.beforeStop?.(pluginInstanceId, reason);
      await this.#runtimeContributions.deactivate(pluginInstanceId);
      if (removesPluginOwnedResources(reason))
        await removeDeclaredStaticResources(pkg.pluginId, this.resources, {
          retainMaterialization: reason === PLUGIN_OWNER_DISABLED_REASON,
        });
      return;
    }
    const admission = await this.#admission(pluginInstanceId);
    const carrier = this.#selectAdmission(admission);
    this.#memoryProvider?.beginStop(pluginInstanceId);
    await this.beforeStop?.(pluginInstanceId, reason);
    await this.#runtimeContributions.deactivate(pluginInstanceId);
    await carrier.stop(pluginInstanceId, reason);
    await this.#memoryProvider?.finishStop(pluginInstanceId);
    if (removesPluginOwnedResources(reason)) {
      await removeDeclaredStaticResources(admission.packageRecord.pluginId, this.resources, {
        retainMaterialization: reason === PLUGIN_OWNER_DISABLED_REASON,
      });
    }
  }

  async *readStream(
    pluginInstanceId: string,
    reference: string,
    options?: { signal?: AbortSignal },
  ): AsyncIterable<Uint8Array> {
    const carrier = this.#selectAdmission(await this.#admission(pluginInstanceId));
    if (!carrier.readStream) throw new ExternalPluginRuntimeError('DELIVERY_REJECTED', 'Carrier has no stream reader');
    yield* carrier.readStream(pluginInstanceId, reference, options);
  }

  async configRefresh(pluginInstanceId: string): Promise<void> {
    const generation = this.nativeActions.generation(pluginInstanceId);
    const admission = await this.#admission(pluginInstanceId);
    const carrier = this.#selectAdmission(admission);
    this.#nativeMcpLaunches.deactivate(pluginInstanceId);
    await carrier.configRefresh?.(pluginInstanceId);
    // Configuration saves also change declared MCP env. Reuse the mutation
    // pipeline so project copies refresh without rotating the live action token.
    const launches = await activateDeclaredMcp(
      admission,
      this.resources && {
        ...this.resources,
        nativeActionEnvironment: (contributionId) => this.nativeActions.environment(pluginInstanceId, contributionId),
        nativeActionEnvironmentReferences: (id) => this.nativeActions.environmentReferences(pluginInstanceId, id),
      },
    );
    const shared = await this.#sharedFactories(admission, carrier);
    this.#nativeMcpLaunches.activate(admission, generation, launches, shared.factories, shared.unavailable);
    await this.#runtimeContributions.refreshAgentSessionProviders(admission);
  }

  async stopAll(reason = 'host_shutdown'): Promise<void> {
    this.#nativeMcpLaunches.deactivateAll();
    this.nativeActions.deactivateAll();
    const instances = this.beforeStop || this.#memoryProvider ? await this.inventory.read.instances.list() : [];
    await Promise.all(
      instances.map((instance) => {
        this.#memoryProvider?.beginStop(instance.pluginInstanceId);
        return this.beforeStop?.(instance.pluginInstanceId, reason);
      }),
    );
    await this.#runtimeContributions.deactivateAll();
    const carrierResults = await Promise.allSettled(this.#carriers.map((carrier) => carrier.stopAll(reason)));
    const carrierFailure = carrierResults.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (carrierFailure) throw carrierFailure.reason;
    await Promise.all(instances.map((instance) => this.#memoryProvider?.finishStop(instance.pluginInstanceId)));
  }

  async recoverAfterRestart(): Promise<number> {
    let recovered = 0;
    for (const carrier of this.#carriers) {
      recovered += (await carrier.recoverAfterRestart?.()) ?? 0;
    }
    return recovered;
  }

  /** Host-only launch resolution; it does not grant invocation authority or provider support. */
  resolveNativeMcpLaunch(policy: ToolExecutionPolicy): Promise<NativeMcpServer> {
    return this.#nativeMcpLaunches.resolve(policy);
  }

  resolveSharedMcp(instanceId: string, contributionId: string, revision: string) {
    return this.#nativeMcpLaunches.resolveShared(instanceId, contributionId, revision);
  }

  async #sharedFactories(admission: PluginRuntimeAdmission, carrier: PluginRuntimeCarrier) {
    const factories = new Map<string, SharedMcpFactory>();
    const unavailable = new Map<string, string>();
    // Shared MCP is an optional in-process projection; the stdio launch stays usable when a
    // factory/schema probe cannot settle. Bound the whole probe so activation stays <5s.
    const deadlineAt = Date.now() + SHARED_MCP_PROBE_BUDGET_MS;
    for (const contribution of admission.packageRecord.manifest.contributions ?? []) {
      if (contribution.type !== 'mcp' || !contribution.sharedFactory) continue;
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) {
        unavailable.set(contribution.id, 'shared_factory_probe_timeout');
        continue;
      }
      try {
        const factory = await boundedProbe(
          carrier.resolveMcpFactory?.(admission.instance.pluginInstanceId, contribution.id),
          remaining,
        );
        if (factory) {
          const issue = await inspectPluginMcpSchema(factory, Math.min(SHARED_MCP_SCHEMA_BUDGET_MS, remaining));
          if (issue === 'tool_schema_invalid') unavailable.set(contribution.id, issue);
          else factories.set(contribution.id, factory);
        } else unavailable.set(contribution.id, 'shared_factory_carrier_unavailable');
      } catch {
        // Keep the original stdio path usable, without exposing package exceptions/secrets.
        unavailable.set(contribution.id, 'shared_factory_load_failed');
      }
    }
    for (const [contributionId, reason] of unavailable)
      createModuleLogger('plugin-native-mcp').warn(
        { instanceId: admission.instance.pluginInstanceId, contributionId, reason },
        reason === 'tool_schema_invalid'
          ? 'Plugin MCP schema is invalid; this contribution is unavailable'
          : 'Shared MCP unavailable; using original stdio',
      );
    return { factories, unavailable };
  }

  /** Every deployment projects its own activation; isolated Hosts never publish into shared configuration. */
  async resolveMemberMcpView(): Promise<
    import('../../../config/capabilities/invocation-plugin-mcp-view.js').InvocationPluginMcpView | undefined
  > {
    return this.#nativeMcpLaunches.memberView(this.resources?.projectRoot);
  }

  async deliver(pluginInstanceId: string, input: PluginDeliveryInput): Promise<PluginDeliveryReceipt> {
    const method = 'host.messaging.deliver';
    if (!isPluginDeliveryInput(input)) {
      throw new ExternalPluginRuntimeError(
        'PROTOCOL_VIOLATION',
        `${pluginInstanceId} received invalid Host delivery input`,
      );
    }
    const carrier = await this.#select(pluginInstanceId);
    const result = carrier.deliver
      ? await carrier.deliver(pluginInstanceId, input)
      : await this.invoke(pluginInstanceId, method, input);
    if (!isPluginDeliveryReceipt(result) || result.deliveryId !== input.deliveryId) {
      throw new ExternalPluginRuntimeError(
        'PROTOCOL_VIOLATION',
        `${pluginInstanceId} returned an invalid delivery receipt`,
      );
    }
    return result;
  }

  async handle(pluginInstanceId: string, request: Readonly<Record<string, unknown>>): Promise<unknown> {
    const carrier = await this.#select(pluginInstanceId);
    if (!carrier.handle) {
      throw new ExternalPluginRuntimeError('DELIVERY_REJECTED', `${pluginInstanceId} has no active request handler`);
    }
    return carrier.handle(pluginInstanceId, request);
  }

  async handleWebhook(
    pluginInstanceId: string,
    contributionId: string,
    request: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    const carrier = await this.#select(pluginInstanceId);
    if (!carrier.handleWebhook) {
      throw new ExternalPluginRuntimeError('DELIVERY_REJECTED', `${pluginInstanceId} has no fixed webhook surface`);
    }
    return carrier.handleWebhook(pluginInstanceId, contributionId, request);
  }

  triggerSchedule(pluginInstanceId: string, packageDigest: string, contributionId: string) {
    return this.#runtimeContributions.triggerSchedule(pluginInstanceId, packageDigest, contributionId);
  }

  async invoke(pluginInstanceId: string, method: string, params: unknown): Promise<unknown> {
    return settlePluginInvocation(await this.attemptInvoke(pluginInstanceId, method, params));
  }

  /**
   * F202 W2-3 h3b: never rejects. A failure comes back with whether the package could have acted
   * on the call: `not_started` only where the Host refused before any package code ran.
   */
  async attemptInvoke(pluginInstanceId: string, method: string, params: unknown): Promise<PluginInvocationOutcome> {
    let carrier: PluginRuntimeCarrier;
    let admission: PluginRuntimeAdmission;
    try {
      admission = await this.#admission(pluginInstanceId);
      carrier = this.#selectAdmission(admission);
    } catch (error) {
      return invocationNotStarted(error);
    }
    const attempt = carrier.attemptInvoke?.bind(carrier);
    if (
      admission.packageRecord.manifest.projectOutputs?.some(
        (output) => output.producerMethod === method || output.resultMethod === method,
      )
    )
      return invocationNotStarted(new Error('output_internal_method'));
    if (admission.packageRecord.manifest.projectOutputs?.some((output) => output.method === method)) {
      const outputs = this.projectOutputs;
      if (!outputs) return invocationNotStarted(new Error('project_output_unsupported'));
      const invoke = carrier.invoke?.bind(carrier);
      const raw = async (target: string, input: unknown) => {
        if (attempt) return settlePluginInvocation(await attempt(pluginInstanceId, target, input));
        if (!invoke) throw new Error('output_producer_unavailable');
        return invoke(pluginInstanceId, target, input);
      };
      return attemptPluginAction(() =>
        outputs.call(pluginInstanceId, method, params, () => this.#admission(pluginInstanceId), raw),
      );
    }
    if (attempt) return reportedPluginInvocation(() => attempt(pluginInstanceId, method, params));
    const invoke = carrier.invoke?.bind(carrier);
    if (!invoke) {
      return invocationNotStarted(
        new ExternalPluginRuntimeError('DELIVERY_REJECTED', `${pluginInstanceId} has no Host invocation surface`),
      );
    }
    return attemptPluginAction(() => invoke(pluginInstanceId, method, params));
  }

  /** F202 W2-3 h3b: whether the instance's active package exposes `method`. */
  async exposesAction(pluginInstanceId: string, method: string): Promise<boolean> {
    const admission = await this.#admission(pluginInstanceId);
    if (
      admission.packageRecord.manifest.projectOutputs?.some(
        (output) => output.producerMethod === method || output.resultMethod === method,
      )
    )
      return false;
    if (admission.packageRecord.manifest.projectOutputs?.some((output) => output.method === method))
      return this.projectOutputs !== undefined;
    const carrier = await this.#select(pluginInstanceId);
    return carrier.exposesAction?.(pluginInstanceId, method) ?? false;
  }

  async listPluginTools(pluginId: string): Promise<readonly DeclaredPluginTool[]> {
    const directTools = this.#runtimeContributions.listPluginTools(pluginId);
    if (directTools !== undefined) return directTools;
    throw new ExternalPluginRuntimeError('DELIVERY_REJECTED', `${pluginId} is not active`);
  }

  async callPluginTool(
    pluginId: string,
    contributionId: string,
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    caller?: PluginCallContext,
  ): Promise<unknown> {
    const direct = await this.#runtimeContributions.callPluginTool(pluginId, contributionId, toolName, args, caller);
    if (direct.handled) return direct.value;
    throw new ExternalPluginRuntimeError('DELIVERY_REJECTED', `${pluginId} is not active`);
  }

  resolvePluginWebhook(pluginId: string, path: string, method?: string): DeclaredPluginWebhook | undefined {
    return this.#runtimeContributions.resolvePluginWebhook(pluginId, path, method);
  }

  async callPluginWebhook(
    pluginId: string,
    contributionId: string,
    request: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    return this.#runtimeContributions.callPluginWebhook(pluginId, contributionId, request);
  }

  /** Distinguish "webhook not ready yet" from "no such webhook" for the forwarding route. */
  async pluginWebhookState(pluginId: string): Promise<'ready' | 'starting' | 'unavailable'> {
    if (this.#runtimeContributions.isPluginWebhookActive(pluginId)) return 'ready';
    const snapshot = await this.inventory.snapshot({ pluginId });
    const instance = snapshot.instances.find(
      (candidate) => candidate.pluginId === pluginId && candidate.lifecycleState === 'installed',
    );
    if (!instance) return 'unavailable';
    // Activation intent is already enabled/enabling but admission has not published `#active`.
    if (instance.activationState === 'enabling') return 'starting';
    if (
      instance.activationState === 'enabled' &&
      (instance.runtimeState === 'starting' || instance.runtimeState === 'handshaking')
    ) {
      return 'starting';
    }
    return 'unavailable';
  }

  async #select(pluginInstanceId: string): Promise<PluginRuntimeCarrier> {
    const admission = await this.#admission(pluginInstanceId);
    return this.#selectAdmission(admission);
  }

  #selectAdmission(admission: PluginRuntimeAdmission): PluginRuntimeCarrier {
    const carrier = this.#carriers.find((candidate) => candidate.claims(admission));
    if (!carrier) {
      throw new ExternalPluginRuntimeError(
        'UNSUPPORTED_TRANSPORT',
        `no runtime carrier implements ${admission.packageRecord.pluginId}`,
      );
    }
    return carrier;
  }

  async #rollbackStartedRuntime(
    startError: unknown,
    carrier: PluginRuntimeCarrier,
    admission: PluginRuntimeAdmission,
    previousSkillPolicy: Awaited<ReturnType<typeof captureDeclaredSkillPolicy>>,
  ): Promise<never> {
    this.#nativeMcpLaunches.deactivate(admission.instance.pluginInstanceId);
    this.nativeActions.deactivate(admission.instance.pluginInstanceId);
    const rollbackErrors: unknown[] = [];
    try {
      this.#memoryProvider?.beginStop(admission.instance.pluginInstanceId);
      await this.beforeStop?.(admission.instance.pluginInstanceId, 'start_failed');
      await carrier.stop(admission.instance.pluginInstanceId, 'start_failed');
      await this.#memoryProvider?.finishStop(admission.instance.pluginInstanceId);
    } catch (error) {
      rollbackErrors.push(error);
    }
    try {
      await this.#runtimeContributions.deactivate(admission.instance.pluginInstanceId);
      await removeDeclaredStaticResources(admission.packageRecord.pluginId, this.resources);
    } catch (error) {
      rollbackErrors.push(error);
    }
    try {
      await restoreDeclaredSkillPolicy(admission.packageRecord.pluginId, this.resources, previousSkillPolicy);
    } catch (error) {
      rollbackErrors.push(error);
    }
    if (rollbackErrors.length > 0) {
      throw new AggregateError(
        [startError, ...rollbackErrors],
        `${admission.packageRecord.pluginId} startup rollback failed`,
      );
    }
    throw startError;
  }

  /**
   * Selection authority only. Each carrier still enforces its own activation, config
   * and revision fences before it touches a runtime — this resolves *which* carrier
   * owns the instance, not *whether* the instance may run.
   */
  async #admission(pluginInstanceId: string): Promise<PluginRuntimeAdmission> {
    const authority = await this.inventory.readAuthority(pluginInstanceId);
    const { instance, packageRecord } = authority ?? {};
    if (!instance || !packageRecord) {
      throw new ExternalPluginRuntimeError(
        'INSTANCE_NOT_RUNNABLE',
        `${pluginInstanceId} is not a runnable plugin instance`,
      );
    }
    assertExecutablePackage(packageRecord);
    return {
      instance,
      packageRecord,
    };
  }
}

const unsupportedPackageLocator: VerifiedPluginPackageLocator = {
  resolveInstalledPackage: async () => {
    throw new ExternalPluginRuntimeError('UNSUPPORTED_TRANSPORT', 'Host package locator is unavailable');
  },
};

const unsupportedConfiguration = {
  readConfig: async () => undefined,
  readSecret: async () => undefined,
};
