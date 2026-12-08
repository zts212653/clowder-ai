import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import { getRegisteredAcpConfig } from '../../../../config/cat-config-loader.js';
import { resolveCliCommand } from '../../../../utils/cli-resolve.js';
import { pathsEqual } from '../../../../utils/project-path.js';
import type { AcpClient } from '../../../cats/services/agents/providers/acp/AcpClient.js';
import { readAcpImageBlocks, withAcpImages } from '../../../cats/services/agents/providers/acp/acp-image-input.js';
import {
  currentAcpMcpServers,
  materializeSessionMcpServers,
} from '../../../cats/services/agents/providers/acp/acp-session-env.js';
import { captureAcpMcpSources } from '../../../cats/services/agents/providers/acp/configuration/acp-mcp-source.js';
import { buildApiKeyEnv } from '../../../cats/services/agents/providers/kimi-config.js';
import { kimiForkMcpIsEmpty } from '../../../cats/services/agents/providers/kimi-mcp-surface.js';
import type { AgentService } from '../../../cats/services/types.js';
import type { AgentAdapterRuntimeGrant } from '../agent-adapter-access.js';
import { kimiAdapterRef, matchesRuntimeOfficialAgentProvider } from '../agent-adapter-official-clients.js';
import { createTappedAcpClient, handleStandardAcpPermission } from './agent-adapter-acp-client-helpers.js';
import { createAgentAdapterAcpRuntime } from '../agent-adapter/agent-adapter-acp-runtime.js';
import { resolveKimiEffortLevel } from './kimi/kimi-effort.js';
import {
  prepareKimiAdapterAcpAccount,
  prepareKimiStandardAcpHome,
  resolveKimiAdapterAccount,
} from './kimi-adapter-account.js';

type Request = Parameters<AgentAdapterRuntimeGrant>[0];
type Scope = NonNullable<Request['hostSession']>;
type Options = NonNullable<Scope['hostOptions']>;

const nativeIdPattern = /^(?:session_)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

interface StandardAcpLaunch {
  catId: string;
  root: string;
  projectRoot: string;
  workspace: string;
  role: string;
  accountRevision: string;
  accountRef: string | null;
  model: string;
  owner: string;
  thread: string;
  durableSessionId?: string;
  id?: string;
  nativeForkClient?: ReturnType<typeof createTappedAcpClient>;
  sentIdentity: boolean;
  turn?: { options: Options; signal: AbortSignal; cancelTurn(): void };
}

const standardActivations = new WeakMap<
  AbortSignal,
  { launches: Map<string, StandardAcpLaunch>; runtime: ReturnType<typeof createAgentAdapterAcpRuntime> }
>();

