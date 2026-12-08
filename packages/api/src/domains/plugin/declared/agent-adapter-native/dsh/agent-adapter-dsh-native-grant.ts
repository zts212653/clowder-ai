import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { secretRuntimeScript } from '@cat-cafe/mcp-server/dist/secret-runtime.js';
import type { AgentAdapterProcess } from '@clowder-ai/agent-contract';
import { resolveInvokeCapabilityRoot } from '../../../../../config/capabilities/invoke-capability-root.js';
import { readDshCheckBinding } from '../../../../../routes/dsh-check-launch.js';
import { DSH_DESKTOP_RUNTIME } from '../../../../../routes/dsh-desktop-runtime.js';
import {
  dshDesktopL0Compatibility,
  findDshDesktopCommands,
  resolveDshDesktopLaunch,
} from '../../../../../utils/dsh-desktop-launch.js';
import {
  clearWindowsJobExecutionLink,
  recordWindowsJobExecutionLink,
} from '../../../../../utils/windows-job-execution-links.js';
import { clearWindowsJobOwner } from '../../../../../utils/windows-job-owner.js';
import {
  prepareWindowsProviderHost,
  type WindowsProviderHost,
  windowsProviderHostScopeFor,
} from '../../../../../utils/windows-provider-host.js';
import { resolveAcpBootstrapCwd } from '../../../../cats/services/agents/providers/acp/acp-bootstrap-cwd.js';
import {
  resolveAcpBootstrap,
  verifyAcpBootstrap,
} from '../../../../cats/services/agents/providers/acp/bootstrap/acp-bootstrap-context.js';
import {
  describeDshPromptFailure,
  describeDshResumeFailure,
} from '../../../../cats/services/agents/providers/acp/dsh/dsh-resume-failure.js';
import { AgentAdapterAcpClient as AcpClient } from '../../../../cats/services/agents/providers/acp/lifecycle/AcpChildLauncher.js';
import { createWindowsResidentAcpClient } from '../../../../cats/services/agents/providers/acp/lifecycle/windows-resident-acp-client.js';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import type { AgentServiceOptions, AuditContext } from '../../../../cats/services/types.js';
import type { AgentAdapterRuntimeGrant } from '../../agent-adapter-access.js';
import { createAgentAdapterAcpRuntime } from '../agent-adapter-acp-runtime.js';
import { confirmProviderRetired, launchPlatformAgentAdapterProcess } from '../agent-adapter-platform-process.js';

type Acp = ReturnType<typeof createAgentAdapterAcpRuntime>;
type SavedLaunch = NonNullable<AgentServiceOptions['registeredAcpLaunch']>;
type SessionLaunch = {
  catId: string;
  cwd: string;
  instructions: string;
  saved: SavedLaunch;
  packageRoot: string;
  audit?: AuditContext;
  resident?: ReturnType<typeof createWindowsResidentAcpClient>;
};
const activations = new WeakMap<AbortSignal, { acp: Acp; launches: Map<string, SessionLaunch> }>();

export async function findDshAdapterDesktop() {
  if (process.platform !== 'win32') return { state: { status: 'unavailable', reason: 'dsh_windows_only' } as const };
  const commands = await findDshDesktopCommands();
  const [command] = commands;
  if (!command) return { state: { status: 'not-installed' } as const };
  if (commands.length > 1) return { state: { status: 'unavailable', reason: 'dsh_setup_desktop_ambiguous' } as const };
  const startupArgs = ['--profile', 'acp'];
  const compatibility = dshDesktopL0Compatibility(command, startupArgs);
  if (!compatibility?.supported)
    return { state: { status: 'unavailable', reason: 'dsh_desktop_version_unsupported' } as const };
  return { command, startupArgs, state: { status: 'ready', version: compatibility.desktopVersion } as const };
}

