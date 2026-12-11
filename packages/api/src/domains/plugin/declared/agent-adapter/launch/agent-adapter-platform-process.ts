import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgentAdapterProcess } from '@clowder-ai/agent-contract';
import {
  areWin32DirectoriesAclPrivate,
  areWin32DirectoriesAclPrivateAsync,
} from '../../../../../config/win32-fs-security.js';
import { createModuleLogger } from '../../../../../infrastructure/logger.js';
import { observeCliExecutionProcess } from '../../../../../utils/CliExecutionObservation.js';
import { readCliExecutionStopEvidence } from '../../../../../utils/cli-execution-stop-evidence.js';
import {
  CLI_EXECUTION_OWNER_BINDING_ENV,
  type CliExecutionOwnerRef,
  resolveCatCafeDataRoot,
} from '../../../../../utils/cli-process-ownership.js';
import { buildUnixSupervisedSpawnPlan } from '../../../../../utils/cli-supervised-process.js';
import {
  type LivenessWarningEvent,
  type ProbeConfig,
  ProcessLivenessProbe,
} from '../../../../../utils/ProcessLivenessProbe.js';
import { sanitizeCliStderr } from '../../../../../utils/sanitize-cli-stderr.js';
import { createStderrTail } from '../../../../../utils/stderr-tail.js';
import type {
  WindowsProviderHost,
  WindowsProviderHostScope,
  WindowsProviderLaunch,
} from '../../../../../utils/windows-provider-host.js';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';

const STDERR_TAP_MAX_CHARS = 32 * 1024;
const UNIX_KILL_GRACE_MS = 2_000;
const log = createModuleLogger('plugin/native-process');

