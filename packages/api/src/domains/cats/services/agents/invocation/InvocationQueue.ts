/**
 * InvocationQueue
 * Per-thread durable work ledger for user/connector/agent/system dispatch.
 *
 * 与 InvocationTracker（互斥锁，跟踪活跃调用）互补：
 * - InvocationTracker: "谁在跑"
 * - InvocationQueue: "谁在等"
 *
 * The in-memory maps below are a process-local projection only. QueueLedgerStore
 * owns canonical persistence and recovery; every mutation crosses that boundary
 * before the cache is updated.
 */

import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  CatId,
  CatRoutingError,
  MessageFrom,
  MessageWorkDisposition,
  QueueAuthorIntent,
  QueueAuthorIntentFallbackReason,
  QueueTargetAttemptTerminalReason,
  RoutingAdmissionProvenanceV1,
  WaitContinuationCarrierV1,
} from '@cat-cafe/shared';
import { isMessageFrom, routingAdmissionProvenanceV1Schema } from '@cat-cafe/shared';
import { createModuleLogger } from '../../../../../infrastructure/logger.js';
import type { CallerTraceContext } from '../../../../../infrastructure/telemetry/genai-semconv.js';
import {
  type QueueAdmissionPolicyContext,
  resolveMessageDispositionForAdmission,
  resolveQueueAuthorIntentByCatId,
} from '../../../../../routes/message-disposition-admission.js';
import {
  type ActionSuccessorFence,
  actionSuccessorFencesMatch,
} from '../../../../ball-custody/ActionSuccessorAdmissionContract.js';
import { isTaskHandoffSource } from '../../../../ball-custody/task-handoff-source.js';
import type { CloudDispatchProvenance } from '../../cloud-bridge/types.js';
import type { LifecycleAppendRecoveryInput } from '../../stores/lifecycle-append-recovery.js';
import { type LifecycleWakeCoverageInput, ordinaryWakeCoverageEligible } from '../../stores/lifecycle-wake-coverage.js';
import {
  type AppendMessageInput,
  assertQueueMessageReplay,
  type IMessageStore,
  isTimelinePublished,
  type LifecyclePreAdmissionFailureInput,
  LifecycleResponseInputsChangedError,
  type LifecycleResponseTerminalPatch,
  messageIdempotencyScope,
  preAdmissionFailureIdempotencyKey,
  reusesProseRouting,
  type StoredMessage,
} from '../../stores/ports/MessageStore.js';
import type { ToolExecutionPolicy } from '../../types.js';
import {
  crossThreadFailureReturnInput,
  crossThreadFailureReturnSourceId,
  isCrossThreadSource,
} from './cross-thread-failure-return.js';
import { compareLifecycleQueueEntries } from './message-lifecycle-queue-order.js';
import type { OwnerAuthProvenance } from './owner-auth-provenance.js';
import { InMemoryQueueLedgerStore } from './queue-ledger/InMemoryQueueLedgerStore.js';
import {
  type QueueLedgerEntry,
  type QueueLedgerStore,
  type QueueOwner,
  queueEntryId,
  queueOwner,
} from './queue-ledger/QueueLedger.js';
import { createQueueLedgerAdmission } from './queue-ledger/QueueLedgerAdmission.js';
import { assertQueueLedgerExecutionScope } from './queue-ledger/QueueLedgerValidation.js';
import { isOwnerRecoverableRoutingTarget } from './queue-routing-recovery-policy.js';

export type QueueEntry = QueueLedgerEntry;

export class QueueAdmissionTargetUnavailableError extends Error {}

type QueueAttemptSettlementOutcome = 'handled' | 'failed' | 'interrupted' | 'cancelled';

interface AdmittedAttemptEvidence {
  awakenedInvocationId?: string;
  awakenedAt?: number;
  seenInvocationId?: string;
  seenAt?: number;
}

type LifecycleTargetRetirementResult =
  | { outcome: 'retired'; rowStatus: 'claimed' | 'queued' | 'absent' }
  | { outcome: 'state_changed' };

export type QueueSendStage = 'queueAdmissionLookup' | 'queueAdmissionTargets' | 'queueAdmissionAtomicWrite';
type MeasureQueueSend = <T>(stage: QueueSendStage, operation: () => T | Promise<T>) => T | Promise<T>;

export interface QueueEnqueueInput {
  /** Set by the owner message route. The queue binds it to the committed source and current runtime. */
  ownerOpening?: boolean;
  /** Server-owned deliberate repeat keeps the originally selected recipient. */
  exactTargets?: boolean;
  /** A public named recipient passed preflight; later unavailability must not choose another member. */
  allowConversationFallback?: false;
  /** Consumer observers register after commit and before the shared drain notification. Not persisted. */
  onQueueEntriesAdmitted?: (entries: readonly QueueEntry[], message?: StoredMessage) => void | Promise<void>;
  threadId: string;
  userId: string;
  owner?: QueueOwner;
  sourceId?: string;
  kind: QueueLedgerEntry['kind'];
  ownerAuthProvenance: OwnerAuthProvenance;
  executionScope?: QueueLedgerEntry['execution']['executionScope'];
  idempotencyKey?: string;
  clientMessageId?: string;
  content: string;
  messageId?: string | null;
  from: MessageFrom;
  targetCats: string[];
  routingWarnings?: CatRoutingError[];
  authorIntentByCatId?: Record<string, QueueAuthorIntent>;
  /** Optional one-message choice; absent means the shared scoped default at admission. */
  messageDisposition?: MessageWorkDisposition;
  intent: string;
  autoExecute?: boolean;
  liveSessionId?: string;
  priority?: QueueLedgerEntry['priority'];
  sourceCategory?: QueueLedgerEntry['sourceCategory'];
  continuationKey?: string;
  a2aParentInvocationId?: string;
  readOnlyToolPolicy?: ToolExecutionPolicy;
  actionSuccessorFence?: ActionSuccessorFence;
  waitContinuationCarrier?: WaitContinuationCarrierV1;
  position?: number;
  suggestedSkill?: string;
  callerTraceContext?: CallerTraceContext;
  a2aTriggerMessageId?: string;
  cloudDispatchProvenance?: CloudDispatchProvenance;
  requiresExactCloudDispatchProvenance?: boolean;
  dedupeProcessing?: boolean;
}

export function exactA2ASourceMessageIds(entry: Pick<QueueEntry, 'execution' | 'payload'>): string[] {
  return [
    ...new Set(
      [entry.execution.a2aTriggerMessageId, entry.payload.messageId].filter(
        (messageId): messageId is string => typeof messageId === 'string' && messageId.length > 0,
      ),
    ),
  ];
}

export interface EnqueueResult {
  outcome: 'enqueued' | 'full';
  entry?: QueueEntry;
  queuePosition?: number;
  /** True when enqueue returned an existing active entry by idempotency key. */
  deduped?: boolean;
}

export type EnqueueMessageResult =
  | { outcome: 'full' }
  | {
      outcome: 'enqueued';
      message: StoredMessage;
      entry?: QueueEntry;
      entries: QueueEntry[];
      queuePosition?: number;
      deduped: boolean;
    };

export type DurableSteerClaimResult =
  | { outcome: 'claimed'; entries: QueueEntry[]; targetCatId: string }
  | {
      outcome: 'rejected';
      reason: 'entry_not_found' | 'entry_processing' | 'entry_ineligible';
    };

export type DurableMessageClaimResult =
  | { outcome: 'claimed'; entries: QueueEntry[] }
  | { outcome: 'not_found' | 'processing' };

export interface ActionSuccessorQueueRetirement {
  entryId: string;
  threadId: string;
  userId: string;
  messageIds: string[];
}

const MAX_QUEUE_DEPTH = 5;

/**
 * Stable InvocationRecord identity for an ActionSuccessor carrier.
 *
 * Queue row ids are derived from a durable producer identity. ActionSuccessor
 * supplies the lease/generation identity so retries converge on the same row.
 */
export function actionSuccessorInvocationIdempotencyKey(queueIdempotencyKey: string): string {
  return `action-successor:${queueIdempotencyKey}`;
}

/** Legacy public carrier identity. Pure codec only; it owns no pending work. */
export function actionSuccessorCarrierKey(
  fence: Pick<ActionSuccessorFence, 'leaseId' | 'generation'>,
  catId: string,
): string {
  return `action:${fence.leaseId}:${fence.generation}:${catId}`;
}

/** The source × target key used by the canonical Queue executor and History recovery. */
export function actionSuccessorInvocationKeyForTarget(sourceRecordId: string, catId: string): string {
  const key = actionSuccessorInvocationIdempotencyKey(sourceRecordId);
  return key.endsWith(`:${catId}`) ? key : `${key}:${catId}`;
}

export function queueEntrySource(entry: Pick<QueueEntry, 'from'>): 'user' | 'connector' | 'agent' | 'system' {
  if (entry.from.kind === 'user') return 'user';
  if (entry.from.kind === 'agent') return 'agent';
  if (entry.from.kind === 'system') return 'system';
  return 'connector';
}

export function queueEntryCallerCatId(entry: Pick<QueueEntry, 'from'>): string | undefined {
  return entry.from.kind === 'agent' ? entry.from.catId : undefined;
}

export function queueEntrySenderMeta(
  entry: Pick<QueueEntry, 'from'>,
): { readonly id: string; readonly name?: string } | undefined {
  return entry.from.kind === 'external' ? entry.from.sender : undefined;
}

export function queueEntryTargetCats(entry: Pick<QueueEntry, 'targets'>): string[] {
  return [...entry.targets];
}

export function queueEntryOwnerId(entry: Pick<QueueEntry, 'owner'>): string {
  return entry.owner.kind === 'user' ? entry.owner.userId : `system:${entry.owner.service}`;
}

export function queueEntryMessageIds(entry: Pick<QueueEntry, 'payload'>): string[] {
  return entry.payload.messageId ? [entry.payload.messageId] : [];
}

export function isSystemPinnedQueueEntry(entry: Pick<QueueEntry, 'from' | 'sourceCategory'>): boolean {
  return entry.from.kind === 'agent' && entry.sourceCategory === 'continuation';
}

/**
 * Ordinary Queue target-selection paths must never reopen a target whose latest
 * attempt is terminal-failed. The entry itself may still carry eligible siblings
 * or remain visible to lifecycle/recovery code.
 */
export function isOrdinaryQueueTargetEligible(
  entry: Pick<QueueEntry, 'status' | 'targets' | 'delivery'>,
  catId: string,
): boolean {
  return (
    (entry.status === 'queued' || entry.status === 'claimed') &&
    !entry.delivery.routingHeldTargetIds?.includes(catId) &&
    (entry.targets.length === 0 || entry.targets.includes(catId))
  );
}

function isQueueTargetPending(entry: Pick<QueueEntry, 'status' | 'targets'>, catId: string): boolean {
  return entry.status !== 'terminal' && entry.targets.includes(catId);
}

/** Ordinary History reads cannot acquire a typed/domain continuation owner's work. */
function isOrdinaryBodyReadEntry(entry: Pick<QueueEntry, 'sourceCategory' | 'execution'>): boolean {
  return (
    entry.sourceCategory !== 'scheduled' &&
    !entry.execution.liveSessionId &&
    !entry.execution.actionSuccessorFence &&
    !entry.execution.waitContinuationCarrier &&
    !entry.execution.executionScope
  );
}

/** Public message target selection and continue do not acquire a domain carrier's work. */
export function isQueueMessageSelectionEligible(entry: QueueEntry): boolean {
  return (
    !isSystemPinnedQueueEntry(entry) &&
    (entry.kind === 'conversation_input' ||
      (entry.kind === 'message_wake' &&
        entry.sourceCategory === 'a2a' &&
        isOrdinaryBodyReadEntry(entry) &&
        !entry.execution.cloudDispatchProvenance &&
        !entry.execution.requiresExactCloudDispatchProvenance))
  );
}

export class InvocationQueue {
  readonly ownerOpeningGeneration = randomUUID();
  static readonly STALE_PROCESSING_THRESHOLD_MS = 600_000;

  private readonly log = createModuleLogger('invocation-queue');
  private queues = new Map<string, QueueEntry[]>();
  /**
   * Process-local handoff snapshots after Queue has removed the dispatched
   * target. These are not Queue truth and are never hydrated or persisted;
   * ActiveRun + History own execution and terminal lifecycle.
   */
  private readonly admittedEntries = new Map<string, QueueEntry[]>();
  /** Runtime-only prompt evidence keyed by admitted snapshots. It is never serialized into Queue rows. */
  private readonly admittedAttemptEvidence = new WeakMap<QueueEntry, Map<string, AdmittedAttemptEvidence>>();
  private lastEnqueuedAt = 0;
  /** Claimed rows remain reversible until tracker admission owns execution. */
  private readonly ledgerClaimIds = new Map<string, string>();
  private readonly sourceListeners = new Set<(threadId: string, userId: string) => void>();

  /** Notification only. QueueLedger and History remain the sources of truth. */
  onSourceChanged(listener: (threadId: string, userId: string) => void): () => void {
    this.sourceListeners.add(listener);
    return () => this.sourceListeners.delete(listener);
  }

  private signalSourceChanged(threadId: string, userId: string): void {
    for (const listener of this.sourceListeners) {
      try {
        listener(threadId, userId);
      } catch {
        // A disposable consumer cannot reverse a committed Queue mutation.
      }
    }
  }

  constructor(
    private readonly ledgerStore: QueueLedgerStore = new InMemoryQueueLedgerStore(),
    private readonly admissionPolicy: QueueAdmissionPolicyContext = {},
  ) {}

  private scopeKey(threadId: string, userId: string): string {
    return `${threadId}:${userId}`;
  }

  private queueMatchesThread(q: QueueEntry[], threadId: string): boolean {
    return q.some((entry) => entry.threadId === threadId);
  }

  private getOrCreate(key: string): QueueEntry[] {
    let q = this.queues.get(key);
    if (!q) {
      q = [];
      this.queues.set(key, q);
    }
    return q;
  }

  private static persistentSourceId(input: QueueEnqueueInput): string {
    const sourceId = input.sourceId ?? input.messageId ?? input.idempotencyKey ?? input.continuationKey;
    if (!sourceId) throw new Error('durable Queue admission requires a persistent producer identity');
    return sourceId;
  }

  /** Enforce the canonical Queue admission contract on both live and restart paths. */
  private static requireAdmissionContract(input: {
    kind: unknown;
    from: unknown;
    userId?: unknown;
    targetCats: unknown;
    messageId?: unknown;
    a2aTriggerMessageId?: unknown;
    ownerAuthProvenance: unknown;
    executionScope?: QueueLedgerEntry['execution']['executionScope'];
  }): { kind: QueueEntry['kind']; ownerAuthProvenance: OwnerAuthProvenance } {
    const kind = input.kind;
    if (kind !== 'conversation_input' && kind !== 'message_wake' && kind !== 'private_input') {
      throw new Error('kind must be explicit on every Queue producer');
    }
    if (
      !Array.isArray(input.targetCats) ||
      input.targetCats.some((catId) => typeof catId !== 'string' || catId.length === 0) ||
      new Set(input.targetCats).size !== input.targetCats.length
    ) {
      throw new Error('targetCats must contain unique non-empty target ids');
    }
    if (input.targetCats.length === 0 && kind !== 'conversation_input') {
      throw new Error(`${kind} must have an exact target`);
    }
    if (!isMessageFrom(input.from)) {
      throw new Error('from must be explicit on every Queue producer');
    }
    if (input.from.kind === 'user' && input.from.userId !== input.userId) {
      throw new Error('Queue user sender must match the owner userId');
    }
    if (kind === 'private_input' && input.messageId != null) {
      throw new Error('private_input cannot reference a public History message');
    }
    if (kind === 'message_wake' && !input.messageId && !input.a2aTriggerMessageId) {
      throw new Error('message_wake must reference an existing History message');
    }
    const ownerAuthProvenance = input.ownerAuthProvenance;
    if (
      ownerAuthProvenance !== 'strict' &&
      ownerAuthProvenance !== 'compatibility_fallback' &&
      ownerAuthProvenance !== 'unknown'
    ) {
      throw new Error('ownerAuthProvenance must be explicit on every Queue producer');
    }
    assertQueueLedgerExecutionScope({
      from: input.from,
      targets: input.targetCats,
      execution: {
        intent: 'validate-admission',
        autoExecute: false,
        ownerAuthProvenance,
        ...(input.executionScope !== undefined ? { executionScope: input.executionScope } : {}),
      },
    });
    return { kind, ownerAuthProvenance };
  }

