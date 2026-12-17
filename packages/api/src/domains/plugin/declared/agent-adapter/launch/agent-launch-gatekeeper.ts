import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { secretRuntimeScript } from '@cat-cafe/mcp-server/dist/secret-runtime.js';
import { escapeRegExp } from '@cat-cafe/shared';
import type { AgentAdapterEntry, AgentAdapterLaunchPlan, AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { resolveAccountStoreTopology } from '../../../../../config/account-store-topology.js';
import {
  createWin32PrivateChildDirectoryAsync,
  createWin32PrivateDirectoryAsync,
} from '../../../../../config/win32-fs-security.js';
import { resolveCatCafeDataRoot } from '../../../../../utils/cli-process-ownership.js';
import { resolveCliPathEntry } from '../../../../../utils/cli-resolve.js';
import { buildChildEnv } from '../../../../../utils/cli-spawn.js';
import { parseShimTarget } from '../../../../../utils/cli-spawn-win.js';
import { startCliSessionSpan } from '../../../../../utils/native-cli/cli-session-span.js';
import { isPathUnderRoots, pathsEqual, validateProjectPath } from '../../../../../utils/project-path.js';
import { sanitizeCliStderr } from '../../../../../utils/sanitize-cli-stderr.js';
import { clearWindowsJobOwner, type WindowsJobOwnerRecord } from '../../../../../utils/windows-job-owner.js';
import {
  prepareWindowsProviderHost,
  windowsProviderHostScopeFor,
  windowsWorkingDirectory,
} from '../../../../../utils/windows-provider-host.js';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import { BUNDLED_AGENT_DEFINITIONS } from '../../../bundled-plugin-definitions.js';
import type { PluginRuntimeAdmission } from '../../../carrier/runtime-carrier.js';
import type { AgentAdapterV2HostContext } from '../../agent-adapter-session-provider.js';
import { ensureAgentProfileDirectory } from '../agent-file-resources.js';
import {
  confirmProviderRetired,
  createUnixProviderHost,
  createWindowsDiscoveryHost,
  isPrivateDirectorySecureAsync,
  launchPlatformAgentAdapterProcess,
} from './agent-adapter-platform-process.js';
import { readHostNativeEnvironment } from './host-launch-environment.js';
import { admitsNativeProfileHelper, type NativeProfileAuthority } from './native-profile-authority.js';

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

function bundledLaunchPlans(pluginId: string, contributionId: string) {
  return BUNDLED_AGENT_DEFINITIONS.find(
    ({ manifest }) => manifest.pluginId === pluginId,
  )?.producer.adapterDeclaration.adapters.find(({ id }) => id === contributionId)?.launchPlan;
}

export function requiresBoundNativeProfile(pluginId: string, entry: AgentAdapterEntry): boolean {
  const declared = 'launchPlan' in entry ? entry.launchPlan : undefined;
  const bundled = bundledLaunchPlans(pluginId, entry.id);
  return (
    declared?.some((plan) => plan.requiresNativeProfile === true) === true ||
    bundled?.some((plan) => plan.requiresNativeProfile === true) === true
  );
}

type LaunchScope = {
  plans: readonly AgentAdapterLaunchPlan[];
  action: AgentAdapterLaunchPlan['action'];
  packageRoot?: string;
  nativeCommand?: string;
  workspace: string;
  sessionId: string;
  invocationId?: string;
  resumeSessionId?: string;
  model?: string;
  role?: string;
  prompt?: string;
  instructions?: string;
  sessionHome?: string;
  /**
   * The verified bundled admission for this contribution. The transport supplies it only when the
   * launch owns a real member profile; it is never derived from a plan or a plugin-provided value.
   */
  nativeProfileAuthority?: NativeProfileAuthority;
  accountEnv?: Readonly<Record<string, string | null>>;
  accountSlots?: { apiKey?: string; endpoint?: string };
  registeredAcpLaunch?: {
    command: string;
    args: readonly string[];
    cwd: string;
    environment: Readonly<Record<string, string>>;
    executionApproval?: 'auto' | 'ask_user';
    permissionPolicy?: string;
  };
  callbackToken?: string;
  parentSpan?: Parameters<typeof startCliSessionSpan>[0];
  diagnosticEnv?: Readonly<Record<string, string>>;
  observeStderr?: { onLine(line: string): void; retainLine(line: string): boolean };
  onFailure?: (detail: { code?: string; message: string }) => void;
  liveness?: Pick<Extract<AgentAdapterV2HostContext, { action: 'startTurn' }>, 'livenessProbe' | 'onLivenessWarning'>;
  prepareHelperInput?: (
    input: NonNullable<Extract<AgentAdapterLaunchPlan['executable'], { source: 'packageNode' }>['nativeInput']>,
    runHome: string,
    profileHome: string,
    signal: AbortSignal,
  ) => Promise<{
    metadata: Readonly<Record<string, unknown>>;
    credentials?: readonly string[];
    credentialSlots?: Readonly<Record<string, string>>;
    bindWindowsJob?: (job: WindowsJobOwnerRecord) => void;
    dispose?: () => Promise<void>;
  }>;
  activation: AbortSignal;
  assertCurrent: () => Promise<void>;
  onRetired?: () => void;
  /**
   * A read-only discovery probe (`detect`). On Windows it skips the surrogate provider host and
   * its PowerShell Job ownership handshake, which cost seconds per probe; the verified executable
   * still runs in the private home with the constrained environment and is reaped on terminate.
   */
  discovery?: boolean;
};

function refuse(reason: string): never {
  throw new HostProviderLaunchRejected(reason);
}
export { refuse as refuseAgentLaunch };

const privateLaunchBases = new Map<string, Promise<string>>();

function privateLaunchBase(root: string) {
  const cached = privateLaunchBases.get(root);
  if (cached) return cached;
  const base = (async () => {
    const directory = resolve(root, `cat-cafe-agent-launch-${randomUUID()}`);
    await createWin32PrivateDirectoryAsync(directory);
    return directory;
  })().catch((error) => {
    privateLaunchBases.delete(root);
    throw error;
  });
  privateLaunchBases.set(root, base);
  return base;
}

export async function createAgentLaunchHome(base?: string): Promise<string> {
  const root = await realpath(base ?? tmpdir());
  if (process.platform !== 'win32') return mkdtemp(resolve(root, 'agent-launch-'));
  if (base === undefined) {
    // Cold detection creates several private homes at once. One process-lifetime private parent
    // inherits its DACL to each child, so each launch pays a directory mkdir instead of a second
    // `whoami` + two `icacls` round-trips while the first probe is already waiting on the clock.
    const privateBase = await privateLaunchBase(root);
    const home = resolve(privateBase, `agent-launch-${randomUUID()}`);
    await createWin32PrivateChildDirectoryAsync(privateBase, home);
    return home;
  }
  const home = resolve(root, `agent-launch-${randomUUID()}`);
  await createWin32PrivateDirectoryAsync(home);
  return home;
}

export async function isAgentReadWorkspaceSeparated(
  cwd: string,
  projectRoot: string,
  protectedPaths: readonly string[],
) {
  const workspace = await validateProjectPath(cwd);
  if (!workspace || !pathsEqual(cwd, workspace)) return false;
  const { primaryRoot, legacyRoot } = resolveAccountStoreTopology(projectRoot);
  const roots = [
    join(primaryRoot, '.cat-cafe'),
    resolveCatCafeDataRoot(),
    ...protectedPaths.map((path) => resolve(path)),
    ...(legacyRoot ? [join(legacyRoot, '.cat-cafe')] : []),
  ];
  const physicalRoots = await Promise.all(
    roots.map((root) =>
      realpath(root).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return root;
        throw error;
      }),
    ),
  );
  return ![...roots, ...physicalRoots].some(
    (root) => isPathUnderRoots(root, [workspace]) || isPathUnderRoots(workspace, [root]),
  );
}