/** Normal member sessions keep the saved member patch; connection checks add their own guard. */
export function buildDshDesktopStartupPatch(input: {
  patch: ReturnType<typeof readDshCheckBinding>['patch'];
  bridge: { name: string; config: Record<string, unknown> };
  credentials?: string;
  asset: string;
  marker: string;
  body: string;
  turnBridge?: { nativeScope: string; provider: string; model: string };
}) {
  return JSON.stringify([
    ...input.patch.map((row) => {
      if (input.credentials && 'insert' in row)
        return { insert: [{ ...input.bridge, name: pathToFileURL(input.credentials).href }] };
      return row;
    }),
    {
      insert: [
        {
          id: 'clowder-l0-series',
          name: pathToFileURL(input.asset).href,
          config: { marker: input.marker, body: input.body },
        },
      ],
    },
    ...(input.turnBridge
      ? [
          {
            insert: [
              { id: 'cat-cafe-secret-content', name: pathToFileURL(secretRuntimeScript('secret-dsh-plugin.mjs')).href },
            ],
          },
          { id: 'acp', disabled: true },
          {
            insert: [
              {
                id: 'clowder-dsh-turn',
                name: pathToFileURL(secretRuntimeScript('dsh-turn-bridge.mjs')).href,
                inject: ['acpAppStartup', 'catCafeSecretContent', 'credentials'],
                config: input.turnBridge,
              },
            ],
          },
        ]
      : []),
  ]);
}

export async function prepareDshDesktop(launch: SessionLaunch) {
  const { config, environment, projectRoot } = launch.saved;
  const args = config.startupArgs;
  const desktop = resolveDshDesktopLaunch(config.command, []);
  const compatibility = dshDesktopL0Compatibility(config.command, args);
  if (!desktop || !compatibility?.supported) throw new Error('DSH Desktop version or launch is unsupported');

  const home = environment?.DSH_HOME;
  const patch = args[3];
  const directory = join(await resolveInvokeCapabilityRoot(projectRoot), '.cat-cafe', 'dsh-desktop');
  if (
    !home ||
    !isAbsolute(home) ||
    dirname(resolve(home)) !== resolve(directory) ||
    args.length !== 4 ||
    args[2] !== '--patch' ||
    !patch ||
    dirname(resolve(patch)) !== resolve(home) ||
    !(await lstat(home)).isDirectory() ||
    !(await lstat(patch)).isFile() ||
    (await realpath(home)) !== join(await realpath(directory), basename(home))
  )
    throw new Error('DSH Desktop requires a saved managed member configuration');

  const binding = readDshCheckBinding({ command: config.command, args, cwd: projectRoot, env: { DSH_HOME: home } });
  const bridge = binding.patch.flatMap((row) => ('insert' in row ? row.insert : []))[0];
  if (
    !bridge ||
    dirname(fileURLToPath(bridge.name)) !== resolve(directory) ||
    bridge.config.nativeScope !== dirname(dirname(dirname(desktop.args[1])))
  )
    throw new Error('DSH Desktop saved credential bridge is not from the managed setup');

  const packageRoot = await realpath(launch.packageRoot);
  const asset = join(packageRoot, 'src', 'dsh-l0-series.mjs');
  if ((await realpath(asset)) !== asset) throw new Error('DSH startup module is outside the verified package');
  const marker = '<!-- clowder-l0:' + createHash('sha256').update(launch.instructions).digest('hex') + ' -->';
  const cwd = await realpath(launch.cwd);
  const profile = 'dsh-adapter-' + launch.catId;
  // The shell sandbox grants a separate temporary directory outside the workspace and member credentials.
  const toolTemp = resolveAcpBootstrapCwd(projectRoot, 'dsh-tools-' + launch.catId);
  const preparedEnv = {
    ...Object.fromEntries(
      ['SystemRoot', 'WINDIR', 'ComSpec', 'PATH', 'PATHEXT', 'SystemDrive', 'OS', 'ProgramFiles']
        .filter((key) => process.env[key])
        .map((key) => [key, process.env[key]]),
    ),
    ...desktop.env,
    DSH_HOME: home,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TEMP: toolTemp,
    TMP: toolTemp,
    DSH_TELEMETRY_DISABLED: '1',
    NO_PROXY: '127.0.0.1,localhost',
  };
  const verified =
    process.platform === 'win32' && process.env.CAT_CAFE_DSH_ACP_BOOTSTRAP_ROOT
      ? verifyAcpBootstrap(
          resolveAcpBootstrap(projectRoot, profile, config, ''),
          profile,
          undefined,
          undefined,
          false,
          {
            command: desktop.command,
            args: [...desktop.args, ...args],
            env: preparedEnv,
          },
        )
      : undefined;
  const bootstrap = verified?.cwd ?? resolveAcpBootstrapCwd(projectRoot, profile);
  const token = randomUUID();
  const startupPath = join(bootstrap, 'dsh-identity-' + token + '.patch.json');
  const privateAsset = verified ? join(bootstrap, 'dsh-l0-' + token + '.mjs') : undefined;
  const privateBinding = verified ? join(bootstrap, 'dsh-binding-' + token + '.patch.yml') : undefined;
  const credentials =
    compatibility.desktopVersion === '0.2.3-alpha.2' ? join(bootstrap, 'dsh-credentials-' + token + '.mjs') : undefined;
  // The unchanged ACP profile remains available on Desktop releases without a proven extension.
  const turnBridge = compatibility.desktopVersion === '0.2.2-rc.5';
  // Alpha.2 exposes the same root context under Cordis's public symbol. Keep the saved bridge unchanged.
  const credentialBody = credentials
    ? DSH_DESKTOP_RUNTIME.replace(
        "ctx.root.set('launchEnvironment', snapshot);",
        "const { Context } = await import(pathToFileURL(join(config.nativeScope, 'cordis/lib/index.js')).href);\n  ctx[Context.root].set('launchEnvironment', snapshot);",
      )
    : undefined;
  const content = buildDshDesktopStartupPatch({
    patch: verified ? [] : binding.patch,
    bridge,
    ...(credentials ? { credentials } : {}),
    asset: privateAsset ?? asset,
    marker,
    body: launch.instructions,
    ...(turnBridge
      ? { turnBridge: { nativeScope: dirname(dirname(dirname(desktop.args[1]))), ...binding.route } }
      : {}),
  });
  const command = desktop.command;
  const startupArgs = [
    ...desktop.args,
    '--profile',
    'acp',
    ...(privateBinding ? ['--patch', privateBinding] : []),
    '--patch',
    startupPath,
  ];
  const configurationScope = createHash('sha256')
    .update(
      JSON.stringify([
        'dsh-acp-v1',
        launch.catId,
        await realpath(home),
        cwd,
        compatibility.desktopVersion,
        binding.patchText,
      ]),
    )
    .digest('hex');
  async function cleanup() {
    await Promise.allSettled(
      [startupPath, privateAsset, privateBinding, credentials].map((path) => path && unlink(path)),
    );
  }
  function verifyBootstrapCwd() {
    const checked =
      verified?.verifyCwd(command, startupArgs, preparedEnv) ?? resolveAcpBootstrapCwd(projectRoot, profile);
    if (checked !== bootstrap) throw new Error('DSH ACP bootstrap directory changed');
  }
  async function materialize() {
    if (privateAsset) await writeFile(privateAsset, await readFile(asset), { flag: 'wx', mode: 0o600 });
    if (privateBinding) await writeFile(privateBinding, binding.patchText, { flag: 'wx', mode: 0o600 });
    if (credentials && credentialBody) await writeFile(credentials, credentialBody, { flag: 'wx', mode: 0o600 });
    await writeFile(startupPath, content, { flag: 'wx', mode: 0o600 });
    if (
      (await readFile(startupPath, 'utf8')) !== content ||
      (credentials && (await readFile(credentials, 'utf8')) !== credentialBody)
    )
      throw new Error('DSH ACP startup content changed');
  }
  return {
    asset,
    marker,
    turnBridge,
    configurationScope,
    cwd,
    cleanup,
    materialize,
    verifyBootstrapCwd,
    plan: { command, args: startupArgs, cwd: bootstrap, env: preparedEnv },
  };
}

