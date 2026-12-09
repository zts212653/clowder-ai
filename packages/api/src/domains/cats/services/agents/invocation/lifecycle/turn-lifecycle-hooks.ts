import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import {
  isSessionInitResult,
  isTurnInitResult,
  isTurnProviderSettleResult,
  type LifecycleFragmentValidation,
  type LifecycleHookReceipt,
  type SessionInitPayload,
  type SessionInitResult,
  type TurnEndedPayload,
  type TurnInitPayload,
  type TurnInitResult,
  type TurnProviderSettlePayload,
} from '@clowder-ai/plugin-contract';
import { estimateTokens } from '../../../../../../utils/token-counter.js';
import type {
  LifecycleHookBinding,
  LifecycleHookPayload,
  LifecycleHookRegistry,
} from '../../../../../plugin/declared/lifecycle/declared-lifecycle-hooks.js';
import { dispatchLifecycleNotification } from '../../../../../plugin/declared/lifecycle/dispatch-lifecycle-notification.js';
import { mapToPresentation } from '../../../session/context/context-presentation.js';
import { projectInvocationToolObservations } from '../../../tool-usage/invocation-tool-observations.js';
import { INVOCATION_OBSERVATION_EVENT_WINDOW, type ToolEventLog } from '../../../tool-usage/ToolEventLog.js';
import type { ContextWindowSupplement } from '../../routing/context-transport.js';
import { isCurrentAdmission, promptGenerationId } from '../provider-presentation-delivery.js';

const DEADLINES = {
  'session.init': { actionMs: 300, totalMs: 500 },
  'turn.init': { actionMs: 400, totalMs: 600 },
  'turn.ended': { actionMs: 5_000, totalMs: 5_000 },
} as const;

// Terminal notifications never queue behind a plugin or block the conversation.
const MAX_TERMINAL_CALLS = 32;

export type LifecycleHookAuthorization = (
  payload: LifecycleHookPayload,
  binding: LifecycleHookBinding,
  signal: AbortSignal,
) => boolean | Promise<boolean>;

type LifecycleHookLogger = Pick<import('fastify').FastifyBaseLogger, 'debug' | 'warn'>;

export type AdmittedSessionFragment = SessionInitResult['fragments'][number] & {
  readonly lifetime: AbortSignal;
  readonly complete: boolean;
};

export type ObservedSessionFragment = NonNullable<TurnEndedPayload['observedSessionFragments']>[number] & {
  readonly lifetime: AbortSignal;
};

export interface PresentedLifecycleHookFragment {
  readonly invocationId: string;
  readonly fragment: TurnInitResult['fragments'][number];
  readonly binding: LifecycleHookBinding;
  readonly receipts: readonly LifecycleHookReceipt[];
  readonly provider?: {
    readonly scope: Pick<
      TurnProviderSettlePayload,
      'ownerUserId' | 'threadId' | 'catId' | 'invocationId' | 'sessionEpoch' | 'attemptRef'
    >;
    readonly ref: string;
    readonly expiresAt: number;
    readonly pointerSubject?: string;
    readonly revalidate?: true;
  };
}

export interface SubmittedLifecyclePrompt {
  readonly requestGenerationId: string;
  readonly body: string;
  readonly needsTransportAck: boolean;
  readonly fragments: readonly PresentedLifecycleHookFragment[];
}

export function observeLifecyclePrompt(
  submitted: SubmittedLifecyclePrompt | undefined,
  requestGenerationId: string,
  acknowledgedBody?: string,
) {
  if (
    submitted?.requestGenerationId !== requestGenerationId ||
    (acknowledgedBody === undefined ? submitted.needsTransportAck : acknowledgedBody !== submitted.body)
  )
    return null;
  return {
    fragments: submitted.fragments,
    delivery: { generationId: promptGenerationId(submitted.body), occurredAt: Date.now() },
  };
}

export class HostTurnLifecycleHooks {
  #activeTerminalCalls = 0;

  constructor(
    private readonly registry: LifecycleHookRegistry,
    private readonly authorize: LifecycleHookAuthorization,
    private readonly log?: LifecycleHookLogger,
  ) {}

