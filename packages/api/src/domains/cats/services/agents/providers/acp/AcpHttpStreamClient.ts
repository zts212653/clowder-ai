/**
 * AcpHttpStreamClient — HTTP streaming transport for ACP agent processes.
 *
 * F161 Phase C: Spawn a child process that starts an HTTP ACP server (e.g.
 * `opencode acp --port 0`), discover the port from stdout, then communicate
 * via HTTP POST with NDJSON streaming responses.
 *
 * Same public API as AcpClient (stdio) so AcpProcessPool / AcpAgentService
 * work with either transport transparently.
 *
 * Key differences from stdio:
 *   - Process stdout is scanned for port discovery, not used for protocol messages
 *   - JSON-RPC requests go via HTTP POST to http://localhost:<port>/
 *   - Streaming responses (session/prompt) return NDJSON lines
 *   - session/cancel is a fire-and-forget HTTP POST
 */

import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { request as nodeHttpRequest } from 'node:http';
import { dirname, isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';

import { createModuleLogger } from '../../../../../../infrastructure/logger.js';
import { resolveCliCommandOrBare } from '../../../../../../utils/cli-resolve.js';
import { buildChildEnv } from '../../../../../../utils/cli-spawn.js';
import { resolveWindowsSpawnPlan } from '../../../../../../utils/cli-spawn-win.js';
import { buildUnixSupervisedSpawnPlan } from '../../../../../../utils/cli-supervised-process.js';
import {
  type AcpCapacitySignal,
  type AcpClientConfig,
  type AcpPermissionHandler,
  AcpProtocolError,
  AcpSessionCancelledError,
  AcpStreamIdleError,
  AcpTimeoutError,
  buildAcpSpawnLogFields,
} from './AcpClient.js';
import { AcpCwdIdentityTracker } from './acp-cwd-identity.js';
import {
  type AcpPromptInput,
  type AcpPromptStreamOptions,
  requireAcpPromptBody,
  toAcpPromptContent,
} from './acp-prompt-content.js';
import { AcpSessionBindingError, ActiveSessionCache } from './active-session-cache.js';
import { shutdownAcpChild } from './lifecycle/acp-child-shutdown.js';
import { observeAcpStderr } from './lifecycle/acp-stderr.js';
import { createAcpWireRedactor } from './lifecycle/acp-wire-redaction.js';
import { respondToAcpPermission } from './permissions/acp-permission-response.js';
import type {
  AcpAgentRequest,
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

const log = createModuleLogger('acp-http-client');

const IS_WINDOWS = process.platform === 'win32';
const KILL_GRACE_MS = 3_000;
const PORT_DISCOVERY_TIMEOUT_MS = 30_000;

/** Regex to discover the HTTP port from process stdout.
 *  Matches common patterns: "Listening on port 12345", "port: 12345", '{"port":12345}' */
const PORT_RE = /(?:port[:\s]+|"port"\s*:\s*)(\d{4,5})/i;

// ─── HTTP streaming client config ────────────────────────────

export interface AcpHttpStreamClientConfig extends AcpClientConfig {
  /** Port discovery timeout (ms). Default 30s. */
  portDiscoveryTimeoutMs?: number;
}

interface AgentResponseOptions {
  responseTimeoutMs?: number;
  signal?: AbortSignal;
}

// ─── Client ──────────────────────────────────────────────────

export class AcpHttpStreamClient {
  private readonly liveSessions = new ActiveSessionCache();
  private readonly sessionPermissionHandlers = new Map<string, AcpPermissionHandler>();
  private child: ChildProcess | null = null;
  private closed = false;
  private closing?: Promise<void>;
  private exited = false;
  /** Sessions whose local prompt ended before provider completion was acknowledged. */
  private readonly unquiescedSessionIds = new Set<string>();
  /** Sessions whose latest prompt received its final RPC response, success or provider error. */
  private readonly promptFinalResponses = new Set<string>();
  private port: number | null = null;
  private baseUrl = '';
  private initResult: AcpInitializeResult | null = null;
  private negotiatedPromptCapabilities?: Readonly<AcpPromptCapabilities>;
  private readonly capacityListeners = new Set<(signal: AcpCapacitySignal) => void>();
  /** #1186 P1: Per-session cancel callbacks — settles the local prompt stream on cancel. */
  private readonly sessionCancelCallbacks = new Map<string, () => void>();
  private _recentCapacitySignal: AcpCapacitySignal | null = null;
  /** #1203: Directory identity captured at spawn. */
  private readonly cwdIdentityTracker: AcpCwdIdentityTracker;
  private readonly wireRedactor: ReturnType<typeof createAcpWireRedactor>;

  constructor(private readonly config: AcpHttpStreamClientConfig) {
    this.cwdIdentityTracker = new AcpCwdIdentityTracker(this.config.cwd);
    this.wireRedactor = createAcpWireRedactor({ ...process.env, ...config.preparedEnv, ...config.env });
  }

  setSessionPermissionHandler(sessionId: string, handler?: AcpPermissionHandler): void {
    if (handler) this.sessionPermissionHandlers.set(sessionId, handler);
    else this.sessionPermissionHandlers.delete(sessionId);
  }

  // ── Lifecycle ────────────────────────────────────────────────

  async initialize(): Promise<AcpInitializeResult> {
    this.liveSessions.clear();
    this.sessionPermissionHandlers.clear();
    // Phase 1: spawn the process
    const doSpawn = this.config.spawnFn ?? nodeSpawn;
    const selectedSpawn = this.config.preparedSpawn ?? {
      command: resolveCliCommandOrBare(this.config.command),
      args: this.config.args,
    };
    let { command } = selectedSpawn;
    let args = [...selectedSpawn.args];
    const childEnv = this.config.preparedEnv
      ? { ...this.config.preparedEnv }
      : buildChildEnv(this.config.env, { workingDirectory: this.config.cwd });
    if (!IS_WINDOWS && isAbsolute(command)) {
      const binDir = dirname(command);
      childEnv.PATH = childEnv.PATH ? `${binDir}:${childEnv.PATH}` : binDir;
    }
    // #712: Re-create bootstrap CWD if cleaned up by OS temp-dir rotation or agent exit.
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
      command = spawnPlan.command;
      args = spawnPlan.args;
      Object.assign(childEnv, spawnPlan.env);
      if (spawnPlan.shell !== undefined) spawnOpts.shell = spawnPlan.shell;
    }

    const providerCommand = command;
    const providerArgs = args;
    if (!IS_WINDOWS && !this.config.spawnFn) {
      const supervised = buildUnixSupervisedSpawnPlan(command, args, {
        env: childEnv,
        killGraceMs: Math.max(250, KILL_GRACE_MS - 1_000),
      });
      command = supervised.command;
      args = supervised.args;
      spawnOpts.env = supervised.env;
    }

    if (IS_WINDOWS && !this.config.spawnFn) this.config.verifyBootstrapCwd?.(command, args, childEnv);
    this.cwdIdentityTracker.capture();
    this.child = doSpawn(command, args, spawnOpts) as ChildProcess;

    observeAcpStderr(this.child.stderr, childEnv, (text, capacity) => {
      log.warn({ pid: this.child?.pid }, '[acp-http stderr] %s', text);
      if (capacity) {
        const signal: AcpCapacitySignal = { message: text.slice(0, 300), timestamp: Date.now() };
        this._recentCapacitySignal = signal;
        for (const fn of this.capacityListeners) fn(signal);
      }
    });

    this.child.on('error', (err) => {
      log.error('ACP HTTP process error: %s', err.message);
      this.closed = true;
    });

    this.child.on('exit', (code, signal) => {
      log.info('ACP HTTP process exited: code=%s signal=%s', code, signal);
      this.exited = true;
    });

    log.info(
      buildAcpSpawnLogFields({
        command: providerCommand,
        args: providerArgs,
        cwd: this.config.cwd,
        pid: this.child.pid,
        env: this.config.env,
      }),
      'ACP HTTP: process spawned, discovering port from stdout',
    );

    // Phase 2: discover port from stdout
    this.port = await this.discoverPort();
    this.baseUrl = `http://127.0.0.1:${this.port}`;
    log.info({ port: this.port, pid: this.child.pid }, 'ACP HTTP: port discovered');

    // Phase 3: send initialize via HTTP
    const resp = await this.httpRequest(ACP_METHODS.initialize, { protocolVersion: 1 });
    this.initResult = resp.result as unknown as AcpInitializeResult;
    this.negotiatedPromptCapabilities = Object.freeze({ ...this.initResult.agentCapabilities?.promptCapabilities });
    log.info(
      {
        agentInfo: this.initResult.agentInfo,
        loadSession: this.initResult.agentCapabilities?.loadSession,
        pid: this.child?.pid,
        port: this.port,
      },
      'ACP HTTP: agent ready',
    );
    return this.initResult;
  }

  async newSession(cwd?: string, mcpServers: AcpMcpServer[] = []): Promise<AcpNewSessionResult> {
    const compatible = this.filterMcpByCapabilities(mcpServers);
    const effectiveCwd = cwd ?? this.config.cwd;
    log.info(
      { cwd: effectiveCwd, mcpServerCount: compatible.length, pid: this.child?.pid, port: this.port },
      'ACP HTTP session/new',
    );
    const t0 = Date.now();
    const resp = await this.httpRequest(ACP_METHODS.sessionNew, { cwd: effectiveCwd, mcpServers: compatible });
    log.info({ durationMs: Date.now() - t0, hasResult: !!resp.result }, 'ACP HTTP session/new: response');
    return this.liveSessions.remember(resp.result as unknown as AcpNewSessionResult, effectiveCwd, compatible);
  }

  async loadSession(sessionId: string, cwd?: string, mcpServers: AcpMcpServer[] = []): Promise<AcpNewSessionResult> {
    const compatible = this.filterMcpByCapabilities(mcpServers);
    const effectiveCwd = cwd ?? this.config.cwd;
    log.info(
      { sessionId, cwd: effectiveCwd, mcpServerCount: compatible.length, pid: this.child?.pid, port: this.port },
      'ACP HTTP session/load',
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
    const resp = await this.httpRequest(method, {
      sessionId,
      cwd: effectiveCwd,
      mcpServers: compatible,
    });
    log.info({ sessionId, durationMs: Date.now() - t0, hasResult: !!resp.result }, 'ACP HTTP session/load: response');
    return this.liveSessions.remember(
      {
        ...resp.result,
        sessionId: typeof resp.result?.sessionId === 'string' ? resp.result.sessionId : sessionId,
      } as AcpNewSessionResult,
      effectiveCwd,
      compatible,
    );
  }

  async closeSession(sessionId: string): Promise<void> {
    if (!this.initResult?.agentCapabilities?.sessionCapabilities?.close) return;
    await this.httpRequest(ACP_METHODS.sessionClose, { sessionId });
    this.liveSessions.forget(sessionId);
  }

  async setSessionConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<Record<string, unknown> | undefined> {
    if (!configId.trim()) return;
    const response = await this.httpRequest(ACP_METHODS.sessionSetConfigOption, {
      sessionId,
      configId: configId.trim(),
      value,
    });
    this.liveSessions.update(sessionId, response.result);
    return response.result;
  }

  /**
   * Stream prompt events via HTTP streaming response.
   * Same yield semantics as AcpClient.promptStream.
   */
  async *promptStream(
    sessionId: string,
    input: AcpPromptInput,
    options?: AcpPromptStreamOptions,
  ): AsyncGenerator<AcpSessionUpdate, AcpStopReason> {
    if (this.sessionCancelCallbacks.has(sessionId))
      throw new AcpProtocolError(-32600, 'ACP session already has an active prompt');
    const baseUrl = this.baseUrl;
    const child = this.child;
    if (!baseUrl || !this.isAlive) throw new Error('ACP HTTP process is not ready');
    options?.signal?.throwIfAborted();
    this.promptFinalResponses.delete(sessionId);
    const prompt = toAcpPromptContent(input, this.promptCapabilities);
    const timeoutMs = options?.timeoutMs ?? 900_000;
    const idleWarningMs = options?.idleWarningMs ?? 20_000;
    const idleStallMs = options?.idleStallMs ?? 90_000;

    const id = randomUUID();
    const body = JSON.stringify({
      jsonrpc: '2.0',
      method: ACP_METHODS.sessionPrompt,
      id,
      params: { sessionId, prompt },
    });
    const controller = new AbortController();

    let eventCount = 0;
    let lastEventAt = 0;
    let idleWarningFired = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let budgetTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingTool = false;
    let stopReason: AcpStopReason = 'end_turn';
    let promptError: Error | null = null;
    let done = false;
    let finalResponseReceived = false;

    const queue: AcpSessionUpdate[] = [];
    let waitResolve: (() => void) | null = null;

    /** Wake the consumer loop if it's waiting. Extracted to avoid TS narrowing issues with waitResolve. */
    const wakeConsumer = () => {
      if (waitResolve) {
        const resolve = waitResolve;
        waitResolve = null;
        resolve();
      }
    };

    const resetBudget = () => {
      if (budgetTimer) clearTimeout(budgetTimer);
      if (done || timeoutMs <= 0) return;
      budgetTimer = setTimeout(() => {
        if (done) return;
        log.error({ sessionId, eventCount, timeoutMs }, 'HTTP turn budget exceeded');
        this.cancelSession(sessionId);
        controller.abort();
        promptError = new AcpTimeoutError('session/prompt', timeoutMs);
        done = true;
        wakeConsumer();
      }, timeoutMs);
    };

    const injectSynthetic = (update: Record<string, unknown>) => {
      queue.push({ sessionId, update } as AcpSessionUpdate);
      wakeConsumer();
    };

    const capacityInjector = (signal: AcpCapacitySignal) => {
      injectSynthetic({
        sessionUpdate: 'provider_capacity_signal',
        message: signal.message,
        timestamp: signal.timestamp,
      });
    };

    const failPrompt = (err: unknown) => {
      promptError = err instanceof Error ? err : new Error(String(err));
      done = true;
      wakeConsumer();
      controller.abort();
    };

    const enqueueSessionUpdate = (params: AcpSessionUpdate | Record<string, unknown>) => {
      const safeParams = this.wireRedactor.redact(params);
      if (!safeParams) return;
      const safeUpdate = { ...safeParams, sessionId: params.sessionId };
      this.liveSessions.notify(safeUpdate);
      if (params.sessionId !== sessionId) return;

      queue.push(safeUpdate as AcpSessionUpdate);
      eventCount++;
      lastEventAt = Date.now();
      idleWarningFired = false;

      const inner = (params.update ?? params) as Record<string, unknown>;
      const updateType = inner.sessionUpdate as string | undefined;
      if (updateType === 'tool_call' || updateType === 'permission_pending') {
        pendingTool = true;
      } else if (pendingTool && updateType !== 'tool_call_update' && updateType !== 'agent_thought_chunk') {
        pendingTool = false;
      }
      scheduleIdleCheck();
      resetBudget();
      wakeConsumer();
    };

    const handleAgentRequestFromStream = async (msg: Record<string, unknown>, msgId: string | undefined) => {
      const requestId = msgId ?? `synth-perm-${Date.now()}`;
      const req = { ...msg, id: requestId } as unknown as AcpAgentRequest;
      if (req.method === ACP_METHODS.requestPermission) {
        const params = req.params as Record<string, unknown>;
        enqueueSessionUpdate({ sessionId: params.sessionId, sessionUpdate: 'permission_pending' });
      }
      await this.handleAgentRequest(req, {
        responseTimeoutMs: timeoutMs > 0 ? timeoutMs : undefined,
        signal: controller.signal,
      });
    };

    const isAgentRequest = (method: string | undefined, msgId: string | undefined) =>
      !!method && (!!msgId || method === ACP_METHODS.requestPermission);

    /** #1186: Active from prompt start — covers zero-first-event. */
    const scheduleIdleCheck = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (done || idleStallMs <= 0) return;
      // Cap initial delay at idleStallMs so short TTLs (< idleWarningMs) fire on time
      const nextMs = idleWarningFired ? Math.max(0, idleStallMs - idleWarningMs) : Math.min(idleWarningMs, idleStallMs);
      idleTimer = setTimeout(() => {
        if (done) return;
        const rawIdle = Date.now() - lastEventAt;
        const idleSinceMs = Math.max(rawIdle, idleWarningFired ? idleStallMs : idleWarningMs);
        if (!idleWarningFired) {
          idleWarningFired = true;
          const updateType = pendingTool ? 'stream_tool_wait_warning' : 'stream_idle_warning';
          injectSynthetic({ sessionUpdate: updateType, idleSinceMs, eventCount, timestamp: Date.now() });
          scheduleIdleCheck();
        } else if (!pendingTool) {
          log.error({ sessionId, idleSinceMs, eventCount }, 'HTTP stream idle stall — terminating');
          this.cancelSession(sessionId);
          controller.abort();
          promptError = new AcpStreamIdleError(sessionId, idleSinceMs, eventCount, idleStallMs);
          done = true;
          wakeConsumer();
        } else {
          // #1186: pendingTool — tool execution ceiling follows configured idleStallMs
          // (parity with stdio AcpClient). Previously pendingTool suppressed stall
          // indefinitely, causing sessions to block until the turn budget fired.
          if (idleSinceMs >= idleStallMs) {
            log.error(
              { sessionId, idleSinceMs, eventCount, pendingTool: true, idleStallMs },
              'HTTP stream idle watchdog: tool execution exceeded configured idle TTL — terminating',
            );
            this.cancelSession(sessionId);
            controller.abort();
            promptError = new AcpStreamIdleError(sessionId, idleSinceMs, eventCount, idleStallMs);
            done = true;
            wakeConsumer();
          } else {
            scheduleIdleCheck(); // Reschedule follow-up check
          }
        }
      }, nextMs);
    };

    // Start HTTP streaming request
    this.capacityListeners.add(capacityInjector);

    // #1186 P1: Register cancel callback so cancelSession() settles this stream
    const cancelCb = () => {
      if (done) return;
      // Aborting the local HTTP stream does not prove the provider stopped the
      // prompt. The pool uses this only for single-flight retirement.
      this.unquiescedSessionIds.add(sessionId);
      log.info({ sessionId, eventCount }, 'HTTP cancel settled local prompt stream');
      promptError = new AcpSessionCancelledError(sessionId);
      done = true;
      if (idleTimer) clearTimeout(idleTimer);
      if (budgetTimer) clearTimeout(budgetTimer);
      controller.abort();
      wakeConsumer();
    };
    this.sessionCancelCallbacks.set(sessionId, cancelCb);

    const streamPromise = (async () => {
      try {
        if (options?.beforeSend) await options.beforeSend(requireAcpPromptBody(prompt));
        options?.signal?.throwIfAborted();
        controller.signal.throwIfAborted();
        if (this.baseUrl !== baseUrl || this.child !== child || !this.isAlive)
          throw new Error('ACP HTTP process is not ready');
        lastEventAt = Date.now();
        resetBudget();
        scheduleIdleCheck();
        options?.onSend?.();
        const resp = await fetch(baseUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          signal: controller.signal,
        });
        if (!resp.ok) {
          throw new Error(`ACP HTTP ${resp.status}: ${this.wireRedactor.text(await resp.text())}`);
        }
        if (!resp.body) throw new Error('ACP HTTP: no response body');

        // Read NDJSON lines from streaming response
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
          const { done: streamDone, value } = await reader.read();
          if (streamDone) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? ''; // Keep incomplete line in buffer

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;

            let msg: Record<string, unknown>;
            try {
              msg = JSON.parse(trimmed) as Record<string, unknown>;
            } catch {
              log.warn('ACP HTTP non-JSON line: %s', this.wireRedactor.text(trimmed).slice(0, 120));
              continue;
            }

            // #712: id can be 0 (Kimi CLI uses numeric ids). Use explicit null check.
            const rawMsgId = msg.id as string | number | undefined;
            const msgId = rawMsgId != null ? String(rawMsgId) : undefined;
            const method = msg.method as string | undefined;

            if (msgId === id && !method) {
              // Final response to our prompt request — protocol is done
              finalResponseReceived = true;
              this.promptFinalResponses.add(sessionId);
              const resp = msg as unknown as AcpResponse;
              if (resp.error) {
                const { code, message, data } = this.wireRedactor.error(resp.error);
                promptError = new AcpProtocolError(code, message, data);
              } else {
                const result = resp.result as unknown as AcpPromptResult;
                stopReason = result.stopReason;
              }
              done = true;
              wakeConsumer();
              await reader.cancel();
              return;
            } else if (isAgentRequest(method, msgId)) {
              try {
                await handleAgentRequestFromStream(msg, msgId);
              } catch (err) {
                if (controller.signal.aborted && promptError) return;
                failPrompt(err);
                return;
              }
            } else if (method && !msgId) {
              // Notification (session update)
              const params = (msg as unknown as AcpNotification).params as unknown as AcpSessionUpdate;
              enqueueSessionUpdate(params);
            }
          }
        }

        // Process any remaining buffer
        if (buffer.trim()) {
          try {
            const msg = JSON.parse(buffer.trim()) as Record<string, unknown>;
            // #712: same numeric id treatment as main loop
            const rawBufId = msg.id as string | number | undefined;
            const msgId = rawBufId != null ? String(rawBufId) : undefined;
            const method = msg.method as string | undefined;
            if (msgId === id && !method) {
              finalResponseReceived = true;
              this.promptFinalResponses.add(sessionId);
              const resp = msg as unknown as AcpResponse;
              if (resp.error) {
                const { code, message, data } = this.wireRedactor.error(resp.error);
                promptError = new AcpProtocolError(code, message, data);
              } else {
                const result = resp.result as unknown as AcpPromptResult;
                stopReason = result.stopReason;
              }
            } else if (isAgentRequest(method, msgId)) {
              await handleAgentRequestFromStream(msg, msgId);
            } else if (method && !msgId) {
              const params = (msg as unknown as AcpNotification).params as unknown as AcpSessionUpdate;
              enqueueSessionUpdate(params);
            }
          } catch (err) {
            failPrompt(err);
            return;
          }
        }
        if (!finalResponseReceived && !promptError && !controller.signal.aborted) {
          promptError = new AcpProtocolError(-32000, 'ACP HTTP stream closed before final prompt response');
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          promptError = err instanceof Error ? err : new Error(String(err));
        }
      } finally {
        done = true;
        wakeConsumer();
      }
    })();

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
      while (queue.length > 0) yield queue.shift()!;
      await streamPromise; // Ensure cleanup
      if (promptError) throw promptError;
      if (stopReason === 'end_turn' && finalResponseReceived && !options?.signal?.aborted)
        await options?.onAccepted?.(id);
      return stopReason;
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      if (budgetTimer) clearTimeout(budgetTimer);
      this.sessionCancelCallbacks.delete(sessionId);
      this.capacityListeners.delete(capacityInjector);
    }
  }

  /**
   * #1186 P1: Cancel also settles the local prompt stream so the pending .next()
   * resolves immediately. The callback marks the carrier unsafe for single-flight
   * reuse so the pool retires non-multiplexed clients after lease release.
   */
  cancelSession(sessionId: string): void {
    this.setSessionPermissionHandler(sessionId, (_request, respond) => respond({ cancelled: true }));
    const cb = this.sessionCancelCallbacks.get(sessionId);

    if (this.port && !this.closed && !this.exited) {
      const body = JSON.stringify({ jsonrpc: '2.0', method: ACP_METHODS.sessionCancel, params: { sessionId } });
      fetch(this.baseUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }).catch((err) => {
        log.warn({ sessionId, err: err instanceof Error ? err.message : String(err) }, 'ACP HTTP cancel failed');
      });
      log.info('Sent HTTP session/cancel for %s', sessionId);
    }
    // Settle the local prompt stream immediately
    if (cb) cb();
  }

  close(): Promise<void> {
    this.closing ??= this.closeOwnedProcess();
    return this.closing;
  }

  private async closeOwnedProcess(): Promise<void> {
    this.liveSessions.clear();
    this.sessionPermissionHandlers.clear();
    this.closed = true;
    if (this.child?.pid !== undefined && !this.exited) await shutdownAcpChild(this.child, KILL_GRACE_MS, false);
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }
  get isAlive(): boolean {
    return this.child !== null && !this.child.killed && !this.closed && !this.exited;
  }
  /**
   * True only after the child emitted its own exit event. A transport error sets `closed` and makes
   * `isAlive` false without any native exit, so availability is not stop proof.
   */
  get hasExited(): boolean {
    return this.exited;
  }
  /** True when the latest prompt received a final RPC response, including a provider error. */
  hasPromptFinalResponse(sessionId: string): boolean {
    return this.promptFinalResponses.has(sessionId);
  }
  /**
   * #1203: False when the bootstrap cwd was deleted after spawn — including the
   * delete→recreate case. HTTP-stream carriers also spawn a local child with a
   * local cwd, so they must participate in the same retirement contract as stdio.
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

  onCapacity(fn: (signal: AcpCapacitySignal) => void): void {
    this.capacityListeners.add(fn);
  }
  offCapacity(fn: (signal: AcpCapacitySignal) => void): void {
    this.capacityListeners.delete(fn);
  }
  get recentCapacitySignal(): AcpCapacitySignal | null {
    return this._recentCapacitySignal;
  }
  clearRecentCapacitySignal(): void {
    this._recentCapacitySignal = null;
  }

  // ── MCP capability filtering (same logic as AcpClient) ──────

  private filterMcpByCapabilities(servers: AcpMcpServer[]): AcpMcpServer[] {
    const caps = this.initResult?.agentCapabilities?.mcpCapabilities;
    if (!caps) return servers;
    return servers.filter((s) => {
      if ('type' in s) {
        if (s.type === 'http') return caps.http === true;
        if (s.type === 'sse') return caps.sse === true;
        return false;
      }
      return true;
    });
  }

  // ── Internal ────────────────────────────────────────────────

  private discoverPort(): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      if (!this.child?.stdout) {
        reject(new Error('ACP HTTP: no stdout'));
        return;
      }
      let settled = false;
      const timeoutMs = this.config.portDiscoveryTimeoutMs ?? PORT_DISCOVERY_TIMEOUT_MS;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`ACP HTTP: port discovery timeout after ${timeoutMs}ms`));
      }, timeoutMs);

      const rl = createInterface({ input: this.child.stdout });
      rl.on('line', (line) => {
        const match = PORT_RE.exec(line);
        if (match) {
          if (settled) return;
          settled = true;
          const port = Number(match[1]);
          clearTimeout(timer);
          resolve(port);
        } else {
          // Log non-port stdout lines (could be startup messages)
          log.debug({ pid: this.child?.pid }, '[acp-http stdout] %s', line.slice(0, 200));
        }
      });
      rl.on('close', () => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        reject(new Error('ACP HTTP: stdout closed before port discovered'));
      });
    });
  }

  private async httpRequest(method: string, params: Record<string, unknown>, timeoutMs = 60_000): Promise<AcpResponse> {
    if (!this.port || this.closed || this.exited) {
      throw new Error('ACP HTTP client not connected');
    }

    const id = randomUUID();
    const body = JSON.stringify({ jsonrpc: '2.0', method, id, params });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    log.info({ method, id, timeoutMs, pid: this.child?.pid, port: this.port }, 'ACP HTTP request');
    const t0 = Date.now();

    try {
      const resp = await fetch(this.baseUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: controller.signal,
      });

      if (!resp.ok) {
        const text = await resp.text();
        throw new Error(`ACP HTTP ${resp.status}: ${this.wireRedactor.text(text)}`);
      }

      // For non-streaming requests, response is a single JSON object
      const text = await resp.text();
      const result = JSON.parse(text) as AcpResponse;
      log.info({ method, id, durationMs: Date.now() - t0, hasError: !!result.error }, 'ACP HTTP response');

      if (result.error) {
        const { code, message, data } = this.wireRedactor.error(result.error);
        throw new AcpProtocolError(code, message, data);
      }
      return result;
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof AcpProtocolError) throw err;
      if (controller.signal.aborted) throw new AcpTimeoutError(method, timeoutMs);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private async handleAgentRequest(req: AcpAgentRequest, options: AgentResponseOptions = {}): Promise<void> {
    const responseOptions = {
      timeoutMs: options.responseTimeoutMs,
      signal: options.signal,
      method: req.method,
    };

    if (req.method === ACP_METHODS.requestPermission) {
      const sessionId = typeof req.params.sessionId === 'string' ? req.params.sessionId : '';
      const handler = this.sessionPermissionHandlers.get(sessionId);
      await respondToAcpPermission({
        request: req,
        handler: handler ?? this.config.permissionHandler,
        defaultDecision: this.config.defaultPermissionDecision,
        signal: options.signal,
        write: (response) =>
          this.sendAgentResponse(
            this.sessionPermissionHandlers.get(sessionId) === handler
              ? response
              : { jsonrpc: '2.0', id: req.id, result: { outcome: { outcome: 'cancelled' } } },
            responseOptions,
          ),
      });
      return;
    }

    log.warn('Unhandled ACP HTTP agent request: %s', req.method);
    await this.sendAgentResponse(
      {
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32601, message: `Client does not handle ${req.method}` },
      },
      responseOptions,
    );
  }

  private async sendAgentResponse(
    response: AcpResponse,
    options: { timeoutMs?: number; signal?: AbortSignal; method?: string } = {},
  ): Promise<void> {
    if (!this.port || this.closed || this.exited) {
      throw new Error('ACP HTTP client not connected');
    }

    const timeoutMs = options.timeoutMs ?? 60_000;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
    const body = JSON.stringify(response);

    try {
      await new Promise<void>((resolve, reject) => {
        const req = nodeHttpRequest(
          this.baseUrl,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
              Connection: 'close',
            },
            agent: false,
            signal,
          },
          (resp) => {
            const chunks: Buffer[] = [];
            resp.on('data', (chunk: Buffer | string) => {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            });
            resp.on('end', () => {
              if ((resp.statusCode ?? 0) < 200 || (resp.statusCode ?? 0) >= 300) {
                const detail = this.wireRedactor.text(Buffer.concat(chunks).toString());
                reject(new Error(`ACP HTTP agent response ${resp.statusCode ?? 0}: ${detail}`));
                return;
              }
              resolve();
            });
            resp.on('error', reject);
          },
        );
        req.on('error', reject);
        req.end(body);
      });
    } catch (err) {
      if (timeoutSignal.aborted) {
        throw new AcpTimeoutError(options.method ?? 'agent/response', timeoutMs);
      }
      throw err;
    }
    log.debug({ id: response.id, hasError: !!response.error }, 'ACP HTTP agent response sent');
  }
}
