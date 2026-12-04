import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { join } from 'node:path';
import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import {
  type HostSessionImplementation,
  type SessionImplementationRegistry,
  sessionImplementationKey,
} from '../../cats/services/agents/session-contract/implementation-registry.js';
import type { ModulePluginRuntime } from '../builtin-runtime/carriers/module-plugin-runtime.js';
import type { PluginRuntimeAdmission } from '../carrier/runtime-carrier.js';
import { ExternalPluginRuntimeError } from '../external-runtime/types.js';
import type { PluginInventoryStore } from '../host-inventory/ports.js';
import {
  type AgentAdapterDeclaration,
  type AgentAdapterOperation,
  agentAdapterAccount,
  agentAdapterCatalog,
  agentAdapterDescription,
  agentAdapterDetection,
  agentAdapterOptions,
} from './agent-adapter-contract.js';
import { type AgentAdapterV2HostContext, createAgentAdapterSessionProvider } from './agent-adapter-session-provider.js';

type Ref = { pluginId: string; contributionId: string };
type AccountSlot = { operator: string; ref: string; dataRoot: string };
interface TransportInvoke
  extends Pick<HostSessionImplementation, 'sessionLifetime' | 'windowsProviderHosts' | 'usesSessionInstructions'> {
  readonly captureInvocationOptionsFor?: (catId: string) => HostSessionImplementation['captureInvocationOptions'];
  (
    action: AgentAdapterOperation,
    params: Record<string, unknown>,
    signal: AbortSignal,
    hostContext?: AgentAdapterV2HostContext,
  ): Promise<unknown>;
}

export type ResolveAgentAdapterV2Transport = (
  admission: PluginRuntimeAdmission,
  declaration: AgentAdapterDeclaration,
  invokeModule: (
    action: AgentAdapterOperation,
    params: Record<string, unknown>,
    signal: AbortSignal,
    nativeRuntime?: Pick<
      AgentAdapterNativeRuntime,
      'openProcess' | 'inspect' | 'authorizeAccount' | 'requestInteraction'
    >,
  ) => Promise<unknown>,
) => TransportInvoke | undefined;
type DiscoveryTransport = { transport: TransportInvoke; signal: AbortSignal };

type CallOptions = {
  lifetime?: AbortSignal;
  signal?: AbortSignal;
  transport?: TransportInvoke;
  hostContext?: AgentAdapterV2HostContext;
};