  async collectSessionInit(
    payload: SessionInitPayload,
    signal?: AbortSignal,
  ): Promise<readonly AdmittedSessionFragment[]> {
    const results: { readonly binding: LifecycleHookBinding; readonly result: SessionInitResult }[] = [];
    for await (const entry of this.#collect('session.init', payload, isSessionInitResult, signal)) {
      results.push(entry);
    }
    if (signal?.aborted) return [];
    return results.flatMap(({ binding, result }) =>
      binding.lifetime.aborted
        ? []
        : result.fragments
            .filter((fragment) => fragment.text.length > 0)
            .map((fragment) =>
              Object.freeze({
                ...fragment,
                text: fragment.text.slice(0, fragment.maxChars),
                lifetime: binding.lifetime,
                complete: fragment.maxChars === undefined || fragment.text.length <= fragment.maxChars,
              }),
            ),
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
    const attemptRef = randomUUID();
    const { ownerUserId, threadId, catId, invocationId, sessionEpoch } = payload;
    const dedupe = new Set<string>();
    for await (const { binding, result } of this.#collect('turn.init', payload, isTurnInitResult, signal, (binding) =>
      binding.providerPresentation
        ? { ...payload, presentation: { phase: 'prepare_presentation', attemptRef } }
        : payload,
    )) {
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
      if (binding.providerPresentation && result.presentationPlan?.attemptRef === attemptRef) {
        const now = Date.now();
        const refs = new Set<string>();
        for (const { envelope, validFrom, expiresAt, opaqueRef, revalidate } of result.presentationPlan.offers) {
          if (!hasRoom()) break;
          const { admission } = envelope;
          if (
            refs.has(opaqueRef) ||
            dedupe.has(admission.dedupeKey) ||
            now < validFrom ||
            expiresAt !== admission.expiresAt ||
            !isCurrentAdmission(
              { ...envelope, receipt: null },
              {
                ownerUserId,
                threadId,
                invocationId,
                consumerCatId: catId,
                now,
                surface: 'dynamic_context',
              },
            )
          )
            continue;
          const { presentation } = mapToPresentation(envelope.candidate);
          const segment = presentation === 'omit' ? undefined : envelope.segments[presentation];
          if (!segment || segment.length > remainingChars || estimateTokens(segment) > admission.tokenBudget) continue;
          refs.add(opaqueRef);
          dedupe.add(admission.dedupeKey);
          remainingChars -= segment.length;
          fragments.push({
            invocationId,
            binding,
            receipts: [],
            fragment: { id: opaqueRef, tier: 'context', text: segment, sourceRefs: admission.sourceRefs },
            provider: {
              scope: { ownerUserId, threadId, catId, invocationId, sessionEpoch, attemptRef },
              ref: opaqueRef,
              expiresAt,
              ...(revalidate && { revalidate }),
              ...(presentation === 'pointer' ? { pointerSubject: admission.subjectKey } : {}),
            },
          });
        }
      }
      if (!hasRoom()) break;
    }
    if (signal?.aborted) return [];
    return fragments.filter(({ binding }) => !binding.lifetime.aborted);
  }

