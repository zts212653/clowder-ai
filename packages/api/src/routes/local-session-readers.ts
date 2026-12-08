import { stat } from 'node:fs/promises';
import type { CatConfig } from '@cat-cafe/shared';
import type { AgentAdapterControlProcess } from '@clowder-ai/agent-contract';
import { finalizeCodexAccountEnvironment } from '../config/codex-account-environment.js';
import {
  CODEX_API_DEFAULT_BASE_URL,
  codexApiSharesConversationState,
  resolveCodexAccountLaunch,
  resolveCodexApiExecutionHome,
} from '../config/codex-account-launch.js';
import { validateCodexNativeAccount } from '../config/codex-account-native-validation.js';
import { codexManagedLaunchArgs } from '../config/codex-managed-launch.js';
import { resolveCodexSharedStateRoots } from '../config/codex-shared-state.js';
import { captureExecutionEnvironment } from '../domains/cats/services/agents/invocation/execution-environment.js';
import type { LocalSessionReadInput } from '../domains/cats/services/types.js';
import { openDeclaredAgentConnection } from '../domains/plugin/declared/agent-adapter/agent-opening-process.js';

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
    ...(executionHome ? { executionHome } : {}),
  });
  const child = await openDeclaredAgentConnection(declared, {
    args,
    cwd,
    invocationId: input.invocationId,
    signal,
    env: { ...accountEnv, CODEX_HOME: home, CODEX_SQLITE_HOME: sqliteHome },
    assertCurrent: async () => signal.throwIfAborted(),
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
        verifyAccount: (request) =>
          validateCodexNativeAccount(request, {
            authMode: descriptor.authMode,
            sqliteHome,
            cwd,
            apiKey: accountEnv.CODEX_API_KEY ?? undefined,
            credentialHome: descriptor.credentialHome,
            identity: descriptor.identity,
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
