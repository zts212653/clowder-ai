import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import type { AgentAdapterLaunchPlan, AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { createWin32PrivateDirectory } from '../../../../config/win32-fs-security.js';
import { resolveCliPathEntry } from '../../../../utils/cli-resolve.js';
import { buildChildEnv } from '../../../../utils/cli-spawn.js';
import { parseShimFile } from '../../../../utils/cli-spawn-win.js';
import { isPathUnderRoots, pathsEqual, validateProjectPath } from '../../../../utils/project-path.js';
import { sanitizeCliStderr } from '../../../../utils/sanitize-cli-stderr.js';
import { prepareWindowsProviderHost, windowsWorkingDirectory } from '../../../../utils/windows-provider-host.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import type { PluginRuntimeAdmission } from '../../carrier/runtime-carrier.js';
import {
  confirmProviderRetired,
  createUnixProviderHost,
  isPrivateDirectorySecure,
  launchPlatformAgentAdapterProcess,
} from '../agent-adapter-native/agent-adapter-platform-process.js';

type Source = Pick<PluginRuntimeAdmission['instance'], 'pluginId' | 'packageDigest' | 'lifecycleState'>;
type PackageRecord = Pick<
  PluginRuntimeAdmission['packageRecord'],
  'pluginId' | 'packageDigest' | 'packageState' | 'provenance'
>;

export function admitsAgentLaunchPlans(instance: Source, record: PackageRecord): boolean {
  return (
    instance.lifecycleState === 'installed' &&
    record.packageState === 'installed' &&
    record.provenance?.kind === 'catalog' &&
    record.pluginId === instance.pluginId &&
    record.packageDigest === instance.packageDigest
  );
}

type LaunchScope = {
  plans: readonly AgentAdapterLaunchPlan[];
  action: AgentAdapterLaunchPlan['action'];
  packageRoot?: string;
  workspace: string;
  sessionId: string;
  resumeSessionId?: string;
  model?: string;
  activation: AbortSignal;
  assertCurrent: () => Promise<void>;
  onRetired?: () => void;
};

function refuse(reason: string): never {
  throw new HostProviderLaunchRejected(reason);
}

async function physicalFile(path: string) {
  const physical = await realpath(path);
  const stat = await lstat(path, { bigint: true });
  if (!stat.isFile() || !pathsEqual(path, physical)) refuse('Agent launch executable is outside its declared source');
  return { path: physical, stamp: [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':') };
}

async function resolvePlanExecutable({ source, command }: AgentAdapterLaunchPlan['executable'], packageRoot?: string) {
  if (source === 'path') return resolveCliPathEntry(command, { absoluteOnly: true });
  if (!packageRoot) return;
  const root = await realpath(packageRoot);
  const candidate = resolve(root, command);
  if (pathsEqual(packageRoot, root) && isPathUnderRoots(candidate, [root])) return candidate;
}

async function verifyPlanExecutable(plan: AgentAdapterLaunchPlan, packageRoot?: string) {
  const candidate = await resolvePlanExecutable(plan.executable, packageRoot);
  if (!candidate) return;
  const declared = await physicalFile(candidate);
  const windows = process.platform === 'win32';
  const shimPath =
    windows && plan.executable.source === 'path' && /\.cmd$/i.test(declared.path) ? parseShimFile(declared.path) : null;
  const shim = shimPath ? await physicalFile(shimPath) : undefined;
  const script = shim && !/\.exe$/i.test(shim.path) ? shim : undefined;
  const node = script ? resolveCliPathEntry('node.exe', { absoluteOnly: true }) : undefined;
  if (script && !node) refuse('Agent launch shim requires a host Node executable');
  const executable = node ? await physicalFile(node) : (shim ?? declared);
  if (windows && !/\.exe$/i.test(executable.path)) refuse('Agent launch requires a direct executable');
  return { declared, executable, script };
}

export function createAgentLaunchInspection(
  plans: readonly AgentAdapterLaunchPlan[],
  packageRoot?: string,
): NonNullable<AgentAdapterNativeRuntime['inspect']> {
  return async (signal) => {
    signal.throwIfAborted();
    try {
      const resolved = await Promise.all(plans.map((plan) => verifyPlanExecutable(plan, packageRoot)));
      signal.throwIfAborted();
      return { status: resolved.every(Boolean) ? 'ready' : 'not-installed' };
    } catch {
      signal.throwIfAborted();
      return { status: 'unavailable', reason: 'native_executable_unavailable' };
    }
  };
}

/** Read-only session.input. Selecting an unavailable plan neither creates a profile nor starts a process. */
export async function captureAgentLaunchInput(
  plan: AgentAdapterLaunchPlan,
  { packageRoot, workspace, sessionId, model, resumeSessionId }: LaunchScope,
) {
  const directory = isAbsolute(workspace) ? await validateProjectPath(workspace) : null;
  if (!directory || !pathsEqual(workspace, directory)) refuse('Agent launch workspace is outside its admitted scope');
  const directoryIdentity = await lstat(directory, { bigint: true });
  if (!directoryIdentity.isDirectory()) refuse('Agent launch workspace is outside its admitted scope');
  const candidate = await verifyPlanExecutable(plan, packageRoot);
  if (!candidate) refuse('Agent launch executable is unavailable');
  const { declared, executable, script } = candidate;
  const values = { sessionId, resumeSessionId, model, workspace: directory };
  const args = plan.args.map((arg) => {
    if (typeof arg === 'string' || arg.input === 'privateHome') return arg;
    const value = values[arg.input];
    if (value === undefined || (arg.input !== 'workspace' && !/^[a-zA-Z0-9][\w.:/@+-]{0,1023}$/.test(value)))
      refuse('Agent launch input is unavailable or invalid');
    return value;
  });
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        plan,
        declared,
        executable,
        script,
        directory,
        String(directoryIdentity.dev),
        String(directoryIdentity.ino),
        args,
      ]),
    )
    .digest('hex');
  return { executable: executable.path, script: script?.path, workspace: directory, args, fingerprint };
}

