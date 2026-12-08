import { existsSync } from 'node:fs';
import { lstat, mkdtemp, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { catRegistry } from '@cat-cafe/shared';
import { type AgentAdapterNativeRuntime, agentAdapterOpenResultSchema } from '@clowder-ai/agent-contract';
import { isCatAvailable } from '../../../../config/cat-config-loader.js';
import { resolveCliCommand } from '../../../../utils/cli-resolve.js';
import { buildChildEnv } from '../../../../utils/cli-spawn.js';
import { windowsProviderHostScopeFor } from '../../../../utils/windows-provider-host.js';
import {
  OPENCODE_AUTO_APPROVE_FLAG,
  probeOpenCodeAutoApproveSupport,
} from '../../../cats/services/agents/providers/opencode-auto-approval.js';
import { hasOpenCodeManagedConfig } from '../../../cats/services/agents/providers/opencode-recovery.js';
import { HostProviderLaunchRejected, SessionFailure } from '../../../cats/services/agents/session-contract/types.js';
import {
  launchWithVerifiedMessageImages,
  type StageMessageImages,
} from '../../../cats/services/agents/verified-message-image-input.js';
import { readOpenCodeImport } from '../../../cats/services/session/import/OpenCodeLocalSessionReader.js';
import type { ResolveAgentAdapterV2Transport } from '../agent-adapter/agent-adapter-access.js';
import {
  boundNativeProfileLaunchPlans,
  materializeAgentLaunchArguments,
} from '../agent-adapter/agent-launch-gatekeeper.js';
import { isVerifiedAgentArchive } from '../agent-adapter/verified-agent-archive.js';
import { matchesRuntimeOfficialAgentProvider } from '../agent-adapter-official-clients.js';
import type { AgentAdapterV2HostContext } from '../agent-adapter-session-provider.js';
import { grantOpenCodeLocalSessions } from './agent-adapter-opencode-acp-grant.js';
import { launchPlatformAgentAdapterProcess } from '../agent-adapter/agent-adapter-platform-process.js';
import { boundCatalogProbe, createDeclaredCatalogReader } from '../agent-adapter/declared-catalog-reader.js';
import {
  finalizerAgent,
  isCompatibleOpenCodeVersion,
  openCodeNativeId,
  readOnlyAgent,
  readOpenCodeRunJsonInstructions,
  resolveOpenCodeExecutable,
  restrictedOpenCodeConfig,
  trackOpenCodeRecovery,
} from './opencode-run-json-execution.js';
import {
  type OpenCodeRunJsonRole,
  openCodeDataAuthority,
  openCodeV2CanaryRoleRef,
  supportsOpenCodeRunJsonRole,
  usesDefaultOpenCodeRunJson,
} from './opencode-run-json-role.js';

export { openCodeV2CanaryRoleRef } from './opencode-run-json-role.js';

const resumeUnavailable = {
  ok: false,
  code: 'resume_unavailable',
  reason: 'Exact OpenCode session is unavailable',
} as const;
const busyResumeReason = 'OpenCode 会话仍有写入占用记录。请确认当前运行已结束，再在原会话重试。';
type OpenCodeLaunch = NonNullable<AgentAdapterV2HostContext['nativeLaunch']> & { openCodeInstructionsConfig?: string };
type OpenProcess = NonNullable<AgentAdapterNativeRuntime['openProcess']>;

function rejected(reason: string): never {
  throw new HostProviderLaunchRejected(`OpenCode Run JSON adapter: ${reason}`);
}

interface Dependencies {
  readEnvironment(): NodeJS.ProcessEnv;
  readRole(catId: string): OpenCodeRunJsonRole | undefined;
  inspectResume: typeof readOpenCodeImport;
  resolveExecutable(signal: AbortSignal): ReturnType<typeof resolveOpenCodeExecutable>;
  probe: typeof probeOpenCodeAutoApproveSupport;
}

const defaults: Dependencies = {
  readEnvironment: () => process.env,
  readRole: (id) => (isCatAvailable(id) ? catRegistry.tryGet(id)?.config : undefined),
  inspectResume: readOpenCodeImport,
  resolveExecutable: (signal) => resolveOpenCodeExecutable(resolveCliCommand('opencode'), signal),
  probe: probeOpenCodeAutoApproveSupport,
};

function assertRole(catId: string, deps: Dependencies) {
  const role = deps.readRole(catId);
  if (
    !role ||
    !(matchesRuntimeOfficialAgentProvider(role.agentProvider, openCodeV2CanaryRoleRef)
      ? supportsOpenCodeRunJsonRole(role)
      : usesDefaultOpenCodeRunJson(role, deps.readEnvironment()))
  )
    rejected('role is not an active OpenCode adapter');
}

async function readScope(
  context: AgentAdapterV2HostContext | undefined,
  params: Record<string, unknown>,
  deps: Dependencies,
) {
  const launch: OpenCodeLaunch | undefined = context?.nativeLaunch;
  const preferences = launch?.executionPreferences;
  if (
    !context?.invocationId ||
    context.invocationId !== params.sessionId ||
    !launch?.durableSessionId ||
    !launch.workingDirectory ||
    context.cwd !== launch.workingDirectory ||
    !isAbsolute(launch.workingDirectory) ||
    !launch.projectRoot ||
    !isAbsolute(launch.projectRoot) ||
    launch.unsupportedFeatures ||
    (context.toolExecutionPolicy !== undefined && context.toolExecutionPolicy.mode !== 'read_only') ||
    context.executionAccount ||
    Object.keys(context.accountEnv ?? {}).length ||
    preferences?.clientId !== 'opencode' ||
    preferences.model.startsWith('-') ||
    !launch.openCodeInstructionsConfig ||
    !isAbsolute(launch.openCodeInstructionsConfig)
  )
    rejected('frozen execution coordinates unavailable');

  assertRole(launch.catId, deps);
  const authority = openCodeDataAuthority(deps.readEnvironment());
  if (!authority) rejected('native data authority is ambiguous');
  const [cwd, project, root, config] = await Promise.all([
    realpath(launch.workingDirectory),
    realpath(launch.projectRoot),
    realpath(authority.root),
    realpath(launch.openCodeInstructionsConfig),
  ]).catch(() => rejected('physical execution paths unavailable'));
  let dataHome = root;
  for (const part of authority.parts) {
    dataHome = join(dataHome, part);
    const info = await lstat(dataHome).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') rejected('native data directory is unavailable');
    });
    if (info && (!info.isDirectory() || relative(dataHome, await realpath(dataHome))))
      rejected('native state path is unsafe');
  }
  const catPart = launch.catId.replace(/[^a-zA-Z0-9._-]+/g, '-');
  const invocationPart = context.invocationId.replace(/[^a-zA-Z0-9._-]+/g, '-');
  const expectedConfig = join(project, '.cat-cafe', `oc-config-${catPart}-${invocationPart}`, 'opencode.json');
  const storage = join(dataHome, 'opencode');
  if (
    relative(expectedConfig, config) ||
    !(await lstat(config)).isFile() ||
    (existsSync(storage) && relative(storage, await realpath(storage)))
  )
    rejected('native state path is unsafe');
  return {
    catId: launch.catId,
    invocationId: context.invocationId,
    durableSessionId: launch.durableSessionId,
    cwd,
    project,
    dataHome,
    config,
    model: preferences.model,
    readOnly: context.toolExecutionPolicy?.mode === 'read_only',
  };
}