export function agentProfileKey(identity: readonly (string | undefined)[]) {
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

export async function requirePrivateLaunchDirectory(
  path: string,
  reason = 'Agent launch private directory is unsafe',
  stat?: Awaited<ReturnType<typeof lstat>>,
) {
  if (
    !isAbsolute(path) ||
    !(stat ?? (await lstat(path))).isDirectory() ||
    !pathsEqual(path, await realpath(path)) ||
    !(await isPrivateDirectorySecureAsync([path]))
  )
    refuse(reason);
  return path;
}

async function physicalAgentDataRoot() {
  const dataRoot = resolveCatCafeDataRoot();
  await mkdir(dataRoot, { recursive: true });
  const physical = await realpath(dataRoot);
  if (!(await lstat(physical)).isDirectory()) refuse('Agent profile data root is unsafe');
  return physical;
}

async function ensurePrivateAgentProfileDirectory(root: string, relativePath: string) {
  const directories: string[] = [];
  let parent = root;
  for (const part of relativePath.split('/')) {
    const directory = resolve(parent, part);
    if (pathsEqual(directory, parent) || !isPathUnderRoots(directory, [parent]))
      refuse('Agent profile directory is outside its private data root');
    const existing = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!existing) {
      if (process.platform === 'win32') await createWin32PrivateDirectoryAsync(directory);
      else
        await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
        });
    }
    const entry = existing ?? (await lstat(directory));
    if (!entry.isDirectory() || !pathsEqual(directory, await realpath(directory)))
      refuse('Agent profile directory is linked');
    directories.push(directory);
    parent = directory;
  }
  if (!(await isPrivateDirectorySecureAsync(directories))) refuse('Agent profile directory is not private');
  return parent;
}

