import { isAbsolute } from 'node:path';
import { resolveCliEffortOverride, resolveCodexSpeed, resolveCodexSpeedWire } from '@cat-cafe/shared';
import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { resolveByAccountRef, validateRuntimeProviderBinding } from '../../../../../config/account-resolver.js';
import { deriveAutoCompactTokenLimit } from '../../../../../config/cat-config-loader.js';
import { CODEX_API_DEFAULT_BASE_URL, resolveCodexAccountLaunch } from '../../../../../config/codex-account-launch.js';
import { resolveCliCommand } from '../../../../../utils/cli-resolve.js';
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
import { buildCodexModelCatalogArgs } from '../../../../cats/services/agents/providers/codex-model-catalog.js';
import { prepareCodexNativeLaunch } from '../../../../cats/services/agents/providers/codex-plugin-native-launch.js';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import { createAgentAdapterNativeProcess } from '../../agent-adapter/agent-adapter-native-process.js';
import type { AgentAdapterRuntimeGrant } from '../../agent-adapter-access.js';
import { codexAdapter } from '../../agent-adapter-official-clients.js';
import { matchesOfficialNativeSession } from '../verified-native-session-behavior.js';

export function grantAgentAdapterCodexExec(
  request: Parameters<AgentAdapterRuntimeGrant>[0],
): AgentAdapterNativeRuntime | undefined {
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
            ...(await buildCodexModelCatalogArgs(model, {
              packageRoot: request.packageRoot,
              nativeContextWindowTokens: window,
            })),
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