/** Keep the process owner and profile lease until the Job is confirmed absent. */
export async function confirmProviderRetired(
  host: Pick<WindowsProviderHost, 'close'>,
  provider: string,
  timeoutMs = 60_000,
) {
  const timer = new AbortController();
  const { signal } = timer;
  const poll = (async () => {
    while (!signal.aborted) {
      if ((await host.close().catch(() => undefined))?.verdict === 'absent') return true;
      await delay(300, undefined, { signal, ref: false }).catch((error: unknown) => {
        if (!signal.aborted) throw error;
      });
    }
    return false;
  })();
  try {
    if (await Promise.race([poll, delay(timeoutMs, false, { signal })])) return;
    log.fatal({ provider, timeoutMs }, 'Native provider Job exit is unconfirmed');
    throw new HostProviderLaunchRejected(`${provider} provider Job exit is unconfirmed`);
  } finally {
    timer.abort();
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

/** Async launch-path form: the Windows ACL query must never block the API event loop. */
export async function isPrivateDirectorySecureAsync(directories: readonly string[]): Promise<boolean> {
  if (process.platform === 'win32') return areWin32DirectoriesAclPrivateAsync(directories);
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const results = await Promise.all(
    directories.map(async (directory) => {
      try {
        const info = await lstat(directory);
        if (!info.isDirectory() || info.isSymbolicLink()) return false;
        if ((await realpath(directory)) !== directory) return false;
        if (uid !== undefined && info.uid !== uid) return false;
        return (info.mode & 0o077) === 0;
      } catch {
        return false;
      }
    }),
  );
  return results.every(Boolean);
}

export function launchPlatformAgentAdapterProcess(
  host: WindowsProviderHost,
  plan: WindowsProviderLaunch,
  options: {
    onFailure?: (detail: { code?: string; message: string }) => void;
    observeStderr?: { onLine(line: string): void; retainLine(line: string): boolean };
    redactStderr?: (line: string) => string;
    livenessProbe?: Partial<ProbeConfig> & { stallAutoKill?: boolean };
    onLivenessWarning?: (warning: LivenessWarningEvent) => void;
  } = {},
): AgentAdapterProcess {
  const child = host.launch(plan);
  observeCliExecutionProcess(child, host.linkedExecution);
  const closed = once(child, 'exit').then(([code, signal]) => ({ code, signal }));
  void closed.catch(() => {});
  const { stdout, stderr, stdin } = child;
  if (!stdout || !stderr || !stdin) throw new HostProviderLaunchRejected('Native provider has no stdio');

  let observeOutput: (() => void) | undefined;
  if (child.pid && options.livenessProbe) {
    const probe = new ProcessLivenessProbe(child.pid, options.livenessProbe);
    let firstEventAt: number | undefined;
    let lastEventAt: number | undefined;
    let interruptTimer: NodeJS.Timeout | undefined;
    observeOutput = () => {
      lastEventAt = Date.now();
      firstEventAt ??= lastEventAt;
      probe.notifyActivity();
    };
    probe.start();
    const warnings = setInterval(() => {
      for (const warning of probe.drainWarnings()) {
        options.onLivenessWarning?.({ ...warning, firstEventAt, lastEventAt });
        if (
          !interruptTimer &&
          options.livenessProbe?.stallAutoKill &&
          warning.level === 'suspected_stall' &&
          warning.state === 'idle-silent'
        ) {
          child.kill('SIGINT');
          interruptTimer = setTimeout(() => {
            void host.close().catch(() => undefined);
          }, 3_000).unref();
        }
      }
    }, probe.config.sampleIntervalMs).unref();
    const dispose = () => {
      clearInterval(warnings);
      clearTimeout(interruptTimer);
      probe.stop();
    };
    void closed.then(dispose, dispose);
  }

  const trace = options.observeStderr;
  const redact = options.redactStderr;
  const forwardLines = trace !== undefined || redact !== undefined;
  const forwardedStderr = options.onFailure || forwardLines ? new PassThrough() : undefined;
  let stderrTail = '';
  if (forwardedStderr) {
    const decoder = new StringDecoder();
    const diagnostics = createStderrTail({
      maxChars: STDERR_TAP_MAX_CHARS,
      onLine(line) {
        trace?.onLine(line);
        if (trace && !trace.retainLine(line)) return;
        const safeLine = redact?.(line) ?? sanitizeCliStderr(line);
        if (forwardLines) forwardedStderr.write(`${safeLine}\n`);
        if (options.onFailure) {
          // Sanitize each whole line before applying the retained tail limit.
          stderrTail = `${stderrTail}${safeLine}\n`.slice(-STDERR_TAP_MAX_CHARS);
        }
      },
      retainLine: () => false,
    });
    stderr.on('data', (chunk: Buffer | string) => {
      diagnostics.append(typeof chunk === 'string' ? chunk : decoder.write(chunk));
      if (!forwardLines) forwardedStderr.write(chunk);
    });
    stderr.once('end', () => {
      diagnostics.append(decoder.end());
      diagnostics.flush();
      forwardedStderr.end();
    });
    stderr.once('error', (err) => forwardedStderr.destroy(err));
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
    stdout: observeOutput
      ? (async function* () {
          for await (const bytes of stdout) {
            observeOutput?.();
            yield bytes;
          }
        })()
      : stdout,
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
      if (observation.verdict !== 'absent')
        throw new HostProviderLaunchRejected('Native provider Job exit is unconfirmed');
    },
  };
}

/**
 * A read-only discovery probe (`detect`) is a host-verified, one-shot executable whose only result
 * is read from stdio. It does not need the durable Job owner record or the surrogate provider host:
 * both exist so a long-lived provider tree stays attributable across API restarts, and their
 * PowerShell ownership handshake costs seconds per probe on a cold Windows host — more than the
 * probe itself, and enough to time out every adapter that spawns one.
 *
 * This host keeps the admission properties the probe needs (verified command, private home cwd,
 * constrained environment, piped stdio, no shell) and reaps the launched tree on terminate.
 */
export function createWindowsDiscoveryHost(dataDir = resolveCatCafeDataRoot()): WindowsProviderHost {
  let child: ChildProcess | undefined;
  let exited: Promise<void> | undefined;
  return {
    dataDir,
    async holdWorkingDirectory(_expected, signal) {
      // The probe's cwd is the fresh private home created for this launch; it is never renamed.
      signal.throwIfAborted();
    },
    launch(plan) {
      if (child) throw new Error('windows_discovery_host_already_launched');
      child = spawn(plan.command, [...plan.args], {
        ...(plan.cwd === undefined ? {} : { cwd: plan.cwd }),
        ...(plan.env === undefined ? {} : { env: plan.env }),
        ...(plan.shell === undefined ? {} : { shell: plan.shell }),
        stdio: [plan.stdin === 'ignore' ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      exited = once(child, 'exit').then(
        () => undefined,
        () => undefined,
      );
      return child;
    },
    async close() {
      if (!child || child.exitCode !== null || child.signalCode !== null)
        return { verdict: 'absent', activeProcesses: 0, reason: 'windows_discovery_process_not_running' };
      const pid = child.pid;
      if (pid !== undefined)
        await new Promise<void>((resolve) => {
          // A discovery helper can start its own CLI; `/T` reaps that tree with the probe.
          execFile('taskkill.exe', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
        });
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await Promise.race([exited ?? Promise.resolve(), delay(5_000, undefined, { ref: false })]);
      return child.exitCode !== null || child.signalCode !== null
        ? { verdict: 'absent', activeProcesses: 0, reason: 'windows_discovery_process_reaped' }
        : { verdict: 'unknown', activeProcesses: 0, reason: 'windows_discovery_process_still_running' };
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
