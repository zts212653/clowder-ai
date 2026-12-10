/**
 * ACP Client — NDJSON-over-stdio transport to an ACP agent process.
 *
 * Manages the lifecycle: spawn → initialize → sessions → prompts → close.
 * Handles both request/response correlation and streaming notifications.
 *
 * This client is used by:
 *   - Phase A experiment scripts (baseline, OQ-6)
 *   - Phase B GeminiAcpAdapter (production)
 */

import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { acpNativeSessionListSchema } from '@clowder-ai/agent-contract/acp';

import { createModuleLogger } from '../../../../../../infrastructure/logger.js';
import { resolveCliCommandOrBare } from '../../../../../../utils/cli-resolve.js';
import { buildChildEnv } from '../../../../../../utils/cli-spawn.js';
import { resolveWindowsSpawnPlan } from '../../../../../../utils/cli-spawn-win.js';
import { buildUnixSupervisedSpawnPlan } from '../../../../../../utils/cli-supervised-process.js';
import { clearWindowsJobOwner, type WindowsJobOwnerRecord } from '../../../../../../utils/windows-job-owner.js';
import type { WindowsProviderHost } from '../../../../../../utils/windows-provider-host.js';
import { AcpCwdIdentityTracker } from './acp-cwd-identity.js';
import { type AcpPromptInput, toAcpPromptContent } from './acp-prompt-content.js';
import { AcpSessionBindingError, ActiveSessionCache } from './active-session-cache.js';
import { describeDshResumeFailure } from './dsh/dsh-resume-failure.js';
import {
  DSH_TURN_METHODS,
  type DshTurnBridgeCapability,
  type DshTurnBridgeEvent,
  type DshTurnInputState,
  type DshTurnSteerRequest,
  type DshTurnSteerResult,
  parseDshTurnBridgeCapability,
  parseDshTurnBridgeEvent,
  parseDshTurnInputState,
  parseDshTurnSteerResult,
} from './dsh/dsh-turn-protocol.js';
import {
  type AcpChildExitTimeout,
  AcpProviderJobExitTimeout,
  shutdownAcpChild,
} from './lifecycle/acp-child-shutdown.js';
import { observeAcpStderr } from './lifecycle/acp-stderr.js';
import { createAcpWireRedactor } from './lifecycle/acp-wire-redaction.js';
import { respondToAcpPermission } from './permissions/acp-permission-response.js';
import type {
  AcpAgentRequest,
  AcpContentBlock,
  AcpInitializeResult,
  AcpMcpServer,
  AcpNewSessionResult,
  AcpNotification,
  AcpPromptCapabilities,
  AcpPromptResult,
  AcpResponse,
  AcpSessionUpdate,
  AcpStopReason,
} from './types.js';
import { ACP_METHODS } from './types.js';

const log = createModuleLogger('acp-client');

const IS_WINDOWS = process.platform === 'win32';
export const ACP_CHILD_SHUTDOWN_GRACE_MS = 3_000;
const PROVIDER_JOB_CLOSE_WAIT_MS = 10_000;
export const ACP_PROMPT_TIMEOUT_MARGIN_MS = 60_000;
const MIN_ACP_PROMPT_REQUEST_CEILING_MS = 3_600_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Keep the protocol request inactivity window strictly above the activity
 * budget without exceeding Node's representable timer range.
 */
export function resolveAcpPromptRequestCeilingMs(activityBudgetMs: number): number {
  if (!Number.isSafeInteger(activityBudgetMs) || activityBudgetMs <= 0) {
    throw new RangeError(`ACP prompt activity budget must be a positive safe integer, got ${activityBudgetMs}`);
  }
  const requestCeilingMs = Math.max(MIN_ACP_PROMPT_REQUEST_CEILING_MS, activityBudgetMs + ACP_PROMPT_TIMEOUT_MARGIN_MS);
  if (requestCeilingMs > MAX_TIMER_DELAY_MS) {
    throw new RangeError(
      `ACP prompt timeout policy exceeds Node timer range: activityBudgetMs=${activityBudgetMs}, ` +
        `max=${MAX_TIMER_DELAY_MS - ACP_PROMPT_TIMEOUT_MARGIN_MS}`,
    );
  }
  return requestCeilingMs;
}

// ─── Config ──────────────────────────────────────────────���─────

/** Respond with the chosen option; transports may supply cancellation for their active prompt. */
export type AcpPermissionHandler = (
  req: AcpAgentRequest,
  respond: (result: { optionId: string } | { cancelled: true }) => void,
  options?: { signal?: AbortSignal },
) => void | Promise<void>;

type AcpCarrierLease = (() => Promise<void>) & {
  bindWindowsJob?: (job: WindowsJobOwnerRecord) => void;
};

export interface AcpClientConfig {
  /** CLI command (e.g. 'gemini') */
  command: string;
  /** Startup args (e.g. ['--acp']) */
  args: string[];
  /** Working directory for the ACP process */
  cwd: string;
  /** Factory-owned Windows verification, bound to the root in the pool signature. */
  verifyBootstrapCwd?: (command: string, args: string[], env: NodeJS.ProcessEnv) => void;
  /** Extra env vars to pass to the process */
  env?: Record<string, string>;
  /** Final private environment captured by the existing factory before admission. */
  preparedEnv?: Readonly<Record<string, string>>;
  /** A connected provider may need time to exit after its stdin closes. */
  stdinShutdownGraceMs?: number;
  /** Existing factory's selected executable/argv/shell, before platform supervisor wrapping. */
  preparedSpawn?: { readonly command: string; readonly args: readonly string[]; readonly shell?: string };
  /** Isolated subscription profiles must not inherit API keys or host credentials. */
  inheritParentEnv?: boolean;
  /** Official AGY 1.4 reports some errors as text + end_turn; exact provider stderr supplies failure provenance. */
  antigravityDiagnostics?: boolean;
  /** The carrier sends the final usage notification after its successful prompt response. */
  waitForFinalUsage?: boolean;
  onSessionCommands?: (sessionId: string, commands: readonly string[]) => void;
  /** Optional profile ownership held from before spawn until the process is known to have stopped. */
  acquireCarrierLease?: () => Promise<AcpCarrierLease>;
  /** Windows providers whose profile ownership must outlive the direct child. */
  prepareProviderHost?: () => Promise<WindowsProviderHost>;
  /** Inject spawn function for testing */
  spawnFn?: typeof nodeSpawn;
  /** Custom permission request handler. Missing handlers fail closed. */
  permissionHandler?: AcpPermissionHandler;
  /**
   * Default decision when no permissionHandler is set and the agent asks for
   * permission. Defaults to 'reject'; 'allow' requires an explicit trusted policy.
   */
  defaultPermissionDecision?: 'allow' | 'reject';
}

export interface AcpChildConnection {
  readonly pid?: number;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  isWritable(): boolean;
  isKilled(): boolean;
  write(line: string): void;
  onError(listener: (error: Error) => void): void;
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  shutdown(graceMs: number, endStdin: boolean): Promise<void>;
}

interface AcpChildLaunch {
  child: AcpChildConnection;
  childEnv: NodeJS.ProcessEnv;
  spawnLog: AcpSpawnLogFields;
  wireRedactor: ReturnType<typeof createAcpWireRedactor>;
}

export type AcpChildSpawn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;
export type AcpChildLauncher = (
  config: AcpClientConfig,
  captureCwd: () => void,
  ownedSpawn?: AcpChildSpawn,
) => AcpChildLaunch | Promise<AcpChildLaunch>;

export interface AcpSpawnLogFields {
  command: string;
  argCount: number;
  cwd: string;
  pid?: number;
  envKeyCount: number;
}

export function buildAcpSpawnLogFields(input: {
  command: string;
  args: readonly string[];
  cwd: string;
  pid?: number;
  env?: Record<string, string>;
}): AcpSpawnLogFields {
  return {
    command: input.command,
    argCount: input.args.length,
    cwd: input.cwd,
    ...(input.pid !== undefined ? { pid: input.pid } : {}),
    envKeyCount: Object.keys(input.env ?? {}).length,
  };
}

// ─── Errors ──────────────��─────────────────────────────────────

export class AcpProtocolError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(`ACP error ${code}: ${message}`);
    this.name = 'AcpProtocolError';
  }
}

export class AcpTimeoutError extends Error {
  constructor(
    public readonly method: string,
    public readonly timeoutMs: number,
  ) {
    super(`ACP timeout: ${method} did not respond within ${timeoutMs}ms`);
    this.name = 'AcpTimeoutError';
  }
}

function dshResumeBindingError(error: unknown, servers: readonly { name: string }[]): AcpSessionBindingError {
  const reason =
    error instanceof AcpTimeoutError
      ? 'dsh_resume_timeout: 等待恢复原会话超时，已保留原历史。'
      : describeDshResumeFailure(
          error instanceof AcpProtocolError && error.code === -32603 ? error.data : undefined,
          servers,
        );
  return new AcpSessionBindingError(reason);
}

