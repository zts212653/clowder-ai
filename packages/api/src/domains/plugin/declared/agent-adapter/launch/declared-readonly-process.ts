import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  AgentAdapterLaunchPlan,
  AgentAdapterNativeRuntime,
  AgentAdapterProcess,
} from '@clowder-ai/agent-contract';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import { verifiedLaunchArguments, verifyPlanExecutable } from './agent-launch-gatekeeper.js';
import { windowsHomeEnvironment } from './host-launch-environment.js';

export type DeclaredDiscoveryAction = 'detect' | 'catalog';

export const DECLARED_DISCOVERY_OUTPUT_LIMITS = {
  detect: 64 * 1024,
  catalog: 4 * 1024 * 1024,
} as const;

const OUTPUT_LIMIT_BYTES: Record<DeclaredDiscoveryAction, number> = DECLARED_DISCOVERY_OUTPUT_LIMITS;

const SYSTEM_ENV_KEYS = [
  'PATH',
  'PATHEXT',
  'SystemRoot',
  'SystemDrive',
  'WINDIR',
  'ComSpec',
  'LANG',
  'LC_ALL',
] as const;
const CONTROL_ENV =
  /^(?:AGENT_ADAPTER_|CAT_CAFE_|NODE_|NPM_|LD_|DYLD_|PYTHON|GIT_|BASH_|PSMODULEPATH$|PATH$|PATHEXT$|SYSTEMROOT$|WINDIR$|COMSPEC$|HOME$|USERPROFILE$|APPDATA$|LOCALAPPDATA$|XDG_|TEMP$|TMP$|TMPDIR$|PWD$|INIT_CWD$)/i;

type NativeInput = NonNullable<Extract<AgentAdapterLaunchPlan['executable'], { source: 'packageNode' }>['nativeInput']>;

type HelperInput = {
  metadata: Readonly<Record<string, unknown>>;
};

export type DeclaredReadonlyLaunch = {
  command: string;
  args: readonly string[];
  helper?: { command: string; args: readonly string[] };
};

export type DeclaredReadonlyProcessScope = {
  action: DeclaredDiscoveryAction;
  plan: AgentAdapterLaunchPlan;
  packageRoot?: string;
  workspace?: string;
  command?: string;
  model?: string;
  launch?: DeclaredReadonlyLaunch;
  lifetime: AbortSignal;
  signal: AbortSignal;
  assertCurrent(): Promise<void>;
  prepareHelperInput?: (
    input: NativeInput,
    runHome: string,
    profileHome: string,
    signal: AbortSignal,
  ) => Promise<HelperInput>;
};

type SpawnTarget = {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  maxOutputBytes: number;
  cleanup?: () => Promise<void> | undefined;
};

function refuse(reason: string): never {
  throw new HostProviderLaunchRejected(reason);
}

/** One neutral directory per API process for stateless path probes, self-healing if removed. */
let pathDiscoveryDirectory: Promise<string> | undefined;
const neutralDirectories = new Set<string>();
let exitHookRegistered = false;

function registerNeutralDirectoryCleanup() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once('exit', () => {
    for (const dir of neutralDirectories) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup on process exit.
      }
    }
  });
}

export async function neutralDiscoveryDirectory(): Promise<string> {
  const existing = pathDiscoveryDirectory;
  if (existing) {
    try {
      const dir = await existing;
      const info = await stat(dir);
      if (info.isDirectory()) return dir;
    } catch {
      // Stale or externally removed temporary directory; recreate below.
    }
    if (pathDiscoveryDirectory === existing) pathDiscoveryDirectory = undefined;
  }
  const creating = realpath(tmpdir())
    .then((root) => mkdtemp(join(root, 'clowder-disc-')))
    .then((dir) => {
      neutralDirectories.add(dir);
      registerNeutralDirectoryCleanup();
      return dir;
    })
    .catch((error) => {
      if (pathDiscoveryDirectory === creating) pathDiscoveryDirectory = undefined;
      throw error;
    });
  pathDiscoveryDirectory = creating;
  return creating;
}

async function freshDiscoveryDirectory() {
  return mkdtemp(join(await realpath(tmpdir()), 'clowder-disc-'));
}

