import { randomUUID } from 'node:crypto';
import { type CatId, resolveCliEffortOverride } from '@cat-cafe/shared';
import type * as Service from '../../types.js';
import type { AgentMessage, AgentServiceOptions as InvokeOptions, MessageMetadata } from '../../types.js';
import { projectSessionEvent } from './event-projection.js';
import type * as Contract from './types.js';
import { HostProviderLaunchRejected, SessionFailure } from './types.js';

export interface BridgeHostSession {
  sessionId: string;
  resumeNativeSessionId?: string;
}
interface BridgeInput {
  catId: CatId;
  provider: Contract.AgentSessionProvider;
  resolveHostSession(options: InvokeOptions | undefined): BridgeHostSession;
  resolveMcpServers?(options: InvokeOptions | undefined): Contract.McpServerDescriptor[];
  onCompactionObserved?(
    observation: Service.ProviderCompactionObservation,
    ctx: { sessionId: string },
  ): void | Promise<void>;
  passHostOptions?: boolean;
  requireExactResume?: boolean;
  resolveInstructions?(options: InvokeOptions): Promise<string>;
  metadata?: { provider: string; model: string };
  log?: { info(...a: unknown[]): void; warn(...a: unknown[]): void };
}
interface SessionEntry {
  instructions: string;
  preferences: InvokeOptions['executionPreferences'];
  executionAccount?: InvokeOptions['executionAccount'];
  opened: Promise<Contract.OpenSessionResult>;
  pendingTurns: number;
  availability: 'current' | 'released' | 'unavailable' | 'release_unconfirmed';
}

function sameExecutionAccount(
  previous: InvokeOptions['executionAccount'],
  current: InvokeOptions['executionAccount'],
): boolean {
  return (
    previous?.accountRef === current?.accountRef &&
    previous?.authType === current?.authType &&
    previous?.accountRevision === current?.accountRevision &&
    previous?.credentialVersion === current?.credentialVersion &&
    JSON.stringify(previous?.identity ?? null) === JSON.stringify(current?.identity ?? null)
  );
}

function isSameAccountCredentialRefresh(
  previous: InvokeOptions['executionAccount'],
  current: InvokeOptions['executionAccount'],
): boolean {
  if (!previous || !current) return false;
  if (sameExecutionAccount(previous, current)) return false;
  if (!previous.accountRef || previous.accountRef !== current.accountRef) return false;
  if (!previous.authType || previous.authType !== current.authType) return false;
  if (!previous.accountRevision || !current.accountRevision) return false;
  if (!previous.credentialVersion || !current.credentialVersion) return false;
  if (previous.credentialVersion === current.credentialVersion) return false;
  if (JSON.stringify(previous.identity ?? null) !== JSON.stringify(current.identity ?? null)) return false;
  return true;
}
interface LiveTurn {
  sessionId: string;
  turn: Contract.TurnRef;
  accepting: boolean;
  receipts: Map<
    string,
    {
      read?: Service.AgentClientDispatchInput['onInputRead'];
      complete?: Service.AgentClientDispatchInput['onInputCompleted'];
      completed?: boolean;
    }
  >;
  release?: () => void;
}
function dispatchResult(
  result: Contract.InputResult,
  handle: Service.AgentClientActiveRunHandle,
): Service.AgentClientDispatchResult {
  if (result.status === 'accepted') return { accepted: true, handle };
  const reasons = { unknown: 'exception', turn_ended: 'active_run_closed', unsupported: 'provider_rejected' } as const;
  return {
    accepted: false,
    reason: result.status === 'rejected' ? result.reason : reasons[result.status],
    acceptance: result.status === 'unknown' ? 'unknown' : 'not_accepted',
  };
}

