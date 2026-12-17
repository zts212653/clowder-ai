import type { CatId } from './ids.js';

export type TurnExecutionKind = 'ordinary' | 'routing_guard' | 'watcher' | 'memory_curation';
export type TurnExecutionStatus = 'running' | 'succeeded' | 'failed' | 'canceled' | 'interrupted';
export type TurnExecutionTerminalStatus = Exclude<TurnExecutionStatus, 'running'>;

export interface TurnExecutionCausalRefs {
  /** Observation provenance; never a work Queue or Task carrier. */
  watcherSourceInvocationId?: string;
  /** F335 panel round that owns this watcher run; the bounded single-watcher recovery never adopts it. */
  watcherPanelRoundId?: string;
  /** Server-produced C provenance only; private execution binding/credentials never enter this ledger. */
  routingPreflight?: {
    stage: 'execution_preflight';
    observedAt: number;
    snapshotRef?: string;
    admission?: { stage: 'queue_admitted'; observedAt: number; snapshotRef?: string };
  };
  triggerMessageId?: string;
  routingGuardReason?: 'missing_routing_exit';
  /** Exact persisted message bodies present in this child's prompt. */
  coveredMessageIds?: string[];
}

/**
 * F117 KD-21: whether anyone but the child's own route commit may publish its streamed output.
 * Every child records its fence at creation: `open` when its dispatch carries no action fence, `gated`
 * when it does. Settlement (stop, restart, zombie reclaim, a thrown execution) keeps a gated draft
 * unpublished until the fence has `allowed` it, and never publishes a `rejected` output. A gated
 * fence only moves forward (gated → allowed → rejected); an open fence stays open.
 *
 * A record without the field was written before the fence existed. Settlement resolves its fence
 * from the parent invocation's action lease carrier, and withholds the draft when it cannot.
 */
export type TurnOutputFence = 'open' | 'gated' | 'allowed' | 'rejected';
export type TurnOutputFenceVerdict = Exclude<TurnOutputFence, 'open' | 'gated'>;

export interface CreateTurnExecutionInput {
  invocationId: string;
  parentInvocationId: string;
  threadId: string;
  userId: string;
  catId: CatId;
  executionKind: TurnExecutionKind;
  /** A long-lived carrier ending does not complete the sources it read. */
  queueCompletionPolicy?: 'explicit_source';
  /** Host writes entry before invoking the provider; missing on legacy records. */
  providerLifecycleTracked?: true;
  startedAt: number;
  causal?: TurnExecutionCausalRefs;
  /**
   * Late-bound state outside the immutable identity. A child is created `open` or `gated`; the
   * store records an omitted fence as `open`.
   */
  outputFence?: TurnOutputFence;
}

/** Host-observed late exit of the actual carrier retired by this ACP lease. */
export interface AcpProviderTeardownEvidence {
  v: 1;
  kind: 'acp_child_exit';
  execution: Pick<
    CreateTurnExecutionInput,
    'invocationId' | 'parentInvocationId' | 'threadId' | 'userId' | 'catId' | 'startedAt'
  >;
  leaseId: string;
  carrierGeneration: string;
  hostGeneration: string;
  carrierStartedAt: number;
  exitedAt: number;
  code: number | null;
  signal: string | null;
}

export interface TurnExecutionRecord extends CreateTurnExecutionInput {
  watcherModelAttempts?: Record<string, { startedAt: number; usage?: import('./watcher.js').WatcherUsage }>;
  watcherUsage?: import('./watcher.js').WatcherUsage;
  status: TurnExecutionStatus;
  endedAt?: number;
  terminalReason?: string;
  /** Written only after the exact provider iterator has actually closed; a cancel receipt is insufficient. */
  providerStartedAt?: number;
  providerTeardownAt?: number;
  providerTeardownEvidence?: AcpProviderTeardownEvidence;
  /** Explicit Stop for this exact turn. It is independent of provider exit and terminal state. */
  userStopRequestedAt?: number;
  /** Output settlement belongs to this child, independently of the parent route. */
  responseSettlement?: TurnResponseSettlement;
  /** Output may commit before a parallel provider iterator has finished teardown. */
  pendingResponseSettlement?: TurnResponseSettlement;
  /** Monotonic settlement commit order; endedAt is not a delivery cursor. */
  settledSequence?: number;
}

export type TurnResponseSettlement =
  | { readonly kind: 'message'; readonly messageId: string; readonly settledAt: number }
  | {
      readonly kind: 'no_response';
      readonly reason: 'tool_only' | 'empty_turn' | 'recovered_no_response';
      readonly settledAt: number;
    };

/** Immutable child identity safe to persist beside a visible message body. */
export interface TurnExecutionMessageProjection {
  invocationId: string;
  parentInvocationId: string;
  executionKind: TurnExecutionKind;
}

export interface TurnExecutionTerminalInput {
  status: TurnExecutionTerminalStatus;
  endedAt: number;
  terminalReason?: string;
  providerTeardownAt?: number;
  /** An exact Windows Job completion yields to a user Stop already recorded in the same turn. */
  respectRecordedUserStop?: true;
}

export type CreateTurnExecutionOutcome = 'created' | 'replayed' | 'conflict';

export interface CreateTurnExecutionResult {
  outcome: CreateTurnExecutionOutcome;
  record: TurnExecutionRecord;
}

export type TransitionTurnExecutionOutcome = 'transitioned' | 'already_terminal' | 'not_found';

export interface TransitionTurnExecutionResult {
  outcome: TransitionTurnExecutionOutcome;
  record: TurnExecutionRecord | null;
}

export interface InterruptRunningTurnExecutionsInput {
  /** Startup delegates watcher recovery to the exact native session owner. */
  excludedExecutionKinds?: TurnExecutionKind[];
  endedAt: number;
  terminalReason: string;
  /** Exact children with a presently live external process owner. */
  excludedInvocationIds?: string[];
}
