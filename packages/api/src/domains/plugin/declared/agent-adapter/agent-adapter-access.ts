import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { catRegistry } from '@cat-cafe/shared';
import {
  type AgentAdapterControlProcess,
  type AgentAdapterEntry,
  type AgentAdapterLaunchPlan,
  type AgentAdapterNativeRuntime,
  type AgentAdapterOperation,
  agentAdapterActionName,
  agentAdapterEntries,
  agentAdapterLocalSessionInspectionSchema,
  agentAdapterLocalSessionListSchema,
  agentAdapterLocalSessionSchema,
} from '@clowder-ai/agent-contract';
import { captureProviderMcpConfig } from '../../../../config/capabilities/agent-mcp/native-mcp-plan.js';
import { getRegisteredAcpConfig } from '../../../../config/cat-config-loader.js';
import { resolveDefaultMcpServerPath } from '../../../../mcp/mcp-server-path.js';
import { resolveActiveProjectRoot } from '../../../../utils/active-project-root.js';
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
import { needsColdStartTurnDeadline, resolveRuntimeMemberSessionRef } from '../agent-adapter-official-clients.js';
import {
  type AgentAdapterV2HostContext,
  createAgentAdapterSessionProvider,
  nativeAcpFacts,
} from '../agent-adapter-session-provider.js';
import type { IsolatedAgentAdapterLauncher } from './agent-adapter-isolated-text.js';
import { createAgentAdapterV2Discovery } from './agent-adapter-v2-discovery.js';
import { createAgentFilePorts } from './agent-file-resources.js';
import {
  boundCatalogProbe,
  createDeclaredCatalogReader,
  createDeclaredConfigCatalogReader,
} from './declared-catalog-reader.js';
import { createDeclaredNativeControls } from './declared-native-controls.js';
import { captureDeclaredHistoryFile, nativeHistoryImportIssue } from './history/declared-history-snapshot.js';
import { createDeclaredLocalSessionHistory } from './history/declared-local-session-history.js';
import { resolveIsolatedTextAccount } from './isolated-text-account.js';
import {
  admitsAgentLaunchPlans,
  createAgentLaunchInspection,
  requiresBoundNativeProfile,
} from './launch/agent-launch-gatekeeper.js';
import { createAgentLaunchTransport } from './launch/agent-launch-transport.js';
import { openDeclaredAgentConnection } from './launch/agent-opening-process.js';
import { captureDeclaredWorkspaceMcp } from './launch/agent-workspace-config-lease.js';
import { declaredDiscoveryProcess } from './launch/declared-discovery-process.js';
import { freezeAcpInvocationOptions } from './launch/frozen-acp-invocation-options.js';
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
  /** Restrict a retained transport to one carrier of a multi-carrier contribution. */
  readonly memberCarrier?: AgentAdapterLaunchPlan['carrier'];
  readonly watcherModesFor?: (catId: string) => HostSessionImplementation['watcherModes'];
  readonly watcherPanelFor?: (catId: string) => true | undefined;
  readonly negotiatesInitialReadReceipt?: true;
  readonly liveCompanionFor?: (catId: string) => true | undefined;
  readonly memoryCurationFor?: (catId: string) => true | undefined;
  /** The transport completes Host preparation before passing the action signal to invokeModule. */
  readonly startTurnDeadlineAtWorker?: true;
  readonly captureInvocationOptionsFor?: (catId: string) => HostSessionImplementation['captureInvocationOptions'];
  readonly nativeControlFor?: (catId: string) => HostSessionImplementation['nativeControl'];
  readonly withHistoryProcessFor?: <Result>(
    input: {
      catId: string;
      scope: LocalSessionReadInput;
      plan: AgentAdapterLaunchPlan;
      packageRoot: string;
      signal: AbortSignal;
    },
    run: (control: AgentAdapterControlProcess) => Promise<Result>,
  ) => Promise<Result>;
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
  packageRoot?: string,
) => TransportInvoke | undefined;
export type SelectedTransport = {
  transport: TransportInvoke;
  signal?: AbortSignal;
  catalogFromConfig?: true;
  /** The declaration owns its catalog result; no probe command or config projection is needed. */
  catalogSelfContained?: true;
  /** A catalog probe command declared by the contribution's own launch plans. */
  catalogCommand?: string;
  withAccount?(account: AgentAdapterAccountScope): TransportInvoke;
  withHistoryProcessFor?: TransportInvoke['withHistoryProcessFor'];
};

/**
 * Resolve the native CLI a declared catalog probe runs, without naming any plugin or vendor.
 * A detect plan is the most specific declaration; otherwise the first path executable or the
 * package helper's own `nativeInput.command` describes the same CLI the adapter launches.
 */
