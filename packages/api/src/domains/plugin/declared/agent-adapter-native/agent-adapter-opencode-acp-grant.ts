import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { catRegistry, type SessionRecord } from '@cat-cafe/shared';
import type { AgentAdapterControlObserver } from '@clowder-ai/agent-contract';
import { resolveByAccountRef } from '../../../../config/account-resolver.js';
import { getRegisteredAcpConfig } from '../../../../config/cat-config-loader.js';
import { resolveCliCommand } from '../../../../utils/cli-resolve.js';
import { pathsEqual } from '../../../../utils/project-path.js';
import { readAcpImageBlocks, withAcpImages } from '../../../cats/services/agents/providers/acp/acp-image-input.js';
import {
  currentAcpMcpServers,
  materializeSessionMcpServers,
} from '../../../cats/services/agents/providers/acp/acp-session-env.js';
import { captureAcpMcpSources } from '../../../cats/services/agents/providers/acp/configuration/acp-mcp-source.js';
import { prepareOpenCodeAcpSpawnConfig } from '../../../cats/services/agents/providers/opencode-acp-spawn-config.js';
import { ExecutionAdmissionConflict } from '../../../cats/services/agents/registry/AgentServiceUnavailableError.js';
import { scopeOpenCodeHistory } from '../../../cats/services/session/import/OpenCodeLocalSessionReader.js';
import type { AgentService, ProviderCompactionObservation } from '../../../cats/services/types.js';
import type { ResolveAgentAdapterV2Transport } from '../agent-adapter/agent-adapter-access.js';
import type { AgentAdapterRuntimeGrant } from '../agent-adapter-access.js';
import { matchesRuntimeOfficialAgentProvider, openCodeAdapterRef } from '../agent-adapter-official-clients.js';
import {
  bindActiveAcpFork,
  createTappedAcpClient,
  handleStandardAcpPermission,
} from './agent-adapter-acp-client-helpers.js';
import { createAgentAdapterAcpRuntime } from '../agent-adapter/agent-adapter-acp-runtime.js';
import { openCodeNativeId } from './opencode-run-json-execution.js';

type Request = Parameters<AgentAdapterRuntimeGrant>[0];
type Scope = NonNullable<Request['hostSession']>;
type Options = NonNullable<Scope['hostOptions']>;
type Compact = NonNullable<AgentService['requestNativeCompaction']>;

interface OpenCodeAcpLaunch {
  projectRoot: string;
  workspace: string;
  role: string;
  model: string;
  owner: string;
  thread: string;
  catId: string;
  accountRef: string | null;
  id?: string;
  fork?: (signal: AbortSignal) => Promise<string>;
  compact?: (
    signal: AbortSignal,
    observe: AgentAdapterControlObserver,
    onObserved?: Parameters<Compact>[0]['onObserved'],
  ) => Promise<ProviderCompactionObservation>;
  compacting?: boolean;
  sentIdentity: boolean;
  onFailure?: (detail: { code?: string; message: string }) => void;
  turn?: { options: Options; signal: AbortSignal; cancelTurn(): void };
}

const activations = new WeakMap<
  AbortSignal,
  { launches: Map<string, OpenCodeAcpLaunch>; runtime: ReturnType<typeof createAgentAdapterAcpRuntime> }
>();

