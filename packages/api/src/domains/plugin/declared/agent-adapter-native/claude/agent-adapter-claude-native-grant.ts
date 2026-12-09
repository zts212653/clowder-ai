import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import {
  ANTHROPIC_PROFILE_MODE_KEY,
  resolveClaudeEffortLevel,
  resolveClaudeModelSelection,
} from '../../../../../config/claude-cli-launch.js';
import { redactClaudeLaunchToken } from '../../../../../config/claude-token-account.js';
import { resolveDefaultMcpServerPath } from '../../../../../mcp/mcp-server-path.js';
import { resolveCliCommand } from '../../../../../utils/cli-resolve.js';
import {
  bindWindowsProviderHostScope,
  windowsProviderHostScopeFor,
} from '../../../../../utils/windows-provider-host.js';
import { resolveClaudeMcpConfig } from '../../../../cats/services/agents/providers/claude-mcp-config.js';
import { appendLocalImagePathHints } from '../../../../cats/services/agents/providers/image-cli-bridge.js';
import { writeInvocationMcpConfigFile } from '../../../../cats/services/agents/providers/session-credential-file.js';
import {
  launchWithVerifiedMessageImages,
  type StageMessageImages,
} from '../../../../cats/services/agents/verified-message-image-input.js';
import type { AgentAdapterRuntimeGrant } from '../../agent-adapter-access.js';
import { createAgentAdapterNativeProcess, mergeNativeLaunchEnv } from '../agent-adapter-native-process.js';
import {
  appendClaudePrintSettings,
  buildClaudePrintAccountEnv,
  type ClaudePrintSession,
  claudePrintSettingSourceArgs,
  cleanupClaudePrintSession,
  prepareClaudePrintSession,
  readClaudePrintAccount,
  rememberClaudePrintIdentity,
} from './agent-adapter-claude-print-account.js';

const nativeId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const activations = new WeakMap<AbortSignal, Map<string, ClaudePrintSession>>();
type NativeRun = NonNullable<AgentAdapterNativeRuntime['run']>;