function assertDshResumedIdentity(expected: string, restored: string | undefined): void {
  if (restored && restored !== expected)
    throw new AcpSessionBindingError('dsh_resume_id_mismatch: 客户端返回了其他会话，已保留原历史。');
}

export class AcpStreamIdleError extends Error {
  public readonly code = 'STREAM_IDLE_STALL';
  constructor(
    public readonly sessionId: string,
    public readonly idleSinceMs: number,
    public readonly eventCount: number,
    /** #1186: The configured threshold that triggered termination (ms). */
    public readonly configuredIdleStallMs?: number,
  ) {
    super(
      `Stream idle: no events for ${idleSinceMs}ms after ${eventCount} events received` +
        (configuredIdleStallMs != null ? ` (configured threshold: ${configuredIdleStallMs}ms)` : ''),
    );
    this.name = 'AcpStreamIdleError';
  }
}

export class AcpSessionCancelledError extends Error {
  public readonly code = 'SESSION_CANCELLED';
  constructor(public readonly sessionId: string) {
    super(`Session ${sessionId} cancelled locally; provider termination is unconfirmed`);
    this.name = 'AcpSessionCancelledError';
  }
}

// ─── Client ─────────────────────���──────────────────────────���───

/** Parsed capacity error detected from ACP process stderr. */
export interface AcpCapacitySignal {
  message: string;
  timestamp: number;
}

interface PendingAcpRequest {
  resolve: (response: AcpResponse) => void;
  reject: (error: Error) => void;
  refreshTimeout: () => void;
}

/** Only these keys may cross into host-side native-home resolution; never the whole child env. */
const NATIVE_HOME_ENV_KEYS = ['HOME', 'USERPROFILE', 'KIMI_CODE_HOME', 'DSH_HOME'] as const;

export class AcpClient {
  private providerDiagnosticTail = '';
  private readonly failedProviderSessions = new Set<string>();
  private readonly sessionPermissionHandlers = new Map<string, AcpPermissionHandler>();

  get agentCapabilities(): AcpInitializeResult['agentCapabilities'] | undefined {
    return this.initResult?.agentCapabilities;
  }

  get isDsh(): boolean {
    return this.initResult?.agentInfo?.name === 'deepseek-harness-acp';
  }

  /** Private DSH turn extension negotiated after initialize; null for ordinary ACP. */
  get turnBridge(): DshTurnBridgeCapability | null {
    return this.turnBridgeCapability;
  }

  onTurnBridgeEvent(listener: (event: DshTurnBridgeEvent) => void): () => void {
    this.turnBridgeListeners.add(listener);
    return () => this.turnBridgeListeners.delete(listener);
  }

  /**
   * Probe the private extension once per process. Ordinary ACP agents reject
   * the namespaced method and keep their existing behavior.
   */
  async probeTurnBridge(): Promise<DshTurnBridgeCapability | null> {
    if (this.closed || this.exited) return null;
    try {
      const resp = await this.sendRequest(DSH_TURN_METHODS.hello, { protocol: 1 }, 2_000, undefined, true);
      this.turnBridgeCapability = parseDshTurnBridgeCapability(resp.result);
    } catch {
      this.turnBridgeCapability = null;
    }
    return this.turnBridgeCapability;
  }

  async steerTurn(input: DshTurnSteerRequest): Promise<DshTurnSteerResult> {
    const resp = await this.sendRequest(
      DSH_TURN_METHODS.steer,
      {
        sessionId: input.sessionId,
        deliveryId: input.deliveryId,
        text: input.text,
        ...(input.expectedTurn !== undefined ? { expectedTurn: input.expectedTurn } : {}),
      },
      5_000,
      undefined,
      true,
    );
    const result = parseDshTurnSteerResult(resp.result);
    if (!result) throw new Error('DSH turn steer response is invalid');
    return result;
  }

  async inspectTurnInput(sessionId: string, deliveryId: string): Promise<DshTurnInputState> {
    const resp = await this.sendRequest(DSH_TURN_METHODS.status, { sessionId, deliveryId }, 2_000, undefined, true);
    const result = parseDshTurnInputState(resp.result);
    if (!result) throw new Error('DSH turn status response is invalid');
    return result;
  }

  setSessionPermissionHandler(sessionId: string, handler?: AcpPermissionHandler): void {
    if (handler) this.sessionPermissionHandlers.set(sessionId, handler);
    else this.sessionPermissionHandlers.delete(sessionId);
  }
  private readonly liveSessions = new ActiveSessionCache();
  private child: ChildProcess | null = null;
  private carrier?: { carrierGeneration: string; carrierStartedAt: number; hostGeneration: string };
  private canConfirmChildExit = true;
  /**
   * Exact environment the child received, captured at spawn. Host-side provider
   * evidence readers must resolve the same native home the CLI used — never the
   * ambient process env, which may belong to a different account.
   */
  private childEnv: Readonly<Record<string, string | undefined>> = {};
  private rl: ReadlineInterface | null = null;
  private readonly pending = new Map<string, PendingAcpRequest>();
  private readonly notificationListeners: Array<(n: AcpNotification) => void> = [];
  private readonly turnBridgeListeners = new Set<(event: DshTurnBridgeEvent) => void>();
  private turnBridgeCapability: DshTurnBridgeCapability | null = null;
  private initResult: AcpInitializeResult | null = null;
  private negotiatedPromptCapabilities?: Readonly<AcpPromptCapabilities>;
  private closed = false;
  private closing?: Promise<void>;
  private exited = false;
  private carrierLease?: Promise<AcpCarrierLease>;
  private releasingCarrierLease?: Promise<void>;
  private providerHost?: Promise<WindowsProviderHost>;
  private providerTreeStopped = false;
  private providerStopPendingReason = 'waiting_for_job';
  /** Sessions whose local prompt ended before provider completion was acknowledged. */
  private readonly unquiescedSessionIds = new Set<string>();
  /** Sessions whose latest prompt received its final RPC response, success or provider error. */
  private readonly promptFinalResponses = new Set<string>();
  private readonly capacityListeners = new Set<(signal: AcpCapacitySignal) => void>();
  /**
   * #1186 P1: Per-session cancel callbacks — when cancelSession() is called,
   * invoke the registered callback to settle the local prompt stream immediately.
   * Without this, cancel only sends a JSONRPC notification; the pending .next()
   * blocks until the provider cooperates or the idle watchdog fires, leaving
   * the lease pinned for the full TTL.
   */
  private readonly sessionCancelCallbacks = new Map<string, (queued: boolean) => void>();
  /**
   * #1186 P1: Track the pending request ID for each session's prompt so that
   * cancelSession() can settle (reject) the underlying sendRequest promise.
   * Without this, the promise + its request timer stay alive after the generator
   * exits, leaving a stale entry in `pending` — a non-multiplexed process
   * could be reused while the old request is unresolved.
   */
  private readonly sessionPromptPendingIds = new Map<string, string>();
  /** Client-level capacity signal — always captured regardless of listeners.
   *  Fallback for delayed stderr arriving after invoke listener is removed. */
  private _recentCapacitySignal: AcpCapacitySignal | null = null;
  /** #1203: Directory identity captured at spawn. */
  private readonly cwdIdentityTracker: AcpCwdIdentityTracker;
  private wireRedactor: ReturnType<typeof createAcpWireRedactor>;
  private connection?: AcpChildConnection;

  constructor(
    private readonly config: AcpClientConfig,
    private readonly connect?: AcpChildLauncher,
  ) {
    this.cwdIdentityTracker = new AcpCwdIdentityTracker(this.config.cwd);
    this.wireRedactor = createAcpWireRedactor({ ...process.env, ...config.preparedEnv, ...config.env });
  }

  /**
   * Spawn coordinates for bounded host-side provider diagnostics (e.g. reading
   * the Kimi CLI's own turn ledger). Read-only and account-exact: env carries
   * only the native-home selectors the child actually received, never ambient
   * process state or unrelated credentials.
   */
  get spawnContext(): { cwd: string; env: Readonly<Record<string, string | undefined>> } {
    const env: Record<string, string | undefined> = {};
    for (const key of NATIVE_HOME_ENV_KEYS) {
      if (this.childEnv[key]) env[key] = this.childEnv[key];
    }
    return { cwd: this.config.cwd, env };
  }

  // ── Lifecycle ────────────────────────────────────────────────

