import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { NativeSessionBinding } from '@cat-cafe/shared';
import type { AgentAdapterProcess } from '@clowder-ai/agent-contract';
import { getRegisteredAcpConfig } from '../../../../config/cat-config-loader.js';
import { createModuleLogger } from '../../../../infrastructure/logger.js';
import type { AcpPermissionHandler } from '../../../cats/services/agents/providers/acp/AcpClient.js';
import { resolveAcpBootstrapCwd } from '../../../cats/services/agents/providers/acp/acp-bootstrap-cwd.js';
import { readAcpImageBlocks, withAcpImages } from '../../../cats/services/agents/providers/acp/acp-image-input.js';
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
import type { AcpMcpServer, AcpPromptCapabilities } from '../../../cats/services/agents/providers/acp/types.js';
import { isInvocationBoundMcpLaunch } from '../../../cats/services/agents/providers/session-credential-file.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import type { AgentServiceOptions } from '../../../cats/services/types.js';
import type { AgentAdapterRuntimeGrant } from '../agent-adapter-access.js';
import type { AgentAdapterSessionScope } from '../agent-adapter-session-provider.js';
import { createAgentAdapterAcpRuntime } from '../agent-adapter/agent-adapter-acp-runtime.js';
import { openResidentAgyProcess } from './agent-adapter-agy-resident-launcher.js';
import {
  createSavedAgyAcpClient,
  isSavedAgyAcpTransport,
  resolveSavedAgyAcpCommand,
} from './agent-adapter-agy-saved-launch.js';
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
  promptCapabilities?: AcpPromptCapabilities;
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
    const { context, previous, audit, hostSessionId } = recovery;
    try {
      signal.throwIfAborted();
      await prepareAgyAcpResume(
        context,
        {
          userId: audit.userId,
          threadId: audit.threadId,
          hostSessionId,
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
  const client = createSavedAgyAcpClient(installed, boot, { antigravity, env }, signal);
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
      options.nativeFileAccount ||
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
    if (options.contentBlocks?.some((block) => block.type !== 'text' && block.type !== 'image'))
      throw new HostProviderLaunchRejected('AGY ACP 仅支持文本和图片输入，本次请求未送出。');
    if (scope.resumeNativeSessionId && scope.resumePolicy !== 'fail') return;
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
        const active = AbortSignal.any([signal, activation]);
        const images = await readAcpImageBlocks(
          options.contentBlocks,
          { image: true },
          active,
          options.uploadDir,
          options.resolveTrustedImagePath,
        );
        await options.beforeProviderLaunch?.({
          v: 1,
          message: { body: input.prompt },
          nativeInstructions: [
            { body: launch.scope.instructions, injectionDecision: 'antigravity_native_system_append' },
          ],
          runtime: { provider: 'google', carrier: 'acp', protocol: 'acp', model },
          tools: { finalSurface: 'unknown' },
          providerNativeVisibility: 'unknown',
        });
        const binding = launch.binding;
        if (!binding || scope.nativeSessionId !== binding.cliSessionId) throw new Error('AGY conversation changed');
        const isActive = () => launches.get(key) === launch && launch.onPermission === handler && !active.aborted;
        const handler = currentSavedAgyPermission({ launch, binding, options, active, isActive });
        return (async function* () {
          launch.onPermission = handler;
          try {
            yield* await acp.prompt(
              { hostSessionId: key, prompt: input.prompt },
              active,
              undefined,
              withAcpImages(input.prompt, images),
            );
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

const stdioActivations = new WeakMap<
  AbortSignal,
  Map<
    string,
    {
      launch: Launch;
      writer?: Promise<AgentAdapterProcess>;
      released?: boolean;
    }
  >
>();

export const grantSavedAgyStdio: AgentAdapterRuntimeGrant = (request) => {
  const { hostSession: scope, activationSignal: activation, action, catId } = request;
  if (!scope || !catId || activation.aborted) return;
  const key = JSON.stringify([request.pluginInstanceId, catId, scope.sessionId]);
  let launches = stdioActivations.get(activation);
  if (action === 'release') {
    const record = launches?.get(key);
    if (record) {
      record.released = true;
      if (!record.writer) launches?.delete(key);
    }
    return;
  }
  if (action !== 'openSession' && action !== 'startTurn') return;
  const options = scope.hostOptions;
  const saved = options?.registeredAcpLaunch;
  const model = options?.executionPreferences?.model ?? scope.model;
  if (
    !saved?.agyProfile ||
    !options ||
    !model ||
    saved.agyProfile.model !== model ||
    !isAbsolute(scope.cwd) ||
    scope.executionAccount?.authType !== 'oauth' ||
    options.nativeFileAccount ||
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
  if (options.contentBlocks?.some((block) => block.type !== 'text' && block.type !== 'image'))
    throw new HostProviderLaunchRejected('AGY ACP 仅支持文本和图片输入，本次请求未送出。');
  if (scope.resumeNativeSessionId && scope.resumePolicy !== 'fail') return;
  if (!launches) {
    launches = new Map();
    stdioActivations.set(activation, launches);
  }
  const previous = launches.get(key);
  if (
    action === 'startTurn' &&
    (!previous ||
      previous.released ||
      !previous.launch.binding ||
      previous.launch.binding.cliSessionId !== scope.nativeSessionId ||
      previous.launch.scope.cwd !== scope.cwd ||
      previous.launch.model !== model ||
      !isDeepStrictEqual(previous.launch.saved, saved) ||
      !isDeepStrictEqual(previous.launch.scope.hostOptions?.requiredTools, options.requiredTools))
  )
    return;
  const record = action === 'startTurn' ? previous! : { launch: { catId, scope, saved, model } };
  const { launch } = record;
  const expectedId = action === 'startTurn' ? scope.nativeSessionId : scope.resumeNativeSessionId;
  let prepared: Promise<Awaited<ReturnType<typeof prepareSavedCarrier>>> | undefined;
  let sessionPlan: Awaited<ReturnType<typeof prepareAgyAcpSession>> | undefined;
  let workspaceTools: readonly string[] = [];
  let authorization: { token: symbol; life: AbortController } | undefined;
  const active = (signal: AbortSignal) => AbortSignal.any([signal, activation]);

  return {
    async openProcess(input, signal) {
      const current = active(signal);
      current.throwIfAborted();
      if (input.hostSessionId !== scope.sessionId || input.args.length || prepared || launches.get(key)?.writer)
        throw new Error('AGY ACP process launch is outside the Host grant');
      launches.set(key, record);
      prepared = prepareSavedCarrier(launch, expectedId, current);
      const writer: Promise<AgentAdapterProcess> = prepared.then(async ({ installed, boot, env, antigravity }) => {
        const child = await openResidentAgyProcess(
          { command: installed, args: ['acp'], cwd: boot(), env },
          antigravity.profileHome,
          boot,
          current,
        );
        const settled = () => {
          if (record.writer === writer) record.writer = undefined;
          if (record.released && launches.get(key) === record) launches.delete(key);
        };
        return {
          ...child,
          exit: (async function* () {
            for await (const status of child.exit) {
              settled();
              yield status;
            }
          })(),
          async terminate() {
            await child.terminate();
            settled();
          },
        };
      });
      record.writer = writer;
      return writer.catch((error) => {
        if (record.writer === writer) record.writer = undefined;
        if (launches.get(key) === record && !launch.binding) launches.delete(key);
        throw error;
      });
    },
    acpStdio: {
      async plan(input, signal) {
        if (input.hostSessionId !== scope.sessionId || !prepared || !record.writer || sessionPlan)
          throw new Error('AGY ACP session plan is outside the Host grant');
        const { antigravity, cwd } = await prepared;
        active(signal).throwIfAborted();
        workspaceTools = launch.fileMode ? (options.requiredTools?.length ? options.requiredTools : fileTools) : [];
        sessionPlan = await prepareAgyAcpSession({
          config: antigravity,
          catId,
          model,
          cwd,
          capabilities: input.capabilities,
          options: {
            ...options,
            sessionId: expectedId,
            nativeSessionBinding: launch.binding ?? options.nativeSessionBinding,
            toolExecutionPolicy: workspaceTools.length ? undefined : { mode: 'read_only', replayDeniedToolNames: [] },
          },
        });
        active(signal).throwIfAborted();
        if (sessionPlan.body.trimEnd() !== launch.scope.instructions.trimEnd())
          throw new Error('AGY ACP role changed before session open');
        launch.promptCapabilities = input.capabilities?.promptCapabilities;
        return {
          cwd,
          model,
          resume: sessionPlan.resume,
          meta: { antigravity: { ...sessionPlan.meta.antigravity, enabledTools: [...workspaceTools] } },
        };
      },
      async bind(input, signal) {
        active(signal).throwIfAborted();
        if (
          input.hostSessionId !== scope.sessionId ||
          !sessionPlan ||
          !record.writer ||
          !nativeId.test(input.nativeSessionId) ||
          (expectedId && input.nativeSessionId !== expectedId)
        )
          throw new Error('AGY ACP native binding is outside the Host grant');
        if (action === 'openSession' && launch.binding) throw new Error('AGY ACP already bound');
        if (launch.binding && launch.binding.cliSessionId !== input.nativeSessionId)
          throw new Error('AGY ACP native binding changed');
        launch.binding = {
          ...sessionPlan.binding,
          cliSessionId: input.nativeSessionId,
          agentName: workspaceTools.length ? sessionPlan.binding.agentName : `cat-cafe-host-${catId}-readonly`,
        };
        scope.recordNativeBinding?.(launch.legacyBinding ?? launch.binding);
      },
      ...(action === 'startTurn'
        ? {
            async authorize(input, signal) {
              const current = active(signal);
              const binding = launch.binding;
              if (
                input.hostSessionId !== scope.sessionId ||
                input.prompt !== scope.prompt ||
                input.nativeSessionId !== expectedId ||
                binding?.cliSessionId !== expectedId ||
                !binding ||
                !record.writer ||
                launch.fileMode !== (await workspaceFileMode(saved, options, await realpath(scope.cwd)))
              )
                throw new Error('AGY ACP turn no longer matches the saved member');
              const images = await readAcpImageBlocks(
                options.contentBlocks,
                launch.promptCapabilities,
                current,
                options.uploadDir,
                options.resolveTrustedImagePath,
              );
              await options.beforeProviderLaunch?.({
                v: 1,
                message: { body: input.prompt },
                nativeInstructions: [
                  { body: launch.scope.instructions, injectionDecision: 'antigravity_native_system_append' },
                ],
                runtime: { provider: 'google', carrier: 'acp', protocol: 'acp', model },
                tools: { finalSurface: 'unknown' },
                providerNativeVisibility: 'unknown',
              });
              current.throwIfAborted();
              const life = new AbortController();
              const token = Symbol();
              authorization?.life.abort();
              authorization = { token, life };
              launch.permissionToken = token;
              return images;
            },
            async permission({ requestId, params }, signal) {
              const granted = authorization;
              const current = active(granted ? AbortSignal.any([signal, granted.life.signal]) : signal);
              const binding = launch.binding;
              const isActive = () =>
                !!granted &&
                !current.aborted &&
                !record.released &&
                launches.get(key) === record &&
                launch.permissionToken === granted.token;
              const handler =
                binding && isActive()
                  ? currentSavedAgyPermission({ launch, binding, options, active: current, isActive })
                  : denyAgyAcpPermission;
              const result = await new Promise<{ outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }>(
                (resolve) => {
                  const done = (result: Parameters<Parameters<AcpPermissionHandler>[1]>[0]) =>
                    resolve(
                      'optionId' in result
                        ? { outcome: 'selected', optionId: result.optionId }
                        : { outcome: 'cancelled' },
                    );
                  void Promise.resolve(
                    handler({ jsonrpc: '2.0', id: requestId, method: 'session/request_permission', params }, done, {
                      signal: current,
                    }),
                  ).then(
                    () => resolve({ outcome: 'cancelled' }),
                    () => resolve({ outcome: 'cancelled' }),
                  );
                },
              );
              return result;
            },
            async finish() {
              authorization?.life.abort();
              if (launch.permissionToken === authorization?.token) launch.permissionToken = undefined;
            },
          }
        : {}),
    },
  };
};
