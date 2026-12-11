import type { CatId } from '@cat-cafe/shared';
import type { AgentMessage, AgentService, AgentServiceOptions, ProviderContinuityPreflight } from '../../types.js';
import { providerProfileAccountSnapshot } from '../invocation/execution-account-binding.js';
import { agentServiceGeneration } from '../registry/AgentRegistry.js';
import { ExecutionAdmissionConflict } from '../registry/AgentServiceUnavailableError.js';
import { AgentSessionBridgeService } from './AgentSessionBridgeService.js';
import type {
  HostSessionImplementation,
  SessionImplementationRef,
  SessionImplementationRegistry,
} from './implementation-registry.js';
import { sessionImplementationKey } from './implementation-registry.js';
import type { AgentSessionProvider } from './types.js';

interface RegisteredInput {
  catId: CatId;
  ref: SessionImplementationRef;
  registry: SessionImplementationRegistry;
  nativePreparation?: Pick<
    AgentService,
    | 'injectsL0Natively'
    | 'captureInvocationOptions'
    | 'freshnessCarrierCapability'
    | 'supportsToolExecutionPolicy'
    | 'assertScopedMemberAccount'
    | 'resolveScopedNativeAccount'
  >;
  authorizeScopedMemberTools?(): boolean;
  resolveInstructions?(options: AgentServiceOptions): Promise<string>;
  metadata?: { provider: string; model: string };
  log?: { info(...a: unknown[]): void; warn(...a: unknown[]): void };
}
interface PreparedBinding {
  registration?: symbol;
  generation?: string;
  source?: HostSessionImplementation;
  service?: AgentService;
  provider?: AgentSessionProvider;
}
interface SessionBridgeLifetime {
  bridge: AgentSessionBridgeService;
  lifetime: AbortController;
  releasing?: Promise<void>;
}
type NativeOperation =
  | keyof NonNullable<HostSessionImplementation['nativeControl']>
  | 'listLocalSessions'
  | 'inspectLocalSession';

const approvedBoundedWatcherCapability = () =>
  ({
    supported: true,
    mechanism: 'native_revert',
    maxWorkingContextTokens: 30000,
    toolPolicy: 'watcher',
  }) as const;

