import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { type FrozenL0Input, freezeL0Input } from '@cat-cafe/shared/l0-input';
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
import {
  type PromptHookDiagnostic,
  recordPromptHookDiagnostic,
} from '../../../../../plugin/declared/lifecycle/prompt-hook-diagnostics.js';
import { mapToPresentation } from '../../../session/context/context-presentation.js';
import { projectInvocationToolObservations } from '../../../tool-usage/invocation-tool-observations.js';
import { INVOCATION_OBSERVATION_EVENT_WINDOW, type ToolEventLog } from '../../../tool-usage/ToolEventLog.js';
import type { OpeningIdentityReader } from '../../providers/l0-input-capture.js';
import type { ContextWindowSupplement } from '../../routing/context-transport.js';
import { preflightRace } from '../invoke-helpers.js';
import { isCurrentAdmission, promptGenerationId } from '../provider-presentation-delivery.js';

export const TURN_LIFECYCLE_DEADLINES = {
  'session.init': { actionMs: 300, totalMs: 500 },
  'turn.init': { actionMs: 400, totalMs: 600 },
  'turn.ended': { actionMs: 5_000, totalMs: 5_000 },
} as const;

// Terminal notifications never queue behind a plugin or block the conversation.
const MAX_TERMINAL_CALLS = 32;
const MAX_SESSION_IDENTITY_FRAGMENT_CHARS = 2_000;
const MAX_SESSION_IDENTITY_CHARS = 4_000;

export type LifecycleHookAuthorization = (
  payload: LifecycleHookPayload,
  binding: LifecycleHookBinding,
  signal: AbortSignal,
) => boolean | Promise<boolean>;

type LifecycleHookLogger = Pick<import('fastify').FastifyBaseLogger, 'debug' | 'warn'>;

export type NativeSessionFragment = SessionInitResult['fragments'][number] & {
  readonly lifetime: AbortSignal;
  readonly complete: boolean;
  readonly observationOnly?: true;
};

export function projectNativeOpeningL0(input: FrozenL0Input | undefined, fragments?: readonly NativeSessionFragment[]) {
  const writable = fragments?.filter(({ observationOnly, lifetime }) => !observationOnly && !lifetime.aborted) ?? [];
  const snapshot =
    input && writable.length
      ? freezeL0Input({
          ...input,
          variables: {
            ...input.variables,
            IDENTITY_BLOCK: [input.variables.IDENTITY_BLOCK, ...writable.map(({ text }) => text)]
              .filter(Boolean)
              .join('\n\n'),
          },
        })
      : input;
  return { snapshot, writable };
}