function openCodeAcpState(activation: AbortSignal) {
  const existing = activations.get(activation);
  if (existing) return existing;
  const launches = new Map<string, OpenCodeAcpLaunch>();
  const runtime = createAgentAdapterAcpRuntime(async ({ hostSessionId, resumeNativeSessionId }, signal) => {
    const launch = launches.get(hostSessionId);
    if (!launch) throw new Error('OpenCode ACP session is unavailable');
    const command = resolveCliCommand('opencode');
    if (!command) throw new Error('OpenCode executable is unavailable');

    const turnOptions = launch.turn?.options;
    const catConfig = catRegistry.tryGet(launch.catId)?.config;
    const account =
      turnOptions?.executionAccount && !turnOptions.executionPreferences?.nativeAuthentication
        ? resolveByAccountRef(launch.projectRoot, turnOptions.executionAccount.accountRef)
        : null;
    const spawnConfig = await prepareOpenCodeAcpSpawnConfig({
      projectRoot: launch.projectRoot,
      profileId: launch.catId,
      clientId: 'opencode',
      providerName: catConfig?.provider,
      defaultModel: launch.model || catConfig?.defaultModel,
      account: account?.syntheticNative ? null : account,
    });
    const acpConfig = getRegisteredAcpConfig(launch.catId, launch.projectRoot, { persistMigrations: false });
    const baseMcp =
      currentAcpMcpServers(turnOptions) ??
      (await captureAcpMcpSources({
        projectRoot: launch.projectRoot,
        catId: launch.catId,
        mcpSupport: catConfig?.mcpSupport !== false,
        mcpWhitelist: acpConfig?.mcpWhitelist ?? [],
        userProjectRoot: launch.workspace,
      }));
    const mcpServers = await materializeSessionMcpServers(baseMcp, turnOptions?.callbackEnv, false);

    const env = Object.fromEntries(
      ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR', 'SystemDrive', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']
        .filter((key) => process.env[key])
        .map((key) => [key, process.env[key]!]),
    );
    const preparedEnv: Record<string, string> = {
      ...env,
      HOME: homedir(),
      USERPROFILE: homedir(),
      ...(spawnConfig?.env ?? {}),
      ...(turnOptions?.accountEnv ?? {}),
    };

    let advertisedCompactId: string | undefined;
    const client = createTappedAcpClient(
      {
        command,
        args: ['acp'],
        cwd: launch.workspace,
        preparedEnv,
        onSessionCommands(id, commands) {
          if (!launch.id || launch.id === id) advertisedCompactId = commands.includes('compact') ? id : undefined;
        },
        permissionHandler(request, respond) {
          void handleStandardAcpPermission(
            request.params,
            launch.turn
              ? {
                  sessionId: launch.id,
                  signal: launch.turn.signal,
                  options: launch.turn.options,
                  providerId: 'opencode',
                  askUserTitle: 'OpenCode 请求执行操作',
                }
              : undefined,
            respond,
          );
        },
      },
      () => launch.onFailure,
    );

    const promptStream = client.promptStream.bind(client);
    client.promptStream = async function* (id, prompt, ...request) {
      const selected = launch.turn?.options;
      const images = await readAcpImageBlocks(
        selected?.contentBlocks,
        client.promptCapabilities,
        launch.turn?.signal,
        selected?.uploadDir,
        selected?.resolveTrustedImagePath,
      );
      return yield* promptStream(id, typeof prompt === 'string' ? withAcpImages(prompt, images) : prompt, ...request);
    };
    return {
      client,
      cwd: launch.workspace,
      mcpServers: baseMcp,
      async openSession() {
        await client.initialize();
        signal.throwIfAborted();
        const result = resumeNativeSessionId
          ? await client.loadSession(resumeNativeSessionId, launch.workspace, mcpServers)
          : await client.newSession(launch.workspace, mcpServers);
        const id = result.sessionId || resumeNativeSessionId;
        if (!id || (resumeNativeSessionId && resumeNativeSessionId !== id)) {
          throw new Error('OpenCode ACP session unavailable');
        }
        const targetModel = spawnConfig?.runtimeConfigSummary.model ?? launch.model;
        if (targetModel && Array.isArray(result.configOptions)) {
          const modelOpt = (result.configOptions as Array<{ id?: string; category?: string }>).find(
            (opt) => opt.id === 'model' || opt.category === 'model',
          );
          if (modelOpt?.id) {
            await client.setSessionConfigOption(id, modelOpt.id, targetModel).catch(() => {});
          }
        }
        launch.id = id;
        launch.fork = client.agentCapabilities?.sessionCapabilities?.fork
          ? (signal) => {
              if (!client.isSafeForSingleFlightReuse) throw new Error('OpenCode ACP session is unavailable');
              return client.forkNativeSession({ sessionId: id, cwd: launch.workspace, mcpServers: [] }, signal);
            }
          : undefined;
        launch.compact = async (active, observe, onObserved) => {
          if (advertisedCompactId !== id || launch.turn || launch.compacting || !client.isSafeForSingleFlightReuse)
            throw new ExecutionAdmissionConflict('OpenCode ACP compaction is unavailable');
          active.throwIfAborted();
          const cancel = () => client.cancelSession(id, true);
          launch.compacting = true;
          active.addEventListener('abort', cancel, { once: true });
          try {
            let observed: ProviderCompactionObservation | undefined;
            for await (const { sessionId, update } of promptStream(id, '/compact')) {
              active.throwIfAborted();
              if (observed || sessionId !== id || update?.sessionUpdate !== 'session_info_update') continue;
              const meta = update._meta as Record<string, unknown> | undefined;
              if (meta?.['opencode/child-session']) continue;
              const marker = meta?.['opencode/compaction'] as Record<string, unknown> | undefined;
              const messageId = marker?.messageId;
              if (marker?.reason !== 'manual' || typeof messageId !== 'string' || !/^[\w-]{1,128}$/.test(messageId))
                continue;
              const status = marker.status;
              if (status !== 'started' && status !== 'failed' && status !== 'completed') continue;
              if ((await observe({ messageId, status })) !== true || status !== 'completed') continue;
              active.throwIfAborted();
              const eventId = `opencode_acp:${id}:${messageId}`;
              observed = { eventId, runtimeSessionId: id, evidenceRef: `opencode/acp/${id}/${messageId}` };
              await onObserved?.(observed);
            }
            active.throwIfAborted();
            if (!observed) throw new Error('OpenCode ACP compaction did not complete');
            return observed;
          } finally {
            active.removeEventListener('abort', cancel);
            launch.compacting = false;
          }
        };
        return { sessionId: id };
      },
    };
  }, activation);

  activation.addEventListener(
    'abort',
    () => {
      launches.clear();
    },
    { once: true },
  );
  const state = { launches, runtime };
  activations.set(activation, state);
  return state;
}

