import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import { getRegisteredAcpConfig } from '../../../../config/cat-config-loader.js';
import { writeFileAtomic } from '../../../../config/write-file-atomic.js';
import { resolveCatCafeDataRoot } from '../../../../utils/cli-process-ownership.js';
import { resolveCliCommand } from '../../../../utils/cli-resolve.js';
import { pathsEqual } from '../../../../utils/project-path.js';
import { materializeSessionMcpServers } from '../../../cats/services/agents/providers/acp/acp-session-env.js';
import { captureAcpMcpSources } from '../../../cats/services/agents/providers/acp/configuration/acp-mcp-source.js';
import { resolveKimiEffortLevel } from '../../../cats/services/agents/providers/KimiAgentService.js';
import { buildApiKeyEnv } from '../../../cats/services/agents/providers/kimi-config.js';
import type { AgentAdapterRuntimeGrant } from '../agent-adapter-v1-paired-types.js';
import { createTappedAcpClient, handleStandardAcpPermission } from './agent-adapter-acp-client-helpers.js';
import { createAgentAdapterAcpRuntime, currentAcpMcpServers } from './agent-adapter-acp-runtime.js';
import { hardenPrivateDirectory } from './agent-adapter-platform-process.js';
import { kimiAdapterPrivateConfig, resolveKimiAdapterAccount } from './kimi-adapter-account.js';

type Request = Parameters<AgentAdapterRuntimeGrant>[0];
type Scope = NonNullable<Request['hostSession']>;
type Options = NonNullable<Scope['hostOptions']>;

const nativeIdPattern = /^(?:session_)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

interface StandardAcpLaunch {
  root: string;
  projectRoot: string;
  workspace: string;
  role: string;
  accountRevision: string;
  model: string;
  owner: string;
  thread: string;
  id?: string;
  resumed: boolean;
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
    const turnOptions = launch.turn?.options;
    const accountSnap =
      turnOptions?.executionAccount && !turnOptions.executionPreferences?.nativeAuthentication
        ? turnOptions.executionAccount
        : undefined;
    const current = await resolveKimiAdapterAccount(launch.projectRoot, accountSnap, launch.model);
    if (current.revision !== launch.accountRevision) throw new Error('Kimi account has changed');
    const command = resolveCliCommand('kimi');
    if (!command) throw new Error('Kimi executable is unavailable');

    if (current.authType === 'oauth') {
      const link = join(launch.root, 'credentials');
      await symlink(current.credentialDir, link, 'junction').catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
    }
    if (current.authType !== 'native_tool') {
      const config = kimiAdapterPrivateConfig(
        undefined,
        launch.model,
        current.authType === 'oauth' ? current.launchConfig : undefined,
      );
      writeFileAtomic(join(launch.root, 'config.toml'), config, { mode: 0o600 });
    }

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
      options?.contentBlocks?.some((block) => block.type !== 'text'))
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
        const sessionRootDir = join(
          resolveCatCafeDataRoot(),
          'kimi-standard-acp',
          createHash('sha256')
            .update(JSON.stringify([audit.userId, request.pluginId, catId, workspace]))
            .digest('hex'),
        );
        await mkdir(sessionRootDir, { recursive: true, mode: 0o700 });
        const root = await mkdtemp(join(sessionRootDir, 'run-'));
        hardenPrivateDirectory(root);
        const launch: StandardAcpLaunch & { onFailure?: (d: { code?: string; message: string }) => void } = {
          root,
          projectRoot,
          workspace,
          role: scope.instructions,
          accountRevision: current.revision,
          model,
          owner: audit.userId,
          thread: audit.threadId,
          resumed: Boolean(resume),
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
