import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { CatConfig } from '@cat-cafe/shared';
import { usesNativeToolConfiguration } from '../config/cat-account-binding.js';
import { finalizeCodexAccountEnvironment } from '../config/codex-account-environment.js';
import {
  CODEX_API_DEFAULT_BASE_URL,
  codexApiSharesConversationState,
  resolveCodexAccountLaunch,
  resolveCodexApiExecutionHome,
} from '../config/codex-account-launch.js';
import { codexManagedLaunchArgs } from '../config/codex-managed-launch.js';
import { resolveCodexSharedStateRoots } from '../config/codex-shared-state.js';
import { captureExecutionEnvironment } from '../domains/cats/services/agents/invocation/execution-environment.js';
import {
  type CodexAppServerNativeRpcClient,
  runCodexAppServerInitializedRpc,
} from '../domains/cats/services/agents/providers/CodexAppServerNativeRpc.js';
import { bindCodexAccountConfiguration } from '../domains/cats/services/agents/providers/codex-app-server-account-configuration.js';
import {
  createDirectAgentCarrierSession,
  type DirectAgentCarrierSessionDeps,
} from '../domains/cats/services/agents/providers/DirectAgentCarrierSession.js';
import { claudeLocalConfigRoot } from '../domains/cats/services/session/import/claude-transcript-path.js';
import type { LocalSessionReadInput } from '../domains/cats/services/types.js';
import { resolveCodexExecutable } from '../domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-process.js';

export function resolveClaudeLocalHistoryRoot(
  config: CatConfig,
  account: LocalSessionReadInput['account'],
): string | undefined {
  if (config.carrier === 'sdk') return claudeLocalConfigRoot();
  const env = captureExecutionEnvironment(config, account ?? null);
  const native = account?.syntheticNative || usesNativeToolConfiguration(config);
  const home = env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] ?? homedir();
  const root = env.CLAUDE_CONFIG_DIR ?? (native ? (process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude')) : undefined);
  if (root !== undefined && !isAbsolute(root)) throw new Error('Claude Code config directory must be absolute');
  return root;
}

/** Compatibility for installed official Codex adapters without the optional local history operations. */
export async function readCodexLocalHistory<T>(
  config: CatConfig,
  input: LocalSessionReadInput,
  run: (client: CodexAppServerNativeRpcClient) => Promise<T>,
): Promise<T> {
  const signal = AbortSignal.timeout(input.timeoutMs);
  const wire = await openScopedCodexAppServerWire(config, input, signal);
  return runCodexAppServerInitializedRpc({ wire, signal, timeoutMs: input.timeoutMs, run });
}

/** Open the caller's already-admitted member account and working directory. */
export async function openScopedCodexAppServerWire(
  config: CatConfig,
  input: LocalSessionReadInput,
  signal: AbortSignal = AbortSignal.timeout(input.timeoutMs),
  deps?: DirectAgentCarrierSessionDeps,
) {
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
  const command = await resolveCodexExecutable(signal);
  if (!command) throw new Error('Codex CLI is unavailable');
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
  const options = {
    command,
    args,
    cwd,
    inheritParentEnv: false,
    invocationId: input.invocationId,
    signal,
    env: { ...accountEnv, CODEX_HOME: home, CODEX_SQLITE_HOME: sqliteHome },
  };
  return bindCodexAccountConfiguration(await createDirectAgentCarrierSession(options, deps), options);
}
