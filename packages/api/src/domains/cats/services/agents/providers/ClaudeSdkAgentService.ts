import { randomUUID } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import type { Options as ClaudeSdkOptions, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { type CatId, createCatId } from '@cat-cafe/shared';
import { getCatModel } from '../../../../../config/cat-models.js';
import { redactClaudeLaunchToken } from '../../../../../config/claude-token-account.js';
import { createModuleLogger } from '../../../../../infrastructure/logger.js';
import { buildCliDiagnostics } from '../../../../../utils/cli-diagnostics.js';
import { sanitizeCliStderr } from '../../../../../utils/sanitize-cli-stderr.js';
import { CliRawArchive } from '../../session/CliRawArchive.js';
import type {
  AgentClientActiveRunHandle,
  AgentFreshnessCarrierCapability,
  AgentMessage,
  AgentService,
  AgentServiceOptions,
  MessageMetadata,
  ProviderContinuityPreflight,
  ToolExecutionPolicy,
} from '../../types.js';
import { resolveDefaultClaudeMcpServerPath } from './ClaudeAgentService.js';
import { captureClaudeMcpConfig } from './claude-mcp-config.js';
import { extractClaudeUsage, transformClaudeEvent } from './claude-ndjson-parser.js';
import { captureClaudeMemberOptions } from './claude-scoped-native.js';
import { sdkCompactionHooks } from './claude-sdk-compaction-hooks.js';
import {
  type ClaudeContinuityObservation,
  claudeContinuitySeamEligible,
  observeClaudeContinuity,
  replayClaudeFrames,
} from './claude-sdk-continuity.js';
import { prepareClaudeSdkLaunch } from './claude-sdk-launch.js';
import { assertClaudeSdkSendCurrent, loadClaudeSdkQuery } from './claude-sdk-query.js';
import { type ClaudeSdkRuntime, captureClaudeSdkRuntime } from './claude-sdk-runtime.js';
import { withActiveRunControlDeadline } from './claude-sdk-runtime-helpers.js';
import { ClaudeSdkTurnInputState, createSdkUserMessage } from './claude-sdk-turn-input-state.js';
import { type RawArchiveSink, sanitizeRawEvent } from './codex-audit-hooks.js';
import { appendLocalImagePathHints } from './image-cli-bridge.js';
import { compileL0ViaSubprocess } from './l0-compiler.js';
import { captureWatcherOptions } from './watcher-invocation-options.js';

const log = createModuleLogger('claude-sdk-agent');

export type ClaudeSdkQueryFn = (params: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: ClaudeSdkOptions;
}) => AsyncIterable<unknown> & {
  close(): void;
  interrupt?(): Promise<unknown>;
  /** SDK initialize response: stdin-independent, after any SessionStart announcement. */
  initializationResult?(): Promise<unknown>;
};
interface ClaudeSdkAgentServiceOptions {
  catId?: CatId;
  model?: string;
  mcpServerPath?: string;
  l0CompilerFn?: typeof compileL0ViaSubprocess;
  queryFn?: ClaudeSdkQueryFn;
  runtimeResolver?: (signal?: AbortSignal) => ClaudeSdkRuntime | Promise<ClaudeSdkRuntime>;
  rawArchive?: RawArchiveSink;
  activeRunControlTimeoutMs?: number;
}

const DEFAULT_ACTIVE_RUN_CONTROL_TIMEOUT_MS = 15_000;
const MAX_SDK_STDERR_CHARS = 4_000;

/** SDK send correlation and model consumption have different contracts. */
function consumedClientInputIds(raw: Record<string, unknown>): readonly unknown[] {
  if (raw.parent_tool_use_id) return [];
  switch (raw.type) {
    case 'assistant':
      // Synthetic API-error assistants also echo the triggering send UUID.
      if (raw.error !== undefined) return [];
      break;
    case 'stream_event': {
      const event = raw.event as { type?: unknown } | null | undefined;
      if (!event || typeof event !== 'object' || typeof event.type !== 'string' || event.type === 'ping') return [];
      break;
    }
    case 'result':
      // The consumed list is absent on failed delivery/zeroed results. A single
      // result UUID is only a join key; num_turns and eventual success are not proof.
      if (raw.local_command !== undefined) return [];
      return Array.isArray(raw.user_message_uuids) ? raw.user_message_uuids : [];
    default:
      return [];
  }
  // Older main-query reply frames have the documented single-UUID form.
  return Array.isArray(raw.user_message_uuids) ? raw.user_message_uuids : [raw.user_message_uuid];
}

