import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { type CatConfig, defaultAcpPoolMaxProcesses } from '@cat-cafe/shared';
import {
  resolveBuiltinClientForProvider,
  resolveByAccountRef,
  resolveForClient,
  validateRuntimeProviderBinding,
} from '../../../../../config/account-resolver.js';
import { AccountStoreVerdictError } from '../../../../../config/account-store-format.js';
import { resolveAcpBootstrap, verifyAcpBootstrap } from '../../../../../config/acp-bootstrap/acp-bootstrap-context.js';
import {
  resolveBoundAccountRefForCat,
  usesDelegatedAcpProfile,
  usesNativeToolConfiguration,
} from '../../../../../config/cat-account-binding.js';
import type { AcpVariantConfig } from '../../../../../config/cat-config-loader.js';
import { invalidateCliCommand, resolveCliCommandOrBare } from '../../../../../utils/cli-resolve.js';
import { resolveWindowsSpawnPlan, type WindowsSpawnPlan } from '../../../../../utils/cli-spawn-win.js';
import { prepareWindowsProviderHost } from '../../../../../utils/windows-provider-host.js';
import type { AgentService } from '../../types.js';
import { AcpClient } from '../providers/acp/AcpClient.js';
import { prepareAcpProcessEnv } from '../providers/acp/acp-spawn-env.js';
import { captureAcpConstructionEnvironment } from '../providers/acp/configuration/acp-construction-environment.js';
import {
  acpAccountConstructionSource,
  acpLaunchConstructionSource,
} from '../providers/acp/configuration/acp-construction-source.js';
import { createMcodeNativeCompaction, isMcodeAcpLaunch } from '../providers/acp/mcode-native-compaction.js';
import { agentServiceGeneration } from '../registry/AgentRegistry.js';
import { AgentServiceUnavailableError, StaleServiceSourceConflict } from '../registry/AgentServiceUnavailableError.js';
import { retiredAgentExecutionFailure } from '../registry/retired-agent-execution.js';
import { AgentSessionBridgeService } from './AgentSessionBridgeService.js';
import { createAcpStdioLeases } from './acp-stdio-leases.js';
import { createAcpStdioSessionProvider } from './acp-stdio-session-provider.js';
import type { HostSessionImplementation } from './implementation-registry.js';

export interface ConfiguredAcpMemberInput {
  config: CatConfig;
  acpConfig: AcpVariantConfig;
  readCurrentAcpConfig?: () => AcpVariantConfig | undefined;
  projectRoot: string;
  model: string;
}