export function grantOpenCodeNativeControl(
  catId: string,
  pluginInstanceId: string,
  activation: AbortSignal,
  invokeWorker: Parameters<ResolveAgentAdapterV2Transport>[2],
) {
  const lookup = (sessionId: string) =>
    activations.get(activation)?.launches.get(JSON.stringify([pluginInstanceId, catId, sessionId]));
  const readLaunch = (sessionId: string, boundary: NonNullable<SessionRecord['hostExecutionBoundary']>) => {
    if (
      boundary.clientId !== 'opencode' ||
      !['acp', 'undeclared'].includes(boundary.carrier) ||
      !matchesRuntimeOfficialAgentProvider(boundary.implementationKey, openCodeAdapterRef)
    )
      return;
    const launch = lookup(sessionId);
    const role = catRegistry.tryGet(catId)?.config;
    if (
      launch &&
      !launch.turn &&
      !launch.compacting &&
      role?.clientId === 'opencode' &&
      role.carrier === 'acp' &&
      (role.accountRef === undefined || role.accountRef === launch.accountRef)
    )
      return launch;
  };
  const requestNativeCompaction: Compact = async ({ sessionId, timeoutMs, onObserved, scope }) => {
    const boundary = scope?.source.hostExecutionBoundary;
    const cwd = scope?.source.workingDirectory;
    if (!scope || !boundary || !cwd) throw new ExecutionAdmissionConflict('OpenCode ACP compaction is unavailable');
    const current = () => readLaunch(scope.source.durableSessionId, boundary);
    const launch = current();
    const compact = launch?.compact;
    if (
      !launch ||
      !compact ||
      launch.id !== sessionId ||
      launch.owner !== scope.userId ||
      launch.thread !== scope.source.threadId ||
      launch.accountRef !== boundary.accountRef ||
      !pathsEqual(launch.projectRoot, boundary.projectRoot)
    )
      throw new ExecutionAdmissionConflict('OpenCode ACP compaction is unavailable');
    const workspaces = await Promise.all([cwd, boundary.workspaceRoot].map((path) => realpath(path)));
    if (current() !== launch || !workspaces.every((workspace) => pathsEqual(workspace, launch.workspace)))
      throw new ExecutionAdmissionConflict('OpenCode ACP compaction is unavailable');

    const control = new AbortController();
    const active = AbortSignal.any([activation, AbortSignal.timeout(timeoutMs), control.signal]);
    let dispatched: ReturnType<typeof compact> | undefined;
    try {
      await invokeWorker('compact', { sessionId }, active, {
        executeControl(requested, observe) {
          if (dispatched || !observe || current() !== launch)
            throw new ExecutionAdmissionConflict('OpenCode ACP compaction is unavailable');
          dispatched = compact(AbortSignal.any([active, requested]), observe, onObserved);
          void dispatched.catch(() => {});
          return dispatched;
        },
      });
      if (!dispatched) throw new Error('OpenCode ACP compaction was not dispatched');
      const result = await dispatched;
      active.throwIfAborted();
      return result;
    } finally {
      control.abort();
      await dispatched?.catch(() => {});
    }
  };
  return {
    requestNativeCompaction,
    requestNativeFork: bindActiveAcpFork(activation, 'opencode_acp', readLaunch, (id) => openCodeNativeId.test(id)),
  };
}

export function grantOpenCodeLocalSessions(catId: string, scope: Parameters<typeof scopeOpenCodeHistory>[0]) {
  if (catRegistry.tryGet(catId)?.config.clientId === 'opencode') return scopeOpenCodeHistory(scope);
}