function discoveryEnvironment(
  overrides: Readonly<Record<string, string>> | undefined,
  homeDir: string,
  inputFile?: string,
) {
  const env: NodeJS.ProcessEnv = {};
  for (const name of SYSTEM_ENV_KEYS) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  for (const [name, value] of Object.entries(overrides ?? {})) {
    if (CONTROL_ENV.test(name)) refuse('Agent discovery environment overlaps process controls');
    env[name] = value;
  }
  Object.assign(env, {
    // Windows derives some profile variables from the parent block even under an explicit env.
    // Project the neutral home and blank the identity so a probe never discovers the real profile.
    ...(process.platform === 'win32'
      ? { ...windowsHomeEnvironment(homeDir), USERNAME: '', USERDOMAIN: '' }
      : {}),
    GIT_TERMINAL_PROMPT: '0',
    HOME: homeDir,
    USERPROFILE: homeDir,
    APPDATA: homeDir,
    LOCALAPPDATA: homeDir,
    XDG_CONFIG_HOME: homeDir,
    XDG_DATA_HOME: homeDir,
    XDG_CACHE_HOME: homeDir,
    TEMP: homeDir,
    TMP: homeDir,
    TMPDIR: homeDir,
    ...(inputFile ? { AGENT_ADAPTER_INPUT_FILE: inputFile } : {}),
  });
  return env;
}

async function terminateChild(child: ChildProcess, exited: Promise<unknown>) {
  if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
    if (process.platform === 'win32') {
      await new Promise<void>((resolve) => {
        execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => resolve());
      });
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  }
  await Promise.race([exited, delay(2_000, undefined, { ref: false }).catch(() => undefined)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await Promise.race([exited, delay(1_000, undefined, { ref: false }).catch(() => undefined)]);
  }
}

function limitedStdout(source: AsyncIterable<Uint8Array>, limit: number, stop: () => Promise<void>) {
  return (async function* () {
    let bytes = 0;
    for await (const chunk of source) {
      bytes += chunk.byteLength;
      if (bytes > limit) {
        await stop();
        throw new HostProviderLaunchRejected('Agent discovery output exceeded its limit');
      }
      yield chunk;
    }
  })();
}

async function startReadonlyChild(target: SpawnTarget, signal: AbortSignal): Promise<AgentAdapterProcess> {
  signal.throwIfAborted();
  const child = spawn(target.command, [...target.args], {
    cwd: target.cwd,
    env: target.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
    detached: process.platform !== 'win32',
  });
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once('exit', (code, reason) => resolve({ code, signal: reason ?? null }));
    child.once('error', () => resolve({ code: null, signal: null }));
  });
  let cleanupPromise: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;
  const cleanup = () =>
    (cleanupPromise ??= (async () => {
      signal.removeEventListener('abort', onAbort);
      await target.cleanup?.();
    })());
  const stop = () =>
    (stopPromise ??= (async () => {
      await terminateChild(child, exited);
      await cleanup();
    })());
  const onAbort = () => {
    void stop();
  };
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener('abort', onAbort, { once: true });
  }
  const stdout = child.stdout;
  const stderr = child.stderr;
  const stdin = child.stdin;
  if (!stdout || !stderr || !stdin) {
    await stop();
    refuse('Agent discovery process has no stdio');
  }
  return {
    stdout: limitedStdout(stdout, target.maxOutputBytes, stop),
    stderr,
    write: (chunk) =>
      new Promise((resolve, reject) => stdin.write(chunk, (error) => (error ? reject(error) : resolve()))),
    endInput: async () => {
      stdin.end();
    },
    exit: (async function* () {
      const result = await exited;
      await cleanup();
      yield result;
    })(),
    terminate: stop,
  };
}

function materializeDiscoveryArguments(plan: AgentAdapterLaunchPlan, model?: string) {
  return plan.args.flatMap((arg): string[] => {
    if (typeof arg === 'string') return [arg];
    if (arg.input !== 'model' || !('flag' in arg)) refuse('Agent discovery argument is outside its declared inputs');
    if (model === undefined) return [];
    if (!model || model.startsWith('-') || model.includes('\0'))
      refuse('Agent discovery model input is unavailable or invalid');
    return [arg.flag, model];
  });
}

export async function resolveDeclaredReadonlyLaunch(
  plan: AgentAdapterLaunchPlan,
  model: string | undefined,
  packageRoot?: string,
  selectedPath?: string,
): Promise<DeclaredReadonlyLaunch | undefined> {
  if (plan.action === 'detect' && plan.cwd !== 'privateHome') {
    refuse('Agent discovery plan requires a neutral private home');
  }
  if (plan.cwd !== 'privateHome' && plan.cwd !== 'workspace') {
    refuse('Agent discovery plan requires an admitted working directory');
  }
  const resolved = await verifyPlanExecutable(plan.executable, packageRoot);
  if (!resolved) return;
  const nativeInput = plan.executable.source === 'packageNode' ? plan.executable.nativeInput : undefined;
  const helper = await resolveNativeHelper(nativeInput, selectedPath);
  if (nativeInput?.command && !helper) return;
  return {
    helper,
    command: resolved.executable.path,
    args: [...verifiedLaunchArguments(resolved), ...materializeDiscoveryArguments(plan, model)],
  };
}

