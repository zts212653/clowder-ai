import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { NativeSessionBinding } from '@cat-cafe/shared';
import type { AcpPermissionHandler } from '@clowder-ai/agent-access/runtime/acp/AcpClient';
import { getRegisteredAcpConfig } from '../../../../config/cat-config-loader.js';
import { createModuleLogger } from '../../../../infrastructure/logger.js';
import { resolveAcpBootstrapCwd } from '../../../cats/services/agents/providers/acp/acp-bootstrap-cwd.js';
import { materializeSessionMcpServers } from '../../../cats/services/agents/providers/acp/acp-session-env.js';
import {
  createAgyAcpPermissionHandler,
  denyAgyAcpPermission,
} from '../../../cats/services/agents/providers/acp/agy/agy-acp-permission.js';
import { prepareAgyAcpProfile } from '../../../cats/services/agents/providers/acp/agy/agy-acp-profile.js';
import {
  type AgyAcpConfig,
  prepareAgyAcpSession,
  selectAgyAcpModel,
} from '../../../cats/services/agents/providers/acp/agy/agy-acp-session.js';
import { prepareAgyAcpResume } from '../../../cats/services/agents/providers/acp/agy/agy-acp-session-recovery.js';
import { AgentAdapterAcpClient as AcpClient } from '../../../cats/services/agents/providers/acp/lifecycle/AcpChildLauncher.js';
import { createAcpPermissionHandler } from '../../../cats/services/agents/providers/acp/permissions/acp-permission-interaction.js';
import type { AcpMcpServer } from '../../../cats/services/agents/providers/acp/types.js';
import { isInvocationBoundMcpLaunch } from '../../../cats/services/agents/providers/session-credential-file.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import type { AgentServiceOptions } from '../../../cats/services/types.js';
import type { AgentAdapterSessionScope } from '../agent-adapter/agent-adapter-v1-session-provider.js';
import type { AgentAdapterRuntimeGrant } from '../agent-adapter-v1-paired-types.js';
import { createAgentAdapterAcpRuntime } from './agent-adapter-acp-runtime.js';
import { createResidentAgyAcpClient } from './agent-adapter-agy-resident-launcher.js';
import { isSavedAgyAcpTransport, resolveSavedAgyAcpCommand } from './agent-adapter-agy-saved-launch.js';
import { readSavedAgyRecovery, SavedAgyResumeUnavailable } from './agent-adapter-agy-saved-recovery.js';

const log = createModuleLogger('plugin/agy-acp-grant');

type Acp = ReturnType<typeof createAgentAdapterAcpRuntime>;
type Saved = NonNullable<AgentServiceOptions['registeredAcpLaunch']>;
type Launch = {
  catId: string;
  scope: AgentAdapterSessionScope;
  saved: Saved;
  model: string;
  binding?: NativeSessionBinding;
  legacyBinding?: NativeSessionBinding;
  fileMode?: 'auto' | 'ask_user';
  mcpNames?: readonly string[];
  onPermission?: AcpPermissionHandler;
  permissionToken?: symbol;
};
const activations = new WeakMap<AbortSignal, { acp: Acp; launches: Map<string, Launch> }>();
const fileTools = ['view_file', 'read_file', 'write_to_file', 'write_file', 'replace_file_content', 'edit_file'];
async function workspaceFileMode(saved: Saved, options: AgentServiceOptions, cwd: string) {
  const profile = saved.agyProfile;
  if (!profile || options.toolExecutionPolicy || !profile.trustedWorkspaces?.length) return;
  const roots = await Promise.all(profile.trustedWorkspaces.map((path) => realpath(path).catch(() => undefined)));
  if (!roots.includes(cwd)) return;
  if (saved.executionApproval !== 'ask_user' && (profile.allowWorkspaceWrites || profile.autoApprove))
    return 'auto' as const;
  if (options.auditContext && options.runtimeInteractionPort) return 'ask_user' as const;
}
const nativeId = /^[a-z0-9][a-z0-9_-]{0,127}$/i;