  async initialize(startupSignal?: AbortSignal): Promise<AcpInitializeResult> {
    startupSignal?.throwIfAborted();
    this.liveSessions.clear();
    if (this.connect) {
      const host = this.config.prepareProviderHost
        ? await (this.providerHost = this.config.prepareProviderHost())
        : undefined;
      startupSignal?.throwIfAborted();
      if (this.closed) throw new Error('ACP client closed before spawn');
      const launch = this.connect(
        this.config,
        () => this.cwdIdentityTracker.capture(),
        host
          ? (command, args, { env, shell }) => host.launch({ command, args, cwd: this.config.cwd, env, shell })
          : undefined,
      );
      const connection = launch instanceof Promise ? await launch : launch;
      if (this.closed || startupSignal?.aborted) {
        await connection.child.shutdown(
          this.config.stdinShutdownGraceMs ?? ACP_CHILD_SHUTDOWN_GRACE_MS,
          this.config.stdinShutdownGraceMs !== undefined,
        );
        startupSignal?.throwIfAborted();
        throw new Error('ACP client closed before connection');
      }
      this.wireRedactor = connection.wireRedactor;
      return this.initializeConnection(connection.child, connection.childEnv, connection.spawnLog);
    }
    const doSpawn = this.config.spawnFn ?? nodeSpawn;

    // Mirror cli-spawn.ts on Windows so ACP agents can bypass npm-global .cmd shims.
    // On macOS GUI apps (Electron), resolve bare command names (e.g. 'gemini') to
    // full paths via resolveCliCommandOrBare, then inject the bin directory into
    // PATH so `#!/usr/bin/env node` shims can find the node interpreter.
    const selectedSpawn = this.config.preparedSpawn ?? {
      command: resolveCliCommandOrBare(this.config.command),
      args: this.config.args,
    };
    let { command } = selectedSpawn;
    let args = [...selectedSpawn.args];
    const childEnv = this.config.preparedEnv
      ? { ...this.config.preparedEnv }
      : buildChildEnv(this.config.env, {
          workingDirectory: this.config.cwd,
          inheritParentEnv: this.config.inheritParentEnv,
        });
    if (!IS_WINDOWS && isAbsolute(command)) {
      const binDir = dirname(command);
      childEnv.PATH = childEnv.PATH ? `${binDir}:${childEnv.PATH}` : binDir;
    }
    this.childEnv = childEnv;
    // #712: Re-create bootstrap CWD if it was cleaned up by OS temp-dir rotation
    // or by the ACP agent process on exit. Node.js spawn() returns ENOENT when the
    // cwd doesn't exist, even though the command binary itself exists — the error
    // message misleadingly points at the command path.
    // Skip when a test spawnFn is injected — the directory may be a fake path
    // (e.g. '/my/project') that can't be created on CI runners.
    if (!this.config.spawnFn && !(IS_WINDOWS && this.config.verifyBootstrapCwd)) {
      mkdirSync(this.config.cwd, { recursive: true, mode: 0o700 });
    }
    // #1203: Capture the cwd's directory identity at spawn so isCwdIntact can
    // detect delete→recreate at the same path, not just deletion.

    const spawnOpts: SpawnOptions & { stdio: ['pipe', 'pipe', 'pipe'] } = {
      cwd: this.config.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
      ...(this.config.preparedSpawn?.shell !== undefined ? { shell: this.config.preparedSpawn.shell } : {}),
    };
    if (IS_WINDOWS && !this.config.spawnFn && !this.config.preparedSpawn) {
      const spawnPlan = resolveWindowsSpawnPlan(command, args);
      log.debug(
        {
          original: command,
          resolved: spawnPlan.command,
          mode: spawnPlan.mode,
          shell: spawnPlan.shell,
        },
        'ACP: Windows spawn plan resolved',
      );
      command = spawnPlan.command;
      args = spawnPlan.args;
      Object.assign(childEnv, spawnPlan.env);
      if (spawnPlan.shell !== undefined) {
        spawnOpts.shell = spawnPlan.shell;
      }
    }

    const providerCommand = command;
    const providerArgs = args;
    if (!IS_WINDOWS && !this.config.spawnFn) {
      const supervised = buildUnixSupervisedSpawnPlan(command, args, {
        env: childEnv,
        killGraceMs: Math.max(250, ACP_CHILD_SHUTDOWN_GRACE_MS - 1_000),
      });
      command = supervised.command;
      args = supervised.args;
      spawnOpts.env = supervised.env;
    }

    let carrierLease: AcpCarrierLease | undefined;
    if (this.config.acquireCarrierLease) {
      this.carrierLease = this.config.acquireCarrierLease();
      carrierLease = await this.carrierLease;
      if (this.closed) throw new Error('ACP client closed before spawn');
      startupSignal?.throwIfAborted();
    }
    const host = this.config.prepareProviderHost
      ? await (this.providerHost = this.config.prepareProviderHost())
      : undefined;
    if (host && this.closed) throw new Error('ACP client closed before spawn');
    startupSignal?.throwIfAborted();
    if (IS_WINDOWS && !this.config.spawnFn) this.config.verifyBootstrapCwd?.(command, args, childEnv);
    this.cwdIdentityTracker.capture();
    startupSignal?.throwIfAborted();
    // Persist the exact Job on its profile lease while the host is still waiting to launch.
    if (carrierLease?.bindWindowsJob) {
      if (!host) throw new Error('ACP carrier requires a prepared Windows provider Job');
      carrierLease.bindWindowsJob(host.job);
    }
    // A Windows shell can exit without its native writer having stopped.
    this.canConfirmChildExit = !IS_WINDOWS || !spawnOpts.shell;
    this.child = host
      ? host.launch({ command, args, cwd: this.config.cwd, env: spawnOpts.env, shell: spawnOpts.shell })
      : (doSpawn(command, args, spawnOpts) as ChildProcess);
    this.carrier = {
      carrierGeneration: randomUUID(),
      carrierStartedAt: Date.now(),
      hostGeneration: `api:${Math.trunc(performance.timeOrigin)}:${process.pid}`,
    };

    const child = this.child;
    return this.initializeConnection(
      {
        pid: child.pid,
        stdout: child.stdout,
        stderr: child.stderr,
        isWritable: () => Boolean(child.stdin?.writable),
        isKilled: () => child.killed,
        write: (line) => child.stdin?.write(line),
        onError: (listener) => child.on('error', listener),
        onExit: (listener) => child.on('exit', listener),
        shutdown: (graceMs, endStdin) =>
          shutdownAcpChild(child, graceMs, endStdin, this.carrier, this.canConfirmChildExit),
      },
      childEnv,
      buildAcpSpawnLogFields({
        command: providerCommand,
        args: providerArgs,
        cwd: this.config.cwd,
        pid: child.pid,
        env: this.config.env,
      }),
    );
  }

  private async initializeConnection(
    child: AcpChildConnection,
    childEnv: NodeJS.ProcessEnv,
    spawnLog: AcpSpawnLogFields,
  ): Promise<AcpInitializeResult> {
    this.connection = child;
    this.childEnv = childEnv;
    if (this.config.antigravityDiagnostics) {
      child.stderr?.on('data', (chunk: Buffer) => {
        this.providerDiagnosticTail = (this.providerDiagnosticTail + chunk.toString()).slice(-8192);
        const lines = this.providerDiagnosticTail.split('\n');
        this.providerDiagnosticTail = lines.pop() ?? '';
        for (const line of lines) {
          const session =
            /(?:Antigravity SDK error processing prompt for session|Agent connection lost for session|Failed to rebuild agent for session)\s+([A-Za-z0-9_-]+)(?:\s|$)/.exec(
              line,
            )?.[1];
          if (session && this.sessionPromptPendingIds.has(session)) this.failedProviderSessions.add(session);
        }
      });
    }
    observeAcpStderr(child.stderr, childEnv, (text, capacity) => {
      const redacted = this.wireRedactor.text(text);
      log.warn({ pid: child.pid }, '[acp stderr] %s', redacted);
      if (capacity) {
        const signal: AcpCapacitySignal = { message: redacted.slice(0, 300), timestamp: Date.now() };
        this._recentCapacitySignal = signal;
        for (const fn of this.capacityListeners) fn(signal);
      }
    });

    child.onError((err) => {
      log.error('ACP process error: %s', this.wireRedactor.text(err.message));
      this.closed = true;
      this.rejectAllPending(err);
    });

    child.onExit((code, signal) => {
      log.info({ childPid: this.pid }, 'ACP process exited: code=%s signal=%s', code, signal);
      this.exited = true;
      this.rejectAllPending(new Error(`ACP process exited: code=${code} signal=${signal}`));
      this.releaseStoppedCarrier()?.catch((err: unknown) =>
        log.warn({ err, childPid: this.pid }, 'ACP carrier lease release failed after exit'),
      );
    });

    this.startReading();

    log.info(spawnLog, 'ACP initialize: process spawned, sending initialize request');
    const resp = await this.sendRequest(ACP_METHODS.initialize, { protocolVersion: 1 });
    this.initResult = resp.result as unknown as AcpInitializeResult;
    this.negotiatedPromptCapabilities = Object.freeze({ ...this.initResult.agentCapabilities?.promptCapabilities });
    log.info(
      {
        agentInfo: this.initResult.agentInfo,
        mcpCapabilities: this.initResult.agentCapabilities?.mcpCapabilities,
        loadSession: this.initResult.agentCapabilities?.loadSession,
        pid: this.pid,
      },
      'ACP initialize: agent ready',
    );
    return this.initResult;
  }

