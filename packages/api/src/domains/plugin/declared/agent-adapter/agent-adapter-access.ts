import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { join } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { getRegisteredAcpConfig, isCatAvailable } from '../../../../config/cat-config-loader.js';
import { resolveActiveProjectRoot } from '../../../../utils/active-project-root.js';
import {
  type HostSessionImplementation,
  type SessionImplementationRegistry,
  sessionImplementationKey,
} from '../../../cats/services/agents/session-contract/implementation-registry.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import type { ModulePluginRuntime } from '../../builtin-runtime/carriers/module-plugin-runtime.js';
import type { PluginRuntimeAdmission } from '../../carrier/runtime-carrier.js';
import { ExternalPluginRuntimeError } from '../../external-runtime/types.js';
import type { PluginInventoryStore } from '../../host-inventory/ports.js';
import { readApprovedAgentArchive } from '../agent-adapter-archive-identity.js';
import { nativeSessionPluginIds } from '../agent-adapter-official-clients.js';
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
  readonly codexWatcherModesFor?: (catId: string) => HostSessionImplementation['codexWatcherModes'];
  readonly codexMemoryCurationFor?: (catId: string) => true | undefined;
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
      'openProcess' | 'inspect' | 'authorizeAccount' | 'requestInteraction' | 'watcher'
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

function assertPortableMemberAccess(catId: string, ref: Ref, context?: AgentAdapterV2HostContext) {
  const role = catRegistry.tryGet(catId)?.config;
  const choice =
    role?.agentProvider === undefined && role?.carrier === 'acp'
      ? getRegisteredAcpConfig(catId, resolveActiveProjectRoot(), { persistMigrations: false })?.agentProvider
      : role?.agentProvider;
  if (choice !== sessionImplementationKey(ref) || !isCatAvailable(catId))
    throw new HostProviderLaunchRejected('成员尚未启用或未绑定此 Agent 插件。');
  if (
    context?.nativeLaunch ||
    context?.executionAccount ||
    context?.toolExecutionPolicy ||
    Object.keys(context?.accountEnv ?? {}).length
  ) {
    throw new HostProviderLaunchRejected('此 Agent 插件未获准使用成员的原生启动、账号或工具策略。');
  }
}