export async function openSavedAgySession(
  client: Pick<
    AcpClient,
    'newSession' | 'loadSession' | 'resumeSession' | 'agentCapabilities' | 'setSessionConfigOption'
  >,
  facts: { config: AgyAcpConfig; cwd: string; instructions: string; model: string; catId: string },
  resume: string | undefined,
  options: AgentServiceOptions,
  workspaceTools: readonly string[] = [],
  mcpServers: AcpMcpServer[] = [],
) {
  const prepared = await prepareAgyAcpSession({
    ...facts,
    capabilities: client.agentCapabilities,
    options: {
      ...options,
      sessionId: resume,
      toolExecutionPolicy: workspaceTools.length ? undefined : { mode: 'read_only', replayDeniedToolNames: [] },
    },
  });
  if (prepared.body.trimEnd() !== facts.instructions.trimEnd())
    throw new Error('AGY ACP role changed before session open');
  const meta = { antigravity: { ...prepared.meta.antigravity, enabledTools: [...workspaceTools] } };
  const opened = resume
    ? prepared.resume
      ? await client.resumeSession(resume, facts.cwd, mcpServers, meta)
      : await client.loadSession(resume, facts.cwd, mcpServers, meta)
    : await client.newSession(facts.cwd, mcpServers, meta);
  const id = opened.sessionId || resume;
  if (!id || !nativeId.test(id) || (resume && id !== resume)) throw new Error('Unexpected AGY ACP session');
  await selectAgyAcpModel(client, opened, id, facts.model);
  return {
    ...prepared.binding,
    cliSessionId: id,
    agentName: workspaceTools.length ? prepared.binding.agentName : `cat-cafe-host-${facts.catId}-readonly`,
  };
}

async function prepareSavedCarrier(launch: Launch, resume: string | undefined, signal: AbortSignal) {
  const { catId, scope, saved, model } = launch;
  const profile = saved.agyProfile;
  if (!profile || !scope.hostOptions) throw new Error('Missing saved AGY ACP member');
  const options = scope.hostOptions;
  const installed = await resolveSavedAgyAcpCommand(saved.config.command);
  if (!installed) throw new Error('Saved AGY ACP command does not match the installed client');
  const recovery = launch.binding ? undefined : await readSavedAgyRecovery(scope, catId, resume);
  signal.throwIfAborted();
  const { antigravity, env } = await prepareAgyAcpProfile({ catId, model, projectRoot: saved.projectRoot, profile });
  const boot = () => resolveAcpBootstrapCwd(saved.projectRoot, catId, saved.config.bootstrapRoot);
  const cwd = await realpath(scope.cwd);
  launch.fileMode = await workspaceFileMode(saved, options, cwd);
  if (options.requiredTools?.length && !launch.fileMode)
    throw new Error('AGY workspace tool permission is unavailable');
  if (recovery) {
    const { context, previous, audit } = recovery;
    try {
      signal.throwIfAborted();
      await prepareAgyAcpResume(
        context,
        {
          userId: audit.userId,
          threadId: audit.threadId,
          hostSessionId: scope.sessionId,
          memberId: catId,
          sessionId: recovery.resume,
          workspaceRoot: cwd,
          profileHome: antigravity.profileHome,
          expectedBinding: previous,
        },
        profile,
        signal,
      );
      signal.throwIfAborted();
    } catch (cause) {
      signal.throwIfAborted();
      throw new SavedAgyResumeUnavailable('Saved AGY ACP recovery refused', { cause });
    }
    launch.legacyBinding = previous;
  }
  return { antigravity, env, boot, cwd, installed };
}