/** Tie a cold handoff to writer revocation until the transport acknowledges it. */
export function holdPendingNativeOpening(writable: readonly NativeSessionFragment[], caller: AbortSignal) {
  const withdrawal = new AbortController();
  const lifetimes = new Set(writable.map(({ lifetime }) => lifetime));
  const listeners = [...lifetimes].map((lifetime) => addAbortListener(lifetime, () => withdrawal.abort()));
  const release = () => listeners.splice(0).forEach((listener) => listener[Symbol.dispose]());
  return {
    signal: AbortSignal.any([caller, withdrawal.signal]),
    get withdrawn() {
      return withdrawal.signal.aborted;
    },
    release,
    [Symbol.dispose]: release,
  };
}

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
    private readonly readOpeningIdentity?: OpeningIdentityReader,
  ) {}

  async collectNativeOpening(payload: SessionInitPayload, caller?: AbortSignal) {
    let identityRead: ReturnType<OpeningIdentityReader> | undefined;
    if (payload.scope === 'owner' && !caller?.aborted && this.readOpeningIdentity) {
      const deadline = AbortSignal.timeout(TURN_LIFECYCLE_DEADLINES['session.init'].actionMs);
      const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
      identityRead = preflightRace(
        this.readOpeningIdentity(payload.ownerUserId, payload.catId, signal),
        'opening-identity',
        signal,
      ).catch(() => {
        if (!caller?.aborted)
          this.log?.warn(
            { catId: payload.catId, threadId: payload.threadId },
            'Opening identity unavailable during admission',
          );
        return [];
      });
    }
    const [identitySections, fragments] = await Promise.all([
      identityRead,
      this.#collectSessionInit(payload, caller, identityRead),
    ]);
    return { identitySections, fragments };
  }

  collectSessionInit(payload: SessionInitPayload, signal?: AbortSignal): Promise<readonly NativeSessionFragment[]> {
    return this.#collectSessionInit(payload, signal);
  }

  async #collectSessionInit(
    payload: SessionInitPayload,
    signal?: AbortSignal,
    canonicalIdentitySections?: Promise<readonly string[]>,
  ): Promise<readonly NativeSessionFragment[]> {
    const results: { readonly binding: LifecycleHookBinding; readonly result: SessionInitResult }[] = [];
    for await (const entry of this.#collect('session.init', payload, isSessionInitResult, signal)) {
      results.push(entry);
    }
    const canonicalSections = payload.scope === 'owner' ? await canonicalIdentitySections : undefined;
    if (signal?.aborted) return [];
    let remainingIdentityChars = MAX_SESSION_IDENTITY_CHARS;
    return results.flatMap(({ binding, result }) => {
      if (binding.lifetime.aborted) return [];
      return result.fragments.flatMap((fragment): NativeSessionFragment | [] => {
        if (!fragment.text) return [];
        const { lifetime } = binding;
        if (fragment.section !== 'identity_context') {
          const text = fragment.text.slice(0, fragment.maxChars);
          return Object.freeze({ ...fragment, text, lifetime, complete: text.length === fragment.text.length });
        }
        const observationOnly = !binding.sessionIdentityWrite;
        if (observationOnly && !(binding.catalogVerified && canonicalSections?.includes(fragment.text))) {
          this.#logFailure(binding, 'unauthorized_section', payload);
          return [];
        }
        const limit = Math.min(
          MAX_SESSION_IDENTITY_FRAGMENT_CHARS,
          remainingIdentityChars,
          fragment.maxChars ?? Infinity,
        );
        if (fragment.text.length > limit) {
          this.#logFailure(binding, 'over_budget', payload);
          return [];
        }
        remainingIdentityChars -= fragment.text.length;
        const presented = { ...fragment, lifetime, complete: true };
        return observationOnly
          ? Object.freeze({ ...presented, observationOnly: true as const })
          : Object.freeze(presented);
      });
    });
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
    const deadline = performance.now() + TURN_LIFECYCLE_DEADLINES['turn.init'].actionMs;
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
    const deadline = performance.now() + TURN_LIFECYCLE_DEADLINES['turn.init'].actionMs;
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
          this.#logFailure(binding, 'invalid_result', scope);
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
        this.#logFailure(binding, 'dispatch_budget', payload);
        continue;
      }
      const deliveredReceipts = delivered
        .filter(
          (entry) =>
            entry.invocationId === payload.invocationId &&
            this.registry.ownsActiveLifetime(binding, entry.binding.lifetime),
        )
        .flatMap((entry) => entry.receipts);
      const observedSessionFragments = observed
        .filter(({ lifetime }) => this.registry.ownsActiveLifetime(binding, lifetime))
        .map(({ id, fingerprint, requestGenerationId, observedAt }) => ({
          id,
          fingerprint,
          requestGenerationId,
          observedAt,
        }));
      this.#activeTerminalCalls += 1;
      const deadline = performance.now() + TURN_LIFECYCLE_DEADLINES['turn.ended'].totalMs;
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
    const { actionMs, totalMs } = TURN_LIFECYCLE_DEADLINES[hook];
    const deadline = performance.now() + totalMs;
    const elapsedByInstance = new Map<string, number>();
    for (const binding of this.registry.bindings(hook)) {
      if ('triggerMessage' in payload && payload.triggerMessage.origin === 'system' && !binding.providerPresentation)
        continue;
      const started = performance.now();
      if (signal?.aborted) break;
      const elapsed = elapsedByInstance.get(binding.pluginInstanceId) ?? 0;
      if (started >= deadline || elapsed >= actionMs) {
        if (hook === 'session.init') this.#logFailure(binding, 'dispatch_budget', payload);
        else if (started >= deadline) break;
        continue;
      }
      const output = await this.#run(
        binding,
        forBinding?.(binding) ?? payload,
        Math.min(deadline, started + actionMs - elapsed),
        signal,
      );
      elapsedByInstance.set(binding.pluginInstanceId, elapsed + performance.now() - started);
      if (isResult(output)) yield { binding, result: output };
      else if (output !== undefined) this.#logFailure(binding, 'invalid_result', payload);
    }
  }

  async #run(
    binding: LifecycleHookBinding,
    payload: LifecycleHookPayload,
    deadline: number,
    caller?: AbortSignal,
  ): Promise<unknown> {
    const now = performance.now();
    const actionDeadline = Math.min(
      deadline,
      now + (binding.timeoutMs ?? Infinity),
      now + TURN_LIFECYCLE_DEADLINES[binding.hook].actionMs,
    );
    if (binding.lifetime.aborted || caller?.aborted) return;
    if (actionDeadline <= now) {
      this.#logFailure(binding, 'deadline', payload);
      return;
    }
    const timerController = new AbortController();
    const signal = AbortSignal.any([binding.lifetime, timerController.signal, ...(caller ? [caller] : [])]);
    let timer = setTimeout(
      function expire() {
        // A timer may run before the monotonic deadline that governs the shared action budget.
        const remaining = actionDeadline - performance.now();
        if (remaining > 0) timer = setTimeout(expire, Math.ceil(remaining));
        else timerController.abort();
      },
      Math.ceil(actionDeadline - now),
    );
    let listener: Disposable | undefined;
    return Promise.race([
      new Promise<never>((_, reject) => {
        listener = addAbortListener(signal, () => reject(signal.reason));
      }),
      (async () => {
        if (!(await this.authorize(payload, binding, signal))) return;
        signal.throwIfAborted();
        if (performance.now() >= actionDeadline) return;
        return binding.invoke(structuredClone(payload), signal);
      })(),
    ])
      .then((value) => {
        if (performance.now() >= actionDeadline) {
          timerController.abort();
          this.#logFailure(binding, 'deadline', payload);
          return;
        }
        return signal.aborted ? undefined : value;
      })
      .catch(() => {
        if (!binding.lifetime.aborted && !caller?.aborted) {
          this.#logFailure(binding, timerController.signal.aborted ? 'deadline' : 'action_failed', payload);
        }
      })
      .finally(() => {
        clearTimeout(timer);
        listener?.[Symbol.dispose]();
      });
  }

  #logFailure(
    binding: LifecycleHookBinding,
    reason: PromptHookDiagnostic['reason'],
    scope: Pick<SessionInitPayload, 'ownerUserId' | 'threadId' | 'catId'> &
      Partial<Pick<SessionInitPayload, 'sessionEpoch'>>,
  ): void {
    const { threadId, catId, sessionEpoch } = scope;
    const fields = {
      hook: binding.hook,
      pluginId: binding.pluginId,
      contributionId: binding.contributionId,
      reason,
      threadId,
      catId,
      sessionEpoch,
    };
    if (binding.hook === 'session.init' || binding.hook === 'turn.init')
      recordPromptHookDiagnostic(binding, reason, scope.ownerUserId);
    if (binding.hook === 'turn.ended' || (binding.hook === 'session.init' && reason !== 'unauthorized_section')) {
      this.log?.warn(fields, 'Lifecycle hook skipped');
    } else this.log?.debug(fields, 'Lifecycle hook skipped');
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
