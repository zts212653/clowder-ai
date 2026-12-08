import { addAbortListener } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { catRegistry } from '@cat-cafe/shared';
import {
  type AgentAdapterNativeRuntime,
  agentAdapterLocalSessionListSchema,
  agentAdapterLocalSessionSchema,
} from '@clowder-ai/agent-contract';
import {
  type HostSessionImplementation,
  type SessionImplementationRegistry,
  sessionImplementationKey,
} from '../../../cats/services/agents/session-contract/implementation-registry.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import type { LocalSessionReadInput } from '../../../cats/services/types.js';
import type { ModulePluginRuntime } from '../../builtin-runtime/carriers/module-plugin-runtime.js';
import { projectAgentAdapterPorts } from '../../builtin-runtime/carriers/project-agent-adapter-ports.js';
import type { PluginRuntimeAdmission } from '../../carrier/runtime-carrier.js';
import { ExternalPluginRuntimeError } from '../../external-runtime/types.js';
import type { PluginInventoryStore } from '../../host-inventory/ports.js';
import type { AgentAdapterAccountScope } from '../agent-adapter-access.js';
import type { createUnifiedSessionGrant } from '../agent-adapter-native/unified-session-grant.js';
import { nativeSessionPluginIds } from '../agent-adapter-official-clients.js';
import {
  type AgentAdapterEntry,
  type AgentAdapterOperation,
  agentAdapterActionName,
  agentAdapterEntries,
} from './agent-adapter-contract.js';
import type { IsolatedAgentAdapterLauncher } from './agent-adapter-isolated-text.js';
import {
  type AgentAdapterV2HostContext,
  createAgentAdapterV2SessionProvider,
} from './agent-adapter-session-provider.js';
import { createAgentAdapterV2Discovery } from './agent-adapter-v2-discovery.js';
import { resolveIsolatedTextAccount } from './isolated-text-account.js';
import { assertPortableMemberAccess } from './portable-agent-adapter-scope.js';
import { isVerifiedAgentArchive } from './verified-agent-archive.js';

export type Ref = { pluginId: string; contributionId: string };

function nativeControlPorts(
  operations: readonly AgentAdapterOperation[],
  controls: HostSessionImplementation['nativeControl'],
): HostSessionImplementation['nativeControl'] {
  if (!controls) return;
  return {
    requestNativeCompaction: operations.includes('compact')
      ? controls.requestNativeCompaction?.bind(controls)
      : undefined,
    requestNativeStatus: operations.includes('status') ? controls.requestNativeStatus?.bind(controls) : undefined,
    requestNativeFork: operations.includes('fork') ? controls.requestNativeFork?.bind(controls) : undefined,
    requestNativeReview: operations.includes('review') ? controls.requestNativeReview?.bind(controls) : undefined,
    requestNativeGoal: operations.includes('goal') ? controls.requestNativeGoal?.bind(controls) : undefined,
    requestNativeCapabilitySource: operations.includes('capabilitySource')
      ? controls.requestNativeCapabilitySource?.bind(controls)
      : undefined,
    openNativeRealtimeCompanion: operations.includes('realtimeCompanion')
      ? controls.openNativeRealtimeCompanion?.bind(controls)
      : undefined,
  };
}

