/**
 * #1838: one Windows kernel job per real provider, with the API outside every job.
 *
 * An API-wide job reaped the provider tree after an API crash, but it also took every background
 * service and managed job the API started, which are meant to survive an API restart. So the job
 * moves down to the provider: each provider gets a host, a small node process that puts itself into
 * its own job through the existing helper and only then reports ready. The caller persists the exact
 * execution link and passes its provider fence before it sends `launch`; the host then starts the
 * real command, so the provider and every descendant, including a writer whose launcher already
 * exited, belong to that one job from their first instruction.
 *
 * Whatever ends the host closes its job and the kernel reaps that tree: a Stop that kills the host,
 * an API crash (the IPC channel closes and the host exits), or the host itself dying. Nothing else
 * the API started is a member. A host exit alone is not stop evidence: the helper closes the job a
 * moment later, so `close` reports the job's own verdict.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { realpathSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { childProcessEnvironment, sanitizeChildExecArgv } from './child-env/child-node-environment.js';
import { type CliExecutionOwnerRef, resolveCatCafeDataRoot } from './cli-process-ownership.js';
import { clearWindowsJobExecutionLink, recordWindowsJobExecutionLink } from './windows-job-execution-links.js';
import { HELPER_TIMEOUT, isInteropUnavailableReason } from './windows-job-native.js';
import {
  adoptWindowsApiJob,
  clearWindowsJobOwner,
  parseWindowsJobOwnerRecord,
  queryWindowsJobStopEvidence,
  type WindowsJobOwnerEntry,
  type WindowsJobStopEvidence,
} from './windows-job-owner.js';

const HOST_SCRIPT = fileURLToPath(import.meta.url);
// Bound the whole admission even when the helper continues to report stage progress.
const READY_TIMEOUT_MS = 20_000;
const RETRY_EXIT_TIMEOUT_MS = 2_000;
const MAX_CONCURRENT_HOST_STARTS = 2;
const waitingHostStarts: (() => void)[] = [];
let activeHostStarts = 0;
// After the host exits the helper still has to close the job, so a present verdict is re-read.
const CLOSE_QUERY_ATTEMPTS = 5;
const CLOSE_QUERY_INTERVAL_MS = 300;
const FINALIZATION_RETRY_MS = 5_000;
const FINALIZATION_TIMEOUT_MS = 30_000;
const LATE_FINALIZATION_MAX_RETRY_MS = 60_000;
// A descendant can keep the provider's pipes open after it exits; its output gets this long.
const OUTPUT_GRACE_MS = 2_000;
// A degraded host has no kernel job to reap its provider: closing one asks the host's own
// `disconnect` handler to stop the direct child, and only force-kills the host after this bound.
const DEGRADED_CLOSE_GRACE_MS = 500;

const finalizingProviders = new Map<
  string,
  { execution: CliExecutionOwnerRef; stopRequested: AbortController; acceptUnconfirmedStop?: () => boolean }
>();

export function isWindowsProviderFinalizing(execution: CliExecutionOwnerRef): boolean {
  const current = finalizingProviders.get(execution.invocationId)?.execution;
  return (
    current?.executionId === execution.executionId &&
    current.threadId === execution.threadId &&
    current.userId === execution.userId &&
    current.catId === execution.catId
  );
}

/** Hand an already accepted Stop back to this execution's finalizer. */
export function requestWindowsProviderFinalizationStop(
  execution: CliExecutionOwnerRef,
  persistenceUnconfirmed = false,
): boolean {
  if (!isWindowsProviderFinalizing(execution)) return false;
  const current = finalizingProviders.get(execution.invocationId);
  if (!current || (persistenceUnconfirmed && current.acceptUnconfirmedStop?.() !== true)) return false;
  current.stopRequested.abort();
  return true;
}