  async newSession(
    cwd?: string,
    mcpServers: AcpMcpServer[] = [],
    meta?: Record<string, unknown>,
  ): Promise<AcpNewSessionResult> {
    // F161: Filter MCP servers by client's announced mcpCapabilities.
    // Per ACP spec: stdio is mandatory (always passes), http/sse are optional.
    const compatible = this.filterMcpByCapabilities(mcpServers);
    if (compatible.length !== mcpServers.length) {
      log.info(
        {
          total: mcpServers.length,
          compatible: compatible.length,
          dropped: mcpServers.length - compatible.length,
          droppedNames: mcpServers.filter((s) => !compatible.includes(s)).map((s) => s.name),
          capabilities: this.initResult?.agentCapabilities?.mcpCapabilities ?? 'unknown',
        },
        'ACP: filtered incompatible MCP servers by client mcpCapabilities',
      );
    }

    const effectiveCwd = cwd ?? this.config.cwd;
    // F161 diagnostic: log the full session/new payload shape for timeout debugging
    log.info(
      {
        cwd: effectiveCwd,
        mcpServerCount: compatible.length,
        mcpServers: compatible.map((s) => ({
          name: s.name,
          transport: 'type' in s ? s.type : 'stdio',
          // For stdio: log command + args (no env values — security)
          ...('command' in s ? { command: s.command, argCount: s.args.length } : {}),
          // For http/sse: log url presence
          ...('url' in s ? { hasUrl: !!s.url } : {}),
          envKeyCount: 'env' in s && Array.isArray(s.env) ? s.env.length : 0,
          envKeys: 'env' in s && Array.isArray(s.env) ? (s.env as Array<{ name: string }>).map((e) => e.name) : [],
        })),
        agentInfo: this.initResult?.agentInfo,
        pid: this.pid,
      },
      'ACP session/new: sending request',
    );

    const t0 = Date.now();
    const resp = await this.sendRequest(ACP_METHODS.sessionNew, {
      cwd: effectiveCwd,
      mcpServers: compatible,
      ...(meta ? { _meta: meta } : {}),
    });
    log.info({ durationMs: Date.now() - t0, hasResult: !!resp.result }, 'ACP session/new: response received');
    return this.liveSessions.remember(resp.result as unknown as AcpNewSessionResult, effectiveCwd, compatible);
  }

  /** Explicit operator setup only; invoking a chat never initiates OAuth. */
  async authenticate(methodId: string): Promise<void> {
    await this.sendRequest(ACP_METHODS.authenticate, { methodId }, 0);
  }

  async loadSession(
    sessionId: string,
    cwd?: string,
    mcpServers: AcpMcpServer[] = [],
    meta?: Record<string, unknown>,
  ): Promise<AcpNewSessionResult> {
    const compatible = this.filterMcpByCapabilities(mcpServers);
    if (compatible.length !== mcpServers.length) {
      log.info(
        {
          total: mcpServers.length,
          compatible: compatible.length,
          dropped: mcpServers.length - compatible.length,
          droppedNames: mcpServers.filter((s) => !compatible.includes(s)).map((s) => s.name),
          capabilities: this.initResult?.agentCapabilities?.mcpCapabilities ?? 'unknown',
        },
        'ACP loadSession: filtered incompatible MCP servers by client mcpCapabilities',
      );
    }

    const effectiveCwd = cwd ?? this.config.cwd;
    log.info(
      { sessionId, cwd: effectiveCwd, mcpServerCount: compatible.length, pid: this.pid },
      'ACP session/load: sending request',
    );
    const t0 = Date.now();
    const method =
      !this.initResult?.agentCapabilities?.loadSession &&
      this.initResult?.agentCapabilities?.sessionCapabilities?.resume
        ? ACP_METHODS.sessionResume
        : ACP_METHODS.sessionLoad;
    if (!this.initResult?.agentCapabilities?.loadSession) {
      const active = this.liveSessions.get(
        sessionId,
        effectiveCwd,
        compatible,
        !this.closed && !this.exited && !this.unquiescedSessionIds.has(sessionId),
      );
      if (active) return active;
      if (this.initResult && !this.initResult.agentCapabilities?.sessionCapabilities?.resume)
        throw new AcpSessionBindingError('ACP 工具未声明会话恢复能力，原历史已保留。');
    }
    const resp = await this.sendRequest(method, {
      sessionId,
      cwd: effectiveCwd,
      mcpServers: compatible,
      ...(meta ? { _meta: meta } : {}),
    }).catch((error: unknown) => {
      if (this.isDsh) throw dshResumeBindingError(error, compatible);
      throw error;
    });
    const restoredId = resp.result?.sessionId;
    if (this.isDsh) assertDshResumedIdentity(sessionId, typeof restoredId === 'string' ? restoredId : undefined);
    log.info(
      { sessionId, durationMs: Date.now() - t0, hasResult: !!resp.result },
      'ACP session/load: response received',
    );
    return this.liveSessions.remember(
      {
        ...resp.result,
        sessionId: typeof restoredId === 'string' ? restoredId : sessionId,
      } as AcpNewSessionResult,
      effectiveCwd,
      compatible,
    );
  }

  /** Resume avoids replaying historical tool/text notifications into the current turn. */
  async resumeSession(
    sessionId: string,
    cwd: string,
    mcpServers: AcpMcpServer[],
    meta?: Record<string, unknown>,
  ): Promise<AcpNewSessionResult> {
    const resp = await this.sendRequest('session/resume', {
      sessionId,
      cwd,
      mcpServers: this.filterMcpByCapabilities(mcpServers),
      ...(meta ? { _meta: meta } : {}),
    });
    if (resp.result?.sessionId && resp.result.sessionId !== sessionId)
      throw new Error('ACP resume returned a different session ID');
    return { ...resp.result, sessionId } as unknown as AcpNewSessionResult;
  }

  /**
   * Close a live session instance via the standard ACP `session/close` method.
   * The provider keeps its persisted conversation; only the running instance
   * ends. A successful close invalidates the live-session cache so the next
   * `session/load` re-injects its per-turn configuration and credentials.
   */
  async closeSession(sessionId: string): Promise<void> {
    const trimmedSessionId = sessionId.trim();
    if (!trimmedSessionId) {
      throw new Error('session/close requires non-empty sessionId');
    }
    if (!this.initResult?.agentCapabilities?.sessionCapabilities?.close) return;

    log.info({ sessionId: trimmedSessionId, pid: this.pid }, 'ACP session/close: sending request');
    const t0 = Date.now();
    await this.sendRequest(ACP_METHODS.sessionClose, { sessionId: trimmedSessionId });
    this.liveSessions.forget(trimmedSessionId);
    log.info({ sessionId: trimmedSessionId, durationMs: Date.now() - t0 }, 'ACP session/close: response received');
  }

  async listNativeSessions(input: { cwd: string; cursor?: string }, signal?: AbortSignal) {
    if (!this.initResult?.agentCapabilities?.sessionCapabilities?.list)
      throw new Error('ACP session listing is unsupported');
    signal?.throwIfAborted();
    const response = await this.sendRequest(ACP_METHODS.sessionList, input, 6_000);
    signal?.throwIfAborted();
    const { sessions, nextCursor } = acpNativeSessionListSchema.parse(response.result);
    return { sessions, ...(nextCursor ? { nextCursor } : {}) };
  }

  async forkNativeSession(
    input: { sessionId: string; cwd: string; mcpServers: readonly AcpMcpServer[] },
    signal?: AbortSignal,
  ): Promise<string> {
    if (!this.initResult?.agentCapabilities?.sessionCapabilities?.fork)
      throw new Error('ACP session fork is unsupported');
    if (!input.sessionId || !isAbsolute(input.cwd))
      throw new Error('ACP session fork requires an exact session and working directory');
    signal?.throwIfAborted();
    const response = await this.sendRequest(ACP_METHODS.sessionFork, input);
    signal?.throwIfAborted();
    const id = response.result?.sessionId;
    if (typeof id !== 'string' || !id || id === input.sessionId)
      throw new Error('ACP session fork did not return a new session');
    return id;
  }