function standardKimiAcpState(activation: AbortSignal) {
  const existing = standardActivations.get(activation);
  if (existing) return existing;
  const launches = new Map<string, StandardAcpLaunch>();
  const runtime = createAgentAdapterAcpRuntime(async ({ hostSessionId, resumeNativeSessionId }, signal) => {
    const launch = launches.get(hostSessionId);
    if (!launch) throw new Error('Kimi ACP session is unavailable');
    launch.nativeForkClient = undefined;
    const turnOptions = launch.turn?.options;
    const accountSnap =
      turnOptions?.executionAccount && !turnOptions.executionPreferences?.nativeAuthentication
        ? turnOptions.executionAccount
        : undefined;
    const current = await resolveKimiAdapterAccount(launch.projectRoot, accountSnap, launch.model);
    if (current.revision !== launch.accountRevision) throw new Error('Kimi account has changed');
    const command = resolveCliCommand('kimi');
    if (!command) throw new Error('Kimi executable is unavailable');

    await prepareKimiAdapterAcpAccount(launch.root, launch.model, current);

    const catConfig = turnOptions?.auditContext?.catId
      ? catRegistry.tryGet(turnOptions.auditContext.catId)?.config
      : undefined;
    const acpConfig = turnOptions?.auditContext?.catId
      ? getRegisteredAcpConfig(turnOptions.auditContext.catId, launch.projectRoot, { persistMigrations: false })
      : undefined;
    const baseMcp =
      currentAcpMcpServers(turnOptions) ??
      (await captureAcpMcpSources({
        projectRoot: launch.projectRoot,
        catId: turnOptions?.auditContext?.catId ?? 'kimi',
        mcpSupport: catConfig?.mcpSupport !== false,
        mcpWhitelist: acpConfig?.mcpWhitelist ?? [],
        userProjectRoot: launch.workspace,
      }));
    const mcpServers = await materializeSessionMcpServers(baseMcp, turnOptions?.callbackEnv, false);

    const env = Object.fromEntries(
      ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR', 'SystemDrive']
        .filter((k) => process.env[k])
        .map((k) => [k, process.env[k]!]),
    );
    const effort = turnOptions
      ? resolveKimiEffortLevel(
          turnOptions.auditContext?.catId ?? 'kimi',
          launch.model,
          turnOptions.reasoningEffortOverride,
          turnOptions.executionPreferences,
        )
      : undefined;

    const homeDir = current.authType === 'native_tool' ? homedir() : launch.root;
    const preparedEnv: Record<string, string> = {
      ...env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      APPDATA: current.authType === 'native_tool' ? (process.env.APPDATA ?? homeDir) : launch.root,
      LOCALAPPDATA: current.authType === 'native_tool' ? (process.env.LOCALAPPDATA ?? homeDir) : launch.root,
      TEMP: current.authType === 'native_tool' ? (process.env.TEMP ?? homeDir) : launch.root,
      TMP: current.authType === 'native_tool' ? (process.env.TMP ?? homeDir) : launch.root,
      KIMI_CODE_HOME: current.authType === 'native_tool' ? current.cliHome : launch.root,
      KIMI_CODE_BACKGROUND_KEEP_ALIVE_ON_EXIT: '0',
      KIMI_DISABLE_TELEMETRY: '1',
      NO_PROXY: '127.0.0.1,localhost',
      ...(effort ? { KIMI_MODEL_THINKING_EFFORT: effort } : {}),
      ...(turnOptions?.contextNativeWindowTokens && turnOptions.contextNativeWindowTokens > 0
        ? { KIMI_MODEL_MAX_CONTEXT_SIZE: String(turnOptions.contextNativeWindowTokens) }
        : {}),
      ...(current.authType === 'api_key'
        ? buildApiKeyEnv(launch.model, {
            CAT_CAFE_KIMI_API_KEY: current.apiKey,
            CAT_CAFE_KIMI_BASE_URL: current.baseUrl,
            KIMI_MODEL_CAPABILITIES: 'tool_use,dynamically_loaded_tools',
          })
        : {}),
      ...(turnOptions?.accountEnv ?? {}),
      ...(current.authType === 'api_key' ? { KIMI_CODE_HOME: launch.root } : {}),
    };

    const client = createTappedAcpClient(
      {
        command,
        args: ['acp'],
        waitForFinalUsage: true,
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
                  providerId: 'kimi',
                  askUserTitle: 'Kimi 请求执行操作',
                }
              : undefined,
            respond,
          );
        },
      },
      () =>
        launch.turn?.options && (launch as { onFailure?: (d: { code?: string; message: string }) => void }).onFailure,
    );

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
        if (!id || !nativeIdPattern.test(id) || (resumeNativeSessionId && resumeNativeSessionId !== id)) {
          throw new Error('Kimi ACP session unavailable');
        }
        launch.id = id;
        if (
          !resumeNativeSessionId &&
          current.authType === 'native_tool' &&
          catConfig?.mcpSupport === false &&
          mcpServers.length === 0 &&
          (await kimiForkMcpIsEmpty(launch.workspace, current.cliHome).catch(() => false))
        )
          launch.nativeForkClient = client;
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
  standardActivations.set(activation, state);
  return state;
}

interface KimiForkSource {
  client: Pick<AcpClient, 'forkNativeSession' | 'closeSession'>;
  workspace: string;
  projectRoot: string;
  home: string;
  owner: string;
  thread: string;
  durableSessionId?: string;
  accountRef: string | null;
  accountRevision: string;
  model: string;
}

/** Only a new, still-resident, no-MCP native-tool source has the snapshot needed to authorize a fork. */
export function createKimiNativeFork(
  findSource: (nativeSessionId: string) => KimiForkSource | undefined,
  activation: AbortSignal,
): NonNullable<AgentService['requestNativeFork']> {
  return async ({ sessionId, scope, timeoutMs }) => {
    const source = findSource(sessionId);
    const boundary = scope?.source.hostExecutionBoundary;
    if (
      !scope ||
      !source ||
      !boundary ||
      scope.userId !== source.owner ||
      scope.source.threadId !== source.thread ||
      scope.source.durableSessionId !== source.durableSessionId ||
      scope.target.durableSessionId === source.durableSessionId ||
      boundary.clientId !== 'kimi' ||
      boundary.carrier !== 'acp' ||
      !matchesRuntimeOfficialAgentProvider(boundary.implementationKey, kimiAdapterRef) ||
      boundary.accountRef !== source.accountRef ||
      !scope.source.workingDirectory ||
      !scope.target.workingDirectory
    ) {
      throw new Error('Kimi fork requires the same native account, workspace and verified source session');
    }
    const signal = AbortSignal.any([activation, AbortSignal.timeout(timeoutMs)]);
    signal.throwIfAborted();
    const workspaces = await Promise.all(
      [boundary.workspaceRoot, scope.source.workingDirectory, scope.target.workingDirectory].map((path) =>
        realpath(path),
      ),
    );
    if (!workspaces.every((workspace) => pathsEqual(workspace, source.workspace)))
      throw new Error('Kimi fork requires the same physical workspace');
    if (!pathsEqual(await realpath(boundary.projectRoot), await realpath(source.projectRoot)))
      throw new Error('Kimi fork source project has changed');
    const current = await resolveKimiAdapterAccount(source.projectRoot, undefined, source.model);
    if (
      current.authType !== 'native_tool' ||
      !pathsEqual(current.cliHome, source.home) ||
      current.revision !== source.accountRevision ||
      !(await kimiForkMcpIsEmpty(source.workspace, source.home)) ||
      findSource(sessionId)?.client !== source.client
    )
      throw new Error('Kimi fork source account or MCP surface is no longer verified');
    const forkedRuntimeSessionId = await source.client.forkNativeSession(
      { cwd: source.workspace, sessionId, mcpServers: [] },
      signal,
    );
    await source.client.closeSession(forkedRuntimeSessionId);
    return {
      sourceRuntimeSessionId: sessionId,
      forkedRuntimeSessionId,
      source: 'kimi_acp',
      observedAt: Date.now(),
    };
  };
}

