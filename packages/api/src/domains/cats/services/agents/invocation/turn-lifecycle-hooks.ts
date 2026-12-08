import { addAbortListener } from 'node:events';
import {
  isSessionInitResult,
  isTurnInitResult,
  type LifecycleHookReceipt,
  type SessionInitPayload,
  type SessionInitResult,
  type TurnEndedPayload,
  type TurnInitPayload,
  type TurnInitResult,
} from '@clowder-ai/plugin-contract';
import type {
  LifecycleHookBinding,
  LifecycleHookPayload,
  LifecycleHookRegistry,
} from '../../../../plugin/declared/declared-lifecycle-hooks.js';

const DEADLINES = {
  'session.init': { actionMs: 300, totalMs: 500 },
  'turn.init': { actionMs: 400, totalMs: 600 },
  'turn.ended': { actionMs: 5_000, totalMs: 5_000 },
} as const;

// Terminal notifications never queue behind a plugin or block the conversation.
const MAX_TERMINAL_CALLS = 32;

type LifecycleHookAuthorization = (
  payload: LifecycleHookPayload,
  binding: LifecycleHookBinding,
  signal: AbortSignal,
) => boolean | Promise<boolean>;

type LifecycleHookLogger = Pick<import('fastify').FastifyBaseLogger, 'debug' | 'warn'>;

export interface PresentedLifecycleHookFragment {
  readonly invocationId: string;
  readonly fragment: TurnInitResult['fragments'][number];
  readonly binding: LifecycleHookBinding;
  readonly receipts: readonly LifecycleHookReceipt[];
}

export class HostTurnLifecycleHooks {
  #activeTerminalCalls = 0;

  constructor(
    private readonly registry: LifecycleHookRegistry,
    private readonly authorize: LifecycleHookAuthorization,
    private readonly log?: LifecycleHookLogger,
  ) {}

  async collectSessionInit(payload: SessionInitPayload, signal?: AbortSignal): Promise<SessionInitResult['fragments']> {
    const results: { readonly binding: LifecycleHookBinding; readonly result: SessionInitResult }[] = [];
    for await (const entry of this.#collect('session.init', payload, isSessionInitResult, signal)) {
      results.push(entry);
    }
    if (signal?.aborted) return [];
    return results.flatMap(({ binding, result }) =>
      binding.lifetime.aborted
        ? []
        : result.fragments
            .map((fragment) => ({ ...fragment, text: fragment.text.slice(0, fragment.maxChars) }))
            .filter((fragment) => fragment.text.length > 0),
    );
  }

  async collectTurnInit(
    payload: TurnInitPayload,
    signal?: AbortSignal,
  ): Promise<readonly PresentedLifecycleHookFragment[]> {
    const fragments: PresentedLifecycleHookFragment[] = [];
    const { maxFragments } = payload.presentationBudget;
    let remainingChars = payload.presentationBudget.maxChars;
    const hasRoom = () => fragments.length < maxFragments && remainingChars > 0;
    if (!hasRoom()) return fragments;
    for await (const { binding, result } of this.#collect('turn.init', payload, isTurnInitResult, signal)) {
      for (const fragment of turnFragments(result)) {
        if (!hasRoom()) break;
        if (fragment.text.length > remainingChars) continue;
        remainingChars -= fragment.text.length;
        fragments.push({
          invocationId: payload.invocationId,
          fragment,
          binding,
          receipts: result.receipts?.filter((receipt) => receipt.hookId === fragment.id) ?? [],
        });
      }
      if (!hasRoom()) break;
    }
    if (signal?.aborted) return [];
    return fragments.filter(({ binding }) => !binding.lifetime.aborted);
  }

