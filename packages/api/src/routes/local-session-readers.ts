import { stat } from 'node:fs/promises';
import { type CatConfig, catRegistry } from '@cat-cafe/shared';
import type { AgentAdapterControlProcess, AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { validateRuntimeProviderBinding } from '../config/account-resolver.js';
import { usesNativeToolConfiguration } from '../config/cat-account-binding.js';
import { resolveCatRuntimeAccount } from '../config/cat-runtime-account.js';
import { captureCodexCliAccount, finalizeCodexAccountEnvironment } from '../config/codex-account-environment.js';
import { readCodexAccountIdentity, sameCodexIdentity } from '../config/codex-account-identity.js';
import {
  CODEX_API_DEFAULT_BASE_URL,
  codexApiSharesConversationState,
  resolveCodexAccountLaunch,
  resolveCodexApiExecutionHome,
} from '../config/codex-account-launch.js';
import { codexManagedLaunchArgs } from '../config/codex-managed-launch.js';
import { resolveCodexSharedStateRoots } from '../config/codex-shared-state.js';
import { captureExecutionEnvironment } from '../domains/cats/services/agents/invocation/execution-environment.js';
import type { LocalSessionReadInput, ProviderNativeControlScope } from '../domains/cats/services/types.js';
import { openDeclaredAgentConnection } from '../domains/plugin/declared/agent-adapter/launch/agent-opening-process.js';
import { codexAppServerClientId } from '../domains/plugin/declared/agent-adapter-official-clients.js';
import { resolveActiveProjectRoot } from '../utils/active-project-root.js';
import { pathsEqual } from '../utils/project-path.js';

export function grantCodexLocalSessions(
  catId: string,
  scope: LocalSessionReadInput,
  declared: Parameters<typeof withScopedCodexControlProcess>[2],
): AgentAdapterNativeRuntime {
  const config = catRegistry.tryGet(catId)?.config;
  if (
    !config ||
    config.clientId !== codexAppServerClientId ||
    (config.carrier !== 'cli' && config.carrier !== 'app_server')
  )
    throw new Error('Codex local history is outside the selected member');
  return {
    withControlProcess: (signal, run) => withScopedCodexControlProcess(config, scope, declared, signal, run),
  };
}

/** Open the caller's already-admitted member account and working directory. */
export async function withScopedCodexControlProcess<Result>(
  config: CatConfig,
  input: LocalSessionReadInput,
  declared: Parameters<typeof openDeclaredAgentConnection>[0] | undefined,
  requested: AbortSignal,
  run: (control: AgentAdapterControlProcess) => Promise<Result>,
  publishReview?: AgentAdapterControlProcess['publishReview'],
): Promise<Result> {
  if (!declared) throw new Error('Declared Codex control process is unavailable');
  const signal = AbortSignal.any([requested, AbortSignal.timeout(input.timeoutMs)]);
  signal.throwIfAborted();
  const { cwd, account } = input;
  const launchEnv = captureExecutionEnvironment(config, account ?? null);
  const env = { ...process.env, ...launchEnv };
  const descriptor = resolveCodexAccountLaunch(account ?? { id: 'codex', authType: 'oauth', syntheticNative: true }, {
    cwd,
    env,
  });
  const baseUrl = account?.baseUrl ?? CODEX_API_DEFAULT_BASE_URL;
  const shared = codexApiSharesConversationState(descriptor.authMode, baseUrl)
    ? resolveCodexSharedStateRoots(descriptor.accountOwnerRoot)
    : undefined;
  const executionHome =
    descriptor.authMode === 'api_key' && !shared
      ? resolveCodexApiExecutionHome(descriptor, baseUrl, cwd, {})
      : undefined;
  const gatewayKey = config.carrier === 'cli' && executionHome ? account?.apiKey : undefined;
  const gateway =
    gatewayKey && account
      ? captureCodexCliAccount({
          descriptor,
          account,
          accountEnv: launchEnv,
          cwd,
          projectRoot: resolveActiveProjectRoot(),
          model: config.defaultModel,
        })
      : undefined;
  gateway?.assertCurrent();
  const home = shared?.stateRoot ?? executionHome ?? descriptor.credentialHome;
  if (!(await stat(home)).isDirectory()) throw new Error('Codex local history is unavailable for this member');
  const sqliteHome = shared?.sqliteHome ?? executionHome ?? descriptor.sqliteHome;
  const args = [
    'app-server',
    '--config',
    'mcp_servers={}',
    '--config',
    'features.plugins=false',
    '--config',
    'features.hooks=false',
    '--config',
    'features.apps=false',
    ...(descriptor.authMode === 'api_key' ? ['--config', 'cli_auth_credentials_store="ephemeral"'] : []),
    ...codexManagedLaunchArgs(descriptor, input.cliConfigArgs ?? []),
    '--config',
    `sqlite_home=${JSON.stringify(sqliteHome)}`,
  ];
  const system = Object.fromEntries(
    [
      'SystemRoot',
      'WINDIR',
      'ComSpec',
      'PATHEXT',
      'PATH',
      'HOME',
      'USERPROFILE',
      'APPDATA',
      'LOCALAPPDATA',
      'TMP',
      'TEMP',
    ].flatMap((key) => (env[key] === undefined ? [] : [[key, env[key]]])),
  );
  const accountEnv = finalizeCodexAccountEnvironment(descriptor, {
    args,
    cwd,
    env: system,
    ...(gateway && { selectedApiEnv: { OPENAI_API_KEY: gatewayKey ?? null } }),
    ...(executionHome ? { executionHome } : {}),
  });
  // The CLI records this provider on the thread. The control process gets the same selected
  // gateway through its existing launch recipe and private environment slots.
  const gatewayArgs = gateway
    ? [
        '--config',
        'model_provider="custom"',
        '--config',
        'model_providers.custom.name="Custom API Key"',
        '--config',
        `model_providers.custom.base_url=${JSON.stringify(baseUrl)}`,
        '--config',
        'model_providers.custom.wire_api="responses"',
        '--config',
        'model_providers.custom.env_key="OPENAI_API_KEY"',
        '--config',
        'model_providers.custom.requires_openai_auth=false',
      ]
    : [];
  const credentialSlot = descriptor.authMode === 'api_key' && Boolean(accountEnv.CODEX_API_KEY);
  const child = await openDeclaredAgentConnection(declared, {
    args: [...args, ...gatewayArgs],
    cwd,
    invocationId: input.invocationId,
    signal,
    recipe: { kind: 'control' },
    env: { ...accountEnv, CODEX_HOME: home, CODEX_SQLITE_HOME: sqliteHome },
    async assertCurrent() {
      gateway?.assertCurrent();
      signal.throwIfAborted();
    },
  });
  let abort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    signal.throwIfAborted();
    return await Promise.race([
      run({
        process: child,
        account: {
          mode: descriptor.authMode,
          cwd,
          stateDirectory: sqliteHome,
          principalScopeId: descriptor.identity?.workspaceId,
          ...(credentialSlot && { credentialSlot: true as const }),
        },
        readCurrentPrincipal:
          descriptor.identity &&
          (async () => {
            const current = readCodexAccountIdentity(descriptor.credentialHome);
            if (!current || !sameCodexIdentity(descriptor.identity, current))
              throw new Error('codex_native_account_configuration_conflict:account_identity');
            return { email: current.email };
          }),
        publishReview,
      }),
      aborted,
    ]);
  } finally {
    signal.removeEventListener('abort', abort);
    await child.terminate();
  }
}

