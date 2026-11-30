import type { CatId } from '@cat-cafe/shared';
import type { AgentMessage, AgentService, AgentServiceOptions, ProviderContinuityPreflight } from '../../types.js';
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
  metadata?: { provider: string; model: string };
  nativePreparation?: Pick<
    AgentService,
    | 'injectsL0Natively'
    | 'captureInvocationOptions'
    | 'freshnessCarrierCapability'
    | 'supportsToolExecutionPolicy'
    | 'assertScopedMemberAccount'
  >;
  resolveInstructions?(options: AgentServiceOptions): Promise<string>;
  log?: { info(...a: unknown[]): void; warn(...a: unknown[]): void };
}
interface PreparedBinding {
  registration?: symbol;
  generation?: string;
  source?: HostSessionImplementation;
  service?: AgentService;
  provider?: AgentSessionProvider;
}
export class RegisteredSessionAgentService implements AgentService {
  readonly cancellationMode = 'drain' as const;
  /** The concrete carrier owns this capability; the registered view must not invent coverage. */
  get windowsProviderHosts(): AgentService['windowsProviderHosts'] {
    return this.hostService()?.windowsProviderHosts;
  }
  private cached?: { provider: AgentSessionProvider; bridge: AgentSessionBridgeService; lifetime: AbortController };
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
    return service?.injectsL0Natively?.bind(service) ?? this.input.nativePreparation?.injectsL0Natively;
  }
  get captureInvocationOptions(): AgentService['captureInvocationOptions'] {
    const service = this.hostService();
    return service?.captureInvocationOptions?.bind(service) ?? this.input.nativePreparation?.captureInvocationOptions;
  }
  get supportsToolExecutionPolicy(): AgentService['supportsToolExecutionPolicy'] {
    const service = this.hostService();
    return (
      service?.supportsToolExecutionPolicy?.bind(service) ?? this.input.nativePreparation?.supportsToolExecutionPolicy
    );
  }
  get boundedWatcherSessionCapability(): AgentService['boundedWatcherSessionCapability'] {
    const service = this.hostService();
    return service?.boundedWatcherSessionCapability?.bind(service);
  }
  get assertScopedMemberAccount(): AgentService['assertScopedMemberAccount'] {
    const service = this.hostService();
    return service?.assertScopedMemberAccount?.bind(service) ?? this.input.nativePreparation?.assertScopedMemberAccount;
  }
  get resolveScopedNativeAccount(): AgentService['resolveScopedNativeAccount'] {
    const service = this.hostService();
    return service?.resolveScopedNativeAccount?.bind(service);
  }
  get freshnessCarrierCapability(): AgentService['freshnessCarrierCapability'] {
    const service = this.hostService();
    return (
      service?.freshnessCarrierCapability?.bind(service) ?? this.input.nativePreparation?.freshnessCarrierCapability
    );
  }
  get contextCapability(): AgentService['contextCapability'] {
    const service = this.hostService();
    return service?.contextCapability?.bind(service);
  }
  get contextBinding(): AgentService['contextBinding'] {
    const service = this.hostService();
    return service?.contextBinding?.bind(service);
  }
  get contextBindingForCapacity(): AgentService['contextBindingForCapacity'] {
    const service = this.hostService();
    return service?.contextBindingForCapacity?.bind(service);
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
        failure === 'session_host_generation_changed',
      );
    const implementation = binding.service?.implementationSnapshot?.();
    return Object.freeze({
      key: this.implementationKey,
      generation: `${binding.generation}:${implementation?.generation ?? (binding.service ? agentServiceGeneration(binding.service) : 'provider')}`,
      compatibilityRevision: JSON.stringify([
        this.input.registry.compatibilityRevision(this.input.ref),
        implementation?.compatibilityRevision ?? implementation?.key ?? this.implementationKey,
      ]),
      ...(implementation?.clientId ? { clientId: implementation.clientId } : {}),
    });
  }
  implementationSnapshot() {
    return this.snapshot(this.preparedBinding());
  }
  forInvocation(): AgentService {
    const binding = this.preparedBinding();
    const { service } = binding;
    const view: AgentService = {
      cancellationMode: this.cancellationMode,
      usesSessionInstructions: binding.provider?.usesSessionInstructions === true,
      windowsProviderHosts: service?.windowsProviderHosts,
      forInvocation: () => view,
      implementationSnapshot: () => this.snapshot(binding),
      injectsL0Natively: service?.injectsL0Natively?.bind(service) ?? this.input.nativePreparation?.injectsL0Natively,
      captureInvocationOptions:
        service?.captureInvocationOptions?.bind(service) ?? this.input.nativePreparation?.captureInvocationOptions,
      supportsToolExecutionPolicy:
        service?.supportsToolExecutionPolicy?.bind(service) ??
        this.input.nativePreparation?.supportsToolExecutionPolicy,
      boundedWatcherSessionCapability: service?.boundedWatcherSessionCapability?.bind(service),
      assertScopedMemberAccount:
        service?.assertScopedMemberAccount?.bind(service) ?? this.input.nativePreparation?.assertScopedMemberAccount,
      resolveScopedNativeAccount: service?.resolveScopedNativeAccount?.bind(service),
      freshnessCarrierCapability:
        service?.freshnessCarrierCapability?.bind(service) ?? this.input.nativePreparation?.freshnessCarrierCapability,
      contextCapability: service?.contextCapability?.bind(service),
      contextBinding: service?.contextBinding?.bind(service),
      contextBindingForCapacity: service?.contextBindingForCapacity?.bind(service),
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
    cached?.lifetime.abort();
    await cached?.bridge.releaseAll(reason);
  }
  private async *run(
    prompt: string | ProviderContinuityPreflight,
    options: AgentServiceOptions | undefined,
    binding: PreparedBinding,
  ): AsyncIterable<AgentMessage> {
    const source = binding.source;
    const provider = binding?.provider;
    const metadata = { ...(this.input.metadata ?? { provider: 'session-contract', model: 'unknown' }) };
    let code: string | undefined;
    const failure = this.bindingFailure(binding);
    if (failure) {
      if (failure === 'session_implementation_unavailable') await this.releaseAll('implementation_unavailable');
      code = failure;
    } else if (source?.prepareHostService && !binding?.service) code = 'session_host_service_unavailable';
    else if (!provider) code = 'session_host_service_unavailable';
    else if (
      options?.toolExecutionPolicy &&
      (
        binding.service?.supportsToolExecutionPolicy?.bind(binding.service) ??
        this.input.nativePreparation?.supportsToolExecutionPolicy
      )?.(options.toolExecutionPolicy) !== true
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
    if (options?.pluginNativeLaunch && this.input.nativePreparation?.supportsToolExecutionPolicy) {
      // A plugin-scoped member turn leases a fresh, per-invocation profile. It
      // must not inherit the ordinary member's cached Host or native session.
      const bridge = new AgentSessionBridgeService({
        ...this.input,
        provider: provider as AgentSessionProvider,
        passHostOptions: true,
        resolveHostSession: () => ({ sessionId: options.invocationId ?? options.hostSessionId ?? '' }),
      });
      try {
        yield* typeof prompt === 'string'
          ? bridge.invoke(prompt, options)
          : bridge.invokeWithContinuityPreflight(prompt, options);
      } finally {
        await bridge.releaseAll('scoped_member_turn_ended');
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
      previous?.lifetime.abort();
      await previous?.bridge.releaseAll('implementation_replaced');
    }
    if (cached.lifetime.signal.aborted) {
      yield {
        type: 'done',
        catId: this.input.catId,
        timestamp: Date.now(),
        metadata: { ...metadata },
        errorCode: 'cancelled',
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