/** Internal / unstable. No provider-specific policy or Host invocation machinery crosses this boundary. */
export class AgentSessionBridgeService implements Service.AgentService {
  readonly cancellationMode = 'drain' as const;
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly active = new Set<string>();
  constructor(private readonly input: BridgeInput) {}
  invoke(prompt: string, options?: InvokeOptions): AsyncIterable<AgentMessage> {
    return this.run({ kind: 'frozen', text: prompt }, options);
  }
  invokeWithContinuityPreflight(
    preflight: Service.ProviderContinuityPreflight,
    options?: InvokeOptions,
  ): AsyncIterable<AgentMessage> {
    return this.run(
      {
        kind: 'deferred',
        requestedRuntimeSessionId: preflight.requestedRuntimeSessionId,
        settle: (facts) => preflight.settle(facts),
      },
      options,
    );
  }
  async releaseAll(reason: string): Promise<void> {
    const sessions = [...this.sessions];
    this.sessions.clear();
    await Promise.all(
      sessions.map(async ([id, entry]) => {
        try {
          if (!(await entry.opened).ok || entry.availability === 'released') return;
          const result = await this.input.provider.release(id, reason);
          if (!result.ok) this.input.log?.warn('Session release failed', result.reason);
        } catch {
          this.input.log?.warn('Session release failed');
        }
      }),
    );
  }
  private async open(host: BridgeHostSession, options: InvokeOptions, signal: AbortSignal, instructions: string) {
    const { provider } = this.input;
    const cached = this.sessions.get(host.sessionId);
    const instructionsChanged = provider.revalidateInstructions && cached?.instructions !== instructions;
    const preferences =
      provider.usesExecutionPreferences || provider.requiresReopenForExecutionPreferences
        ? options.executionPreferences
        : undefined;
    const executionAccount = this.input.passHostOptions ? options.executionAccount : undefined;
    const requireExactResume =
      this.input.requireExactResume || options.requireExactResume || provider.requiresExactSavedResume?.(options);
    const savedResume = provider.requiresExactSavedResume?.(options) ? host.resumeNativeSessionId : undefined;
    let savedBinding: Contract.OpenSessionResult | undefined;
    if (savedResume && cached && cached.availability === 'current') {
      cached.pendingTurns += 1;
      try {
        savedBinding = await cached.opened;
      } finally {
        cached.pendingTurns -= 1;
      }
    }
    if (signal.aborted) throw new SessionFailure('cancelled');
    const savedBindingChanged =
      savedBinding?.ok &&
      (savedBinding.binding.state !== 'bound' || savedBinding.binding.nativeSessionId !== savedResume);
    const preferencesChanged =
      cached && provider.requiresReopenForExecutionPreferences?.(cached.preferences, preferences);
    const carrierChanged =
      preferencesChanged &&
      provider.restoresHistoryOnIdentityChange &&
      cached?.preferences?.carrier !== preferences?.carrier;
    const credentialRefreshed = Boolean(
      cached &&
        this.input.passHostOptions &&
        provider.restoresHistoryOnIdentityChange &&
        isSameAccountCredentialRefresh(cached.executionAccount, executionAccount),
    );
    if (credentialRefreshed && requireExactResume) {
      throw new SessionFailure('resume_unavailable', 'Agent session execution account changed');
    }
    if (
      cached &&
      cached.availability === 'current' &&
      !savedBindingChanged &&
      !instructionsChanged &&
      !preferencesChanged &&
      !credentialRefreshed
    ) {
      // Even a cache hit yields before the turn can become active.
      cached.pendingTurns += 1;
      return cached;
    }
    if (cached?.pendingTurns || this.active.has(host.sessionId)) throw new SessionFailure('session_busy');
    const sameCoordinates = !savedBindingChanged && !instructionsChanged && !credentialRefreshed;
    let restorePrevious = sameCoordinates && cached !== undefined && cached.availability !== 'current';
    const opened = Promise.resolve().then(async () => {
      let nativeSessionId = host.resumeNativeSessionId;
      if (cached) {
        const previous = savedBinding ?? (await cached.opened);
        if (signal.aborted) {
          restorePrevious = true;
          throw new SessionFailure('cancelled');
        }
        if (this.active.has(host.sessionId)) throw new SessionFailure('session_busy');
        if (previous.ok) {
          if (preferencesChanged && !carrierChanged && previous.binding.state !== 'bound') {
            restorePrevious = true;
            throw new SessionFailure('resume_unavailable');
          }
          if (!savedResume && previous.binding.state === 'bound') nativeSessionId = previous.binding.nativeSessionId;
          const reason = savedBindingChanged
            ? 'native_binding_changed'
            : instructionsChanged
              ? 'instructions_changed'
              : credentialRefreshed
                ? 'execution_account_credentials_refreshed'
                : 'execution_preferences_changed';
          if (cached.availability === 'current') {
            restorePrevious = reason === 'execution_preferences_changed';
            if (restorePrevious) cached.availability = 'release_unconfirmed';
            const released = await provider.release(host.sessionId, reason);
            if (!released.ok) {
              if (released.code === 'unsupported') {
                restorePrevious = true;
                cached.availability = 'current';
              }
              throw new SessionFailure('session_release_failed', released.reason);
            }
            cached.availability = 'released';
          }
        }
      }
      if (signal.aborted) throw new SessionFailure('cancelled');
      if ((carrierChanged || credentialRefreshed) && nativeSessionId) {
        restorePrevious = false;
        // The old native ID belongs to the released carrier or credential binding. Let the caller rebuild from Host history.
        throw new SessionFailure(requireExactResume ? 'resume_unavailable' : 'resume_requires_history');
      }
      return provider.openSession(
        {
          sessionId: host.sessionId,
          instructions,
          cwd: options.workingDirectory ?? process.cwd(),
          ...(this.input.passHostOptions ? { hostOptions: options, executionAccount: options.executionAccount } : {}),
          ...(provider.usesExecutionPreferences && preferences
            ? { model: preferences.model, config: { effort: preferences.effort } }
            : {}),
          ...(nativeSessionId
            ? {
                resume: {
                  nativeSessionId,
                  onUnavailable:
                    requireExactResume || (cached && (preferencesChanged || !provider.restoresHistoryOnIdentityChange))
                      ? 'fail'
                      : 'start_new',
                },
              }
            : {}),
        },
        signal,
      );
    });
    const entry: SessionEntry = {
      instructions,
      preferences,
      ...(this.input.passHostOptions ? { executionAccount } : {}),
      opened,
      pendingTurns: 1,
      availability: 'current',
    };
    this.sessions.set(host.sessionId, entry);
    const forget = () => {
      if (this.sessions.get(host.sessionId) !== entry) return;
      if (cached && restorePrevious) this.sessions.set(host.sessionId, cached);
      else this.sessions.delete(host.sessionId);
    };
    void opened.then((result) => {
      if (!result.ok) forget();
    }, forget);
    return entry;
  }
  private register(
    live: LiveTurn,
    metadata: MessageMetadata,
    options: InvokeOptions,
    initialInputRead?: Promise<number>,
  ): void {
    const { provider } = this.input;
    const registration = options.activeRunDispatch;
    const capabilities = provider.capabilities(live.sessionId);
    if (!registration || capabilities.input !== 'supported') return;
    const expected = live.turn;
    if (registration.invocationId !== expected.invocationId) return;
    const steer = capabilities.steer === 'supported';
    const handle: Service.AgentClientActiveRunHandle = {
      provider: 'other',
      carrier: 'other',
      threadId: metadata.sessionId ?? live.sessionId,
      turnId: live.turn.nativeTurnId ?? expected.invocationId,
    };
    const dispatcher: Service.AgentClientActiveRunDispatcher = {
      invocationId: registration.invocationId,
      handle,
      capabilities: {
        append: true,
        steer,
        inputReadReceipt: capabilities.inputReadReceipt === 'supported',
        ...(capabilities.inputCompletionReceipt === 'supported' ? { inputCompletionReceipt: true } : {}),
      },
      ...(initialInputRead ? { initialInputRead } : {}),
      dispatch: async (input, options) => {
        if (!live.accepting) return { accepted: false, reason: 'active_run_closed', acceptance: 'not_accepted' };
        if (options.expectedInvocationId !== expected.invocationId)
          return { accepted: false, reason: 'active_run_mismatch', acceptance: 'not_accepted' };
        if (options.force && !steer)
          return { accepted: false, reason: 'provider_rejected', acceptance: 'not_accepted' };
        const deliveryId = input.deliveryId ?? randomUUID();
        const receipt = { read: input.onInputRead, complete: input.onInputCompleted };
        const newReceipt = !live.receipts.has(deliveryId) && (receipt.read || receipt.complete);
        if (newReceipt) live.receipts.set(deliveryId, receipt);
        try {
          const result = await provider.input(live.sessionId, expected, {
            text: input.text,
            images: input.imagePaths,
            messageIds: input.messageIds,
            deliveryId,
            ...(options.force ? { force: true } : {}),
          });
          if (newReceipt && result.status !== 'accepted' && result.status !== 'unknown')
            live.receipts.delete(deliveryId);
          return dispatchResult(result, handle);
        } catch {
          return dispatchResult({ status: 'unknown' }, handle);
        }
      },
    };
    const inspect = provider.inspectInput;
    if (inspect && capabilities.inspectInput === 'supported')
      dispatcher.inspectInput = (deliveryId) =>
        live.accepting ? inspect.call(provider, live.sessionId, expected, deliveryId) : Promise.resolve('unknown');
    live.release = registration.register(dispatcher);
  }
  private close(live: LiveTurn): void {
    live.accepting = false;
    const release = live.release;
    live.release = undefined;
    release?.();
  }
  private async observe(event: Contract.AgentSessionEvent, live: LiveTurn): Promise<void> {
    if (event.type === 'input_read') {
      const receipt = live.receipts.get(event.deliveryId);
      if (receipt?.read) {
        const read = receipt.read;
        // Keep the consumed id through turn shutdown so a duplicate cannot install a new callback.
        delete receipt.read;
        void Promise.resolve()
          .then(read)
          .catch(() => this.input.log?.warn('Input receipt failed'));
      }
    }
    if (event.type === 'input_completion') {
      const receipt = live.receipts.get(event.deliveryId);
      if (receipt?.complete && receipt.completed === undefined) {
        // Keep the first native result for one persistence retry at turn cleanup.
        receipt.completed = event.completed;
        try {
          await receipt.complete(receipt.completed);
          delete receipt.complete;
        } catch {
          this.input.log?.warn('Input completion receipt failed');
        }
      }
    }
    if (event.type === 'continuity') this.input.log?.info('Session continuity', event.evidence);
    if (event.type === 'compaction_observed') {
      try {
        await this.input.onCompactionObserved?.(event.observation, { sessionId: live.sessionId });
      } catch {
        this.input.log?.warn('Compaction observation callback failed');
      }
    }
  }
  private async *consume(
    events: AsyncIterable<Contract.AgentSessionEvent>,
    live: LiveTurn,
    metadata: MessageMetadata,
    signal: AbortSignal,
    session: Extract<Contract.OpenSessionResult, { ok: true }>,
    onRecallInputUpdate: InvokeOptions['onRecallInputUpdate'],
  ): AsyncIterable<AgentMessage> {
    let cancellationRequested = false;
    let finished = false;
    const cancel = () => {
      if (cancellationRequested) return;
      cancellationRequested = true;
      this.close(live);
      void this.input.provider
        .cancelTurn(live.sessionId, live.turn, 'abort')
        .catch(() => this.input.log?.warn('Session turn cancellation failed'));
    };
    const iterator = events[Symbol.asyncIterator]();
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    try {
      while (true) {
        const next = await iterator.next();
        if (next.done) {
          finished = true;
          return;
        }
        const event = next.value;
        const nativeTurnId = event.scope === 'turn' ? event.turn.nativeTurnId : event.nativeTurnRef;
        if (
          event.sessionId !== live.sessionId ||
          (event.scope === 'turn' && event.turn.invocationId !== live.turn.invocationId) ||
          (nativeTurnId && live.turn.nativeTurnId && nativeTurnId !== live.turn.nativeTurnId)
        ) {
          this.input.log?.warn('Ignoring session event outside the active session or turn');
          continue;
        }
        finished = event.type === 'done';
        await this.observe(next.value, live);
        if (next.value.type === 'native_bound')
          session.binding = { state: 'bound', nativeSessionId: next.value.nativeSessionId };
        // Cancellation closes supplementary input immediately, but only provider
        // terminal evidence may end this turn. Drain and suppress late output.
        if (signal.aborted && event.type !== 'done' && event.type !== 'diagnostics') continue;
        for (const message of projectSessionEvent(event, { catId: this.input.catId, metadata })) {
          if (message.type === 'recall_input_update' && onRecallInputUpdate) await onRecallInputUpdate(message);
          else yield message;
        }
        if (next.value.type === 'done') return;
      }
    } catch (error) {
      finished = true;
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
      if (!finished) cancel();
      await iterator.return?.();
    }
  }
  private message(type: AgentMessage['type'], metadata: MessageMetadata, extra: Partial<AgentMessage>): AgentMessage {
    return { type, catId: this.input.catId, metadata: { ...metadata }, timestamp: Date.now(), ...extra };
  }
  private async prepare(
    options: InvokeOptions | undefined,
    signal: AbortSignal,
    prompt: Contract.PromptSource,
    metadata: MessageMetadata,
  ) {
    if (!options) throw new SessionFailure('host_session_unavailable');
    if (!options.invocationId) throw new SessionFailure('invocation_id_missing');
    if (signal.aborted) throw new SessionFailure('cancelled');
    const host = this.input.resolveHostSession(options);
    const preferences = this.input.provider.usesExecutionPreferences ? options.executionPreferences : undefined;
    const effectiveOptions =
      preferences && options.reasoningEffortOverride
        ? {
            ...options,
            executionPreferences: {
              ...preferences,
              effort: resolveCliEffortOverride(
                preferences.clientId,
                preferences.model,
                preferences.effort,
                options.reasoningEffortOverride,
              ).effective,
            },
          }
        : options;
    const instructions = this.input.resolveInstructions
      ? await this.input.resolveInstructions(effectiveOptions)
      : (effectiveOptions.systemPrompt ?? '');
    signal.throwIfAborted();
    const entry = await this.open(host, effectiveOptions, signal, instructions);
    let session: Contract.OpenSessionResult;
    try {
      session = await entry.opened;
    } finally {
      entry.pendingTurns -= 1;
    }
    if (!session.ok) {
      throw new SessionFailure(
        session.code,
        session.reason,
        session.code === 'resume_requires_history' ? session.identityStatus : undefined,
      );
    }
    const requiresExactResume =
      this.input.requireExactResume ||
      options.requireExactResume ||
      this.input.provider.requiresExactSavedResume?.(options);
    const requestedResume = requiresExactResume ? host.resumeNativeSessionId : undefined;
    const checksResumeAtStart = this.input.passHostOptions && this.input.provider.checksExactResumeBeforeInput;
    if (
      requestedResume &&
      !checksResumeAtStart &&
      (session.binding.state !== 'bound' || session.binding.nativeSessionId !== requestedResume)
    )
      throw new SessionFailure('resume_unavailable');
    const invocation = {
      invocationId: options.invocationId,
      callbackEnv: options.callbackEnv ?? {},
      mcpServers: this.input.resolveMcpServers?.(options) ?? [],
      ...(options.toolExecutionPolicy ? { toolExecutionPolicy: options.toolExecutionPolicy } : {}),
      ...(options.requiredTools ? { requiredTools: options.requiredTools } : {}),
    };
    if (this.active.has(host.sessionId)) throw new SessionFailure('session_busy');
    if (session.binding.state === 'bound') metadata.sessionId = session.binding.nativeSessionId;
    if (
      prompt.kind === 'deferred' &&
      this.input.provider.capabilities(host.sessionId).continuityEvidence !== 'pre_send'
    )
      throw new SessionFailure('continuity_preflight_unsupported');
    if (signal.aborted) throw new SessionFailure('cancelled');
    this.active.add(host.sessionId);
    const live: LiveTurn = {
      sessionId: host.sessionId,
      turn: { invocationId: invocation.invocationId },
      accepting: true,
      receipts: new Map(),
    };
    const startOptions =
      requestedResume && checksResumeAtStart
        ? { ...effectiveOptions, requireExactResume: true, sessionId: requestedResume }
        : effectiveOptions;
    return { host, entry, session, invocation, live, startOptions };
  }
  private failure(error: unknown): SessionFailure {
    if (error instanceof SessionFailure) return error;
    return new SessionFailure('session_contract_failed', error instanceof Error ? error.message : String(error));
  }
  private async *run(prompt: Contract.PromptSource, options?: InvokeOptions): AsyncIterable<AgentMessage> {
    const metadata: MessageMetadata = {
      ...(this.input.metadata ?? { provider: 'session-contract', model: 'unknown' }),
    };
    if (this.input.provider.usesExecutionPreferences) {
      metadata.model = options?.executionPreferences?.model || 'unknown';
    }
    const signal = options?.signal ?? new AbortController().signal;
    let live: LiveTurn | undefined;
    let startMayHaveAccepted = false;
    let terminal: AgentMessage | undefined;
    let completionReceiptFailed = false;
    try {
      const prepared = await this.prepare(options, signal, prompt, metadata);
      live = prepared.live;
      const { host, entry, session, invocation, startOptions } = prepared;
      const usesExecutionPreferences = this.input.provider.usesExecutionPreferences;
      const fallback = session.resumeFallback;
      if (fallback) {
        delete session.resumeFallback;
        yield this.message('system_info', metadata, {
          content: JSON.stringify({
            type: fallback.reason === 'unavailable' ? 'session_resume_fresh_start' : 'l0_resume_fresh_start',
            ...fallback,
          }),
        });
      }
      startMayHaveAccepted = true;
      const started = await this.input.provider.startTurn(
        host.sessionId,
        { invocation, prompt, ...(this.input.passHostOptions ? { hostOptions: startOptions } : {}) },
        signal,
      );
      if (!started.ok) {
        if (usesExecutionPreferences && started.code === 'session_unavailable') entry.availability = 'unavailable';
        startMayHaveAccepted = false;
        throw new SessionFailure(started.code, started.reason);
      }
      live.turn = { ...started.turn, invocationId: live.turn.invocationId };
      if (!signal.aborted) this.register(live, metadata, options ?? {}, started.initialInputRead);
      for await (const message of this.consume(
        started.events,
        live,
        metadata,
        signal,
        session,
        options?.onRecallInputUpdate,
      )) {
        if (message.type === 'done') {
          if (usesExecutionPreferences && message.errorCode === 'session_unavailable')
            entry.availability = 'unavailable';
          terminal = message;
          break;
        }
        yield message;
      }
    } catch (error) {
      const failure = signal.aborted && error === signal.reason ? new SessionFailure('cancelled') : this.failure(error);
      terminal = this.message('done', metadata, {
        errorCode: failure.code,
        ...(failure.code === 'cancelled' ? { providerOutcome: 'cancelled' as const } : {}),
        ...(startMayHaveAccepted && !(error instanceof HostProviderLaunchRejected)
          ? { providerTeardown: 'unconfirmed' as const }
          : {}),
      });
      if (!signal.aborted) {
        yield this.message('error', metadata, {
          errorCode: failure.code,
          error: failure.message,
          ...(failure.resumeIdentityStatus ? { resumeIdentityStatus: failure.resumeIdentityStatus } : {}),
        });
      }
    } finally {
      if (live) {
        this.active.delete(live.sessionId);
        this.close(live);
        const pendingReceipts = [...live.receipts.values()];
        const writes = await Promise.allSettled(
          pendingReceipts.map(async ({ complete, completed }) => complete?.(completed ?? false)),
        );
        completionReceiptFailed = writes.some(
          (write, index) => write.status === 'rejected' && pendingReceipts[index]?.completed !== undefined,
        );
        live.receipts.clear();
      }
    }
    // A synthetic terminal uses the final session context; a provider terminal keeps its own usage fact.
    terminal ??= this.message('done', metadata, {
      errorCode: 'provider_stream_ended_without_done',
      providerTeardown: 'unconfirmed',
    });
    if (signal.aborted && !terminal.errorCode) {
      terminal.errorCode = 'cancelled';
      terminal.providerOutcome = 'cancelled';
    }
    if (completionReceiptFailed) {
      const errorCode = 'input_completion_receipt_failed';
      terminal.errorCode ??= errorCode;
      if (!signal.aborted)
        yield this.message('error', metadata, {
          errorCode,
          error: 'Could not save the provider input completion receipt',
        });
    }
    yield terminal;
  }
}