async function checkResume(scope: Awaited<ReturnType<typeof readScope>>, id: string, deps: Dependencies) {
  if (!openCodeNativeId.test(id)) return 'unavailable';
  const database = join(scope.dataHome, 'opencode', 'opencode.db');
  try {
    if (relative(database, await realpath(database)) || !(await lstat(database)).isFile()) return 'unavailable';
    const { sessions } = await deps.inspectResume({ path: database, sessionId: id, expectedProjectPath: scope.cwd });
    return sessions[0]?.sessionId === id && !relative(scope.cwd, await realpath(sessions[0].projectPath))
      ? 'ready'
      : 'unavailable';
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'SESSION_ACTIVE_WRITER' ? 'busy' : 'unavailable';
  }
}

export function createOpenCodeRunJsonTransport(overrides: Partial<Dependencies> = {}): ResolveAgentAdapterV2Transport {
  const deps = { ...defaults, ...overrides };
  return (admission, declaration, invokeModule) => {
    if (!isVerifiedAgentArchive(admission, declaration, openCodeV2CanaryRoleRef)) return;
    const launchPlans = boundNativeProfileLaunchPlans(admission.instance.pluginId, declaration);
    if (!launchPlans) return;
    const catalogProbe = boundCatalogProbe(admission.instance.pluginId, declaration);
    const admitted = new Map<string, { key: string; resume?: string }>();
    const transport: NonNullable<ReturnType<ResolveAgentAdapterV2Transport>> = async (
      action,
      params,
      signal,
      context,
    ) => {
      if (action === 'catalog' && context?.action === 'catalog' && catalogProbe) {
        const { command, cwd } = context;
        return invokeModule(action, params, signal, {
          readCatalog: createDeclaredCatalogReader(catalogProbe, { command, cwd }, signal),
        });
      }
      if (action === 'detect')
        return invokeModule(action, params, signal, {
          inspect: async (probeSignal) => {
            try {
              const executable = await deps.resolveExecutable(probeSignal);
              return !executable
                ? { status: 'not-installed' }
                : isCompatibleOpenCodeVersion(executable.version)
                  ? { status: 'ready', version: executable.version }
                  : { status: 'unavailable', reason: 'opencode_v2_native_version_unsupported' };
            } catch {
              probeSignal.throwIfAborted();
              return { status: 'unavailable', reason: 'opencode_v2_native_version_unavailable' };
            }
          },
        });
      if (action === 'release' && typeof params.sessionId === 'string') admitted.delete(params.sessionId);
      if (
        (action === 'listLocalSessions' || action === 'inspectLocalSession') &&
        context?.action === action &&
        context.roleId
      )
        return invokeModule(action, params, signal, {
          localSessions: grantOpenCodeLocalSessions(context.roleId, context.localSession),
        });
      if (action !== 'openSession' && action !== 'startTurn') return invokeModule(action, params, signal);
      if (context?.action !== action) rejected('action is outside its invocation');
      signal.throwIfAborted();
      const scope = await readScope(context, params, deps);
      const { invocationId, catId, cwd, model } = scope;
      const key = JSON.stringify(scope);

      if (context.action === 'openSession') {
        const resume = context.requestedNativeSessionId;
        if (
          typeof params.instructions !== 'string' ||
          params.cwd !== context.cwd ||
          params.model !== model ||
          admitted.has(invocationId) ||
          !isDeepStrictEqual(
            params.resume,
            resume === undefined ? undefined : { nativeSessionId: resume, onUnavailable: 'fail' },
          )
        )
          rejected('open request is outside the frozen role');
        const resumeState = resume === undefined ? 'ready' : await checkResume(scope, resume, deps);
        signal.throwIfAborted();
        if (resumeState === 'busy') throw new SessionFailure('session_busy', busyResumeReason);
        if (resumeState === 'unavailable') return resumeUnavailable;
        const result = agentAdapterOpenResultSchema.parse(await invokeModule(action, params, signal));
        if (result.ok) admitted.set(invocationId, { key, resume });
        return result;
      }

      const prior = admitted.get(invocationId);
      const prompt = params.prompt;
      if (
        !prior ||
        prior.key !== key ||
        params.invocationId !== invocationId ||
        typeof prompt !== 'string' ||
        (params.model !== undefined && params.model !== model)
      )
        rejected('turn is not bound to its authorized session');
      const job = windowsProviderHostScopeFor(invocationId);
      if (!job || job.execution.catId !== catId) rejected('Windows invocation Job is unavailable');
      admitted.delete(invocationId);
      let primaryConsumed = false;
      let finalizerConsumed = false;
      let primary: ReturnType<typeof trackOpenCodeRecovery> | undefined;
      let stageImages: StageMessageImages | undefined;
      const openProcess: OpenProcess = async (request, launchSignal) => {
        launchSignal = AbortSignal.any([signal, launchSignal]);
        launchSignal.throwIfAborted();
        const continuation = primaryConsumed;
        const native = continuation ? primary?.recoverySession() : prior.resume;
        const planId = continuation ? 'finalize-turn' : scope.readOnly ? 'read-only-turn' : 'turn';
        const plan = launchPlans.find(({ id, action }) => id === planId && action === 'startTurn');
        if (
          !plan ||
          request.hostSessionId !== invocationId ||
          request.planId !== planId ||
          request.args.length !== 0 ||
          (continuation && (!primary || !native || finalizerConsumed))
        )
          rejected('launch plan is outside the process grant');
        if (continuation) {
          finalizerConsumed = true;
          try {
            await primary?.process.terminate();
          } catch {
            throw Object.assign(new Error('OpenCode primary Job exit is unconfirmed'), {
              code: 'opencode_native_exit_unconfirmed',
            });
          }
        } else primaryConsumed = true;
        assertRole(catId, deps);
        const restrictiveAgent = continuation ? finalizerAgent : scope.readOnly ? readOnlyAgent : undefined;
        if (restrictiveAgent && hasOpenCodeManagedConfig({ env: deps.readEnvironment() }))
          rejected('permission authority cannot override managed OpenCode configuration');
        const nativeInstructions = await readOpenCodeRunJsonInstructions(scope);
        const executable = await deps.resolveExecutable(launchSignal);
        if (!executable || !isCompatibleOpenCodeVersion(executable.version))
          rejected('native executable is unavailable or below the compatible version');
        const capabilities = await deps.probe(executable.path, cwd, {
          OPENCODE_CONFIG: scope.config,
          XDG_DATA_HOME: scope.dataHome,
        });
        if (
          capabilities.standalone !== true ||
          (!restrictiveAgent && capabilities.approvalFlag !== OPENCODE_AUTO_APPROVE_FLAG) ||
          capabilities.cacheable === false
        )
          rejected('native capability does not match the adapter');
        const attachments = continuation ? undefined : await stageImages?.();
        const args = materializeAgentLaunchArguments(plan, {
          sessionId: invocationId,
          workspace: cwd,
          resumeSessionId: native,
          model,
          prompt,
          messageImagePaths: attachments?.paths,
        });
        if (!args.every((arg) => typeof arg === 'string')) rejected('launch plan requires an unprepared private home');
        const body = args.at(-1);
        if (body === undefined) rejected('launch plan omitted the message');
        await context.nativeLaunch?.beforeProviderLaunch?.({
          v: 1,
          ...(continuation ? { boundaryReason: 'provider_continuation' as const } : {}),
          message: continuation ? { body, injectionDecision: 'post_tool_finalizer' } : { body },
          nativeInstructions,
          runtime: {
            provider: 'opencode',
            carrier: 'run_json',
            protocol: 'json',
            ...(model ? { model } : {}),
            ...(restrictiveAgent ? { toolExecutionPolicy: 'read_only' as const } : {}),
          },
          tools: restrictiveAgent ? { finalSurface: 'exact', catCafeSchemas: [] } : { finalSurface: 'unknown' },
          providerNativeVisibility: 'unknown',
        });
        launchSignal.throwIfAborted();
        const host = await job.take();
        if (JSON.stringify(await readScope(context, params, deps)) !== key)
          rejected('native execution authority changed');
        if (native) {
          const resumeState = await checkResume(scope, native, deps);
          if (resumeState === 'busy') throw new SessionFailure('session_busy', busyResumeReason);
          if (resumeState === 'unavailable') throw new SessionFailure(resumeUnavailable.code, resumeUnavailable.reason);
        }
        launchSignal.throwIfAborted();
        const env = buildChildEnv(
          {
            OPENCODE_CONFIG: scope.config,
            XDG_DATA_HOME: scope.dataHome,
            OPENCODE_API_KEY: null,
            OPENCODE_BASE_URL: null,
            ...(restrictiveAgent ? restrictedOpenCodeConfig(scope.config, restrictiveAgent) : {}),
          },
          { workingDirectory: cwd },
        );
        const process = launchPlatformAgentAdapterProcess(
          host,
          { command: executable.path, args, cwd, env },
          { onFailure: context.recordNativeExitDetail },
        );
        if (continuation) return process;
        primary = trackOpenCodeRecovery(process, prior.resume);
        return primary.process;
      };
      const launch = () =>
        invokeModule(action, params, signal, {
          openProcess,
          async prepare({ hostSessionId }, prepareSignal) {
            signal.throwIfAborted();
            prepareSignal.throwIfAborted();
            if (hostSessionId !== invocationId) rejected('preparation is outside the process grant');
            return { readOnly: scope.readOnly };
          },
        });
      const imageInput = context.nativeLaunch?.messageImageInput;
      if (!imageInput?.images.length) return launch();
      return launchWithVerifiedMessageImages(
        { ...imageInput, signal, createDirectory: () => mkdtemp(join(dirname(scope.config), 'images-')) },
        async (stage) => {
          stageImages = stage;
          const result = (await launch()) as AsyncIterable<unknown> | undefined;
          if (typeof result?.[Symbol.asyncIterator] !== 'function')
            rejected('native image turn did not return a stream');
          return result;
        },
      );
    };
    return Object.assign(transport, {
      sessionLifetime: 'turn' as const,
      windowsProviderHosts: true as const,
      acceptsNativeImages: true as const,
      usesSessionInstructions: true as const,
      supportsToolExecutionPolicy: (policy: { mode: string }) => policy.mode === 'read_only',
    });
  };
}
