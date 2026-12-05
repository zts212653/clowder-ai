import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, lstatSync, realpathSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import type { AgentAdapterProcess } from '@clowder-ai/agent-contract';
import { areWin32DirectoriesAclPrivate, hardenWin32PrivateDirectoryAcl } from '../../../../config/win32-fs-security.js';
import { readCliExecutionStopEvidence } from '../../../../utils/cli-execution-stop-evidence.js';
import {
  CLI_EXECUTION_OWNER_BINDING_ENV,
  type CliExecutionOwnerRef,
  resolveCatCafeDataRoot,
} from '../../../../utils/cli-process-ownership.js';
import { buildUnixSupervisedSpawnPlan } from '../../../../utils/cli-supervised-process.js';
import { sanitizeCliStderr } from '../../../../utils/sanitize-cli-stderr.js';
import type {
  WindowsProviderHost,
  WindowsProviderHostScope,
  WindowsProviderLaunch,
} from '../../../../utils/windows-provider-host.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';

const execFileAsync = promisify(execFile);
const STDERR_TAP_MAX_CHARS = 32 * 1024;
const UNIX_KILL_GRACE_MS = 2_000;

export function hardenPrivateDirectory(directoryPath: string): void {
  if (process.platform === 'win32') {
    hardenWin32PrivateDirectoryAcl(directoryPath);
    return;
  }
  try {
    chmodSync(directoryPath, 0o700);
  } catch {
    /* Best-effort on POSIX filesystems that do not support chmod */
  }
}

export function isPrivateDirectorySecure(directories: readonly string[]): boolean {
  if (process.platform === 'win32') return areWin32DirectoriesAclPrivate(directories);
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  return directories.every((directory) => {
    try {
      const info = lstatSync(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) return false;
      if (realpathSync(directory) !== directory) return false;
      if (uid !== undefined && info.uid !== uid) return false;
      return (info.mode & 0o077) === 0;
    } catch {
      return false;
    }
  });
}

export async function probeCliVersion(command: string, signal: AbortSignal): Promise<string | undefined> {
  try {
    const { stdout, stderr } = await execFileAsync(command, ['--version'], {
      encoding: 'utf8',
      timeout: 8_000,
      maxBuffer: 16 * 1024,
      signal,
    });
    const combined = `${stdout ?? ''}\n${stderr ?? ''}`;
    const match = combined.match(/\b(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)\b/);
    return match?.[1];
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

export function launchPlatformAgentAdapterProcess(
  host: WindowsProviderHost,
  plan: WindowsProviderLaunch,
  options: {
    onFailure?: (detail: { code?: string; message: string }) => void;
    enforceJobAbsent?: boolean;
  } = {},
): AgentAdapterProcess {
  const child = host.launch(plan);
  const closed = once(child, 'exit').then(([code, signal]) => ({ code, signal }));
  void closed.catch(() => {});
  const { stdout, stderr, stdin } = child;
  if (!stdout || !stderr || !stdin) throw new HostProviderLaunchRejected('Native provider has no stdio');

  let forwardedStderr: PassThrough | undefined;
  let stderrTail = '';
  if (options.onFailure) {
    forwardedStderr = new PassThrough();
    stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      stderrTail = (stderrTail + text).slice(-STDERR_TAP_MAX_CHARS);
      forwardedStderr?.write(chunk);
    });
    stderr.once('end', () => forwardedStderr?.end());
    stderr.once('error', (err) => forwardedStderr?.destroy(err));
  }

  const exitWithFailureHook = (async function* () {
    const status = await closed;
    if (options.onFailure && (status.code !== 0 || status.signal !== null)) {
      const sanitized = sanitizeCliStderr(stderrTail).replace(/\s+/g, ' ').trim().slice(0, 600);
      if (sanitized) options.onFailure({ message: sanitized });
    }
    yield status;
  })();

  return {
    stdout,
    stderr: forwardedStderr ?? stderr,
    write: (chunk) =>
      new Promise((resolve, reject) => stdin.write(chunk, (error) => (error ? reject(error) : resolve()))),
    async endInput() {
      stdin.end();
    },
    exit: exitWithFailureHook,
    async terminate() {
      const observation = await host.close();
      await closed;
      if (options.enforceJobAbsent !== false && observation.verdict !== 'absent')
        throw new HostProviderLaunchRejected('Native provider Job exit is unconfirmed');
    },
  };
}

export function createUnixProviderHost(
  dataDir = resolveCatCafeDataRoot(),
  execution?: CliExecutionOwnerRef,
): WindowsProviderHost {
  const ownerDataDir = resolveCatCafeDataRoot(dataDir);
  let child: ChildProcess | undefined;
  let closed: Promise<void> | undefined;
  let supervisorExited = false;
  return {
    job: {
      v: 1,
      jobName: '',
      path: '',
      apiPid: process.pid,
      helperPid: 0,
      sessionId: 0,
      createdAt: 0,
    } as WindowsProviderHost['job'],
    dataDir,
    async holdWorkingDirectory() {
      throw new Error('unix_provider_host_working_directory_hold_unsupported');
    },
    launch(plan) {
      if (child) throw new Error('unix_provider_host_already_launched');
      const supervised = buildUnixSupervisedSpawnPlan(plan.command, plan.args, {
        env: execution
          ? { ...plan.env, [CLI_EXECUTION_OWNER_BINDING_ENV]: JSON.stringify({ execution, dataDir: ownerDataDir }) }
          : plan.env,
        killGraceMs: UNIX_KILL_GRACE_MS,
      });
      child = spawn(supervised.command, supervised.args, {
        cwd: plan.cwd,
        env: supervised.env,
        stdio: [plan.stdin === 'ignore' ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
      closed = once(child, 'exit').then(
        () => {
          supervisorExited = true;
        },
        () => undefined,
      );
      return child;
    },
    async close() {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        const settled = await Promise.race([
          (closed ?? Promise.resolve()).then(() => true),
          new Promise<false>((resolve) => {
            const timer = setTimeout(() => resolve(false), UNIX_KILL_GRACE_MS + 500);
            timer.unref();
          }),
        ]);
        if (!settled && child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await (closed ?? Promise.resolve());
        }
      }
      if (!execution || child?.pid === undefined)
        return { verdict: 'absent', activeProcesses: 0, reason: 'unix_provider_no_scoped_process' };
      if (supervisorExited && readCliExecutionStopEvidence(execution, ownerDataDir, child.pid))
        return { verdict: 'absent', activeProcesses: 0, reason: 'unix_provider_tree_stopped' };
      return { verdict: 'unknown', activeProcesses: 0, reason: 'unix_provider_tree_stop_unconfirmed' };
    },
  };
}

export function createUnixProviderHostScope(options: {
  execution: WindowsProviderHostScope['execution'];
  dataDir?: string;
}): WindowsProviderHostScope {
  const hosts: WindowsProviderHost[] = [];
  let closing = false;
  return {
    execution: options.execution,
    async take() {
      if (closing) throw new Error('unix_provider_scope_closing');
      const host = createUnixProviderHost(options.dataDir, options.execution);
      hosts.push(host);
      return host;
    },
    async close() {
      closing = true;
      const observations = await Promise.allSettled(hosts.map((host) => host.close()));
      return observations.every((result) => result.status === 'fulfilled' && result.value.verdict === 'absent');
    },
    clearEvidence() {
      /* Unix supervisor manages its own manifest cleanup on exit */
    },
  };
}
