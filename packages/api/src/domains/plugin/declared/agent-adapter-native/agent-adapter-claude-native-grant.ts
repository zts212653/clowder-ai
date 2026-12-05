import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { resolveByAccountRef, validateRuntimeProviderBinding } from '../../../../config/account-resolver.js';
import {
  assertClaudeAdapterAccount,
  claudeExecutionAccountSnapshot,
  redactClaudeLaunchToken,
} from '../../../../config/claude-token-account.js';
import { resolveCatCafeDataRoot } from '../../../../utils/cli-process-ownership.js';
import { resolveCliCommand } from '../../../../utils/cli-resolve.js';
import {
  ANTHROPIC_PROFILE_MODE_KEY,
  buildClaudeEnvOverrides,
  resolveClaudeEffortLevel,
  resolveClaudeModelSelection,
  resolveDefaultClaudeMcpServerPath,
  SUBSCRIPTION_MODE_DENY_KEYS,
} from '../../../cats/services/agents/providers/ClaudeAgentService.js';
import { resolveClaudeMcpConfig } from '../../../cats/services/agents/providers/claude-mcp-config.js';
import { writeInvocationMcpConfigFile } from '../../../cats/services/agents/providers/session-credential-file.js';
import type { AgentAdapterRuntimeGrant } from '../agent-adapter-v1-paired-types.js';
import { createAgentAdapterNativeProcess } from './agent-adapter-native-process.js';

const nativeId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
type Session = {
  dir: string;
  file: string;
  home: string;
  cwd: string;
  projectRoot: string;
  fingerprint: string;
  firstPartyCli: boolean;
  nativeAccount: boolean;
};
const activations = new WeakMap<AbortSignal, Map<string, Session>>();

function cleanup(session: Session) {
  return rm(session.dir, { recursive: true, force: true, maxRetries: 2 });
}

