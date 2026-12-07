import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import { resolveByAccountRef } from '../../../../config/account-resolver.js';
import { getRegisteredAcpConfig } from '../../../../config/cat-config-loader.js';
import { resolveCliCommand } from '../../../../utils/cli-resolve.js';
import { pathsEqual } from '../../../../utils/project-path.js';
import { readAcpImageBlocks, withAcpImages } from '../../../cats/services/agents/providers/acp/acp-image-input.js';
import { materializeSessionMcpServers } from '../../../cats/services/agents/providers/acp/acp-session-env.js';
import { captureAcpMcpSources } from '../../../cats/services/agents/providers/acp/configuration/acp-mcp-source.js';
import { prepareOpenCodeAcpSpawnConfig } from '../../../cats/services/agents/providers/opencode-acp-spawn-config.js';
import { scopeOpenCodeHistory } from '../../../cats/services/session/import/OpenCodeLocalSessionReader.js';
import type { AgentAdapterRuntimeGrant } from '../agent-adapter-access.js';
import { matchesRuntimeOfficialAgentProvider, openCodeAdapterRef } from '../agent-adapter-official-clients.js';
import {
  bindActiveAcpFork,
  createTappedAcpClient,
  handleStandardAcpPermission,
} from './agent-adapter-acp-client-helpers.js';
import { createAgentAdapterAcpRuntime, currentAcpMcpServers } from './agent-adapter-acp-runtime.js';
import { openCodeNativeId } from './opencode-run-json-execution.js';

type Request = Parameters<AgentAdapterRuntimeGrant>[0];
type Scope = NonNullable<Request['hostSession']>;
type Options = NonNullable<Scope['hostOptions']>;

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

    const client = createTappedAcpClient(
      {
        command,
        args: ['acp'],
        cwd: launch.workspace,
        preparedEnv,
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

export function grantOpenCodeNativeControl(catId: string, pluginInstanceId: string, activation: AbortSignal) {
  const lookup = (sessionId: string) =>
    activations.get(activation)?.launches.get(JSON.stringify([pluginInstanceId, catId, sessionId]));
  return {
    requestNativeFork: bindActiveAcpFork(
      activation,
      'opencode_acp',
      (sessionId, boundary) => {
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
          role?.clientId === 'opencode' &&
          role.carrier === 'acp' &&
          (role.accountRef === undefined || role.accountRef === launch.accountRef)
        )
          return launch;
      },
      (id) => openCodeNativeId.test(id),
    ),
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
        const effectivePrompt =
          !launch.sentIdentity && launch.role.trim()
            ? `${launch.role.trim()}\n\n${input.prompt}`
            : options.systemPrompt?.trim()
              ? `${options.systemPrompt.trim()}\n\n${input.prompt}`
              : input.prompt;
        launch.sentIdentity = true;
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
          launch.turn = {
            options: { ...options, executionAccount: scope.executionAccount },
            signal: active,
            cancelTurn: () => turnAbort.abort('provider_cancelled'),
          };
          try {
            yield* await runtime.prompt({ hostSessionId: key, prompt: effectivePrompt }, active, refresh);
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