interface TransportInvoke
  extends Pick<
    HostSessionImplementation,
    | 'contextIdentity'
    | 'sessionLifetime'
    | 'windowsProviderHosts'
    | 'usesSessionInstructions'
    | 'supportsToolExecutionPolicy'
  > {
  readonly codexWatcherModesFor?: (catId: string) => HostSessionImplementation['codexWatcherModes'];
  readonly watcherPanelFor?: (catId: string) => true | undefined;
  readonly negotiatesInitialReadReceipt?: true;
  readonly liveCompanionFor?: (catId: string) => true | undefined;
  readonly memoryCurationFor?: (catId: string) => true | undefined;
  /** The transport completes Host preparation before passing the action signal to invokeModule. */
  readonly startTurnDeadlineAtWorker?: true;
  readonly captureInvocationOptionsFor?: (catId: string) => HostSessionImplementation['captureInvocationOptions'];
  readonly nativeControlFor?: (catId: string) => HostSessionImplementation['nativeControl'];
  readonly acceptsNativeImages?: true;
  (
    action: AgentAdapterOperation,
    params: Record<string, unknown>,
    signal: AbortSignal,
    hostContext?: AgentAdapterV2HostContext,
  ): Promise<unknown>;
}
export type ResolveAgentAdapterV2Transport = (
  admission: PluginRuntimeAdmission,
  declaration: AgentAdapterEntry & { protocolVersion: 2 },
  invokeModule: (
    action: AgentAdapterOperation,
    params: Record<string, unknown>,
    signal: AbortSignal,
    nativeRuntime?: AgentAdapterNativeRuntime,
  ) => Promise<unknown>,
) => TransportInvoke | undefined;
export type SelectedTransport = {
  transport: TransportInvoke;
  signal?: AbortSignal;
  withAccount?(account: AgentAdapterAccountScope): TransportInvoke;
};
export type CallOptions = {
  lifetime?: AbortSignal;
  signal?: AbortSignal;
  transportFor?(lifetime: AbortSignal): SelectedTransport | undefined;
  hostContext?: AgentAdapterV2HostContext;
  quotaTimeoutMs?: number;
};

export type AgentQuotaAccess = Pick<ReturnType<typeof createAgentAdapterV2Access>, 'quotaAdapter' | 'quota'>;