  async setSessionConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<Record<string, unknown> | undefined> {
    const trimmedConfigId = configId.trim();
    const trimmedValue = value; // ACP values are opaque, including the empty default sentinel.
    if (!trimmedConfigId) return;

    log.info(
      { sessionId, configId: trimmedConfigId, value: trimmedValue, pid: this.pid },
      'ACP session/set_config_option: sending request',
    );
    const t0 = Date.now();
    const resp = await this.sendRequest(ACP_METHODS.sessionSetConfigOption, {
      sessionId,
      configId: trimmedConfigId,
      value: trimmedValue,
    });
    log.info({ sessionId, durationMs: Date.now() - t0 }, 'ACP session/set_config_option: response received');
    this.liveSessions.update(sessionId, resp.result);
    return resp.result;
  }

  /**
   * Select the model for a session via the standard ACP `session/set_model`
   * method. The model ID is the provider's exact advertised configuration value.
   * Throws on empty ids — a silently-skipped model switch must not be
   * reported as success.
   */
  async setSessionModel(sessionId: string, modelId: string): Promise<void> {
    const trimmedSessionId = sessionId.trim();
    const trimmedModelId = modelId.trim();
    if (!trimmedSessionId || !trimmedModelId) {
      throw new Error(
        `session/set_model requires non-empty sessionId and modelId (got sessionId=${JSON.stringify(sessionId)}, modelId=${JSON.stringify(modelId)})`,
      );
    }

    log.info(
      { sessionId: trimmedSessionId, modelId: trimmedModelId, pid: this.pid },
      'ACP session/set_model: sending request',
    );
    const t0 = Date.now();
    await this.sendRequest(ACP_METHODS.sessionSetModel, {
      sessionId: trimmedSessionId,
      modelId: trimmedModelId,
    });
    log.info({ sessionId: trimmedSessionId, durationMs: Date.now() - t0 }, 'ACP session/set_model: response received');
  }

  /**
   * Send a prompt, collect all streaming events, return { events, stopReason }.
   *
   * Phase B will add a streaming generator variant for real-time UI updates.
   */
  async promptCollect(
    sessionId: string,
    input: AcpPromptInput,
    options?: { timeoutMs?: number },
  ): Promise<{ events: AcpSessionUpdate[]; stopReason: AcpStopReason }> {
    const prompt = toAcpPromptContent(input, this.promptCapabilities);
    const events: AcpSessionUpdate[] = [];
    const timeoutMs = options?.timeoutMs ?? 120_000;
    let notifResolve: ((n: AcpNotification) => void) | null = null;

    const listener = (notif: AcpNotification) => {
      const params = notif.params as unknown as AcpSessionUpdate;
      if (params.sessionId !== sessionId) return;
      if (notifResolve) {
        const r = notifResolve;
        notifResolve = null;
        r(notif);
      }
      events.push(params);
    };
    this.notificationListeners.push(listener);

    try {
      const promptPromise = this.sendRequest(ACP_METHODS.sessionPrompt, { sessionId, prompt }, timeoutMs);
      const resp = await promptPromise;
      const result = resp.result as unknown as AcpPromptResult;
      return { events, stopReason: result.stopReason };
    } finally {
      const idx = this.notificationListeners.indexOf(listener);
      if (idx >= 0) this.notificationListeners.splice(idx, 1);
    }
  }

  /**
   * Stream prompt events as they arrive. Yields AcpSessionUpdate per notification.
   * The generator completes when the prompt response arrives from the agent.
   */
  async *promptStream(
    sessionId: string,
    input: AcpPromptInput,
    options?: {
      timeoutMs?: number;
      idleWarningMs?: number;
      idleStallMs?: number;
      initialIdleStallMs?: number;
      onCancelQueued?: () => void;
      onTerminalUsage?: (usage: Readonly<Record<string, number>>) => void;
    },
  ): AsyncGenerator<AcpSessionUpdate, AcpStopReason> {
    if (this.sessionPromptPendingIds.has(sessionId)) {
      throw new AcpProtocolError(-32600, 'ACP session already has an active prompt');
    }
    this.promptFinalResponses.delete(sessionId);
    this.failedProviderSessions.delete(sessionId);
    const prompt = toAcpPromptContent(input, this.promptCapabilities);
    // KD-12: Activity-based turn budget — resets on each event.
    // If agent produces events continuously, budget never fires. Only triggers
    // after timeoutMs of SILENCE (no events). Idle stall (90s) catches true hangs
    // faster; this is the wider safety net for slow-but-alive sessions.
    // sendRequest gets a wider inactivity window as a last-resort guard. The
    // window is derived from timeoutMs and resets on real prompt activity, so it
    // cannot preempt either the configured idle policy or its sliding budget.
    const timeoutMs = options?.timeoutMs ?? 900_000;
    const idleWarningMs = options?.idleWarningMs ?? 20_000;
    // Idle stall catches true hangs. Gemini CLI doesn't emit tool_call for MCP
    // tools, so pendingTool never activates. 90s covers most MCP calls (10-30s).
    const regularIdleStallMs = options?.idleStallMs ?? 90_000;
    const requestCeilingMs = timeoutMs > 0 ? resolveAcpPromptRequestCeilingMs(timeoutMs) : 0;
    const queue: AcpSessionUpdate[] = [];
    let waitResolve: (() => void) | null = null;
    let done = false;
    let stopReason: AcpStopReason = 'end_turn';
    let promptError: Error | null = null;
    let finalUsage: (() => void) | undefined;

    // F149: Stream idle watchdog state
    let eventCount = 0;
    let lastEventAt = 0;
    let idleWarningFired = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingTool = false; // true while Gemini is waiting for MCP tool result
    let budgetTimer: ReturnType<typeof setTimeout> | null = null;
    const promptRequestId = randomUUID();

    /** Reset (or start) the activity-based turn budget timer.
     *  Called once at prompt start and again on every incoming event. */
    const resetBudget = () => {
      if (budgetTimer) clearTimeout(budgetTimer);
      if (done || timeoutMs <= 0) return;
      budgetTimer = setTimeout(() => {
        if (done) return;
        log.error({ sessionId, eventCount, timeoutMs }, 'Turn budget exceeded — no activity for %dms', timeoutMs);
        this.cancelSession(sessionId);
        promptError = new AcpTimeoutError('session/prompt', timeoutMs);
        done = true;
        if (waitResolve) {
          const r = waitResolve;
          waitResolve = null;
          r();
        }
      }, timeoutMs);
    };

    /** Inject a synthetic event and wake the consumer loop. */
    const injectSynthetic = (update: Record<string, unknown>) => {
      queue.push({ sessionId, update } as AcpSessionUpdate);
      if (waitResolve) {
        const r = waitResolve;
        waitResolve = null;
        r();
      }
    };

    /** Schedule the next idle check. Active from prompt start — covers zero-first-event.
     *  #1186: Previously only started after the first real event, so zero-event stalls
     *  could only be caught by the budget timer (at idleTtlMs + 60s) with AcpTimeoutError.
     *  Now the idle watchdog owns the terminal transition for all silence, including
     *  zero-first-event, producing AcpStreamIdleError at the configured TTL. */
    const scheduleIdleCheck = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (done || regularIdleStallMs <= 0) return;
      const idleStallMs =
        eventCount === 0 ? Math.max(regularIdleStallMs, options?.initialIdleStallMs ?? 0) : regularIdleStallMs;
      // P1-fix: stall delay is relative to lastEventAt, not relative to warning.
      // With warning at 20s and stall at 45s, the stall timer fires 25s after warning.
      // Cap initial delay at idleStallMs so short TTLs (< idleWarningMs) still fire on time.
      const nextMs = idleWarningFired ? Math.max(0, idleStallMs - idleWarningMs) : Math.min(idleWarningMs, idleStallMs);
      idleTimer = setTimeout(() => {
        if (done) return;
        // Clamp to at least the threshold that triggered this timer — a threshold
        // event must never report a duration smaller than its own trigger point.
        const rawIdle = Date.now() - lastEventAt;
        const idleSinceMs = Math.max(rawIdle, idleWarningFired ? idleStallMs : idleWarningMs);
        if (!idleWarningFired) {
          idleWarningFired = true;
          if (pendingTool) {
            // Tool is executing — idle is expected, don't alarm
            log.info({ sessionId, idleSinceMs, eventCount, pendingTool }, 'Stream idle watchdog: tool wait');
            injectSynthetic({
              sessionUpdate: 'stream_tool_wait_warning',
              idleSinceMs,
              eventCount,
              timestamp: Date.now(),
            });
          } else {
            log.warn({ sessionId, idleSinceMs, eventCount }, 'Stream idle watchdog: warning');
            injectSynthetic({ sessionUpdate: 'stream_idle_warning', idleSinceMs, eventCount, timestamp: Date.now() });
          }
          scheduleIdleCheck(); // Schedule stall check (remaining time)
        } else if (pendingTool) {
          // #1186: Tool execution ceiling follows the configured idleStallMs (from member's
          // ACP Idle TTL), not a hardcoded constant. Previously TOOL_EXECUTION_CEILING_MS=180s
          // killed tools that legitimately needed more time, ignoring user-configured idle TTL.
          if (idleSinceMs >= idleStallMs) {
            log.error(
              { sessionId, idleSinceMs, eventCount, pendingTool, idleStallMs },
              'Stream idle watchdog: tool execution exceeded configured idle TTL — terminating',
            );
            this.cancelSession(sessionId);
            promptError = new AcpStreamIdleError(sessionId, idleSinceMs, eventCount, idleStallMs);
            done = true;
            if (waitResolve) {
              const r = waitResolve;
              waitResolve = null;
              r();
            }
          } else {
            log.info(
              { sessionId, idleSinceMs, eventCount, pendingTool, idleStallMs },
              'Stream idle watchdog: tool still pending, scheduling follow-up check',
            );
            scheduleIdleCheck(); // Reschedule — don't dead-end
          }
        } else {
          // Stall — terminate the stream and cancel the upstream session
          log.error({ sessionId, idleSinceMs, eventCount }, 'Stream idle watchdog: stall — terminating');
          this.cancelSession(sessionId); // P1-fix: actually cancel the upstream session
          promptError = new AcpStreamIdleError(sessionId, idleSinceMs, eventCount, idleStallMs);
          done = true;
          if (waitResolve) {
            const r = waitResolve;
            waitResolve = null;
            r();
          }
        }
      }, nextMs);
    };