export function createConfiguredAcpMember(input: ConfiguredAcpMemberInput) {
  const { projectRoot, model } = input;
  const config = structuredClone(input.config);
  const acpConfig = structuredClone(input.acpConfig);
  const startupConfig = acpLaunchConstructionSource(acpConfig);
  const profileId = config.id;
  const retired = retiredAgentExecutionFailure({ clientId: config.clientId, carrier: 'acp' }, acpConfig);
  if (retired) throw new AgentServiceUnavailableError(profileId, retired);
  if (usesDelegatedAcpProfile(config)) throw new Error('Use the bound Agent adapter for the native profile.');
  const launch = resolveAcpBootstrap(projectRoot, profileId, acpConfig, model);
  const retiredLaunch = retiredAgentExecutionFailure(
    { clientId: config.clientId, carrier: 'acp' },
    { command: launch.command, startupArgs: launch.args },
  );
  if (retiredLaunch) throw new AgentServiceUnavailableError(profileId, retiredLaunch);

  const resolveAccount = () => {
    if (usesNativeToolConfiguration(config)) return { account: null };
    const accountRef = resolveBoundAccountRefForCat(projectRoot, profileId, config);
    const builtinClient = resolveBuiltinClientForProvider(config.clientId);
    let account;
    try {
      account = builtinClient
        ? resolveForClient(projectRoot, builtinClient, accountRef)
        : accountRef
          ? resolveByAccountRef(projectRoot, accountRef)
          : null;
    } catch (error) {
      if (!(error instanceof AccountStoreVerdictError)) throw error;
      throw new AgentServiceUnavailableError(profileId, { code: 'rejected-account-binding', message: error.message });
    }
    if (accountRef && !account)
      throw new AgentServiceUnavailableError(profileId, {
        code: 'missing-account-binding',
        message: 'ACP member account binding is unavailable',
      });
    if (account) {
      const incompatibility = validateRuntimeProviderBinding(config.clientId, account, model);
      if (incompatibility)
        throw new AgentServiceUnavailableError(profileId, {
          code: 'incompatible-account-binding',
          message: incompatibility,
        });
    }
    return { accountRef, account };
  };

  const accountSource = structuredClone(resolveAccount());
  const construction = acpAccountConstructionSource(config, launch.model, accountSource);
  invalidateCliCommand(launch.command);
  const selected = resolveCliCommandOrBare(launch.command);
  const plan: Pick<WindowsSpawnPlan, 'command' | 'args' | 'shell' | 'env'> =
    process.platform === 'win32'
      ? resolveWindowsSpawnPlan(selected, launch.args, { refresh: true })
      : { command: selected, args: [...launch.args] };
  const commandShell = process.env.ComSpec || 'cmd.exe';
  const shell =
    plan.shell === true
      ? isAbsolute(commandShell)
        ? commandShell
        : resolveCliCommandOrBare(commandShell)
      : plan.shell;
  const preparedSpawn = Object.freeze({
    command: plan.command,
    args: Object.freeze([...plan.args]),
    ...(shell === undefined ? {} : { shell }),
  });
  const launchEnv = () => ({
    ...prepareAcpProcessEnv({
      clientId: config.clientId,
      provider: config.provider,
      baseModel: launch.model,
      account: accountSource.account,
      memberEnvironment: config.env,
    }),
    ...plan.env,
  });
  const verified = verifyAcpBootstrap(
    launch,
    profileId,
    acpConfig.bootstrapRoot,
    launchEnv(),
    acpConfig.bootstrapRoot !== undefined,
    preparedSpawn,
  );
  const environment = captureAcpConstructionEnvironment({
    clientId: config.clientId,
    workingDirectory: verified.cwd,
    declaredEnv: launchEnv(),
    inheritParentEnv: true,
    overrides: launchEnv,
    onChanged() {
      throw new StaleServiceSourceConflict('ACP process environment changed; refresh this member before admission.');
    },
  });

  const lifetime = new AbortController();
  let predecessor: Promise<void> | undefined;
  const leases = createAcpStdioLeases({
    lifetime: lifetime.signal,
    predecessor: () => predecessor,
    idleTtlMs: acpConfig.pool?.idleTtlMs ?? 1_800_000,
    maxProcesses: acpConfig.pool?.maxLiveProcesses ?? defaultAcpPoolMaxProcesses(config.clientId),
    multiplex: acpConfig.supportsMultiplexing === true,
    createClient() {
      return new AcpClient({
        command: launch.command,
        args: launch.args,
        cwd: verified.verifyCwd(preparedSpawn.command, [...preparedSpawn.args], environment.preparedEnv),
        preparedSpawn,
        preparedEnv: environment.preparedEnv,
        ...(process.platform === 'win32'
          ? { verifyBootstrapCwd: verified.verifyCwd, prepareProviderHost: prepareWindowsProviderHost }
          : {}),
        defaultPermissionDecision: acpConfig.permissionPolicy === 'deny' ? 'reject' : 'allow',
      });
    },
  });

  const currentAcpConfig = () => (input.readCurrentAcpConfig ? input.readCurrentAcpConfig() : acpConfig);
  const assertCurrent = () => {
    lifetime.signal.throwIfAborted();
    if (!isDeepStrictEqual(startupConfig, acpLaunchConstructionSource(currentAcpConfig())))
      throw new StaleServiceSourceConflict('ACP startup changed; refresh this member before admission.');
    if (!isDeepStrictEqual(construction, acpAccountConstructionSource(config, launch.model, resolveAccount())))
      throw new StaleServiceSourceConflict('ACP account source changed; refresh this member before admission.');
    environment.assertCurrent();
  };
  const provider = createAcpStdioSessionProvider({
    config,
    acpConfig: () => currentAcpConfig() ?? acpConfig,
    projectRoot,
    model: launch.model ?? config.defaultModel,
    sessionModel: launch.model,
    lifetime: lifetime.signal,
    leases,
    assertCurrent,
  });
  // The compact shares the turn's admission: a stale member never reaches its session.
  const requestNativeCompaction = isMcodeAcpLaunch(acpConfig)
    ? createMcodeNativeCompaction({ pool: leases, lifetime: lifetime.signal, projectRoot, assertCurrent })
    : undefined;
  const info = { provider: config.provider ?? 'acp', model: launch.model ?? config.defaultModel };
  const bridge = new AgentSessionBridgeService({
    catId: profileId,
    provider,
    metadata: info,
    passHostOptions: true,
    resolveHostSession: (opts) => ({
      sessionId: opts?.hostSessionId ?? opts?.sessionId ?? opts?.invocationId ?? randomUUID(),
      resumeNativeSessionId: opts?.sessionId,
    }),
  });
  let pins = 0;
  let retiring: Promise<void> | undefined;
  let resolveUnpinned: (() => void) | undefined;
  const unpinned = new Promise<void>((resolve) => {
    resolveUnpinned = resolve;
  });
  const retire = () => {
    if (pins === 0) resolveUnpinned?.();
    retiring ??= Promise.all([predecessor, unpinned.then(leases.retireWhenIdle)]).then(() => undefined);
    void retiring.catch(() => {});
    return retiring;
  };
  const pin = () => {
    if (retiring) throw new StaleServiceSourceConflict('ACP member retired before admission');
    pins++;
    return async () => {
      if (--pins === 0 && retiring) {
        resolveUnpinned?.();
        await retiring;
      }
    };
  };
  const invoke: AgentService['invoke'] = (prompt, options) =>
    bridge.invoke(prompt, { ...options, invocationId: options?.invocationId ?? randomUUID() });
  const forInvocation = (): AgentService => {
    let owned: (() => Promise<void>) | undefined = pin();
    let disposed = false;
    let streams = 0;
    const releasePin = async () => {
      const release = owned;
      owned = undefined;
      await release?.();
    };
    const view: AgentService = {
      ...service,
      forInvocation: () => view,
      async releaseInvocation() {
        disposed = true;
        if (!streams) await releasePin();
      },
      invoke(prompt, options) {
        if (disposed) throw new Error('ACP invocation ownership released');
        owned ??= pin();
        streams++;
        let finished = false;
        const finish = async () => {
          if (finished) return;
          finished = true;
          if (--streams === 0) await releasePin();
        };
        const stream = (async function* () {
          try {
            yield* invoke(prompt, options);
          } finally {
            await finish();
          }
        })();
        const close = stream.return.bind(stream);
        stream.return = async (value) => {
          try {
            return await close(value);
          } finally {
            // A return before the first next never enters the generator's finally.
            await finish();
          }
        };
        const fail = stream.throw.bind(stream);
        stream.throw = async (cause) => {
          try {
            return await fail(cause);
          } finally {
            await finish();
          }
        };
        return stream;
      },
    };
    return view;
  };
  const service: AgentService & { disposeHostService(): Promise<void> } = {
    cancellationMode: 'drain',
    windowsProviderHosts: false,
    implementationSnapshot: () => ({
      key: 'builtin:acp',
      generation: agentServiceGeneration(service),
      clientId: config.clientId,
    }),
    freshnessCarrierCapability: () => ({
      provider: 'other',
      carrier: 'other',
      deliverySemantics: 'unsupported',
      activeInvocationGuidance: 'unsupported',
    }),
    contextBinding: () => ({ model, source: 'service_spawn' }),
    contextCapability: requestNativeCompaction
      ? () => ({ ...provider.contextCapability(), nativeCompressionControl: true })
      : provider.contextCapability,
    ...(requestNativeCompaction && { requestNativeCompaction }),
    captureInvocationOptions(options) {
      if ('accountRef' in options && options.accountRef !== accountSource.account?.id)
        throw new StaleServiceSourceConflict('ACP selected account changed; refresh this member before admission.');
      return provider.captureInvocationOptions(options);
    },
    forInvocation,
    async disposeHostService() {
      const deferred = pins > 0 || leases.getMetrics().activeLeaseCount > 0 || predecessor !== undefined;
      const stopped = retire();
      if (!deferred) await stopped;
    },
    invoke: (prompt, options) => forInvocation().invoke(prompt, options),
  };
  let stopping: Promise<void> | undefined;
  const stop = () => {
    lifetime.abort();
    return (stopping ??= leases.stop());
  };
  return {
    provider,
    service,
    stop,
    retire,
    deferAcquireUntil(retirement: Promise<void> | undefined) {
      if (!retirement || retirement === predecessor) return;
      predecessor = predecessor ? Promise.all([predecessor, retirement]).then(() => undefined) : retirement;
      void predecessor.catch(() => {});
    },
    getMetrics: leases.getMetrics,
    matches(next: ConfiguredAcpMemberInput) {
      if (
        retiring ||
        projectRoot !== next.projectRoot ||
        model !== next.model ||
        !isDeepStrictEqual(config, next.config) ||
        !isDeepStrictEqual(startupConfig, acpLaunchConstructionSource(next.acpConfig))
      )
        return false;
      try {
        assertCurrent();
        return true;
      } catch {
        return false;
      }
    },
  };
}