/** Retry this execution's stop proof while it can be confirmed online. */
export async function waitForWindowsProviderFinalization(
  execution: CliExecutionOwnerRef,
  confirmStop: () => Promise<boolean>,
  options: {
    retryMs?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    isShuttingDown?: () => boolean | Promise<boolean>;
    onConfirmed?: () => void | Promise<void>;
    acceptUnconfirmedStop?: () => boolean;
    onPendingVerification?: (resume: () => Promise<number | undefined>) => void;
  } = {},
): Promise<boolean> {
  const deadline = AbortSignal.timeout(options.timeoutMs ?? FINALIZATION_TIMEOUT_MS);
  const stopRequested = new AbortController();
  // A Stop that brought us here still gets a bounded attempt to verify the job's exit.
  const caller = options.signal && !options.signal.aborted ? [options.signal] : [];
  const signal = AbortSignal.any([deadline, stopRequested.signal, ...caller]);
  const retryMs = options.retryMs ?? FINALIZATION_RETRY_MS;
  const listeners = new AbortController();
  const aborted = new Promise<false>((resolve) => {
    signal.addEventListener('abort', () => resolve(false), { once: true, signal: listeners.signal });
  });
  let inFlight: Promise<boolean> | undefined;
  let stopVerified = false;
  let verificationPending = false;
  finalizingProviders.set(execution.invocationId, {
    execution,
    stopRequested,
    ...(options.acceptUnconfirmedStop ? { acceptUnconfirmedStop: options.acceptUnconfirmedStop } : {}),
  });
  try {
    while (!signal.aborted) {
      inFlight = confirmStop();
      const confirmed = await Promise.race([inFlight, aborted]);
      if (signal.aborted) return false;
      inFlight = undefined;
      if (confirmed) {
        stopVerified = true;
        return await Promise.race([Promise.resolve(options.onConfirmed?.()).then(() => true), aborted]);
      }
      if (options.onPendingVerification) {
        verificationPending = true;
        return false;
      }
      if (await Promise.race([options.isShuttingDown?.(), aborted])) return false;
      await Promise.race([delay(retryMs, undefined, { signal: listeners.signal }), aborted]);
      if (signal.aborted || (await Promise.race([options.isShuttingDown?.(), aborted]))) return false;
    }
    return false;
  } finally {
    listeners.abort();
    if (!stopVerified && (verificationPending || signal.aborted) && options.onPendingVerification) {
      // Queue starts this only after its route has returned. Reuse an in-flight query and
      // continue after a negative observation or a deadline between queries.
      options.onPendingVerification(async () => {
        let verification = inFlight;
        let nextDelay = retryMs;
        while (!(await options.isShuttingDown?.())) {
          if (!verification) {
            await delay(nextDelay, undefined, { ref: false });
            if (await options.isShuttingDown?.()) return undefined;
            verification = confirmStop();
            nextDelay = Math.min(nextDelay * 2, LATE_FINALIZATION_MAX_RETRY_MS);
          }
          if (await verification.catch(() => false)) return Date.now();
          verification = undefined;
        }
        return undefined;
      });
    }
    if (finalizingProviders.get(execution.invocationId)?.stopRequested === stopRequested)
      finalizingProviders.delete(execution.invocationId);
  }
}

export interface WindowsProviderLaunch {
  command: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  shell?: boolean | string;
  /** The provider's stdin; the host's own stdin is always a pipe, so `ignore` is passed through. */
  stdin?: 'pipe' | 'ignore';
}

export interface WindowsProviderHost {
  /**
   * The job that owns this host and, after launch, the whole provider tree. Absent only when the
   * Job Object interop itself is unavailable: the host then runs the provider degraded instead of
   * failing the turn before it starts.
   */
  readonly job?: WindowsJobOwnerEntry;
  /** Why this host could not own a job; present exactly when `job` is absent. */
  readonly degradedReason?: string;
  /** Exact execution coordinates recorded in this host's Job link, when scoped. */
  readonly linkedExecution?: Readonly<CliExecutionOwnerRef>;
  /** Data root holding the job's owner record; its execution links belong there too. */
  readonly dataDir: string;
  /** Hold this physical cwd for the lifetime of this already owned process. */
  holdWorkingDirectory(expected: ReturnType<typeof windowsWorkingDirectory>, signal: AbortSignal): Promise<void>;
  /** Starts the real provider. The returned process is the host: its stdio and exit are the provider's. */
  launch(plan: WindowsProviderLaunch): ChildProcess;
  /** Ends the host if it still runs and reports its job's verdict. Its owner record is kept. */
  close(): Promise<WindowsJobStopEvidence>;
}

