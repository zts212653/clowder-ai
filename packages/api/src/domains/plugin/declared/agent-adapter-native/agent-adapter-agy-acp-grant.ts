import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { NativeSessionBinding } from '@cat-cafe/shared';
import type { AcpPermissionHandler } from '@clowder-ai/agent-access/runtime/acp/AcpClient';
import type { AgentAdapterProcess } from '@clowder-ai/agent-contract';
import { getRegisteredAcpConfig } from '../../../../config/cat-config-loader.js';
import { resolveAcpBootstrapCwd } from '../../../cats/services/agents/providers/acp/acp-bootstrap-cwd.js';
import {
  createAgyAcpPermissionHandler,
  denyAgyAcpPermission,
} from '../../../cats/services/agents/providers/acp/agy/agy-acp-permission.js';
import { prepareAgyAcpProfile } from '../../../cats/services/agents/providers/acp/agy/agy-acp-profile.js';
import { prepareAgyAcpSession } from '../../../cats/services/agents/providers/acp/agy/agy-acp-session.js';
import { prepareAgyAcpResume } from '../../../cats/services/agents/providers/acp/agy/agy-acp-session-recovery.js';
import { createAcpPermissionHandler } from '../../../cats/services/agents/providers/acp/permissions/acp-permission-interaction.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import type { AgentServiceOptions } from '../../../cats/services/types.js';
import type { AgentAdapterSessionScope } from '../agent-adapter/agent-adapter-v1-session-provider.js';
import { agyAdapter, matchesOfficialSavedAgyAcpSource } from '../agent-adapter-official-clients.js';
import type { AgentAdapterV1Grant, ResolveAgentAdapterV1Grant } from '../agent-adapter-v1-access.js';
import { openResidentAgyProcess } from './agent-adapter-agy-resident-launcher.js';
import { isSavedAgyAcpTransport, resolveSavedAgyAcpCommand } from './agent-adapter-agy-saved-launch.js';
import { readSavedAgyRecovery, SavedAgyResumeUnavailable } from './agent-adapter-agy-saved-recovery.js';

type Saved = NonNullable<AgentServiceOptions['registeredAcpLaunch']>;
type Launch = {
  catId: string;
  scope: AgentAdapterSessionScope;
  saved: Saved;
  model: string;
  binding?: NativeSessionBinding;
  legacyBinding?: NativeSessionBinding;
  fileMode?: 'auto' | 'ask_user';
  permissionToken?: symbol;
};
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
    mcpServers: [],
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

export const resolveSavedAgyAcpV1Grant: ResolveAgentAdapterV1Grant = ({ instance, packageRecord }, declaration) => {
  if (
    process.platform !== 'win32' ||
    instance.pluginId !== agyAdapter.pluginId ||
    packageRecord.pluginId !== agyAdapter.pluginId ||
    packageRecord.packageDigest !== instance.packageDigest ||
    declaration.id !== agyAdapter.contributionId ||
    !matchesOfficialSavedAgyAcpSource(packageRecord.provenance, instance.packageDigest)
  )
    return;

  return {
    requireExactSavedResume: true,
    nativeRuntime: (request) => grantSavedAgyStdio(request, instance.pluginInstanceId),
  };
};

function grantSavedAgyStdio(
  request: Parameters<AgentAdapterV1Grant>[0],
  pluginInstanceId: string,
): ReturnType<AgentAdapterV1Grant> {
  const { hostSession: scope, lifetime: activation, action, catId } = request;
  if (process.platform !== 'win32' || !scope || !catId || activation.aborted) return;
  const key = JSON.stringify([pluginInstanceId, catId, scope.sessionId]);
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
    (scope.resumeNativeSessionId && scope.resumePolicy !== 'fail') ||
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
  )
    return;
  if (options.contentBlocks?.some((block) => block.type !== 'text'))
    throw new HostProviderLaunchRejected('AGY ACP 仅支持文本输入，本次请求未送出。');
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
  const record = action === 'startTurn' && previous ? previous : { launch: { catId, scope, saved, model } };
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
}