async function createDesktopClient(
  launch: SessionLaunch,
  startup: Parameters<Acp['open']>[0]['startup'],
  signal: AbortSignal,
) {
  await launch.resident?.client.close();
  signal.throwIfAborted();
  const prepared = await prepareDshDesktop(launch);
  if (
    !startup ||
    (await realpath(fileURLToPath(startup.moduleUrl))) !== prepared.asset ||
    startup.config.body !== launch.instructions ||
    startup.config.marker !== prepared.marker
  )
    throw new Error('DSH startup request is outside the Host grant');
  let client: AcpClient | undefined;
  try {
    await prepared.materialize();
    const config = {
      command: prepared.plan.command,
      args: [],
      cwd: prepared.plan.cwd,
      stdinShutdownGraceMs: 45_000,
      preparedSpawn: { command: prepared.plan.command, args: prepared.plan.args },
      preparedEnv: prepared.plan.env,
      verifyBootstrapCwd: prepared.verifyBootstrapCwd,
    };
    const audit = launch.audit;
    if (process.platform === 'win32') {
      if (!audit) throw new HostProviderLaunchRejected('DSH ACP invocation owner is unavailable');
      launch.resident = createWindowsResidentAcpClient(
        config,
        { ...audit, executionId: audit.executionId ?? audit.invocationId },
        signal,
      );
    }
    client = launch.resident?.client ?? new AcpClient(config);
    signal.throwIfAborted();
    await client.initialize();
    signal.throwIfAborted();
    return { client, cwd: prepared.cwd, configurationScope: prepared.configurationScope };
  } catch (error) {
    await client?.close().catch(() => {});
    throw error;
  } finally {
    await prepared.cleanup();
  }
}