/**
 * Claude's official Agent SDK carrier. Unlike `claude -p`, the SDK exposes a
 * streaming input channel and an explicit interrupt operation, so Append and
 * Steer are delivered to the exact active query without involving MCP tools.
 */
export class ClaudeSdkAgentService implements AgentService {
  readonly catId: CatId;
  readonly _carrierTier = 'agent_sdk';
  private readonly model: string;
  private readonly mcpServerPath: string | undefined;
  private readonly l0CompilerFn: typeof compileL0ViaSubprocess;
  private readonly queryFn: ClaudeSdkQueryFn | undefined;
  private readonly runtimeResolver: NonNullable<ClaudeSdkAgentServiceOptions['runtimeResolver']>;
  private readonly rawArchive: RawArchiveSink;
  private readonly activeRunControlTimeoutMs: number;

  constructor(options?: ClaudeSdkAgentServiceOptions) {
    this.catId = options?.catId ?? createCatId('opus');
    this.model = options?.model ?? getCatModel(this.catId as string);
    this.l0CompilerFn = options?.l0CompilerFn ?? compileL0ViaSubprocess;
    this.queryFn = options?.queryFn;
    this.runtimeResolver = options?.runtimeResolver ?? ((signal) => captureClaudeSdkRuntime('claude', signal));
    this.rawArchive = options?.rawArchive ?? new CliRawArchive();
    this.activeRunControlTimeoutMs = options?.activeRunControlTimeoutMs ?? DEFAULT_ACTIVE_RUN_CONTROL_TIMEOUT_MS;
    const configuredPath = options?.mcpServerPath ?? process.env.CAT_CAFE_MCP_SERVER_PATH;
    this.mcpServerPath =
      configuredPath === ''
        ? undefined
        : configuredPath
          ? isAbsolute(configuredPath)
            ? configuredPath
            : resolve(process.cwd(), configuredPath)
          : resolveDefaultClaudeMcpServerPath();
  }

  injectsL0Natively(): boolean {
    return true;
  }

  async captureInvocationOptions(input: Parameters<NonNullable<AgentService['captureInvocationOptions']>>[0]) {
    const claudeSdkRuntime = await this.runtimeResolver(input.signal);
    if (input.toolExecutionPolicy?.mode === 'plugin_native' && input.toolExecutionPolicy.memberSession)
      return { claudeSdkRuntime };
    return {
      claudeSdkRuntime,
      ...(await captureClaudeMcpConfig({ ...input, catId: this.catId, mcpServerPath: this.mcpServerPath })),
    };
  }

  supportsToolExecutionPolicy(policy: ToolExecutionPolicy): boolean {
    return (
      policy.mode === 'read_only' ||
      policy.mode === 'watcher_panel' ||
      (policy.mode === 'plugin_native' && Boolean(policy.memberSession))
    );
  }

  watcherMemberCapability(): import('@cat-cafe/shared').WatcherMemberCapability {
    return { supported: true, context: 'ordinary', readOnly: 'tools' };
  }

  freshnessCarrierCapability(): AgentFreshnessCarrierCapability {
    return {
      provider: 'anthropic',
      carrier: 'claude_agent_sdk',
      deliverySemantics: 'queued_internal_turn',
      activeInvocationGuidance: 'supported',
    };
  }
  contextCapability(): import('../../types.js').AgentContextCapability {
    return {
      provider: 'anthropic',
      carrier: 'agent_sdk',
      reportsRuntimeWindow: true,
      authoritativeUsage: true,
      usageTelemetry: 'available',
      nativeWindowControl: false,
      nativeCompressionControl: false,
      observesCompression: true,
      reason: 'Claude Agent SDK streams native usage and compact-boundary events',
    };
  }

  invoke(prompt: string, options?: AgentServiceOptions): AsyncIterable<AgentMessage> {
    return this.run(prompt, options);
  }

  /**
   * F296: hold the first prompt until the provider has announced, via
   * `SessionStart:startup|resume`, which session it actually loaded, or the SDK
   * initialize response passed without it. `settle` then builds the only bytes
   * this query will ever send. Entries that cannot observe authoritative
   * compaction (or must keep hooks disabled) settle cold before launch and run
   * the ordinary path. See claude-sdk-continuity.ts for the probe facts.
   */
  invokeWithContinuityPreflight(
    preflight: ProviderContinuityPreflight,
    options?: AgentServiceOptions,
  ): AsyncIterable<AgentMessage> {
    return this.run(preflight, options);
  }