export type ConfiguredAcpMember = ReturnType<typeof createConfiguredAcpMember>;

export function createDeclaredAcpMember(
  currentInput: () => ConfiguredAcpMemberInput,
  observe: (member: ConfiguredAcpMember) => void | Promise<void>,
): HostSessionImplementation {
  let current: ConfiguredAcpMember | undefined;
  let preparing: Promise<ConfiguredAcpMember> | undefined;
  let disposed = false;
  const prepare = () => {
    if (disposed) return Promise.reject(new Error('ACP member registration is unavailable'));
    if (preparing) return preparing;
    preparing = Promise.resolve()
      .then(async () => {
        const next = currentInput();
        if (current?.matches(next)) return current;
        const prior = current?.retire();
        if (disposed) throw new Error('ACP member registration is unavailable');
        const member = createConfiguredAcpMember(next);
        member.deferAcquireUntil(prior);
        await observe(member);
        current = member;
        return member;
      })
      .finally(() => {
        preparing = undefined;
      });
    return preparing;
  };
  return {
    async prepareHostService() {
      return (await prepare()).service;
    },
    hostService: () => current?.service,
    bindHostService: (service) => (current?.service === service ? current.provider : undefined),
    async disposeHostService() {
      disposed = true;
      await preparing?.catch(() => undefined);
      const owner = current;
      current = undefined;
      await owner?.stop();
    },
    async openSession(...args) {
      return (await prepare()).provider.openSession(...args);
    },
    async startTurn(...args) {
      return (await prepare()).provider.startTurn(...args);
    },
    async input() {
      return { status: 'unsupported' };
    },
    async cancelTurn(...args) {
      return (await current?.provider.cancelTurn(...args)) ?? { ok: false, code: 'turn_ended' };
    },
    async release(...args) {
      return (await current?.provider.release(...args)) ?? { ok: true };
    },
    capabilities: (id) =>
      current?.provider.capabilities(id) ?? {
        input: 'unsupported',
        inputReadReceipt: 'unsupported',
        inspectInput: 'unsupported',
        cancelTurn: 'supported',
        compact: 'unsupported',
        observesCompaction: false,
        continuityEvidence: 'none',
      },
  };
}