export function createAgentAdapterAccess(
  inventory: Pick<PluginInventoryStore, 'readCurrentAuthority'>,
  runtime: Pick<ModulePluginRuntime, 'agentAdapter' | 'invoke' | 'operationActivationSignal'>,
  resolveTransport?: ResolveAgentAdapterV2Transport,
) {
  const discoveryTransports = new WeakMap<AbortSignal, DiscoveryTransport>();
  async function active(ref: Ref) {
    const authority = await inventory.readCurrentAuthority(ref.pluginId);
    const instance = authority?.instance;
    if (
      instance?.lifecycleState !== 'installed' ||
      instance.activationState !== 'enabled' ||
      instance.runtimeState !== 'healthy'
    )
      return;
    const declaration = runtime.agentAdapter(instance.pluginInstanceId, instance.packageDigest);
    const lifetime = runtime.operationActivationSignal(instance.pluginInstanceId);
    if (declaration?.id === ref.contributionId && lifetime && !lifetime.aborted)
      return { instance, declaration, lifetime };
  }
  function accountContext(ref: Ref, slot: AccountSlot) {
    const key = createHash('sha256')
      .update(JSON.stringify([slot.operator, sessionImplementationKey(ref), slot.ref]))
      .digest('hex');
    return { accountRef: slot.ref, accountHome: join(slot.dataRoot, 'agent-adapter-accounts', key) };
  }
  async function invoke(
    ref: Ref,
    action: AgentAdapterOperation,
    params: Record<string, unknown>,
    options?: CallOptions,
  ) {
    const current = await active(ref);
    if (!current || (options?.lifetime && options.lifetime !== current.lifetime))
      throw new ExternalPluginRuntimeError('INSTANCE_NOT_RUNNABLE', 'Agent adapter activation changed');
    if (!current.declaration.operations.includes(action))
      throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', 'Agent adapter did not declare this operation');
    const deadline = new AbortController();
    const discovery =
      action === 'detect' || action === 'catalog' ? discoveryTransports.get(current.lifetime) : undefined;
    const transport = discovery?.transport ?? options?.transport;
    const signals = [current.lifetime, deadline.signal];
    if (options?.signal) signals.push(options.signal);
    if (discovery) signals.push(discovery.signal);
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();
    // Bound the action response. An accepted event stream keeps the activation
    // and caller signals but must outlive this startup timer.
    const timer = setTimeout(
      () => deadline.abort(new DOMException('Agent adapter action deadline exceeded', 'TimeoutError')),
      action === 'openSession' || action === 'release' ? 60_000 : action === 'catalog' ? 30_000 : 10_000,
    );
    timer.unref();
    let subscription: ReturnType<typeof addAbortListener> | undefined;
    const aborted = new Promise<never>((_, reject) => {
      subscription = addAbortListener(signal, () => reject(signal.reason));
    });
    const response = await Promise.race([
      transport
        ? transport(action, params, signal, options?.hostContext)
        : runtime.invoke(current.instance.pluginInstanceId, action, params, signal),
      aborted,
    ]).finally(() => {
      clearTimeout(timer);
      subscription?.[Symbol.dispose]();
    });
    signal.throwIfAborted();
    const latest = await active(ref);
    if (
      latest?.lifetime !== current.lifetime ||
      latest.instance.lifecycleRevision !== current.instance.lifecycleRevision
    )
      throw new ExternalPluginRuntimeError('INSTANCE_NOT_RUNNABLE', 'Agent adapter activation changed');
    discovery?.signal.throwIfAborted();
    return response;
  }
  return {
    declaration: runtime.agentAdapter.bind(runtime),
    registerSession(admission: PluginRuntimeAdmission, registry: SessionImplementationRegistry) {
      const instance = admission.instance;
      const declaration = runtime.agentAdapter(instance.pluginInstanceId, instance.packageDigest);
      const lifetime = runtime.operationActivationSignal(instance.pluginInstanceId);
      if (!declaration || !lifetime || lifetime.aborted) return;
      const transport = resolveTransport?.(admission, declaration, (action, params, signal, nativeRuntime) => {
        const inspect = action === 'detect' ? nativeRuntime?.inspect?.bind(nativeRuntime) : undefined;
        const openProcess =
          action === 'openSession' || action === 'startTurn' || action === 'catalog'
            ? nativeRuntime?.openProcess?.bind(nativeRuntime)
            : undefined;
        const authorizeAccount =
          action === 'openSession' ? nativeRuntime?.authorizeAccount?.bind(nativeRuntime) : undefined;
        const requestInteraction =
          action === 'startTurn' ? nativeRuntime?.requestInteraction?.bind(nativeRuntime) : undefined;
        const port = inspect
          ? { inspect }
          : openProcess || authorizeAccount || requestInteraction
            ? {
                ...(openProcess ? { openProcess } : {}),
                ...(authorizeAccount
                  ? {
                      authorizeAccount: (proof: string, requested: AbortSignal) =>
                        authorizeAccount(proof, AbortSignal.any([signal, requested])),
                    }
                  : {}),
                ...(requestInteraction
                  ? {
                      requestInteraction: (request: unknown, requested: AbortSignal) =>
                        requestInteraction(request, AbortSignal.any([signal, requested])),
                    }
                  : {}),
              }
            : undefined;
        return runtime.invoke(instance.pluginInstanceId, action, params, { signal, nativeRuntime: port });
      });
      if (!transport) return;
      const { sessionLifetime, windowsProviderHosts, usesSessionInstructions, captureInvocationOptionsFor } = transport;
      const ref = { pluginId: instance.pluginId, contributionId: declaration.id };
      const providers = new Map<string, HostSessionImplementation>();
      const unregister = registry.register(
        ref,
        ({ catId }) => {
          const provider = providers.get(catId) ?? {
            ...createAgentAdapterSessionProvider(
              (action, params, signal, hostContext) =>
                invoke(ref, action, params, { signal, lifetime, transport, hostContext }),
              lifetime,
              declaration.operations.includes('input'),
              catId,
            ),
            ...(sessionLifetime ? { sessionLifetime } : {}),
            ...(sessionLifetime === 'turn' && windowsProviderHosts === true ? { windowsProviderHosts } : {}),
            ...(usesSessionInstructions === true ? { usesSessionInstructions } : {}),
            ...(captureInvocationOptionsFor ? { captureInvocationOptions: captureInvocationOptionsFor(catId) } : {}),
          };
          providers.set(catId, provider);
          return provider;
        },
        JSON.stringify([sessionImplementationKey(ref), declaration.protocolVersion]),
      );
      const discoveryLifetime = new AbortController();
      const discovery = { transport, signal: discoveryLifetime.signal };
      discoveryTransports.set(lifetime, discovery);
      return () => {
        if (discoveryTransports.get(lifetime) === discovery) discoveryTransports.delete(lifetime);
        unregister();
        discoveryLifetime.abort(
          new ExternalPluginRuntimeError('INSTANCE_NOT_RUNNABLE', 'Agent adapter discovery registration changed'),
        );
      };
    },
    async describe(ref: Ref, signal?: AbortSignal) {
      return agentAdapterDescription.parse(await invoke(ref, 'describe', {}, { signal }));
    },
    async detect(ref: Ref, signal?: AbortSignal) {
      return agentAdapterDetection.parse(await invoke(ref, 'detect', {}, { signal }));
    },
    async catalogGeneration(ref: Ref) {
      const current = await active(ref);
      if (!current?.declaration.operations.includes('catalog') || !discoveryTransports.has(current.lifetime)) return;
      const { pluginInstanceId, packageDigest, lifecycleRevision } = current.instance;
      return JSON.stringify([pluginInstanceId, packageDigest, lifecycleRevision]);
    },
    async catalog(ref: Ref, target: { cwd: string; command: string }, signal?: AbortSignal) {
      const current = await active(ref);
      if (!current?.declaration.operations.includes('catalog') || !discoveryTransports.has(current.lifetime)) return;
      return agentAdapterCatalog.parse(
        await invoke(
          ref,
          'catalog',
          {},
          {
            signal,
            lifetime: current.lifetime,
            hostContext: { action: 'catalog', ...target },
          },
        ),
      );
    },
    async options(ref: Ref, input: { model?: string; refresh?: boolean; account?: AccountSlot }, signal?: AbortSignal) {
      const current = await active(ref);
      if (!current || !current.declaration.operations.includes('options')) return;
      return agentAdapterOptions.parse(
        await invoke(
          ref,
          'options',
          {
            model: input.model,
            fresh: input.refresh ?? false,
            ...(input.account ? { account: accountContext(ref, input.account) } : {}),
          },
          { signal, lifetime: current.lifetime },
        ),
      );
    },
    async account(ref: Ref, slot: AccountSlot, signal?: AbortSignal) {
      const context = accountContext(ref, slot);
      const plan = agentAdapterAccount.parse(await invoke(ref, 'account', context, { signal }));
      return { ...context, ...plan };
    },
  };
}