  private async *run(
    source: string | ProviderContinuityPreflight,
    options?: AgentServiceOptions,
  ): AsyncIterable<AgentMessage> {
    const member = captureClaudeMemberOptions(options);
    options = member ?? captureWatcherOptions(options) ?? options;
    const seam = typeof source !== 'string' && claudeContinuitySeamEligible(options) ? source : undefined;
    const abortController = new AbortController();
    const turnInputs = new ClaudeSdkTurnInputState();
    const inputReadCallbacks = new Map<string, () => Promise<void>>();
    const inputReadInFlight = new Set<string>();
    const initialMessageId = randomUUID();
    let resolveInitialInputRead!: (at: number) => void;
    const initialInputRead = new Promise<number>((resolve) => {
      resolveInitialInputRead = resolve;
    });
    if (options?.activeRunDispatch) {
      inputReadCallbacks.set(initialMessageId, async () => resolveInitialInputRead(Date.now()));
    }
    const abort = () => {
      abortController.abort(options?.signal?.reason);
      turnInputs.close();
    };
    options?.signal?.addEventListener('abort', abort, { once: true });
    if (options?.signal?.aborted) abort();

    let stderrBuffer = '';
    let activeSessionId = options?.sessionId ?? '';
    const metadata: MessageMetadata = { provider: 'anthropic', model: this.model };
    const streamState = {
      currentMessageId: undefined as string | undefined,
      partialTextMessageIds: new Set<string>(),
      lastTurnInputTokens: undefined as number | undefined,
      thinkingBuffer: '',
    };
    let query: ReturnType<ClaudeSdkQueryFn> | undefined;
    let terminal = false;
    let failed = false;
    let lastTransientError: string | undefined;
    let archiveWrites = Promise.resolve();
    const archive = (event: unknown) => {
      if (!options?.invocationId) return;
      const invocationId = options.invocationId;
      archiveWrites = archiveWrites
        .then(() => this.rawArchive.append(invocationId, sanitizeRawEvent(event)))
        .catch((err) => log.warn({ err }, 'SDK raw archive failed'));
    };
    let releaseDispatch: (() => void) | undefined;
    let dispatcherRegistered = false;

    const registerDispatcher = () => {
      if (dispatcherRegistered || !options?.activeRunDispatch || !options.invocationId || !activeSessionId) return;
      dispatcherRegistered = true;
      const invocationId = options.activeRunDispatch.invocationId;
      const handle: AgentClientActiveRunHandle = {
        provider: 'anthropic',
        carrier: 'claude_agent_sdk',
        threadId: activeSessionId,
        turnId: initialMessageId,
      };
      const release = options.activeRunDispatch.register({
        invocationId,
        capabilities: { append: true, steer: true, inputReadReceipt: true },
        initialInputRead,
        handle,
        dispatch: async (dispatchInput, dispatchOptions) => {
          if (dispatchOptions.expectedInvocationId !== invocationId) {
            return { accepted: false, reason: 'active_run_mismatch', acceptance: 'not_accepted' };
          }
          if (!turnInputs.isAccepting || !query)
            return { accepted: false, reason: 'active_run_closed', acceptance: 'not_accepted' };
          const text = appendLocalImagePathHints(dispatchInput.text.trim(), dispatchInput.imagePaths ?? []);
          if (!text) return { accepted: false, reason: 'invalid_input', acceptance: 'not_accepted' };
          turnInputs.beginDispatch();
          try {
            if (dispatchOptions.force) {
              if (!query.interrupt) return { accepted: false, reason: 'provider_rejected', acceptance: 'not_accepted' };
              await withActiveRunControlDeadline(query.interrupt(), this.activeRunControlTimeoutMs);
            }
            assertClaudeSdkSendCurrent({
              catId: this.catId,
              model: this.model,
              invocationId,
              sessionId: activeSessionId,
              retentionSourceInvocationId: options?.cacheRetentionReplay?.sourceInvocationId,
            });
            const message = createSdkUserMessage(text, activeSessionId);
            if (dispatchInput.onInputRead) inputReadCallbacks.set(message.uuid, dispatchInput.onInputRead);
            if (!turnInputs.push(message)) {
              inputReadCallbacks.delete(message.uuid);
              return { accepted: false, reason: 'active_run_closed', acceptance: 'not_accepted' };
            }
            return { accepted: true, handle };
          } catch (err) {
            log.warn({ err, invocationId }, 'Claude SDK active-run dispatch rejected');
            // Failures in interrupt/preparation happen before the supplemental
            // input is pushed. They cannot have handed this body to the SDK.
            return { accepted: false, reason: 'exception', acceptance: 'not_accepted' };
          } finally {
            turnInputs.finishDispatch();
          }
        },
      });
      if (typeof release === 'function') releaseDispatch = release;
    };

    try {
      const prompt =
        typeof source === 'string'
          ? source
          : seam
            ? ''
            : (
                await source.settle({
                  evidence: { kind: 'unavailable', reason: 'carrier_unsupported' },
                  compactions: [],
                })
              ).prompt;
      const prepared = await prepareClaudeSdkLaunch({
        prompt,
        model: this.model,
        catId: this.catId,
        mcpServerPath: this.mcpServerPath,
        l0CompilerFn: this.l0CompilerFn,
        abortController,
        runtime: options?.claudeSdkRuntime ?? (await this.runtimeResolver(abortController.signal)),
        options,
        ...(seam ? { continuityMarker: true } : {}),
      });
      const queryFn = this.queryFn ?? (await loadClaudeSdkQuery(abortController.signal));
      if (!queryFn || abortController.signal.aborted) {
        yield { type: 'done', catId: this.catId, metadata, timestamp: Date.now() };
        return;
      }
      metadata.model = prepared.model;
      const sdkOptions = prepared.sdkOptions;
      if (options?.claudeCompactionHooks) sdkOptions.hooks = sdkCompactionHooks(options.claudeCompactionHooks, log);
      sdkOptions.stderr = (data) => {
        stderrBuffer = sanitizeCliStderr(`${stderrBuffer}${data}`).slice(-MAX_SDK_STDERR_CHARS);
      };
      await member?.pluginNativeLaunch?.assertCurrent();
      await options?.cacheRetentionReplay?.assertSendCurrent?.();
      const assertSendCurrent = () =>
        assertClaudeSdkSendCurrent({
          catId: this.catId,
          model: prepared.model,
          invocationId: options?.invocationId,
          sessionId: sdkOptions.resume,
          retentionSourceInvocationId: options?.cacheRetentionReplay?.sourceInvocationId,
        });
      // The one-shot send permit is spent exactly once, at the last synchronous
      // point before the primary input can reach the SDK, and never after a
      // cancellation that landed during the preparation awaited above.
      if (!seam) {
        if (abortController.signal.aborted) {
          yield { type: 'done', catId: this.catId, metadata, timestamp: Date.now() };
          return;
        }
        assertSendCurrent();
      }
      query = queryFn({ prompt: turnInputs.input, options: sdkOptions });
      const sendPrimary = (text: string) => {
        turnInputs.push(createSdkUserMessage(text, activeSessionId, initialMessageId));
        archive({ type: 'sdk_input', kind: 'primary', uuid: initialMessageId });
      };
      const frames = query[Symbol.asyncIterator]();
      let observed: Pick<ClaudeContinuityObservation, 'buffered' | 'pending'> = { buffered: [] };
      if (seam) {
        // Nothing is queued until the provider has said which session it loaded.
        const observation = await observeClaudeContinuity({
          frames,
          initialized: query.initializationResult?.(),
          ...(options?.sessionId ? { requestedRuntimeSessionId: options.sessionId } : {}),
        });
        observed = observation;
        // No evidence = the launch failed first (missing/corrupt transcript):
        // nothing is settled or sent, and the provider error surfaces below.
        if (observation.evidence && !abortController.signal.aborted) {
          const generation = await seam.settle({ evidence: observation.evidence, compactions: [] });
          const text = appendLocalImagePathHints(generation.prompt, prepared.imagePaths);
          if (!abortController.signal.aborted) {
            await options?.beforeProviderLaunch?.({ ...prepared.request, message: Object.freeze({ body: text }) });
          }
          // Synchronous from here to the queue: no await may separate the
          // cancellation check, the permit and the send.
          if (!abortController.signal.aborted) {
            assertSendCurrent();
            sendPrimary(text);
          }
        }
      } else sendPrimary(prepared.prompt);
      for await (const rawEvent of replayClaudeFrames(observed, frames)) {
        const event = redactClaudeLaunchToken(
          rawEvent,
          options?.claudeTokenAccount ? options.accountEnv?.CLAUDE_CODE_OAUTH_TOKEN : undefined,
        );
        if (abortController.signal.aborted) break;
        if (typeof event !== 'object' || event === null) continue;
        const raw = event as Record<string, unknown>;
        for (const id of consumedClientInputIds(raw)) {
          if (typeof id !== 'string') continue;
          const notify = inputReadCallbacks.get(id);
          if (!notify || inputReadInFlight.has(id)) continue;
          inputReadInFlight.add(id);
          // Optional presentation persistence must never hold output or Stop.
          void notify()
            .then(() => inputReadCallbacks.delete(id))
            .catch((err) => {
              log.warn({ err, invocationId: options?.invocationId }, 'Optional input-read presentation update failed');
            })
            .finally(() => inputReadInFlight.delete(id));
        }
        // The archive is ordered best-effort diagnostics, not the receipt
        // authority. Disk I/O must not delay cancellation or member output.
        archive(event);
        turnInputs.observeSessionState(raw);
        const isResultTerminal = raw.type === 'result';
        if (typeof raw.session_id === 'string' && raw.session_id) {
          activeSessionId = raw.session_id;
          metadata.sessionId = raw.session_id;
          registerDispatcher();
        }
        if (isResultTerminal) {
          terminal = true;
          failed ||= raw.subtype !== 'success' || raw.is_error === true;
          // The SDK may coalesce several queued sends into one provider turn.
          // Its result echoes every consumed user-message uuid, so settle the
          // accepted messages by identity instead of assuming one result per
          // input. Interrupt receipts are ordered before the interrupted turn's
          // result on the clean path; a crash may reverse those two, and the
          // identity join remains correct in either order. queued_turn_count
          // provides a provider-authored backstop when a result lacks an input
          // identity (including an interrupted-turn compatibility edge). A turn
          // the provider started itself, such as a killed task's notification,
          // settles none of our inputs.
          turnInputs.settleResult(raw);
          metadata.usage = extractClaudeUsage(raw);
          if (streamState.lastTurnInputTokens != null && metadata.usage) {
            metadata.usage.lastTurnInputTokens = streamState.lastTurnInputTokens;
          }
        }
        const transformed = transformClaudeEvent(event, this.catId, streamState);
        if (transformed) {
          for (const message of Array.isArray(transformed) ? transformed : [transformed]) {
            if (message.type === 'error') {
              if (message.errorDisposition === 'transient') {
                lastTransientError = message.error;
                continue;
              }
              failed = true;
              metadata.cliDiagnostics = buildCliDiagnostics({
                rawText: stderrBuffer,
                structuredErrorText: message.error,
                stderrEmpty: !stderrBuffer,
                debugRef: { command: 'claude-agent-sdk', signal: null, invocationId: options?.invocationId },
              });
            }
            yield { ...message, metadata };
          }
        }
        // A streaming-input query may carry multiple accepted turns. Close at
        // native idle only after accepted inputs and background report turns
        // have drained. A result alone can precede queued reports. Breaking
        // performs AsyncIteratorClose (Query.return), terminating the SDK query.
        if (!turnInputs.isAccepting) break;
      }
      if ((!terminal || turnInputs.isAccepting) && !abortController.signal.aborted)
        throw new Error('claude_sdk_stream_ended_without_result');
    } catch (err) {
      failed = true;
      if (!abortController.signal.aborted) {
        const error = sanitizeCliStderr(
          stderrBuffer.trim() || lastTransientError || (err instanceof Error ? err.message : String(err)),
        );
        metadata.cliDiagnostics = buildCliDiagnostics({
          rawText: stderrBuffer || error,
          stderrEmpty: !stderrBuffer,
          debugRef: { command: 'claude-agent-sdk', signal: null, invocationId: options?.invocationId },
        });
        yield {
          type: 'error',
          catId: this.catId,
          error,
          metadata,
          timestamp: Date.now(),
        };
      }
    } finally {
      inputReadCallbacks.clear();
      inputReadInFlight.clear();
      turnInputs.close();
      try {
        query?.close();
      } catch (err) {
        log.warn({ err }, 'SDK query cleanup failed');
      }
      releaseDispatch?.();
      abortController.abort();
      options?.signal?.removeEventListener('abort', abort);
      await archiveWrites;
    }
    yield {
      type: 'done',
      catId: this.catId,
      metadata,
      ...(failed && !options?.signal?.aborted ? { errorCode: 'claude_sdk_failed' } : {}),
      timestamp: Date.now(),
    };
  }
}