async function createSavedClient(launch: Launch, resume: string | undefined, signal: AbortSignal) {
  const { catId, scope, model } = launch;
  const { antigravity, env, boot, cwd, installed } = await prepareSavedCarrier(launch, resume, signal);
  const options = scope.hostOptions!;
  const config = {
    command: installed,
    args: ['acp'],
    cwd: boot(),
    preparedEnv: env,
    verifyBootstrapCwd: boot,
    permissionHandler: denyAgyAcpPermission,
  };
  const client =
    process.platform === 'win32'
      ? createResidentAgyAcpClient(config, antigravity.profileHome, signal)
      : new AcpClient(config);
  return {
    client,
    cwd,
    async openSession() {
      signal.throwIfAborted();
      await client.initialize();
      signal.throwIfAborted();
      const sources = (launch.fileMode ? (options.frozenAcpMcpServers ?? []) : []).filter(
        (source) =>
          !('command' in source && source.hostSource === 'plugin') ||
          options.frozenAcpMcpCurrentness?.some(
            ({ capabilityId, isCurrent }) => capabilityId.replaceAll(':', '__') === source.name && isCurrent(),
          ),
      );
      if (
        sources.length &&
        options.callbackEnv?.CAT_CAFE_INVOCATION_ID &&
        !isInvocationBoundMcpLaunch(options.callbackEnv)
      )
        throw new Error('AGY ACP requires the current invocation credentials for MCP');
      const mcpServers = sources.length ? await materializeSessionMcpServers(sources, options.callbackEnv, true) : [];
      signal.throwIfAborted();
      launch.mcpNames = mcpServers.map(({ name }) => name);
      const binding = await openSavedAgySession(
        client,
        { catId, model, cwd, config: antigravity, instructions: scope.instructions },
        resume,
        { ...options, nativeSessionBinding: launch.binding ?? options.nativeSessionBinding },
        launch.fileMode ? (options.requiredTools?.length ? options.requiredTools : fileTools) : [],
        mcpServers,
      );
      signal.throwIfAborted();
      launch.binding = binding;
      client.setSessionPermissionHandler(binding.cliSessionId, (request, respond, transport) =>
        (launch.onPermission ?? denyAgyAcpPermission)(request, respond, transport),
      );
      scope.recordNativeBinding?.(launch.legacyBinding ?? binding);
      return { sessionId: binding.cliSessionId };
    },
  };
}

function currentSavedAgyPermission(input: {
  launch: Launch;
  binding: NativeSessionBinding;
  options: AgentServiceOptions;
  active: AbortSignal;
  isActive: () => boolean;
}): AcpPermissionHandler {
  const { launch, binding, options, active, isActive } = input;
  const guard = createAgyAcpPermissionHandler({
    sessionId: binding.cliSessionId,
    workspace: binding.workspaceRoot,
    profileHome: binding.profileHome,
    autoApprove: launch.fileMode === 'auto',
    delegateApprovalToHost: launch.fileMode === 'ask_user',
    readOnly: !launch.fileMode,
    mcpServers: launch.mcpNames ?? [],
    workspaceFileTools: options.requiredTools?.length ? options.requiredTools : fileTools,
    isActive,
  });
  const audit = options.auditContext;
  return launch.fileMode === 'ask_user' && audit
    ? createAcpPermissionHandler({
        mode: 'ask_user',
        sessionId: binding.cliSessionId,
        guard,
        owner: {
          userId: audit.userId,
          threadId: audit.threadId,
          catId: audit.catId,
          invocationId: audit.invocationId,
        },
        port: options.runtimeInteractionPort,
        signal: active,
        isActive,
      })
    : guard;
}