export async function openAgentNativeProfile(
  identity: readonly (string | undefined)[],
  legacy?: { directory: string; profileDirectory?: string; role?: string },
): Promise<string> {
  const dataRoot = await physicalAgentDataRoot();
  const digest = agentProfileKey(identity);
  if (legacy?.role && (!/^[\w.-]{1,255}$/.test(legacy.role) || legacy.role === '.' || legacy.role.includes('..')))
    refuse('Agent profile role path is invalid');
  const path = legacy?.role
    ? [legacy.directory, digest, legacy.profileDirectory, legacy.role].filter(Boolean).join('/')
    : `${legacy?.directory ?? 'agent-runtime-profiles'}/${digest}`;
  return ensurePrivateAgentProfileDirectory(dataRoot, path);
}

/** Adopt the member's existing profile without rekeying its native history. */
export async function openAgentAccountProfile(profile: { path: string; create?: true }): Promise<string> {
  const { path, create } = profile;
  if (!isAbsolute(path)) refuse('Agent account profile must be absolute');
  if (!create) return requirePrivateLaunchDirectory(path);
  const dataRoot = resolveCatCafeDataRoot();
  const physicalRoot = await physicalAgentDataRoot();
  const parentRoot = isPathUnderRoots(path, [physicalRoot]) ? physicalRoot : dataRoot;
  if (!isPathUnderRoots(path, [parentRoot]) || pathsEqual(path, parentRoot))
    refuse('Agent account profile is outside its private data root');
  const physicalPath = resolve(physicalRoot, relative(parentRoot, path));
  return ensurePrivateAgentProfileDirectory(physicalRoot, relative(physicalRoot, physicalPath).split(sep).join('/'));
}

export async function releaseAgentLaunchHome(home: string, base = tmpdir()): Promise<void> {
  const root = await realpath(base);
  const physical = await realpath(home).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!physical) return;
  if (!isPathUnderRoots(home, [root]) || !pathsEqual(home, physical))
    refuse('Agent launch private directory is outside its admitted scope');
  await rm(home, { recursive: true, force: true, maxRetries: 2 });
}

/** Package-internal files: symlinks are always refused so a package cannot escape its admission boundary. */
async function physicalFile(path: string) {
  const physical = await realpath(path);
  const stat = await lstat(path, { bigint: true });
  if (!stat.isFile() || !pathsEqual(path, physical)) refuse('Agent launch executable is outside its declared source');
  return { path: physical, stamp: [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':') };
}

/**
 * Externally installed executables (PATH CLI entries, process.execPath, shim-resolved Node): the
 * administrator's symlink (as Homebrew installs every CLI under `bin/`) is legitimate, so the entry
 * is pinned to its physical target instead of being refused for being a link.
 */
async function resolvePhysicalExecutable(path: string) {
  const physical = await realpath(path);
  const stat = await lstat(physical, { bigint: true });
  if (!stat.isFile()) refuse('Agent launch executable is outside its declared source');
  return { path: physical, stamp: [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':') };
}

async function resolvePlanExecutable({ source, command }: AgentAdapterLaunchPlan['executable'], packageRoot?: string) {
  // Only the gatekeeper extracts verified targets from npm PowerShell shims, without a shell.
  if (source === 'path') return resolveCliPathEntry(command, { absoluteOnly: true, npmShim: true });
  return resolveAgentPackageFile(command, packageRoot);
}

async function resolveAgentPackageFile(path: string, packageRoot?: string): Promise<string | undefined> {
  if (!packageRoot) return;
  const root = await realpath(packageRoot);
  if (!pathsEqual(packageRoot, root)) {
    if (process.platform !== 'win32' || !isAbsolute(packageRoot)) return;
    // Realpath expands DOS short names. Verify the original path component by
    // component so a junction or other link cannot redirect the package root.
    for (let directory = packageRoot; ; directory = dirname(directory)) {
      if (!(await lstat(directory)).isDirectory()) return;
      if (dirname(directory) === directory) break;
    }
  }
  const candidate = resolve(root, path);
  if (isPathUnderRoots(candidate, [root])) return candidate;
}

export async function readAgentAssetPaths(
  assets: readonly { id: string; path: string }[],
  packageRoot?: string,
): Promise<Readonly<Record<string, string>>> {
  const entries = await Promise.all(
    assets.map(async ({ id, path }) => {
      const file = await resolveAgentPackageFile(path, packageRoot);
      if (!file) refuse('Agent asset is outside its declared package');
      return [id, (await physicalFile(file)).path];
    }),
  );
  return Object.fromEntries(entries);
}

export function readAgentHostScript(id: string, path: string) {
  return readAgentAssetPaths([{ id, path }], dirname(secretRuntimeScript(path)));
}