/** Start only a saved Desktop member under the catalog adapter's activation. */
export const grantAgentAdapterDshDesktop: AgentAdapterRuntimeGrant = (request) => {
  if (request.action === 'detect') {
    return {
      async inspect(signal) {
        signal.throwIfAborted();
        const { state } = await findDshAdapterDesktop();
        signal.throwIfAborted();
        return state;
      },
    };
  }
  const scope = request.hostSession;
  const catId = request.catId;
  const activation = request.activationSignal;
  if (!scope || !catId || activation.aborted) return;
  const key = JSON.stringify([catId, scope.sessionId]);
  let state = activations.get(activation);
  const action = request.action;
  if (action === 'openSession' || action === 'startTurn') {
    const options = scope.hostOptions;
    const saved = options?.registeredAcpLaunch;
    if (
      !saved ||
      !isAbsolute(scope.cwd) ||
      scope.executionAccount ||
      options.pluginNativeLaunch ||
      options.toolExecutionPolicy ||
      options.boundedWatcher ||
      options.liveCompanion ||
      options.requiredTools?.length ||
      options.cliConfigArgs?.length ||
      saved.config.transport === 'httpstream'
    )
      return;
    if (options.contentBlocks?.some((block) => block.type !== 'text'))
      throw new HostProviderLaunchRejected('DeepSeek Harness 仅支持文本输入，本次请求未送出。');
    if (process.platform === 'win32' && !options.auditContext) return;
    if (!state && action === 'openSession') {
      const launches = new Map<string, SessionLaunch>();
      const acp = createAgentAdapterAcpRuntime(
        ({ hostSessionId, startup }, signal) => {
          const launch = launches.get(hostSessionId);
          if (!launch) throw new Error('DSH ACP launch authorization is unavailable');
          return createDesktopClient(launch, startup, signal);
        },
        activation,
        (error) => (error.code === -32603 ? describeDshResumeFailure(error.data) : undefined),
        undefined,
        describeDshPromptFailure,
      );
      state = { acp, launches };
      activations.set(activation, state);
    }
  }
  if (!state) return;
  const { acp, launches } = state;
  const packageRoot = request.packageRoot;
  const requireTurn = (hostSessionId: string) => {
    const launch = launches.get(key);
    if (
      action !== 'startTurn' ||
      !launch ||
      hostSessionId !== scope.sessionId ||
      launch.cwd !== scope.cwd ||
      !isDeepStrictEqual(launch.saved, scope.hostOptions?.registeredAcpLaunch)
    )
      throw new Error('DSH ACP turn is outside the Host grant');
    return launch;
  };
  const audit = scope.hostOptions?.auditContext;
  const linkExecution = (launch: SessionLaunch, signal: AbortSignal) => {
    launch.audit = audit;
    if (!audit || process.platform !== 'win32') return;
    launch.resident?.linkExecution({ ...audit, executionId: audit.executionId ?? audit.invocationId });
    return async () => {
      const resident = launch.resident;
      if (!resident) return;
      if (signal.aborted || !resident.client.isSafeForSingleFlightReuse) await resident.client.close();
      else resident.finishExecution(audit.invocationId);
    };
  };
  return {
    acp: {
      async open(input, signal) {
        const saved = scope.hostOptions?.registeredAcpLaunch;
        if (
          action !== 'openSession' ||
          !saved ||
          !packageRoot ||
          input.hostSessionId !== scope.sessionId ||
          input.resumeNativeSessionId !== scope.resumeNativeSessionId ||
          launches.has(key)
        )
          return { ok: false, code: 'failed' };
        const launch: SessionLaunch = {
          saved,
          cwd: scope.cwd,
          instructions: scope.instructions,
          catId,
          packageRoot,
          audit,
        };
        launches.set(key, launch);
        let opened = false;
        try {
          const result = await acp.open({ ...input, hostSessionId: key }, signal, Boolean(input.resumeNativeSessionId));
          opened = result.ok;
          if (result.ok && audit) launch.resident?.finishExecution(audit.invocationId);
          return result;
        } finally {
          if (!opened) launches.delete(key);
        }
      },
      ...(action === 'startTurn'
        ? {
            async readConfiguration(hostSessionId: string, signal: AbortSignal) {
              const finish = linkExecution(requireTurn(hostSessionId), signal);
              try {
                return await acp.readConfiguration(key, signal);
              } finally {
                await finish?.();
              }
            },
            async setConfiguration(
              input: { hostSessionId: string; configId: string; value: string },
              signal: AbortSignal,
            ) {
              const finish = linkExecution(requireTurn(input.hostSessionId), signal);
              try {
                return await acp.setConfiguration({ ...input, hostSessionId: key }, signal);
              } finally {
                await finish?.();
              }
            },
          }
        : {}),
      async prompt(input, signal) {
        const launch = requireTurn(input.hostSessionId);
        if (input.prompt !== scope.prompt) throw new Error('DSH ACP turn is outside the Host grant');
        await scope.hostOptions?.beforeProviderLaunch?.({
          v: 1,
          message: { body: input.prompt },
          nativeInstructions: [{ body: launch.instructions, injectionDecision: 'native_l0_compiled' }],
          runtime: { provider: 'acp', carrier: 'acp', protocol: 'acp' },
          tools: { finalSurface: 'unknown' },
          providerNativeVisibility: 'unknown',
        });
        signal.throwIfAborted();
        return (async function* () {
          const finish = linkExecution(launch, signal);
          try {
            yield* await acp.prompt({ hostSessionId: key, prompt: input.prompt }, signal);
          } finally {
            await finish?.();
          }
        })();
      },
      async cancel(hostSessionId) {
        return action === 'cancel' && hostSessionId === scope.sessionId && acp.cancel(key);
      },
      async release(hostSessionId) {
        if ((action !== 'release' && action !== 'openSession') || hostSessionId !== scope.sessionId) return;
        launches.delete(key);
        await acp.release(key);
      },
    },
  };
};