/** Only the explicitly selected Google ACP member can reopen its existing personal ACP profile. */
export const grantSavedAgyAcp: AgentAdapterRuntimeGrant = (request) => {
  const { hostSession: scope, activationSignal: activation, action, catId } = request;
  if (!scope || !catId || activation.aborted) return;
  const key = JSON.stringify([request.pluginInstanceId, catId, scope.sessionId]);
  let state = activations.get(activation);
  const options = scope.hostOptions;
  const saved = options?.registeredAcpLaunch;
  const model = options?.executionPreferences?.model ?? scope.model;
  if (action === 'openSession' || action === 'startTurn') {
    if (
      !saved?.agyProfile ||
      !options ||
      !model ||
      saved.agyProfile.model !== model ||
      !isAbsolute(scope.cwd) ||
      scope.executionAccount?.authType !== 'oauth' ||
      options.agyAccount ||
      options.pluginNativeLaunch ||
      options.boundedWatcher ||
      options.liveCompanion ||
      options.requiredTools?.some((name) => !fileTools.includes(name)) ||
      options.cliConfigArgs?.length ||
      (options.toolExecutionPolicy && options.toolExecutionPolicy.mode !== 'read_only') ||
      !isSavedAgyAcpTransport(saved.config, saved.environment) ||
      !isDeepStrictEqual(saved.config, getRegisteredAcpConfig(catId, saved.projectRoot, { persistMigrations: false }))
    ) {
      if (saved?.agyProfile) throw new HostProviderLaunchRejected('AGY ACP 未获准执行当前会话或回合，本次请求未送出。');
      return;
    }
    if (options.contentBlocks?.some((block) => block.type !== 'text'))
      throw new HostProviderLaunchRejected('AGY ACP 仅支持文本输入，本次请求未送出。');
    if (!state && action === 'openSession') {
      const launches = new Map<string, Launch>();
      const acp = createAgentAdapterAcpRuntime(({ hostSessionId, resumeNativeSessionId }, signal) => {
        const launch = launches.get(hostSessionId);
        if (!launch) throw new Error('Saved AGY ACP launch expired');
        return createSavedClient(launch, resumeNativeSessionId, signal);
      }, activation);
      state = { acp, launches };
      activations.set(activation, state);
    }
  }
  if (!state || (action !== 'openSession' && !state.launches.has(key))) return;
  const { acp, launches } = state;
  return {
    acp: {
      async open(input, signal) {
        if (
          action !== 'openSession' ||
          !saved ||
          !model ||
          input.hostSessionId !== scope.sessionId ||
          input.startup ||
          input.resumeNativeSessionId !== scope.resumeNativeSessionId ||
          launches.has(key)
        )
          return { ok: false, code: 'failed' };
        launches.set(key, { catId, scope, saved, model });
        let opened = false;
        try {
          const result = await acp
            .open({ ...input, hostSessionId: key }, signal, scope.resumePolicy === 'fail')
            .catch((err: unknown) => {
              if (err instanceof SavedAgyResumeUnavailable) {
                log.warn({ err, catId }, 'Saved AGY ACP recovery did not prove the original session');
                return { ok: false, code: 'resume_unavailable' } as const;
              }
              throw err;
            });
          opened = result.ok;
          return result;
        } finally {
          if (!opened) launches.delete(key);
        }
      },
      async prompt(input, signal) {
        const launch = launches.get(key);
        if (
          action !== 'startTurn' ||
          !launch ||
          launch.scope.cwd !== scope.cwd ||
          input.hostSessionId !== scope.sessionId ||
          input.prompt !== scope.prompt ||
          !isDeepStrictEqual(launch.saved, saved) ||
          !isDeepStrictEqual(launch.scope.hostOptions?.requiredTools, options?.requiredTools) ||
          !isDeepStrictEqual(launch.scope.hostOptions?.frozenAcpMcpServers, options?.frozenAcpMcpServers) ||
          !options ||
          !saved ||
          launch.fileMode !== (await workspaceFileMode(saved, options, await realpath(scope.cwd))) ||
          launch.model !== model
        )
          throw new Error('AGY ACP turn no longer matches the saved member');
        await options?.beforeProviderLaunch?.({
          v: 1,
          message: { body: input.prompt },
          nativeInstructions: [
            { body: launch.scope.instructions, injectionDecision: 'antigravity_native_system_append' },
          ],
          runtime: { provider: 'google', carrier: 'acp', protocol: 'acp', model },
          tools: { finalSurface: 'unknown' },
          providerNativeVisibility: 'unknown',
        });
        const active = AbortSignal.any([signal, activation]);
        const binding = launch.binding;
        if (!binding || scope.nativeSessionId !== binding.cliSessionId) throw new Error('AGY conversation changed');
        const isActive = () => launches.get(key) === launch && launch.onPermission === handler && !active.aborted;
        const handler = currentSavedAgyPermission({ launch, binding, options, active, isActive });
        return (async function* () {
          launch.onPermission = handler;
          try {
            yield* await acp.prompt({ hostSessionId: key, prompt: input.prompt }, active);
          } finally {
            if (launch.onPermission === handler) launch.onPermission = undefined;
          }
        })();
      },
      async cancel(id) {
        return action === 'cancel' && id === scope.sessionId && acp.cancel(key);
      },
      async release(id) {
        if ((action !== 'release' && action !== 'openSession') || id !== scope.sessionId) return;
        launches.delete(key);
        await acp.release(key);
      },
    },
  };
};
