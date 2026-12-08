import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { resolveCliCommand } from '../../../../utils/cli-resolve.js';
import { isCliPlainTextResult, spawnCli } from '../../../../utils/cli-spawn.js';
import { scopeOpenCodeHistory } from '../../../cats/services/session/import/OpenCodeLocalSessionReader.js';
import type { AgentAdapterRuntimeGrant } from '../agent-adapter-access.js';
import { matchesOfficialAgentCatalog, officialNativeClients } from '../agent-adapter-official-clients.js';
import { grantAgentAdapterCodexExec } from './codex/agent-adapter-codex-native-grant.js';
import { grantCodexLocalSessions } from './codex/agent-adapter-codex-v2-import.js';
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
    const histories: Partial<Record<typeof grant.command, () => AgentAdapterNativeRuntime | undefined>> = {
      codex: () => {
        const entry = request.packageAdapters?.find(({ id }) => id === 'codex-app-server');
        const plan = entry && 'launchPlan' in entry && entry.launchPlan?.find(({ action }) => action === 'openSession');
        return grantCodexLocalSessions(
          catId,
          localSession,
          plan && request.packageRoot ? { plan, packageRoot: request.packageRoot } : undefined,
        );
      },
      opencode: () => ({ localSessions: scopeOpenCodeHistory(localSession) }),
    };
    return histories[grant.command]?.();
  }

  if (grant.command === 'codex' && ['openSession', 'startTurn', 'release'].includes(request.action))
    return grantAgentAdapterCodexExec(request);

  if (request.action !== 'detect') return;

  return {
    async inspect(signal) {
      signal.throwIfAborted();
      const command = resolveCliCommand(grant.command);
      if (!command) return { status: 'not-installed' };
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