export function grantKimiNativeControl(catId: string, activation: AbortSignal) {
  return {
    requestNativeFork: createKimiNativeFork((nativeSessionId) => {
      const launches = standardActivations.get(activation)?.launches;
      const launch =
        launches &&
        [...launches.values()].find((item) => item.catId === catId && item.id === nativeSessionId && !item.turn);
      const client = launch?.nativeForkClient;
      return launch && client?.isSafeForSingleFlightReuse ? { ...launch, home: launch.root, client } : undefined;
    }, activation),
  };
}

/** Standard Kimi ACP mode (`clientId === 'kimi' && carrier === 'acp'`). */
export const grantKimiStandardAcp: AgentAdapterRuntimeGrant = (request) => {
  const { activationSignal: activation, action, catId, hostSession: scope } = request;
  if (!scope || !catId || activation.aborted) return;
  const key = JSON.stringify([request.pluginInstanceId, catId, scope.sessionId]);
  const previous = standardActivations.get(activation)?.launches.get(key);
  const options = scope.hostOptions;
  const audit = options?.auditContext;
  const projectRoot = options?.executionAccountProjectRoot;
  const prefs = options?.executionPreferences;
  const model = (prefs?.model ?? scope.model ?? '').trim();
  const isStandardKimiAcp = prefs?.clientId === 'kimi' && prefs.carrier === 'acp';
  if (action === 'openSession' ? !isStandardKimiAcp : !previous) return;
  if (
    action !== 'release' &&
    action !== 'cancel' &&
    (!isStandardKimiAcp ||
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

  const { launches, runtime } = standardKimiAcpState(activation);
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
        const resume = input.resumeNativeSessionId;
        if (resume && !nativeIdPattern.test(resume)) return { ok: false as const, code: 'resume_unavailable' as const };
        const active = AbortSignal.any([signal, activation]);
        active.throwIfAborted();
        const accountSnap = scope.executionAccount && !prefs?.nativeAuthentication ? scope.executionAccount : undefined;
        const current = await resolveKimiAdapterAccount(projectRoot, accountSnap, model);
        const workspace = await realpath(scope.cwd);
        const root = await prepareKimiStandardAcpHome(
          current,
          [audit.userId, request.pluginId, catId, workspace],
          { threadId: audit.threadId, sessionId: scope.sessionId, projectRoot },
          Boolean(resume),
        );
        if (!root) return { ok: false as const, code: 'resume_unavailable' as const };
        const launch: StandardAcpLaunch & { onFailure?: (d: { code?: string; message: string }) => void } = {
          catId,
          root,
          projectRoot,
          workspace,
          role: scope.instructions,
          accountRevision: current.revision,
          accountRef: scope.executionAccount?.accountRef ?? null,
          model,
          owner: audit.userId,
          thread: audit.threadId,
          durableSessionId: options?.hostSessionId,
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
        const launch = launches.get(key) as
          | (StandardAcpLaunch & { onFailure?: (d: { code?: string; message: string }) => void })
          | undefined;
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
          throw new Error('Kimi ACP turn does not match the approved session');
        const turnAbort = new AbortController();
        const active = AbortSignal.any([activation, signal, turnAbort.signal]);
        const context = [!launch.sentIdentity && launch.role.trim(), options.systemPrompt?.trim()].filter(Boolean);
        const effectivePrompt = [...context, input.prompt].join('\n\n');
        const images = await readAcpImageBlocks(
          options.contentBlocks,
          { image: true },
          active,
          options.uploadDir,
          options.resolveTrustedImagePath,
        );
        await options.beforeProviderLaunch?.({
          v: 1,
          message: { body: effectivePrompt },
          nativeInstructions: [],
          runtime: {
            provider: 'kimi',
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
            active.throwIfAborted();
            const frames = await runtime.prompt(
              { ...input, hostSessionId: key, prompt: effectivePrompt },
              active,
              refresh,
              withAcpImages(effectivePrompt, images),
            );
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