/** Claude print uses the frozen member account and tool policy for the admitted carrier. */
export const grantAgentAdapterClaudePrint: AgentAdapterRuntimeGrant = (request) => {
  const scope = request.hostSession;
  if (!scope || !request.catId || request.activationSignal.aborted) return;
  const key = JSON.stringify([request.catId, scope.sessionId]);
  let sessions = activations.get(request.activationSignal);
  if (request.action === 'release') {
    const session = sessions?.get(key);
    sessions?.delete(key);
    if (session) void cleanup(session).catch(() => {});
    return;
  }
  if (request.action !== 'openSession' && request.action !== 'startTurn') return;

  const options = scope.hostOptions;
  const account = scope.executionAccount;
  const projectRoot = options?.executionAccountProjectRoot;
  const isFirstPartyCli =
    options?.executionPreferences?.clientId === 'anthropic' &&
    (!options.executionPreferences.carrier || options.executionPreferences.carrier === 'cli');
  if (
    !options ||
    !projectRoot ||
    !isAbsolute(projectRoot) ||
    !isAbsolute(scope.cwd) ||
    (!account && !isFirstPartyCli) ||
    options.pluginNativeLaunch ||
    options.boundedWatcher ||
    options.liveCompanion ||
    options.contentBlocks?.some((block) => block.type !== 'text') ||
    (!isFirstPartyCli &&
      (options.toolExecutionPolicy || options.requiredTools?.length || options.cliConfigArgs?.length))
  )
    return;

  const model = options.executionPreferences?.model ?? scope.model;
  const resolveManagedProfile = () => {
    if (!account) return undefined;
    const profile = resolveByAccountRef(projectRoot, account.accountRef);
    if (!profile && isFirstPartyCli && options.executionPreferences?.nativeAuthentication) return undefined;
    if (profile?.syntheticNative && isFirstPartyCli) return undefined;
    return { profile, account };
  };
  const readAccount = (): { env: Record<string, string>; token?: string; baseUrl?: string; nativeAccount: boolean } => {
    const managed = resolveManagedProfile();
    if (!managed) {
      if (!isFirstPartyCli) throw new Error('Claude Code account is unavailable or changed');
      return { env: {}, nativeAccount: true };
    }
    const { profile, account: bound } = managed;
    if (!profile || profile.authType !== bound.authType)
      throw new Error('Claude Code account is unavailable or changed');
    assertClaudeAdapterAccount(profile);
    if (
      validateRuntimeProviderBinding('anthropic', profile, model) ||
      claudeExecutionAccountSnapshot(profile).accountRevision !== bound.accountRevision
    )
      throw new Error('Claude Code account is unavailable or changed');
    if (profile.authType === 'oauth') {
      const token = profile.envVars?.CLAUDE_CODE_OAUTH_TOKEN;
      if (!token) throw new Error('Claude Code subscription is unavailable');
      return { token, env: { CLAUDE_CODE_OAUTH_TOKEN: token }, nativeAccount: false };
    }
    if (!profile.baseUrl || !profile.apiKey) throw new Error('Claude Code gateway account is unavailable');
    const url = new URL(profile.baseUrl);
    const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    if (
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error('Claude Code gateway address is unavailable');
    return {
      baseUrl: profile.baseUrl,
      nativeAccount: false,
      env: {
        ANTHROPIC_API_KEY: profile.apiKey,
        ANTHROPIC_BASE_URL: profile.baseUrl,
        ...(loopback ? { NO_PROXY: '127.0.0.1,localhost,::1' } : {}),
      },
    };
  };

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
        const cwd = await realpath(scope.cwd);
        const home = nativeAccount
          ? homedir()
          : join(
              resolveCatCafeDataRoot(),
              account?.authType === 'oauth' ? 'claude-oauth-execution' : 'claude-api-execution',
              createHash('sha256')
                .update(JSON.stringify([projectRoot, account?.accountRevision ?? 'native', baseUrl ?? '', cwd]))
                .digest('hex'),
            );
        const identityRoot = nativeAccount
          ? join(
              resolveCatCafeDataRoot(),
              'claude-native-identities',
              createHash('sha256')
                .update(JSON.stringify([request.catId, projectRoot, cwd]))
                .digest('hex'),
            )
          : home;
        const fingerprint = createHash('sha256').update(scope.instructions).digest('hex');
        if (input.resumeNativeSessionId && !isFirstPartyCli) {
          // Claude print retains the original system prompt on resume even if a new file is supplied.
          const saved = await readFile(
            join(identityRoot, 'identity-fingerprints', input.resumeNativeSessionId),
            'utf8',
          ).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return undefined;
            throw error;
          });
          if (saved !== fingerprint) return {};
        }
        await mkdir(identityRoot, { recursive: true, mode: 0o700 });
        const dir = await mkdtemp(join(identityRoot, 'identity-'));
        const session: Session = {
          dir,
          file: join(dir, 'system.txt'),
          home,
          cwd,
          projectRoot,
          fingerprint,
          firstPartyCli: isFirstPartyCli,
          nativeAccount,
        };
        try {
          await writeFile(session.file, scope.instructions, { mode: 0o600, flag: 'wx' });
          signal.throwIfAborted();
          request.activationSignal.throwIfAborted();
          sessions ??= activations.get(request.activationSignal);
          if (!sessions) {
            const owned = new Map<string, Session>();
            sessions = owned;
            activations.set(request.activationSignal, owned);
            request.activationSignal.addEventListener(
              'abort',
              () => {
                for (const prior of owned.values()) void cleanup(prior).catch(() => {});
                owned.clear();
              },
              { once: true },
            );
          }
          const prior = sessions.get(key);
          if (prior) void cleanup(prior).catch(() => {});
          sessions.set(key, session);
        } catch (error) {
          await cleanup(session);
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
  const run = createAgentAdapterNativeProcess(async ({ hostSessionId, args, stdin }) => {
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

    if (session.firstPartyCli) {
      const { effectiveModel, useEnvModelOverride } = resolveClaudeModelSelection(options.callbackEnv, model ?? '');
      const effort = resolveClaudeEffortLevel(
        request.catId!,
        effectiveModel,
        options.reasoningEffortOverride,
        options.executionPreferences,
      );
      const isApiKeyMode = Boolean(baseUrl) || options.callbackEnv?.[ANTHROPIC_PROFILE_MODE_KEY] === 'api_key';
      let appendPromptPath: string | undefined;
      if (options.systemPrompt) {
        appendPromptPath = join(session.dir, 'append.txt');
        await writeFile(appendPromptPath, options.systemPrompt, { mode: 0o600 });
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
        ...(appendPromptPath ? ['--append-system-prompt-file', appendPromptPath] : []),
        ...(!useEnvModelOverride && effectiveModel ? ['--model', effectiveModel] : []),
        ...(effort ? ['--effort', effort] : []),
        '--permission-mode',
        readOnly ? 'plan' : 'bypassPermissions',
        '--setting-sources',
        isApiKeyMode ? 'project,local' : 'project,local,user',
        ...(readOnly ? ['--tools', '', '--strict-mcp-config'] : []),
        ...(scope.nativeSessionId ? ['--resume', scope.nativeSessionId] : []),
        ...(newSessionId ? ['--session-id', newSessionId] : []),
      ];
      if (!readOnly && options.callbackEnv) {
        const mcpServerPath = process.env.CAT_CAFE_MCP_SERVER_PATH?.trim() || resolveDefaultClaudeMcpServerPath();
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
      const envOverrides = buildClaudeEnvOverrides(options.callbackEnv, {
        contextNativeWindowTokens: options.contextNativeWindowTokens,
      });
      if (options.accountEnv) {
        for (const [k, v] of Object.entries(options.accountEnv)) envOverrides[k] = v;
      }
      if (options.callbackEnv?.[ANTHROPIC_PROFILE_MODE_KEY] === 'subscription') {
        for (const denyKey of SUBSCRIPTION_MODE_DENY_KEYS) envOverrides[denyKey] = null;
      }
      hostEnv = {
        PATH: process.env.PATH ?? '',
        SystemRoot: process.env.SystemRoot ?? null,
        ComSpec: process.env.ComSpec ?? null,
        PATHEXT: process.env.PATHEXT ?? null,
        ...(nativeAccount
          ? {
              HOME: session.home,
              USERPROFILE: session.home,
              APPDATA: process.env.APPDATA ?? null,
              LOCALAPPDATA: process.env.LOCALAPPDATA ?? null,
              TEMP: process.env.TEMP ?? null,
              TMP: process.env.TMP ?? null,
              ...(process.env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR } : {}),
            }
          : {
              HOME: session.home,
              USERPROFILE: session.home,
              APPDATA: session.home,
              LOCALAPPDATA: session.home,
              TEMP: session.home,
              TMP: session.home,
              CLAUDE_CONFIG_DIR: session.home,
            }),
        ...envOverrides,
        ...accountAuthEnv,
        ...(readOnly ? { CAT_CAFE_READONLY: 'true' } : {}),
        DISABLE_TELEMETRY: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      };
    }

    await options.beforeProviderLaunch?.({
      v: 1,
      message: { body: stdin },
      nativeInstructions: [{ body: scope.instructions, injectionDecision: 'native_l0_compiled' }],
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
      env: hostEnv,
      ...(token ? { redactRecord: (value: unknown) => redactClaudeLaunchToken(value, token) } : {}),
      onFailure: scope.recordNativeExitDetail,
      args: hostArgs,
      stdinInput: stdin,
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
  });
  return {
    run(input, signal) {
      return run(input, AbortSignal.any([signal, request.activationSignal]));
    },
  };
};