export function createAgentAdapterAccess(
  inventory: Pick<PluginInventoryStore, 'readCurrentAuthority'>,
  runtime: Pick<ModulePluginRuntime, 'agentAdapter' | 'invoke' | 'operationActivationSignal'> &
    Partial<Pick<ModulePluginRuntime, 'agentAdapterPackageRoot'>>,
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
    const context = options?.hostContext;
    if (context?.action === 'startTurn' && context.prepareWorkerTurn) {
      try {
        await context.prepareWorkerTurn();
        signal.throwIfAborted();
      } catch (cause) {
        throw new HostProviderLaunchRejected(
          cause instanceof Error ? cause.message : 'Worker request was not admitted',
          {
            cause,
          },
        );
      }
    }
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
      const nativeIdentity = nativeSessionPluginIds.has(instance.pluginId);
      if (nativeIdentity && !resolveTransport) return;
      const approvedDigest = nativeIdentity
        ? readApprovedAgentArchive(
            admission,
            runtime.agentAdapterPackageRoot?.(instance.pluginInstanceId, instance.packageDigest),
          )
        : instance.packageDigest;
      const approvedAdmission =
        approvedDigest === instance.packageDigest
          ? admission
          : {
              ...admission,
              instance: { ...instance, packageDigest: approvedDigest },
              packageRecord: { ...admission.packageRecord, packageDigest: approvedDigest },
            };
      const nativeTransport = resolveTransport?.(
        approvedAdmission,
        declaration,
        (action, params, signal, nativeRuntime) => {
          const inspect = action === 'detect' ? nativeRuntime?.inspect?.bind(nativeRuntime) : undefined;
          const openProcess =
            action === 'openSession' || action === 'startTurn' || action === 'catalog'
              ? nativeRuntime?.openProcess?.bind(nativeRuntime)
              : undefined;
          const authorizeAccount =
            action === 'openSession' ? nativeRuntime?.authorizeAccount?.bind(nativeRuntime) : undefined;
          const requestInteraction =
            action === 'startTurn' ? nativeRuntime?.requestInteraction?.bind(nativeRuntime) : undefined;
          const watcher = action === 'openSession' || action === 'startTurn' ? nativeRuntime?.watcher : undefined;
          const port = inspect
            ? { inspect }
            : openProcess || authorizeAccount || requestInteraction || watcher
              ? {
                  ...(openProcess ? { openProcess } : {}),
                  ...(watcher ? { watcher } : {}),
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
        },
      );
      if (!nativeTransport && nativeIdentity) return;
      const transport: TransportInvoke =
        nativeTransport ??
        ((action, params, signal) => runtime.invoke(instance.pluginInstanceId, action, params, { signal }));
      const {
        sessionLifetime,
        windowsProviderHosts,
        usesSessionInstructions,
        codexWatcherModesFor,
        codexMemoryCurationFor,
        captureInvocationOptionsFor,
      } = transport;
      const ref = { pluginId: instance.pluginId, contributionId: declaration.id };
      const providers = new Map<string, HostSessionImplementation>();
      const unregister = registry.register(
        ref,
        ({ catId }) => {
          const sessionTransport: TransportInvoke =
            nativeTransport ??
            ((action, params, signal, hostContext) => {
              if (['openSession', 'startTurn', 'input'].includes(action))
                assertPortableMemberAccess(catId, ref, hostContext);
              return transport(action, params, signal);
            });
          const provider = providers.get(catId) ?? {
            ...createAgentAdapterSessionProvider(
              (action, params, signal, hostContext) => {
                if (hostContext?.action === 'startTurn' && hostContext.prepareWorkerTurn)
                  assertPortableMemberAccess(catId, ref, hostContext);
                return invoke(ref, action, params, { signal, lifetime, transport: sessionTransport, hostContext });
              },
              lifetime,
              declaration.operations.includes('input'),
              catId,
              nativeTransport ? undefined : sessionImplementationKey(ref),
            ),
            ...(sessionLifetime ? { sessionLifetime } : {}),
            ...(sessionLifetime === 'turn' && windowsProviderHosts === true ? { windowsProviderHosts } : {}),
            get codexWatcherModes() {
              return codexWatcherModesFor?.(catId);
            },
            get codexMemoryCuration() {
              return codexMemoryCurationFor?.(catId);
            },
            ...(usesSessionInstructions === true ? { usesSessionInstructions } : {}),
            get captureInvocationOptions() {
              return captureInvocationOptionsFor?.(catId);
            },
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
    async detectRegistered(ref: Ref, signal: AbortSignal) {
      const current = await active(ref);
      const discovery = current && discoveryTransports.get(current.lifetime);
      if (!current || !discovery) return;
      const options = { lifetime: current.lifetime, signal: AbortSignal.any([signal, discovery.signal]) };
      const [state, description] = await Promise.all([
        invoke(ref, 'detect', {}, options),
        invoke(ref, 'describe', {}, options),
      ]);
      const latest = await active(ref);
      options.signal.throwIfAborted();
      if (
        latest?.lifetime !== current.lifetime ||
        latest.instance.lifecycleRevision !== current.instance.lifecycleRevision
      )
        throw new ExternalPluginRuntimeError('INSTANCE_NOT_RUNNABLE', 'Agent adapter activation changed');
      return {
        candidates: [
          {
            id: ref.contributionId,
            label: agentAdapterDescription.parse(description).title,
            state: agentAdapterDetection.parse(state),
          },
        ],
        binding: {
          ...ref,
          pluginInstanceId: current.instance.pluginInstanceId,
          packageDigest: current.instance.packageDigest,
          lifecycleRevision: current.instance.lifecycleRevision,
        },
      };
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