/** Standard OpenCode ACP grant (`clientId === 'opencode' && carrier === 'acp'`). */
export const grantAgentAdapterOpenCodeAcp: AgentAdapterRuntimeGrant = (request) => {
  const { activationSignal: activation, action, catId, hostSession: scope } = request;
  if (!scope || !catId || activation.aborted) return;
  const key = JSON.stringify([request.pluginInstanceId, catId, scope.sessionId]);
  const previous = activations.get(activation)?.launches.get(key);
  const options = scope.hostOptions;
  const audit = options?.auditContext;
  const projectRoot = options?.executionAccountProjectRoot;
  const prefs = options?.executionPreferences;
  const model = (prefs?.model ?? scope.model ?? '').trim();
  const isOpenCodeAcp = prefs?.clientId === 'opencode' && (!prefs.carrier || prefs.carrier === 'acp');
  if (action === 'openSession' ? !isOpenCodeAcp : !previous) return;
  if (
    action !== 'release' &&
    action !== 'cancel' &&
    (!isOpenCodeAcp ||
      !audit ||
      !projectRoot ||
      !isAbsolute(projectRoot) ||
      !isAbsolute(scope.cwd) ||
      options?.boundedWatcher ||
      options?.liveCompanion ||
      options?.pluginNativeLaunch ||
      options?.contentBlocks?.some((block) => block.type !== 'text' && block.type !== 'image'))
  )
    return {};

  const { launches, runtime } = openCodeAcpState(activation);
  return {
    acp: {
      async open(input, signal) {
        if (
          action !== 'openSession' ||
          !audit ||
          !projectRoot ||
          input.startup ||
          input.hostSessionId !== scope.sessionId ||
          input.resumeNativeSessionId !== scope.resumeNativeSessionId ||
          launches.has(key)
        )
          return { ok: false as const, code: 'failed' as const };
        if (getRegisteredAcpConfig(catId, projectRoot, { persistMigrations: false })?.transport === 'httpstream')
          return { ok: false as const, code: 'failed' as const, reason: 'unsupported_transport' };
        const resume = input.resumeNativeSessionId;
        const active = AbortSignal.any([signal, activation]);
        active.throwIfAborted();
        const workspace = await realpath(scope.cwd);
        const launch: OpenCodeAcpLaunch = {
          projectRoot,
          workspace,
          role: scope.instructions,
          model,
          owner: audit.userId,
          thread: audit.threadId,
          catId,
          accountRef: scope.executionAccount?.accountRef ?? null,
          sentIdentity: Boolean(resume),
          turn: options
            ? {
                options: { ...options, executionAccount: scope.executionAccount },
                signal: active,
                cancelTurn: () => {},
              }
            : undefined,
        };
        launches.set(key, launch);
        let opened = false;
        try {
          const result = await runtime.open({ ...input, hostSessionId: key }, active);
          if (!result.ok) return result;
          opened = true;
          return result;
        } finally {
          if (!opened) {
            launches.delete(key);
            await runtime.release(key);
          } else {
            launch.turn = undefined;
          }
        }
      },
      async prompt(input, signal) {
        const launch = launches.get(key);
        if (
          action !== 'startTurn' ||
          !launch ||
          !options ||
          !audit ||
          !projectRoot ||
          !launch.id ||
          launch.id !== scope.nativeSessionId ||
          input.hostSessionId !== scope.sessionId ||
          input.prompt !== scope.prompt ||
          launch.owner !== audit.userId ||
          launch.thread !== audit.threadId ||
          launch.projectRoot !== projectRoot ||
          !pathsEqual(await realpath(scope.cwd), launch.workspace)
        )
          throw new Error('OpenCode ACP turn does not match the approved session');
        const turnAbort = new AbortController();
        const active = AbortSignal.any([activation, signal, turnAbort.signal]);
        const context = [!launch.sentIdentity && launch.role.trim(), options.systemPrompt?.trim()].filter(Boolean);
        const effectivePrompt = [...context, input.prompt].join('\n\n');
        await options.beforeProviderLaunch?.({
          v: 1,
          message: { body: effectivePrompt },
          nativeInstructions: [],
          runtime: {
            provider: 'opencode',
            carrier: 'acp',
            protocol: 'acp',
            ...(launch.model ? { model: launch.model } : {}),
          },
          tools: { finalSurface: 'unknown' },
          providerNativeVisibility: 'unknown',
        });
        launch.onFailure = scope.recordNativeExitDetail;
        const mcpServers = currentAcpMcpServers(options);
        const refresh = mcpServers ? { nativeSessionId: launch.id, mcpServers } : undefined;
        return (async function* () {
          if (launch.compacting) throw new ExecutionAdmissionConflict('OpenCode ACP session is compacting');
          launch.turn = {
            options: { ...options, executionAccount: scope.executionAccount },
            signal: active,
            cancelTurn: () => turnAbort.abort('provider_cancelled'),
          };
          try {
            active.throwIfAborted();
            const frames = await runtime.prompt({ hostSessionId: key, prompt: effectivePrompt }, active, refresh);
            launch.sentIdentity = true;
            yield* frames;
          } finally {
            turnAbort.abort('turn_ended');
            launch.turn = undefined;
          }
        })();
      },
      async cancel(id) {
        if (action !== 'cancel' || id !== scope.sessionId) return false;
        launches.get(key)?.turn?.cancelTurn();
        return runtime.cancel(key);
      },
      async release(id) {
        if (action !== 'release' || id !== scope.sessionId) return;
        launches.delete(key);
        await runtime.release(key);
      },
    },
  };
};
