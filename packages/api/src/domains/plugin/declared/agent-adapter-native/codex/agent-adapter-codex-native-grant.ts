import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCliEffortOverride, resolveCodexSpeed, resolveCodexSpeedWire } from '@cat-cafe/shared';
import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { resolveByAccountRef, validateRuntimeProviderBinding } from '../../../../../config/account-resolver.js';
import { deriveAutoCompactTokenLimit } from '../../../../../config/cat-config-loader.js';
import { finalizeCodexAccountEnvironment } from '../../../../../config/codex-account-environment.js';
import { inspectCodexLogin } from '../../../../../config/codex-account-identity.js';
import {
  CODEX_API_DEFAULT_BASE_URL,
  codexApiSharesConversationState,
  codexCanonicalPath,
  resolveCodexAccountLaunch,
  resolveCodexApiExecutionHome,
} from '../../../../../config/codex-account-launch.js';
import { codexGatewayCredentialVersion } from '../../../../../config/codex-execution-account.js';
import { readCodexLaunchProjection } from '../../../../../config/codex-launch-config.js';
import { resolveCatCafeDataRoot } from '../../../../../utils/cli-process-ownership.js';
import { resolveCliCommand } from '../../../../../utils/cli-resolve.js';
import {
  codexAccountProxyEnvironment,
  sameCodexAccountProxyEnvironment,
} from '../../../../../utils/codex-network-environment.js';
import { findMonorepoRoot } from '../../../../../utils/monorepo-root.js';
import {
  bindWindowsProviderHostScope,
  windowsProviderHostScopeFor,
} from '../../../../../utils/windows-provider-host.js';
import {
  CODEX_DESKTOP_ISOLATION_ARGS,
  CODEX_RESTRICTED_APPS_ARGS,
} from '../../../../cats/services/agents/providers/codex-desktop-isolation.js';
import { codexLoopbackProxyEnvironment } from '../../../../cats/services/agents/providers/codex-loopback-proxy-env.js';
import { buildCodexMcpLaunch } from '../../../../cats/services/agents/providers/codex-mcp-launch.js';
import { buildCodexModelCatalogArgs } from '../../../../cats/services/agents/providers/codex-model-catalog.js';
import { prepareCodexNativeLaunch } from '../../../../cats/services/agents/providers/codex-plugin-native-launch.js';
import {
  createCodexServedModelTracker,
  mergeRustLogDirective,
  retainCodexDiagnosticLine,
} from '../../../../cats/services/agents/providers/codex-served-model.js';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import {
  launchWithVerifiedMessageImages,
  VerifiedMessageImageError,
} from '../../../../cats/services/agents/verified-message-image-input.js';
import type { AgentAdapterRuntimeGrant } from '../../agent-adapter-access.js';
import { codexAdapter } from '../../agent-adapter-official-clients.js';
import { createAgentAdapterNativeProcess, mergeNativeLaunchEnv } from '../agent-adapter-native-process.js';
import { matchesOfficialNativeSession } from '../verified-native-session-behavior.js';
import { captureCodexCliContext } from './agent-adapter-codex-cli-context.js';

const nativeId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const activations = new WeakMap<
  AbortSignal,
  Map<
    string,
    {
      cwd: string;
      home: string;
      credentialVersion: string;
      firstPartyCli: boolean;
      authKind: 'oauth' | 'api_key' | 'native';
    }
  >
>();