  async revalidateTurnInit(
    payload: TurnInitPayload,
    fragments: readonly PresentedLifecycleHookFragment[],
    signal?: AbortSignal,
  ): Promise<boolean> {
    const requests = new Map<LifecycleHookBinding, LifecycleFragmentValidation['fragments'][number][]>();
    for (const { binding, fragment, receipts, provider } of fragments) {
      if (binding.lifetime.aborted) return false;
      const presentationKey = provider?.revalidate ? provider.ref : fragment.presentationKey;
      const opaqueRefs = provider?.revalidate ? [provider.ref] : receipts.map(({ opaqueRef }) => opaqueRef);
      if (!presentationKey || !opaqueRefs.length) continue;
      const entry = { id: fragment.id, presentationKey, opaqueRefs };
      const request = requests.get(binding);
      if (request) request.push(entry);
      else requests.set(binding, [entry]);
    }
    const deadline = performance.now() + DEADLINES['turn.init'].actionMs;
    const results = await Promise.all(
      [...requests].map(async ([binding, fragments]) => {
        const result = await this.#run(
          binding,
          {
            ...payload,
            turnSignals: { ...payload.turnSignals, lifecycleValidation: { fragments } },
          },
          deadline,
          signal,
        );
        return (
          isTurnInitResult(result) &&
          fragments.every(({ id }) => result.fragments.some((fragment) => fragment.id === id))
        );
      }),
    );
    return (
      !signal?.aborted &&
      results.every(Boolean) &&
      fragments.every(
        ({ binding, provider }) => !binding.lifetime.aborted && (!provider || provider.expiresAt > Date.now()),
      )
    );
  }

  async settleProviderDelivery(
    fragments: readonly PresentedLifecycleHookFragment[],
    delivery: NonNullable<TurnProviderSettlePayload['delivery']>,
    signal?: AbortSignal,
  ) {
    const admitted = new Map<
      LifecycleHookBinding,
      { scope: NonNullable<PresentedLifecycleHookFragment['provider']>['scope']; refs: string[] }
    >();
    for (const { binding, provider } of fragments) {
      if (!provider || provider.expiresAt <= delivery.occurredAt) continue;
      const current = admitted.get(binding);
      if (current) current.refs.push(provider.ref);
      else admitted.set(binding, { scope: provider.scope, refs: [provider.ref] });
    }
    const deadline = performance.now() + DEADLINES['turn.init'].actionMs;
    await Promise.all(
      [...admitted].map(async ([binding, { scope, refs }]) => {
        const result = await this.#run(
          binding,
          {
            ...scope,
            phase: 'settle_presentation',
            deliveredRefs: refs,
            delivery,
          },
          deadline,
          signal,
        );
        if (
          result !== undefined &&
          (!isTurnProviderSettleResult(result) || result.settledRefs.some((ref) => !refs.includes(ref)))
        )
          this.#logFailure(binding, 'invalid_result');
      }),
    );
  }

  projectContextWindow(
    prompt: string,
    window: ContextWindowSupplement,
    fragments: readonly PresentedLifecycleHookFragment[],
  ) {
    const pointer = fragments.find(({ provider }) => provider?.pointerSubject === window.signal.subjectKey);
    return window.render(prompt, pointer?.fragment.sourceRefs?.length ?? 0);
  }

  async emitInvocationObservations(
    scope: { ownerUserId: string; threadId: string },
    invocations: readonly { invocationId: string; catId: string }[],
    toolEvents?: Pick<ToolEventLog, 'readRecentByThread'>,
  ): Promise<void> {
    if (!invocations.length || !this.registry.bindings('invocation.observed').length) return;
    try {
      const recorded = toolEvents
        ? await toolEvents.readRecentByThread(scope.threadId, INVOCATION_OBSERVATION_EVENT_WINDOW)
        : [];
      await Promise.all(
        invocations.map(async (invocation) => {
          const exactScope = { ...scope, ...invocation };
          const events = projectInvocationToolObservations(exactScope, recorded);
          await dispatchLifecycleNotification(
            this.registry,
            'invocation.observed',
            { ...exactScope, events },
            (pluginId, err) => {
              this.log?.warn({ pluginId, err }, 'Declared invocation observation hook failed');
            },
          );
        }),
      );
    } catch (error) {
      this.log?.warn({ err: error }, 'Could not read completed invocation diagnostics');
    }
  }

  emitTurnEnded(
    payload: Omit<TurnEndedPayload, 'deliveredReceipts' | 'observedSessionFragments'>,
    delivered: readonly PresentedLifecycleHookFragment[] = [],
    observed: readonly ObservedSessionFragment[] = [],
  ): void {
    for (const binding of this.registry.bindings('turn.ended')) {
      if (this.#activeTerminalCalls >= MAX_TERMINAL_CALLS) {
        this.#logFailure(binding, 'dispatch_budget');
        continue;
      }
      const deliveredReceipts = delivered
        .filter((entry) => entry.invocationId === payload.invocationId && entry.binding.lifetime === binding.lifetime)
        .flatMap((entry) => entry.receipts);
      const observedSessionFragments = observed
        .filter(({ lifetime }) => lifetime === binding.lifetime)
        .map(({ id, fingerprint, requestGenerationId, observedAt }) => ({
          id,
          fingerprint,
          requestGenerationId,
          observedAt,
        }));
      this.#activeTerminalCalls += 1;
      const deadline = performance.now() + DEADLINES['turn.ended'].totalMs;
      queueMicrotask(() => {
        void this.#run(
          binding,
          { ...payload, deliveredReceipts, ...(observedSessionFragments.length && { observedSessionFragments }) },
          deadline,
        ).finally(() => {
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
    forBinding?: (binding: LifecycleHookBinding) => SessionInitPayload | TurnInitPayload,
  ) {
    const { actionMs, totalMs } = DEADLINES[hook];
    const deadline = performance.now() + totalMs;
    const elapsedByInstance = new Map<string, number>();
    for (const binding of this.registry.bindings(hook)) {
      if ('triggerMessage' in payload && payload.triggerMessage.origin === 'system' && !binding.providerPresentation)
        continue;
      const started = performance.now();
      if (started >= deadline || signal?.aborted) break;
      const elapsed = elapsedByInstance.get(binding.pluginInstanceId) ?? 0;
      if (elapsed >= actionMs) continue;
      const output = await this.#run(
        binding,
        forBinding?.(binding) ?? payload,
        Math.min(deadline, started + actionMs - elapsed),
        signal,
      );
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