export class RegisteredSessionAgentService implements AgentService {
  readonly cancellationMode = 'drain' as const;
  /** The concrete carrier owns this capability; the registered view must not invent coverage. */
  get windowsProviderHosts(): AgentService['windowsProviderHosts'] {
    const source = this.input.registry.resolve(this.input.ref, { catId: this.input.catId });
    const service = source?.hostService?.();
    return service ? service.windowsProviderHosts : source?.windowsProviderHosts;
  }
  get windowsProviderHostForTurn(): AgentService['windowsProviderHostForTurn'] {
    const source = this.input.registry.resolve(this.input.ref, { catId: this.input.catId });
    const service = source?.hostService?.();
    return service ? service.windowsProviderHostForTurn?.bind(service) : source?.windowsProviderHostForTurn;
  }
  private cached?: SessionBridgeLifetime & { provider: AgentSessionProvider };
  private readonly activeTurnBridges = new Set<SessionBridgeLifetime>();
  constructor(private readonly input: RegisteredInput) {}
  get implementationKey(): string {
    return sessionImplementationKey(this.input.ref);
  }
  get usesSessionInstructions(): boolean {
    return this.input.registry.resolve(this.input.ref, { catId: this.input.catId })?.usesSessionInstructions === true;
  }
  /** Prepare the concrete carrier before synchronous Host admission/prompt assembly. */
  async prepare(): Promise<void> {
    await this.input.registry.resolve(this.input.ref, { catId: this.input.catId })?.prepareHostService?.();
  }
  async prepareWatcherSession(): Promise<void> {
    await this.prepare();
  }
  private hostService(): AgentService | undefined {
    return this.input.registry.resolve(this.input.ref, { catId: this.input.catId })?.hostService?.();
  }
  get injectsL0Natively(): AgentService['injectsL0Natively'] {
    const service = this.hostService();
    const source = this.input.registry.resolve(this.input.ref, { catId: this.input.catId });
    return (
      service?.injectsL0Natively?.bind(service) ??
      source?.injectsL0Natively ??
      this.input.nativePreparation?.injectsL0Natively
    );
  }
  get captureInvocationOptions(): AgentService['captureInvocationOptions'] {
    const service = this.hostService();
    const source = this.input.registry.resolve(this.input.ref, { catId: this.input.catId });
    return (
      service?.captureInvocationOptions?.bind(service) ??
      source?.captureInvocationOptions ??
      this.input.nativePreparation?.captureInvocationOptions
    );
  }
  private toolPolicySupport({ service, source }: PreparedBinding): AgentService['supportsToolExecutionPolicy'] {
    const supports =
      service?.supportsToolExecutionPolicy?.bind(service) ??
      source?.supportsToolExecutionPolicy ??
      this.input.nativePreparation?.supportsToolExecutionPolicy;
    const authorizeScopedMemberTools = this.input.authorizeScopedMemberTools;
    if (!authorizeScopedMemberTools) return supports;
    return (policy) =>
      policy.mode === 'plugin_native' && policy.memberSession
        ? (!this.input.nativePreparation?.resolveScopedNativeAccount || supports?.(policy) === true) &&
          authorizeScopedMemberTools()
        : supports?.(policy) === true;
  }
  get supportsToolExecutionPolicy(): AgentService['supportsToolExecutionPolicy'] {
    const source = this.input.registry.resolve(this.input.ref, { catId: this.input.catId });
    return this.toolPolicySupport({ source, service: source?.hostService?.() });
  }
  prepareIsolatedText(): ReturnType<NonNullable<AgentService['prepareIsolatedText']>> {
    const binding = this.preparedBinding();
    if (this.bindingFailure(binding)) return undefined;
    const run = binding.source?.prepareIsolatedText?.();
    if (!run) return undefined;
    return async (text, { signal, assertCurrent }) => {
      const current = async () => {
        signal.throwIfAborted();
        const failure = this.bindingFailure(binding);
        if (failure) throw new ExecutionAdmissionConflict(failure, failure === 'session_host_generation_changed');
        await assertCurrent();
        signal.throwIfAborted();
      };
      await current();
      const result = await run(text, { signal, assertCurrent: current });
      await current();
      return result;
    };
  }
  get watcherModes(): AgentService['watcherModes'] {
    return this.input.registry.resolve(this.input.ref, { catId: this.input.catId })?.watcherModes;
  }
  get watcherPanel(): AgentService['watcherPanel'] {
    return this.input.registry.resolve(this.input.ref, { catId: this.input.catId })?.watcherPanel;
  }
  get liveCompanion(): AgentService['liveCompanion'] {
    return this.input.registry.resolve(this.input.ref, { catId: this.input.catId })?.liveCompanion;
  }
  get boundedWatcherSessionCapability(): AgentService['boundedWatcherSessionCapability'] {
    if (this.watcherModes?.bounded) return approvedBoundedWatcherCapability;
    const service = this.hostService();
    return service?.boundedWatcherSessionCapability?.bind(service);
  }
  get assertScopedMemberAccount(): AgentService['assertScopedMemberAccount'] {
    const service = this.hostService();
    return service?.assertScopedMemberAccount?.bind(service) ?? this.input.nativePreparation?.assertScopedMemberAccount;
  }
  get resolveScopedNativeAccount(): AgentService['resolveScopedNativeAccount'] {
    const service = this.hostService();
    return (
      service?.resolveScopedNativeAccount?.bind(service) ?? this.input.nativePreparation?.resolveScopedNativeAccount
    );
  }
  get freshnessCarrierCapability(): AgentService['freshnessCarrierCapability'] {
    const service = this.hostService();
    return (
      service?.freshnessCarrierCapability?.bind(service) ?? this.input.nativePreparation?.freshnessCarrierCapability
    );
  }
  get contextCapability(): AgentService['contextCapability'] {
    const source = this.input.registry.resolve(this.input.ref, { catId: this.input.catId });
    const service = source?.hostService?.();
    return service?.contextCapability?.bind(service) ?? source?.contextCapability;
  }
  registeredContextIdentity() {
    return this.input.registry.resolve(this.input.ref, { catId: this.input.catId })?.contextIdentity;
  }
  get contextBinding(): AgentService['contextBinding'] {
    const service = this.hostService();
    return service?.contextBinding?.bind(service);
  }
  get contextBindingForCapacity(): AgentService['contextBindingForCapacity'] {
    const service = this.hostService();
    return service?.contextBindingForCapacity?.bind(service);
  }
  get requestNativeCompaction() {
    return this.nativeOperation('requestNativeCompaction');
  }
  get requestNativeGoal() {
    return this.nativeOperation('requestNativeGoal');
  }
  get requestNativeReview() {
    return this.nativeOperation('requestNativeReview');
  }
  get requestNativeStatus() {
    return this.nativeOperation('requestNativeStatus');
  }
  get requestNativeCapabilitySource() {
    return this.nativeOperation('requestNativeCapabilitySource');
  }
  get requestNativeFork() {
    return this.nativeOperation('requestNativeFork');
  }
  get openNativeRealtimeCompanion() {
    return this.nativeOperation('openNativeRealtimeCompanion');
  }
  get listLocalSessions() {
    return this.nativeOperation('listLocalSessions');
  }
  get inspectLocalSession() {
    return this.nativeOperation('inspectLocalSession');
  }
  get mcpSchemaDelivery() {
    return this.input.registry.resolve(this.input.ref, { catId: this.input.catId })?.mcpSchemaDelivery;
  }
  private nativeOperation<K extends NativeOperation>(
    operation: K,
    binding = this.preparedBinding(),
  ): AgentService[K] | undefined {
    const { service, source } = binding;
    const provided: Pick<AgentService, NativeOperation> | undefined =
      operation === 'listLocalSessions' || operation === 'inspectLocalSession' ? source : source?.nativeControl;
    const concrete = service?.[operation];
    const method = concrete ?? provided?.[operation];
    if (!method) return undefined;
    const call = method.bind(concrete ? service : provided) as (input: never) => Promise<unknown>;
    return (async (input: never) => {
      const failure = this.bindingFailure(binding);
      if (failure) throw new ExecutionAdmissionConflict(failure, failure === 'session_host_generation_changed');
      return call(input);
    }) as AgentService[K];
  }
  private preparedBinding(): PreparedBinding {
    const registration = this.input.registry.registrationToken(this.input.ref);
    const generation = this.input.registry.registrationGeneration(this.input.ref);
    const source = this.input.registry.resolve(this.input.ref, { catId: this.input.catId });
    const service = source?.hostService?.();
    return {
      registration,
      generation,
      source,
      service,
      provider: service && source?.bindHostService ? source.bindHostService(service) : source,
    };
  }
  private bindingFailure(binding: PreparedBinding) {
    const source = binding.source;
    if (!this.input.registry.has(this.input.ref) || !source) return 'session_implementation_unavailable';
    if (
      this.input.registry.registrationToken(this.input.ref) !== binding.registration ||
      source.hostService?.() !== binding.service ||
      (binding.service && source.bindHostService?.(binding.service) !== binding.provider)
    )
      return 'session_host_generation_changed';
  }
  private snapshot(binding: PreparedBinding) {
    const failure = this.bindingFailure(binding);
    if (failure || !binding.generation)
      throw new ExecutionAdmissionConflict(
        failure ?? 'session_implementation_unavailable',
        // A declared Agent plugin can still be activating when a member is already
        // routable; that is a retryable admission state, not a terminal conflict.
        failure === 'session_host_generation_changed' || failure === 'session_implementation_unavailable',
      );
    const implementation = binding.service?.implementationSnapshot?.();
    const clientId = binding.service ? implementation?.clientId : binding.source?.contextIdentity?.provider;
    return Object.freeze({
      key: this.implementationKey,
      generation: `${binding.generation}:${implementation?.generation ?? (binding.service ? agentServiceGeneration(binding.service) : 'provider')}`,
      compatibilityRevision: JSON.stringify([
        this.input.registry.compatibilityRevision(this.input.ref),
        implementation?.compatibilityRevision ?? implementation?.key ?? this.implementationKey,
      ]),
      ...(clientId ? { clientId } : {}),
    });
  }
  implementationSnapshot() {
    return this.snapshot(this.preparedBinding());
  }
  forInvocation(): AgentService {
    const binding = this.preparedBinding();
    const { service, source, provider } = binding;
    const view: AgentService = {
      cancellationMode: this.cancellationMode,
      usesSessionInstructions: provider?.usesSessionInstructions === true,
      windowsProviderHosts: service ? service.windowsProviderHosts : source?.windowsProviderHosts,
      windowsProviderHostForTurn: service
        ? service.windowsProviderHostForTurn?.bind(service)
        : source?.windowsProviderHostForTurn,
      requiresExactSavedResume: provider?.requiresExactSavedResume?.bind(provider),
      restoresHistoryOnIdentityChange: provider?.restoresHistoryOnIdentityChange,
      forInvocation: () => view,
      implementationSnapshot: () => this.snapshot(binding),
      injectsL0Natively:
        service?.injectsL0Natively?.bind(service) ??
        source?.injectsL0Natively ??
        this.input.nativePreparation?.injectsL0Natively,
      captureInvocationOptions:
        service?.captureInvocationOptions?.bind(service) ??
        source?.captureInvocationOptions ??
        this.input.nativePreparation?.captureInvocationOptions,
      supportsToolExecutionPolicy: this.toolPolicySupport(binding),
      watcherModes: source?.watcherModes,
      watcherPanel: source?.watcherPanel,
      liveCompanion: source?.liveCompanion,
      memoryCuration: source?.memoryCuration,
      boundedWatcherSessionCapability: source?.watcherModes?.bounded
        ? approvedBoundedWatcherCapability
        : service?.boundedWatcherSessionCapability?.bind(service),
      assertScopedMemberAccount:
        service?.assertScopedMemberAccount?.bind(service) ?? this.input.nativePreparation?.assertScopedMemberAccount,
      resolveScopedNativeAccount:
        service?.resolveScopedNativeAccount?.bind(service) ?? this.input.nativePreparation?.resolveScopedNativeAccount,
      freshnessCarrierCapability:
        service?.freshnessCarrierCapability?.bind(service) ?? this.input.nativePreparation?.freshnessCarrierCapability,
      contextCapability: service?.contextCapability?.bind(service) ?? source?.contextCapability,
      contextBinding: service?.contextBinding?.bind(service),
      contextBindingForCapacity: service?.contextBindingForCapacity?.bind(service),
      requestNativeCompaction: this.nativeOperation('requestNativeCompaction', binding),
      requestNativeGoal: this.nativeOperation('requestNativeGoal', binding),
      requestNativeReview: this.nativeOperation('requestNativeReview', binding),
      requestNativeStatus: this.nativeOperation('requestNativeStatus', binding),
      requestNativeCapabilitySource: this.nativeOperation('requestNativeCapabilitySource', binding),
      requestNativeFork: this.nativeOperation('requestNativeFork', binding),
      openNativeRealtimeCompanion: this.nativeOperation('openNativeRealtimeCompanion', binding),
      listLocalSessions: this.nativeOperation('listLocalSessions', binding),
      inspectLocalSession: this.nativeOperation('inspectLocalSession', binding),
      mcpSchemaDelivery: source?.mcpSchemaDelivery,
      invoke: (prompt, options) => this.run(prompt, options, binding),
      invokeWithContinuityPreflight: (preflight, options) => this.run(preflight, options, binding),
    };
    return view;
  }
  invoke(prompt: string, options?: AgentServiceOptions): AsyncIterable<AgentMessage> {
    return this.forInvocation().invoke(prompt, options);
  }
  invokeWithContinuityPreflight(
    preflight: ProviderContinuityPreflight,
    options?: AgentServiceOptions,
  ): AsyncIterable<AgentMessage> {
    return this.run(preflight, options, this.preparedBinding());
  }
  async releaseAll(reason: string): Promise<void> {
    const cached = this.cached;
    this.cached = undefined;
    const instances = cached ? [cached, ...this.activeTurnBridges] : [...this.activeTurnBridges];
    await Promise.all(
      instances.map((instance) => {
        instance.lifetime.abort();
        return this.releaseBridge(instance, reason);
      }),
    );
  }
  private releaseBridge(instance: SessionBridgeLifetime, reason: string): Promise<void> {
    instance.releasing ??= instance.bridge.releaseAll(reason);
    return instance.releasing;
  }
  private async *run(
    prompt: string | ProviderContinuityPreflight,
    options: AgentServiceOptions | undefined,
    binding: PreparedBinding,
  ): AsyncIterable<AgentMessage> {
    const source = binding.source;
    const scoped = options?.toolExecutionPolicy?.mode === 'plugin_native' && options.pluginNativeLaunch;
    const provider = binding.provider;
    const metadata = { ...(this.input.metadata ?? { provider: 'session-contract', model: 'unknown' }) };
    let code: string | undefined;
    const toolPolicy = options?.toolExecutionPolicy;
    const resolveScopedAccount = this.input.nativePreparation?.resolveScopedNativeAccount;
    const providerClient = options?.executionPreferences?.clientId;
    const account = options?.executionAccount;
    if (scoped && resolveScopedAccount && providerClient && account && options?.workingDirectory) {
      const cwd = options.workingDirectory;
      const assertCurrent = options.assertSessionBindingCurrent;
      options = {
        ...options,
        async assertSessionBindingCurrent() {
          await assertCurrent?.();
          const profile = await resolveScopedAccount({ workingDirectory: cwd, accountRef: account.accountRef });
          if (
            !profile ||
            providerProfileAccountSnapshot(providerClient, profile).accountRevision !== account.accountRevision
          )
            throw new ExecutionAdmissionConflict('The selected native account changed');
        },
      };
    }
    const watcherAuthorized =
      (toolPolicy?.mode === 'watcher' && source?.watcherModes?.bounded && options?.boundedWatcher) ||
      (toolPolicy?.mode === 'watcher_panel' && source?.watcherPanel && options?.panelWatcher);
    const failure = this.bindingFailure(binding);
    if (failure) {
      if (failure === 'session_implementation_unavailable') await this.releaseAll('implementation_unavailable');
      code = failure;
    } else if (source?.prepareHostService && !binding?.service) code = 'session_host_service_unavailable';
    else if (!provider) code = 'session_host_service_unavailable';
    else if (options?.liveCompanion && !source?.liveCompanion) code = 'live_carrier_unavailable';
    else if (
      toolPolicy?.mode === 'plugin_native' &&
      resolveScopedAccount &&
      (!scoped || !account || !providerClient || !options?.workingDirectory)
    )
      code = 'scoped_member_launch_unavailable';
    else if (
      toolPolicy &&
      !watcherAuthorized &&
      !(toolPolicy.mode === 'read_only' && options?.memoryCuration && source?.memoryCuration) &&
      this.toolPolicySupport(binding)?.(toolPolicy) !== true
    )
      code = 'read_only_tool_policy_unavailable';
    else if (!options?.hostSessionId) code = 'host_session_unavailable';
    if (code) {
      for (const type of ['error', 'done'] as const)
        yield {
          type,
          errorCode: code,
          ...(type === 'error'
            ? {
                error:
                  code === 'session_implementation_unavailable' && 'pluginId' in this.input.ref
                    ? `绑定的 ACP client 暂不可用（${this.input.ref.pluginId}/${this.input.ref.contributionId}）。请在设置 → 插件集成中检查配置并启用插件，或为成员选择其他 client。`
                    : code,
              }
            : {}),
          catId: this.input.catId,
          metadata: { ...metadata },
          timestamp: Date.now(),
        };
      return;
    }
    const isolatedTurn = scoped && resolveScopedAccount;
    // Saved ACP transports with a linked Job own a dedicated session bridge for the turn.
    if (
      provider &&
      options &&
      (isolatedTurn ||
        source?.sessionLifetime === 'turn' ||
        (options.registeredAcpLaunch && source?.windowsProviderHostForTurn?.(options)))
    ) {
      if (this.cached) await this.releaseAll('implementation_replaced');
      const bridge = new AgentSessionBridgeService({
        ...this.input,
        provider,
        passHostOptions: true,
        requireExactResume: true,
        resolveHostSession: () => ({
          sessionId: options.invocationId ?? '',
          resumeNativeSessionId: isolatedTurn ? undefined : options.sessionId,
        }),
      });
      const instance = { bridge, lifetime: new AbortController() };
      this.activeTurnBridges.add(instance);
      const signal = AbortSignal.any([instance.lifetime.signal, ...(options.signal ? [options.signal] : [])]);
      try {
        yield* typeof prompt === 'string'
          ? bridge.invoke(prompt, { ...options, signal })
          : bridge.invokeWithContinuityPreflight(prompt, { ...options, signal });
      } finally {
        await this.releaseBridge(instance, 'provider_turn_ended').finally(() =>
          this.activeTurnBridges.delete(instance),
        );
      }
      return;
    }
    let cached = this.cached;
    if (!cached || cached.provider !== provider) {
      const previous = this.cached;
      cached = {
        provider: provider as AgentSessionProvider,
        lifetime: new AbortController(),
        bridge: new AgentSessionBridgeService({
          ...this.input,
          provider: provider as AgentSessionProvider,
          passHostOptions: true,
          resolveHostSession: (opts) => ({
            sessionId: opts?.hostSessionId ?? '',
            resumeNativeSessionId: opts?.sessionId,
          }),
        }),
      };
      this.cached = cached;
      if (previous) {
        previous.lifetime.abort();
        await this.releaseBridge(previous, 'implementation_replaced');
      }
    }
    if (cached.lifetime.signal.aborted) {
      yield {
        type: 'done',
        catId: this.input.catId,
        timestamp: Date.now(),
        metadata: { ...metadata },
        errorCode: 'cancelled',
        providerOutcome: 'cancelled',
      };
      return;
    }
    const signal = AbortSignal.any([cached.lifetime.signal, ...(options?.signal ? [options.signal] : [])]);
    this.input.log?.info({ catId: this.input.catId }, '[session-contract] bridged');
    yield* typeof prompt === 'string'
      ? cached.bridge.invoke(prompt, { ...options, signal })
      : cached.bridge.invokeWithContinuityPreflight(prompt, { ...options, signal });
  }
}

export const selectSessionAgentService = <T>(
  ref: SessionImplementationRef | undefined,
  registered: (ref: SessionImplementationRef) => T,
  existing: () => T,
): T => (ref ? registered(ref) : existing());
