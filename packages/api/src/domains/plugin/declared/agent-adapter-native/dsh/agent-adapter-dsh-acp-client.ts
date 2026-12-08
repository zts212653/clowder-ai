import { addAbortListener } from 'node:events';
import { dirname, join } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { getRegisteredAcpConfig } from '../../../../../config/cat-config-loader.js';
import { inspectDshNativeLaunch } from '../../../../../config/native-accounts/dsh-installation.js';
import { resolveActiveProjectRoot } from '../../../../../utils/active-project-root.js';
import { resolveCliCommand } from '../../../../../utils/cli-resolve.js';
import { buildChildEnv } from '../../../../../utils/cli-spawn.js';
import { resolveWindowsSpawnPlan } from '../../../../../utils/cli-spawn-win.js';
import { dshDesktopL0Compatibility } from '../../../../../utils/dsh-desktop-launch.js';
import { clearWindowsJobOwner } from '../../../../../utils/windows-job-owner.js';
import {
  prepareWindowsProviderHost,
  type WindowsProviderHostScope,
} from '../../../../../utils/windows-provider-host.js';
import { readAcpImageBlocks, withAcpImages } from '../../../../cats/services/agents/providers/acp/acp-image-input.js';
import { materializeSessionMcpServers } from '../../../../cats/services/agents/providers/acp/acp-session-env.js';
import {
  resolveAcpBootstrap,
  verifyAcpBootstrap,
} from '../../../../cats/services/agents/providers/acp/bootstrap/acp-bootstrap-context.js';
import { createAcpPermissionHandler } from '../../../../cats/services/agents/providers/acp/permissions/acp-permission-interaction.js';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import {
  inspectAcpLocalSession,
  readAcpLocalSessions,
} from '../../../../cats/services/session/import/AcpLocalSessionReader.js';
import type { AgentServiceOptions } from '../../../../cats/services/types.js';
import type { AgentAdapterRuntimeGrant } from '../../agent-adapter-access.js';
import { createTappedAcpClient } from '../agent-adapter-acp-client-helpers.js';
import { confirmProviderRetired } from '../../agent-adapter/agent-adapter-platform-process.js';
import { prepareDshDesktop } from './agent-adapter-dsh-native-grant.js';

export type DshAcpAudit = NonNullable<AgentServiceOptions['auditContext']>;
export type DshAcpLaunch = {
  catId: string;
  cwd: string;
  saved: NonNullable<AgentServiceOptions['registeredAcpLaunch']>;
  options: AgentServiceOptions;
  audit: DshAcpAudit;
  desktop?: { packageRoot: string; instructions: string; ownerScope?: WindowsProviderHostScope };
  nativeId?: string;
  readyFor?: string;
  turn?: { audit: DshAcpAudit; signal: AbortSignal; abort: AbortController };
  onFailure?: (detail: { code?: string; message: string }) => void;
};

const inheritedEnvironmentKeys = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'SystemRoot',
  'ComSpec',
  'PATHEXT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'DSH_HOME',
  'LANG',
];