/** Claude print uses the frozen member account and tool policy for the admitted carrier. */
export const grantAgentAdapterClaudePrint: AgentAdapterRuntimeGrant = (request) => {
  const { hostSession: scope, catId } = request;
  if (!scope || !catId || request.activationSignal.aborted) return;
  const key = JSON.stringify([catId, scope.sessionId]);
  let sessions = activations.get(request.activationSignal);
  if (request.action === 'release') {
    const session = sessions?.get(key);
    sessions?.delete(key);
    if (session) void cleanupClaudePrintSession(session).catch(() => {});
    return;
  }
  if (request.action !== 'openSession' && request.action !== 'startTurn') return;

  const options = scope.hostOptions;
  const account = scope.executionAccount;
  const projectRoot = options?.executionAccountProjectRoot;
  const isFirstPartyCli =
    options?.executionPreferences?.clientId === 'anthropic' &&
    (!options.executionPreferences.carrier || options.executionPreferences.carrier === 'cli');
  const admitsImages =
    isFirstPartyCli && options?.executionPreferences?.carrier === 'cli' && !options.toolExecutionPolicy;
  if (
    !options ||
    !projectRoot ||
    !isAbsolute(projectRoot) ||
    !isAbsolute(scope.cwd) ||
    (!account && !isFirstPartyCli) ||
    options.pluginNativeLaunch ||
    options.boundedWatcher ||
    options.liveCompanion ||
    options.contentBlocks?.some((block) => block.type !== 'text' && !(admitsImages && block.type === 'image')) ||
    (!isFirstPartyCli &&
      (options.toolExecutionPolicy || options.requiredTools?.length || options.cliConfigArgs?.length))
  )
    return;

  const model = options.executionPreferences?.model ?? scope.model;
  const readAccount = () =>
    readClaudePrintAccount({
      account,
      projectRoot,
      model,
      firstPartyCli: isFirstPartyCli,
      nativeAuthentication: Boolean(options.executionPreferences?.nativeAuthentication),
    });

  if (request.action === 'openSession') {
    return {
      async prepare(input, signal) {
        signal.throwIfAborted();
        request.activationSignal.throwIfAborted();
        if (
          input.hostSessionId !== scope.sessionId ||
          input.instructions !== scope.instructions ||
          input.resumeNativeSessionId !== scope.resumeNativeSessionId ||
          (input.resumeNativeSessionId !== undefined && !nativeId.test(input.resumeNativeSessionId))
        )
          throw new Error('Claude Code session request is outside the Host grant');
        const { baseUrl, nativeAccount } = readAccount();
        const session = await prepareClaudePrintSession({
          catId,
          projectRoot,
          workingDirectory: scope.cwd,
          instructions: scope.instructions,
          authType: account?.authType,
          accountRevision: account?.accountRevision,
          baseUrl,
          nativeAccount,
          firstPartyCli: isFirstPartyCli,
          resumeNativeSessionId: input.resumeNativeSessionId,
        });
        if (!session) return {};
        if ('staleFingerprint' in session) return { sessionFingerprint: session.staleFingerprint };
        try {
          signal.throwIfAborted();
          request.activationSignal.throwIfAborted();
          sessions ??= activations.get(request.activationSignal);
          if (!sessions) {
            const owned = new Map<string, ClaudePrintSession>();
            sessions = owned;
            activations.set(request.activationSignal, owned);
            request.activationSignal.addEventListener(
              'abort',
              () => {
                for (const prior of owned.values()) void cleanupClaudePrintSession(prior).catch(() => {});
                owned.clear();
              },
              { once: true },
            );
          }
          const prior = sessions.get(key);
          if (prior) void cleanupClaudePrintSession(prior).catch(() => {});
          sessions.set(key, session);
        } catch (error) {
          await cleanupClaudePrintSession(session);
          throw error;
        }
        return {
          agentFile: session.file,
          ...(input.resumeNativeSessionId ? { nativeSessionId: input.resumeNativeSessionId } : {}),
        };
      },
    };
  }

  const session = sessions?.get(key);
  if (
    !session ||
    session.projectRoot !== projectRoot ||
    (scope.nativeSessionId !== undefined && !nativeId.test(scope.nativeSessionId))
  )
    return;
  let launched = false;
  let approvedNativeId: string | undefined;
  const approveLaunch = async (
    { hostSessionId, args, stdin, nativeLaunch }: Parameters<NativeRun>[0],
    stageImages?: StageMessageImages,
  ) => {
    const expected = [
      '--print',
      '--verbose',
      '--output-format',
      'stream-json',
      '--system-prompt-file',
      session.file,
      '--tools',
      '',
      '--strict-mcp-config',
      '--setting-sources',
      '',
      ...(scope.nativeSessionId ? ['--resume', scope.nativeSessionId] : []),
      ...(scope.model ? ['--model', scope.model] : []),
    ];
    if (
      launched ||
      hostSessionId !== scope.sessionId ||
      typeof stdin !== 'string' ||
      stdin !== scope.prompt ||
      args.length !== expected.length ||
      args.some((value, index) => value !== expected[index])
    )
      throw new Error('Claude Code process request is outside the Host grant');
    launched = true;
    if ((await realpath(scope.cwd)) !== session.cwd) throw new Error('Claude Code workspace changed');
    const command = resolveCliCommand('claude');
    if (!command) throw new Error('Claude Code executable is unavailable');
    const { env: accountAuthEnv, token, baseUrl, nativeAccount } = readAccount();
    const newSessionId = scope.nativeSessionId ? undefined : randomUUID();
    approvedNativeId = scope.nativeSessionId ?? newSessionId;
    const readOnly = session.firstPartyCli ? options.toolExecutionPolicy?.mode === 'read_only' : true;
    let hostArgs = [
      ...expected,
      ...(model && !scope.model ? ['--model', model] : []),
      ...(newSessionId ? ['--session-id', newSessionId] : []),
    ];
    let hostEnv: Record<string, string | null> = {
      PATH: process.env.PATH ?? '',
      SystemRoot: process.env.SystemRoot ?? null,
      ComSpec: process.env.ComSpec ?? null,
      PATHEXT: process.env.PATHEXT ?? null,
      HOME: session.home,
      USERPROFILE: session.home,
      APPDATA: session.home,
      LOCALAPPDATA: session.home,
      TEMP: session.home,
      TMP: session.home,
      CLAUDE_CONFIG_DIR: session.home,
      ...accountAuthEnv,
      DISABLE_TELEMETRY: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    };
    let declaredMcpServerNames: readonly string[] = [];
    const appendSystemPrompt = session.firstPartyCli ? options.systemPrompt : undefined;

    if (session.firstPartyCli) {
      const { effectiveModel, useEnvModelOverride } = resolveClaudeModelSelection(options.callbackEnv, model ?? '');
      const effort = resolveClaudeEffortLevel(
        catId,
        effectiveModel,
        options.reasoningEffortOverride,
        options.executionPreferences,
      );
      const isApiKeyMode = Boolean(baseUrl) || options.callbackEnv?.[ANTHROPIC_PROFILE_MODE_KEY] === 'api_key';
      let appendPromptPath: string | undefined;
      if (appendSystemPrompt) {
        appendPromptPath = join(session.dir, 'append.txt');
        await writeFile(appendPromptPath, appendSystemPrompt, { mode: 0o600 });
      }
      hostArgs = [
        '--print',
        '--verbose',
        '--output-format',
        'stream-json',
        '--system-prompt-file',
        session.file,
        '--system-prompt-snapshot',
        'off',
        '--include-partial-messages',
        ...(appendPromptPath ? ['--append-system-prompt-file', appendPromptPath] : []),
        ...(!useEnvModelOverride && effectiveModel ? ['--model', effectiveModel] : []),
        ...(effort ? ['--effort', effort] : []),
        '--permission-mode',
        readOnly ? 'plan' : 'bypassPermissions',
        ...claudePrintSettingSourceArgs(readOnly, isApiKeyMode),
        ...(readOnly ? ['--tools', '', '--strict-mcp-config'] : []),
        ...(scope.nativeSessionId ? ['--resume', scope.nativeSessionId] : []),
        ...(newSessionId ? ['--session-id', newSessionId] : []),
      ];
      if (!readOnly && options.callbackEnv) {
        const mcpServerPath = process.env.CAT_CAFE_MCP_SERVER_PATH?.trim() || resolveDefaultMcpServerPath();
        const mcpResolution = await resolveClaudeMcpConfig({
          frozenNativeMcpConfig: options.frozenNativeMcpConfig,
          callbackEnv: options.callbackEnv,
          workingDirectory: session.cwd,
          mcpServerPath,
        });
        if (mcpResolution && Object.keys(mcpResolution.servers).length > 0) {
          hostArgs.push(
            '--mcp-config',
            writeInvocationMcpConfigFile({ mcpServers: mcpResolution.servers }, options.callbackEnv),
            '--strict-mcp-config',
          );
          declaredMcpServerNames = Object.keys(mcpResolution.servers).sort();
        }
      }
      await appendClaudePrintSettings(hostArgs, session, Boolean(token), readOnly, options.compactionLaunchPlan);
      hostEnv = buildClaudePrintAccountEnv(options, session.home, nativeAccount, accountAuthEnv, readOnly);
    }

    const images = stageImages ? await stageImages() : undefined;
    if (images) hostArgs.push('--add-dir', images.dir);
    const prompt = images ? appendLocalImagePathHints(stdin, images.paths) : stdin;
    await options.beforeProviderLaunch?.({
      v: 1,
      message: { body: prompt },
      nativeInstructions: [
        { body: scope.instructions, injectionDecision: 'native_l0_compiled' },
        ...(appendSystemPrompt ? [{ body: appendSystemPrompt, injectionDecision: 'route_append_system_prompt' }] : []),
      ],
      runtime: {
        provider: 'anthropic',
        carrier: 'print_sdk',
        protocol: 'stream-json',
        ...(model ? { model } : {}),
        ...(session.firstPartyCli && readOnly ? { toolExecutionPolicy: 'read_only' as const } : {}),
      },
      tools: session.firstPartyCli
        ? { finalSurface: 'declared_only', declaredServerNames: declaredMcpServerNames, catCafeSchemas: [] }
        : { finalSurface: 'unknown' },
      providerNativeVisibility: 'unknown',
    });
    return {
      command,
      cwd: session.cwd,
      env: mergeNativeLaunchEnv(hostEnv, nativeLaunch?.env),
      ...(token ? { redactRecord: (value: unknown) => redactClaudeLaunchToken(value, token) } : {}),
      onFailure: scope.recordNativeExitDetail,
      ...(options.parentSpan ? { parentSpan: options.parentSpan } : {}),
      args: hostArgs,
      stdinInput: prompt,
      invocationId: options.invocationId,
      async assertLaunchCurrent() {
        request.activationSignal.throwIfAborted();
        readAccount();
        if ((await realpath(scope.cwd)) !== session.cwd) throw new Error('Claude Code workspace changed');
        if (newSessionId && !session.firstPartyCli) {
          const fingerprints = join(session.home, 'identity-fingerprints');
          await mkdir(fingerprints, { recursive: true, mode: 0o700 });
          await writeFile(join(fingerprints, newSessionId), session.fingerprint, { mode: 0o600, flag: 'wx' });
        }
      },
    };
  };
  const run = async (input: Parameters<NativeRun>[0], signal: AbortSignal, stageImages?: StageMessageImages) => {
    const frames = await createAgentAdapterNativeProcess((workerInput) => approveLaunch(workerInput, stageImages))(
      input,
      signal,
    );
    return session.firstPartyCli && session.needsFingerprint && approvedNativeId
      ? rememberClaudePrintIdentity(frames, session, approvedNativeId, !scope.nativeSessionId, signal)
      : frames;
  };
  const job = windowsProviderHostScopeFor(options.invocationId);
  // The Worker calls the port outside the initiating scope and reads the stream lazily.
  const approveRun = job ? AsyncLocalStorage.bind(run) : run;
  return {
    async run(input, signal) {
      const lifetime = AbortSignal.any([signal, request.activationSignal]);
      const images = admitsImages ? options.contentBlocks?.filter((block) => block.type === 'image') : undefined;
      const frames = await launchWithVerifiedMessageImages(
        {
          images,
          signal: lifetime,
          uploadDir: options.uploadDir,
          resolveTrustedImagePath: options.resolveTrustedImagePath,
          onRejected: scope.recordNativeLaunchRejected,
          createDirectory: () => mkdtemp(join(tmpdir(), 'claude-image-')),
        },
        (stageImages) => approveRun(input, lifetime, stageImages),
      );
      if (!job) return frames;
      return {
        [Symbol.asyncIterator]: () => bindWindowsProviderHostScope(() => frames[Symbol.asyncIterator](), job),
      };
    },
  };
};