    const listener = (notif: AcpNotification) => {
      const params = notif.params as unknown as AcpSessionUpdate;
      if (params.sessionId !== sessionId) return;
      const inner = (params.update ?? params) as Record<string, unknown>;
      const updateType = inner.sessionUpdate as string | undefined;
      if (finalUsage) {
        if (updateType === 'usage_update') {
          queue.push(params);
          finalUsage();
        }
        return;
      }
      queue.push(params);
      // F149: Track real events for idle watchdog
      eventCount++;
      lastEventAt = Date.now();
      idleWarningFired = false; // Reset warning on new activity
      // Track tool execution phase for idle watchdog.
      // Gemini CLI sends events in two formats: nested (params.update.sessionUpdate)
      // and flat (params.sessionUpdate) — must handle both, same as acp-event-transformer.
      // Diagnostic: log every event type + raw keys for unclassified events
      if (updateType) {
        log.info({ sessionId, eventCount, updateType, pendingTool }, 'ACP listener: event received');
      } else {
        // Unknown event — dump raw structure to diagnose Gemini CLI payload format
        const rawKeys = Object.keys(params);
        const innerKeys = params.update ? Object.keys(params.update as Record<string, unknown>) : [];
        const method = (notif as unknown as Record<string, unknown>).method;
        log.warn(
          { sessionId, eventCount, method, rawKeys, innerKeys, pendingTool, raw: JSON.stringify(params).slice(0, 500) },
          'ACP listener: unclassified event — no sessionUpdate type',
        );
      }
      if (updateType === 'tool_call' || updateType === 'permission_pending') {
        pendingTool = true;
      } else if (
        pendingTool &&
        updateType !== 'tool_call_update' &&
        updateType !== 'agent_thought_chunk' // Thought chunks during tool execution are normal — don't reset
      ) {
        pendingTool = false; // Real output event → tool execution completed
      }
      scheduleIdleCheck();
      resetBudget(); // Activity-based: any event resets the turn budget
      this.pending.get(promptRequestId)?.refreshTimeout();
      if (waitResolve) {
        const r = waitResolve;
        waitResolve = null;
        r();
      }
    };
    this.notificationListeners.push(listener);

    // F149: Inject capacity signals (stderr 429) into the event queue.
    // This breaks through zero-event stalls where the for-await loop blocks
    // on an empty queue — the signal resolves waitResolve immediately.
    const capacityInjector = (signal: AcpCapacitySignal) => {
      injectSynthetic({
        sessionUpdate: 'provider_capacity_signal',
        message: signal.message,
        timestamp: signal.timestamp,
      });
    };
    this.capacityListeners.add(capacityInjector);

    // #1186 P1: Register cancel callback so cancelSession() settles this stream
    // immediately instead of waiting for the provider or idle watchdog.
    const cancelCb = (queued: boolean) => {
      if (queued) options?.onCancelQueued?.();
      if (done) return;
      // The local stream can settle before the provider acknowledges prompt
      // termination. The pool uses this only for single-flight retirement.
      if (!finalUsage) this.unquiescedSessionIds.add(sessionId);
      log.info({ sessionId, eventCount }, 'Session cancel settled local prompt stream');
      promptError = new AcpSessionCancelledError(sessionId);
      done = true;
      finalUsage?.();
      if (idleTimer) clearTimeout(idleTimer);
      if (budgetTimer) clearTimeout(budgetTimer);
      if (waitResolve) {
        const r = waitResolve;
        waitResolve = null;
        r();
      }
    };
    this.sessionCancelCallbacks.set(sessionId, cancelCb);

    // #1186: Initialize lastEventAt so idle watchdog measures from prompt start for
    // zero-first-event case. When real events arrive, lastEventAt is updated in the listener.
    lastEventAt = Date.now();

    // Start activity-based budget timer — resets on each event from listener
    resetBudget();

    // #1186: Start idle watchdog at prompt start — covers zero-first-event path.
    // Previously only started from the listener (on first real event), leaving zero-event
    // stalls uncovered until the budget timer fired at idleTtlMs + 60s.
    scheduleIdleCheck();

