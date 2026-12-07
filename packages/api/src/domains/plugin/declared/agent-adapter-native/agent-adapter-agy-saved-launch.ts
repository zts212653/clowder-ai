import { addAbortListener } from 'node:events';
import { realpath } from 'node:fs/promises';
import { basename, isAbsolute, normalize } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import type { AcpVariantConfig } from '@clowder-ai/agent-contract';
import { getRegisteredAcpConfig } from '../../../../config/cat-config-loader.js';
import { resolveCatRuntimeAccount } from '../../../../config/cat-runtime-account.js';
import { resolveCliCommand } from '../../../../utils/cli-resolve.js';
import { pathsEqual } from '../../../../utils/project-path.js';
import { resolveAcpBootstrapCwd } from '../../../cats/services/agents/providers/acp/acp-bootstrap-cwd.js';
import { denyAgyAcpPermission } from '../../../cats/services/agents/providers/acp/agy/agy-acp-permission.js';
import { prepareAgyAcpProfile } from '../../../cats/services/agents/providers/acp/agy/agy-acp-profile.js';
import { AgentAdapterAcpClient } from '../../../cats/services/agents/providers/acp/lifecycle/AcpChildLauncher.js';
import { resolveSavedAgentProvider } from '../../../cats/services/agents/session-contract/plugin-agent-provider.js';
import { inspectAcpLocalSession } from '../../../cats/services/session/import/AcpLocalSessionReader.js';
import type { LocalSessionList } from '../../../cats/services/types.js';
import type { AgentAdapterRuntimeGrant } from '../agent-adapter-access.js';
import { agyAdapterRef } from '../agent-adapter-official-clients.js';
import { createResidentAgyAcpClient } from './agent-adapter-agy-resident-launcher.js';

/** A saved Google ACP member keeps the existing profile and uses the discovered official CLI. */
export function isSavedAgyAcpTransport(config: AcpVariantConfig, environment?: Readonly<Record<string, string>>) {
  return (
    !Object.keys(environment ?? {}).length &&
    config.transport !== 'httpstream' &&
    !config.protocolAdapter &&
    config.permissionPolicy !== 'auto_allow' &&
    config.startupArgs.length === 1 &&
    config.startupArgs[0] === 'acp'
  );
}

export async function resolveSavedAgyAcpCommand(command: string) {
  if (!/^(agy|agy\.exe)$/i.test(basename(command))) return;
  const installed = resolveCliCommand('agy');
  if (!installed) return;
  if (!isAbsolute(command)) return command === basename(command) ? installed : undefined;
  const [savedPath, installedPath] = await Promise.all([realpath(command), realpath(installed)]).catch(() => []);
  return savedPath && savedPath === installedPath ? installed : undefined;
}

export function createSavedAgyAcpClient(
  installed: string,
  boot: () => string,
  { env, antigravity }: Awaited<ReturnType<typeof prepareAgyAcpProfile>>,
  signal: AbortSignal,
  exclusiveRead = false,
) {
  const config = {
    command: installed,
    args: ['acp'],
    cwd: boot(),
    preparedEnv: env,
    verifyBootstrapCwd: boot,
    permissionHandler: denyAgyAcpPermission,
  };
  return process.platform === 'win32'
    ? createResidentAgyAcpClient(config, antigravity.profileHome, signal, exclusiveRead)
    : new AgentAdapterAcpClient(config);
}

export const grantSavedAgyLocalSessions: AgentAdapterRuntimeGrant = ({
  action,
  catId,
  localSession: scope,
  activationSignal,
}) => {
  if (process.platform !== 'win32' || !catId || !scope) return;
  const read = async <T>(
    signal: AbortSignal,
    observe: (client: AgentAdapterAcpClient, cwd: string, active: AbortSignal) => Promise<T>,
  ) => {
    const active = AbortSignal.any([activationSignal, signal, AbortSignal.timeout(scope.timeoutMs)]);
    active.throwIfAborted();
    const member = catRegistry.tryGet(catId)?.config;
    const profile = member?.agyProfile;
    if (
      !isAbsolute(scope.cwd) ||
      scope.cliConfigArgs?.length ||
      member?.clientId !== 'google' ||
      member.carrier !== 'acp' ||
      !profile?.enabled ||
      profile.carrier !== 'acp' ||
      !profile.model
    )
      throw new Error('Saved AGY ACP history is unavailable');
    const account = resolveCatRuntimeAccount(scope.cwd, catId, 'google', member);
    if (
      account?.id !== scope.account?.id ||
      account?.client !== 'google' ||
      account.authType !== 'oauth' ||
      account.agy ||
      account.baseUrl ||
      Object.keys(account.envVars ?? {}).length
    )
      throw new Error('Saved AGY ACP history is unavailable');
    const config = getRegisteredAcpConfig(catId, scope.cwd, { persistMigrations: false });
    if (
      !config ||
      !isSavedAgyAcpTransport(config, member.env) ||
      resolveSavedAgentProvider(member.agentProvider, config.agentProvider) !== agyAdapterRef
    )
      throw new Error('Saved AGY ACP history is unavailable');
    const installed = await resolveSavedAgyAcpCommand(config.command);
    if (!installed) throw new Error('Saved AGY ACP history is unavailable');
    const cwd = await realpath(scope.cwd);
    const prepared = await prepareAgyAcpProfile({
      catId,
      model: profile.model,
      projectRoot: scope.cwd,
      profile,
      existingOnly: true,
    });
    active.throwIfAborted();
    const boot = () => resolveAcpBootstrapCwd(scope.cwd, catId, config.bootstrapRoot);
    const client = createSavedAgyAcpClient(installed, boot, prepared, active, true);
    const abort = addAbortListener(active, () => {
      void client.close().catch(() => {});
    });
    try {
      await client.initialize(active);
      return await observe(client, cwd, active);
    } finally {
      abort[Symbol.dispose]();
      await client.close();
    }
  };
  if (action === 'inspectLocalSession' && 'sessionId' in scope) {
    return {
      localSessions: {
        inspect(sessionId, signal) {
          if (sessionId !== scope.sessionId) throw new Error('AGY history read is outside its admitted session');
          return read(signal, (client, cwd, active) =>
            inspectAcpLocalSession(client, cwd, 'google', sessionId, active),
          );
        },
      },
    };
  }
  if (action !== 'listLocalSessions' || !('limit' in scope)) return;
  return {
    localSessions: {
      list(limit, signal): Promise<LocalSessionList> {
        if (limit !== scope.limit) throw new Error('AGY history read is outside its admitted limit');
        return read(signal, async (client, cwd, active) => {
          const { sessions, nextCursor } = await client.listNativeSessions({ cwd }, active);
          const scoped = sessions
            .filter((session) => isAbsolute(session.cwd) && pathsEqual(normalize(session.cwd), cwd))
            .map(({ sessionId, updatedAt }) => {
              const timestamp = updatedAt ? Date.parse(updatedAt) : NaN;
              return {
                sessionId,
                clientId: 'google' as const,
                projectPath: cwd,
                firstPrompt: '',
                turnCount: null,
                ...(Number.isFinite(timestamp) && timestamp >= 0 ? { lastActivityAt: timestamp } : {}),
              };
            });
          return { sessions: scoped.slice(0, limit), limited: !!nextCursor || scoped.length > limit };
        });
      },
    },
  };
};