function grantScopedCodexExec(request: Parameters<AgentAdapterRuntimeGrant>[0]): AgentAdapterNativeRuntime | undefined {
  const { hostSession: scope, catId, activationSignal } = request;
  const options = scope?.hostOptions;
  const port = options?.pluginNativeLaunch;
  const policy = options?.toolExecutionPolicy;
  const account = scope?.executionAccount;
  const accountLaunch = options?.codexAccountLaunch;
  const accountProject = options?.executionAccountProjectRoot;
  const preferences = options?.executionPreferences;
  const bundled =
    request.pluginId === codexAdapter.pluginId &&
    request.contributionId === codexAdapter.contributionId &&
    matchesOfficialNativeSession(request);
  if (
    !bundled ||
    activationSignal.aborted ||
    !catId ||
    !scope ||
    !options ||
    scope.resumeNativeSessionId ||
    scope.nativeSessionId ||
    !scope.instructions ||
    !options.invocationId ||
    scope.sessionId !== options.invocationId ||
    port?.sandbox.kind !== 'scoped-member' ||
    policy?.mode !== 'plugin_native' ||
    !policy.memberSession ||
    !account ||
    !accountLaunch ||
    accountLaunch.accountRef !== account.accountRef ||
    accountLaunch.accountRevision !== account.accountRevision ||
    !accountProject ||
    !isAbsolute(accountProject) ||
    preferences?.clientId !== 'openai' ||
    port.sandbox.workspaceRoot !== scope.cwd ||
    options.workingDirectory !== scope.cwd ||
    Object.keys(port.server.env).some((name) => ['OPENAI_API_KEY', 'CODEX_API_KEY'].includes(name.toUpperCase()))
  )
    return;
  const model = options.callbackEnv?.CAT_CAFE_OPENAI_MODEL_OVERRIDE ?? preferences.model;
  const baseUrl =
    options.callbackEnv?.OPENAI_BASE_URL ??
    options.callbackEnv?.OPENAI_API_BASE ??
    options.accountEnv?.OPENAI_BASE_URL ??
    options.accountEnv?.OPENAI_API_BASE ??
    (accountLaunch.authMode === 'api_key' ? CODEX_API_DEFAULT_BASE_URL : undefined);
  const gateway = baseUrl && URL.canParse(baseUrl) ? new URL(baseUrl) : undefined;
  const loopback =
    gateway &&
    ['http:', 'https:'].includes(gateway.protocol) &&
    ['127.0.0.1', '[::1]', 'localhost'].includes(gateway.hostname);
  const assertAccount = () => {
    const current = resolveByAccountRef(accountProject, account.accountRef);
    const expectedApiKey = options.accountEnv?.OPENAI_API_KEY ?? options.callbackEnv?.OPENAI_API_KEY;
    if (
      current?.client !== 'openai' ||
      current.authType !== account.authType ||
      validateRuntimeProviderBinding('openai', current, model) ||
      (current.authType === 'api_key' && (!current.apiKey || current.apiKey !== expectedApiKey)) ||
      (current.baseUrl && current.baseUrl !== baseUrl)
    )
      throw new Error('Codex scoped account changed');
    const latest = resolveCodexAccountLaunch(current, { cwd: findMonorepoRoot(scope.cwd) });
    if (
      latest.accountRevision !== accountLaunch.accountRevision ||
      latest.accountOwnerRoot !== accountLaunch.accountOwnerRoot
    )
      throw new Error('Codex scoped account changed');
    return current.authType === 'api_key' ? current.apiKey : undefined;
  };

  if (request.action === 'openSession') {
    return {
      async prepare(input, signal) {
        if (
          input.hostSessionId !== scope.sessionId ||
          input.instructions !== scope.instructions ||
          input.resumeNativeSessionId !== undefined
        )
          throw new Error('Codex scoped session request is outside the Host grant');
        signal.throwIfAborted();
        activationSignal.throwIfAborted();
        await port.assertCurrent();
        assertAccount();
        return { scopedMcpServer: port.server.name };
      },
    };
  }

  if (request.action !== 'startTurn') return;
  const windowsScope = windowsProviderHostScopeFor(options.invocationId);
  if (process.platform === 'win32' && !windowsScope)
    throw new HostProviderLaunchRejected('Codex exec requires its Windows provider Job');
  let launched = false;
  return {
    async run(input, signal) {
      const instructions = 'developer_instructions=' + JSON.stringify(scope.instructions);
      const expected = [
        'exec',
        '--json',
        '-c',
        instructions,
        ...(scope.model ? ['--model', scope.model] : []),
        '--',
        '-',
      ];
      if (
        launched ||
        input.hostSessionId !== scope.sessionId ||
        typeof input.stdin !== 'string' ||
        input.stdin !== scope.prompt ||
        input.args.length !== expected.length ||
        input.args.some((argument, index) => argument !== expected[index])
      )
        throw new Error('Codex scoped process request is outside the Host grant');
      launched = true;
      const lifetime = AbortSignal.any([signal, activationSignal]);
      const prompt = input.stdin;
      const stream = (async function* () {
        lifetime.throwIfAborted();
        const apiKey = assertAccount();
        const native = await prepareCodexNativeLaunch(
          {
            ...options,
            signal: lifetime,
            ...(apiKey ? { accountEnv: { ...options.accountEnv, OPENAI_API_KEY: apiKey } } : {}),
          },
          'exec_json',
          true,
          catId,
          model,
        );
        try {
          const active = native.options.signal ?? lifetime;
          const effort =
            preferences.configurationSource === 'native_tool' && !preferences.effort && !options.reasoningEffortOverride
              ? undefined
              : resolveCliEffortOverride('openai', model, preferences.effort, options.reasoningEffortOverride)
                  .effective;
          const requestedServiceTier = resolveCodexSpeed({
            clientId: 'openai',
            authType: accountLaunch.authMode === 'auto' ? undefined : accountLaunch.authMode,
            model,
            memberDefault: options.requestedServiceTier,
          }).requested;
          const speed = resolveCodexSpeedWire(requestedServiceTier);
          const window =
            options.contextNativeWindowTokens === undefined
              ? options.contextCapacity?.windowTokens
              : options.contextNativeWindowTokens;
          const providerArgs = baseUrl
            ? [
                '--config',
                'model_provider="custom"',
                '--config',
                'model_providers.custom.base_url=' + JSON.stringify(baseUrl),
                '--config',
                'model_providers.custom.name="Custom API Key"',
                '--config',
                'model_providers.custom.wire_api="responses"',
                '--config',
                'model_providers.custom.env_key="OPENAI_API_KEY"',
                ...(accountLaunch.authMode === 'api_key'
                  ? [
                      '--config',
                      'model_providers.custom.requires_openai_auth=false',
                      '--config',
                      'model_providers.custom.env_http_headers={"OpenAI-Organization"="OPENAI_ORGANIZATION","OpenAI-Project"="OPENAI_PROJECT"}',
                    ]
                  : []),
              ]
            : accountLaunch.authMode === 'oauth'
              ? options.codexLaunchPolicy?.oauthTransport === 'https'
                ? [
                    '--config',
                    'model_provider="openai_https"',
                    '--config',
                    'model_providers.openai_https.name="OpenAI"',
                    '--config',
                    'model_providers.openai_https.wire_api="responses"',
                    '--config',
                    'model_providers.openai_https.requires_openai_auth=true',
                    '--config',
                    'model_providers.openai_https.supports_websockets=false',
                  ]
                : ['--config', 'model_provider="openai"']
              : [];
          const args = [
            ...expected.slice(0, 4),
            ...(model ? (baseUrl ? ['--config', 'model=' + JSON.stringify(model)] : ['--model', model]) : []),
            ...(effort ? ['--config', 'model_reasoning_effort=' + JSON.stringify(effort)] : []),
            ...(window && window > 0
              ? [
                  '--config',
                  'model_context_window=' + String(window),
                  '--config',
                  'model_auto_compact_token_limit=' + String(deriveAutoCompactTokenLimit(window)),
                ]
              : []),
            ...buildCodexModelCatalogArgs(model, {
              carrier: 'exec_json',
              nativeContextWindowTokens: window,
              updatePlanEnabled: false,
            }),
            ...providerArgs,
            ...(speed.kind === 'inherit'
              ? []
              : ['--config', 'service_tier=' + JSON.stringify(speed.kind === 'standard' ? 'default' : 'fast')]),
            ...CODEX_DESKTOP_ISOLATION_ARGS,
            ...CODEX_RESTRICTED_APPS_ARGS,
            ...native.args,
            ...(loopback ? ['--config', 'features.respect_system_proxy=false'] : []),
            '--',
            '-',
          ];
          const command = resolveCliCommand('codex');
          if (!command) throw new Error('Codex executable is unavailable');
          await options.beforeProviderLaunch?.({
            v: 1,
            message: { body: prompt },
            nativeInstructions: [
              { body: scope.instructions, injectionDecision: 'native_l0_compiled_with_signature_boundary' },
            ],
            runtime: {
              provider: 'openai',
              carrier: 'exec_json',
              protocol: 'exec_json',
              ...(model ? { model } : {}),
              ...(effort ? { reasoningEffort: effort } : {}),
              ...(requestedServiceTier ? { serviceTier: requestedServiceTier } : {}),
              ...(window && window > 0 ? { contextWindowTokens: window } : {}),
            },
            tools: { finalSurface: 'declared_only', declaredServerNames: [native.serverName], catCafeSchemas: [] },
            providerNativeVisibility: 'unknown',
          });
          const semanticCompletion = new AbortController();
          const run = createAgentAdapterNativeProcess(() => ({
            semanticCompletionSignal: semanticCompletion.signal,
            command,
            cwd: native.options.workingDirectory,
            env: loopback ? { ...native.env, ...codexLoopbackProxyEnvironment({}, {}) } : native.env,
            args,
            stdinInput: prompt,
            invocationId: options.invocationId,
            onFailure: scope.recordNativeExitDetail,
            ...(options.parentSpan ? { parentSpan: options.parentSpan } : {}),
            ...(options.livenessProbe
              ? { livenessProbe: { ...options.livenessProbe, stallTerminationMode: 'interrupt-first' as const } }
              : {}),
            async assertLaunchCurrent() {
              await native.assertLaunchCurrent();
              assertAccount();
            },
          }));
          for await (const frame of await run(input, active)) {
            if (!active.aborted) await native.assertCurrent();
            if (frame.kind === 'record' && (frame.value as { type?: unknown } | null)?.type === 'turn.completed')
              semanticCompletion.abort();
            if (frame.kind === 'exit' || !active.aborted) yield frame;
          }
        } finally {
          native.dispose();
        }
      })();
      return windowsScope
        ? { [Symbol.asyncIterator]: () => bindWindowsProviderHostScope(() => stream, windowsScope) }
        : stream;
    },
  };
}