const systemKeys = ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec', 'LANG', 'LC_ALL'] as const;

export function createAgentLaunchProcess(scope: LaunchScope): NonNullable<AgentAdapterNativeRuntime['openProcess']> {
  let started = false;
  return async ({ hostSessionId, planId }, requested) => {
    const plan = scope.plans.find(({ id, action }) => id === planId && action === scope.action);
    if (started || hostSessionId !== scope.sessionId || !plan)
      refuse('Agent launch plan is outside its admitted action');
    started = true;
    const signal = AbortSignal.any([scope.activation, requested]);
    signal.throwIfAborted();
    await scope.assertCurrent();
    const frozen = await captureAgentLaunchInput(plan, scope);
    signal.throwIfAborted();
    // session.prepare starts here. All writes belong to this process and remain private until its tree is gone.
    const tempRoot = await realpath(tmpdir());
    const windows = process.platform === 'win32';
    const home = windows
      ? resolve(tempRoot, `agent-launch-${randomUUID()}`)
      : await mkdtemp(resolve(tempRoot, 'agent-launch-'));
    let host: Awaited<ReturnType<typeof prepareWindowsProviderHost>> | undefined;
    let retired: Promise<void> | undefined;
    const retire = () =>
      (retired ??= (async () => {
        if (host) await confirmProviderRetired(host, 'Agent launch');
        await rm(home, { recursive: true, force: true, maxRetries: 2 });
        scope.onRetired?.();
      })().catch((error) => {
        retired = undefined;
        throw error;
      }));
    try {
      if (windows) createWin32PrivateDirectory(home);
      if (
        !(await lstat(home)).isDirectory() ||
        !pathsEqual(home, await realpath(home)) ||
        !isPrivateDirectorySecure([home])
      )
        refuse('Agent launch private directory is unsafe');
      const cwd = plan.cwd === 'privateHome' ? home : frozen.workspace;
      const args = frozen.args.map((arg) => (typeof arg === 'string' ? arg : home));
      if (frozen.script) args.unshift(frozen.script);
      host = windows ? await prepareWindowsProviderHost() : createUnixProviderHost();
      if (windows) {
        const exposesWorkspace = plan.args.some((arg) => typeof arg !== 'string' && arg.input === 'workspace');
        await host.holdWorkingDirectory(windowsWorkingDirectory(exposesWorkspace ? frozen.workspace : cwd), signal);
      }
      if ((await captureAgentLaunchInput(plan, scope)).fingerprint !== frozen.fingerprint)
        refuse('Agent launch input changed during preparation');
      await scope.assertCurrent();
      signal.throwIfAborted();
      const env = buildChildEnv(
        {
          ...Object.fromEntries(systemKeys.map((key) => [key, process.env[key] ?? null])),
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
        },
        { workingDirectory: cwd, inheritParentEnv: false },
      );
      const child = launchPlatformAgentAdapterProcess(
        host,
        { command: frozen.executable, args, cwd, env },
        {
          redactStderr: (line) => sanitizeCliStderr(line, { additionalHomePaths: [home] }),
        },
      );
      return {
        ...child,
        exit: (async function* () {
          try {
            for await (const result of child.exit) {
              await retire();
              yield result;
            }
          } finally {
            await retire();
          }
        })(),
        terminate: retire,
      };
    } catch (error) {
      await retire();
      throw error;
    }
  };
}
