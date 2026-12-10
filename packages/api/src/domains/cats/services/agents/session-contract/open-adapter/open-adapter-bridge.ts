import type { CatId } from '@cat-cafe/shared';
import {
  type OpenAdapterContentBlock,
  type OpenAdapterEvent,
  type OpenAdapterFailureKind,
  type OpenAdapterMcpServer,
  OpenAdapterSessionGoneError,
  type OpenAdapterStartInput,
  OpenAdapterTurnFailureError,
  type OpenAgentAdapter,
  type OpenAgentInstance,
  validateOpenAgentAdapterMeta,
} from '@clowder-ai/agent-contract';
import type * as Service from '../../../types.js';
import type {
  HostSessionImplementation,
  SessionImplementationRef,
  SessionImplementationRegistry,
} from '../implementation-registry.js';
import type {
  AgentSessionCapabilities,
  AgentSessionEvent,
  CancelResult,
  CompactOptions,
  CompactResult,
  HostSessionId,
  InputResult,
  McpServerDescriptor,
  OpenSessionInput,
  OpenSessionResult,
  StartTurnResult,
  SupplementInput,
  TurnInput,
  TurnRef,
} from '../types.js';
import {
  createManagedProcessSpawner,
  type ManagedProcessSpawner,
  type ManagedProcessSpawnerOptions,
} from './managed-process.js';

export interface OpenAdapterBridgeOptions {
  readonly memberId?: CatId;
  readonly memberName?: string;
  readonly log?: (message: string) => void;
  readonly spawnerOptions?: ManagedProcessSpawnerOptions;
  /** Optional handler invoked when an adapter requests interactive user/host approval. */
  readonly onAsk?: (
    ask: Extract<OpenAdapterEvent, { type: 'ask' }>,
    answer: (askId: string, optionId: string) => void | Promise<void>,
  ) => void;
}

class AsyncEventChannel<T> implements AsyncIterable<T> {
  private readonly buffer: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
      return;
    }
    this.buffer.push(item);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.buffer.length > 0) {
          return Promise.resolve({ value: this.buffer.shift() as T, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve) => {
          this.waiters.push(resolve);
        });
      },
    };
  }
}

interface ActiveTurnState {
  readonly turn: TurnRef;
  readonly channel: AsyncEventChannel<AgentSessionEvent>;
  ended: boolean;
}

interface SessionState {
  readonly sessionId: HostSessionId;
  readonly instance: OpenAgentInstance;
  readonly spawner: ManagedProcessSpawner;
  readonly openInput: OpenSessionInput;
  nativeSessionId: string;
  evidence: Service.ProviderContinuityEvidence;
  seq: number;
  activeTurn: ActiveTurnState | null;
  lastToolSignature: string;
}

function failureDisposition(failure?: OpenAdapterFailureKind): 'transient' | 'terminal' {
  return failure === 'network' || failure === 'account' ? 'transient' : 'terminal';
}

function mapMcpServers(descriptors: readonly McpServerDescriptor[]): OpenAdapterMcpServer[] {
  return descriptors.map((descriptor) => ({
    name: descriptor.name,
    ...(typeof descriptor.external === 'boolean' ? { external: descriptor.external } : {}),
    ...(typeof descriptor.url === 'string' ? { url: descriptor.url } : {}),
    ...(typeof descriptor.command === 'string' ? { command: descriptor.command } : {}),
    ...(Array.isArray(descriptor.args)
      ? { args: descriptor.args.filter((a): a is string => typeof a === 'string') }
      : {}),
    ...(descriptor.env && typeof descriptor.env === 'object' ? { env: descriptor.env as Record<string, string> } : {}),
    ...(descriptor.headers && typeof descriptor.headers === 'object'
      ? { headers: descriptor.headers as Record<string, string> }
      : {}),
  }));
}

function mapImageBlocks(images?: readonly string[]): OpenAdapterContentBlock[] | undefined {
  if (!images || images.length === 0) return undefined;
  return images.map((path) => ({ type: 'image', path }));
}

function buildStartInput(
  openInput: OpenSessionInput,
  opts: {
    sessionId?: string;
    opening: boolean;
    mcpServers?: readonly OpenAdapterMcpServer[];
    readOnly?: boolean;
    allowedTools?: readonly string[];
  },
): OpenAdapterStartInput {
  return {
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    opening: opts.opening,
    cwd: openInput.cwd,
    ...(openInput.instructions ? { systemPrompt: openInput.instructions } : {}),
    mcpServers: opts.mcpServers ?? [],
    ...(opts.readOnly ? { readOnly: true } : {}),
    ...(opts.allowedTools ? { allowedTools: opts.allowedTools } : {}),
    options: {
      ...(openInput.config ?? {}),
      ...(openInput.model ? { model: openInput.model } : {}),
    },
  };
}