    // Fire prompt request — don't await, we'll drain the queue concurrently.
    // The request timeout is a last-resort inactivity window that is wider than
    // the activity budget and rearmed by the listener on every real event.
    // #1186 P1: Pre-generate the request ID so cancelSession() can settle the pending
    // entry. Without this, the sendRequest promise stays alive after generator exit,
    // leaving a stale entry in `pending` that blocks safe non-multiplexed reuse.
    this.sessionPromptPendingIds.set(sessionId, promptRequestId);
    this.sendRequest(ACP_METHODS.sessionPrompt, { sessionId, prompt }, requestCeilingMs, promptRequestId)
      .then((resp) => {
        const result = resp.result as unknown as AcpPromptResult & { usage?: Record<string, unknown> };
        stopReason = result.stopReason;
        if (!done && result.usage && options?.onTerminalUsage) {
          const fields = [
            'inputTokens',
            'outputTokens',
            'totalTokens',
            'cachedReadTokens',
            'cachedWriteTokens',
            'lastTurnInputTokens',
          ];
          const usage = Object.fromEntries(
            fields.flatMap((field) => {
              const value = result.usage?.[field];
              return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? [[field, value]] : [];
            }),
          );
          if (Object.keys(usage).length) options.onTerminalUsage(usage);
        }
        if (!done && this.config.waitForFinalUsage && stopReason === 'end_turn') {
          if (idleTimer) clearTimeout(idleTimer);
          if (budgetTimer) clearTimeout(budgetTimer);
          return new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 500);
            finalUsage = () => {
              clearTimeout(timer);
              resolve();
            };
          });
        }
      })
      .catch((err: Error) => {
        // Local termination (idle watchdog, activity budget, or explicit cancel)
        // rejects the pending protocol request as cleanup. Preserve the terminal
        // cause that already settled the stream instead of replacing it with the
        // generic cancellation rejection while queued events are still draining.
        if (done && promptError) return;
        if (err instanceof AcpTimeoutError) this.unquiescedSessionIds.add(sessionId);
        promptError = err;
      })
      .finally(() => {
        done = true;
        if (waitResolve) {
          const r = waitResolve;
          waitResolve = null;
          r();
        }
      });

    try {
      while (true) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        if (done) break;
        await new Promise<void>((r) => {
          waitResolve = r;
        });
      }
      // Drain any remaining events that arrived between done flag and the loop check
      while (queue.length > 0) {
        yield queue.shift()!;
      }
      if (promptError) throw promptError;
      if (this.config.antigravityDiagnostics) {
        // stdout/stderr use distinct pipes. Drain ready diagnostics emitted by
        // this provider before accepting its otherwise-successful RPC result.
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (this.failedProviderSessions.has(sessionId))
          throw new AcpProtocolError(-32000, 'AGY ACP provider execution failed (session-scoped stderr diagnostic)');
      }
      return stopReason;
    } finally {
      finalUsage?.();
      if (idleTimer) clearTimeout(idleTimer);
      if (budgetTimer) clearTimeout(budgetTimer);
      this.sessionCancelCallbacks.delete(sessionId);
      this.sessionPromptPendingIds.delete(sessionId);
      this.failedProviderSessions.delete(sessionId);
      this.capacityListeners.delete(capacityInjector);
      const idx = this.notificationListeners.indexOf(listener);
      if (idx >= 0) this.notificationListeners.splice(idx, 1);
    }
  }

  /**
   * Send session/cancel notification (fire-and-forget, no response expected).
   *
   * #1186 P1: Also settles the local prompt stream via the registered cancel
   * callback so the pending .next() resolves immediately. Without this, the
   * generator stays suspended until the provider cooperates or the idle watchdog
   * fires — leaving the lease pinned for the full TTL. The callback also marks
   * the carrier unsafe for single-flight reuse; the pool retires non-multiplexed
   * clients while leaving multiplexed clients available to unrelated sessions.
   */
  cancelSession(sessionId: string, onlyActivePrompt = false): boolean {
    const promptReqId = this.sessionPromptPendingIds.get(sessionId);
    const cb = this.sessionCancelCallbacks.get(sessionId);
    if (onlyActivePrompt && !cb) return false;
    this.setSessionPermissionHandler(sessionId, (_request, respond) => respond({ cancelled: true }));
    const queued = this.connection?.isWritable() === true;

    if (queued) {
      const msg = { jsonrpc: '2.0', method: ACP_METHODS.sessionCancel, params: { sessionId } };
      this.connection?.write(`${JSON.stringify(msg)}\n`);
      log.info('Sent session/cancel for %s', sessionId);
    }
    // Settle the local prompt stream immediately
    if (cb) {
      this.sessionCancelCallbacks.delete(sessionId);
      cb(queued);
    }
    // #1186 P1: Settle the pending sendRequest promise for this session's prompt.
    // The cancel callback above exits the generator, which releases the lease.
    // But without settling the underlying request, the sendRequest promise stays
    // alive with its request timer, leaving a stale entry in `pending`. For a non-
    // multiplexed process that remains alive after lease release, the stale entry
    // would retain its timer and could consume a late response. Rejecting here
    // clears local bookkeeping; the pool separately retires non-multiplexed
    // carriers because local cleanup does not prove upstream quiescence.
    if (promptReqId) {
      const entry = this.pending.get(promptReqId);
      if (entry) {
        this.pending.delete(promptReqId);
        entry.reject(new AcpSessionCancelledError(sessionId));
      }
      this.sessionPromptPendingIds.delete(sessionId);
    }
    return queued;
  }

  close(): Promise<void> {
    this.closing ??= this.closeOwnedProcess();
    return this.closing;
  }

  private async closeOwnedProcess(): Promise<void> {
    this.liveSessions.clear();
    this.closed = true;
    this.turnBridgeListeners.clear();
    this.turnBridgeCapability = null;

    this.rl?.close();
    this.rejectAllPending(new Error('ACP client closed'));
    if (this.connect && !this.providerHost) {
      if (this.connection?.pid !== undefined && !this.exited)
        await this.connection.shutdown(
          this.config.stdinShutdownGraceMs ?? ACP_CHILD_SHUTDOWN_GRACE_MS,
          this.config.stdinShutdownGraceMs !== undefined,
        );
      return;
    }
    if (!this.providerHost && !this.canConfirmChildExit && this.exited)
      throw new Error('ACP wrapper exited; native retirement is unconfirmed');
    if (!this.providerHost && this.child?.pid !== undefined && !this.exited)
      await shutdownAcpChild(this.child, ACP_CHILD_SHUTDOWN_GRACE_MS, false, this.carrier, this.canConfirmChildExit);
    const stopping = this.releaseStoppedCarrier();
    if (!this.providerHost || !stopping) return stopping;
    const timer = new AbortController();
    try {
      const stopped = await Promise.race([
        stopping.then(() => true),
        delay(PROVIDER_JOB_CLOSE_WAIT_MS, false, { signal: timer.signal }),
      ]);
      if (!stopped) throw new AcpProviderJobExitTimeout(stopping, this.pid, this.providerStopPendingReason);
    } finally {
      timer.abort();
    }
  }

  private releaseStoppedCarrier(): Promise<void> | undefined {
    if (!this.carrierLease && !this.providerHost) return;
    if (!this.providerHost && !this.canConfirmChildExit && this.child?.pid !== undefined) return;
    this.releasingCarrierLease ??= (async () => {
      // A failed preparation never launches a provider. Otherwise the Job owns the entire tree.
      const host = await this.providerHost?.catch(() => undefined);
      if (host) {
        let evidence = await host.close().catch(() => undefined);
        // A pending or inconclusive observation is never proof, including a transient query error.
        while (evidence?.verdict !== 'absent') {
          this.providerStopPendingReason = evidence?.reason ?? 'job_query_failed';
          await delay(300, undefined, { ref: false });
          evidence = await host.close().catch(() => undefined);
        }
      }
      const release = await this.carrierLease?.catch(() => undefined);
      await release?.();
      if (host) {
        this.providerTreeStopped = true;
        try {
          clearWindowsJobOwner(host.job.path);
        } catch (err) {
          log.warn({ err, childPid: this.pid }, 'Could not clear retired ACP provider Job record');
        }
      }
    })();
    return this.releasingCarrierLease;
  }

  ownsShutdownTimeout(error: AcpChildExitTimeout): boolean {
    return error instanceof AcpProviderJobExitTimeout
      ? this.releasingCarrierLease !== undefined && error.lateExit === this.releasingCarrierLease
      : error.belongsTo(this.child);
  }

  get pid(): number | undefined {
    return this.connection?.pid;
  }

  get isAlive(): boolean {
    return Boolean(this.connection && !this.connection.isKilled() && !this.closed && !this.exited);
  }

  /**
   * True after native exit evidence, including Job retirement for a Windows provider host.
   * Transport errors can make `isAlive` false before the provider stops.
   */
  get hasExited(): boolean {
    return this.providerHost ? this.providerTreeStopped : this.canConfirmChildExit && this.exited;
  }

  /** True when the latest prompt received a final RPC response, including a provider error. */
  hasPromptFinalResponse(sessionId: string): boolean {
    return this.promptFinalResponses.has(sessionId);
  }

  /**
   * #1203: False when the bootstrap cwd was deleted after spawn (e.g. by an
   * external cleaner emptying the shared /tmp bootstrap root) — including the
   * delete→recreate case where the path exists again but the child still holds
   * the dead inode, so getcwd() keeps failing. The pool retires cwd-less
   * processes and cold-starts fresh ones (initialize re-creates the cwd).
   */
  get isCwdIntact(): boolean {
    return this.cwdIdentityTracker.isIntact;
  }

  get isSafeForSingleFlightReuse(): boolean {
    return this.unquiescedSessionIds.size === 0;
  }

  get promptCapabilities(): Readonly<AcpPromptCapabilities> | undefined {
    const capabilities = this.negotiatedPromptCapabilities;
    return capabilities ? { ...capabilities } : undefined;
  }

  isSessionSafeForReuse(sessionId: string): boolean {
    return !this.unquiescedSessionIds.has(sessionId);
  }

  /** Register a capacity-signal listener scoped to a prompt's lifetime. */
  onCapacity(fn: (signal: AcpCapacitySignal) => void): void {
    this.capacityListeners.add(fn);
  }

  /** Unregister a capacity-signal listener. */
  offCapacity(fn: (signal: AcpCapacitySignal) => void): void {
    this.capacityListeners.delete(fn);
  }

  /** Number of pending (unresolved) sendRequest entries. Used by tests to verify
   *  cancel settles the underlying prompt request and doesn't leave stale entries. */
  get pendingRequestCount(): number {
    return this.pending.size;
  }

  /** Most recent capacity signal observed on this client (provider-level, not per-invoke). */
  get recentCapacitySignal(): AcpCapacitySignal | null {
    return this._recentCapacitySignal;
  }

  /** Clear capacity signal after a successful prompt — provider has recovered. */
  clearRecentCapacitySignal(): void {
    this._recentCapacitySignal = null;
  }

  // ── MCP Capability Filtering ─────────────────────────────────

  /**
   * Filter MCP servers to only those compatible with the client's capabilities.
   *
   * Per the ACP spec (agentclientprotocol.com/protocol/v1/initialization):
   *   - stdio is MANDATORY — all ACP agents MUST support it; not listed in mcpCapabilities
   *   - mcpCapabilities only advertises OPTIONAL transports: { http?: boolean; sse?: boolean }
   *
   * Transport detection:
   *   - Has `type: 'http'` → needs mcpCapabilities.http === true
   *   - Has `type: 'sse'`  → needs mcpCapabilities.sse === true
   *   - Has `command` (no type) → stdio; always passes (mandatory per ACP spec)
   *
   * If initResult is unavailable, all servers pass through (permissive fallback).
   */
  private filterMcpByCapabilities(servers: AcpMcpServer[]): AcpMcpServer[] {
    const caps = this.initResult?.agentCapabilities?.mcpCapabilities;
    if (!caps) return servers; // no capability info → pass all (backward compat)

    return servers.filter((s) => {
      if ('type' in s) {
        if (s.type === 'http') return caps.http === true;
        if (s.type === 'sse') return caps.sse === true;
        return false; // unknown type
      }
      // Stdio server (has command, no type field) — mandatory per ACP spec, always pass
      return true;
    });
  }

  // ── Internal ─────────────────────────────────────────────────

  private startReading(): void {
    if (!this.connection?.stdout) throw new Error('ACP process has no stdout');
    this.rl = createInterface({ input: this.connection.stdout });

    this.rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        log.warn('ACP stdout non-JSON: %s', this.wireRedactor.text(trimmed).slice(0, 120));
        return;
      }

      // #712: id can be 0 (Kimi CLI uses numeric ids starting at 0).
      // `0` is falsy in JS, so use explicit null check instead of truthiness.
      const id = msg.id as string | number | undefined;
      const hasId = id !== undefined && id !== null;
      const idStr = hasId ? String(id) : undefined;
      const method = msg.method as string | undefined;

      // The private extension is transport metadata, never a prompt event.
      // Route it before the prompt queue so it cannot clear pendingTool or
      // reset the idle watchdog as if it were model activity.
      if (method?.startsWith('_clowder/')) {
        const event = parseDshTurnBridgeEvent(msg.params);
        if (event) {
          for (const listener of this.turnBridgeListeners) {
            try {
              listener(event);
            } catch (error) {
              // A Host binding can explicitly reject this turn (for example an
              // owner mismatch). Keep the readline/RPC channel alive while the
              // remaining listeners still receive this same event.
              log.warn(
                {
                  sessionId: event.sessionId,
                  type: event.type,
                  error: error instanceof Error ? error.message : String(error),
                },
                'ACP turn bridge listener failed',
              );
            }
          }
        }
        return;
      }

      if (hasId && idStr && this.pending.has(idStr) && !method) {
        // Response to one of our requests
        const { resolve } = this.pending.get(idStr)!;
        this.pending.delete(idStr);
        const response = msg as unknown as AcpResponse;
        resolve(response.error ? { ...response, error: this.wireRedactor.error(response.error) } : response);
      } else if (method && hasId) {
        // Request from agent (permission, fs, terminal) — needs our response.
        // Checked before notifications so id:0 (Kimi) is not misrouted.
        this.handleAgentRequest(msg as unknown as AcpAgentRequest);
      } else if (method && !hasId) {
        if (method === ACP_METHODS.requestPermission) {
          // Gemini CLI sends request_permission as notification (no id) when not in yolo mode.
          // Respond with the same permission policy and a synthetic id (Gemini may ignore it).
          // Also notify stream listeners so idle watchdog suppresses stall during permission wait.
          const permParams = msg.params as Record<string, unknown>;
          log.info(
            { method, sessionId: permParams.sessionId },
            'ACP: permission notification (no id) — apply policy and suppress stall',
          );
          this.handleAgentRequest({ ...msg, id: `synth-perm-${Date.now()}` } as unknown as AcpAgentRequest);
          // Inject synthetic event into stream so promptStream sets pendingTool=true
          for (const listener of this.notificationListeners) {
            listener({
              jsonrpc: '2.0',
              method: ACP_METHODS.sessionUpdate,
              params: { sessionId: permParams.sessionId, sessionUpdate: 'permission_pending' },
            } as unknown as AcpNotification);
          }
        } else {
          const notification = msg as unknown as AcpNotification;
          if (method === ACP_METHODS.sessionUpdate) {
            const params = this.wireRedactor.redact(notification.params);
            if (!params) return;
            notification.params = { ...params, sessionId: notification.params.sessionId };
            const sessionId = notification.params.sessionId;
            const update = params.update as Record<string, unknown> | undefined;
            if (
              this.config.onSessionCommands &&
              typeof sessionId === 'string' &&
              update?.sessionUpdate === 'available_commands_update' &&
              Array.isArray(update.availableCommands)
            ) {
              this.config.onSessionCommands(
                sessionId,
                update.availableCommands.flatMap((command: { name?: unknown } | null) =>
                  typeof command?.name === 'string' ? [command.name] : [],
                ),
              );
            }
          }
          this.liveSessions.notify(notification.params);
          for (const listener of this.notificationListeners) {
            listener(notification);
          }
        }
      }
    });
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 60_000,
    /** Pre-generated request ID — used by promptStream to enable cancel-time settlement. */
    preGeneratedId?: string,
    /** Capability probes are expected to be rejected by ordinary ACP agents. */
    quiet = false,
  ): Promise<AcpResponse> {
    const child = this.connection;
    if (!child?.isWritable()) {
      return Promise.reject(new Error('ACP process stdin not writable'));
    }

    const id = preGeneratedId ?? randomUUID();
    const msg = { jsonrpc: '2.0', method, id, params };
    const payload = JSON.stringify(msg);
    log.info(
      { method, id, timeoutMs, pid: child.pid, payloadBytes: payload.length },
      'ACP sendRequest: writing to stdin',
    );

    return new Promise<AcpResponse>((resolve, reject) => {
      const sentAt = Date.now();
      let timeoutStartedAt = sentAt;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const armTimeout = () => {
        if (timer) clearTimeout(timer);
        if (timeoutMs <= 0) return;
        timeoutStartedAt = Date.now();
        timer = setTimeout(() => {
          this.pending.delete(id);
          if (!quiet) {
            log.error(
              {
                method,
                id,
                timeoutMs,
                pid: child.pid,
                elapsedMs: Date.now() - sentAt,
                inactiveMs: Date.now() - timeoutStartedAt,
                exited: this.exited,
              },
              'ACP sendRequest: TIMEOUT — no response from agent process',
            );
          }
          // For prompt timeouts, send session/cancel to stop the agent's internal retry loop
          if (method === ACP_METHODS.sessionPrompt && params.sessionId) {
            this.cancelSession(params.sessionId as string);
          }
          reject(new AcpTimeoutError(method, timeoutMs));
        }, timeoutMs);
      };

      const pendingRequest: PendingAcpRequest = {
        resolve: (resp) => {
          if (timer) clearTimeout(timer);
          log.info(
            { method, id, durationMs: Date.now() - sentAt, hasError: !!resp.error },
            'ACP sendRequest: response received',
          );
          if (method === ACP_METHODS.sessionPrompt && typeof params.sessionId === 'string') {
            // A provider error response is still this prompt's final RPC response: the provider
            // finished the turn. Local cancel/timeout/early stream close never reaches this branch.
            this.promptFinalResponses.add(params.sessionId);
          }
          if (resp.error) {
            reject(new AcpProtocolError(resp.error.code, resp.error.message, resp.error.data));
          } else {
            resolve(resp);
          }
        },
        reject: (err) => {
          if (timer) clearTimeout(timer);
          if (!quiet) {
            if (err instanceof AcpSessionCancelledError) {
              log.info({ method, id, durationMs: Date.now() - sentAt, code: err.code }, 'ACP sendRequest: cancelled');
            } else {
              log.error(
                { method, id, durationMs: Date.now() - sentAt, error: err.message },
                'ACP sendRequest: rejected',
              );
            }
          }
          reject(err);
        },
        refreshTimeout: armTimeout,
      };
      this.pending.set(id, pendingRequest);
      armTimeout();
      child.write(`${payload}\n`);
    });
  }

  private handleAgentRequest(req: AcpAgentRequest): void {
    if (req.method === ACP_METHODS.requestPermission) {
      const sessionId = typeof req.params.sessionId === 'string' ? req.params.sessionId : '';
      const handler = this.sessionPermissionHandlers.get(sessionId);
      void respondToAcpPermission({
        request: req,
        handler: handler ?? this.config.permissionHandler,
        defaultDecision: this.config.defaultPermissionDecision,
        write: (response) => {
          // A pending approval cannot outlive the session handler that received it.
          const currentResponse =
            this.sessionPermissionHandlers.get(sessionId) === handler
              ? response
              : { jsonrpc: '2.0', id: req.id, result: { outcome: { outcome: 'cancelled' } } };
          this.connection?.write(`${JSON.stringify(currentResponse)}\n`);
        },
      }).catch((error: unknown) => log.warn({ error }, 'ACP permission response failed'));
    } else {
      // Unknown agent request — respond with method not found
      log.warn('Unhandled agent request: %s', req.method);
      const response = {
        jsonrpc: '2.0' as const,
        id: req.id,
        error: { code: -32601, message: `Client does not handle ${req.method}` },
      };
      this.connection?.write(JSON.stringify(response) + '\n');
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, { reject }] of this.pending) {
      reject(error);
      this.pending.delete(id);
    }
  }
}