export function createAgentAdapterV2Access(
  inventory: Pick<PluginInventoryStore, 'readCurrentAuthority' | 'snapshot'>,
  runtime: Pick<
    ModulePluginRuntime,
    'agentAdapterV2' | 'agentAdapterPackageRoot' | 'invoke' | 'operationActivationSignal'
  >,
  resolveTransport?: ResolveAgentAdapterV2Transport,
  createNativeSession?: typeof createUnifiedSessionGrant,
  launchIsolatedText?: IsolatedAgentAdapterLauncher,
  isolatedTextProjectRoot?: string,
) {
  const discoveryTransports = new WeakMap<AbortSignal, Map<string, SelectedTransport>>();
  const workerResponseDeadlines = new WeakMap<AbortSignal, () => void>();
  const discoveryTransport = (ref: Ref, lifetime: AbortSignal) =>
    discoveryTransports.get(lifetime)?.get(sessionImplementationKey(ref));

  async function active(ref: Ref) {
    const authority = await inventory.readCurrentAuthority(ref.pluginId);
    const instance = authority?.instance;
    if (
      instance?.lifecycleState !== 'installed' ||
      instance.activationState !== 'enabled' ||
      instance.runtimeState !== 'healthy'
    )
      return;
    const declaration = runtime.agentAdapterV2(instance.pluginInstanceId, instance.packageDigest);
    const lifetime = runtime.operationActivationSignal(instance.pluginInstanceId);
    if (!declaration || !lifetime || lifetime.aborted) return;
    const entry = agentAdapterEntries(declaration).find(({ id }) => id === ref.contributionId);
    if (entry) return { instance, declaration, entry, lifetime, provenance: authority?.packageRecord?.provenance };
  }
  async function invoke(
    ref: Ref,
    action: AgentAdapterOperation,
    params: Record<string, unknown>,
    { lifetime, signal: callerSignal, transportFor, hostContext, quotaTimeoutMs }: CallOptions,
  ) {
    const current = await active(ref);
    if (!current || (lifetime && lifetime !== current.lifetime))
      throw new ExternalPluginRuntimeError('INSTANCE_NOT_RUNNABLE', 'Agent adapter activation changed');
    if (!current.entry.operations.includes(action))
      throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', 'Agent adapter did not declare this operation');
    const registration = discoveryTransport(ref, current.lifetime);
    if (nativeSessionPluginIds.has(ref.pluginId) && !registration)
      throw new ExternalPluginRuntimeError('INSTANCE_NOT_RUNNABLE', 'Official Agent contribution is not registered');
    const nativeLaunch = hostContext?.nativeLaunch;
    if (
      nativeLaunch?.live &&
      (!('capabilities' in current.entry && current.entry.capabilities?.liveCompanion) ||
        registration?.transport.liveCompanionFor?.(nativeLaunch.catId) !== true)
    )
      throw new HostProviderLaunchRejected('Live requires a registered and available native carrier');
    if (
      nativeLaunch?.memoryCuration &&
      (!('capabilities' in current.entry && current.entry.capabilities?.memoryCuration === true) ||
        registration?.transport.memoryCurationFor?.(nativeLaunch.catId) !== true)
    )
      throw new HostProviderLaunchRejected('Memory curation requires a registered and available read-only carrier');
    const deadline = new AbortController();
    const selection = transportFor?.(current.lifetime);
    const signal = AbortSignal.any(
      [current.lifetime, deadline.signal, callerSignal, selection?.signal, registration?.signal].filter(
        (candidate) => candidate !== undefined,
      ),
    );
    signal.throwIfAborted();
    if (hostContext?.action === 'startTurn' && hostContext.prepareWorkerTurn) {
      // Settle the Host request ledger before starting the Worker's response deadline.
      try {
        await hostContext.prepareWorkerTurn();
        signal.throwIfAborted();
      } catch (cause) {
        throw new HostProviderLaunchRejected(
          cause instanceof Error ? cause.message : 'Worker request was not admitted',
          { cause },
        );
      }
    }
    // Bound the action response. An accepted event stream keeps the activation
    // and caller signals but must outlive this startup timer.
    let timer: NodeJS.Timeout | undefined;
    const startDeadline = () => {
      timer ??= setTimeout(
        () => deadline.abort(new DOMException('Agent adapter action deadline exceeded', 'TimeoutError')),
        action === 'openSession' || action === 'release'
          ? 60_000
          : action === 'catalog'
            ? 30_000
            : action === 'quota'
              ? (quotaTimeoutMs ?? 22_000)
              : 10_000,
      ).unref();
    };
    if (action === 'startTurn' && selection?.transport.startTurnDeadlineAtWorker)
      workerResponseDeadlines.set(signal, startDeadline);
    else startDeadline();
    let subscription: ReturnType<typeof addAbortListener> | undefined;
    const aborted = new Promise<never>((_, reject) => {
      subscription = addAbortListener(signal, () => reject(signal.reason));
    });
    const response = await Promise.race([
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return selection
          ? selection.transport(action, params, signal, hostContext)
          : runtime.invoke(
              current.instance.pluginInstanceId,
              agentAdapterActionName(current.declaration, current.entry, action),
              params,
              { signal },
            );
      }),
      aborted,
    ]).finally(() => {
      clearTimeout(timer);
      workerResponseDeadlines.delete(signal);
      subscription?.[Symbol.dispose]();
    });
    signal.throwIfAborted();
    const latest = await active(ref);
    if (
      latest?.lifetime !== current.lifetime ||
      latest.instance.lifecycleRevision !== current.instance.lifecycleRevision
    )
      throw new ExternalPluginRuntimeError('INSTANCE_NOT_RUNNABLE', 'Agent adapter activation changed');
    selection?.signal?.throwIfAborted();
    registration?.signal?.throwIfAborted();
    return response;
  }
  return {
    declaration: runtime.agentAdapterV2.bind(runtime),
    registerSession(admission: PluginRuntimeAdmission, registry: SessionImplementationRegistry) {
      const instance = admission.instance;
      const declaration = runtime.agentAdapterV2(instance.pluginInstanceId, instance.packageDigest);
      const lifetime = runtime.operationActivationSignal(instance.pluginInstanceId);
      if (!declaration || !lifetime || lifetime.aborted) return;
      const nativeIdentity = nativeSessionPluginIds.has(instance.pluginId);
      if (nativeIdentity && !resolveTransport && !createNativeSession) return;
      const entries = agentAdapterEntries(declaration);
      const duplicate = entries.find(({ id }) => registry.has({ pluginId: instance.pluginId, contributionId: id }));
      if (duplicate) throw new Error(`Duplicate session implementation: ${instance.pluginId}/${duplicate.id}`);
      const registrations = entries.map((entry) => {
        const ref = { pluginId: instance.pluginId, contributionId: entry.id };
        const key = sessionImplementationKey(ref);
        const invokeModule: Parameters<ResolveAgentAdapterV2Transport>[2] = (action, params, signal, nativeRuntime) => {
          if (action === 'startTurn') {
            signal.throwIfAborted();
            workerResponseDeadlines.get(signal)?.();
          }
          const ports = projectAgentAdapterPorts(entry, action, signal, nativeRuntime);
          return runtime.invoke(instance.pluginInstanceId, agentAdapterActionName(declaration, entry, action), params, {
            signal,
            ...(ports ? { nativeRuntime: ports } : {}),
          });
        };
        const nativeTransport = resolveTransport?.(
          admission,
          { ...entry, protocolVersion: declaration.protocolVersion },
          invokeModule,
        );
        const nativeSession = nativeTransport
          ? undefined
          : createNativeSession?.({
              admission,
              entry,
              packageRoot: runtime.agentAdapterPackageRoot?.(instance.pluginInstanceId, instance.packageDigest),
            });
        return { entry, ref, key, nativeTransport, nativeSession, invokeModule };
      });
      const releases = registrations.flatMap(({ entry, ref, key, nativeTransport, nativeSession, invokeModule }) => {
        if (nativeIdentity && !nativeTransport && !nativeSession) return [];
        const transport: TransportInvoke =
          nativeTransport ??
          ((action, params, signal, context) => {
            const catalog =
              action === 'catalog' && context?.action === 'catalog'
                ? nativeSession?.grantCatalog({ cwd: context.cwd, command: context.command }, signal)
                : undefined;
            const history =
              context?.action === 'listLocalSessions' || context?.action === 'inspectLocalSession'
                ? { catId: context.roleId, localSession: context.localSession }
                : undefined;
            return invokeModule(action, params, signal, catalog ?? nativeSession?.grant(lifetime, action, history));
          });
        const {
          contextIdentity,
          sessionLifetime,
          windowsProviderHosts,
          usesSessionInstructions,
          supportsToolExecutionPolicy,
          codexWatcherModesFor,
          watcherPanelFor,
          liveCompanionFor,
          memoryCurationFor,
          captureInvocationOptionsFor,
        } = transport;

        const providers = new Map<string, HostSessionImplementation>();
        const capabilities = 'capabilities' in entry ? entry.capabilities : undefined;
        const isolatedAuth = capabilities?.isolatedTextAuth;
        const getIsolatedAccount =
          isolatedAuth && isolatedTextProjectRoot && 'clientId' in entry && isVerifiedAgentArchive(admission, entry)
            ? (catId: string) => {
                const role = catRegistry.tryGet(catId)?.config;
                return role?.clientId === entry.clientId
                  ? resolveIsolatedTextAccount(isolatedTextProjectRoot, role, isolatedAuth.protocol)
                  : undefined;
              }
            : undefined;
        const unregister = registry.register(
          ref,
          ({ catId }) => {
            const registered = providers.get(catId);
            if (registered) return registered;
            const sessionTransport: SelectedTransport = {
              transport:
                nativeTransport ??
                ((action, params, signal, context) => {
                  if (
                    ['openSession', 'startTurn', 'input', 'inspectInput', 'inspectSessionContinuity'].includes(action)
                  )
                    assertPortableMemberAccess(catId, ref, context);
                  return transport(action, params, signal, nativeIdentity ? context : undefined);
                }),
            };
            const readLocalHistory = (
              action: 'listLocalSessions' | 'inspectLocalSession',
              params: { limit: number } | { sessionId: string },
              scope: LocalSessionReadInput,
            ) => {
              if (!nativeIdentity) assertPortableMemberAccess(catId, ref);
              return invoke(ref, action, params, {
                lifetime,
                transportFor: () => sessionTransport,
                ...(nativeIdentity
                  ? { hostContext: { action, cwd: scope.cwd, roleId: catId, localSession: { ...scope, ...params } } }
                  : {}),
              });
            };
            const provider: HostSessionImplementation = nativeSession?.createProvider(
              catId,
              lifetime,
              (action, params, signal, hostSession) =>
                invoke(ref, action, params, {
                  signal,
                  lifetime,
                  transportFor: () => ({
                    transport(method, input, actionSignal) {
                      const ports = nativeSession.grant(lifetime, method, { catId, hostSession });
                      const prepared = nativeSession.prepareParameters(method, input, ports, hostSession);
                      return invokeModule(method, prepared, actionSignal, ports);
                    },
                  }),
                }),
            ) ?? {
              ...createAgentAdapterV2SessionProvider(
                (action, params, signal, hostContext) => {
                  if (hostContext?.action === 'startTurn' && hostContext.prepareWorkerTurn)
                    assertPortableMemberAccess(catId, ref, hostContext);
                  return invoke(ref, action, params, {
                    signal,
                    lifetime,
                    transportFor: () => sessionTransport,
                    hostContext,
                  });
                },
                lifetime,
                entry.operations.includes('input'),
                catId,
                nativeTransport ? undefined : key,
                {
                  declaresRemoteHttp: capabilities?.remoteHttp === true,
                  declaresInspectInput: entry.operations.includes('inspectInput'),
                  negotiatesInitialReadReceipt: nativeTransport?.negotiatesInitialReadReceipt === true,
                  declaresProviderSummary: capabilities?.providerSummary === true,
                  declaresContinuityPreflight: entry.operations.includes('inspectSessionContinuity'),
                  declaresRequiredToolsPreflight: capabilities?.requiredToolsPreflight === true,
                  declaresResumeFallbackInstructions: capabilities?.resumeFallbackInstructions === true,
                  acceptsNativeFileEvidence: nativeIdentity,
                  acceptsNativeImages: nativeTransport?.acceptsNativeImages === true,
                },
              ),
              get contextIdentity() {
                return lifetime.aborted ? undefined : contextIdentity;
              },
              ...(sessionLifetime ? { sessionLifetime } : {}),
              ...(supportsToolExecutionPolicy ? { supportsToolExecutionPolicy } : {}),
              ...(sessionLifetime === 'turn' && windowsProviderHosts === true ? { windowsProviderHosts } : {}),
              get codexWatcherModes() {
                return codexWatcherModesFor?.(catId);
              },
              get watcherPanel() {
                return 'capabilities' in entry && entry.capabilities?.watcherPanel
                  ? watcherPanelFor?.(catId)
                  : undefined;
              },
              get liveCompanion() {
                return 'capabilities' in entry && entry.capabilities?.liveCompanion
                  ? liveCompanionFor?.(catId)
                  : undefined;
              },
              get memoryCuration() {
                return 'capabilities' in entry && entry.capabilities?.memoryCuration === true
                  ? memoryCurationFor?.(catId)
                  : undefined;
              },
              ...(usesSessionInstructions === true ? { usesSessionInstructions } : {}),
              get captureInvocationOptions() {
                return captureInvocationOptionsFor?.(catId);
              },
            };
            const registeredProvider = Object.assign(provider, {
              ...(launchIsolatedText &&
              capabilities?.isolatedText === true &&
              entry.operations.includes('runIsolatedText')
                ? {
                    prepareIsolatedText: (): ReturnType<
                      NonNullable<HostSessionImplementation['prepareIsolatedText']>
                    > => {
                      if (lifetime.aborted || discoveryLifetime.signal.aborted) return undefined;
                      let account: ReturnType<typeof resolveIsolatedTextAccount>;
                      try {
                        assertPortableMemberAccess(catId, ref);
                        account = getIsolatedAccount?.(catId);
                        if (isolatedAuth && !account) return undefined;
                      } catch {
                        return undefined;
                      }
                      const action = agentAdapterActionName(declaration, entry, 'runIsolatedText');
                      return async (text, { signal: requested, assertCurrent }) => {
                        const signal = AbortSignal.any([lifetime, discoveryLifetime.signal, requested]);
                        const admitted = await active(ref);
                        if (!admitted || admitted.lifetime !== lifetime) return undefined;
                        const assertLaunchCurrent = async () => {
                          signal.throwIfAborted();
                          await assertCurrent();
                          assertPortableMemberAccess(catId, ref);
                          if (getIsolatedAccount && !isDeepStrictEqual(getIsolatedAccount(catId), account))
                            throw new HostProviderLaunchRejected('Isolated adapter account changed');
                          const current = await active(ref);
                          if (
                            current?.lifetime !== lifetime ||
                            current.instance.lifecycleRevision !== admitted.instance.lifecycleRevision
                          )
                            throw new HostProviderLaunchRejected('Isolated adapter activation changed');
                          signal.throwIfAborted();
                        };
                        return launchIsolatedText(
                          admission.packageRecord,
                          action,
                          text,
                          signal,
                          assertLaunchCurrent,
                          account,
                        );
                      };
                    },
                  }
                : {}),
              mcpSchemaDelivery: capabilities?.mcp?.schemaDelivery,
              nativeControl: nativeControlPorts(
                entry.operations,
                provider.nativeControl ?? transport.nativeControlFor?.(catId),
              ),
              ...(entry.operations.includes('listLocalSessions')
                ? {
                    listLocalSessions: async ({ limit, ...scope }: LocalSessionReadInput & { limit: number }) =>
                      agentAdapterLocalSessionListSchema.parse(
                        await readLocalHistory('listLocalSessions', { limit }, scope),
                      ),
                  }
                : {}),
              ...(entry.operations.includes('inspectLocalSession')
                ? {
                    inspectLocalSession: async ({
                      sessionId,
                      ...scope
                    }: LocalSessionReadInput & { sessionId: string }) => {
                      const result = agentAdapterLocalSessionSchema.parse(
                        await readLocalHistory('inspectLocalSession', { sessionId }, scope),
                      );
                      if (result.sessionId !== sessionId)
                        throw new ExternalPluginRuntimeError(
                          'PROTOCOL_VIOLATION',
                          'Agent adapter inspected a different native session',
                        );
                      return result;
                    },
                  }
                : {}),
            });
            providers.set(catId, registeredProvider);
            return registeredProvider;
          },
          JSON.stringify([key, declaration.protocolVersion]),
        );
        const discoveryLifetime = new AbortController();
        const discovery: SelectedTransport = {
          transport,
          signal: discoveryLifetime.signal,
          ...(nativeSession
            ? {
                withAccount: (account) => (action, params, signal) =>
                  invokeModule(action, params, signal, nativeSession.grant(lifetime, action, { account })),
              }
            : {}),
        };
        const discoveries = discoveryTransports.get(lifetime) ?? new Map<string, SelectedTransport>();
        discoveries.set(key, discovery);
        discoveryTransports.set(lifetime, discoveries);
        return [
          () => {
            if (discoveries.get(key) === discovery) discoveries.delete(key);
            unregister();
            discoveryLifetime.abort(
              new ExternalPluginRuntimeError('INSTANCE_NOT_RUNNABLE', 'Agent adapter discovery registration changed'),
            );
          },
        ];
      });
      if (releases.length > 0)
        return () =>
          releases.forEach((release) => {
            release();
          });
    },
    ...createAgentAdapterV2Discovery({ active, invoke, discoveryTransport }),
    async list() {
      const { instances } = await inventory.snapshot({ currentOnly: true });
      return instances.flatMap((instance) => {
        if (
          instance.lifecycleState !== 'installed' ||
          instance.activationState !== 'enabled' ||
          instance.runtimeState !== 'healthy'
        )
          return [];
        const declaration = runtime.agentAdapterV2(instance.pluginInstanceId, instance.packageDigest);
        const lifetime = runtime.operationActivationSignal(instance.pluginInstanceId);
        if (!declaration || !lifetime || lifetime.aborted) return [];
        const { pluginInstanceId, packageDigest, lifecycleRevision } = instance;
        return agentAdapterEntries(declaration).flatMap((entry) => {
          const ref = { pluginId: instance.pluginId, contributionId: entry.id };
          return discoveryTransport(ref, lifetime)
            ? [{ ref: sessionImplementationKey(ref), pluginInstanceId, packageDigest, lifecycleRevision }]
            : [];
        });
      });
    },
  };
}