  emitTurnEnded(
    payload: Omit<TurnEndedPayload, 'deliveredReceipts'>,
    delivered: readonly PresentedLifecycleHookFragment[] = [],
  ): void {
    for (const binding of this.registry.bindings('turn.ended')) {
      if (this.#activeTerminalCalls >= MAX_TERMINAL_CALLS) {
        this.#logFailure(binding, 'dispatch_budget');
        continue;
      }
      const deliveredReceipts = delivered
        .filter((entry) => entry.invocationId === payload.invocationId && entry.binding.lifetime === binding.lifetime)
        .flatMap((entry) => entry.receipts);
      this.#activeTerminalCalls += 1;
      const deadline = performance.now() + DEADLINES['turn.ended'].totalMs;
      queueMicrotask(() => {
        void this.#run(binding, { ...payload, deliveredReceipts }, deadline).finally(() => {
          this.#activeTerminalCalls -= 1;
        });
      });
    }
  }

  async *#collect<Result>(
    hook: 'session.init' | 'turn.init',
    payload: SessionInitPayload | TurnInitPayload,
    isResult: (value: unknown) => value is Result,
    signal?: AbortSignal,
  ) {
    const { actionMs, totalMs } = DEADLINES[hook];
    const deadline = performance.now() + totalMs;
    const elapsedByInstance = new Map<string, number>();
    for (const binding of this.registry.bindings(hook)) {
      const started = performance.now();
      if (started >= deadline || signal?.aborted) break;
      const elapsed = elapsedByInstance.get(binding.pluginInstanceId) ?? 0;
      if (elapsed >= actionMs) continue;
      const output = await this.#run(binding, payload, Math.min(deadline, started + actionMs - elapsed), signal);
      elapsedByInstance.set(binding.pluginInstanceId, elapsed + performance.now() - started);
      if (isResult(output)) yield { binding, result: output };
      else if (output !== undefined) this.#logFailure(binding, 'invalid_result');
    }
  }

  async #run(
    binding: LifecycleHookBinding,
    payload: LifecycleHookPayload,
    deadline: number,
    caller?: AbortSignal,
  ): Promise<unknown> {
    const now = performance.now();
    const limit = Math.min(binding.timeoutMs ?? Infinity, DEADLINES[binding.hook].actionMs, deadline - now);
    if (binding.lifetime.aborted || caller?.aborted || limit <= 0) return;
    const timerController = new AbortController();
    const signal = AbortSignal.any([binding.lifetime, timerController.signal, ...(caller ? [caller] : [])]);
    const timer = setTimeout(() => timerController.abort(), Math.ceil(limit));
    let listener: Disposable | undefined;
    return Promise.race([
      new Promise<never>((_, reject) => {
        listener = addAbortListener(signal, () => reject(signal.reason));
      }),
      (async () => {
        if (!(await this.authorize(payload, binding, signal))) return;
        signal.throwIfAborted();
        if (performance.now() >= now + limit) return;
        return binding.invoke(structuredClone(payload), signal);
      })(),
    ])
      .then((value) => {
        if (performance.now() >= now + limit) {
          timerController.abort();
          this.#logFailure(binding, 'deadline');
          return;
        }
        return signal.aborted ? undefined : value;
      })
      .catch(() => {
        if (!binding.lifetime.aborted && !caller?.aborted) {
          this.#logFailure(binding, timerController.signal.aborted ? 'deadline' : 'action_failed');
        }
      })
      .finally(() => {
        clearTimeout(timer);
        listener?.[Symbol.dispose]();
      });
  }

  #logFailure(binding: LifecycleHookBinding, reason: string): void {
    const fields = { hook: binding.hook, pluginId: binding.pluginId, contributionId: binding.contributionId, reason };
    if (binding.hook === 'turn.ended') this.log?.warn(fields, 'Lifecycle hook skipped');
    else this.log?.debug(fields, 'Lifecycle hook skipped');
  }
}

function* turnFragments(result: TurnInitResult) {
  const ids = new Set<string>();
  for (const fragment of result.fragments) {
    if (ids.has(fragment.id)) continue;
    ids.add(fragment.id);
    const text = fragment.text.slice(0, fragment.maxChars);
    if (text) yield { ...fragment, text };
  }
}
