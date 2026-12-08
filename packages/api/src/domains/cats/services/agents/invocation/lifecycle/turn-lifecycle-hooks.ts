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
} from '../../../../../plugin/declared/lifecycle/declared-lifecycle-hooks.js';

import {
  isProviderPresentationSettleResult,
  type LifecyclePresentationPermit,
  type ProviderPresentationObservation,
  type ProviderPresentationPlan,
  type ProviderPresentationPreparePayload,
  type ProviderPresentationScope,
  type TurnInitResultWithPresentation,
} from '../../../../../plugin/declared/lifecycle/lifecycle-provider-presentation.js';
export const LIFECYCLE_HOOK_DEADLINES = {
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
  permit?: LifecyclePresentationPermit,
) => boolean | Promise<boolean>;

type LifecycleHookLogger = Pick<import('fastify').FastifyBaseLogger, 'debug' | 'warn'>;

export interface PresentedSessionHookFragment {
  readonly fragment: SessionInitResult['fragments'][number];
  readonly lifetime: AbortSignal;
}

export interface PresentedLifecycleHookFragment {
  readonly invocationId: string;
  readonly fragment: TurnInitResult['fragments'][number];
  readonly binding: LifecycleHookBinding;
  readonly receipts: readonly LifecycleHookReceipt[];
}

export interface PreparedLifecyclePresentation {
  readonly scope: ProviderPresentationScope;
  readonly binding: LifecycleHookBinding;
  readonly sourceFacts: unknown;
  readonly plan: ProviderPresentationPlan;
}

export interface DeliveredLifecyclePresentation {
  readonly prepared: PreparedLifecyclePresentation;
  readonly opaqueRef: string;
}

type LifecycleHookInvocation = {
  readonly payload: LifecycleHookPayload;
  readonly permit?: LifecyclePresentationPermit;
};
type LifecycleHookSelection = {
  readonly deadline: number;
  forBinding(binding: LifecycleHookBinding): LifecycleHookInvocation | undefined;
};
export type ProviderPreparation = {
  readonly attemptRef: string;
  readonly sourceFacts: unknown;
  readonly deadline: number;
};
export class HostTurnLifecycleHooks {
  #activeTerminalCalls = 0;
  readonly #preparedPresentations = new WeakSet<PreparedLifecyclePresentation>();

  constructor(
    private readonly registry: LifecycleHookRegistry,
    private readonly authorize: LifecycleHookAuthorization,
    private readonly log?: LifecycleHookLogger,
  ) {}

  hasProviderPresentation(): boolean {
    return this.registry.bindings('turn.init').some(({ providerPresentation }) => providerPresentation);
  }