export function windowsWorkingDirectory(path: string) {
  const info = statSync(path, { bigint: true });
  if (!info.isDirectory() || !info.ino) throw new Error('windows_provider_working_directory_unavailable');
  return { path: realpathSync.native(path), volume: String(info.dev), file: String(info.ino) };
}

function readyJob(message: unknown, hostPid: number | undefined): WindowsJobOwnerEntry | null {
  if (typeof message !== 'object' || message === null || !('type' in message) || message.type !== 'ready') return null;
  if (!('record' in message) || !('path' in message) || typeof message.path !== 'string') return null;
  const record = parseWindowsJobOwnerRecord(message.record);
  // The job must own exactly this host, or the link written for it would name someone else's job.
  return record && record.apiPid === hostPid ? { ...record, path: message.path } : null;
}

/** A host that could not load the Job interop still reports ready so its provider can run. */
function degradedHost(message: unknown): string | null {
  if (typeof message !== 'object' || message === null || !('type' in message) || message.type !== 'degraded')
    return null;
  return 'reason' in message && typeof message.reason === 'string'
    ? message.reason
    : 'windows_provider_job_interop_unavailable';
}

/**
 * End a host and wait for it to be gone. A degraded host owns no job, so it is first asked to run
 * its own `disconnect` reaper: Windows `kill` is TerminateProcess and would skip it, leaving the
 * provider it started behind. Only a host that outlives the grace is force-killed.
 */
async function endProviderHost(
  host: ChildProcess,
  exited: Promise<void>,
  job: WindowsJobOwnerEntry | undefined,
): Promise<void> {
  if (host.exitCode !== null || host.signalCode !== null) return;
  if (!job) {
    if (host.connected) {
      try {
        host.disconnect();
      } catch {
        // The channel may already be gone; the exit/kill path below still ends the host.
      }
    }
    let graceTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          graceTimer = setTimeout(resolve, DEGRADED_CLOSE_GRACE_MS);
          graceTimer.unref();
        }),
      ]);
    } finally {
      if (graceTimer) clearTimeout(graceTimer);
    }
  }
  if (host.exitCode === null && host.signalCode === null) host.kill();
  await exited;
}

// Bound only the cold Node/PowerShell/CIM handshake. Queued starts get their entire readiness
// budget when admitted, and already owned providers keep running in parallel.
async function scheduleHostStart<T>(start: () => Promise<T>): Promise<T> {
  if (activeHostStarts < MAX_CONCURRENT_HOST_STARTS) activeHostStarts++;
  else await new Promise<void>((resolve) => waitingHostStarts.push(resolve));
  try {
    return await start();
  } finally {
    const next = waitingHostStarts.shift();
    if (next) next();
    else activeHostStarts--;
  }
}

/**
 * Start a provider host and wait until its job owns it. Throws a recoverable error when the host
 * cannot be owned in time; nothing has been launched then, and the host is already ended.
 */