function pathSearchEnvironment() {
  return process.env.PATH ?? process.env.Path ?? (process.platform === 'win32' ? '' : '/usr/bin:/bin');
}

type ResolvedPlanCandidate = { at: number; value: string | null; searchPath: string };
const RESOLVED_PLAN_CANDIDATE_TTL_MS = 2_000;
const resolvedPlanCandidates = new Map<string, ResolvedPlanCandidate>();

type VerifiedExecutable = { readonly path: string; readonly stamp: string };
type PlanExecutableVerification = {
  readonly declared: VerifiedExecutable;
  readonly executable: VerifiedExecutable;
  readonly script?: VerifiedExecutable;
  readonly fixedArgs?: readonly string[];
};

export function verifiedLaunchArguments({
  script,
  fixedArgs = [],
}: Pick<PlanExecutableVerification, 'script' | 'fixedArgs'>) {
  return script ? [script.path, ...fixedArgs] : fixedArgs;
}

const VERIFIED_EXECUTABLE_TTL_MS = 2_000;
const verifiedExecutables = new Map<
  string,
  { at: number; value: PlanExecutableVerification | undefined; searchPath: string }
>();

async function isResolvablePathCandidate(candidate: string) {
  try {
    if (!(await stat(candidate)).isFile()) return false;
    await access(candidate, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolvePlanCandidate(selection: AgentAdapterLaunchPlan['executable'], packageRoot?: string) {
  const cacheKey = JSON.stringify([selection, packageRoot]);
  const searchPath = pathSearchEnvironment();
  const cached = resolvedPlanCandidates.get(cacheKey);
  if (cached && cached.searchPath === searchPath && Date.now() - cached.at < RESOLVED_PLAN_CANDIDATE_TTL_MS) {
    if (cached.value === null) return undefined;
    if (
      selection.source !== 'path' ||
      ((await isResolvablePathCandidate(cached.value)) && pathSearchEnvironment() === searchPath)
    )
      return cached.value;
  }
  const resolvedSearchPath = pathSearchEnvironment();
  const value = await resolvePlanExecutable(selection, packageRoot);
  resolvedPlanCandidates.set(cacheKey, { at: Date.now(), value: value ?? null, searchPath: resolvedSearchPath });
  return value;
}

/** Re-read the current file identity behind an already admitted path without re-walking PATH. */
async function restampVerifiedExecutable(entry: VerifiedExecutable) {
  try {
    const info = await lstat(entry.path, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink()) return undefined;
    return { path: entry.path, stamp: [info.dev, info.ino, info.size, info.mtimeNs].join(':') };
  } catch {
    return undefined;
  }
}

async function refreshVerifiedExecutable(value: PlanExecutableVerification | undefined) {
  if (!value) return value;
  const declared = await restampVerifiedExecutable(value.declared);
  if (!declared || declared.stamp !== value.declared.stamp) return undefined;
  const executable = await restampVerifiedExecutable(value.executable);
  if (!executable) return undefined;
  const script = value.script ? await restampVerifiedExecutable(value.script) : undefined;
  if (value.script && !script) return undefined;
  return { ...value, declared, executable, ...(script ? { script } : {}) };
}

export async function verifyPlanExecutable(
  selection: AgentAdapterLaunchPlan['executable'],
  packageRoot?: string,
  selectedPath?: string,
  purpose: 'process' | 'nativeInput' = 'process',
) {
  if (selectedPath && (selection.source !== 'path' || !isAbsolute(selectedPath)))
    refuse('Agent discovery command is outside its admitted executable path');
  // Several adapters from one package probe the same native command in a burst. Re-resolving the
  // whole PATH and physical package tree for each of them costs more than the probe itself, so a
  // just-verified identity is reused briefly. A cache hit still re-stats every admitted path so
  // the caller's fingerprint sees a replacement instead of a stale stamp.
  const cacheKey = JSON.stringify([selection, packageRoot, selectedPath, purpose]);
  const searchPath = pathSearchEnvironment();
  const cached = verifiedExecutables.get(cacheKey);
  if (cached && cached.searchPath === searchPath && Date.now() - cached.at < VERIFIED_EXECUTABLE_TTL_MS) {
    const refreshed = await refreshVerifiedExecutable(cached.value);
    if (refreshed !== undefined && pathSearchEnvironment() === searchPath) return refreshed;
    verifiedExecutables.delete(cacheKey);
  }
  const value = await verifyPlanExecutableUncached(selection, packageRoot, selectedPath, purpose);
  if (pathSearchEnvironment() === searchPath) verifiedExecutables.set(cacheKey, { at: Date.now(), value, searchPath });
  return value;
}

async function verifyPlanExecutableUncached(
  selection: AgentAdapterLaunchPlan['executable'],
  packageRoot: string | undefined,
  selectedPath: string | undefined,
  purpose: 'process' | 'nativeInput',
): Promise<PlanExecutableVerification | undefined> {
  const candidate = selectedPath ?? (await resolvePlanCandidate(selection, packageRoot));
  if (!candidate) return;
  // Package-sourced files stay symlink-strict; externally installed PATH executables pin to their realpath.
  const declared =
    selection.source === 'path' ? await resolvePhysicalExecutable(candidate) : await physicalFile(candidate);
  if (selection.source === 'packageNode') {
    const executable = await resolvePhysicalExecutable(process.execPath);
    return { declared, executable, script: declared };
  }
  const windows = process.platform === 'win32';
  const target =
    windows && selection.source === 'path' && /\.(?:cmd|bat|ps1)$/i.test(declared.path)
      ? parseShimTarget(declared.path)
      : null;
  // A version-selecting batch launcher cannot always be reduced to a static target.
  // Preserve its pinned file identity as package helper input only. The Host still launches an executable.
  if (
    purpose === 'nativeInput' &&
    windows &&
    selection.source === 'path' &&
    !target &&
    /\.(cmd|bat)$/i.test(declared.path)
  ) {
    const batch = await readFile(declared.path, 'utf8');
    const forwards = batch.split(/\r?\n/).some((line) => {
      const call = line.trim().match(/^@?(?:call\s+)?(?:"([^"]+)"|(\S+))\s+(.*?)%\*$/i);
      if (!call) return false;
      const command = call[1] ?? call[2];
      if (/(?:^|[\\/])node(?:\.exe)?$/i.test(command)) return /(?:\.[cm]?js|%\w+%)"?\s+$/i.test(call[3]);
      return /\.(?:exe|cmd|bat)$/i.test(command) || /^%\w+%$/.test(command);
    });
    if (forwards) return { declared, executable: declared };
  }
  const shim = target ? await resolvePhysicalExecutable(target.path) : undefined;
  const script = shim && !/\.exe$/i.test(shim.path) ? shim : undefined;
  const node = script ? resolveCliPathEntry('node.exe', { absoluteOnly: true }) : undefined;
  if (script && !node) refuse('Agent launch shim requires a host Node executable');
  const executable = node ? await resolvePhysicalExecutable(node) : (shim ?? declared);
  if (windows && !/\.exe$/i.test(executable.path)) refuse('Agent launch requires a direct executable');
  return { declared, executable, script, fixedArgs: target?.args };
}

export function createAgentLaunchInspection(
  plans: readonly AgentAdapterLaunchPlan[],
  packageRoot?: string,
): NonNullable<AgentAdapterNativeRuntime['inspect']> {
  return async (signal) => {
    signal.throwIfAborted();
    try {
      const executables = plans.flatMap(({ executable }): AgentAdapterLaunchPlan['executable'][] =>
        executable.source === 'packageNode' && executable.nativeInput?.command && !executable.nativeInput.registeredAcp
          ? [executable, { source: 'path', command: executable.nativeInput.command }]
          : [executable],
      );
      // Parallel plans otherwise repeat the same PATH walk before the first verification populates the cache.
      // This inspection has one package root. Keep every distinct executable declaration under that root.
      const unique = new Map(executables.map((executable) => [JSON.stringify(executable), executable]));
      const resolved = await Promise.all(
        Array.from(unique.values(), (executable) => verifyPlanExecutable(executable, packageRoot)),
      );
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
  {
    packageRoot,
    workspace,
    sessionId,
    model,
    role,
    resumeSessionId,
    prompt,
    instructions,
    sessionHome,
    registeredAcpLaunch,
    nativeCommand,
  }: LaunchScope,
) {
  if (plan.requiresNativeProfile && !sessionHome) refuse('Agent launch requires a scoped native profile');
  const directory = isAbsolute(workspace) ? await validateProjectPath(workspace) : null;
  if (!directory || !pathsEqual(workspace, directory)) refuse('Agent launch workspace is outside its admitted scope');
  const directoryIdentity = await lstat(directory, { bigint: true });
  if (!directoryIdentity.isDirectory()) refuse('Agent launch workspace is outside its admitted scope');
  const candidate = await verifyPlanExecutable(plan.executable, packageRoot);
  if (!candidate) refuse('Agent launch executable is unavailable');
  const nativeInput = plan.executable.source === 'packageNode' ? plan.executable.nativeInput : undefined;
  const helperCommand = !nativeInput
    ? undefined
    : nativeInput.registeredAcp
      ? registeredAcpLaunch && {
          // The registered ACP launcher arrives already resolved to its physical path by the
          // transport, and it is a host-installed CLI rather than package content, so the strict
          // check is kept here: it is never a package escape and needs no relaxation.
          executable: await physicalFile(registeredAcpLaunch.command),
          script: undefined,
        }
      : nativeInput.command
        ? await verifyPlanExecutable(
            { source: 'path', command: nativeInput.command },
            undefined,
            nativeCommand,
            'nativeInput',
          )
        : undefined;
  if ((nativeInput?.registeredAcp || nativeInput?.command) && !helperCommand)
    refuse('Agent helper native executable is unavailable');
  const { declared, executable, script } = candidate;
  const args = materializeAgentLaunchArguments(plan, {
    sessionId,
    resumeSessionId,
    model,
    role,
    workspace: directory,
    prompt,
  });
  if (candidate.fixedArgs) args.unshift(...candidate.fixedArgs);
  const frozenInput = plan.frozenStdin && (plan.frozenStdin.input === 'prompt' ? prompt : instructions);
  if (plan.frozenStdin && frozenInput === undefined) refuse('Agent launch frozen input is unavailable');
  const stdin =
    plan.frozenStdin && frozenInput !== undefined
      ? plan.frozenStdin.jsonLine.replace('{{input}}', () => JSON.stringify(frozenInput))
      : undefined;
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        plan,
        declared,
        executable,
        script,
        helperCommand,
        registeredAcpLaunch,
        nativeCommand,
        directory,
        String(directoryIdentity.dev),
        String(directoryIdentity.ino),
        args,
        stdin,
      ]),
    )
    .digest('hex');
  return {
    executable: executable.path,
    script: script?.path,
    workspace: directory,
    args,
    stdin,
    fingerprint,
    helperCommand: helperCommand && {
      ...helperCommand,
      args: registeredAcpLaunch?.args ?? verifiedLaunchArguments(helperCommand),
    },
  };
}

type PrivateArgument = { input: 'privateHome'; path?: string; prefix?: string };

/** Expand declared arguments from Host-owned inputs. A flagged optional input contributes nothing when absent. */
export function materializeAgentLaunchArguments(
  { args }: AgentAdapterLaunchPlan,
  inputs: {
    sessionId: string;
    workspace: string;
    resumeSessionId?: string;
    model?: string;
    role?: string;
    prompt?: string;
    messageImagePaths?: readonly string[];
  },
): (string | PrivateArgument)[] {
  return args.flatMap((arg): (string | PrivateArgument)[] => {
    if (typeof arg === 'string') return [arg];
    if (arg.input === 'privateHome') return ['path' in arg ? arg : { input: 'privateHome' }];
    if (arg.input === 'role') {
      if (!inputs.role || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(inputs.role)) refuse('Agent launch role is invalid');
      return [`${arg.prefix ?? ''}${inputs.role}${arg.suffix ?? ''}`];
    }
    if (arg.input === 'messageImagePaths') {
      return (inputs.messageImagePaths ?? []).flatMap((path) => {
        if (!isAbsolute(path) || path.includes('\0')) refuse('Agent launch image path is invalid');
        return [arg.flag, path];
      });
    }
    const value = inputs[arg.input];
    if ('flag' in arg && !value) return [];
    if (value === undefined || value.includes('\0')) refuse('Agent launch input is unavailable or invalid');
    if ('flag' in arg && arg.input === 'model') {
      if (value.startsWith('-')) refuse('Agent launch input is unavailable or invalid');
      return [arg.flag, value];
    }
    if (arg.input !== 'workspace' && arg.input !== 'prompt' && !/^[a-zA-Z0-9][\w.:/@+-]{0,1023}$/.test(value))
      refuse('Agent launch input is unavailable or invalid');
    return 'flag' in arg ? [arg.flag, value] : [value];
  });
}

const systemKeys = ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec', 'LANG', 'LC_ALL'] as const;
const controlEnv =
  /^(?:AGENT_ADAPTER_|CAT_CAFE_|NODE_|NPM_|LD_|DYLD_|PYTHON|GIT_|BASH_|PSMODULEPATH$|PATH$|PATHEXT$|SYSTEMROOT$|WINDIR$|COMSPEC$|HOME$|USERPROFILE$|APPDATA$|LOCALAPPDATA$|XDG_|TEMP$|TMP$|TMPDIR$|PWD$|INIT_CWD$)/i;

function redactAgentCredentialOutput(secrets: readonly string[]) {
  const values = [...new Set(secrets.flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]))].sort(
    (left, right) => right.length - left.length,
  );
  const pattern = new RegExp(values.map(escapeRegExp).join('|'), 'g');
  const marker = '[TOKEN_REDACTED]';
  return {
    line: (line: string) => line.replace(pattern, marker),
    async *stream(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
      const decoder = new StringDecoder();
      const tail = values[0].length - 1;
      let pending = '';
      for await (const bytes of source) {
        pending += decoder.write(Buffer.from(bytes));
        let boundary = pending.length;
        for (let start = Math.max(0, pending.length - tail); start < pending.length; start++) {
          const partial = pending.slice(start);
          if (values.some((value) => value.length > partial.length && value.startsWith(partial))) {
            boundary = start;
            break;
          }
        }
        if (boundary && /[\uD800-\uDBFF]/.test(pending[boundary - 1])) boundary--;
        if (boundary <= 0) continue;
        let cursor = 0;
        let output = '';
        for (const match of pending.matchAll(pattern)) {
          if (match.index >= boundary) break;
          output += pending.slice(cursor, match.index) + marker;
          cursor = match.index + match[0].length;
        }
        const end = Math.max(cursor, boundary);
        yield Buffer.from(output + pending.slice(cursor, end));
        pending = pending.slice(end);
      }
      pending += decoder.end();
      if (pending) yield Buffer.from(pending.replace(pattern, marker));
    },
  };
}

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
    const windows = process.platform === 'win32';
    const home = scope.sessionHome ?? (await createAgentLaunchHome());
    let host: Awaited<ReturnType<typeof prepareWindowsProviderHost>> | undefined;
    let helperHome: string | undefined;
    let helperBase: string | undefined;
    let preparedHelper: Awaited<ReturnType<NonNullable<LaunchScope['prepareHelperInput']>>> | undefined;
    let retired: Promise<void> | undefined;
    let cliSpan: ReturnType<typeof startCliSessionSpan>;
    const retire = () =>
      (retired ??= (async () => {
        if (host) await confirmProviderRetired(host, 'Agent launch');
        await preparedHelper?.dispose?.();
        if (helperHome) await releaseAgentLaunchHome(helperHome, helperBase);
        if (!scope.sessionHome) await releaseAgentLaunchHome(home);
        if (windows && plan.diagnosticOnly && host?.job && !host.linkedExecution) clearWindowsJobOwner(host.job.path);
        cliSpan?.end();
        scope.onRetired?.();
      })().catch((error) => {
        retired = undefined;
        throw error;
      }));
    try {
      await requirePrivateLaunchDirectory(home);
      const privateCwd = plan.privateCwd;
      const cwd =
        plan.cwd === 'privateHome'
          ? await ensureAgentProfileDirectory(
              home,
              typeof privateCwd === 'object'
                ? `${privateCwd.directory}/${createHash('sha256').update(frozen.workspace).digest('hex').slice(0, 16)}`
                : (privateCwd ?? '.'),
            )
          : frozen.workspace;
      const args = await Promise.all(
        frozen.args.map(async (arg) => {
          if (typeof arg === 'string') return arg;
          if (!arg.path) return home;
          const parent = await ensureAgentProfileDirectory(home, posix.dirname(arg.path));
          const path = resolve(parent, posix.basename(arg.path));
          const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
          });
          if (stat?.isSymbolicLink() || (stat && !pathsEqual(path, await realpath(path))))
            refuse('Agent launch private argument is linked');
          return (arg.prefix ?? '') + path;
        }),
      );
      if (frozen.script) args.unshift(frozen.script);
      let inputFile: string | undefined;
      const nativeInput = plan.executable.source === 'packageNode' ? plan.executable.nativeInput : undefined;
      if (nativeInput && scope.prepareHelperInput) {
        const nativeCwd = scope.registeredAcpLaunch?.cwd;
        // A verified native CWD can be outside the Host's write scope. The helper's input
        // belongs in the private launch area in that case, while the native CWD stays verified.
        helperBase =
          nativeCwd && (process.permission?.has('fs.write', nativeCwd) ?? true)
            ? nativeCwd
            : nativeInput.runDirectory
              ? await ensureAgentProfileDirectory(home, nativeInput.runDirectory)
              : undefined;
        helperHome = await createAgentLaunchHome(helperBase);
        inputFile = resolve(helperHome, 'input.json');
        preparedHelper = await scope.prepareHelperInput(nativeInput, helperHome, home, signal);
        await writeFile(
          inputFile,
          JSON.stringify({
            ...preparedHelper.metadata,
            command: frozen.helperCommand?.executable.path,
            args: frozen.helperCommand?.args ?? [],
            ...(scope.registeredAcpLaunch && {
              registeredAcp: {
                cwd: scope.registeredAcpLaunch.cwd,
                environment: scope.registeredAcpLaunch.environment,
                executionApproval: scope.registeredAcpLaunch.executionApproval,
                permissionPolicy: scope.registeredAcpLaunch.permissionPolicy,
              },
            }),
            model: scope.model,
            role: scope.role,
            workspace: frozen.workspace,
            profileHome: home,
            runHome: helperHome,
            nativeSessionId: scope.resumeSessionId,
            prompt: scope.prompt,
            instructions: scope.instructions,
          }),
          { flag: 'wx', mode: 0o600 },
        );
      } else if (nativeInput) refuse('Agent helper input is unavailable');
      const hostScope = windowsProviderHostScopeFor(scope.invocationId);
      host = hostScope
        ? await hostScope.take()
        : windows
          ? scope.discovery
            ? createWindowsDiscoveryHost()
            : await prepareWindowsProviderHost()
          : createUnixProviderHost();
      if (windows && host.job) preparedHelper?.bindWindowsJob?.(host.job);
      if (windows) await host.holdWorkingDirectory(windowsWorkingDirectory(cwd), signal);
      if ((await captureAgentLaunchInput(plan, scope)).fingerprint !== frozen.fingerprint)
        refuse('Agent launch input changed during preparation');
      await scope.assertCurrent();
      signal.throwIfAborted();
      if (Object.keys(plan.env ?? {}).some((name) => controlEnv.test(name)))
        refuse('Agent launch environment overlaps process controls');
      const slots = nativeInput?.accountSlots;
      const slotValues = Object.fromEntries(
        Object.entries(slots ?? {}).flatMap(([slot, name]) => {
          const value =
            slot === 'apiKey' ? scope.accountSlots?.apiKey : (scope.accountEnv?.[name] ?? scope.accountSlots?.endpoint);
          return value ? [[name, value]] : [];
        }),
      );
      const accountEnv = Object.fromEntries(
        (plan.credentialEnv ?? []).flatMap((name) => {
          if (controlEnv.test(name)) refuse('Agent launch credential slot overlaps process controls');
          const value = slotValues[name] ?? scope.accountEnv?.[name];
          return value ? [[name, value]] : [];
        }),
      );
      const secrets = [
        ...Object.values(accountEnv),
        ...(scope.callbackToken ? [scope.callbackToken] : []),
        ...(preparedHelper?.credentials ?? []),
        ...Object.values(preparedHelper?.credentialSlots ?? {}),
      ];
      const redact = secrets.length ? redactAgentCredentialOutput(secrets) : undefined;
      // Only a real member startTurn helper whose admission still matches the bundled archive may
      // receive Windows identity plus credential-free proxy/CA values. The authority comes from the
      // verified inventory, not from a plan flag or a plugin-provided name. Isolated probes and
      // unbound launches keep the empty result, so no boundary is widened implicitly.
      const hostNativeEnvironment = readHostNativeEnvironment(process.env, {
        platform: process.platform,
        home,
        authorized:
          scope.sessionHome !== undefined &&
          frozen.helperCommand !== undefined &&
          scope.nativeProfileAuthority !== undefined &&
          admitsNativeProfileHelper(scope.nativeProfileAuthority, plan),
      });
      const env = buildChildEnv(
        {
          ...Object.fromEntries(systemKeys.map((key) => [key, process.env[key] ?? null])),
          ...plan.env,
          ...accountEnv,
          ...scope.diagnosticEnv,
          ...preparedHelper?.credentialSlots,
          ...hostNativeEnvironment,
          GIT_TERMINAL_PROMPT: '0',
          ...(inputFile ? { AGENT_ADAPTER_INPUT_FILE: inputFile } : {}),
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
          observeStderr: scope.observeStderr,
          onFailure: scope.onFailure,
          ...scope.liveness,
          redactStderr: (line) => sanitizeCliStderr(redact?.line(line) ?? line, { additionalHomePaths: [home] }),
        },
      );
      cliSpan = startCliSessionSpan(scope.parentSpan, {
        command: nativeInput?.command ?? plan.executable.command,
        argCount: args.length,
        invocationId: scope.invocationId,
        sessionId: scope.sessionId,
      });
      let frozenInput = frozen.stdin;
      return {
        ...child,
        ...(redact && { stdout: redact.stream(child.stdout) }),
        ...(plan.frozenStdin && {
          async writeFrozenInput() {
            signal.throwIfAborted();
            if (frozenInput === undefined) refuse('Agent launch frozen input has already been consumed');
            const stdin = frozenInput;
            frozenInput = undefined;
            await scope.assertCurrent();
            signal.throwIfAborted();
            await child.write(Buffer.from(stdin + '\n'));
          },
          async write(chunk) {
            const methods = plan.frozenStdin?.controlMethods;
            if (!methods) refuse('Agent launch process accepts only its frozen input');
            const control = JSON.parse(Buffer.from(chunk).toString('utf8')) as {
              id?: number;
              method?: string;
              params?: unknown;
            } | null;
            if (!control || !Number.isSafeInteger(control.id) || !methods.some((method) => method === control.method))
              refuse('Agent launch control method is unavailable');
            signal.throwIfAborted();
            await child.write(
              Buffer.from(JSON.stringify({ id: control.id, method: control.method, params: control.params }) + '\n'),
            );
          },
        }),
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