function declaredCatalogCommand(entry: AgentAdapterEntry): string | undefined {
  const plans = 'launchPlan' in entry ? entry.launchPlan : undefined;
  if (!plans?.length) return;
  const detect = plans.find(({ action }) => action === 'detect');
  if (detect && detect.executable.source === 'path') return detect.executable.command;
  const direct = plans.find(({ executable }) => executable.source === 'path');
  if (direct && direct.executable.source === 'path') return direct.executable.command;
  for (const plan of plans) {
    if (plan.executable.source === 'packageNode' && plan.executable.nativeInput?.command)
      return plan.executable.nativeInput.command;
  }
}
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
  protectedNativeReadRoots?: readonly string[],
  launchIsolatedText?: IsolatedAgentAdapterLauncher,
  isolatedTextProjectRoot?: string,
) {
  const discoveryTransports = new WeakMap<AbortSignal, Map<string, SelectedTransport>>();
  const catalogCandidates = new Map<
    string,
    { ref: Ref; clientId: string; dedicated: boolean; lifetime: AbortSignal }
  >();
  const workerResponseDeadlines = new WeakMap<AbortSignal, () => void>();
  const activeWorkPorts = new WeakMap<
    AbortSignal,
    NonNullable<AgentAdapterNativeRuntime['prepareActiveWorkContinuation']>
  >();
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
    if (entry) {
      const packageRecord = authority?.packageRecord;
      return { instance, declaration, entry, lifetime, packageRecord, provenance: packageRecord?.provenance };
    }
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
    // Any contribution declaring a clientId must reach invocation through its verified registration:
    // provenance alone cannot admit it, or a reserved archive without registration would bypass the gate.
    if ('clientId' in current.entry && !registration)
      throw new ExternalPluginRuntimeError('INSTANCE_NOT_RUNNABLE', 'Official Agent contribution is not registered');
    const nativeLaunch = hostContext?.nativeLaunch;
    const capabilities = 'capabilities' in current.entry ? current.entry.capabilities : undefined;
    if (
      nativeLaunch?.live &&
      (!capabilities?.liveCompanion || registration?.transport.liveCompanionFor?.(nativeLaunch.catId) !== true)
    )
      throw new HostProviderLaunchRejected('Live requires a registered and available native carrier');
    if (
      nativeLaunch?.memoryCuration &&
      (!capabilities?.memoryCuration ||
        nativeLaunch.watcher ||
        hostContext?.toolExecutionPolicy?.mode !== 'read_only' ||
        registration?.transport.memoryCurationFor?.(nativeLaunch.catId) !== true)
    )
      throw new HostProviderLaunchRejected('Memory curation requires a registered and available read-only carrier');
    const watcher = nativeLaunch?.watcher;
    if (
      nativeLaunch &&
      watcher &&
      (watcher.mode === 'watcher'
        ? !capabilities?.watcher ||
          !watcher.bounded ||
          watcher.panel ||
          !registration?.transport.watcherModesFor?.(nativeLaunch.catId)?.bounded
        : !capabilities?.watcherPanel ||
          !watcher.panel ||
          watcher.bounded ||
          registration?.transport.watcherPanelFor?.(nativeLaunch.catId) !== true)
    )
      throw new HostProviderLaunchRejected('Watcher requires a declared carrier and its admitted Host grant');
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
    // A cold-start Turn Worker can open its session before accepting the first input on Windows.
    const coldStartTurn =
      process.platform === 'win32' && action === 'startTurn' && nativeLaunch && needsColdStartTurnDeadline(ref);
    let timer: NodeJS.Timeout | undefined;
    const startDeadline = () => {
      timer ??= setTimeout(
        () => deadline.abort(new DOMException('Agent adapter action deadline exceeded', 'TimeoutError')),
        action === 'openSession' || action === 'release' || coldStartTurn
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
    if (
      action === 'startTurn' &&
      selection &&
      hostContext?.action === 'startTurn' &&
      hostContext.prepareActiveWorkContinuation
    )
      activeWorkPorts.set(signal, hostContext.prepareActiveWorkContinuation);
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
      activeWorkPorts.delete(signal);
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
      const entries = agentAdapterEntries(declaration);
      const nativeIdentity = entries.some((entry) => 'clientId' in entry && isVerifiedAgentArchive(admission, entry));
      const shipped =
        admission.packageRecord.provenance?.kind === 'catalog' &&
        admission.packageRecord.provenance.dependencyClosure === 'shipped';
      const duplicate = entries.find(({ id }) => registry.has({ pluginId: instance.pluginId, contributionId: id }));
      if (duplicate) throw new Error(`Duplicate session implementation: ${instance.pluginId}/${duplicate.id}`);
      const registrations = entries.map((entry) => {
        const ref = { pluginId: instance.pluginId, contributionId: entry.id };
        const key = sessionImplementationKey(ref);
        const invokeModule: Parameters<ResolveAgentAdapterV2Transport>[2] = (action, params, signal, nativeRuntime) => {
          if (
            nativeRuntime?.executeControl ||
            nativeRuntime?.withControlConnection ||
            nativeRuntime?.withControlProcess
          ) {
            if (
              runtime.operationActivationSignal(instance.pluginInstanceId) !== lifetime ||
              !runtime.agentAdapterV2(instance.pluginInstanceId, instance.packageDigest)
            ) {
              throw new ExternalPluginRuntimeError('INSTANCE_NOT_RUNNABLE', 'Agent control activation changed');
            }
            signal = AbortSignal.any([signal, lifetime]);
            signal.throwIfAborted();
          }
          if (action === 'startTurn') {
            signal.throwIfAborted();
            workerResponseDeadlines.get(signal)?.();
          }
          const activeWork = action === 'startTurn' ? activeWorkPorts.get(signal) : undefined;
          const ports = projectAgentAdapterPorts(
            entry,
            action,
            signal,
            activeWork ? { ...nativeRuntime, prepareActiveWorkContinuation: activeWork } : nativeRuntime,
          );
          const input =
            action === 'describe' && shipped && 'capabilities' in entry && entry.capabilities?.initialReadReceipt
              ? { ...params, initialReadReceipt: true }
              : params;
          return runtime.invoke(instance.pluginInstanceId, agentAdapterActionName(declaration, entry, action), input, {
            signal,
            ...(ports ? { nativeRuntime: ports } : {}),
          });
        };
        const declaredPlans =
          'launchPlan' in entry ? entry.launchPlan?.filter(({ diagnosticOnly }) => !diagnosticOnly) : undefined;
        const profileScope = 'profileScope' in entry ? entry.profileScope : undefined;
        const needsShipped =
          profileScope ||
          declaredPlans?.some(
            ({ credentialEnv, executable }) =>
              credentialEnv ||
              (executable.source === 'packageNode' &&
                (executable.nativeInput?.nativeFileEnvironment || executable.nativeInput?.compactionHook)),
          );
        const launchPlans =
          declaredPlans && (!needsShipped || shipped) && admitsAgentLaunchPlans(instance, admission.packageRecord)
            ? declaredPlans
            : undefined;
        const packageRoot = runtime.agentAdapterPackageRoot?.(instance.pluginInstanceId, instance.packageDigest);
        const nativeFeatures = 'capabilities' in entry ? entry.capabilities : undefined;
        const nativeTransport =
          (!profileScope ||
            launchPlans?.some(({ configurationSource }) => configurationSource) ||
            nativeFeatures?.watcher ||
            nativeFeatures?.liveCompanion) &&
          (!declaredPlans || launchPlans)
            ? resolveTransport?.(
                admission,
                { ...entry, protocolVersion: declaration.protocolVersion },
                invokeModule,
                packageRoot,
              )
            : undefined;
        return {
          entry,
          ref,
          key,
          nativeTransport,
          invokeModule,
          declaredPlans,
          launchPlans,
          profileScope,
          packageRoot,
        };
      });
      const releases = registrations.flatMap((registration) => {
        const {
          entry,
          ref,
          key,
          nativeTransport: resolvedNativeTransport,
          invokeModule,
          declaredPlans,
          launchPlans,
          profileScope,
          packageRoot,
        } = registration;
        if (
          (declaredPlans && !launchPlans) ||
          (!profileScope && requiresBoundNativeProfile(instance.pluginId, entry) && !resolvedNativeTransport) ||
          (nativeIdentity && !resolvedNativeTransport && !launchPlans)
        )
          return [];
        const verifiedCatalog = entry.operations.includes('catalog') && isVerifiedAgentArchive(admission, entry);
        const catalogProbe = shipped && verifiedCatalog ? boundCatalogProbe(instance.pluginId, entry) : undefined;
        const catalogConfig =
          shipped && verifiedCatalog && 'catalogConfigInputs' in entry
            ? entry.catalogConfigInputs?.find(({ projection }) => projection)
            : undefined;
        // A signed probe needs the CLI its own launch plans declare. A contribution with neither a
        // probe, a config projection, nor a catalog launch plan executes its declared catalog module
        // itself (for example a local settings reader or a `models` subcommand helper).
        const catalogLaunch =
          shipped && verifiedCatalog ? launchPlans?.find((plan) => plan.action === 'catalog') : undefined;
        const catalogCommand = catalogProbe
          ? declaredCatalogCommand(entry)
          : catalogLaunch?.executable.source === 'packageNode'
            ? catalogLaunch.executable.nativeInput?.command
            : undefined;
        const catalogSelfContained =
          verifiedCatalog &&
          !catalogConfig &&
          !catalogProbe &&
          !declaredPlans?.some(({ action }) => action === 'catalog');
        const fallbackTransport: TransportInvoke =
          resolvedNativeTransport ??
          ((action, params, signal) => {
            // A declared detect plan describes exactly what detection runs. Fixtures and older
            // agents that reuse another action for presence still inspect all of their plans.
            const detectPlans = launchPlans?.filter(({ action: planAction }) => planAction === 'detect');
            const inspectPlans = detectPlans?.length ? detectPlans : launchPlans;
            const inspect =
              action === 'detect' && inspectPlans
                ? { inspect: createAgentLaunchInspection(inspectPlans, packageRoot) }
                : undefined;
            return invokeModule(action, params, signal, inspect);
          });
        const transport: TransportInvoke = async (action, params, signal, context) => {
          if (
            (action === 'detect' || action === 'catalog') &&
            shipped &&
            launchPlans?.some((plan) => plan.action === action) &&
            !(action === 'catalog' && context?.action === 'catalog' && !context.command)
          ) {
            if (action === 'catalog' && context?.action !== 'catalog')
              throw new HostProviderLaunchRejected('Agent catalog is outside its authorized workspace');
            const target = context?.action === 'catalog' ? context : undefined;
            return declaredDiscoveryProcess({
              action,
              plans: launchPlans,
              packageRoot,
              cwd: target?.cwd,
              command: target?.command,
              model: typeof params.model === 'string' ? params.model : undefined,
              lifetime,
              signal,
              async assertCurrent() {
                const current = await active(ref);
                if (
                  current?.lifetime !== lifetime ||
                  current.instance.packageDigest !== instance.packageDigest ||
                  current.instance.lifecycleRevision !== instance.lifecycleRevision
                )
                  throw new HostProviderLaunchRejected('Agent discovery activation changed');
              },
              run: (coordinates, ports) => invokeModule(action, coordinates, signal, ports),
            });
          }
          if (action === 'catalog') {
            const readCatalog =
              context?.action === 'catalog'
                ? catalogConfig
                  ? createDeclaredConfigCatalogReader(catalogConfig, context.cwd, signal)
                  : catalogProbe && context.command
                    ? createDeclaredCatalogReader(catalogProbe, { cwd: context.cwd, command: context.command }, signal)
                    : undefined
                : undefined;
            return invokeModule(action, params, signal, readCatalog && { readCatalog });
          }
          if (action === 'options' && catalogConfig && params.account === undefined) {
            const readCatalog = createDeclaredConfigCatalogReader(catalogConfig, resolveActiveProjectRoot(), signal);
            return invokeModule(action, params, signal, { readCatalog });
          }
          return fallbackTransport(action, params, signal, context);
        };
        Object.assign(transport, fallbackTransport);
        const providers = new Map<string, { scope: string | undefined; provider: HostSessionImplementation }>();
        const capabilities = 'capabilities' in entry ? entry.capabilities : undefined;
        const client =
          'clientId' in entry ? agentAdapterLocalSessionSchema.shape.clientId.safeParse(entry.clientId) : undefined;
        const declaredContext =
          shipped && client?.success && 'contextCarrier' in entry && entry.contextCarrier
            ? { provider: client.data, carrier: entry.contextCarrier }
            : undefined;
        const originalPreferenceDirectory =
          shipped && 'legacyAcpPreferenceDirectory' in entry ? entry.legacyAcpPreferenceDirectory : undefined;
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
            const role = catRegistry.tryGet(catId)?.config;
            const roleIdentity =
              role === undefined
                ? undefined
                : {
                    clientId: role.clientId,
                    carrier: role.carrier,
                    configurationSource: role.configurationSource,
                    agentProvider: role.agentProvider ?? null,
                  };
            const nativeTransport =
              !resolvedNativeTransport?.memberCarrier || resolvedNativeTransport.memberCarrier === role?.carrier
                ? resolvedNativeTransport
                : undefined;
            const {
              contextIdentity,
              sessionLifetime,
              windowsProviderHosts,
              usesSessionInstructions,
              supportsToolExecutionPolicy,
              watcherModesFor,
              watcherPanelFor,
              liveCompanionFor,
              memoryCurationFor,
              captureInvocationOptionsFor,
            } = nativeTransport ?? {};
            const scope = JSON.stringify(roleIdentity ?? null);
            const registered = providers.get(catId);
            if (registered && registered.scope === scope) return registered.provider;
            const configuredPlans = launchPlans?.filter(
              ({ configurationSource }) =>
                configurationSource === undefined || configurationSource === role?.configurationSource,
            );
            const primaryPlans = configuredPlans?.filter(
              ({ carrier }) => carrier === undefined || carrier === role?.carrier,
            );
            const fallbackPlans =
              configuredPlans?.filter(({ carrier, carrierFallback }) => carrierFallback && carrier !== role?.carrier) ??
              [];
            const memberPlans = primaryPlans && [...primaryPlans, ...fallbackPlans];
            const mcpPlan = memberPlans?.find(
              ({ action, mode, executable }) =>
                action === 'startTurn' &&
                mode !== 'read_only' &&
                executable.source === 'packageNode' &&
                (executable.nativeInput?.mcpConfiguration || executable.nativeInput?.acpMcpConfiguration),
            );
            const declaredTurn =
              shipped && memberPlans?.length && 'sessionLifetime' in entry && entry.sessionLifetime === 'turn';
            const plannedTurnProcess = shipped && memberPlans?.some(({ action }) => action === 'startTurn');
            const managed =
              profileScope && memberPlans?.length
                ? {
                    readOnly: memberPlans.some(({ action, mode }) => action === 'startTurn' && mode === 'read_only'),
                    scopedMemberMcp: memberPlans.some(
                      ({ executable }) =>
                        executable.source === 'packageNode' && executable.nativeInput?.scopedMemberMcp,
                    ),
                    nativeLaunch: memberPlans.some(
                      ({ executable }) => executable.source === 'packageNode' && executable.nativeInput !== undefined,
                    ),
                    frozenAccount: memberPlans.some(
                      ({ executable }) =>
                        executable.source === 'packageNode' && executable.nativeInput?.useFrozenAccountProfile,
                    ),
                  }
                : undefined;
            const plannedTransport = memberPlans?.length
              ? createAgentLaunchTransport({
                  activation: lifetime,
                  packageDigest: instance.packageDigest,
                  packageRoot,
                  plans: memberPlans,
                  protectedNativeReadRoots,
                  originalPreferenceDirectory,
                  managedProfile: profileScope
                    ? {
                        scope: profileScope,
                        implementation: key,
                        instanceId: instance.pluginInstanceId,
                        legacy: 'legacyProfile' in entry ? entry.legacyProfile : undefined,
                        legacyAccount: 'legacyAccountProfiles' in entry ? entry.legacyAccountProfiles : undefined,
                      }
                    : undefined,
                  fileResources: shipped && 'nativeFileResources' in entry ? entry.nativeFileResources : undefined,
                  nativeAssets: shipped && 'nativeAssets' in entry ? entry.nativeAssets : undefined,
                  readAuthority: () => active(ref),
                  assertMember: (context) => assertPortableMemberAccess(catId, ref, context, managed),
                  invoke: invokeModule,
                })
              : undefined;
            const sessionTransport: SelectedTransport = {
              transport:
                nativeTransport ??
                plannedTransport ??
                ((action, params, signal, context) => {
                  if (
                    ['openSession', 'startTurn', 'input', 'inspectInput', 'inspectSessionContinuity'].includes(action)
                  ) {
                    if (launchPlans?.length)
                      throw new HostProviderLaunchRejected('This member has no admitted launch plan');
                    assertPortableMemberAccess(catId, ref, context);
                  }
                  return transport(action, params, signal, nativeIdentity ? context : undefined);
                }),
              ...(nativeTransport?.withHistoryProcessFor && {
                withHistoryProcessFor: nativeTransport.withHistoryProcessFor,
              }),
            };
            // Windows snapshots can have stricter admission than read-only history previews.
            const importStatus = (scope: LocalSessionReadInput) => {
              if (process.platform !== 'win32' || !shipped || !('nativeHistorySnapshot' in entry)) return {};
              const current = catRegistry.tryGet(catId)?.config;
              const importIssue =
                current &&
                entry.nativeHistorySnapshot &&
                nativeHistoryImportIssue(entry.nativeHistorySnapshot, current, scope.account?.authType);
              return importIssue ? { importIssue } : {};
            };
            const readLocalHistory = (
              action: 'listLocalSessions' | 'inspectLocalSession',
              params: { limit: number } | { sessionId: string },
              scope: LocalSessionReadInput,
            ) => {
              if (!nativeIdentity) assertPortableMemberAccess(catId, ref, undefined, managed);
              if (action === 'inspectLocalSession' && scope.historySnapshot) {
                if (!shipped || !isVerifiedAgentArchive(admission, entry))
                  throw new HostProviderLaunchRejected('Only a verified adapter can inspect a Host history snapshot');
                const files =
                  scope.historySnapshotProfileHome && 'nativeFileResources' in entry
                    ? createAgentFilePorts(
                        entry.nativeFileResources ?? [],
                        { profile: scope.historySnapshotProfileHome },
                        async () => {
                          if ((await active(ref))?.lifetime !== lifetime)
                            throw new HostProviderLaunchRejected('History snapshot profile activation changed');
                        },
                      )
                    : undefined;
                return invoke(
                  ref,
                  action,
                  { ...params, historySnapshot: scope.historySnapshot },
                  {
                    lifetime,
                    ...(files && {
                      transportFor: () => ({
                        transport: (method, input, signal) => invokeModule(method, input, signal, files),
                      }),
                    }),
                  },
                );
              }
              const historyScope = {
                ...scope,
                ...params,
                forImport:
                  'nativeHistorySnapshot' in entry && entry.nativeHistorySnapshot ? scope.forImport : undefined,
              };
              const historyControl =
                shipped &&
                verifiedCatalog &&
                memberPlans?.find(
                  ({ action: operation, executable }) =>
                    operation === action &&
                    executable.source === 'packageNode' &&
                    executable.nativeInput?.accountHistoryControl,
                );
              let historyTransport = sessionTransport;
              if (shipped && 'localSessionHistory' in entry && entry.localSessionHistory && entry.sessionIdPattern) {
                const localSessions = client?.success
                  ? createDeclaredLocalSessionHistory(
                      entry.localSessionHistory,
                      entry.sessionIdPattern,
                      client.data,
                      historyScope,
                      lifetime,
                    )
                  : undefined;
                historyTransport = {
                  transport: (method, input, signal) => invokeModule(method, input, signal, { localSessions }),
                };
              } else if (packageRoot && historyControl && sessionTransport.withHistoryProcessFor && verifiedCatalog) {
                const declared = { plan: historyControl, packageRoot };
                historyTransport = {
                  transport: (method, input, signal) =>
                    invokeModule(method, input, signal, {
                      withControlProcess: (requested, run) =>
                        sessionTransport.withHistoryProcessFor?.(
                          { catId, scope: historyScope, ...declared, signal: requested },
                          run,
                        ) ?? Promise.reject(new HostProviderLaunchRejected('Native history process is unavailable')),
                    }),
                };
              } else if (plannedTransport && memberPlans?.some((plan) => plan.action === action)) {
                const projectRoot = resolveActiveProjectRoot();
                const config = getRegisteredAcpConfig(catId, projectRoot, { persistMigrations: false });
                const registeredAcpLaunch = config && { config, projectRoot, environment: role?.env };
                return invoke(
                  ref,
                  action,
                  { sessionId: randomUUID(), ...params },
                  {
                    lifetime,
                    transportFor: () => sessionTransport,
                    hostContext: {
                      action,
                      cwd: scope.cwd,
                      roleId: catId,
                      profileProjectRoot: projectRoot,
                      localSession: historyScope,
                      registeredAcpLaunch,
                      nativeAcpRegistration: nativeAcpFacts(
                        { registeredAcpLaunch, cliConfigArgs: scope.cliConfigArgs },
                        scope.account,
                      ),
                    },
                  },
                );
              }
              return invoke(ref, action, params, {
                lifetime,
                transportFor: () => historyTransport,
                ...(nativeIdentity
                  ? { hostContext: { action, cwd: scope.cwd, roleId: catId, localSession: historyScope } }
                  : {}),
              });
            };
            const preparedNativeModes = managed
              ? (memberPlans?.flatMap(({ action, mode, executable }) =>
                  action === 'startTurn' &&
                  executable.source === 'packageNode' &&
                  executable.nativeInput?.recordPreparedInput
                    ? [mode ?? 'normal']
                    : [],
                ) ?? [])
              : [];
            const leasedTurn = memberPlans?.some(
              ({ executable }) =>
                executable.source === 'packageNode' && executable.nativeInput?.profileLease !== undefined,
            );
            const artifactCarrier =
              !nativeTransport?.memberCarrier &&
              shipped &&
              'contextCarrier' in entry &&
              entry.contextCarrier &&
              capabilities?.nativeContextFromArtifact
                ? { provider: entry.clientId, carrier: entry.contextCarrier }
                : undefined;
            const preparedCarrier = managed?.frozenAccount ? artifactCarrier : undefined;
            const describeParams = (params: Record<string, unknown>) => {
              const { carrier: _callerCarrier, ...rest } = params;
              if (!('clientId' in entry) || !('carriers' in entry)) return rest;
              const member = catRegistry.tryGet(catId)?.config;
              const memberIdentity =
                member === undefined
                  ? undefined
                  : {
                      clientId: member.clientId,
                      carrier: member.carrier,
                      configurationSource: member.configurationSource,
                      agentProvider: member.agentProvider ?? null,
                    };
              if (roleIdentity === undefined && memberIdentity === undefined) return rest;
              const declaredPlan =
                declaredPlans === undefined ||
                memberPlans?.some(({ carrier }) => carrier === undefined || carrier === member?.carrier) === true;
              const resolvedRef = member === undefined ? undefined : resolveRuntimeMemberSessionRef(member);
              if (
                roleIdentity === undefined ||
                memberIdentity === undefined ||
                !member ||
                memberIdentity.clientId !== roleIdentity.clientId ||
                memberIdentity.carrier !== roleIdentity.carrier ||
                memberIdentity.configurationSource !== roleIdentity.configurationSource ||
                memberIdentity.agentProvider !== roleIdentity.agentProvider ||
                resolvedRef === undefined ||
                sessionImplementationKey(resolvedRef) !== key ||
                member.clientId !== entry.clientId ||
                !entry.carriers.includes(member.carrier) ||
                !declaredPlan
              )
                throw new HostProviderLaunchRejected(
                  'Agent member carrier is unavailable or conflicts with the admitted declaration',
                );
              return { ...rest, carrier: member.carrier };
            };
            const provider: HostSessionImplementation = {
              ...createAgentAdapterSessionProvider(
                {
                  invoke: (action, params, signal, hostContext) => {
                    if (hostContext?.action === 'startTurn' && hostContext.prepareWorkerTurn)
                      assertPortableMemberAccess(catId, ref, hostContext, managed);
                    return invoke(ref, action, action === 'describe' ? describeParams(params) : params, {
                      signal,
                      lifetime,
                      transportFor: () => sessionTransport,
                      hostContext,
                    });
                  },
                  catId,
                  portableRef: nativeTransport ? undefined : key,
                  applies: 'applies' in entry ? entry.applies : undefined,
                  declaresRemoteHttp: capabilities?.remoteHttp === true,
                  negotiatesInitialReadReceipt:
                    nativeTransport?.negotiatesInitialReadReceipt === true ||
                    (shipped && capabilities?.initialReadReceipt === true),
                  declaresResumeFallbackInstructions: capabilities?.resumeFallbackInstructions === true,
                  acceptsNativeFileEvidence: nativeIdentity,
                  acceptsScopedMemberMcp: managed?.scopedMemberMcp === true,
                  acceptsNativeImages:
                    nativeTransport?.acceptsNativeImages === true ||
                    (managed !== undefined &&
                      memberPlans?.some(
                        ({ executable }) =>
                          executable.source === 'packageNode' && executable.nativeInput?.messageImages === true,
                      ) === true),
                  ignoresNativeCliConfig: managed?.frozenAccount === true,
                  hasNativeLaunchPlan: managed?.nativeLaunch === true,
                  ...(preparedCarrier && {
                    preparedInputRuntime: { ...preparedCarrier, protocol: preparedCarrier.carrier },
                  }),
                  recordsPreparedInput: (mode) => preparedNativeModes.includes(mode),
                  acceptsNativeGoals: shipped && entry.operations.includes('goal'),
                },
                lifetime,
                {
                  declaresInput: entry.operations.includes('input'),
                  declaresInspectInput: entry.operations.includes('inspectInput'),
                  declaresProviderSummary: capabilities?.providerSummary === true,
                  nativeLivenessWarnings: managed?.frozenAccount === true,
                  nativeOutputSignatureRole:
                    shipped && capabilities?.nativeOutputSignatures === true ? catId : undefined,
                  continuityPreflight: entry.operations.includes('inspectSessionContinuity'),
                  requiredToolsPreflight: capabilities?.requiredToolsPreflight === true,
                  acceptsNativeCompaction: shipped && capabilities?.nativeCompaction === true,
                  acceptsNativeTurnEvidence: shipped,
                  restoreHistoryOnIdentityChange: shipped && capabilities?.staleIdentityRequiresHistory === true,
                },
              ),
              get contextIdentity() {
                if (lifetime.aborted) return undefined;
                return nativeTransport?.memberCarrier ? contextIdentity : (declaredContext ?? contextIdentity);
              },
              ...(memberPlans?.some(
                ({ action, executable }) =>
                  action === 'startTurn' &&
                  executable.source === 'packageNode' &&
                  executable.nativeInput?.existingProfile &&
                  executable.nativeInput.recordPreparedInput,
              ) && { injectsL0Natively: () => true }),
              get contextCapability() {
                if (lifetime.aborted || !artifactCarrier) return undefined;
                return () => ({
                  ...artifactCarrier,
                  reportsRuntimeWindow: true,
                  authoritativeUsage: true,
                  usageTelemetry: 'available' as const,
                  nativeWindowControl: true,
                  nativeCompressionControl: false,
                  observesCompression: false,
                  reason: 'Native context usage comes from the admitted turn artifact',
                });
              },
              ...(leasedTurn || declaredTurn
                ? { sessionLifetime: 'turn' as const }
                : sessionLifetime
                  ? { sessionLifetime }
                  : {}),
              ...(supportsToolExecutionPolicy
                ? { supportsToolExecutionPolicy }
                : managed?.readOnly || managed?.scopedMemberMcp
                  ? {
                      supportsToolExecutionPolicy: (policy) =>
                        !lifetime.aborted &&
                        ((policy.mode === 'read_only' && managed.readOnly) ||
                          (policy.mode === 'plugin_native' && managed.scopedMemberMcp && !!policy.memberSession)),
                    }
                  : {}),
              ...(leasedTurn ||
              declaredTurn ||
              plannedTurnProcess ||
              (sessionLifetime === 'turn' && windowsProviderHosts === true)
                ? { windowsProviderHosts: true as const }
                : {}),
              get watcherModes() {
                return watcherModesFor?.(catId);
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
              ...(usesSessionInstructions === true ||
              preparedNativeModes.length > 0 ||
              managed?.nativeLaunch ||
              (managed &&
                memberPlans?.some(
                  ({ executable }) =>
                    executable.source === 'packageNode' && executable.nativeInput?.workspaceInstructions,
                ))
                ? { usesSessionInstructions: true as const }
                : {}),
              get captureInvocationOptions(): HostSessionImplementation['captureInvocationOptions'] {
                const capture = captureInvocationOptionsFor?.(catId);
                if (capture || mcpPlan?.executable.source !== 'packageNode') return capture;
                const nativeInput = mcpPlan.executable.nativeInput;
                if (nativeInput?.acpMcpConfiguration) return (input) => freezeAcpInvocationOptions(catId, input);
                const provider =
                  typeof nativeInput?.mcpConfiguration === 'string' ? nativeInput.mcpConfiguration : undefined;
                return async ({ accountEnv, mcpSupport, signal, toolExecutionPolicy, workingDirectory }) => {
                  if (toolExecutionPolicy?.mode === 'read_only') return {};
                  signal?.throwIfAborted();
                  const callbackEnv = { CAT_CAFE_CAT_ID: catId, ...accountEnv };
                  if (nativeInput?.workspaceMcpFile && nativeInput.nativeConfiguration)
                    return {
                      frozenNativeMcpConfig: await captureDeclaredWorkspaceMcp(
                        {
                          callbackEnv,
                          workingDirectory,
                          mcpServerPath: process.env.CAT_CAFE_MCP_SERVER_PATH ?? resolveDefaultMcpServerPath(),
                          mcpSupport,
                          provider,
                        },
                        { ...nativeInput.nativeConfiguration, workspaceFile: nativeInput.workspaceMcpFile },
                        signal,
                      ),
                    };
                  if (mcpSupport === false) return {};
                  const mcpServerPath = process.env.CAT_CAFE_MCP_SERVER_PATH?.trim() || resolveDefaultMcpServerPath();
                  if (!mcpServerPath) return {};
                  return {
                    frozenNativeMcpConfig: await captureProviderMcpConfig({
                      callbackEnv: { CAT_CAFE_CAT_ID: catId },
                      workingDirectory,
                      mcpServerPath,
                      provider,
                    }),
                  };
                };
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
                (shipped && memberPlans && 'nativeControls' in entry && entry.nativeControls && entry.sessionIdPattern
                  ? createDeclaredNativeControls({
                      catId,
                      implementationKeys: [key, ...(entry.legacyRefs ?? [])],
                      pattern: entry.sessionIdPattern,
                      source: entry.nativeControls.source,
                      plans: memberPlans,
                      lifetime,
                      invoke: (action, params, hostContext, signal) =>
                        invoke(ref, action, params, {
                          signal,
                          lifetime,
                          transportFor: () => sessionTransport,
                          hostContext,
                        }),
                    })
                  : undefined) ??
                  provider.nativeControl ??
                  nativeTransport?.nativeControlFor?.(catId),
              ),
              ...(entry.operations.includes('listLocalSessions')
                ? {
                    listLocalSessions: async ({ limit, ...scope }: LocalSessionReadInput & { limit: number }) => ({
                      ...agentAdapterLocalSessionListSchema.parse(
                        await readLocalHistory('listLocalSessions', { limit }, scope),
                      ),
                      ...importStatus(scope),
                    }),
                  }
                : {}),
              ...(entry.operations.includes('inspectLocalSession')
                ? {
                    inspectLocalSession: async ({
                      sessionId,
                      ...scope
                    }: LocalSessionReadInput & { sessionId: string }) => {
                      const inspected = agentAdapterLocalSessionInspectionSchema.parse(
                        await readLocalHistory('inspectLocalSession', { sessionId }, scope),
                      );
                      if ('blocked' in inspected) {
                        const message =
                          inspected.blocked === 'SESSION_NOT_TOP_LEVEL'
                            ? 'Subagent sessions cannot be imported'
                            : 'The native session is still being written';
                        throw Object.assign(new Error(message), { code: inspected.blocked });
                      }
                      const { historyFile, ...result } = inspected;
                      if (result.sessionId !== sessionId)
                        throw new ExternalPluginRuntimeError(
                          'PROTOCOL_VIOLATION',
                          'Agent adapter inspected a different native session',
                        );
                      if (
                        scope.forImport &&
                        shipped &&
                        'nativeHistorySnapshot' in entry &&
                        entry.nativeHistorySnapshot
                      ) {
                        if (!historyFile) throw new Error('Native history import source is unavailable');
                        return captureDeclaredHistoryFile(result, historyFile, entry, key, catId, async () => {
                          const current = await active(ref);
                          if (
                            current?.lifetime !== lifetime ||
                            current.instance.packageDigest !== instance.packageDigest ||
                            current.instance.lifecycleRevision !== instance.lifecycleRevision
                          )
                            throw new Error('Native history adapter changed');
                        });
                      }
                      return { ...result, ...importStatus(scope) };
                    },
                  }
                : {}),
            });
            providers.set(catId, { scope, provider: registeredProvider });
            return registeredProvider;
          },
          JSON.stringify([key, declaration.protocolVersion]),
        );
        const discoveryLifetime = new AbortController();
        const discovery: SelectedTransport = {
          transport,
          signal: discoveryLifetime.signal,
          ...(catalogConfig && { catalogFromConfig: true }),
          ...(catalogSelfContained && { catalogSelfContained: true }),
          ...(catalogCommand && { catalogCommand }),
          ...(shipped && entry.operations.includes('quota')
            ? {
                withAccount: (account) => (action, params, signal) => {
                  if (action === 'quota' && (account.quotaTerminal || account.quotaRequest))
                    return invokeModule(action, params, signal, {
                      terminal: account.quotaTerminal,
                      requestJson: account.quotaTerminal ? undefined : account.quotaRequest,
                    });
                  return invokeModule(action, params, signal);
                },
              }
            : {}),
        };
        const discoveries = discoveryTransports.get(lifetime) ?? new Map<string, SelectedTransport>();
        if ('clientId' in entry && verifiedCatalog) {
          catalogCandidates.set(key, {
            ref,
            clientId: entry.clientId,
            dedicated:
              entry.carriers.includes('sdk') || launchPlans?.some(({ action }) => action === 'catalog') === true,
            lifetime,
          });
        }
        discoveries.set(key, discovery);
        discoveryTransports.set(lifetime, discoveries);
        return [
          () => {
            if (discoveries.get(key) === discovery) discoveries.delete(key);
            if (catalogCandidates.get(key)?.lifetime === lifetime) catalogCandidates.delete(key);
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
    async defaultCatalog(clientId: string, configurationOnly = false): Promise<Ref | undefined> {
      const candidates = await Promise.all(
        [...catalogCandidates.values()]
          .filter((item) => item.clientId === clientId)
          .map(async (item) => {
            const current = await active(item.ref);
            if (current?.lifetime !== item.lifetime || !current.entry.operations.includes('catalog')) return;
            const selection = discoveryTransport(item.ref, item.lifetime);
            if (selection && (!configurationOnly || selection.catalogFromConfig)) return item;
          }),
      );
      const enabled = candidates.filter((item) => item !== undefined);
      // Prefer an SDK catalog or a dedicated plan, then retain declaration order within the verified package.
      const selected = enabled.find(({ dedicated }) => dedicated) ?? enabled[0];
      if (selected && enabled.every(({ ref }) => ref.pluginId === selected.ref.pluginId)) return selected.ref;
    },
    async openDiagnostic(ref: Ref, input: Omit<Parameters<typeof openDeclaredAgentConnection>[1], 'home'>) {
      const current = await active(ref);
      if (
        !current?.packageRecord ||
        !('launchPlan' in current.entry) ||
        !discoveryTransport(ref, current.lifetime) ||
        !admitsAgentLaunchPlans(current.instance, current.packageRecord) ||
        !isVerifiedAgentArchive({ instance: current.instance, packageRecord: current.packageRecord }, current.entry)
      )
        throw new HostProviderLaunchRejected('Agent diagnostic activation is unavailable');
      const { instance, lifetime } = current;
      const plan = current.entry.launchPlan?.find(({ diagnosticOnly }) => diagnosticOnly);
      const packageRoot = runtime.agentAdapterPackageRoot?.(instance.pluginInstanceId, instance.packageDigest);
      if (!plan || !packageRoot) throw new HostProviderLaunchRejected('Agent diagnostic plan is unavailable');
      return openDeclaredAgentConnection(
        { plan, packageRoot },
        {
          ...input,
          env: {
            ...Object.fromEntries((plan.credentialEnv ?? []).map((name) => [name, process.env[name]])),
            ...input.env,
          },
          signal: AbortSignal.any([lifetime, input.signal]),
          async assertCurrent() {
            const pending = await active(ref);
            if (
              pending?.lifetime !== lifetime ||
              pending.instance.packageDigest !== instance.packageDigest ||
              pending.instance.lifecycleRevision !== instance.lifecycleRevision ||
              !discoveryTransport(ref, lifetime)
            )
              throw new HostProviderLaunchRejected('Agent diagnostic activation changed');
            await input.assertCurrent();
          },
        },
      );
    },
    ...createAgentAdapterV2Discovery({ active, invoke, discoveryTransport }),
    async sessionIdPattern(ref: Ref) {
      const entry = (await active(ref))?.entry;
      if (!entry) return null;
      return 'sessionIdPattern' in entry ? entry.sessionIdPattern : undefined;
    },
    async legacyHistoryLayout(ref: Ref) {
      const current = await active(ref);
      if (
        current?.packageRecord &&
        'legacyHistoryLayout' in current.entry &&
        discoveryTransport(ref, current.lifetime) &&
        isVerifiedAgentArchive({ instance: current.instance, packageRecord: current.packageRecord }, current.entry)
      )
        return current.entry.legacyHistoryLayout;
    },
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