export async function prepareWindowsProviderHost(
  options: { dataDir?: string; spawnHost?: typeof spawn } = {},
): Promise<WindowsProviderHost> {
  const dataDir = resolveCatCafeDataRoot(options.dataDir);
  // This surrogate host only holds the job and forwards stdio. It is not the provider, so it must
  // not re-enter the Host's Node permission fence (its startup SecurityWarnings would otherwise
  // share the provider's stderr and mask the provider's real failure).
  const nodeArgs = HOST_SCRIPT.endsWith('.ts')
    ? [...sanitizeChildExecArgv(process.execArgv), HOST_SCRIPT]
    : [HOST_SCRIPT];
  const prepareAttempt = async () => {
    const host = (options.spawnHost ?? spawn)(process.execPath, [...nodeArgs, dataDir], {
      env: childProcessEnvironment(),
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    // The write callback may reject; a separate stdin error must not terminate the API.
    host.stdin?.on('error', () => {});
    const exited = new Promise<void>((resolve) => host.once('exit', () => resolve()));
    type NotReady = { failure: string; helperTimedOut?: boolean };
    type Degraded = { degraded: string };
    const ready = await new Promise<WindowsJobOwnerEntry | Degraded | NotReady>((resolve) => {
      const timer = setTimeout(
        () => resolve({ failure: 'host_ready_timeout', helperTimedOut: true }),
        READY_TIMEOUT_MS,
      );
      const finish = (value: WindowsJobOwnerEntry | Degraded | NotReady): void => {
        clearTimeout(timer);
        resolve(value);
      };
      host.once('message', (message: unknown) => {
        const job = readyJob(message, host.pid);
        if (job) {
          finish(job);
          return;
        }
        const degraded = degradedHost(message);
        if (degraded) {
          finish({ degraded });
          return;
        }
        const helperTimedOut =
          typeof message === 'object' &&
          message !== null &&
          'type' in message &&
          message.type === 'failed' &&
          'reason' in message &&
          typeof message.reason === 'string' &&
          (message.reason === HELPER_TIMEOUT || message.reason.startsWith(`${HELPER_TIMEOUT}:`));
        finish({ failure: `host_not_ready:${JSON.stringify(message).slice(0, 500)}`, helperTimedOut });
      });
      host.once('exit', (code) => finish({ failure: `host_exited:${code}` }));
      host.once('error', (error) => finish({ failure: `host_spawn_failed:${error.message}` }));
    });
    // A host that the helper already assigned takes its job down with it; nothing was launched.
    if ('failure' in ready && host.exitCode === null && host.signalCode === null) host.kill();
    return { host, ready, exited };
  };
  let attempt = await scheduleHostStart(prepareAttempt);
  if ('failure' in attempt.ready && attempt.ready.helperTimedOut) {
    const stopped = await Promise.race([
      attempt.exited.then(() => true),
      delay(RETRY_EXIT_TIMEOUT_MS, false, { ref: false }),
    ]);
    if (stopped) {
      console.warn(`[windows-provider-host] retrying ownership setup after ${attempt.ready.failure}`);
      attempt = await scheduleHostStart(prepareAttempt);
    }
  }
  const { host, ready, exited } = attempt;
  if ('failure' in ready) throw new Error(`windows_provider_host_unavailable:${ready.failure}`);
  const job = 'degraded' in ready ? undefined : ready;
  const degradedReason = 'degraded' in ready ? ready.degraded : undefined;
  if (degradedReason)
    console.warn(
      `[windows-provider-host] Windows Job Object interop unavailable; launching this provider without kernel job ownership so the turn can run: ${degradedReason}`,
    );

  let launched = false;
  let directoryState: 'unchecked' | 'checking' | 'held' = 'unchecked';
  return {
    ...(job ? { job } : {}),
    ...(degradedReason ? { degradedReason } : {}),
    dataDir,
    async holdWorkingDirectory(expected, signal) {
      signal.throwIfAborted();
      if (launched || directoryState !== 'unchecked' || !host.connected)
        throw new Error('windows_provider_host_unavailable');
      directoryState = 'checking';
      const limit = AbortSignal.any([signal, AbortSignal.timeout(READY_TIMEOUT_MS)]);
      const reply = once(host, 'message', { signal: limit });
      host.send({ type: 'hold-cwd', path: expected.path }, (error) => {
        if (error) host.kill();
      });
      const [ack] = await reply;
      if (
        ack?.type !== 'held-cwd' ||
        ack.path !== expected.path ||
        ack.volume !== expected.volume ||
        ack.file !== expected.file
      ) {
        host.kill();
        throw new Error('windows_provider_working_directory_identity_changed');
      }
      directoryState = 'held';
    },
    launch(plan) {
      if (launched) throw new Error('windows_provider_host_already_launched');
      if (directoryState === 'checking') throw new Error('windows_provider_working_directory_unverified');
      // An exited host would hand the caller a process whose exit it can no longer observe.
      if (host.exitCode !== null || host.signalCode !== null) throw new Error('windows_provider_host_exited');
      launched = true;
      host.send({ type: 'launch', plan }, (error) => {
        if (error) host.kill();
      });
      return host;
    },
    async close() {
      await endProviderHost(host, exited, job);
      // Degraded hosts have no kernel proof to read. The host exit is still observed, so the turn
      // can settle; the caller gets an explicit reason instead of a fabricated job verdict.
      if (!job)
        return {
          verdict: 'absent',
          activeProcesses: 0,
          reason: `windows_provider_job_unavailable:${degradedReason ?? 'unknown'}`,
        };
      let evidence = await queryWindowsJobStopEvidence(job);
      for (let attempt = 1; evidence.verdict === 'present' && attempt < CLOSE_QUERY_ATTEMPTS; attempt += 1) {
        await delay(CLOSE_QUERY_INTERVAL_MS);
        evidence = await queryWindowsJobStopEvidence(job);
      }
      // The owner record stays: until the caller records the stop, it is how a restart finds this job.
      return evidence;
    },
  };
}
/**
 * Every provider host one execution uses. Each host is linked to the exact execution before it may
 * launch, so after a crash the execution is joinable to all of its jobs; it counts as stopped only
 * when every one of them is verifiably closed, since one closed job says nothing about a writer in
 * another (a startup retry can rebuild its provider within the same execution).
 */
export interface WindowsProviderHostScope {
  readonly execution: CliExecutionOwnerRef;
  /** A linked host to launch the next provider in: the prepared first one, then a new one each time. */
  take(): Promise<WindowsProviderHost>;
  /** Ends every host and reports whether all of their jobs are verifiably closed. */
  close(
    reportPending?: (attempt: { durationMs: number; evidence: readonly WindowsJobStopEvidence[] }) => void,
  ): Promise<boolean>;
  /**
   * Removes this execution's links and its hosts' owner records together. Only once its stop is
   * recorded: until then they are its only native proof, and a restart needs both to find it.
   */
  clearEvidence(): void;
}

/** Prepares and links the first host. Throws before anything is linked when no host can be owned. */
export async function createWindowsProviderHostScope(options: {
  execution: CliExecutionOwnerRef;
  dataDir?: string;
}): Promise<WindowsProviderHostScope> {
  const hosts: WindowsProviderHost[] = [];
  const linkPaths: string[] = [];
  const prepareLinked = async (): Promise<WindowsProviderHost> => {
    const host = await prepareWindowsProviderHost({ dataDir: options.dataDir });
    // A degraded host owns no job, so there is no owner record or link to add. Its provider still
    // runs and its close() reports the observed host exit.
    const job = host.job;
    if (!job) {
      hosts.push(host);
      return host;
    }
    // A host whose link cannot be written must not run unaccounted: end it within this owner.
    try {
      const link = recordWindowsJobExecutionLink({
        dataDir: host.dataDir,
        jobName: job.jobName,
        execution: options.execution,
      });
      linkPaths.push(link.path);
      const linkedHost = { ...host, linkedExecution: link.execution };
      hosts.push(linkedHost);
      return linkedHost;
    } catch (error) {
      // No link names this job, so nothing depends on its record once it is verifiably closed.
      if ((await host.close()).verdict === 'absent') clearWindowsJobOwner(job.path);
      throw error;
    }
  };
  let first: WindowsProviderHost | undefined = await prepareLinked();
  let closing = false;
  const confirmed = new Set<WindowsProviderHost>();
  return {
    execution: options.execution,
    async take() {
      if (closing) throw new Error('windows_provider_scope_closing');
      const host = first ?? (await prepareLinked());
      first = undefined;
      return host;
    },
    async close(reportPending) {
      closing = true;
      const startedAt = performance.now();
      const evidence = await Promise.all(
        hosts
          .filter((host) => !confirmed.has(host))
          .map(async (host) => {
            const observation = await host.close();
            if (observation.verdict === 'absent') confirmed.add(host);
            return observation;
          }),
      );
      if (confirmed.size === hosts.length) return true;
      reportPending?.({ durationMs: Math.round(performance.now() - startedAt), evidence });
      return false;
    },
    clearEvidence() {
      for (const path of linkPaths) clearWindowsJobExecutionLink(path);
      for (const host of hosts) if (host.job) clearWindowsJobOwner(host.job.path);
    },
  };
}

const currentScope = new AsyncLocalStorage<WindowsProviderHostScope>();

export function withWindowsProviderHostScope<T>(scope: WindowsProviderHostScope | undefined, run: () => T): T {
  return scope ? currentScope.run(scope, run) : run();
}

/** Restore only the Host-owned Job when a native port crosses the plugin execution boundary. */
export function captureWindowsProviderHostContext() {
  const scope = currentScope.getStore();
  if (scope) return <T>(run: () => T) => currentScope.run(scope, run);
}

/** Iterators execute lazily, so next/return/throw each run inside the scope, not just construction. */
export function bindWindowsProviderHostScope<T>(
  create: () => AsyncIterator<T>,
  scope: WindowsProviderHostScope | undefined,
): AsyncIterator<T> {
  if (!scope) return create();
  const iterator = currentScope.run(scope, create);
  const { return: finish, throw: fail } = iterator;
  return {
    next: () => currentScope.run(scope, () => iterator.next()),
    ...(finish ? { return: (value?: T) => currentScope.run(scope, () => finish.call(iterator, value)) } : {}),
    ...(fail ? { throw: (error?: unknown) => currentScope.run(scope, () => fail.call(iterator, error)) } : {}),
  };
}

/**
 * The scope a spawn seam launches in, only for the exact execution it belongs to. Async context
 * also flows into work an invocation merely starts (a title or summary CLI), and such a process
 * must not be counted in, or stopped by, this execution's jobs.
 */
export function windowsProviderHostScopeFor(invocationId: string | undefined): WindowsProviderHostScope | undefined {
  const scope = currentScope.getStore();
  return scope && invocationId !== undefined && scope.execution.invocationId === invocationId ? scope : undefined;
}

function isLaunch(message: unknown): message is { type: 'launch'; plan: WindowsProviderLaunch } {
  if (typeof message !== 'object' || message === null || !('type' in message) || message.type !== 'launch')
    return false;
  if (!('plan' in message) || typeof message.plan !== 'object' || message.plan === null) return false;
  const plan = message.plan;
  return (
    'command' in plan &&
    typeof plan.command === 'string' &&
    'args' in plan &&
    Array.isArray(plan.args) &&
    plan.args.every((arg) => typeof arg === 'string')
  );
}

/** The host process: own the job first, start the provider only on `launch`, mirror its stdio and exit. */
async function runHost(dataDir: string): Promise<void> {
  // An API that dies before launch leaves nothing to start; during the run this ends the tree.
  let heldPath: string | undefined;
  let provider: ChildProcess | undefined;
  let degraded = false;
  const onDisconnect = (): void => {
    // A degraded host owns no kernel job, so KILL_ON_JOB_CLOSE cannot reap the provider for it.
    // Kill the direct child and leave only once it is gone (bounded), so the caller's close() never
    // observes this host exited while the provider it started still runs.
    const liveProvider =
      degraded && provider && provider.exitCode === null && provider.signalCode === null ? provider : undefined;
    if (!liveProvider) {
      process.exit(0);
      return;
    }
    let leaving = false;
    const leave = (): void => {
      if (leaving) return;
      leaving = true;
      process.exit(0);
    };
    liveProvider.once('exit', leave);
    const timer = setTimeout(leave, DEGRADED_CLOSE_GRACE_MS);
    timer.unref();
    try {
      liveProvider.kill();
    } catch {
      leave();
    }
  };
  process.once('disconnect', onDisconnect);
  // The API that started this host waits for it, so it is still this process's parent here.
  const adoption = await adoptWindowsApiJob({ dataDir, controllerPid: process.ppid });
  // #DEF-002: an environment that cannot compile or load the Job interop must not fail every turn
  // before its provider starts. Any other adoption failure keeps the original hard failure.
  degraded = !adoption.adopted && isInteropUnavailableReason(adoption.reason);
  if (!adoption.adopted && !degraded) {
    process.send?.({ type: 'failed', reason: adoption.reason }, () => process.exit(1));
    return;
  }
  const holdWorkingDirectory = adoption.adopted ? adoption.holdWorkingDirectory : undefined;
  const settleDirectory = (directory: ReturnType<typeof windowsWorkingDirectory>): void => {
    heldPath = directory.path;
    process.once('message', launch);
    process.send?.({ type: 'held-cwd', ...directory });
  };
  const launch = (message: unknown) => {
    if (!isLaunch(message)) return process.exit(65);
    const { plan } = message;
    if (heldPath && (!plan.cwd || realpathSync.native(plan.cwd) !== heldPath)) return process.exit(65);
    // A provider the caller gave no stdin keeps reading EOF, not a pipe that never closes.
    const stdin = plan.stdin === 'ignore' ? 'ignore' : 'pipe';
    const child = spawn(plan.command, [...plan.args], {
      ...(plan.cwd ? { cwd: plan.cwd } : {}),
      ...(plan.env ? { env: plan.env } : {}),
      ...(plan.shell !== undefined ? { shell: plan.shell } : {}),
      stdio: [stdin, 'pipe', 'pipe'],
      windowsHide: true,
    });
    provider = child;
    if (child.stdin) {
      child.stdin.on('error', () => {});
      process.stdin.pipe(child.stdin);
    }
    child.stdout?.pipe(process.stdout);
    child.stderr?.pipe(process.stderr);
    let finished = false;
    // The host exits by itself with the provider's code; leaving the job then reaps any descendant.
    const finish = (code: number): void => {
      if (finished) return;
      finished = true;
      process.exitCode = code;
      process.off('disconnect', onDisconnect);
      process.stdin.unpipe();
      process.stdin.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      process.disconnect?.();
    };
    child.once('error', (error) => {
      process.stderr.write(`[cat-cafe-provider-host] spawn failed: ${error.message}\n`);
      finish('code' in error && error.code === 'ENOENT' ? 127 : 1);
    });
    child.once('exit', (code) => {
      const exitCode = code ?? 1;
      child.once('close', () => finish(exitCode));
      setTimeout(() => finish(exitCode), OUTPUT_GRACE_MS).unref();
    });
  };
  process.once('message', (message: unknown) => {
    if (message && typeof message === 'object' && 'type' in message && message.type === 'hold-cwd') {
      if (!('path' in message) || typeof message.path !== 'string') return process.exit(65);
      const path = message.path;
      if (!holdWorkingDirectory) {
        // Degraded: no helper holds the tree, but the host can still verify and enter the cwd.
        try {
          process.chdir(path);
          settleDirectory(windowsWorkingDirectory('.'));
        } catch {
          process.exit(65);
        }
        return;
      }
      void holdWorkingDirectory(path)
        .then(() => {
          process.chdir(path);
          settleDirectory(windowsWorkingDirectory('.'));
        })
        .catch(() => process.exit(65));
    } else {
      launch(message);
    }
  });
  if (adoption.adopted) process.send?.({ type: 'ready', record: adoption.job.record, path: adoption.job.record.path });
  else process.send?.({ type: 'degraded', reason: adoption.reason });
}

if (process.argv[1] === HOST_SCRIPT) {
  const dataDir = process.argv[2];
  if (!dataDir) process.exit(64);
  void runHost(dataDir);
}