  private nextEnqueuedAt(): number {
    const now = Date.now();
    this.lastEnqueuedAt = Math.max(now, this.lastEnqueuedAt + 1);
    return this.lastEnqueuedAt;
  }

  /** RFC #1356's only Queue comparator: position → priority → FIFO → stable id. */
  private static compareEntries(a: QueueEntry, b: QueueEntry): number {
    return compareLifecycleQueueEntries(
      { id: a.id, priority: a.priority, enqueuedAt: a.enqueuedAt, position: a.position },
      { id: b.id, priority: b.priority, enqueuedAt: b.enqueuedAt, position: b.position },
    );
  }

  private resolveAdmissionInput(
    input: QueueEnqueueInput,
    targetKinds?: ReadonlyMap<string, 'member' | 'plugin'>,
  ): QueueEnqueueInput {
    if (!this.admissionPolicy.resolvePreResolvedTargets) return input;
    const implicit =
      input.from.kind === 'system' &&
      (input.kind === 'private_input' || input.kind === 'conversation_input') &&
      !input.exactTargets &&
      input.allowConversationFallback !== false &&
      !input.executionScope &&
      !input.actionSuccessorFence &&
      !input.waitContinuationCarrier &&
      !input.cloudDispatchProvenance &&
      !input.requiresExactCloudDispatchProvenance &&
      !input.liveSessionId &&
      !input.a2aParentInvocationId &&
      Object.keys(input.authorIntentByCatId ?? {}).length === 0 &&
      input.sourceCategory !== 'a2a_failure';
    const memberTargets = input.targetCats.filter((id) => targetKinds?.get(id) !== 'plugin');
    const members = this.admissionPolicy.resolvePreResolvedTargets(memberTargets, implicit);
    if (memberTargets.length > 0 && members.length === 0)
      throw new QueueAdmissionTargetUnavailableError('Queue admission has no valid target');
    if (memberTargets.length === input.targetCats.length) return { ...input, targetCats: members };
    // Plugin IDs were confirmed by inventory for this request. Recheck members at commit,
    // and reject the entire mixed set if any member failed (never silently drop a sibling).
    if (members.length !== memberTargets.length) throw new Error('Queue admission target identity changed');
    let memberIndex = 0;
    return {
      ...input,
      targetCats: [
        ...new Set(input.targetCats.map((id) => (targetKinds?.get(id) === 'plugin' ? id : members[memberIndex++]))),
      ],
    };
  }

  /** A receipt probe carries the immutable producer request, before any current routing choice. */
  private privateAdmissionProbe(input: QueueEnqueueInput, sourceId: string, enqueuedAt: number) {
    return input.kind === 'private_input'
      ? this.createLedgerRows(input, sourceId, enqueuedAt, undefined, undefined, false, undefined, false)[0]!
      : null;
  }