/** Read the saved Desktop member's own ACP index without opening any native session. */
export function grantDshLocalSessions(
  request: Parameters<AgentAdapterRuntimeGrant>[0],
): AgentAdapterNativeRuntime['localSessions'] {
  const { action, catId, packageRoot, activationSignal, localSession: scope } = request;
  if (!catId || !packageRoot || !scope) return;
  const role = catRegistry.tryGet(catId)?.config;
  if (role?.clientId !== 'acp' || role.carrier !== 'acp') return;
  const projectRoot = resolveActiveProjectRoot();
  const config = getRegisteredAcpConfig(catId, projectRoot, { persistMigrations: false });
  if (!config || !dshDesktopL0Compatibility(config.command, config.startupArgs)?.supported) return;

  const read = async <T>(
    requested: AbortSignal,
    observe: (client: ReturnType<typeof createTappedAcpClient>, cwd: string, signal: AbortSignal) => Promise<T>,
  ) => {
    const signal = AbortSignal.any([activationSignal, requested, AbortSignal.timeout(scope.timeoutMs)]);
    signal.throwIfAborted();
    const prepared = await prepareDshDesktop({
      catId,
      packageRoot,
      cwd: scope.cwd,
      instructions: 'Clowder AI: read-only session inventory.',
      saved: { config, projectRoot, environment: role.env },
    });
    let host: Awaited<ReturnType<typeof prepareWindowsProviderHost>> | undefined;
    let client: ReturnType<typeof createTappedAcpClient> | undefined;
    try {
      await prepared.materialize();
      signal.throwIfAborted();
      const owner = (host = await prepareWindowsProviderHost());
      const { command, args, cwd, env } = prepared.plan;
      client = createTappedAcpClient(
        {
          command,
          args,
          cwd,
          preparedSpawn: { command, args },
          preparedEnv: env,
          verifyBootstrapCwd: prepared.verifyBootstrapCwd,
        },
        () => undefined,
        (executable, argv, options) => owner.launch({ command: executable, args: argv, cwd, env: options.env }),
      );
      await client.initialize(signal);
      return await observe(client, prepared.cwd, signal);
    } finally {
      await client?.close().catch(() => undefined);
      if (host) {
        await confirmProviderRetired(host, 'DSH ACP history');
        clearWindowsJobOwner(host.job.path);
      }
      await prepared.cleanup();
    }
  };
  if (action === 'inspectLocalSession' && 'sessionId' in scope) {
    return {
      inspect(sessionId, signal) {
        if (sessionId !== scope.sessionId) throw new Error('DSH history read is outside its admitted session');
        return read(signal, (client, cwd, active) => inspectAcpLocalSession(client, cwd, 'acp', sessionId, active));
      },
    };
  }
  if (action !== 'listLocalSessions' || !('limit' in scope)) return;
  return {
    list(limit, signal) {
      if (limit !== scope.limit) throw new Error('DSH history read is outside its admitted limit');
      return read(signal, (client, cwd, active) => readAcpLocalSessions(client, cwd, limit, active));
    },
  };
}

export function inspectStandaloneDsh(bootstrap: ReturnType<typeof resolveAcpBootstrap>) {
  const native = inspectDshNativeLaunch({ ...bootstrap, env: {} });
  if (native || process.platform !== 'win32') return native;
  const command = resolveCliCommand(bootstrap.command);
  if (!command) return null;
  const selected = resolveWindowsSpawnPlan(command, bootstrap.args);
  return inspectDshNativeLaunch({ ...bootstrap, command: selected.command, args: selected.args, env: {} });
}

function standalonePlan(launch: DshAcpLaunch) {
  const source = resolveAcpBootstrap(
    launch.saved.projectRoot,
    launch.catId,
    launch.saved.config,
    launch.options.executionPreferences?.model ?? '',
  );
  const native = inspectStandaloneDsh(source);
  if (!native) throw new HostProviderLaunchRejected('The saved DeepSeek Harness ACP executable is unavailable.');
  const command = process.execPath;
  const args = [join(dirname(native.packagePath), 'lib', 'bin.js'), '--profile', native.profile];
  const env = Object.fromEntries(
    inheritedEnvironmentKeys.flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value] as const];
    }),
  );
  const dshHome = launch.saved.environment?.DSH_HOME;
  const childEnv = buildChildEnv(
    { ...env, ...(dshHome ? { DSH_HOME: dshHome } : {}), ...launch.options.accountEnv },
    { inheritParentEnv: false, workingDirectory: launch.cwd },
  );
  const preparedEnv = Object.fromEntries(
    Object.entries(childEnv).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  const boot = verifyAcpBootstrap(
    source,
    launch.catId,
    launch.saved.config.bootstrapRoot,
    undefined,
    launch.saved.config.bootstrapRoot !== undefined,
    { command, args, env: preparedEnv },
  );
  return {
    command,
    args,
    cwd: boot.verifyCwd(command, args, preparedEnv),
    preparedEnv,
    verifyBootstrapCwd: boot.verifyCwd,
    configurationScope: JSON.stringify([
      launch.catId,
      launch.audit.userId,
      launch.audit.threadId,
      launch.cwd,
      native.profile,
    ]),
  };
}