/** Exec uses the frozen account, workspace and tool policy for the admitted carrier. */
export function grantAgentAdapterCodexExec(
  request: Parameters<AgentAdapterRuntimeGrant>[0],
): AgentAdapterNativeRuntime | undefined {
  const scope = request.hostSession;
  if (!scope || !request.catId || request.activationSignal.aborted) return;
  if (scope.hostOptions?.pluginNativeLaunch?.sandbox.kind === 'scoped-member') return grantScopedCodexExec(request);
  const key = JSON.stringify([request.catId, scope.sessionId]);
  let sessions = activations.get(request.activationSignal);
  if (request.action === 'release') {
    sessions?.delete(key);
    return;
  }

  const options = scope.hostOptions;
  const account = scope.executionAccount;
  const captured = options?.codexAccountLaunch;
  const isFirstPartyCli =
    options?.executionPreferences?.clientId === 'openai' &&
    (!options.executionPreferences.carrier || options.executionPreferences.carrier === 'cli');
  const admitsImages =
    isFirstPartyCli && options?.executionPreferences?.carrier === 'cli' && !options.toolExecutionPolicy;
  if (
    !options ||
    options.pluginNativeLaunch ||
    options.boundedWatcher ||
    options.liveCompanion ||
    options.contentBlocks?.some((block) => block.type !== 'text' && !(admitsImages && block.type === 'image')) ||
    !isAbsolute(scope.cwd) ||
    (!isFirstPartyCli &&
      (!account ||
        !captured ||
        captured.authMode !== account.authType ||
        captured.accountRef !== account.accountRef ||
        captured.accountRevision !== account.accountRevision ||
        options.toolExecutionPolicy ||
        options.requiredTools?.length ||
        options.cliConfigArgs?.length))
  )
    return;

  if (!isFirstPartyCli && captured) {
    const legacyOauth = captured.authMode === 'oauth';
    if (
      legacyOauth
        ? !options.executionAccountProjectRoot || !isAbsolute(options.executionAccountProjectRoot)
        : captured.managed ||
          !options.codexGatewayCredentialVersion ||
          options.codexLaunchPolicy?.sandboxMode !== 'read-only' ||
          options.codexLaunchPolicy.approvalPolicy !== 'never'
    )
      return;
  }

  const model = options.executionPreferences?.model ?? scope.model;
  const cwd = codexCanonicalPath(scope.cwd, scope.cwd);
  type CodexReadAccount = {
    authKind: 'oauth' | 'api_key' | 'native';
    launch?: ReturnType<typeof resolveCodexAccountLaunch>;
    baseUrl?: string;
    apiKey?: string;
    credentialVersion: string;
    loopback?: boolean;
    proxyEnv?: Record<string, string>;
    workspaceId?: string;
  };
  const readAccount = (): CodexReadAccount => {
    const profile = account
      ? resolveByAccountRef(
          options.executionAccountProjectRoot ?? captured?.accountOwnerRoot ?? cwd,
          account.accountRef,
        )
      : undefined;
    if (isFirstPartyCli && (!account || !captured || !profile || profile.syntheticNative)) {
      if (!options.executionPreferences?.nativeAuthentication && account) {
        throw new Error('Codex execution account is unavailable');
      }
      return { authKind: 'native', credentialVersion: 'native' };
    }
    const boundCaptured = captured!;
    const boundAccount = account!;
    const oauthMode = boundCaptured.authMode === 'oauth';
    if (
      profile?.client !== 'openai' ||
      profile.authType !== boundAccount.authType ||
      validateRuntimeProviderBinding('openai', profile, model)
    )
      throw new Error('Codex execution account is unavailable');
    const launch = resolveCodexAccountLaunch(profile, { cwd, ...(oauthMode ? { authMode: 'oauth' as const } : {}) });
    if (
      launch.accountRevision !== boundCaptured.accountRevision ||
      launch.accountOwnerRoot !== boundCaptured.accountOwnerRoot
    )
      throw new Error('Codex execution account changed');
    if (oauthMode) {
      if (profile.baseUrl || profile.apiKey) throw new Error('Codex OAuth requires the native OpenAI login');
      const login = inspectCodexLogin(launch.credentialHome, cwd);
      if (login.status !== 'ready') throw new Error('codex_oauth_login_unavailable');
      return {
        authKind: 'oauth',
        launch,
        credentialVersion: createHash('sha256')
          .update(JSON.stringify([login.identity.userId, login.identity.workspaceId]))
          .digest('hex'),
        workspaceId: login.identity.workspaceId,
      };
    }
    if (profile.syntheticNative || !profile.apiKey || !profile.baseUrl)
      throw new Error('Codex gateway account is unavailable');
    const url = new URL(profile.baseUrl);
    if (
      (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) ||
      url.username ||
      url.password ||
      url.hash ||
      url.search ||
      codexApiSharesConversationState(profile.authType, profile.baseUrl)
    )
      throw new Error('Codex gateway account is unavailable');
    const credentialVersion = codexGatewayCredentialVersion(profile.baseUrl, profile.apiKey);
    if (credentialVersion !== options.codexGatewayCredentialVersion) throw new Error('Codex execution account changed');
    return {
      authKind: 'api_key',
      launch,
      baseUrl: profile.baseUrl,
      apiKey: profile.apiKey,
      credentialVersion,
      loopback: url.protocol === 'http:',
      proxyEnv: codexAccountProxyEnvironment(profile.envVars, url.protocol === 'http:'),
    };
  };
  // Native OAuth shares the account's history. Only resume IDs observed for this saved member,
  // conversation, account and physical workspace, including across a plugin activation.
  const bindingsRoot = join(resolveCatCafeDataRoot(process.env.CAT_CAFE_DATA_DIR, homedir()), 'codex-adapter-bindings');
  const bindingPath = (credentialVersion: string, id: string) =>
    join(
      bindingsRoot,
      createHash('sha256')
        .update(
          JSON.stringify([key, scope.instructions, cwd, captured?.accountRevision ?? 'native', credentialVersion, id]),
        )
        .digest('hex'),
    );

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
          throw new Error('Codex session request is outside the Host grant');
        const { authKind, launch, baseUrl, credentialVersion } = readAccount();
        const home =
          authKind === 'api_key' && baseUrl && launch
            ? resolveCodexApiExecutionHome(launch, baseUrl, cwd, {})
            : (launch?.credentialHome ?? homedir());
        if (authKind === 'oauth') {
          if ((await realpath(scope.cwd)) !== cwd) throw new Error('Codex workspace changed');
          const resume = input.resumeNativeSessionId;
          if (
            resume &&
            !isFirstPartyCli &&
            !(await access(bindingPath(credentialVersion, resume)).then(
              () => true,
              (error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT') return false;
                throw error;
              },
            ))
          )
            return {};
        } else if (authKind === 'api_key') {
          await mkdir(join(home, 'tmp'), { recursive: true, mode: 0o700 });
        }
        signal.throwIfAborted();
        request.activationSignal.throwIfAborted();
        sessions ??= activations.get(request.activationSignal);
        if (!sessions) activations.set(request.activationSignal, (sessions = new Map()));
        sessions.set(key, { cwd, home, credentialVersion, firstPartyCli: isFirstPartyCli, authKind });
        return {
          ...(isFirstPartyCli ? { allowTools: true } : {}),
          ...(input.resumeNativeSessionId ? { nativeSessionId: input.resumeNativeSessionId } : {}),
        };
      },
    };
  }
  if (request.action !== 'startTurn') return;
  const session = sessions?.get(key);
  if (!session || (scope.nativeSessionId !== undefined && !nativeId.test(scope.nativeSessionId))) return;
  let launched = false;
  let readNativeUsage: Awaited<ReturnType<typeof captureCodexCliContext>>;
  let servedModel: ReturnType<typeof createCodexServedModelTracker> | undefined;
  const approveLaunch = async (
    { hostSessionId, args, stdin, nativeLaunch }: Parameters<NonNullable<AgentAdapterNativeRuntime['run']>>[0],
    stageImageArgs: () => Promise<string[]>,
  ) => {
    const prefix = scope.nativeSessionId ? ['exec', 'resume', scope.nativeSessionId] : ['exec'];
    const instructions = `developer_instructions=${JSON.stringify(scope.instructions)}`;
    const expected = [
      ...prefix,
      '--json',
      '-c',
      instructions,
      ...(scope.model ? ['--model', scope.model] : []),
      '--',
      '-',
    ];
    if (
      launched ||
      hostSessionId !== scope.sessionId ||
      typeof stdin !== 'string' ||
      stdin !== scope.prompt ||
      args.length !== expected.length ||
      args.some((value, index) => value !== expected[index])
    )
      throw new Error('Codex process request is outside the Host grant');
    launched = true;
    const { authKind, launch, baseUrl, apiKey, credentialVersion, loopback, proxyEnv, workspaceId } = readAccount();
    const home =
      authKind === 'api_key' && baseUrl && launch
        ? resolveCodexApiExecutionHome(launch, baseUrl, cwd, {})
        : (launch?.credentialHome ?? homedir());
    if (home !== session.home || cwd !== session.cwd || credentialVersion !== session.credentialVersion)
      throw new Error('Codex session account or workspace changed');
    if (authKind === 'oauth' && !session.firstPartyCli && scope.nativeSessionId)
      await access(bindingPath(credentialVersion, scope.nativeSessionId));
    const command = resolveCliCommand('codex');
    if (!command) throw new Error('Codex executable is unavailable');

    const readOnly = session.firstPartyCli ? options.toolExecutionPolicy?.mode === 'read_only' : true;
    const speed = resolveCodexSpeedWire(nativeLaunch?.serviceTier);
    const imageArgs = await stageImageArgs();
    const sandboxMode = readOnly ? 'read-only' : (options.codexLaunchPolicy?.sandboxMode ?? 'danger-full-access');
    const approvalPolicy = readOnly ? 'never' : (options.codexLaunchPolicy?.approvalPolicy ?? 'never');
    const codexMcp =
      session.firstPartyCli && !readOnly && options.callbackEnv
        ? await buildCodexMcpLaunch(options.callbackEnv, cwd, options.frozenCodexMcpInput)
        : { args: [], bearerEnv: {} };
    const effort = session.firstPartyCli
      ? resolveCliEffortOverride(
          'openai',
          model ?? '',
          options.executionPreferences?.effort ?? '',
          options.reasoningEffortOverride,
        ).effective
      : '';
    const window =
      options.contextNativeWindowTokens === undefined
        ? options.contextCapacity?.windowTokens
        : options.contextNativeWindowTokens;

    const hostArgs = session.firstPartyCli
      ? [
          ...prefix,
          '--json',
          '--skip-git-repo-check',
          ...(readOnly
            ? [
                '--ignore-user-config',
                '--disable',
                'hooks',
                '--disable',
                'plugins',
                '--disable',
                'apps',
                '-c',
                'sandbox_mode="read-only"',
                '-c',
                'approval_policy="never"',
                '-c',
                'features.shell_tool=false',
                '-c',
                'web_search="disabled"',
                '-c',
                'mcp_servers={}',
              ]
            : [
                '-c',
                `sandbox_mode=${JSON.stringify(sandboxMode)}`,
                '-c',
                `approval_policy=${JSON.stringify(approvalPolicy)}`,
                ...CODEX_DESKTOP_ISOLATION_ARGS,
                ...codexMcp.args,
              ]),
          '-c',
          instructions,
          ...(effort ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
          ...(speed.kind === 'inherit'
            ? []
            : ['-c', 'service_tier=' + JSON.stringify(speed.kind === 'standard' ? 'default' : 'fast')]),
          ...(window && window > 0
            ? [
                '-c',
                `model_context_window=${String(window)}`,
                '-c',
                `model_auto_compact_token_limit=${String(deriveAutoCompactTokenLimit(window))}`,
              ]
            : []),
          ...buildCodexModelCatalogArgs(model ?? '', {
            carrier: 'exec_json',
            nativeContextWindowTokens: window,
            updatePlanEnabled: false,
          }),
          ...(loopback ? ['-c', 'features.respect_system_proxy=false'] : []),
          ...(authKind === 'oauth'
            ? [
                '-c',
                'model_provider="openai"',
                '-c',
                'forced_login_method="chatgpt"',
                '-c',
                'cli_auth_credentials_store="file"',
                '-c',
                `forced_chatgpt_workspace_id=${JSON.stringify(workspaceId)}`,
              ]
            : authKind === 'api_key'
              ? [
                  '-c',
                  'model_provider="custom"',
                  '-c',
                  'model_providers.custom.name="Custom API Key"',
                  '-c',
                  `model_providers.custom.base_url=${JSON.stringify(baseUrl)}`,
                  '-c',
                  'model_providers.custom.wire_api="responses"',
                  '-c',
                  'model_providers.custom.env_key="OPENAI_API_KEY"',
                  '-c',
                  'model_providers.custom.requires_openai_auth=false',
                ]
              : []),
          ...(model ? (authKind === 'api_key' ? ['-c', `model=${JSON.stringify(model)}`] : ['--model', model]) : []),
          ...imageArgs,
          '--',
          '-',
        ]
      : [
          ...prefix,
          '--json',
          '--skip-git-repo-check',
          '--ignore-user-config',
          '--disable',
          'hooks',
          '--disable',
          'plugins',
          '-c',
          instructions,
          '-c',
          'sandbox_mode="read-only"',
          '-c',
          'approval_policy="never"',
          '-c',
          'features.shell_tool=false',
          ...(authKind === 'oauth'
            ? [
                '--disable',
                'unified_exec',
                '--disable',
                'apps',
                '--disable',
                'browser_use',
                '--disable',
                'multi_agent',
                '--disable',
                'multi_agent_v2',
                '--disable',
                'skill_mcp_dependency_install',
              ]
            : []),
          '-c',
          'web_search="disabled"',
          '-c',
          authKind === 'oauth'
            ? `mcp_servers={clowder_workspace={command=${JSON.stringify(process.execPath)},args=${JSON.stringify([
                fileURLToPath(new URL('./codex-workspace-read-server.js', import.meta.url)),
                cwd,
              ])},enabled_tools=["read_workspace_file"]}}`
            : 'mcp_servers={}',
          '-c',
          'apps._default.enabled=false',
          ...(loopback ? ['-c', 'features.respect_system_proxy=false'] : []),
          ...(authKind === 'oauth'
            ? [
                '--ignore-rules',
                '-c',
                'model_provider="openai"',
                '-c',
                'forced_login_method="chatgpt"',
                '-c',
                'cli_auth_credentials_store="file"',
                '-c',
                `forced_chatgpt_workspace_id=${JSON.stringify(workspaceId)}`,
              ]
            : [
                '-c',
                'model_provider="custom"',
                '-c',
                'model_providers.custom.name="Custom API Key"',
                '-c',
                `model_providers.custom.base_url=${JSON.stringify(baseUrl)}`,
                '-c',
                'model_providers.custom.wire_api="responses"',
                '-c',
                'model_providers.custom.env_key="OPENAI_API_KEY"',
                '-c',
                'model_providers.custom.requires_openai_auth=false',
              ]),
          ...(model ? ['--model', model] : []),
          '--',
          '-',
        ];
    const baseEnvInput = {
      PATH: process.env.PATH ?? '',
      SystemRoot: process.env.SystemRoot ?? null,
      ComSpec: process.env.ComSpec ?? null,
      PATHEXT: process.env.PATHEXT ?? null,
      HOME: authKind === 'api_key' ? dirname(home) : homedir(),
      USERPROFILE: authKind === 'api_key' ? dirname(home) : homedir(),
      TEMP: authKind === 'api_key' ? join(home, 'tmp') : (process.env.TEMP ?? null),
      TMP: authKind === 'api_key' ? join(home, 'tmp') : (process.env.TMP ?? null),
      TMPDIR: authKind === 'api_key' ? join(home, 'tmp') : (process.env.TMPDIR ?? null),
      ...(authKind !== 'api_key' && process.env.ProgramData ? { ProgramData: process.env.ProgramData } : {}),
      ...(authKind === 'native' && process.env.CODEX_HOME ? { CODEX_HOME: process.env.CODEX_HOME } : {}),
      ...codexMcp.bearerEnv,
      ...proxyEnv,
    };
    const env = launch
      ? finalizeCodexAccountEnvironment(launch, {
          env: baseEnvInput,
          ...(apiKey ? { selectedApiEnv: { OPENAI_API_KEY: apiKey } } : {}),
          cwd,
          args: hostArgs,
          ...(authKind === 'api_key' ? { executionHome: home } : {}),
        })
      : mergeNativeLaunchEnv(baseEnvInput, nativeLaunch?.env);
    await options.beforeProviderLaunch?.({
      v: 1,
      message: { body: stdin },
      nativeInstructions: [{ body: scope.instructions, injectionDecision: 'native_l0_compiled' }],
      runtime: {
        provider: 'openai',
        carrier: 'exec_json',
        protocol: 'exec_json',
        ...(model ? { model } : {}),
        ...(effort ? { reasoningEffort: effort } : {}),
        ...(readOnly ? { toolExecutionPolicy: 'read_only' as const } : {}),
      },
      tools: session.firstPartyCli
        ? { finalSurface: 'declared_only', declaredServerNames: codexMcp.declaredServerNames ?? [], catCafeSchemas: [] }
        : { finalSurface: 'unknown' },
      providerNativeVisibility: 'unknown',
    });
    // Custom gateways own their telemetry and must never enter OpenAI trace attribution.
    if (
      session.firstPartyCli &&
      scope.recordNativeServedModel &&
      authKind !== 'api_key' &&
      options.codexLaunchPolicy?.servedModelObservation !== 'off'
    ) {
      const codexHome = env.CODEX_HOME || join(env.HOME ?? homedir(), '.codex');
      try {
        const config = readCodexLaunchProjection(codexHome, cwd, hostArgs).config;
        if (
          (config.model_provider === undefined || config.model_provider === 'openai') &&
          config.openai_base_url === undefined &&
          config.chatgpt_base_url === undefined
        )
          servedModel = createCodexServedModelTracker();
      } catch {
        // An incomplete endpoint projection cannot opt a native launch into trace logging.
      }
    }
    if (session.firstPartyCli && scope.recordNativeUsage) {
      const codexHome = env.CODEX_HOME || join(env.HOME ?? homedir(), '.codex');
      readNativeUsage = await captureCodexCliContext(join(codexHome, 'sessions'), scope.nativeSessionId, stdin);
    }
    return {
      command,
      cwd,
      env: servedModel ? { ...env, RUST_LOG: mergeRustLogDirective(undefined) } : env,
      args: hostArgs,
      stdinInput: stdin,
      ...(servedModel ? { onStderrLine: servedModel.onStderrLine, retainStderrLine: retainCodexDiagnosticLine } : {}),
      invocationId: options.invocationId,
      onFailure: scope.recordNativeExitDetail,
      onLivenessWarning: scope.recordNativeLivenessWarning,
      ...(options.parentSpan ? { parentSpan: options.parentSpan } : {}),
      ...(options.livenessProbe
        ? { livenessProbe: { ...options.livenessProbe, stallTerminationMode: 'interrupt-first' as const } }
        : {}),
      async assertLaunchCurrent() {
        request.activationSignal.throwIfAborted();
        const current = readAccount();
        if (current.credentialVersion !== credentialVersion || codexCanonicalPath(scope.cwd, scope.cwd) !== cwd)
          throw new Error('Codex execution account or workspace changed');
        if (!sameCodexAccountProxyEnvironment(current.proxyEnv, proxyEnv))
          throw new Error('Codex selected account proxy configuration changed');
      },
    };
  };
  const windowsScope = windowsProviderHostScopeFor(options.invocationId);
  return {
    async run(input, signal) {
      const lifetime = AbortSignal.any([signal, request.activationSignal]);
      const images = admitsImages ? options.contentBlocks?.filter((block) => block.type === 'image') : undefined;
      const rememberOAuthBinding = session.authKind === 'oauth' && !scope.nativeSessionId;
      const semanticCompletion = session.firstPartyCli ? new AbortController() : undefined;
      const launch = (stageImageArgs: () => Promise<string[]>) =>
        createAgentAdapterNativeProcess(async (request) => ({
          ...(await approveLaunch(request, stageImageArgs)),
          semanticCompletionSignal: semanticCompletion?.signal,
        }))(input, lifetime);
      const observeNativeRun = async function* (
        stream: Awaited<ReturnType<NonNullable<AgentAdapterNativeRuntime['run']>>>,
      ) {
        let acceptedSession: string | undefined;
        let active = false;
        let completed = false;
        let ambiguous = false;
        let stdoutTurnId: string | undefined;
        for await (const frame of stream) {
          if (frame.kind === 'record' && !lifetime.aborted) {
            const event = frame.value as { type?: string; thread_id?: string; turn_id?: string } | null;
            if (
              event?.type === 'thread.started' &&
              typeof event.thread_id === 'string' &&
              nativeId.test(event.thread_id)
            ) {
              if (rememberOAuthBinding) {
                await mkdir(bindingsRoot, { recursive: true, mode: 0o700 });
                await writeFile(bindingPath(session.credentialVersion, event.thread_id), '', { mode: 0o600 });
              }
              ambiguous ||=
                acceptedSession !== undefined ||
                (scope.nativeSessionId !== undefined && scope.nativeSessionId !== event.thread_id);
              acceptedSession = event.thread_id;
            } else if (event?.type === 'turn.started') {
              ambiguous ||= active || completed || !acceptedSession;
              active = true;
              if (typeof event.turn_id === 'string' && event.turn_id) stdoutTurnId = event.turn_id;
            } else if (event?.type === 'turn.completed') {
              ambiguous ||=
                !active ||
                completed ||
                (event.thread_id !== undefined && event.thread_id !== acceptedSession) ||
                (stdoutTurnId !== undefined && event.turn_id !== undefined && event.turn_id !== stdoutTurnId);
              completed = true;
              // Let the shared process drain reap a CLI that stays alive after its own accepted terminal.
              if (!ambiguous) semanticCompletion?.abort();
            } else if (event?.type === 'turn.failed') {
              ambiguous = true;
            }
          }
          if (
            frame.kind === 'exit' &&
            frame.code === 0 &&
            acceptedSession &&
            completed &&
            !ambiguous &&
            !lifetime.aborted
          ) {
            const usage = await readNativeUsage?.(acceptedSession, Date.now(), stdoutTurnId).catch(() => undefined);
            if (usage && !lifetime.aborted) scope.recordNativeUsage?.(usage);
            const latest = servedModel?.latest();
            const facts = servedModel?.snapshot();
            if (
              facts &&
              latest &&
              !lifetime.aborted &&
              (!latest.promptCacheKey || latest.promptCacheKey === acceptedSession)
            ) {
              scope.recordNativeServedModel?.({ ...facts, carrier: 'exec', eventType: latest.eventType });
            }
          }
          yield frame;
        }
      };
      const stream = await launchWithVerifiedMessageImages(
        {
          images,
          signal: lifetime,
          uploadDir: options.uploadDir,
          resolveTrustedImagePath: options.resolveTrustedImagePath,
          onRejected: scope.recordNativeLaunchRejected,
          createDirectory: () => mkdtemp(join(tmpdir(), 'codex-cli-image-input-')),
          validate(images) {
            if (images.some(({ mimeType }) => mimeType === 'image/svg+xml')) {
              throw new VerifiedMessageImageError('image_input_invalid', 'Codex CLI 图片需为 PNG/JPEG/GIF/WebP 格式。');
            }
          },
        },
        async (stageImages) => {
          const stream = await launch(async () =>
            stageImages ? (await stageImages()).paths.flatMap((path) => ['--image', path]) : [],
          );
          return semanticCompletion || rememberOAuthBinding || readNativeUsage || servedModel
            ? observeNativeRun(stream)
            : stream;
        },
      );
      return windowsScope
        ? {
            [Symbol.asyncIterator]: () =>
              bindWindowsProviderHostScope(() => stream[Symbol.asyncIterator](), windowsScope),
          }
        : stream;
    },
  };
}