/** Project the selected account; native mutation requires the managed roots captured by the source session. */
export function withSelectedCodexControlAccount<Result>(
  config: CatConfig,
  input: { cwd: string; invocationId: string; timeoutMs: number; scope?: ProviderNativeControlScope },
  declared: Parameters<typeof openDeclaredAgentConnection>[0] | undefined,
  signal: AbortSignal,
  run: (control: AgentAdapterControlProcess) => Promise<Result>,
  publishReview?: AgentAdapterControlProcess['publishReview'],
) {
  const { cwd, scope } = input;
  const account = resolveCatRuntimeAccount(resolveActiveProjectRoot(), config.id, 'openai', config);
  if (
    account
      ? validateRuntimeProviderBinding('openai', account, config.defaultModel)
      : !usesNativeToolConfiguration(config)
  )
    throw new Error('Native control account is unavailable');
  if (scope) {
    const boundary = scope.source.hostExecutionBoundary;
    if (
      !boundary?.accountStateRoot ||
      !boundary.accountOwnerRoot ||
      account?.authType !== 'oauth' ||
      !account.codex ||
      account.id !== boundary.accountRef
    )
      throw new Error('Native control has no matching managed account');
    const launch = resolveCodexAccountLaunch(account, {
      cwd,
      env: { ...process.env, ...captureExecutionEnvironment(config, account) },
    });
    if (
      !pathsEqual(launch.stateRoot, boundary.accountStateRoot) ||
      !pathsEqual(launch.accountOwnerRoot, boundary.accountOwnerRoot)
    )
      throw new Error('Native control account roots changed');
  }
  return withScopedCodexControlProcess(
    config,
    { ...input, ...(account && { account }) },
    declared,
    signal,
    run,
    publishReview,
  );
}
