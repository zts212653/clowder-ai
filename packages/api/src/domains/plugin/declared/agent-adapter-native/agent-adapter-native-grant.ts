import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { resolveKimiQuotaExecutionOwner } from '../../../../config/kimi-quota-identity.js';
import { resolveCliCommand } from '../../../../utils/cli-resolve.js';
import { isCliPlainTextResult, spawnCli } from '../../../../utils/cli-spawn.js';
import { captureTerminalInteraction } from '../../../terminal/capture-terminal-interaction.js';
import type { AgentAdapterRuntimeGrant } from '../agent-adapter-access.js';
import { matchesOfficialAgentCatalog, officialNativeClients } from '../agent-adapter-official-clients.js';
import { grantSavedAgyAcp, grantSavedAgyStdio } from './agent-adapter-agy-acp-grant.js';
import { grantSavedAgyLocalSessions } from './agent-adapter-agy-saved-launch.js';
import { grantKimiWorkspaceAcp } from './agent-adapter-kimi-acp-grant.js';
import { grantAgentAdapterKimiPrint, grantKimiCatalog } from './agent-adapter-kimi-native-grant.js';
import { grantKimiStandardAcp } from './agent-adapter-kimi-standard-acp-grant.js';
import { grantAgentAdapterOpenCodeAcp, grantOpenCodeLocalSessions } from './agent-adapter-opencode-acp-grant.js';
import { grantAgentAdapterClaudePrint } from './claude/agent-adapter-claude-native-grant.js';
import { grantClaudeLocalSessions } from './claude/agent-adapter-claude-v2-import.js';
import { grantAgentAdapterCodexExec } from './codex/agent-adapter-codex-native-grant.js';
import { grantCodexLocalSessions } from './codex/agent-adapter-codex-v2-f322.js';
import { grantDshLocalSessions } from './dsh/agent-adapter-dsh-acp-client.js';
import { grantAgentAdapterDshCli } from './dsh/agent-adapter-dsh-cli-grant.js';
import { grantAgentAdapterDshDesktopStdio } from './dsh/agent-adapter-dsh-native-grant.js';
import { resolveOpenCodeExecutable } from './opencode-run-json-execution.js';
import { matchesOfficialNativeSession } from './verified-native-session-behavior.js';