function mapUsage(usage: Extract<OpenAdapterEvent, { type: 'usage' }>['usage']): Service.TokenUsage {
  return {
    ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
    ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
    ...(usage.cachedReadTokens !== undefined ? { cacheReadTokens: usage.cachedReadTokens } : {}),
    ...(usage.cachedWriteTokens !== undefined ? { cacheCreationTokens: usage.cachedWriteTokens } : {}),
    ...(usage.totalTokens !== undefined ? { totalTokens: usage.totalTokens } : {}),
    ...(usage.contextUsed !== undefined ? { lastTurnInputTokens: usage.contextUsed } : {}),
    ...(usage.contextSize !== undefined ? { contextWindowSize: usage.contextSize } : {}),
    ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
  };
}

/**
 * Thin bridge adapting a vendor-neutral {@link OpenAgentAdapter} into Clowder AI's
 * {@link HostSessionImplementation} / {@link AgentSessionProvider} contract.
 *
 * Existing V1/V2 adapter pipelines remain untouched; external and intranet adapters
 * can register directly into {@link SessionImplementationRegistry} with zero Host changes.
 */
export function bridgeOpenAgentAdapter(
  adapter: OpenAgentAdapter,
  bridgeOpts: OpenAdapterBridgeOptions = {},
): HostSessionImplementation {
  const validated = validateOpenAgentAdapterMeta(adapter);
  if (!validated.success) {
    throw new Error(`Invalid OpenAgentAdapter metadata (${adapter.id}): ${validated.error.message}`);
  }

  const sessions = new Map<HostSessionId, SessionState>();
  const memberId = bridgeOpts.memberId ?? (adapter.id as CatId);

  function forwardEvent(state: SessionState, event: OpenAdapterEvent): void {
    const nextSeq = () => ++state.seq;
    const active = state.activeTurn;

    switch (event.type) {
      case 'session': {
        state.nativeSessionId = event.id;
        active?.channel.push({
          scope: 'session',
          sessionId: state.sessionId,
          seq: nextSeq(),
          type: 'native_bound',
          nativeSessionId: event.id,
        });
        return;
      }
      case 'compaction': {
        active?.channel.push({
          scope: 'session',
          sessionId: state.sessionId,
          seq: nextSeq(),
          type: 'compaction_observed',
          observation: {
            eventId: event.eventId,
            runtimeSessionId: event.sessionId,
            evidenceRef: event.evidenceRef ?? `open-adapter:${adapter.id}:${event.eventId}`,
          },
        });
        return;
      }
      case 'usage': {
        active?.channel.push({
          scope: 'session',
          sessionId: state.sessionId,
          seq: nextSeq(),
          type: 'context',
          usage: mapUsage(event.usage),
          ...(event.usage.contextSize !== undefined ? { windowTokens: event.usage.contextSize } : {}),
        });
        return;
      }
      case 'model': {
        active?.channel.push({
          scope: 'session',
          sessionId: state.sessionId,
          seq: nextSeq(),
          type: 'context',
          model: event.model,
        });
        return;
      }
      case 'turn_start':
        return;
      case 'text': {
        if (!active || active.ended) return;
        active.channel.push({
          scope: 'turn',
          sessionId: state.sessionId,
          turn: active.turn,
          seq: nextSeq(),
          type: 'output',
          text: event.delta,
          textMode: 'append',
        });
        return;
      }
      case 'thinking': {
        if (!active || active.ended) return;
        active.channel.push({
          scope: 'turn',
          sessionId: state.sessionId,
          turn: active.turn,
          seq: nextSeq(),
          type: 'thinking',
          text: event.delta,
        });
        return;
      }
      case 'tool': {
        if (!active || active.ended) return;
        if (event.phase === 'start') {
          active.channel.push({
            scope: 'turn',
            sessionId: state.sessionId,
            turn: active.turn,
            seq: nextSeq(),
            type: 'tool_call',
            callId: event.id,
            ...(event.name ? { name: event.name } : {}),
            ...(event.input !== undefined ? { input: event.input } : {}),
          });
        } else {
          active.channel.push({
            scope: 'turn',
            sessionId: state.sessionId,
            turn: active.turn,
            seq: nextSeq(),
            type: 'tool_result',
            callId: event.id,
            ...(event.name ? { name: event.name } : {}),
            status: event.failed ? 'error' : 'ok',
            ...(event.output !== undefined ? { output: event.output } : {}),
            ...(event.input !== undefined ? { input: event.input } : {}),
          });
        }
        return;
      }
      case 'ask': {
        if (bridgeOpts.onAsk && state.instance.answer) {
          const answerFn = state.instance.answer.bind(state.instance);
          bridgeOpts.onAsk(event, answerFn);
        }
        return;
      }
      case 'turn_end': {
        if (!active || active.ended) return;
        active.ended = true;
        if (event.outcome === 'failed' && event.error) {
          active.channel.push({
            scope: 'turn',
            sessionId: state.sessionId,
            turn: active.turn,
            seq: nextSeq(),
            type: 'error',
            code: event.failure ?? 'provider',
            message: event.error,
            disposition: failureDisposition(event.failure),
          });
        }
        active.channel.push({
          scope: 'turn',
          sessionId: state.sessionId,
          turn: active.turn,
          seq: nextSeq(),
          type: 'done',
          outcome: event.outcome === 'canceled' ? 'cancelled' : event.outcome,
          ...(event.failure ? { errorCode: event.failure } : {}),
        });
        active.channel.close();
        state.activeTurn = null;
        return;
      }
      case 'exit': {
        if (active && !active.ended) {
          active.ended = true;
          active.channel.push({
            scope: 'turn',
            sessionId: state.sessionId,
            turn: active.turn,
            seq: nextSeq(),
            type: 'error',
            code: 'process_exited',
            message: event.reason,
            disposition: 'terminal',
          });
          active.channel.push({
            scope: 'turn',
            sessionId: state.sessionId,
            turn: active.turn,
            seq: nextSeq(),
            type: 'done',
            outcome: 'failed',
            errorCode: 'process_exited',
          });
          active.channel.close();
          state.activeTurn = null;
        }
      }
    }
  }

  return {
    ...(adapter.mcpSchemaDelivery ? { mcpSchemaDelivery: adapter.mcpSchemaDelivery } : {}),

    async openSession(input: OpenSessionInput, signal: AbortSignal): Promise<OpenSessionResult> {
      if (signal.aborted) {
        return { ok: false, code: 'failed', reason: 'Session open aborted' };
      }

      const existing = sessions.get(input.sessionId);
      if (existing) {
        await existing.instance.stop({ force: true }).catch(() => undefined);
        await existing.spawner.disposeAll(true).catch(() => undefined);
        sessions.delete(input.sessionId);
      }

      const spawner = createManagedProcessSpawner(bridgeOpts.spawnerOptions);
      let stateRef: SessionState | null = null;
      const bufferedEvents: OpenAdapterEvent[] = [];

      const instance = adapter.open({
        sessionId: input.sessionId,
        member: {
          id: memberId,
          ...(bridgeOpts.memberName ? { name: bridgeOpts.memberName } : {}),
          ...(input.config ? { options: input.config } : {}),
        },
        emit: (event) => {
          if (stateRef) {
            forwardEvent(stateRef, event);
          } else {
            bufferedEvents.push(event);
          }
        },
        log: (message) => bridgeOpts.log?.(message),
        spawn: (command, args, opts) => spawner.spawn(command, args, opts),
      });

      const requestedResumeId = input.resume?.nativeSessionId;
      let nativeSessionId: string;
      let resumeFallback: Extract<OpenSessionResult, { ok: true }>['resumeFallback'];
      let evidence: Service.ProviderContinuityEvidence;

      try {
        nativeSessionId = await instance.start(
          buildStartInput(input, {
            sessionId: requestedResumeId,
            opening: !requestedResumeId,
          }),
        );
        if (requestedResumeId) {
          evidence =
            nativeSessionId === requestedResumeId
              ? { kind: 'resumed', requestedRuntimeSessionId: requestedResumeId, runtimeSessionId: nativeSessionId }
              : { kind: 'mismatched', requestedRuntimeSessionId: requestedResumeId, runtimeSessionId: nativeSessionId };
        } else {
          evidence = { kind: 'started', runtimeSessionId: nativeSessionId };
        }
      } catch (error) {
        if (error instanceof OpenAdapterSessionGoneError && requestedResumeId) {
          if (input.resume?.onUnavailable === 'fail') {
            await instance.stop({ force: true }).catch(() => undefined);
            await spawner.disposeAll(true).catch(() => undefined);
            return { ok: false, code: 'resume_unavailable', reason: error.message };
          }
          try {
            nativeSessionId = await instance.start(buildStartInput(input, { opening: true }));
            resumeFallback = { previousSessionId: requestedResumeId, reason: 'unavailable' };
            evidence = {
              kind: 'replaced',
              requestedRuntimeSessionId: requestedResumeId,
              runtimeSessionId: nativeSessionId,
            };
          } catch (fallbackError) {
            await instance.stop({ force: true }).catch(() => undefined);
            await spawner.disposeAll(true).catch(() => undefined);
            return {
              ok: false,
              code: 'failed',
              reason: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
            };
          }
        } else {
          await instance.stop({ force: true }).catch(() => undefined);
          await spawner.disposeAll(true).catch(() => undefined);
          return {
            ok: false,
            code: 'failed',
            reason: error instanceof Error ? error.message : String(error),
          };
        }
      }

      const state: SessionState = {
        sessionId: input.sessionId,
        instance,
        spawner,
        openInput: input,
        nativeSessionId,
        evidence,
        seq: 0,
        activeTurn: null,
        lastToolSignature: '',
      };
      stateRef = state;
      sessions.set(input.sessionId, state);

      for (const buffered of bufferedEvents) {
        forwardEvent(state, buffered);
      }

      return {
        ok: true,
        binding: { state: 'bound', nativeSessionId },
        ...(resumeFallback ? { resumeFallback } : {}),
      };
    },

    async startTurn(sessionId: HostSessionId, input: TurnInput, signal: AbortSignal): Promise<StartTurnResult> {
      const state = sessions.get(sessionId);
      if (!state) {
        return { ok: false, code: 'session_unavailable', reason: `Session not open: ${sessionId}` };
      }
      if (state.activeTurn && !state.activeTurn.ended) {
        return { ok: false, code: 'busy', reason: `Session ${sessionId} already has an active turn` };
      }
      if (signal.aborted) {
        return { ok: false, code: 'failed', reason: 'Turn aborted before start' };
      }

      let promptText: string;
      if (input.prompt.kind === 'frozen') {
        promptText = input.prompt.text;
      } else {
        const settled = await input.prompt.settle({ evidence: state.evidence });
        promptText = settled.prompt;
      }

      // Propagate per-invocation MCP servers / tool policies when the adapter supports live tool updates.
      const mcpServers = mapMcpServers(input.invocation.mcpServers);
      const policy = input.invocation.toolExecutionPolicy;
      const isReadOnly = policy?.mode === 'read_only';
      const allowedTools = policy?.mode === 'watcher' ? policy.allowedToolNames : input.invocation.requiredTools;
      if (mcpServers.length > 0 || isReadOnly || allowedTools?.length) {
        const toolSignature = JSON.stringify({ mcpServers, isReadOnly, allowedTools: allowedTools ?? [] });
        if (adapter.applies.tools === 'live' && toolSignature !== state.lastToolSignature) {
          await state.instance.start({
            ...buildStartInput(state.openInput, {
              sessionId: state.nativeSessionId,
              opening: false,
              mcpServers,
              readOnly: isReadOnly,
              allowedTools,
            }),
            changed: ['tools'],
          });
          state.lastToolSignature = toolSignature;
        }
      }

      const turn: TurnRef = { invocationId: input.invocation.invocationId };
      const channel = new AsyncEventChannel<AgentSessionEvent>();
      const activeTurn: ActiveTurnState = { turn, channel, ended: false };
      state.activeTurn = activeTurn;

      const onAbort = () => {
        void state.instance.interrupt().catch(() => undefined);
      };
      signal.addEventListener('abort', onAbort, { once: true });

      const contentBlocks = mapImageBlocks(input.images);
      const sendResult = Promise.resolve().then(() =>
        state.instance.send({
          turnId: input.invocation.invocationId,
          text: promptText,
          ...(contentBlocks ? { contentBlocks } : {}),
        }),
      );

      void sendResult
        .catch((error: unknown) => {
          const failure: OpenAdapterFailureKind =
            error instanceof OpenAdapterTurnFailureError ? error.failure : 'provider';
          const message = error instanceof Error ? error.message : String(error);
          forwardEvent(state, {
            type: 'turn_end',
            turn: input.invocation.invocationId,
            outcome: 'failed',
            error: message,
            failure,
            ...(error instanceof OpenAdapterTurnFailureError && error.retryAt !== undefined
              ? { retryAt: error.retryAt }
              : {}),
          });
        })
        .finally(() => {
          signal.removeEventListener('abort', onAbort);
        });

      return { ok: true, turn, events: channel };
    },

    async input(sessionId: HostSessionId, expected: TurnRef, message: SupplementInput): Promise<InputResult> {
      const state = sessions.get(sessionId);
      if (!state) return { status: 'turn_ended' };
      if (!adapter.append || !state.instance.append) return { status: 'unsupported' };
      if (!state.activeTurn || state.activeTurn.ended) return { status: 'turn_ended' };
      if (state.activeTurn.turn.invocationId !== expected.invocationId) return { status: 'turn_ended' };

      try {
        const contentBlocks = mapImageBlocks(message.images);
        await state.instance.append({
          turnId: expected.invocationId,
          text: message.text,
          ...(contentBlocks ? { contentBlocks } : {}),
        });
        return { status: 'accepted' };
      } catch {
        return { status: 'rejected', reason: 'provider_rejected' };
      }
    },

    async cancelTurn(sessionId: HostSessionId, expected: TurnRef, _reason: string): Promise<CancelResult> {
      const state = sessions.get(sessionId);
      if (!state || !state.activeTurn || state.activeTurn.ended) {
        return { ok: false, code: 'turn_ended' };
      }
      if (state.activeTurn.turn.invocationId !== expected.invocationId) {
        return { ok: false, code: 'turn_ended' };
      }
      try {
        await state.instance.interrupt();
        return { ok: true };
      } catch {
        return { ok: false, code: 'failed' };
      }
    },

    async compact(sessionId: HostSessionId, opts: CompactOptions): Promise<CompactResult> {
      const state = sessions.get(sessionId);
      if (!state) return { status: 'session_unavailable' };
      if (!state.instance.compact) return { status: 'unsupported' };
      if (state.activeTurn && !state.activeTurn.ended) return { status: 'busy' };

      try {
        const result = await state.instance.compact(opts.signal);
        if (!result.observed) return { status: 'accepted' };
        const observation: Service.ProviderCompactionObservation = {
          eventId: result.eventId ?? `compact:${opts.invocationId}`,
          runtimeSessionId: result.sessionId ?? state.nativeSessionId,
          evidenceRef: result.evidenceRef ?? `open-adapter:${adapter.id}:${opts.invocationId}`,
        };
        await opts.onObserved?.(observation);
        return { status: 'completed', observation };
      } catch (error) {
        return {
          status: 'failed',
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async release(
      sessionId: HostSessionId,
      _reason: string,
    ): Promise<{ ok: true } | { ok: false; code: 'unsupported' | 'failed'; reason: string }> {
      const state = sessions.get(sessionId);
      if (!state) return { ok: true };
      sessions.delete(sessionId);

      if (state.activeTurn && !state.activeTurn.ended) {
        state.activeTurn.ended = true;
        state.activeTurn.channel.close();
        state.activeTurn = null;
      }

      try {
        await state.instance.stop({ force: true });
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          code: 'failed',
          reason: error instanceof Error ? error.message : String(error),
        };
      } finally {
        await state.spawner.disposeAll(true).catch(() => undefined);
      }
    },

    capabilities(sessionId: HostSessionId): AgentSessionCapabilities {
      const state = sessions.get(sessionId);
      const canAppend = Boolean(adapter.append && (!state || state.instance.append));
      const canCompact = Boolean(state?.instance.compact);
      return {
        input: canAppend ? 'supported' : 'unsupported',
        inputReadReceipt: 'unsupported',
        inspectInput: 'unsupported',
        cancelTurn: 'supported',
        compact: canCompact ? 'supported' : 'unsupported',
        observesCompaction: canCompact,
        continuityEvidence: 'pre_send',
      };
    },
  };
}

/** Register an {@link OpenAgentAdapter} directly into the Host's {@link SessionImplementationRegistry}. */
export function registerOpenAgentAdapter(
  registry: SessionImplementationRegistry,
  ref: SessionImplementationRef,
  adapter: OpenAgentAdapter,
  bridgeOpts: Omit<OpenAdapterBridgeOptions, 'memberId'> = {},
  compatibilityRevision?: string,
): () => void {
  const validated = validateOpenAgentAdapterMeta(adapter);
  if (!validated.success) {
    throw new Error(`Invalid OpenAgentAdapter metadata (${adapter.id}): ${validated.error.message}`);
  }
  return registry.register(
    ref,
    ({ catId }) => bridgeOpenAgentAdapter(adapter, { ...bridgeOpts, memberId: catId }),
    compatibilityRevision,
  );
}