export async function createDshAcpClient(
  launch: DshAcpLaunch,
  resumeNativeSessionId: string | undefined,
  signal: AbortSignal,
) {
  const desktop = launch.desktop ? await prepareDshDesktop({ ...launch, ...launch.desktop }) : undefined;
  const mcp = (launch.options.frozenAcpMcpServers ?? []).filter(
    (server) =>
      !('hostSource' in server && server.hostSource === 'plugin') ||
      !launch.options.frozenAcpMcpCurrentness?.some(
        (entry) => entry.capabilityId.replaceAll(':', '__') === server.name && !entry.isCurrent(),
      ),
  );
  // The ACP client sends the materialized overlay directly to the supervised provider.
  const servers = await materializeSessionMcpServers(mcp, launch.options.callbackEnv);
  signal.throwIfAborted();
  const plan = desktop
    ? {
        command: desktop.plan.command,
        args: [...desktop.plan.args],
        cwd: desktop.plan.cwd,
        preparedEnv: desktop.plan.env,
        verifyBootstrapCwd: desktop.verifyBootstrapCwd,
        configurationScope: desktop.configurationScope,
      }
    : standalonePlan(launch);
  const ownerScope = launch.desktop?.ownerScope;
  const host = desktop ? await (ownerScope?.take() ?? prepareWindowsProviderHost()) : undefined;
  const stopPendingOpen =
    host && ownerScope
      ? addAbortListener(signal, () => {
          void host.close().catch(() => {});
        })
      : undefined;
  const client = createTappedAcpClient(
    {
      ...plan,
      ...(desktop ? { stdinShutdownGraceMs: 45_000, preparedSpawn: { command: plan.command, args: plan.args } } : {}),
      permissionHandler(request, respond, transport) {
        const turn = launch.turn;
        if (!turn || !launch.nativeId) {
          respond({ cancelled: true });
          return;
        }
        const allow =
          launch.saved.config.permissionPolicy !== 'deny' &&
          (!desktop || launch.saved.executionApproval === 'ask_user');
        return createAcpPermissionHandler({
          mode: launch.saved.executionApproval ?? 'auto',
          defaultDecision: allow ? 'allow' : 'reject',
          sessionId: launch.nativeId,
          owner: turn.audit,
          port: launch.options.runtimeInteractionPort,
          signal: turn.signal,
          isActive: () => launch.turn === turn && !turn.signal.aborted,
        })(request, respond, transport);
      },
    },
    () => launch.onFailure,
    host
      ? (command, args, opts) => {
          signal.throwIfAborted();
          return host.launch({ command, args, cwd: plan.cwd, env: opts.env });
        }
      : undefined,
  );
  if (host) {
    const closeClient = client.close.bind(client);
    let retirement: Promise<void> | undefined;
    client.close = () =>
      (retirement ??= (async () => {
        // The job verdict is the physical retirement receipt even when stdin closure aborts.
        await closeClient().catch(() => {});
        const evidence = await host.close();
        if (evidence.verdict !== 'absent') throw new Error('DeepSeek Harness Desktop Job stop is unconfirmed');
        await desktop?.cleanup();
        if (!ownerScope) clearWindowsJobOwner(host.job.path);
      })());
  }
  const promptStream = client.promptStream.bind(client);
  client.promptStream = async function* (id, input, request) {
    const opts = launch.options;
    const images = await readAcpImageBlocks(
      opts.contentBlocks,
      client.promptCapabilities,
      launch.turn?.signal,
      opts.uploadDir,
      opts.resolveTrustedImagePath,
    );
    // A saved Desktop session can perform successive history summaries before emitting its first ACP update.
    const promptOptions =
      desktop && id === resumeNativeSessionId ? { ...request, initialIdleStallMs: 180_000 } : request;
    return yield* promptStream(id, typeof input === 'string' ? withAcpImages(input, images) : input, promptOptions);
  };
  return {
    client,
    cwd: launch.cwd,
    configurationScope: plan.configurationScope,
    ...(desktop?.turnBridge ? { turnBridge: client } : {}),
    async openSession() {
      try {
        await desktop?.materialize();
        signal.throwIfAborted();
        await client.initialize();
        signal.throwIfAborted();
        const result = resumeNativeSessionId
          ? await client.loadSession(resumeNativeSessionId, launch.cwd, servers)
          : await client.newSession(launch.cwd, servers);
        launch.nativeId = result.sessionId;
        return result;
      } finally {
        stopPendingOpen?.[Symbol.dispose]();
      }
    },
  };
}