async function resolveNativeHelper(nativeInput: NativeInput | undefined, selectedPath?: string) {
  if (!nativeInput?.command) return;
  const selection = selectedPath !== undefined && isAbsolute(selectedPath) ? selectedPath : undefined;
  const resolved = await verifyPlanExecutable(
    { source: 'path', command: nativeInput.command },
    undefined,
    selection,
    'nativeInput',
  );
  if (!resolved) return;
  return {
    command: resolved.executable.path,
    args: verifiedLaunchArguments(resolved),
  };
}

/** Run one declared stateless detect/catalog helper with the lightweight process boundary. */
export function createDeclaredReadonlyProcess(
  scope: DeclaredReadonlyProcessScope,
): NonNullable<AgentAdapterNativeRuntime['openProcess']> {
  let started = false;
  return async ({ planId }, requested) => {
    if (started || planId !== scope.plan.id) refuse('Agent discovery plan is outside its admitted action');
    started = true;
    const signal = AbortSignal.any([scope.lifetime, scope.signal, requested]);
    signal.throwIfAborted();
    await scope.assertCurrent();
    const launch =
      scope.launch ?? (await resolveDeclaredReadonlyLaunch(scope.plan, scope.model, scope.packageRoot, scope.command));
    if (!launch) refuse('Agent discovery executable is unavailable');
    const { helper } = launch;
    const nativeInput = scope.plan.executable.source === 'packageNode' ? scope.plan.executable.nativeInput : undefined;
    const packageNode = scope.plan.executable.source === 'packageNode';
    const useWorkspaceCwd = scope.action === 'catalog' && scope.plan.cwd === 'workspace';
    if (useWorkspaceCwd && (!scope.workspace || !isAbsolute(scope.workspace))) {
      refuse('Agent discovery workspace is unavailable');
    }
    const directory = packageNode ? await freshDiscoveryDirectory() : await neutralDiscoveryDirectory();
    const spawnCwd = useWorkspaceCwd ? scope.workspace! : directory;
    const inputWorkspace = scope.action === 'catalog' && scope.workspace ? scope.workspace : directory;
    const inputFile = packageNode ? join(directory, 'input.json') : undefined;
    try {
      if (inputFile) {
        const prepared = nativeInput
          ? await scope.prepareHelperInput?.(nativeInput, directory, directory, signal)
          : undefined;
        signal.throwIfAborted();
        await writeFile(
          inputFile,
          JSON.stringify({
            ...prepared?.metadata,
            command: helper?.command,
            args: helper?.args ?? [],
            model: scope.model,
            workspace: inputWorkspace,
            profileHome: directory,
            runHome: directory,
          }),
          { flag: 'wx', mode: 0o600 },
        );
      }
      await scope.assertCurrent();
      signal.throwIfAborted();
      return await startReadonlyChild(
        {
          command: launch.command,
          args: launch.args,
          cwd: spawnCwd,
          env: discoveryEnvironment(scope.plan.env, directory, inputFile),
          maxOutputBytes: OUTPUT_LIMIT_BYTES[scope.action],
          cleanup: packageNode ? () => rm(directory, { recursive: true, force: true }) : undefined,
        },
        signal,
      );
    } catch (error) {
      if (packageNode) await rm(directory, { recursive: true, force: true });
      throw error;
    }
  };
}

/**
 * Capture the bounded stdout of one native catalog probe. The command is
 * re-verified here because the declared probe is package content, not a Host shell.
 */
export async function captureDeclaredReadonlyOutput(
  target: { command: string; args: readonly string[]; cwd?: string },
  signal: AbortSignal,
) {
  const resolved = await verifyPlanExecutable(
    { source: 'path', command: target.command },
    undefined,
    isAbsolute(target.command) ? target.command : undefined,
  );
  if (!resolved) refuse('Agent discovery executable is unavailable');
  const neutralDir = await neutralDiscoveryDirectory();
  const env = discoveryEnvironment(undefined, neutralDir);
  const process = await startReadonlyChild(
    {
      command: resolved.executable.path,
      args: [...verifiedLaunchArguments(resolved), ...target.args],
      cwd: target.cwd ?? neutralDir,
      env,
      maxOutputBytes: OUTPUT_LIMIT_BYTES.catalog,
    },
    signal,
  );
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of process.stdout) {
      bytes += chunk.byteLength;
      chunks.push(Buffer.from(chunk));
    }
    const exits: { code: number | null; signal: string | null }[] = [];
    for await (const frame of process.exit) exits.push(frame);
    if (exits[0]?.code !== 0) refuse('Agent catalog probe failed');
    return Buffer.concat(chunks, bytes).toString('utf8');
  } finally {
    await process.terminate();
  }
}