  private createLedgerRows(
    input: QueueEnqueueInput,
    sourceId: string,
    enqueuedAt: number,
    messageId?: string,
    replayEntries?: readonly QueueLedgerEntry[],
    reuseResolvedTargets = false,
    requestedTargetCats?: readonly string[],
    resolveTargets = true,
    targetKinds?: ReadonlyMap<string, 'member' | 'plugin'>,
  ): QueueLedgerEntry[] {
    InvocationQueue.requireAdmissionContract({ ...input, messageId: messageId ?? input.messageId });
    // A stable source reuses its winning policy, including an exact parent or
    // fallback. Only genuinely new admissions consult the current defaults.
    const replay = replayEntries?.find((entry) => entry.id === queueEntryId(sourceId));
    if (this.admissionPolicy.resolvePreResolvedTargets) {
      requestedTargetCats ??= input.targetCats;
      if (replay && !isDeepStrictEqual(replay.payload.requestedTargetCats ?? replay.targets, requestedTargetCats)) {
        throw new Error(`Queue admission identity conflict: ${sourceId}`);
      }
      if (resolveTargets)
        input = replay ? { ...input, targetCats: [...replay.targets] } : this.resolveAdmissionInput(input, targetKinds);
    }
    if (
      requestedTargetCats &&
      replay?.payload.requestedTargetCats &&
      !isDeepStrictEqual(replay.payload.requestedTargetCats, requestedTargetCats)
    ) {
      throw new Error(`Queue admission identity conflict: ${sourceId}`);
    }
    const authorIntentByCatId = replay
      ? replay.delivery.authorIntentByTarget
      : input.kind === 'private_input'
        ? input.authorIntentByCatId
        : {
            ...resolveQueueAuthorIntentByCatId({
              ...this.admissionPolicy,
              targetCats: input.targetCats as CatId[],
              requested: resolveMessageDispositionForAdmission({
                explicit: input.messageDisposition,
                projectRoot: this.admissionPolicy.projectRoot,
                threadId: input.threadId,
              }),
              threadId: input.threadId,
              userId: input.userId,
              now: enqueuedAt,
            }),
            ...input.authorIntentByCatId,
          };
    return createQueueLedgerAdmission({
      sourceId,
      ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}),
      threadId: input.threadId,
      owner: queueOwner(input),
      kind: input.kind,
      from: input.from,
      targetCatIds: replay && reuseResolvedTargets ? replay.targets : input.targetCats,
      ...((requestedTargetCats ?? replay?.payload.requestedTargetCats) &&
      (!replay || replay.payload.requestedTargetCats)
        ? { requestedTargetCats: requestedTargetCats ?? replay?.payload.requestedTargetCats }
        : {}),
      content: input.content,
      ...(messageId ? { messageId } : {}),
      ...((replay ? replay.payload.routingWarnings : input.routingWarnings)
        ? { routingWarnings: replay ? replay.payload.routingWarnings : input.routingWarnings }
        : {}),
      ...(authorIntentByCatId ? { authorIntentByCatId } : {}),
      intent: input.intent,
      ownerAuthProvenance: input.ownerAuthProvenance,
      executionScope: input.executionScope,
      autoExecute: input.autoExecute,
      liveSessionId: input.liveSessionId,
      priority: input.priority,
      sourceCategory: input.sourceCategory,
      a2aParentInvocationId: input.a2aParentInvocationId,
      readOnlyToolPolicy: input.readOnlyToolPolicy,
      actionSuccessorFence: input.actionSuccessorFence,
      waitContinuationCarrier: input.waitContinuationCarrier,
      suggestedSkill: input.suggestedSkill,
      callerTraceContext: input.callerTraceContext,
      a2aTriggerMessageId: input.a2aTriggerMessageId ?? (input.kind === 'message_wake' ? messageId : undefined),
      cloudDispatchProvenance: input.cloudDispatchProvenance,
      requiresExactCloudDispatchProvenance: input.requiresExactCloudDispatchProvenance,
      enqueuedAt,
    });
  }

  private static projectLedgerEntry(entry: QueueLedgerEntry): QueueEntry {
    return structuredClone(entry);
  }

  private cacheLedgerEntries(entries: readonly QueueLedgerEntry[]): QueueEntry[] {
    const projected: QueueEntry[] = [];
    const changedPublicScopes = new Map<string, { threadId: string; userId: string }>();
    for (const row of entries) {
      if (row.status === 'terminal') {
        this.removeCachedEntry(row.threadId, row.id);
        continue;
      }
      const entry = InvocationQueue.projectLedgerEntry(row);
      const queue = this.getOrCreate(this.scopeKey(entry.threadId, queueEntryOwnerId(entry)));
      const index = queue.findIndex((candidate) => candidate.id === entry.id);
      const changed = index < 0 || !isDeepStrictEqual(queue[index], entry);
      if (index >= 0) queue[index] = entry;
      else queue.push(entry);
      projected.push(structuredClone(entry));
      if (changed && entry.payload.messageId) {
        const userId = queueEntryOwnerId(entry);
        changedPublicScopes.set(this.scopeKey(entry.threadId, userId), { threadId: entry.threadId, userId });
      }
    }
    for (const scope of changedPublicScopes.values()) this.signalSourceChanged(scope.threadId, scope.userId);
    return projected;
  }

  async hydrateFromLedger(
    messageStore?: Pick<IMessageStore, 'getById'> & Partial<Pick<IMessageStore, 'advanceLifecycleInputDispatch'>>,
  ): Promise<number> {
    this.queues.clear();
    this.admittedEntries.clear();
    this.ledgerClaimIds.clear();
    let count = 0;
    for (const threadId of await this.ledgerStore.listThreadIds()) {
      const rows: QueueLedgerEntry[] = [];
      for (const row of await this.ledgerStore.list(threadId)) {
        let source = row.payload.messageId ? await messageStore?.getById(row.payload.messageId) : undefined;
        for (const ref of source?.lifecycle?.dispatchRefs ?? []) {
          const pending = row.delivery.appendPendingByTarget?.[ref.targetId];
          const recovery = row.delivery.appendRecoveryByTarget?.[ref.targetId];
          const legacy =
            pending?.responseMessageId === ref.statusMessageId
              ? pending
              : recovery?.responseMessageId === ref.statusMessageId
                ? recovery
                : undefined;
          if (!source || !legacy || ref.appendDelivery) continue;
          if (!messageStore?.advanceLifecycleInputDispatch)
            throw new Error('Legacy Append upgrade needs its History writer');
          const upgraded = await messageStore.advanceLifecycleInputDispatch(source.id, {
            orderKey: source.lifecycle!.orderKey,
            ...(source.lifecycle!.producerInvocationId
              ? { producerInvocationId: source.lifecycle!.producerInvocationId }
              : {}),
            targetId: ref.targetId,
            statusMessageId: ref.statusMessageId,
            ...(ref.phase === 'settled'
              ? { phase: 'settled' as const }
              : { phase: 'dispatched' as const, dispatchedAt: ref.dispatchedAt ?? source.timestamp }),
            appendDelivery: {
              dispatchStarted: 'dispatchStarted' in legacy ? legacy.dispatchStarted : true,
              ...('requiresCompletion' in legacy && legacy.requiresCompletion ? { requiresCompletion: true } : {}),
            },
          });
          if (upgraded.kind !== 'applied' && upgraded.kind !== 'replayed')
            throw new Error('Legacy Append facts did not persist');
          source = upgraded.message;
        }
        let current: QueueLedgerEntry | null = row;
        if (row.status === 'claimed' && row.claimId) {
          current = (await this.reconcileClaimedLedgerEntry(row, messageStore))[0] ?? null;
        } else {
          const retired = row.targets.filter((target) =>
            source?.lifecycle?.dispatchRefs?.some((ref) => ref.targetId === target),
          );
          if (retired.length) {
            const result = await this.ledgerStore.reconcileTargets(threadId, row.id, [], retired, {});
            if (result.outcome !== 'updated' && result.outcome !== 'replayed')
              throw new Error('Legacy Append Queue did not converge');
            current = result.entry ?? null;
          }
        }
        if (current && (current.delivery.appendPendingByTarget || current.delivery.appendRecoveryByTarget)) {
          const claimId = randomUUID();
          const claimed = await this.ledgerStore.claim(threadId, current.id, claimId, Date.now());
          if (claimed.outcome !== 'claimed') throw new Error('Legacy Append pending cleanup lost its claim');
          const clean = structuredClone(claimed.entries[0]!);
          const legacyTargets = new Set([
            ...Object.keys(clean.delivery.appendPendingByTarget ?? {}),
            ...Object.keys(clean.delivery.appendRecoveryByTarget ?? {}),
          ]);
          for (const target of legacyTargets) {
            if (!clean.targets.includes(target)) continue;
            const previous = clean.delivery.authorIntentByTarget?.[target];
            clean.delivery.authorIntentByTarget = {
              ...clean.delivery.authorIntentByTarget,
              [target]: {
                requested: 'next_work',
                ...(previous?.carrierCapability ? { carrierCapability: previous.carrierCapability } : {}),
              },
            };
          }
          delete clean.delivery.appendPendingByTarget;
          delete clean.delivery.appendRecoveryByTarget;
          if (clean.delivery.routingHeldTargetIds)
            clean.delivery.routingHeldTargetIds = clean.delivery.routingHeldTargetIds.filter(
              (target) => !legacyTargets.has(target),
            );
          const result = await this.ledgerStore.commit(threadId, clean.id, claimId, 'queued', Date.now(), clean);
          if (result.outcome !== 'updated') throw new Error('Legacy Append pending cleanup did not commit');
          current = result.entry;
        }
        if (current) rows.push(current);
      }
      count += this.cacheLedgerEntries(rows).length;
    }
    return count;
  }

  /** Restore the local projection of already committed control edges after a lost acknowledgement. */
  async reprojectFailureWakes(source: StoredMessage, targetIds: readonly string[]): Promise<void> {
    const originThreadId = isCrossThreadSource(source) ? source.extra?.crossPost?.sourceThreadId : undefined;
    for (const ref of source.lifecycle?.dispatchRefs ?? []) {
      if (ref.phase !== 'settled' || !targetIds.includes(ref.targetId)) continue;
      const sourceId = originThreadId
        ? crossThreadFailureReturnSourceId(source.id, ref.statusMessageId)
        : ref.statusMessageId;
      const wake = await this.ledgerStore.get(originThreadId ?? source.threadId, queueEntryId(sourceId));
      if (wake?.kind === 'private_input' && wake.sourceCategory === 'a2a_failure') {
        const entries = this.cacheLedgerEntries([wake]);
        if (originThreadId) await this.notifyAdmission(wake.threadId, entries);
      }
    }
  }

  private async reconcileClaimedLedgerEntry(
    row: QueueLedgerEntry,
    messageStore?: Pick<IMessageStore, 'getById'>,
  ): Promise<QueueLedgerEntry[]> {
    if (row.status !== 'claimed' || !row.claimId) return [row];
    const source = row.payload.messageId ? await messageStore?.getById(row.payload.messageId) : null;
    if (source?.recall || source?.deliveryStatus === 'canceled') {
      const terminal = await this.ledgerStore.commit(row.threadId, row.id, row.claimId, 'withdrawn', Date.now());
      return terminal.outcome === 'updated' ? [terminal.entry] : [];
    }
    const dispatchedTargets = new Set(source?.lifecycle?.dispatchRefs?.map((ref) => ref.targetId) ?? []);
    const claimedTargets = row.claimedTargetIds ?? [];
    if (row.sourceCategory === 'a2a' && source) await this.reprojectFailureWakes(source, row.targets);
    if (claimedTargets.length > 0 && claimedTargets.every((targetId) => dispatchedTargets.has(targetId))) {
      // A response lifecycle is the durable receiver. A crash after that
      // History commit may leave the short Queue claim behind; retire only
      // the targets proven dispatched and preserve every pending sibling.
      const committed = await this.ledgerStore.commit(row.threadId, row.id, row.claimId, 'processing', Date.now());
      if (committed.outcome !== 'updated') return [];
      const remaining = await this.ledgerStore.get(row.threadId, row.id);
      return remaining ? [remaining] : [];
    }
    const restored = await this.ledgerStore.restore(row.threadId, row.id, row.claimId);
    if (restored.outcome !== 'updated') return [];
    const staleDispatchedTargets = restored.entry.targets.filter((targetId) => dispatchedTargets.has(targetId));
    if (staleDispatchedTargets.length === 0) return [restored.entry];
    const reconciled = await this.ledgerStore.reconcileTargets(row.threadId, row.id, [], staleDispatchedTargets, {});
    return 'entry' in reconciled && reconciled.entry ? [reconciled.entry] : [];
  }

  /** Reconcile short claims after History became durable but Queue retirement failed. */
  async reconcileClaimedLifecycleTargets(
    threadId: string,
    entryIds: readonly string[],
    messageStore: Pick<IMessageStore, 'getById'>,
    expectedAttempts?: readonly QueueEntry[],
  ): Promise<boolean> {
    let converged = true;
    for (const entryId of entryIds) {
      const row = await this.ledgerStore.get(threadId, entryId);
      const expected = expectedAttempts?.find((attempt) => attempt.id === entryId);
      // A delayed recovery belongs to its original claim, not whichever sibling now owns the row.
      if (expectedAttempts && row?.status === 'claimed' && row.claimId !== expected?.claimId) continue;
      if (!row) {
        this.ledgerClaimIds.delete(entryId);
        this.removeCachedEntry(threadId, entryId);
        continue;
      }
      if (row.status !== 'claimed' || !row.claimId) {
        this.ledgerClaimIds.delete(entryId);
        this.removeCachedEntry(threadId, entryId);
        if (row.status === 'queued') this.cacheLedgerEntries([row]);
        else converged = false;
        continue;
      }
      const remaining = await this.reconcileClaimedLedgerEntry(row, messageStore);
      if (this.ledgerClaimIds.get(entryId) === row.claimId) this.ledgerClaimIds.delete(entryId);
      this.removeCachedEntry(threadId, entryId);
      this.cacheLedgerEntries(remaining);
      const durable = await this.ledgerStore.get(threadId, entryId);
      if (durable?.status === 'claimed' && durable.claimId === row.claimId) converged = false;
    }
    return converged;
  }

  async enqueueDurable(input: QueueEnqueueInput): Promise<EnqueueResult & { entries?: QueueEntry[] }> {
    const sourceId = InvocationQueue.persistentSourceId(input);
    const enqueuedAt = this.nextEnqueuedAt();
    const existing = await this.ledgerStore.get(input.threadId, queueEntryId(sourceId));
    const probe = this.privateAdmissionProbe(input, sourceId, enqueuedAt);
    const replay = probe ? await this.ledgerStore.replayPrivateAdmission(probe) : null;
    const rows = replay
      ? []
      : this.createLedgerRows(
          input,
          sourceId,
          enqueuedAt,
          input.messageId ?? undefined,
          existing ? [existing] : undefined,
          false,
          undefined,
          true,
          existing ? undefined : await this.admissionPolicy.resolveTargetKinds?.(input.targetCats),
        );
    const result =
      replay ?? (await this.ledgerStore.enqueue(rows, input.from.kind === 'user' ? MAX_QUEUE_DEPTH : undefined));
    if (result.outcome === 'full') return { outcome: 'full' };
    if (result.outcome === 'conflict') throw new Error(`Queue admission identity conflict: ${sourceId}`);
    const entries = this.cacheLedgerEntries(result.entries);
    await this.notifyAdmission(input.threadId, entries, undefined, input.onQueueEntriesAdmitted);
    const primary = entries[0];
    return {
      outcome: 'enqueued',
      ...(primary ? { entry: primary } : {}),
      entries,
      queuePosition: primary
        ? this.list(primary.threadId, queueEntryOwnerId(primary)).findIndex((entry) => entry.id === primary.id) + 1
        : undefined,
      deduped: result.outcome === 'replayed',
    };
  }

  /**
   * Admit private work and publish the line announcing it in one storage transition.
   *
   * The visible notice is not the work's source record — a `private_input` row may never reference
   * a History message — so this cannot go through the bound `appendWithQueueLedgerAdmission` path.
   * Committing them together is still required: split into two writes, the second can fail and
   * leave either a "triggered" notice with nothing behind it, or durable work whose producer was
   * told it failed and will be retried or reported as `trigger_failed`.
   */
  async enqueueDurableWithVisibleNotice(
    input: QueueEnqueueInput,
    notice: AppendMessageInput,
    messageStore: IMessageStore,
  ): Promise<EnqueueResult & { entries?: QueueEntry[]; notice?: StoredMessage }> {
    const sourceId = InvocationQueue.persistentSourceId(input);
    const enqueuedAt = this.nextEnqueuedAt();
    const probe = this.privateAdmissionProbe(input, sourceId, enqueuedAt);
    const replay = probe ? await this.ledgerStore.replayPrivateAdmission(probe) : null;
    if (replay?.outcome === 'conflict') throw new Error(`Queue admission identity conflict: ${sourceId}`);
    const existing = await this.ledgerStore.get(input.threadId, queueEntryId(sourceId));
    const rows =
      replay && probe
        ? [probe]
        : this.createLedgerRows(
            input,
            sourceId,
            enqueuedAt,
            undefined,
            existing ? [existing] : undefined,
            false,
            undefined,
            true,
            existing ? undefined : await this.admissionPolicy.resolveTargetKinds?.(input.targetCats),
          );
    const result = await messageStore.appendNoticeWithPrivateQueueAdmission(notice, rows, this.ledgerStore);
    if (result.outcome === 'full') return { outcome: 'full' };
    const entries = this.cacheLedgerEntries(result.entries);
    await this.notifyAdmission(input.threadId, entries, undefined, input.onQueueEntriesAdmitted);
    const primary = entries[0];
    return {
      outcome: 'enqueued',
      ...(primary ? { entry: primary } : {}),
      entries,
      notice: result.message,
      deduped: result.deduped,
    };
  }

  /** Synchronous durable admission for the in-memory store used by local/test hosts. */
  enqueueDurableNow(input: QueueEnqueueInput): EnqueueResult & { entries?: QueueEntry[] } {
    if (!(this.ledgerStore instanceof InMemoryQueueLedgerStore)) {
      throw new Error('synchronous durable Queue admission requires the in-memory ledger');
    }
    const sourceId = InvocationQueue.persistentSourceId(input);
    const enqueuedAt = this.nextEnqueuedAt();
    const probe = this.privateAdmissionProbe(input, sourceId, enqueuedAt);
    const replay = probe ? this.ledgerStore.replayPrivateAdmissionNow(probe) : null;
    const existing = this.ledgerStore.getNow(input.threadId, queueEntryId(sourceId));
    const rows = replay
      ? []
      : this.createLedgerRows(
          input,
          sourceId,
          enqueuedAt,
          input.messageId ?? undefined,
          existing ? [existing] : undefined,
        );
    const result =
      replay ?? this.ledgerStore.enqueueNow(rows, input.from.kind === 'user' ? MAX_QUEUE_DEPTH : undefined);
    if (result.outcome === 'full') return { outcome: 'full' };
    if (result.outcome === 'conflict') throw new Error(`Queue admission identity conflict: ${sourceId}`);
    const entries = this.cacheLedgerEntries(result.entries);
    this.notifyAdmission(input.threadId, entries, undefined, input.onQueueEntriesAdmitted);
    const primary = entries[0];
    return {
      outcome: 'enqueued',
      ...(primary ? { entry: primary } : {}),
      entries,
      queuePosition: primary
        ? this.list(primary.threadId, queueEntryOwnerId(primary)).findIndex((entry) => entry.id === primary.id) + 1
        : undefined,
      deduped: result.outcome === 'replayed',
    };
  }

  /** Shared conversation fallback; authorization-bound carriers retain exact recipients. */
  async resolveSendTargets(
    requested: readonly string[],
    threadId: string,
    content?: string,
    exact = false,
  ): Promise<string[]> {
    const resolved = this.admissionPolicy.resolveTargets
      ? await this.admissionPolicy.resolveTargets(requested, threadId, content, exact)
      : [...requested];
    if (exact && requested.length > 0 && !isDeepStrictEqual(resolved, [...requested])) {
      throw new Error('send target identity is invalid; explicit targets cannot be rerouted');
    }
    return resolved;
  }

  private notifyAdmission(
    threadId: string,
    entries: readonly QueueEntry[],
    message?: StoredMessage,
    onPrepared?: QueueEnqueueInput['onQueueEntriesAdmitted'],
  ): void | Promise<void> {
    if (entries.length === 0) return;
    const wake = () => {
      try {
        this.admissionPolicy.onAdmitted?.({ threadId, entries, ...(message ? { message } : {}) });
      } catch (err) {
        // Durable acceptance cannot be undone by an ephemeral wake failure; recovery owns the rows.
        this.log.error({ err, threadId }, 'send drain notification failed');
      }
    };
    // Domain consumers may bind authority or observations to the committed source, before it runs.
    const prepared = onPrepared?.(entries, message);
    if (prepared && typeof prepared.then === 'function') return prepared.then(wake);
    wake();
  }

  /**
   * Project rows already committed by a cross-owner atomic transaction.
   * This method never writes custody; it only updates the process cache and emits the ordinary drain signal.
   */
  async adoptCommittedAdmission(entries: readonly QueueLedgerEntry[], message: StoredMessage): Promise<QueueEntry[]> {
    if (entries.length === 0 || entries.some((entry) => entry.threadId !== message.threadId)) {
      throw new Error('committed Queue admission must contain one message-scoped thread');
    }
    const projected = this.cacheLedgerEntries(entries);
    await this.notifyAdmission(message.threadId, projected, message);
    return projected;
  }

  /** One storage transaction for a queued Message and its complete Queue fan-out. */
  async send(
    messageStore: IMessageStore,
    message: AppendMessageInput,
    input: QueueEnqueueInput,
    measure: MeasureQueueSend = (_stage, operation) => operation(),
  ): Promise<EnqueueMessageResult> {
    if (
      (message.threadId ?? 'default') !== input.threadId ||
      message.userId !== input.userId ||
      message.content !== input.content ||
      JSON.stringify(message.from) !== JSON.stringify(input.from) ||
      (message.deliveryStatus !== 'queued' && !(message.from.kind === 'agent' && message.deliveryStatus === undefined))
    ) {
      throw new Error('atomic Queue admission message does not match its execution work item');
    }
    // Explicit wake and authorization-bound carriers cannot substitute their recipient. Ordinary conversation
    // work may use the shared fallback, and every replay retains its winning recipient.
    if (
      message.visibility === 'whisper' &&
      (input.targetCats.length === 0 ||
        input.targetCats.some((target) => !message.whisperTo?.includes(target as CatId)))
    ) {
      throw new Error('Whisper Queue targets must be authorized recipients');
    }
    const exactTargets = Boolean(
      input.exactTargets ||
        message.visibility === 'whisper' ||
        input.executionScope ||
        input.actionSuccessorFence ||
        input.waitContinuationCarrier ||
        input.cloudDispatchProvenance ||
        input.requiresExactCloudDispatchProvenance ||
        input.liveSessionId ||
        input.sourceCategory === 'a2a_failure' ||
        input.kind === 'private_input' ||
        input.kind === 'message_wake',
    );
    const reuseResolvedTargets = !exactTargets;
    if (exactTargets && message.extra?.routingTargetSource === 'prose') {
      throw new Error('Exact Queue admission cannot use prose routing provenance');
    }
    const requestedTargetCats = [...input.targetCats];
    const { committed, committedRow } = await measure('queueAdmissionLookup', async () => {
      const committed = message.idempotencyKey
        ? await messageStore.getByIdempotencyKey(input.userId, messageIdempotencyScope(message), message.idempotencyKey)
        : null;
      const committedRow = committed ? await this.ledgerStore.get(input.threadId, queueEntryId(committed.id)) : null;
      return { committed, committedRow };
    });
    if (committed && !committedRow) {
      // The pending row retires when its receiver adopts the input. History still
      // owns the winning source: repeated send acknowledges it without resolving
      // a new route, recreating pending work, or notifying another admission.
      InvocationQueue.requireAdmissionContract({ ...input, messageId: committed.id });
      assertQueueMessageReplay(committed, message);
      return { outcome: 'enqueued', message: committed, entries: [], deduped: true };
    }
    const targetKinds = await measure('queueAdmissionTargets', async () => {
      if (!committed && !committedRow && !exactTargets && input.from.kind === 'system') {
        input = this.resolveAdmissionInput(input, await this.admissionPolicy.resolveTargetKinds?.(input.targetCats));
      }
      input = {
        ...input,
        targetCats: committedRow
          ? [...committedRow.targets]
          : await this.resolveSendTargets(
              input.targetCats,
              input.threadId,
              input.content,
              exactTargets || input.allowConversationFallback === false,
            ),
      };
      return committed ? undefined : this.admissionPolicy.resolveTargetKinds?.(input.targetCats);
    });
    const enqueuedAt = this.nextEnqueuedAt();
    const result = await measure('queueAdmissionAtomicWrite', () =>
      messageStore.appendWithQueueLedgerAdmission(
        message,
        (messageId, replayEntries, replaySource) => {
          // The store supplies the actual winner, including commits after our preflight.
          // Only an unchanged prose request may reuse its derived expansion and intent.
          const reuseProse = replaySource && reusesProseRouting(replaySource, message);
          const replay = reuseProse ? replayEntries?.find((entry) => entry.id === queueEntryId(messageId)) : undefined;
          // Async policy already selected canonical recipients. Validate those identities
          // at commit without interpreting a newly disabled successor as another predecessor.
          const admissionInput =
            committed || replaySource
              ? input
              : this.resolveAdmissionInput({ ...input, exactTargets: true }, targetKinds);
          const rows = this.createLedgerRows(
            {
              ...(replay ? { ...admissionInput, intent: replay.execution.intent } : admissionInput),
              ...(message.from.kind === 'user' && message.idempotencyKey
                ? { clientMessageId: message.idempotencyKey }
                : {}),
            },
            messageId,
            enqueuedAt,
            messageId,
            replayEntries,
            reuseResolvedTargets,
            reuseProse ? (replay?.payload.requestedTargetCats ?? replaySource.mentions) : requestedTargetCats,
            false,
          );
          const openingGeneration = replaySource
            ? replayEntries?.find((entry) => entry.id === queueEntryId(messageId))?.delivery.ownerOpeningGeneration
            : input.ownerOpening &&
                input.kind === 'conversation_input' &&
                !input.sourceCategory &&
                input.ownerAuthProvenance === 'strict' &&
                input.from.kind === 'user'
              ? this.ownerOpeningGeneration
              : undefined;
          if (openingGeneration) {
            rows.forEach((row) => {
              row.delivery.ownerOpeningGeneration = openingGeneration;
            });
          }
          return rows;
        },
        this.ledgerStore,
        input.from.kind === 'user' ? MAX_QUEUE_DEPTH : undefined,
      ),
    );
    if (result.outcome === 'full') return { outcome: 'full' };

    const projected = this.cacheLedgerEntries(result.entries);
    await this.notifyAdmission(input.threadId, projected, result.message, input.onQueueEntriesAdmitted);
    const primary = projected[0];
    return {
      outcome: 'enqueued',
      message: result.message,
      ...(primary ? { entry: { ...primary } } : {}),
      entries: projected,
      queuePosition: primary
        ? this.list(primary.threadId, queueEntryOwnerId(primary)).findIndex((entry) => entry.id === primary.id) + 1
        : undefined,
      deduped: result.deduped,
    };
  }

  /** One transaction for a prestart target's failure and its exact caller wake. */
  async terminalizeClaimedAdmissionFailure(
    messageStore: IMessageStore,
    source: StoredMessage,
    entry: QueueEntry,
    targetId: string | readonly string[],
    reason: LifecyclePreAdmissionFailureInput['reason'],
    content?: string,
  ) {
    if (!entry.claimId && entry.status !== 'processing')
      throw new Error('pre-admission failure requires its Queue claim or retired prestart attempt');
    const requestedTargets = typeof targetId === 'string' ? [targetId] : [...targetId].sort();
    const caller = queueEntryCallerCatId(entry);
    const crossThread = isCrossThreadSource(source);
    const returnToCaller =
      entry.sourceCategory === 'a2a' &&
      caller &&
      (crossThread || !requestedTargets.includes(caller)) &&
      source.from?.kind === 'agent' &&
      source.from.catId === caller &&
      source.userId === queueEntryOwnerId(entry) &&
      source.threadId === entry.threadId &&
      source.visibility !== 'whisper' &&
      !source.deletedAt &&
      (!entry.execution.a2aTriggerMessageId || entry.execution.a2aTriggerMessageId === source.id);
    const committed = await messageStore.getByIdempotencyKey(
      'system',
      source.threadId,
      preAdmissionFailureIdempotencyKey(entry.id, requestedTargets),
    );
    const failureContent =
      content ??
      (reason === 'invalid_explicit_target'
        ? `唤起 ${requestedTargets.join('、')} 失败：指定的接收对象当前无效。`
        : `唤起 ${requestedTargets.join('、')} 失败：成员的执行绑定无法通过准入。`);
    const failure = await messageStore.commitLifecyclePreAdmissionFailure({
      sourceMessageId: source.id,
      expectedEntryId: entry.id,
      requestedTargets,
      reason,
      content: failureContent,
      failedAt: committed?.timestamp ?? Math.max(Date.now(), source.timestamp),
      claim: {
        ...(entry.claimId ? { id: entry.claimId } : {}),
        ledger: this.ledgerStore,
        ...(returnToCaller
          ? {
              makeWake: (failureId: string) => {
                if (crossThread) {
                  const input = crossThreadFailureReturnInput(
                    source,
                    failureId,
                    requestedTargets,
                    entry.execution.ownerAuthProvenance,
                  );
                  return createQueueLedgerAdmission({
                    ...input,
                    targetCatIds: input.targetCats,
                    owner: entry.owner,
                    enqueuedAt: this.nextEnqueuedAt(),
                  })[0]!;
                }
                return createQueueLedgerAdmission({
                  kind: 'private_input',
                  from: { kind: 'system', service: 'message_delivery' },
                  threadId: entry.threadId,
                  owner: entry.owner,
                  sourceCategory: 'a2a_failure',
                  sourceId: failureId,
                  content: '',
                  targetCatIds: [caller],
                  ownerAuthProvenance: entry.execution.ownerAuthProvenance,
                  intent: 'execute',
                  autoExecute: true,
                  a2aTriggerMessageId: failureId,
                  a2aParentInvocationId: entry.execution.a2aParentInvocationId,
                  enqueuedAt: this.nextEnqueuedAt(),
                })[0]!;
              },
            }
          : {}),
      },
    });
    if (failure.kind !== 'applied' && failure.kind !== 'replayed') return failure;
    if (returnToCaller) {
      const returned = crossThread
        ? crossThreadFailureReturnInput(
            source,
            failure.failureMessage.id,
            requestedTargets,
            entry.execution.ownerAuthProvenance,
          )
        : undefined;
      const wake = await this.ledgerStore.get(
        returned?.threadId ?? entry.threadId,
        queueEntryId(returned?.sourceId ?? failure.failureMessage.id),
      );
      if (wake) {
        const entries = this.cacheLedgerEntries([wake]);
        if (crossThread) await this.notifyAdmission(wake.threadId, entries);
      }
    }
    return failure;
  }

  /** One storage transaction for a response, local fan-out and exact cross-thread failure returns. */
  async terminalizeResponseAndEnqueueDurable(
    messageStore: IMessageStore,
    responseMessageId: string,
    terminalPatch: LifecycleResponseTerminalPatch,
    input: QueueEnqueueInput | undefined,
    failureReturns: readonly QueueEnqueueInput[] = [],
  ): Promise<EnqueueMessageResult> {
    const source = await messageStore.getById(responseMessageId);
    if (
      !source ||
      (input &&
        (source.threadId !== input.threadId ||
          source.userId !== input.userId ||
          JSON.stringify(source.from) !== JSON.stringify(input.from)))
    )
      throw new Error('lifecycle Queue source does not match its execution work item');
    const rows: QueueLedgerEntry[] = [];
    if (input) {
      const existing = await this.ledgerStore.get(input.threadId, queueEntryId(responseMessageId));
      rows.push(
        ...this.createLedgerRows(
          { ...input, sourceId: responseMessageId, messageId: responseMessageId },
          responseMessageId,
          source.timestamp,
          responseMessageId,
          existing ? [existing] : undefined,
          false,
          undefined,
          true,
          existing ? undefined : await this.admissionPolicy.resolveTargetKinds?.(input.targetCats),
        ),
      );
    }
    for (const failureReturn of failureReturns) {
      if (!failureReturn.sourceId) throw new Error('failure return requires an exact source identity');
      // This exact caller was already admitted. Preserve it even if temporarily unavailable;
      // the normal private-input execution boundary decides its deliverability.
      rows.push(
        ...this.createLedgerRows(
          failureReturn,
          failureReturn.sourceId,
          source.timestamp,
          undefined,
          undefined,
          false,
          undefined,
          false,
        ),
      );
    }
    const result = await messageStore.commitLifecycleResponseTerminalWithQueueLedgerAdmission(
      responseMessageId,
      terminalPatch,
      rows,
      this.ledgerStore,
      input?.from.kind === 'user' ? MAX_QUEUE_DEPTH : undefined,
    );
    if (result.kind === 'full') return { outcome: 'full' };
    if (result.kind === 'conflict' && result.reason === 'inputs_changed')
      throw new LifecycleResponseInputsChangedError();
    if (result.kind !== 'applied' && result.kind !== 'replayed') {
      throw new Error(
        `lifecycle response terminal Queue admission conflict: ${result.kind}:${'reason' in result ? result.reason : 'missing'}`,
      );
    }
    const projected = this.cacheLedgerEntries(result.entries);
    for (const threadId of new Set(projected.map((entry) => entry.threadId))) {
      const sameThread = threadId === source.threadId;
      await this.notifyAdmission(
        threadId,
        projected.filter((entry) => entry.threadId === threadId),
        sameThread ? result.message : undefined,
        sameThread ? input?.onQueueEntriesAdmitted : undefined,
      );
    }
    const primary = projected[0];
    return {
      outcome: 'enqueued',
      message: result.message,
      ...(primary ? { entry: primary } : {}),
      entries: projected,
      queuePosition: primary
        ? this.list(primary.threadId, queueEntryOwnerId(primary)).findIndex((entry) => entry.id === primary.id) + 1
        : undefined,
      deduped: result.ledgerReplayed,
    };
  }

  /** Atomically adopt one already-persisted connector message into the ledger. */
  async enqueueExistingMessageDurable(
    messageStore: IMessageStore,
    messageId: string,
    input: QueueEnqueueInput,
  ): Promise<EnqueueMessageResult> {
    const source = await messageStore.getById(messageId);
    if (
      !source ||
      source.threadId !== input.threadId ||
      source.userId !== input.userId ||
      source.content !== input.content ||
      JSON.stringify(source.from) !== JSON.stringify(input.from)
    ) {
      throw new Error('existing Queue source does not match its execution work item');
    }
    const enqueuedAt = this.nextEnqueuedAt();
    const existing = await this.ledgerStore.get(input.threadId, queueEntryId(messageId));
    const rows = this.createLedgerRows(
      input,
      messageId,
      enqueuedAt,
      messageId,
      existing ? [existing] : undefined,
      false,
      undefined,
      true,
      existing ? undefined : await this.admissionPolicy.resolveTargetKinds?.(input.targetCats),
    );
    const result = await messageStore.enqueueExistingMessageWithQueueLedgerAdmission(
      messageId,
      rows,
      this.ledgerStore,
      input.from.kind === 'user' ? MAX_QUEUE_DEPTH : undefined,
    );
    if (result.outcome === 'full') return { outcome: 'full' };
    const projected = this.cacheLedgerEntries(result.entries);
    await this.notifyAdmission(input.threadId, projected, result.message, input.onQueueEntriesAdmitted);
    const primary = projected[0];
    return {
      outcome: 'enqueued',
      message: result.message,
      ...(primary ? { entry: primary } : {}),
      entries: projected,
      queuePosition: primary
        ? this.list(primary.threadId, queueEntryOwnerId(primary)).findIndex((entry) => entry.id === primary.id) + 1
        : undefined,
      deduped: result.deduped,
    };
  }

  /**
   * Atomically verify the selected source entry, bind an optional
   * targetless anchor, and add missing siblings. A terminal race therefore
   * rejects the whole Steer mapping instead of leaving a partial fan-out.
   */
  async mapQueuedMessageTargetsDurable(
    messageStore: Pick<IMessageStore, 'getById'>,
    messageId: string,
    entryId: string,
    bindTargetCatId: string,
    expectedQueuedEntryIds: readonly string[],
    input: QueueEnqueueInput,
  ) {
    const source = await messageStore.getById(messageId);
    if (
      !source ||
      source.threadId !== input.threadId ||
      source.userId !== input.userId ||
      source.content !== input.content ||
      JSON.stringify(source.from) !== JSON.stringify(input.from) ||
      (source.deliveryStatus !== 'queued' && source.deliveryStatus !== 'delivered')
    ) {
      throw new Error('queued Message does not match its target fan-out expansion');
    }
    const anchor = await this.ledgerStore.get(input.threadId, entryId);
    if (!anchor) return { outcome: 'not_found' as const, entries: [] };
    const targetKinds = await this.admissionPolicy.resolveTargetKinds?.([...input.targetCats, bindTargetCatId]);
    if (
      !this.resolveAdmissionInput(
        { ...input, targetCats: [bindTargetCatId], exactTargets: true },
        targetKinds,
      ).targetCats.includes(bindTargetCatId)
    ) {
      throw new Error('Queue target expansion has no valid target');
    }
    const siblingInput: QueueEnqueueInput = { ...input, sourceId: messageId, messageId };
    const siblingRows =
      siblingInput.targetCats.length > 0
        ? this.createLedgerRows(
            siblingInput,
            messageId,
            anchor.enqueuedAt,
            messageId,
            undefined,
            false,
            undefined,
            true,
            targetKinds,
          ).map((row) => ({
            ...row,
            ...(anchor.position !== undefined ? { position: anchor.position } : {}),
          }))
        : [];
    const result = await this.ledgerStore.expandTargets(
      input.threadId,
      entryId,
      bindTargetCatId,
      expectedQueuedEntryIds,
      siblingRows,
    );
    if (result.outcome === 'expanded' || result.outcome === 'replayed') {
      return { ...result, entries: this.cacheLedgerEntries(result.entries) };
    }
    return result;
  }

  /**
   * Apply the user's explicit Steer delta to the current pending target set.
   * Targets delivered while the modal was open are absent from Queue already;
   * this method therefore never reconstructs them from a stale browser list.
   */
  async reconcileQueuedMessageTargetsDurable(
    threadId: string,
    userId: string,
    entryId: string,
    addTargetIds: readonly string[],
    removeTargetIds: readonly string[],
    authorIntentByTarget: Readonly<Record<string, QueueAuthorIntent>>,
  ) {
    const current = await this.ledgerStore.get(threadId, entryId);
    if (current && queueEntryOwnerId(current) !== userId) {
      throw new Error('Queue target reconciliation owner mismatch');
    }
    const targetKinds = await this.admissionPolicy.resolveTargetKinds?.(addTargetIds);
    const resolveTargets = this.admissionPolicy.resolvePreResolvedTargets;
    const validAdditions = resolveTargets
      ? addTargetIds.filter((id) => targetKinds?.get(id) === 'plugin' || resolveTargets([id], false).includes(id))
      : addTargetIds;
    const validIntent = Object.fromEntries(
      Object.entries(authorIntentByTarget).filter(
        ([id]) => validAdditions.includes(id) || current?.targets.includes(id),
      ),
    );
    const result = await this.ledgerStore.reconcileTargets(
      threadId,
      entryId,
      validAdditions,
      removeTargetIds,
      validIntent,
    );
    if (result.outcome === 'updated' || result.outcome === 'replayed') {
      this.removeCachedEntry(threadId, entryId);
      if (result.entry) this.cacheLedgerEntries([result.entry]);
    }
    return result;
  }

  private findEntryAcrossUsers(threadId: string, entryId: string): QueueEntry | undefined {
    for (const queue of this.queues.values()) {
      if (!this.queueMatchesThread(queue, threadId)) continue;
      const entry = queue.find((candidate) => candidate.id === entryId);
      if (entry) return entry;
    }
    return undefined;
  }

  private async claimLedgerEntry(entry: QueueEntry, selectedTargetCatId?: string): Promise<QueueEntry | null> {
    const claimId = randomUUID();
    const claimedAt = Date.now();
    // The selected target has two jobs in the store: bind a targetless row on
    // first dispatch, or claim only that target from an existing target set.
    // Omitting it for targeted rows accidentally claimed every sibling.
    const claimed = await this.ledgerStore.claim(entry.threadId, entry.id, claimId, claimedAt, selectedTargetCatId);
    if (claimed.outcome !== 'claimed') return null;
    const [projected] = this.cacheLedgerEntries(claimed.entries);
    if (!projected) return null;
    this.ledgerClaimIds.set(projected.id, claimId);
    return structuredClone(projected);
  }

  private rememberAdmittedEntry(entry: QueueEntry): void {
    const entries = this.admittedEntries.get(entry.id) ?? [];
    const admitted = structuredClone(entry);
    entries.push(admitted);
    this.admittedAttemptEvidence.set(admitted, new Map());
    this.admittedEntries.set(entry.id, entries);
  }

  private findAdmittedEntry(
    threadId: string,
    entryId: string,
    targetCatId?: string,
    userId?: string,
  ): QueueEntry | undefined {
    return this.admittedEntries
      .get(entryId)
      ?.find(
        (entry) =>
          entry.threadId === threadId &&
          (userId === undefined || queueEntryOwnerId(entry) === userId) &&
          (targetCatId === undefined || entry.targets.includes(targetCatId)),
      );
  }

  /**
   * Read process-local provider attempts carrying any of the exact source
   * messages. Admitted attempts are deliberately absent from the durable
   * pending Queue, so execution evidence must never rediscover them through
   * the ledger.
   */
  findAdmittedEntriesForMessages(
    threadId: string,
    messageIds: readonly string[],
    userId?: string,
    targetCatId?: string,
  ): QueueEntry[] {
    const wanted = new Set(messageIds);
    if (wanted.size === 0) return [];
    return [...this.admittedEntries.values()]
      .flat()
      .filter(
        (entry) =>
          entry.threadId === threadId &&
          (userId === undefined || queueEntryOwnerId(entry) === userId) &&
          (targetCatId === undefined || entry.targets.includes(targetCatId)) &&
          queueEntryMessageIds(entry).some((messageId) => wanted.has(messageId)),
      )
      .map((entry) => structuredClone(entry));
  }

  /** Process-local prompt transport evidence for one admitted attempt; never persisted on Queue state. */
  getAdmittedAttemptEvidence(
    threadId: string,
    entryId: string,
    targetCatId: string,
    userId?: string,
  ): Readonly<AdmittedAttemptEvidence> | null {
    const admitted = this.findAdmittedEntry(threadId, entryId, targetCatId, userId);
    if (!admitted) return null;
    const evidence = this.admittedAttemptEvidence.get(admitted)?.get(targetCatId);
    return evidence ? { ...evidence } : null;
  }

  private forgetAdmittedEntries(threadId: string, entryId: string): QueueEntry[] {
    const entries = this.admittedEntries.get(entryId);
    if (!entries) return [];
    const removed = entries.filter((entry) => entry.threadId === threadId);
    const remaining = entries.filter((entry) => entry.threadId !== threadId);
    if (remaining.length === 0) this.admittedEntries.delete(entryId);
    else this.admittedEntries.set(entryId, remaining);
    return removed.map((entry) => structuredClone(entry));
  }

  /** A completed execution releases only its local attempts; pending or live siblings keep theirs. */
  forgetAdmittedTargets(threadId: string, entryId: string, targetCatIds: readonly string[]): void {
    const entries = this.admittedEntries.get(entryId);
    if (!entries) return;
    const completed = new Set(targetCatIds);
    const remaining = entries.filter((entry) => {
      if (entry.threadId !== threadId) return true;
      entry.targets = entry.targets.filter((target) => !completed.has(target));
      for (const target of completed) this.admittedAttemptEvidence.get(entry)?.delete(target);
      return entry.targets.length > 0;
    });
    if (remaining.length === 0) this.admittedEntries.delete(entryId);
    else this.admittedEntries.set(entryId, remaining);
  }

  private cacheLedgerClaim(entries: readonly QueueLedgerEntry[], claimId: string): QueueEntry[] {
    const projected = this.cacheLedgerEntries(entries);
    for (const entry of projected) {
      const cached = this.findEntry(entry.threadId, queueEntryOwnerId(entry), entry.id);
      if (!cached) continue;
      if (projected.length > 1) {
        cached.retiringGroupId = claimId;
        entry.retiringGroupId = claimId;
      }
      this.ledgerClaimIds.set(cached.id, claimId);
    }
    return projected.map((entry) => this.getEntrySnapshot(entry.threadId, queueEntryOwnerId(entry), entry.id) ?? entry);
  }

  async claimExactSteerEntryDurable(
    threadId: string,
    userId: string,
    entryId: string,
    targetCatId: string,
    claimedAt = Date.now(),
    allowRoutingHeldTarget = false,
  ): Promise<DurableSteerClaimResult> {
    const entry = this.findEntry(threadId, userId, entryId);
    if (!entry) return { outcome: 'rejected', reason: 'entry_not_found' };
    if (entry.status !== 'queued') return { outcome: 'rejected', reason: 'entry_processing' };
    const assignsTargetlessConversation = entry.kind === 'conversation_input' && entry.targets.length === 0;
    if (
      isSystemPinnedQueueEntry(entry) ||
      entry.execution.liveSessionId ||
      (!assignsTargetlessConversation &&
        !(allowRoutingHeldTarget
          ? entry.targets.includes(targetCatId)
          : isOrdinaryQueueTargetEligible(entry, targetCatId)))
    ) {
      return { outcome: 'rejected', reason: 'entry_ineligible' };
    }
    const claimId = randomUUID();
    const claimed = await this.ledgerStore.claim(threadId, entryId, claimId, claimedAt, targetCatId, claimedAt);
    if (claimed.outcome !== 'claimed') {
      return {
        outcome: 'rejected',
        reason: claimed.outcome === 'not_found' ? 'entry_not_found' : 'entry_processing',
      };
    }
    return { outcome: 'claimed', entries: this.cacheLedgerClaim(claimed.entries, claimId), targetCatId };
  }

  /**
   * Bind one ordinary public message to the selected member and persist
   * the operator's non-interrupting delivery choice. This is the Queue-panel
   * counterpart of composer admission: the same row either appends to the
   * exact current run or remains ordinary next work without canceling it.
   */
  async bindContinueCurrentIntentDurable(
    threadId: string,
    userId: string,
    entryId: string,
    targetCatId: string,
    authorIntent: QueueAuthorIntent,
    at = Date.now(),
  ): Promise<QueueEntry | null> {
    const entry = this.findEntry(threadId, userId, entryId);
    if (!entry || entry.status !== 'queued' || !isQueueMessageSelectionEligible(entry)) {
      return null;
    }
    const assignsTargetlessConversation = entry.targets.length === 0;
    if (!assignsTargetlessConversation && !isOrdinaryQueueTargetEligible(entry, targetCatId)) return null;

    const claimId = randomUUID();
    const claimed = await this.ledgerStore.claim(
      threadId,
      entryId,
      claimId,
      at,
      assignsTargetlessConversation ? targetCatId : undefined,
    );
    if (claimed.outcome !== 'claimed' || !claimed.entries[0]) return null;
    const replacement = structuredClone(claimed.entries[0]);
    replacement.delivery.authorIntentByTarget = {
      ...(replacement.delivery.authorIntentByTarget ?? {}),
      [targetCatId]: structuredClone(authorIntent),
    };
    const committed = await this.ledgerStore.commit(threadId, entryId, claimId, 'queued', at, replacement);
    if (committed.outcome !== 'updated') {
      await this.ledgerStore.restore(threadId, entryId, claimId, assignsTargetlessConversation);
      return null;
    }
    const [bound] = this.cacheLedgerEntries([committed.entry]);
    return bound ? structuredClone(bound) : null;
  }

  /** Record the truthful next-work fallback after an exact Append race. */
  async fallbackQueuedAuthorIntentDurable(
    threadId: string,
    userId: string,
    entryId: string,
    targetCatId: string,
    reason: QueueAuthorIntentFallbackReason,
    at = Date.now(),
  ): Promise<boolean> {
    const result = await this.mutateQueuedLedgerEntry(threadId, userId, entryId, (row) => {
      const intent = row.delivery.authorIntentByTarget?.[targetCatId];
      if (!intent || intent.requested !== 'continue_current' || intent.fallbackAt !== undefined) return false;
      row.delivery.authorIntentByTarget = {
        ...(row.delivery.authorIntentByTarget ?? {}),
        [targetCatId]: { ...intent, fallbackAt: at, fallbackReason: reason },
      };
      return true;
    });
    return result?.changed ?? false;
  }

  /** Preserve a refused pending target under the same durable claim, never a second ledger. */
  async holdClaimedRoutingTarget(
    threadId: string,
    entryIds: readonly string[],
    targetCatId: string,
    messageStore: Pick<IMessageStore, 'getById'>,
  ): Promise<void> {
    for (const entryId of entryIds) {
      const claimId = this.ledgerClaimIds.get(entryId);
      const entry = await this.ledgerStore.get(threadId, entryId);
      if (!entry || !entry.targets.includes(targetCatId)) continue;
      const source = entry.payload.messageId ? await messageStore.getById(entry.payload.messageId) : null;
      if (!isOwnerRecoverableRoutingTarget(entry, source, targetCatId)) continue;
      if (!claimId || entry.claimId !== claimId || !entry.claimedTargetIds?.includes(targetCatId))
        throw new Error('routing refusal lost its exact Queue claim');
      entry.delivery.routingHeldTargetIds = [...new Set([...(entry.delivery.routingHeldTargetIds ?? []), targetCatId])];
      const result = await this.ledgerStore.commit(threadId, entryId, claimId, 'claimed', Date.now(), entry);
      if (result.outcome !== 'updated') throw new Error('routing refusal could not persist its Queue hold');
      this.cacheLedgerEntries([result.entry]);
    }
  }

  /** An accepted Steer binds a formerly targetless message even while its recipient is stopping. */
  async requeueDeferredSteer(threadId: string, userId: string, entryId: string, targetCatId: string): Promise<boolean> {
    const entry = this.getEntrySnapshot(threadId, userId, entryId);
    if (
      !entry?.claimId ||
      this.ledgerClaimIds.get(entryId) !== entry.claimId ||
      entry.claimedTargetIds?.length !== 1 ||
      entry.claimedTargetIds[0] !== targetCatId
    )
      return false;
    if (!entry.claimedFromTargetless) return this.restoreClaimedEntries(threadId, [entryId]);
    // Restore would undo this binding and let ordinary routing pick a different recipient.
    delete entry.delivery.steerRequestedAt;
    const queued = await this.ledgerStore.commit(threadId, entryId, entry.claimId, 'queued', Date.now(), entry);
    if (queued.outcome !== 'updated') return false;
    this.ledgerClaimIds.delete(entryId);
    this.cacheLedgerEntries([queued.entry]);
    return true;
  }

  async restoreClaimedEntries(threadId: string, entryIds: readonly string[]): Promise<boolean> {
    let restoredAll = true;
    for (const entryId of entryIds) {
      const claimId = this.ledgerClaimIds.get(entryId);
      if (!claimId) {
        restoredAll = false;
        continue;
      }
      // The durable claim records whether this action bound a formerly
      // targetless entry. Never infer that from the v2 source-derived id: every
      // v2 row has that identity, including already-targeted rows.
      const restored = await this.ledgerStore.restore(threadId, entryId, claimId);
      if (restored.outcome !== 'updated') {
        restoredAll = false;
        continue;
      }
      this.ledgerClaimIds.delete(entryId);
      this.cacheLedgerEntries([restored.entry]);
    }
    return restoredAll;
  }

  async recoverLifecycleAppend(messageStore: IMessageStore, input: LifecycleAppendRecoveryInput) {
    const commit = () => messageStore.commitLifecycleAppendRecovery(input, this.ledgerStore);
    let result;
    try {
      result = await commit();
    } catch {
      result = await commit();
    }
    if (result.kind === 'applied' || result.kind === 'replayed') {
      const source = result.messages[0]!;
      const entryId = queueEntryId(source.id);
      this.removeCachedEntry(source.threadId, entryId);
      if (result.entry) this.cacheLedgerEntries([result.entry]);
      if (result.entry?.status !== 'claimed') this.ledgerClaimIds.delete(entryId);
      if (result.resumed) this.forgetAdmittedTargets(source.threadId, entryId, [input.failure.targetId]);
    }
    return result;
  }

  /** Claim one queued row before an external withdrawal side effect. */
  async claimQueuedEntryForWithdrawal(threadId: string, userId: string, entryId: string): Promise<QueueEntry | null> {
    const entry = this.findEntry(threadId, userId, entryId);
    if (!entry || entry.status !== 'queued') return null;
    return this.claimLedgerEntry(entry);
  }

  /** Freeze the source entry for one message before its withdrawal side effect. */
  async claimMessageEntriesForWithdrawal(
    threadId: string,
    userId: string,
    messageId: string,
    claimedAt = Date.now(),
  ): Promise<DurableMessageClaimResult> {
    const matches = [...this.queues.values()]
      .flat()
      .filter((entry) => entry.threadId === threadId && entry.payload.messageId === messageId);
    if (matches.length === 0 || matches.some((entry) => queueEntryOwnerId(entry) !== userId)) {
      return { outcome: 'not_found' };
    }
    if (matches.some((entry) => entry.status !== 'queued')) return { outcome: 'processing' };
    const claimId = randomUUID();
    const claimed = await this.ledgerStore.claimPrefix(
      threadId,
      matches.map((entry) => entry.id),
      claimId,
      claimedAt,
    );
    if (claimed.outcome !== 'claimed') {
      return { outcome: claimed.outcome === 'not_found' ? 'not_found' : 'processing' };
    }
    const entries = this.cacheLedgerClaim(claimed.entries, claimId);
    return { outcome: 'claimed', entries };
  }

  /** Withdraw every source entry frozen by claimMessageEntriesForWithdrawal. */
  async commitClaimedMessageWithdrawal(threadId: string, entryIds: readonly string[]): Promise<boolean> {
    let committedAll = true;
    for (const entryId of entryIds) {
      if (!(await this.commitClaimedWithdrawal(threadId, entryId))) committedAll = false;
    }
    return committedAll;
  }

  /** Remove a withdrawal claim after its source-message terminal write succeeds. */
  async commitClaimedWithdrawal(threadId: string, entryId: string): Promise<QueueEntry | null> {
    const claimId = this.ledgerClaimIds.get(entryId);
    if (!claimId) return null;
    const committed = await this.ledgerStore.commit(threadId, entryId, claimId, 'withdrawn', Date.now());
    if (committed.outcome !== 'updated') return null;
    this.ledgerClaimIds.delete(entryId);
    return this.removeCachedEntry(threadId, entryId);
  }

  /** Retire one private recipient through the existing target CAS, preserving sibling claims. */
  async withdrawQueuedPrivateTarget(
    threadId: string,
    userId: string,
    entryId: string,
    catId: string,
  ): Promise<QueueEntry | null> {
    const entry = await this.ledgerStore.get(threadId, entryId);
    if (entry?.kind !== 'private_input' || queueEntryOwnerId(entry) !== userId || !entry.targets.includes(catId))
      return null;
    // Private inputs cannot Append. Target reconciliation atomically refuses
    // an already claimed recipient while allowing a different sibling to run.
    const result = await this.ledgerStore.reconcileTargets(threadId, entryId, [], [catId], {});
    if (result.outcome === 'state_changed') return null;
    this.removeCachedEntry(threadId, entryId);
    if ('entry' in result && result.entry) this.cacheLedgerEntries([result.entry]);
    return result.outcome === 'updated' ? { ...entry, targets: [catId] } : null;
  }

  /** Persist explicit ordering through the same claim/commit CAS as dequeue. */
  async setPositionDurable(threadId: string, userId: string, entryId: string, position: number): Promise<boolean> {
    const entry = this.findEntry(threadId, userId, entryId);
    if (
      !entry ||
      entry.status !== 'queued' ||
      entry.kind === 'private_input' ||
      isSystemPinnedQueueEntry(entry) ||
      !Number.isInteger(position) ||
      position < 0
    ) {
      return false;
    }
    const claimId = randomUUID();
    const claimedAt = Date.now();
    const claimed = await this.ledgerStore.claim(threadId, entryId, claimId, claimedAt);
    if (claimed.outcome !== 'claimed' || !claimed.entries[0]) return false;
    const replacement = structuredClone(claimed.entries[0]);
    replacement.position = position;
    const committed = await this.ledgerStore.commit(threadId, entryId, claimId, 'queued', claimedAt, replacement);
    if (committed.outcome !== 'updated') {
      await this.ledgerStore.restore(threadId, entryId, claimId);
      return false;
    }
    this.cacheLedgerEntries([committed.entry]);
    return true;
  }

  /** B is optional provenance. A worker that already claimed this row never waits for it. */
  async recordRoutingAdmissionObservation(
    threadId: string,
    userId: string,
    entryId: string,
    observation: RoutingAdmissionProvenanceV1,
  ): Promise<boolean> {
    const parsed = routingAdmissionProvenanceV1Schema.parse(observation);
    const result = await this.mutateQueuedLedgerEntry(threadId, userId, entryId, (entry) => {
      if (entry.delivery.routingAdmission) return false;
      entry.delivery.routingAdmission = structuredClone(parsed);
      return true;
    });
    // The metadata CAS may briefly win a worker's claim. Restore its ordinary drain notification.
    if (result) await this.notifyAdmission(threadId, [result.entry]);
    return result?.changed ?? false;
  }

  /**
   * Apply a queued-row metadata mutation through the existing ledger claim/commit
   * CAS. This deliberately reuses the five ADR-043 primitives instead of adding
   * a side-channel persistence API for receipts.
   */
  private async mutateQueuedLedgerEntry(
    threadId: string,
    userId: string,
    entryId: string,
    mutate: (entry: QueueLedgerEntry) => boolean,
  ): Promise<{ changed: boolean; entry: QueueEntry } | null> {
    const cached = this.findEntry(threadId, userId, entryId);
    if (!cached || cached.status !== 'queued') return null;
    const claimId = randomUUID();
    const claimedAt = Date.now();
    const claimed = await this.ledgerStore.claim(threadId, entryId, claimId, claimedAt);
    if (claimed.outcome !== 'claimed' || !claimed.entries[0]) return null;
    const replacement = structuredClone(claimed.entries[0]);
    let changed: boolean;
    try {
      changed = mutate(replacement);
    } catch (error) {
      await this.ledgerStore.restore(threadId, entryId, claimId);
      throw error;
    }
    const committed = await this.ledgerStore.commit(threadId, entryId, claimId, 'queued', claimedAt, replacement);
    if (committed.outcome !== 'updated') {
      await this.ledgerStore.restore(threadId, entryId, claimId);
      return null;
    }
    const [entry] = this.cacheLedgerEntries([committed.entry]);
    return entry ? { changed, entry } : null;
  }

  async markProcessingAwakened(
    threadId: string,
    userId: string,
    entryId: string,
    targetCatId: string,
    invocationId: string,
    awakenedAt = Date.now(),
  ): Promise<boolean> {
    const admitted = this.findAdmittedEntry(threadId, entryId, targetCatId, userId);
    if (!admitted) return false;
    const evidenceByTarget = this.admittedAttemptEvidence.get(admitted) ?? new Map<string, AdmittedAttemptEvidence>();
    const evidence = evidenceByTarget.get(targetCatId) ?? {};
    if (evidence.awakenedInvocationId && evidence.awakenedInvocationId !== invocationId) return false;
    evidence.awakenedInvocationId ??= invocationId;
    evidence.awakenedAt ??= awakenedAt;
    evidenceByTarget.set(targetCatId, evidence);
    this.admittedAttemptEvidence.set(admitted, evidenceByTarget);
    return true;
  }

  async markProcessingSeen(
    threadId: string,
    userId: string,
    entryId: string,
    targetCatId: string,
    invocationId: string,
    seenAt = Date.now(),
  ): Promise<{ changed: boolean; newlySeen: boolean }> {
    const admitted = this.findAdmittedEntry(threadId, entryId, targetCatId, userId);
    if (!admitted) return { changed: false, newlySeen: false };
    const evidenceByTarget = this.admittedAttemptEvidence.get(admitted) ?? new Map<string, AdmittedAttemptEvidence>();
    const evidence = evidenceByTarget.get(targetCatId) ?? {};
    const newlySeen = evidence.seenAt === undefined;
    const changed = newlySeen || evidence.seenInvocationId !== invocationId;
    evidence.seenAt ??= seenAt;
    evidence.seenInvocationId = invocationId;
    evidenceByTarget.set(targetCatId, evidence);
    this.admittedAttemptEvidence.set(admitted, evidenceByTarget);
    return { changed, newlySeen };
  }

  /** Durable pending targets whose ordinary public bodies may be covered by this exact projection. */
  async projectedWakeCandidates(
    threadId: string,
    userId: string,
    targetId: string,
    messageIds: readonly string[],
    messageStore: Pick<IMessageStore, 'getById'>,
  ) {
    const indexed = await this.ledgerStore.getByMessageIds(threadId, messageIds);
    const candidates = messageIds.flatMap((messageId) =>
      (indexed.get(messageId) ?? [])
        .filter(
          (entry) =>
            entry.owner.kind === 'user' &&
            entry.owner.userId === userId &&
            ordinaryWakeCoverageEligible(entry, targetId),
        )
        .map((entry) => ({ entryId: entry.id, messageId })),
    );
    const sources = await Promise.all(candidates.map((candidate) => messageStore.getById(candidate.messageId)));
    return candidates.filter((_, index) => {
      const source = sources[index];
      return (
        source &&
        source.userId === userId &&
        source.threadId === threadId &&
        !isTaskHandoffSource(source) &&
        source.visibility !== 'whisper' &&
        isTimelinePublished(source) &&
        !source.recall &&
        !source._tombstone &&
        !source.deletedAt
      );
    });
  }

  async commitProjectedWakeCoverage(messageStore: IMessageStore, input: LifecycleWakeCoverageInput) {
    const result = await messageStore.commitLifecycleWakeCoverage(input, this.ledgerStore);
    if (result.kind === 'applied' || result.kind === 'replayed') {
      for (const [index, candidate] of input.entries.entries()) {
        this.removeCachedEntry(input.threadId, candidate.entryId);
        const remaining = result.entries[index];
        if (remaining) this.cacheLedgerEntries([remaining]);
      }
    }
    return result;
  }

  /** Claim one exact pending target on its source entry before binding a full-body read to the active child. */
  async claimExactExposureDurable(
    threadId: string,
    userId: string,
    entryId: string,
    targetCatId: string,
    messageId: string,
  ): Promise<QueueEntry | null> {
    const entry = this.findEntry(threadId, userId, entryId);
    if (
      !entry ||
      entry.status !== 'queued' ||
      !entry.targets.includes(targetCatId) ||
      !isOrdinaryQueueTargetEligible(entry, targetCatId) ||
      !isOrdinaryBodyReadEntry(entry) ||
      entry.payload.messageId !== messageId
    ) {
      return null;
    }
    return this.claimLedgerEntry(entry, targetCatId);
  }

  /**
   * Remove the adopted target from durable Queue and retain only process-local
   * attempt evidence. History already owns the exact source→target dispatch.
   */
  async commitClaimedAdoptionDurable(
    threadId: string,
    userId: string,
    entryId: string,
    targetCatId: string,
    invocationId: string,
    seenAt: number,
  ): Promise<{ entry: QueueEntry; newlySeen: boolean } | null> {
    const snapshot = this.getEntrySnapshot(threadId, userId, entryId);
    const claimId = this.ledgerClaimIds.get(entryId);
    if (!snapshot || snapshot.status !== 'claimed' || !claimId) return null;
    const durable = await this.ledgerStore.get(threadId, entryId);
    if (!durable || !durable.targets.includes(targetCatId)) return null;
    const admitted = await this.ledgerStore.commit(threadId, entryId, claimId, 'processing', seenAt, durable);
    if (admitted.outcome !== 'updated') return null;
    this.ledgerClaimIds.delete(entryId);
    this.removeCachedEntry(threadId, entryId);
    const remaining = await this.ledgerStore.get(threadId, entryId);
    if (remaining) this.cacheLedgerEntries([remaining]);
    return { entry: admitted.entry, newlySeen: true };
  }

  async claimPreAdmissionFailureAcrossUsersDurable(
    threadId: string,
    entryId: string,
    expectedTargets: readonly string[],
  ): Promise<QueueEntry | null> {
    const queued = this.listQueuedAcrossUsers(threadId);
    const index = queued.findIndex((entry) => entry.id === entryId);
    const selected = queued[index];
    // Failure belongs to the resolved pending recipients, never a replacement
    // added by Steer or a target whose owner has since placed it on hold.
    const matchesResolvedRecipients = (entry: QueueEntry) =>
      entry.targets.length === expectedTargets.length &&
      entry.targets.every((target, position) => target === expectedTargets[position]) &&
      !entry.delivery.routingHeldTargetIds?.some((target) => entry.targets.includes(target));
    if (!selected || !matchesResolvedRecipients(selected)) return null;
    // Recheck the current order after asynchronous target resolution. Disjoint
    // work may settle, but a targetless or overlapping predecessor is a barrier.
    if (
      queued
        .slice(0, index)
        .some(
          (entry) =>
            entry.targets.length === 0 ||
            selected.targets.length === 0 ||
            entry.targets.some((target) => selected.targets.includes(target)),
        )
    )
      return null;
    const claimed = await this.claimLedgerEntry(selected);
    if (!claimed) return null;
    // Claim freezes the durable row. Compare that authoritative snapshot before
    // publishing any failure; a racing edit remains queued for fresh resolution.
    if (!matchesResolvedRecipients(claimed)) {
      await this.rollbackProcessingDurable(threadId, entryId);
      return null;
    }
    return claimed;
  }

  /** Durable counterpart of markProcessingAcrossUsers. */
  async markProcessingDurable(
    threadId: string,
    userId: string,
    resolvedHead: { readonly entryId: string; readonly targetCats: readonly string[] },
  ): Promise<QueueEntry | null> {
    const best = this.peekNextQueued(threadId, userId);
    if (
      !best ||
      best.id !== resolvedHead.entryId ||
      resolvedHead.targetCats.length === 0 ||
      resolvedHead.targetCats.some((catId) => typeof catId !== 'string' || !catId) ||
      new Set(resolvedHead.targetCats).size !== resolvedHead.targetCats.length
    ) {
      return null;
    }
    const selectedTargetCatId = resolvedHead.targetCats[0]!;
    if (best.targets.length > 0 && !best.targets.includes(selectedTargetCatId)) return null;
    return this.claimLedgerEntry(best, selectedTargetCatId);
  }

  /** Durable counterpart of markProcessingAcrossUsers. */
  async markProcessingAcrossUsersDurable(
    threadId: string,
    resolvedHead: { readonly entryId: string; readonly targetCats: readonly string[] },
  ): Promise<QueueEntry | null> {
    const best = this.peekOldestAcrossUsers(threadId);
    if (
      !best ||
      best.id !== resolvedHead.entryId ||
      resolvedHead.targetCats.length === 0 ||
      resolvedHead.targetCats.some((catId) => typeof catId !== 'string' || !catId) ||
      new Set(resolvedHead.targetCats).size !== resolvedHead.targetCats.length
    ) {
      return null;
    }
    const selectedTargetCatId = resolvedHead.targetCats[0]!;
    if (best.targets.length > 0 && !best.targets.includes(selectedTargetCatId)) return null;
    return this.claimLedgerEntry(best, selectedTargetCatId);
  }

  /**
   * Claims the exact queued entry the drain selected, with the prefix members it names. The drain
   * passes over entries that wait for a busy or deferred target, so the selected entry need not be
   * the comparator head; the drain keeps each target's sources in comparator order itself.
   */
  async markProcessingGroupAcrossUsersDurable(
    threadId: string,
    resolvedEntry: { readonly entryId: string; readonly targetCats: readonly string[] },
    entryIds: readonly string[],
  ): Promise<{ entry: QueueEntry; members: QueueEntry[] } | null> {
    const primary = this.findEntryAcrossUsers(threadId, resolvedEntry.entryId);
    if (
      !primary ||
      primary.status !== 'queued' ||
      entryIds[0] !== primary.id ||
      entryIds.length === 0 ||
      new Set(entryIds).size !== entryIds.length ||
      resolvedEntry.targetCats.length === 0 ||
      new Set(resolvedEntry.targetCats).size !== resolvedEntry.targetCats.length
    ) {
      return null;
    }
    const selectedTargetCatId = resolvedEntry.targetCats.length === 1 ? resolvedEntry.targetCats[0]! : undefined;
    const selected = entryIds.map((entryId) => this.findEntryAcrossUsers(threadId, entryId));
    if (
      selected.some(
        (entry) =>
          !entry ||
          entry.status !== 'queued' ||
          queueEntryOwnerId(entry) !== queueEntryOwnerId(primary) ||
          (selectedTargetCatId
            ? entry.targets.length > 0 && !entry.targets.includes(selectedTargetCatId)
            : entry.targets.length !== resolvedEntry.targetCats.length ||
              resolvedEntry.targetCats.some((catId) => !entry.targets.includes(catId))),
      )
    ) {
      return null;
    }
    const claimId = randomUUID();
    const claimedAt = Date.now();
    const claimed = await this.ledgerStore.claimPrefix(threadId, entryIds, claimId, claimedAt, selectedTargetCatId);
    if (claimed.outcome !== 'claimed') return null;
    const projected = this.cacheLedgerClaim(claimed.entries, claimId);
    const byId = new Map(projected.map((entry) => [entry.id, entry]));
    const claimedPrimary = byId.get(primary.id);
    if (!claimedPrimary) return null;
    return {
      entry: claimedPrimary,
      members: entryIds
        .slice(1)
        .map((entryId) => byId.get(entryId))
        .filter((entry): entry is QueueEntry => !!entry),
    };
  }

  async markProcessingGroupDurable(
    threadId: string,
    userId: string,
    resolvedHead: { readonly entryId: string; readonly targetCats: readonly string[] },
    entryIds: readonly string[],
  ): Promise<{ entry: QueueEntry; members: QueueEntry[] } | null> {
    const best = this.peekNextQueued(threadId, userId);
    if (
      !best ||
      best.id !== resolvedHead.entryId ||
      entryIds[0] !== best.id ||
      entryIds.length === 0 ||
      new Set(entryIds).size !== entryIds.length ||
      resolvedHead.targetCats.length === 0 ||
      new Set(resolvedHead.targetCats).size !== resolvedHead.targetCats.length
    ) {
      return null;
    }
    const selectedTargetCatId = resolvedHead.targetCats.length === 1 ? resolvedHead.targetCats[0]! : undefined;
    const selected = entryIds.map((entryId) => this.findEntry(threadId, userId, entryId));
    if (
      selected.some(
        (entry) =>
          !entry ||
          entry.status !== 'queued' ||
          (selectedTargetCatId
            ? entry.targets.length > 0 && !entry.targets.includes(selectedTargetCatId)
            : entry.targets.length !== resolvedHead.targetCats.length ||
              resolvedHead.targetCats.some((catId) => !entry.targets.includes(catId))),
      )
    ) {
      return null;
    }
    const claimId = randomUUID();
    const claimedAt = Date.now();
    const claimed = await this.ledgerStore.claimPrefix(threadId, entryIds, claimId, claimedAt, selectedTargetCatId);
    if (claimed.outcome !== 'claimed') return null;
    const projected = this.cacheLedgerClaim(claimed.entries, claimId);
    const byId = new Map(projected.map((entry) => [entry.id, entry]));
    const primary = byId.get(best.id);
    if (!primary) return null;
    return {
      entry: primary,
      members: entryIds
        .slice(1)
        .map((entryId) => byId.get(entryId))
        .filter((entry): entry is QueueEntry => !!entry),
    };
  }

  async markProcessingByIdDurable(threadId: string, entryId: string, targetCatId: string): Promise<QueueEntry | null> {
    const entry = this.findEntryAcrossUsers(threadId, entryId);
    if (!entry || entry.status !== 'queued') return null;
    if (entry.targets.length > 0 && !entry.targets.includes(targetCatId)) return null;
    return this.claimLedgerEntry(entry, targetCatId);
  }

  async commitClaimedProcessing(threadId: string, entryIds: readonly string[], at = Date.now()): Promise<boolean> {
    for (const entryId of entryIds) {
      const claimId = this.ledgerClaimIds.get(entryId);
      if (!claimId) continue;
      const cached = this.findEntryAcrossUsers(threadId, entryId);
      const committed = await this.ledgerStore.commit(threadId, entryId, claimId, 'processing', at, cached);
      if (committed.outcome !== 'updated') return false;
      this.ledgerClaimIds.delete(entryId);
      this.removeCachedEntry(threadId, entryId);
      const remaining = await this.ledgerStore.get(threadId, entryId);
      if (remaining) this.cacheLedgerEntries([remaining]);
      this.rememberAdmittedEntry(committed.entry);
    }
    return true;
  }

  /**
   * Retire one target after its durable History receiver/ref exists.
   *
   * Multi-target dequeue keeps the source claim open until every sibling has
   * either retired itself or restored the remaining claim. If a sibling wins a
   * restore race first, remove this already-dispatched target from the queued
   * row through the same canonical target reconciliation primitive.
   */
  async retireClaimedLifecycleTarget(
    threadId: string,
    entryId: string,
    targetCatId: string,
    at = Date.now(),
  ): Promise<LifecycleTargetRetirementResult> {
    const cached = this.findEntryAcrossUsers(threadId, entryId);
    const claimId = this.ledgerClaimIds.get(entryId);
    if (cached && claimId) {
      const retirement = await this.commitClaimedLifecycleTarget(threadId, cached, claimId, targetCatId, at);
      if (retirement) return retirement;
    }

    const durable = await this.ledgerStore.get(threadId, entryId);
    if (!durable) {
      this.ledgerClaimIds.delete(entryId);
      this.removeCachedEntry(threadId, entryId);
      return { outcome: 'retired', rowStatus: 'absent' };
    }
    if (durable.status === 'claimed' && claimId && durable.claimId === claimId) {
      const retirement = await this.commitClaimedLifecycleTarget(threadId, durable, claimId, targetCatId, at);
      return retirement ?? { outcome: 'state_changed' };
    }
    if (durable.status !== 'queued') return { outcome: 'state_changed' };
    return this.retireLifecycleTargetFromQueuedRow(durable, targetCatId, at);
  }

  private async commitClaimedLifecycleTarget(
    threadId: string,
    cached: QueueEntry,
    claimId: string,
    targetCatId: string,
    at: number,
  ): Promise<LifecycleTargetRetirementResult | null> {
    const committed = await this.ledgerStore.commit(threadId, cached.id, claimId, 'processing', at, cached, [
      targetCatId,
    ]);
    if (committed.outcome !== 'updated') return null;
    this.removeCachedEntry(threadId, cached.id);
    const remaining = await this.ledgerStore.get(threadId, cached.id);
    if (remaining) this.cacheLedgerEntries([remaining]);
    this.rememberAdmittedEntry(committed.entry);
    if (remaining?.status === 'claimed') return { outcome: 'retired', rowStatus: 'claimed' };
    this.ledgerClaimIds.delete(cached.id);
    return { outcome: 'retired', rowStatus: remaining?.status === 'queued' ? 'queued' : 'absent' };
  }

  private async retireLifecycleTargetFromQueuedRow(
    durable: QueueLedgerEntry,
    targetCatId: string,
    at: number,
  ): Promise<LifecycleTargetRetirementResult> {
    const attempted = structuredClone(durable);
    attempted.targets = [targetCatId];
    attempted.status = 'processing';
    attempted.processingStartedAt = at;
    delete attempted.claimId;
    delete attempted.claimedAt;
    delete attempted.claimedTargetIds;
    delete attempted.claimedFromTargetless;

    if (!durable.targets.includes(targetCatId)) {
      this.rememberAdmittedEntry(attempted);
      return { outcome: 'retired', rowStatus: 'queued' };
    }

    const reconciled = await this.ledgerStore.reconcileTargets(durable.threadId, durable.id, [], [targetCatId], {});
    if (reconciled.outcome === 'not_found') {
      this.rememberAdmittedEntry(attempted);
      return { outcome: 'retired', rowStatus: 'absent' };
    }
    if (!('entry' in reconciled)) return { outcome: 'state_changed' };
    this.ledgerClaimIds.delete(durable.id);
    this.removeCachedEntry(durable.threadId, durable.id);
    if (reconciled.entry) this.cacheLedgerEntries([reconciled.entry]);
    this.rememberAdmittedEntry(attempted);
    return { outcome: 'retired', rowStatus: reconciled.entry ? 'queued' : 'absent' };
  }

  async rollbackProcessingDurable(threadId: string, entryId: string, expectedClaimId?: string): Promise<boolean> {
    const claimId = this.ledgerClaimIds.get(entryId);
    if (!claimId || (expectedClaimId !== undefined && claimId !== expectedClaimId)) return false;
    const restored = await this.ledgerStore.restore(threadId, entryId, claimId);
    if (restored.outcome !== 'updated') return false;
    this.ledgerClaimIds.delete(entryId);
    this.cacheLedgerEntries([restored.entry]);
    return true;
  }

  private removeCachedEntry(threadId: string, entryId: string): QueueEntry | null {
    for (const queue of this.queues.values()) {
      if (!this.queueMatchesThread(queue, threadId)) continue;
      const index = queue.findIndex((entry) => entry.id === entryId);
      if (index < 0) continue;
      const removed = queue.splice(index, 1)[0] ?? null;
      if (removed?.payload.messageId) this.signalSourceChanged(threadId, queueEntryOwnerId(removed));
      return removed;
    }
    return null;
  }

  async removeProcessedAcrossUsersDurable(
    threadId: string,
    entryId: string,
    terminalOutcome: QueueAttemptSettlementOutcome = 'handled',
    failureReason?: QueueTargetAttemptTerminalReason,
    terminalAt = Date.now(),
    expectedAttempt?: QueueEntry,
  ): Promise<QueueEntry | null> {
    const snapshot = expectedAttempt ?? this.findEntryAcrossUsers(threadId, entryId);
    if (!snapshot || snapshot.status !== 'claimed') {
      if (expectedAttempt) {
        const admitted = this.findAdmittedEntry(threadId, entryId, expectedAttempt.targets[0]);
        const removed = admitted ? structuredClone(admitted) : null;
        this.forgetAdmittedTargets(threadId, entryId, expectedAttempt.targets);
        return removed;
      }
      return this.forgetAdmittedEntries(threadId, entryId)[0] ?? null;
    }
    // The attempt carries its original claim. Never borrow a newer sibling's token from the cache.
    const claimId = snapshot.claimId;
    const claimedTargetIds = snapshot.claimedTargetIds;
    if (!claimId || !claimedTargetIds || (claimedTargetIds.length === 0 && snapshot.targets.length > 0)) return null;
    const committed = await this.ledgerStore.commit(
      threadId,
      entryId,
      claimId,
      'withdrawn',
      terminalAt,
      undefined,
      // A targetless admission failure retires the empty row under the same claim token.
      claimedTargetIds.length > 0 ? claimedTargetIds : undefined,
    );
    if (committed.outcome !== 'updated') return null;
    if (this.ledgerClaimIds.get(entryId) === claimId) this.ledgerClaimIds.delete(entryId);
    this.removeCachedEntry(threadId, entryId);
    const remaining = await this.ledgerStore.get(threadId, entryId);
    if (remaining) this.cacheLedgerEntries([remaining]);
    return committed.entry;
  }

  async removeProcessedDurable(threadId: string, userId: string, entryId: string): Promise<QueueEntry | null> {
    const snapshot =
      this.getEntrySnapshot(threadId, userId, entryId) ?? this.findAdmittedEntry(threadId, entryId, undefined, userId);
    if (!snapshot) return null;
    return this.removeProcessedAcrossUsersDurable(threadId, entryId, 'handled', undefined, Date.now(), snapshot);
  }

  /** Terminalize one exact row without manufacturing a rollback path. */
  async terminalizeEntryDurable(
    threadId: string,
    userId: string,
    entryId: string,
    terminalOutcome: QueueAttemptSettlementOutcome = 'handled',
    failureReason?: QueueTargetAttemptTerminalReason,
  ): Promise<QueueEntry | null> {
    const snapshot = this.getEntrySnapshot(threadId, userId, entryId);
    if (!snapshot) return null;
    if (snapshot.status === 'queued') {
      const claimed = await this.claimQueuedEntryForWithdrawal(threadId, userId, entryId);
      if (!claimed) return null;
      if (!(await this.commitClaimedProcessing(threadId, [entryId]))) {
        await this.restoreClaimedEntries(threadId, [entryId]);
        return null;
      }
      return this.removeProcessedAcrossUsersDurable(threadId, entryId, terminalOutcome, failureReason);
    }
    // A reversible claim is projected as processing for legacy readers. Do not
    // steal another action's in-flight authority.
    if (this.ledgerClaimIds.has(entryId)) return null;
    return this.removeProcessedAcrossUsersDurable(threadId, entryId, terminalOutcome, failureReason);
  }

  async getDurableEntry(threadId: string, entryId: string): Promise<QueueLedgerEntry | null> {
    return this.ledgerStore.get(threadId, entryId);
  }

  async getDurableEntriesForMessages(
    threadId: string,
    messageIds: readonly string[],
  ): Promise<Map<string, QueueLedgerEntry[]>> {
    return this.ledgerStore.getByMessageIds(threadId, messageIds);
  }

  /** Read every durable pending entry for recovery classification. */
  async listAllDurable(threadId: string): Promise<QueueLedgerEntry[]> {
    return this.ledgerStore.list(threadId);
  }

  /** Read every active durable row owned by one user across retained threads. */
  async listOwnerDurableEntries(ownerUserId: string): Promise<QueueLedgerEntry[]> {
    const entries: QueueLedgerEntry[] = [];
    for (const threadId of await this.ledgerStore.listThreadIds()) {
      const rows = await this.ledgerStore.list(threadId);
      entries.push(...rows.filter((row) => row.owner.kind === 'user' && row.owner.userId === ownerUserId));
    }
    return entries;
  }

  /** Check if any entry in the thread already carries this messageId (connector retry dedup). */
  hasEntryWithMessageId(threadId: string, messageId: string): boolean {
    return this.findEntryWithMessageId(threadId, messageId) !== null;
  }

  /** Return the exact Queue carrier for a persisted message across user scopes. */
  findEntryWithMessageId(threadId: string, messageId: string): QueueEntry | null {
    for (const q of this.queues.values()) {
      if (!this.queueMatchesThread(q, threadId)) continue;
      const entry = q.find((e) => e.payload.messageId === messageId);
      if (entry) return structuredClone(entry);
    }
    return null;
  }

  /** Retire a structured successor through the canonical ledger transaction. */
  async retireActionSuccessorFenceDurable(fence: ActionSuccessorFence): Promise<ActionSuccessorQueueRetirement[]> {
    const retired: ActionSuccessorQueueRetirement[] = [];
    const matches = [...this.queues.values()]
      .flat()
      .filter((entry) => actionSuccessorFencesMatch(entry.execution.actionSuccessorFence, fence));
    for (const entry of matches) {
      const ownerId = queueEntryOwnerId(entry);
      if (await this.terminalizeEntryDurable(entry.threadId, ownerId, entry.id)) {
        retired.push({
          entryId: entry.id,
          threadId: entry.threadId,
          userId: ownerId,
          messageIds: exactA2ASourceMessageIds(entry),
        });
      }
    }
    return retired;
  }

  /** Read the exact process carriers before durable custody retirement. */
  listActionSuccessorFence(fence: ActionSuccessorFence): ActionSuccessorQueueRetirement[] {
    const matches: ActionSuccessorQueueRetirement[] = [];
    for (const queue of this.queues.values()) {
      for (const entry of queue) {
        if (!actionSuccessorFencesMatch(entry.execution.actionSuccessorFence, fence)) continue;
        matches.push({
          entryId: entry.id,
          threadId: entry.threadId,
          userId: queueEntryOwnerId(entry),
          messageIds: exactA2ASourceMessageIds(entry),
        });
      }
    }
    return matches;
  }

  /** Shallow copy of all entries sorted by dequeue priority (comparator order). */
  list(threadId: string, userId: string): QueueEntry[] {
    const q = this.queues.get(this.scopeKey(threadId, userId));
    if (!q) return [];
    return [...q].sort(InvocationQueue.compareEntries).map((entry) => structuredClone(entry));
  }

  /** Canonical hydrated scopes used to resume pending ledger work after startup. */
  listScopes(): Array<{ threadId: string; userId: string }> {
    const scopes: Array<{ threadId: string; userId: string }> = [];
    for (const queue of this.queues.values()) {
      const first = queue[0];
      if (first) scopes.push({ threadId: first.threadId, userId: queueEntryOwnerId(first) });
    }
    return scopes;
  }

  /** Exact process-local Queue snapshot fence used by explicit row actions. */
  snapshotRevision(threadId: string, userId: string): string {
    // A claim fences its own row separately. Other rows should see the same
    // revision before and during a reversible claim, and after its restoration.
    const rows = this.list(threadId, userId).map(
      ({
        claimId,
        claimedAt,
        claimedTargetIds,
        claimedFromTargetless,
        retiringGroupId,
        status,
        delivery: { steerRequestedAt, ...delivery },
        ...row
      }) => ({
        ...row,
        delivery,
        status: status === 'claimed' ? 'queued' : status,
        ...(claimedFromTargetless ? { targets: [] } : {}),
      }),
    );
    return createHash('sha256')
      .update(
        JSON.stringify(rows, (_key, value: unknown) => {
          // Redis can reorder object keys when it restores a claimed row.
          // Keep queue and target order, but ignore object insertion order.
          if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
          const fields = value as Record<string, unknown>;
          return Object.fromEntries(
            Object.keys(fields)
              .sort()
              .map((key) => [key, fields[key]]),
          );
        }),
      )
      .digest('base64url');
  }

  /**
   * Claim one selected public row without borrowing ordinary head-dequeue
   * semantics. Revision and the complete target set are checked in the same
   * synchronous mutation that crosses queued -> processing.
   */
  async claimExactAppend(
    threadId: string,
    userId: string,
    entryId: string,
    expectedQueueRevision: string,
    expectedTargetIds: readonly string[],
  ): Promise<QueueEntry | null> {
    if (this.snapshotRevision(threadId, userId) !== expectedQueueRevision) return null;
    const entry = this.findEntry(threadId, userId, entryId);
    if (
      !entry ||
      entry.status !== 'queued' ||
      entry.kind === 'private_input' ||
      isSystemPinnedQueueEntry(entry) ||
      expectedTargetIds.length !== 1 ||
      !queueEntryTargetCats(entry).includes(expectedTargetIds[0]!) ||
      expectedTargetIds.some((targetId) => !isOrdinaryQueueTargetEligible(entry, targetId))
    ) {
      return null;
    }
    return this.claimLedgerEntry(entry, expectedTargetIds[0]);
  }

  /** Persist the exact Active Run body exposure before the Queue row is detached. */
  getEntrySnapshot(threadId: string, userId: string, entryId: string): QueueEntry | null {
    const entry = this.findEntry(threadId, userId, entryId);
    return entry ? structuredClone(entry) : null;
  }

  /** Resolve a durable carrier by its globally unique entry id without trusting a source-thread projection. */

  /** Restore one exact TTL-0 Queue owner after process restart or failed persistence. Idempotent by entryId. */
  getQueuedFreshnessMessagesForCat(
    threadId: string,
    userId: string,
    catId: string,
    opts?: { excludeEntryId?: string; parentInvocationId?: string },
  ): Array<{
    entryId: string;
    from: MessageFrom;
    content: string;
    messageId?: string | null;
    sourceCategory?: QueueEntry['sourceCategory'];
  }> {
    return this.list(threadId, userId)
      .filter((entry) => entry.id !== opts?.excludeEntryId)
      .filter((entry) => entry.status === 'queued' && isOrdinaryQueueTargetEligible(entry, catId))
      .filter((entry) => InvocationQueue.canExposeToCurrentParent(entry, catId, opts?.parentInvocationId))
      .map((entry) => ({
        entryId: entry.id,
        from: structuredClone(entry.from),
        content: entry.payload.content,
        ...(entry.payload.messageId !== undefined ? { messageId: entry.payload.messageId } : {}),
        ...(entry.sourceCategory ? { sourceCategory: entry.sourceCategory } : {}),
      }));
  }

  /** Queued bodies readable by a target cat until one exact active child adopts them. */
  getQueuedBodyMessagesForCat(
    threadId: string,
    userId: string,
    catId: string,
    parentInvocationId?: string,
  ): Array<{
    entryId: string;
    from: MessageFrom;
    content: string;
    messageId?: string | null;
    alreadyExposed: boolean;
    readDisposition: 'adopt' | 'seen_only';
  }> {
    return this.list(threadId, userId)
      .filter((entry) => entry.status === 'queued' && isOrdinaryQueueTargetEligible(entry, catId))
      .filter(isOrdinaryBodyReadEntry)
      .filter((entry) => InvocationQueue.canExposeToCurrentParent(entry, catId, parentInvocationId))
      .map((entry) => ({
        entryId: entry.id,
        from: structuredClone(entry.from),
        content: entry.payload.content,
        alreadyExposed: false,
        // Only an ordinary full-body read may adopt this exact pending target.
        // Structured wait/action/scheduled/domain owners were excluded above.
        readDisposition: entry.payload.messageId !== undefined ? 'adopt' : 'seen_only',
        ...(entry.payload.messageId !== undefined ? { messageId: entry.payload.messageId } : {}),
      }));
  }

  private static canExposeToCurrentParent(
    entry: Pick<QueueEntry, 'delivery'>,
    catId: string,
    parentInvocationId: string | undefined,
  ): boolean {
    // All ordinary sources follow the same saved policy and exact-parent fence.
    const authorIntent = entry.delivery.authorIntentByTarget?.[catId];
    return Boolean(
      parentInvocationId &&
        authorIntent?.requested === 'continue_current' &&
        authorIntent.fallbackAt === undefined &&
        authorIntent.boundParentInvocationId === parentInvocationId,
    );
  }

  size(threadId: string, userId: string): number {
    const q = this.queues.get(this.scopeKey(threadId, userId));
    if (!q) return 0;
    return q.filter((e) => e.status === 'queued').length;
  }

  /**
   * Move entry up or down in comparator order by swapping positions with its neighbor.
   * Returns false if entry is processing or not found.
   */
  peekNextQueued(threadId: string, userId: string): QueueEntry | null {
    const q = this.queues.get(this.scopeKey(threadId, userId));
    if (!q) return null;
    const queued = q.filter((entry) => entry.status === 'queued');
    if (queued.length === 0) return null;
    queued.sort(InvocationQueue.compareEntries);
    return structuredClone(queued[0]!);
  }

  /** The comparator head: the oldest queued entry of the thread across users. */
  peekOldestAcrossUsers(threadId: string): QueueEntry | null {
    let best: QueueEntry | null = null;
    for (const q of this.queues.values()) {
      if (!this.queueMatchesThread(q, threadId)) continue;
      for (const e of q) {
        if (e.status !== 'queued') continue;
        if (!best || InvocationQueue.compareEntries(e, best) < 0) {
          best = e;
        }
      }
    }
    return best ? { ...best } : null;
  }

  /** Every queued entry of the thread across users, in comparator order, head first. */
  listQueuedAcrossUsers(threadId: string): QueueEntry[] {
    const queued: QueueEntry[] = [];
    for (const q of this.queues.values()) {
      if (!this.queueMatchesThread(q, threadId)) continue;
      for (const e of q) if (e.status === 'queued') queued.push(e);
    }
    return queued.sort(InvocationQueue.compareEntries).map((entry) => ({ ...entry }));
  }

  /** Short claims still own their remaining recipients' positions until durable handoff or restoration. */
  listPendingAcrossUsers(threadId: string): QueueEntry[] {
    return [...this.queues.values()]
      .filter((entries) => this.queueMatchesThread(entries, threadId))
      .flatMap((entries) => entries.filter((entry) => entry.status === 'queued' || entry.status === 'claimed'))
      .sort(InvocationQueue.compareEntries)
      .map((entry) => structuredClone(entry));
  }

  /** One entry of the thread by id, whichever user owns it. */
  getEntrySnapshotAcrossUsers(threadId: string, entryId: string): QueueEntry | null {
    const entry = this.findEntryAcrossUsers(threadId, entryId);
    return entry ? structuredClone(entry) : null;
  }

  /** Mark the strict comparator head across users as processing. */
  getProcessingGroupAcrossUsers(threadId: string, entryId: string): QueueEntry[] | null {
    const selected = this.findAdmittedEntry(threadId, entryId) ?? this.findEntryAcrossUsers(threadId, entryId);
    if (!selected || (selected.status !== 'claimed' && selected.status !== 'processing')) return null;
    if (!selected.retiringGroupId) return [structuredClone(selected)];
    const group = [...this.queues.values(), ...this.admittedEntries.values()]
      .flatMap((entries) => entries)
      .filter(
        (entry) =>
          entry.threadId === threadId &&
          (entry.status === 'claimed' || entry.status === 'processing') &&
          entry.retiringGroupId === selected.retiringGroupId,
      );
    return group.length > 0 ? group.map((entry) => structuredClone(entry)) : null;
  }

  /**
   * Atomically tombstone one processing carrier and every member of its exact
   * Steer reservation. Supersession paths use this instead of treating the
   * primary row as the whole reservation. Ordinary attempt settlement remains
   * per-entry and must keep using removeProcessedAcrossUsers.
   */
  findProcessingByCat(threadId: string, catId: string, excludeEntryId?: string): QueueEntry | null {
    for (const q of [...this.queues.values(), ...this.admittedEntries.values()]) {
      if (!this.queueMatchesThread(q, threadId)) continue;
      const entry = q.find(
        (e) =>
          (e.status === 'claimed' || e.status === 'processing') && e.id !== excludeEntryId && e.targets.includes(catId),
      );
      if (entry) return structuredClone(entry);
    }
    return null;
  }

  /** Get unique userIds that have entries (any status) for this thread. */
  listUsersForThread(threadId: string): string[] {
    const users: string[] = [];
    for (const q of this.queues.values()) {
      if (!this.queueMatchesThread(q, threadId) || q.length === 0) continue;
      users.push(queueEntryOwnerId(q[0]!));
    }
    return users;
  }

  /** F122B: List all queued autoExecute entries for a thread (for scanning past busy slots). */
  listAutoExecute(threadId: string): QueueEntry[] {
    const result: QueueEntry[] = [];
    for (const q of this.queues.values()) {
      if (!this.queueMatchesThread(q, threadId)) continue;
      for (const e of q) {
        if (
          e.status !== 'queued' ||
          !e.execution.autoExecute ||
          (e.targets.length > 0 && e.targets.every((catId) => !isOrdinaryQueueTargetEligible(e, catId)))
        )
          continue;
        result.push(structuredClone(e));
      }
    }
    return result;
  }

  /** F122B: Count queued+processing agent-sourced entries for a thread (depth tracking).
   *  Queued entries are valid pending work regardless of age; processing entries
   *  have their own stale guard in hasActiveOrQueuedAgentForCat/hasPendingForCat. */
  countAgentEntriesForThread(threadId: string): number {
    let count = 0;
    for (const q of this.queues.values()) {
      if (!this.queueMatchesThread(q, threadId)) continue;
      for (const e of q) {
        if (e.from.kind !== 'agent' || e.targets.length === 0) continue;
        count++;
      }
    }
    for (const entries of this.admittedEntries.values()) {
      count += entries.filter((entry) => entry.threadId === threadId && entry.from.kind === 'agent').length;
    }
    return count;
  }

  /** F122B: Check if a specific cat already has a queued agent entry for this thread.
   *  Used by callback-a2a-trigger for dedup — only checks 'queued' so that new handoffs
   *  can still be enqueued while an earlier entry is processing.
   */
  hasQueuedAgentForCat(threadId: string, catId: string): boolean {
    for (const q of this.queues.values()) {
      if (!this.queueMatchesThread(q, threadId)) continue;
      for (const e of q) {
        if (e.from.kind === 'agent' && e.status === 'queued' && isQueueTargetPending(e, catId)) {
          return true;
        }
      }
    }
    return false;
  }

  /** Cross-path dedup guard for queued or live agent work targeting one cat. */
  hasActiveOrQueuedAgentForCat(threadId: string, catId: string, opts?: { excludeEntryId?: string }): boolean {
    const now = Date.now();
    for (const q of this.queues.values()) {
      if (!this.queueMatchesThread(q, threadId)) continue;
      for (const e of q) {
        if (opts?.excludeEntryId && e.id === opts.excludeEntryId) continue;
        if (e.from.kind !== 'agent' || !isQueueTargetPending(e, catId)) continue;

        if (e.status === 'claimed' || e.status === 'processing') {
          // Use processingStartedAt (when the entry actually began processing),
          // NOT createdAt (when it was enqueued). An entry may sit queued for a
          // long time before being picked up — using createdAt would falsely
          // expire it the moment it starts processing. (P1 fix per codex review)
          const processingAge = now - (e.processingStartedAt ?? e.claimedAt ?? e.enqueuedAt);
          if (processingAge < InvocationQueue.STALE_PROCESSING_THRESHOLD_MS) {
            this.log?.info(
              {
                threadId,
                catId,
                matchedEntry: {
                  entryId: e.id,
                  status: e.status,
                  processingAgeMs: processingAge,
                  owner: e.owner,
                },
              },
              '[DIAG] hasActiveOrQueuedAgentForCat hit',
            );
            return true;
          }
          // Stale processing — zombie defense
          this.log?.warn(
            {
              threadId,
              catId,
              matchedEntry: {
                entryId: e.id,
                status: e.status,
                processingAgeMs: processingAge,
                owner: e.owner,
              },
            },
            '[DIAG] hasActiveOrQueuedAgentForCat: ignoring stale processing entry (zombie defense)',
          );
          continue;
        }

        if (e.status === 'queued') {
          this.log?.info(
            {
              threadId,
              catId,
              matchedEntry: {
                entryId: e.id,
                status: e.status,
                queuedAgeMs: now - e.enqueuedAt,
                owner: e.owner,
              },
            },
            '[DIAG] hasActiveOrQueuedAgentForCat hit',
          );
          return true;
        }
      }
    }
    for (const entries of this.admittedEntries.values()) {
      if (
        entries.some(
          (entry) =>
            entry.threadId === threadId &&
            entry.id !== opts?.excludeEntryId &&
            entry.from.kind === 'agent' &&
            entry.targets.includes(catId),
        )
      ) {
        return true;
      }
    }
    return false;
  }

  /** Check for any queued/processing entry targeting a cat, optionally narrowed by source. */
  hasPendingForCat(
    threadId: string,
    catId: string,
    opts?: {
      excludeEntryId?: string;
      userId?: string;
      sources?: Array<ReturnType<typeof queueEntrySource>>;
      sourceCategories?: NonNullable<QueueEntry['sourceCategory']>[];
      continuationKey?: string;
    },
  ): boolean {
    const now = Date.now();
    for (const q of this.queues.values()) {
      if (!this.queueMatchesThread(q, threadId)) continue;
      for (const e of q) {
        if (opts?.excludeEntryId && e.id === opts.excludeEntryId) continue;
        if (opts?.userId && queueEntryOwnerId(e) !== opts.userId) continue;
        if (!isQueueTargetPending(e, catId)) continue;
        if (opts?.sources && !opts.sources.includes(queueEntrySource(e))) continue;
        if (opts?.sourceCategories) {
          if (!e.sourceCategory || !opts.sourceCategories.includes(e.sourceCategory)) continue;
        }
        if (opts?.continuationKey !== undefined && e.payload.sourceRecordId !== opts.continuationKey) continue;

        if (e.status === 'queued') {
          return true;
        }

        if (e.status === 'claimed' || e.status === 'processing') {
          const processingAge = now - (e.processingStartedAt ?? e.claimedAt ?? e.enqueuedAt);
          if (processingAge >= InvocationQueue.STALE_PROCESSING_THRESHOLD_MS) {
            this.log?.warn(
              {
                threadId,
                catId,
                matchedEntry: {
                  entryId: e.id,
                  status: e.status,
                  processingAgeMs: processingAge,
                  owner: e.owner,
                },
              },
              '[DIAG] hasPendingForCat: ignoring stale processing entry (zombie defense)',
            );
            continue;
          }
          return true;
        }
      }
    }
    for (const entries of this.admittedEntries.values()) {
      for (const entry of entries) {
        if (entry.threadId !== threadId || !entry.targets.includes(catId)) continue;
        if (opts?.excludeEntryId && entry.id === opts.excludeEntryId) continue;
        if (opts?.userId && queueEntryOwnerId(entry) !== opts.userId) continue;
        if (opts?.sources && !opts.sources.includes(queueEntrySource(entry))) continue;
        if (
          opts?.sourceCategories &&
          (!entry.sourceCategory || !opts.sourceCategories.includes(entry.sourceCategory))
        ) {
          continue;
        }
        if (opts?.continuationKey !== undefined && entry.payload.sourceRecordId !== opts.continuationKey) continue;
        return true;
      }
    }
    return false;
  }

  /** #555: Whether a specific cat has any queued or processing entries in this thread (any source).
   *  Queued entries remain valid pending work regardless of age; only stale processing
   *  entries are ignored to prevent zombie entries from permanently blocking a cat. */
  hasQueuedOrProcessingForCat(threadId: string, catId: string): boolean {
    const now = Date.now();
    for (const q of this.queues.values()) {
      if (!this.queueMatchesThread(q, threadId)) continue;
      for (const e of q) {
        if (!isQueueTargetPending(e, catId)) continue;
        if (e.status === 'queued') {
          return true;
        }
        if (e.status === 'claimed' || e.status === 'processing') {
          const age = now - (e.processingStartedAt ?? e.claimedAt ?? e.enqueuedAt);
          if (age < InvocationQueue.STALE_PROCESSING_THRESHOLD_MS) return true;
        }
      }
    }
    for (const entries of this.admittedEntries.values()) {
      if (entries.some((entry) => entry.threadId === threadId && entry.targets.includes(catId))) return true;
    }
    return false;
  }

  /** Durable work remains thread-visible until an explicit admission or terminal transition removes it. */
  hasQueuedForThread(threadId: string): boolean {
    for (const q of this.queues.values()) {
      if (!this.queueMatchesThread(q, threadId)) continue;
      if (q.some((entry) => entry.status === 'queued')) return true;
    }
    return false;
  }

  /** Whether ordinary scheduling has at least one queued row to select. */
  hasOrdinaryEligibleQueuedForThread(threadId: string): boolean {
    for (const q of this.queues.values()) {
      if (!this.queueMatchesThread(q, threadId)) continue;
      if (
        q.some(
          (entry) =>
            entry.status === 'queued' &&
            (entry.targets.length === 0 || entry.targets.some((catId) => isOrdinaryQueueTargetEligible(entry, catId))),
        )
      ) {
        return true;
      }
    }
    return false;
  }

  /** Whether Queue still owns queued work for this thread. */
  hasDispatchableQueuedForThread(threadId: string): boolean {
    for (const q of this.queues.values()) {
      if (!this.queueMatchesThread(q, threadId)) continue;
      if (q.some((e) => e.status === 'queued')) return true;
    }
    return false;
  }

  /** Whether a public conversation input is waiting; private/wake rows do not drive text-scan fairness. */
  hasQueuedConversationInputsForThread(threadId: string): boolean {
    for (const q of this.queues.values()) {
      if (!this.queueMatchesThread(q, threadId)) continue;
      if (q.some((entry) => entry.status === 'queued' && entry.kind === 'conversation_input')) return true;
    }
    return false;
  }

  // ── Internal helpers ──

  private findEntry(threadId: string, userId: string, entryId: string): QueueEntry | undefined {
    const q = this.queues.get(this.scopeKey(threadId, userId));
    return q?.find((e) => e.id === entryId);
  }
}