export const grantAgentAdapterNativeRuntime: AgentAdapterRuntimeGrant = (request) => {
  if (!matchesOfficialNativeSession(request)) return;
  const grant = officialNativeClients.find(
    (entry) =>
      entry.pluginId === request.pluginId &&
      entry.contributionId === request.contributionId &&
      matchesOfficialAgentCatalog(entry, request.packageProvenance),
  );
  if (!grant) return;
  const { action, catId, localSession } = request;
  if (catId && localSession && (action === 'listLocalSessions' || action === 'inspectLocalSession')) {
    const histories: Partial<Record<typeof grant.command, () => AgentAdapterNativeRuntime['localSessions']>> = {
      claude: () => grantClaudeLocalSessions(catId, localSession),
      codex: () => grantCodexLocalSessions(catId, localSession),
      opencode: () => grantOpenCodeLocalSessions(catId, localSession),
      dsh: () => grantDshLocalSessions(request),
      agy: () => grantSavedAgyLocalSessions(request)?.localSessions,
    };
    const localSessions = histories[grant.command]?.();
    return localSessions ? { localSessions } : undefined;
  }
  if (grant.command === 'dsh') return grantAgentAdapterDshCli(request) ?? grantAgentAdapterDshDesktopStdio(request);

  if (grant.command === 'agy' && ['openSession', 'startTurn', 'cancel', 'release'].includes(request.action)) {
    if (action === 'openSession' && request.hostSession?.hostOptions?.frozenAcpMcpServers?.length)
      return grantSavedAgyAcp(request);
    return (action === 'openSession' ? undefined : grantSavedAgyAcp(request)) ?? grantSavedAgyStdio(request);
  }
  if (grant.command === 'codex' && ['openSession', 'startTurn', 'release'].includes(request.action))
    return grantAgentAdapterCodexExec(request);
  if (grant.command === 'claude' && ['openSession', 'startTurn', 'release'].includes(request.action))
    return grantAgentAdapterClaudePrint(request);
  if (grant.command === 'opencode' && ['openSession', 'startTurn', 'cancel', 'release'].includes(request.action))
    return grantAgentAdapterOpenCodeAcp(request);
  if (grant.command === 'kimi' && action === 'modelCatalog') return grantKimiCatalog(request.activationSignal);
  if (grant.command === 'kimi' && ['openSession', 'startTurn', 'cancel', 'release'].includes(request.action)) {
    const workspace = grantKimiWorkspaceAcp(request);
    if (!workspace) {
      const standard = grantKimiStandardAcp(request);
      if (standard || request.hostSession?.hostOptions?.executionPreferences?.carrier === 'acp') return standard;
      return grantAgentAdapterKimiPrint(request);
    }
    if (workspace.acp && request.action === 'openSession')
      return { ...grantAgentAdapterKimiPrint(request), acp: workspace.acp };
    return workspace;
  }

  if (request.action === 'quota' && request.account && grant.terminalCommand) {
    const { account } = request;
    const terminalCommand = grant.terminalCommand;
    const readOwner = () => {
      const owner = resolveKimiQuotaExecutionOwner(account.projectRoot, account.accountRef);
      if (
        !owner ||
        owner.snapshot.credentialVersion !== account.credentialVersion ||
        owner.snapshot.accountRevision !== account.accountRevision
      ) {
        throw new Error('kimi_quota_credential_changed');
      }
      return owner;
    };
    return {
      terminal: {
        async capture({ submit }, signal) {
          if (submit !== terminalCommand) throw new Error('Terminal input is not authorized');
          signal.throwIfAborted();
          const { launchEnv } = readOwner();
          const command = resolveCliCommand(grant.command);
          if (!command) throw new Error('Native terminal command is unavailable');
          const result = await captureTerminalInteraction({
            command,
            args: [],
            cwd: account.projectRoot,
            env: {
              ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
              ...launchEnv,
            },
            submit: terminalCommand,
            startAfterMs: 4_500,
            settleAfterMs: 2_500,
            signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
          });
          readOwner();
          return result;
        },
      },
    };
  }
  if (request.action !== 'detect') return;

  return {
    async inspect(signal) {
      signal.throwIfAborted();
      const command = resolveCliCommand(grant.command);
      if (!command) return { status: 'not-installed' };
      if (process.platform === 'win32' && grant.command === 'opencode') {
        try {
          const executable = await resolveOpenCodeExecutable(command, signal);
          return executable ? { status: 'ready', version: executable.version } : { status: 'not-installed' };
        } catch (error) {
          signal.throwIfAborted();
          const reason =
            error instanceof Error && error.message === 'OpenCode Run JSON executable path is not verified'
              ? 'opencode_acp_native_path_unverified'
              : 'opencode_acp_native_version_unavailable';
          return { status: 'unavailable', reason };
        }
      }
      // Version probes are independent of project and provider accounts.
      const tempRoot = resolve(tmpdir());
      const home = await mkdtemp(join(tempRoot, 'agent-version-probe-'));
      try {
        const env = {
          PATH: process.env.PATH ?? '',
          SystemRoot: process.env.SystemRoot ?? null,
          ComSpec: process.env.ComSpec ?? null,
          PATHEXT: process.env.PATHEXT ?? null,
          HOME: home,
          USERPROFILE: home,
          APPDATA: home,
          LOCALAPPDATA: home,
          XDG_CONFIG_HOME: home,
          XDG_DATA_HOME: home,
          XDG_CACHE_HOME: home,
          TEMP: home,
          TMP: home,
          TMPDIR: home,
        };
        for await (const result of spawnCli({
          command,
          args: ['--version'],
          cwd: home,
          env,
          signal,
          timeoutMs: 8_000,
          bindExecutionOwner: false,
          inheritParentEnv: false,
          outputMode: 'plainText',
          assertLaunchCurrent: () => signal.throwIfAborted(),
        })) {
          if (!isCliPlainTextResult(result) || result.exitCode !== 0) continue;
          const version = /\b\d+\.\d+\.\d+(?:[-+][\w.+-]+)?\b/.exec(result.stdout || result.stderr)?.[0];
          if (version) return { status: 'ready', version };
        }
      } catch {
        signal.throwIfAborted();
      } finally {
        if (dirname(home) === tempRoot) await rm(home, { recursive: true, force: true, maxRetries: 2 });
      }
      return { status: 'unavailable', reason: 'native_version_probe_failed' };
    },
  };
};