  async collectSessionInit(
    payload: SessionInitPayload,
    signal?: AbortSignal,
  ): Promise<readonly PresentedSessionHookFragment[]> {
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
            .filter((fragment) => fragment.text.length > 0)
            .map((fragment) => ({ fragment, lifetime: binding.lifetime })),
    );
  }

  async collectTurnInit(
    payload: TurnInitPayload,
    signal?: AbortSignal,
  ): Promise<readonly PresentedLifecycleHookFragment[]> {
    return (await this.collectTurnInitWithPresentation(payload, undefined, signal)).fragments;
  }

  async collectTurnInitWithPresentation(
    payload: TurnInitPayload,
    preparation?: ProviderPreparation,
    signal?: AbortSignal,
  ): Promise<{
    readonly fragments: readonly PresentedLifecycleHookFragment[];
    readonly presentations: readonly PreparedLifecyclePresentation[];
  }> {
    const fragments: PresentedLifecycleHookFragment[] = [];
    const presentations: PreparedLifecyclePresentation[] = [];
    const { maxFragments } = payload.presentationBudget;
    let remainingChars = payload.presentationBudget.maxChars;
    const hasRoom = () => fragments.length < maxFragments && remainingChars > 0;
    if (!hasRoom() && !preparation) return { fragments, presentations };
    const permit = preparation ? this.#preparationPermit(preparation) : undefined;
    const invocation: LifecycleHookSelection | undefined =
      preparation && permit
        ? {
            deadline: preparation.deadline,
            forBinding: (binding: LifecycleHookBinding): LifecycleHookInvocation | undefined =>
              binding.providerPresentation
                ? {
                    payload: {
                      ...payload,
                      presentation: { phase: 'prepare_presentation', attemptRef: preparation.attemptRef },
                    },
                    permit,
                  }
                : hasRoom()
                  ? { payload }
                  : undefined,
          }
        : undefined;
    for await (const { binding, result } of this.#collect('turn.init', payload, isTurnInitResult, signal, invocation)) {
      if (preparation && binding.providerPresentation) {
        const prepared = this.#acceptPresentationPlan(payload, binding, result, preparation);
        if (prepared) presentations.push(prepared);
      }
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
      if (!hasRoom() && !preparation) break;
    }
    if (signal?.aborted) return { fragments: [], presentations: [] };
    return {
      fragments: fragments.filter(({ binding }) => !binding.lifetime.aborted),
      presentations: presentations.filter(({ binding }) => !binding.lifetime.aborted),
    };
  }

  async prepareProviderPresentations(
    scope: ProviderPresentationScope,
    presentationBudget: TurnInitPayload['presentationBudget'],
    preparation: ProviderPreparation,
    signal?: AbortSignal,
  ): Promise<readonly PreparedLifecyclePresentation[]> {
    const permit = this.#preparationPermit(preparation);
    const payload: ProviderPresentationPreparePayload = {
      ...scope,
      phase: 'prepare_presentation',
      attemptRef: preparation.attemptRef,
      presentationBudget,
    };
    const presentations: PreparedLifecyclePresentation[] = [];
    for await (const { binding, result } of this.#collect('turn.init', payload, isTurnInitResult, signal, {
      deadline: preparation.deadline,
      forBinding: (binding) => (binding.providerPresentation ? { payload, permit } : undefined),
    })) {
      const prepared = this.#acceptPresentationPlan(scope, binding, result, preparation);
      if (prepared) presentations.push(prepared);
    }
    return signal?.aborted ? [] : presentations.filter(({ binding }) => !binding.lifetime.aborted);
  }

  async settleProviderPresentations(
    delivered: readonly DeliveredLifecyclePresentation[],
    observation: ProviderPresentationObservation,
    signal?: AbortSignal,
  ): Promise<readonly DeliveredLifecyclePresentation[]> {
    if (signal?.aborted) return [];
    const byPlan = new Map<PreparedLifecyclePresentation, Map<string, DeliveredLifecyclePresentation>>();
    for (const receipt of delivered) {
      const { prepared, opaqueRef } = receipt;
      if (!this.#preparedPresentations.has(prepared) || prepared.binding.lifetime.aborted) continue;
      const offer = prepared.plan.offers.find((candidate) => candidate.opaqueRef === opaqueRef);
      if (!offer || observation.occurredAt < offer.validFrom || observation.occurredAt >= offer.expiresAt) continue;
      const current = byPlan.get(prepared) ?? new Map<string, DeliveredLifecyclePresentation>();
      current.set(opaqueRef, receipt);
      byPlan.set(prepared, current);
    }
    const deadline = performance.now() + LIFECYCLE_HOOK_DEADLINES['turn.init'].actionMs;
    const settled = await Promise.all(
      [...byPlan].map(async ([prepared, receiptByRef]) => {
        this.#preparedPresentations.delete(prepared);
        const deliveredRefs = [...receiptByRef.keys()];
        const { attemptRef } = prepared.plan;
        const result = await this.#run(
          prepared.binding,
          { ...prepared.scope, phase: 'settle_presentation', attemptRef, deliveredRefs },
          deadline,
          signal,
          { phase: 'settle_presentation', attemptRef, deliveredRefs, observation, sourceFacts: prepared.sourceFacts },
        );
        if (!isProviderPresentationSettleResult(result)) return [];
        if (result.settledRefs.some((ref) => !receiptByRef.has(ref))) return [];
        const confirmed = new Set(result.settledRefs);
        return [...receiptByRef].flatMap(([ref, receipt]) => (confirmed.has(ref) ? [receipt] : []));
      }),
    );
    return signal?.aborted ? [] : settled.flat().filter(({ prepared }) => !prepared.binding.lifetime.aborted);
  }

  #preparationPermit(preparation: ProviderPreparation): LifecyclePresentationPermit {
    return { phase: 'prepare_presentation', attemptRef: preparation.attemptRef, sourceFacts: preparation.sourceFacts };
  }

  #acceptPresentationPlan(
    scope: ProviderPresentationScope,
    binding: LifecycleHookBinding,
    result: TurnInitResult,
    preparation: ProviderPreparation,
  ): PreparedLifecyclePresentation | undefined {
    const { presentationPlan: plan } = result as TurnInitResultWithPresentation;
    if (plan?.attemptRef !== preparation.attemptRef) return;
    const slots = [...plan.offers, ...plan.omitted];
    if (new Set(slots.map(({ opaqueRef }) => opaqueRef)).size !== slots.length) return;
    if (slots.some(({ validFrom, expiresAt }) => validFrom >= expiresAt)) return;
    if (plan.offers.some(({ expiresAt, envelope }) => envelope.admission.expiresAt !== expiresAt)) return;
    const { ownerUserId, threadId, catId, invocationId, sessionEpoch } = scope;
    const prepared = {
      binding,
      scope: { ownerUserId, threadId, catId, invocationId, sessionEpoch },
      sourceFacts: preparation.sourceFacts,
      plan: structuredClone(plan),
    };
    this.#preparedPresentations.add(prepared);
    return prepared;
  }
  async revalidateTurnFragments(
    payload: TurnInitPayload,
    fragments: readonly PresentedLifecycleHookFragment[],
    signal: AbortSignal,
    deadline: number,
  ): Promise<readonly PresentedLifecycleHookFragment[]> {
    const bindings = new Set(fragments.map(({ binding }) => binding));
    const current = new Set<PresentedLifecycleHookFragment>();
    for (const binding of bindings) {
      const entries = fragments.filter((entry) => entry.binding === binding);
      if (signal.aborted || performance.now() >= deadline) break;
      if (binding.lifetime.aborted) continue;
      const sourceEntries = entries.filter(({ fragment, receipts }) => fragment.sourceRefs?.length || receipts.length);
      if (!sourceEntries.length) {
        if (await this.authorize(payload, binding, signal)) {
          entries.forEach((entry) => {
            current.add(entry);
          });
        }
        continue;
      }
      const validation = await this.#run(
        binding,
        {
          ...payload,
          turnSignals: {
            ...payload.turnSignals,
            lifecycleValidation: {
              fragments: sourceEntries.map(({ fragment, receipts }) => ({
                id: fragment.id,
                presentationKey: fragment.presentationKey,
                opaqueRefs: receipts.map(({ opaqueRef }) => opaqueRef),
              })),
            },
          },
        },
        deadline,
        signal,
      );
      if (!isTurnInitResult(validation)) continue;
      for (const entry of entries) {
        const { fragment } = entry;
        if (
          !sourceEntries.includes(entry) ||
          validation.fragments.some(
            (output) =>
              output.id === fragment.id &&
              output.tier === fragment.tier &&
              output.text.slice(0, output.maxChars) === fragment.text &&
              output.presentationKey === fragment.presentationKey &&
              entry.receipts.every((receipt) =>
                validation.receipts?.some(
                  (ref) => ref.hookId === receipt.hookId && ref.opaqueRef === receipt.opaqueRef,
                ),
              ) &&
              JSON.stringify(output.sourceRefs ?? []) === JSON.stringify(fragment.sourceRefs ?? []),
          )
        )
          current.add(entry);
      }
    }
    return fragments.filter((entry) => current.has(entry) && !entry.binding.lifetime.aborted);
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
      const deadline = performance.now() + LIFECYCLE_HOOK_DEADLINES['turn.ended'].totalMs;
      queueMicrotask(() => {
        void this.#run(binding, { ...payload, deliveredReceipts }, deadline).finally(() => {
          this.#activeTerminalCalls -= 1;
        });
      });
    }
  }

  async *#collect<Result>(
    hook: 'session.init' | 'turn.init',
    payload: LifecycleHookPayload,
    isResult: (value: unknown) => value is Result,
    signal?: AbortSignal,
    selection?: LifecycleHookSelection,
  ) {
    const { actionMs, totalMs } = LIFECYCLE_HOOK_DEADLINES[hook];
    const deadline = Math.min(selection?.deadline ?? Infinity, performance.now() + totalMs);
    const elapsedByInstance = new Map<string, number>();
    for (const binding of this.registry.bindings(hook)) {
      const started = performance.now();
      if (started >= deadline || signal?.aborted) break;
      const elapsed = elapsedByInstance.get(binding.pluginInstanceId) ?? 0;
      if (elapsed >= actionMs) continue;
      const invocation: LifecycleHookInvocation | undefined = selection ? selection.forBinding(binding) : { payload };
      if (!invocation) continue;
      const output = await this.#run(
        binding,
        invocation.payload,
        Math.min(deadline, started + actionMs - elapsed),
        signal,
        invocation.permit,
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
    permit?: LifecyclePresentationPermit,
  ): Promise<unknown> {
    const now = performance.now();
    const limit = Math.min(
      binding.timeoutMs ?? Infinity,
      LIFECYCLE_HOOK_DEADLINES[binding.hook].actionMs,
      deadline - now,
    );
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
        const scopedPermit = permit && { ...permit, contributionId: binding.contributionId };
        if (!(await this.authorize(payload, binding, signal, scopedPermit))) return;
        signal.throwIfAborted();
        if (performance.now() >= now + limit) return;
        return binding.invoke(structuredClone(payload), signal, scopedPermit);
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