type StdioSession = {
  launch: SessionLaunch;
  host?: WindowsProviderHost;
  writer?: Promise<AgentAdapterProcess>;
  released?: boolean;
  execution?: { invocationId: string; path: string };
};
const stdioActivations = new WeakMap<AbortSignal, Map<string, StdioSession>>();

function clearExecution(record: StdioSession) {
  if (!record.execution) return;
  clearWindowsJobExecutionLink(record.execution.path);
  record.execution = undefined;
}

function linkStdioExecution(record: StdioSession, audit: AuditContext) {
  const { host } = record;
  if (!host || record.execution?.invocationId === audit.invocationId) return;
  clearExecution(record);
  const link = recordWindowsJobExecutionLink({
    dataDir: host.dataDir,
    jobName: host.job.jobName,
    execution: { ...audit, executionId: audit.executionId ?? audit.invocationId },
  });
  record.execution = { invocationId: audit.invocationId, path: link.path };
}

/** The verified adapter owns ACP framing while the Host owns the native process. */
export const grantAgentAdapterDshDesktopStdio: AgentAdapterRuntimeGrant = (request) => {
  const { action, catId, activationSignal: lifetime, hostSession: scope, packageRoot } = request;
  if (action === 'detect') return grantAgentAdapterDshDesktop(request);
  if (process.platform !== 'win32' || !scope || !catId || !packageRoot || lifetime.aborted) return;
  const key = JSON.stringify([catId, scope.sessionId]);
  const current = stdioActivations.get(lifetime);
  if (action === 'release') {
    const record = current?.get(key);
    if (record) {
      record.released = true;
      if (!record.writer) current?.delete(key);
    }
    return;
  }
  if (action !== 'openSession' && action !== 'startTurn') return;
  const options = scope.hostOptions;
  const saved = options?.registeredAcpLaunch;
  const audit = options?.auditContext;
  if (
    !saved ||
    !audit ||
    !isAbsolute(scope.cwd) ||
    scope.executionAccount ||
    options.pluginNativeLaunch ||
    options.toolExecutionPolicy ||
    options.boundedWatcher ||
    options.liveCompanion ||
    options.requiredTools?.length ||
    options.cliConfigArgs?.length ||
    saved.config.transport === 'httpstream' ||
    (scope.resumeNativeSessionId && scope.resumePolicy !== 'fail')
  )
    return;
  if (options.contentBlocks?.some((block) => block.type !== 'text'))
    throw new HostProviderLaunchRejected('DeepSeek Harness 仅支持文本输入，本次请求未送出。');

  const launches = current ?? new Map<string, StdioSession>();
  stdioActivations.set(lifetime, launches);
  const existing = launches.get(key);
  const expectedId = action === 'startTurn' ? scope.nativeSessionId : scope.resumeNativeSessionId;
  if (
    action === 'startTurn' &&
    (!existing ||
      existing.released ||
      !expectedId ||
      scope.cwd !== existing.launch.cwd ||
      !isDeepStrictEqual(saved, existing.launch.saved))
  )
    return;
  const record =
    action === 'startTurn' && existing
      ? existing
      : { launch: { saved, cwd: scope.cwd, instructions: scope.instructions, catId, packageRoot } };
  const ownerScope = windowsProviderHostScopeFor(audit.invocationId);
  if (!ownerScope) linkStdioExecution(record, audit);
  let prepared: Promise<Awaited<ReturnType<typeof prepareDshDesktop>>> | undefined;
  return {
    async prepare(input, signal) {
      if (
        input.hostSessionId !== scope.sessionId ||
        input.resumeNativeSessionId !== expectedId ||
        input.instructions !== record.launch.instructions ||
        launches.get(key)?.writer
      )
        throw new Error('DSH ACP process preparation is outside the Host grant');
      const active = AbortSignal.any([lifetime, signal]);
      active.throwIfAborted();
      const { cwd, configurationScope, turnBridge } = await (prepared ??= prepareDshDesktop(record.launch));
      active.throwIfAborted();
      return { cwd, configurationScope, turnBridge };
    },
    async openProcess(input, signal) {
      if (!prepared || input.hostSessionId !== scope.sessionId || input.args.length || launches.get(key)?.writer)
        throw new Error('DSH ACP process launch is outside the Host grant');
      const active = AbortSignal.any([lifetime, signal]);
      active.throwIfAborted();
      launches.set(key, record);
      const writer = prepared.then(async (desktop) => {
        let host: WindowsProviderHost | undefined;
        let stopping: Promise<void> | undefined;
        let retirement: Promise<void> | undefined;
        const retire = () =>
          (retirement ??= (async () => {
            if (host) {
              await confirmProviderRetired(host, 'DSH ACP');
              clearExecution(record);
              if (!ownerScope) clearWindowsJobOwner(host.job.path);
              if (record.host === host) record.host = undefined;
            }
            await desktop.cleanup();
            if (record.writer === writer) record.writer = undefined;
            if (record.released && launches.get(key) === record) launches.delete(key);
          })());
        try {
          await desktop.materialize();
          active.throwIfAborted();
          host = await (ownerScope?.take() ?? prepareWindowsProviderHost());
          record.host = host;
          active.throwIfAborted();
          if (!ownerScope) linkStdioExecution(record, audit);
          desktop.verifyBootstrapCwd();
          const child = launchPlatformAgentAdapterProcess(host, desktop.plan);
          const exited = (async () => {
            for await (const status of child.exit) {
              await retire();
              return status;
            }
            throw new Error('DSH ACP process did not report its exit');
          })();
          void exited.catch(() => {});
          return {
            ...child,
            exit: (async function* () {
              yield await exited;
            })(),
            terminate() {
              return (stopping ??= (async () => {
                const timer = new AbortController();
                try {
                  await child.endInput().catch(() => {});
                  await Promise.race([exited, delay(45_000, undefined, { signal: timer.signal, ref: false })]);
                } finally {
                  timer.abort();
                  await retire();
                }
              })());
            },
          };
        } catch (error) {
          await retire();
          throw error;
        }
      });
      record.writer = writer;
      return writer.catch((error) => {
        if (record.writer === writer && !record.host) record.writer = undefined;
        throw error;
      });
    },
    ...(action === 'startTurn'
      ? {
          async authorizeTurn(input, signal) {
            if (
              !record.writer ||
              record.released ||
              input.hostSessionId !== scope.sessionId ||
              input.nativeSessionId !== expectedId ||
              input.prompt !== scope.prompt
            )
              throw new Error('DSH ACP turn is outside the Host grant');
            await options.beforeProviderLaunch?.({
              v: 1,
              message: { body: input.prompt },
              nativeInstructions: [{ body: record.launch.instructions, injectionDecision: 'native_l0_compiled' }],
              runtime: { provider: 'acp', carrier: 'acp', protocol: 'acp' },
              tools: { finalSurface: 'unknown' },
              providerNativeVisibility: 'unknown',
            });
            signal.throwIfAborted();
            lifetime.throwIfAborted();
            return { ok: true as const };
          },
        }
      : {}),
  };
};
