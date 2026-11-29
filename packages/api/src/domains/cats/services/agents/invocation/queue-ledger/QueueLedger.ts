import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  CatRoutingError,
  LifecycleAppendFailure,
  MessageFrom,
  QueueAuthorIntent,
  RoutingAdmissionProvenanceV1,
  WaitContinuationCarrierV1,
} from '@cat-cafe/shared';
import type { CallerTraceContext } from '../../../../../../infrastructure/telemetry/genai-semconv.js';
import type { ActionSuccessorFence } from '../../../../../ball-custody/ActionSuccessorAdmissionContract.js';
import type { CloudDispatchProvenance } from '../../../cloud-bridge/types.js';
import type { ToolExecutionPolicy } from '../../../types.js';
import type { PersistentSourceCoords } from '../invocation-trigger-source.js';
import type { OwnerAuthProvenance } from '../owner-auth-provenance.js';

export type QueueOwner = { kind: 'user'; userId: string } | { kind: 'system'; service: string };

/** `processing`/`terminal` are transient transition snapshots; durable rows are only queued or short-claimed. */
export type QueueLedgerStatus = 'queued' | 'claimed' | 'processing' | 'terminal';

export interface QueuePrestartRetirementIntent {
  id: string;
  primaryEntryId: string;
  entryIds: string[];
  targetCatId: string;
  startedAt: number;
}

export interface QueueLedgerPayload {
  /** Optional owner-private browser correlation, separate from the durable source record identity. */
  clientMessageId?: string;
  /** Stable identity of the one source record represented by this Queue Entry. */
  sourceRecordId: string;
  content: string;
  messageId?: string;
  routingWarnings?: readonly CatRoutingError[];
  /** Caller target selection, distinct from the resolved/pending delivery recipients. */
  requestedTargetCats?: readonly string[];
}

export interface QueueLedgerExecution {
  /** Server producer annotation; bound into the callback principal and rechecked against persisted messages. */
  persistentSourceCoords?: PersistentSourceCoords;
  /** Exact local inputs selected by the failure-return resolver at response+Queue admission. */
  failureReturnSourceMessageIdsByCat?: Record<string, string[]>;
  intent: string;
  ownerAuthProvenance: OwnerAuthProvenance;
  /** Domain execution restriction; never an owner-authentication grant. */
  executionScope?: 'collective-participation' | 'collective-work';
  autoExecute: boolean;
  /** Existing ephemeral surface reference; never credentials or a media reconstruction plan. */
  liveSessionId?: string;
  a2aParentInvocationId?: string;
  readOnlyToolPolicy?: ToolExecutionPolicy;
  actionSuccessorFence?: ActionSuccessorFence;
  waitContinuationCarrier?: WaitContinuationCarrierV1;
  suggestedSkill?: string;
  callerTraceContext?: CallerTraceContext;
  a2aTriggerMessageId?: string;
  cloudDispatchProvenance?: CloudDispatchProvenance;
  requiresExactCloudDispatchProvenance?: boolean;
}

export interface QueueLedgerDelivery {
  /** Optional B observation, never execution/recovery authority. No quota/account payload is retained. */
  routingAdmission?: RoutingAdmissionProvenanceV1;
  /** Legacy upgrade input only. New Append writers keep these facts in History. */
  appendPendingByTarget?: Record<
    string,
    Pick<LifecycleAppendFailure, 'targetId' | 'invocationId' | 'responseMessageId' | 'at'> & {
      dispatchStarted: boolean;
      /** Keep this target after read/transport acceptance until its own successful internal turn. */
      requiresCompletion?: boolean;
    }
  >;
  /** Legacy upgrade input only; not a recovery owner for new work. */
  appendRecoveryByTarget?: Record<string, LifecycleAppendFailure>;
  /** F293 policy refusals wait for an explicit owner attempt, including after restart. */
  routingHeldTargetIds?: string[];
  authorIntentByTarget?: Record<string, QueueAuthorIntent>;
  steerRequestedAt?: number;
}

/**
 * RFC #1356 canonical Queue record. One source has one durable Queue Entry;
 * targets are the exact members whose delivery is still pending. History owns
 * actual delivery receipts, so a target must leave this set when it is adopted.
 */
export interface QueueLedgerEntry {
  version: 2;
  id: string;
  threadId: string;
  owner: QueueOwner;
  kind: 'conversation_input' | 'message_wake' | 'private_input';
  from: MessageFrom;
  targets: string[];
  payload: QueueLedgerPayload;
  execution: QueueLedgerExecution;
  delivery: QueueLedgerDelivery;
  status: QueueLedgerStatus;
  enqueuedAt: number;
  claimedAt?: number;
  claimId?: string;
  /** Exact pending targets protected by the short reversible claim. */
  claimedTargetIds?: string[];
  /** The claimed target was resolved from a previously targetless entry. */
  claimedFromTargetless?: boolean;
  processingStartedAt?: number;
  terminalAt?: number;
  retiringGroupId?: string;
  priority: 'urgent' | 'normal';
  sourceCategory?:
    | 'ci'
    | 'review'
    | 'conflict'
    | 'scheduled'
    | 'a2a'
    | 'a2a_failure'
    | 'continuation'
    | 'producer_return'
    | 'issue'
    | 'freshness';
  position?: number;
}

export interface QueueLedgerEnqueueResult {
  outcome: 'enqueued' | 'replayed' | 'full' | 'conflict';
  entries: QueueLedgerEntry[];
}

export type QueueLedgerTargetExpansionResult =
  | { outcome: 'expanded' | 'replayed'; entries: QueueLedgerEntry[] }
  | { outcome: 'not_found' | 'state_changed' | 'conflict'; entries: [] };

export type QueueLedgerTargetReconcileResult =
  | { outcome: 'updated' | 'replayed'; entry: QueueLedgerEntry | null }
  | { outcome: 'not_found' | 'state_changed' };

export type QueueLedgerClaimResult =
  | { outcome: 'claimed'; entries: QueueLedgerEntry[]; claimId: string }
  | { outcome: 'not_found' | 'state_changed' };

export type QueueLedgerTransitionResult =
  | { outcome: 'updated'; entry: QueueLedgerEntry }
  | { outcome: 'not_found' | 'state_changed' };

export type QueueLedgerCommitMode = 'claimed' | 'queued' | 'processing' | 'withdrawn';

export interface QueueLedgerStore {
  readPrivateAdmissionFingerprint(threadId: string, entryId: string): Promise<string | null>;
  enqueue(entries: readonly QueueLedgerEntry[], maxQueuedUserEntries?: number): Promise<QueueLedgerEnqueueResult>;
  /** Read the immutable private producer receipt before resolving a new target. */
  replayPrivateAdmission(entry: QueueLedgerEntry): Promise<QueueLedgerEnqueueResult | null>;
  /** Atomically bind an optional targetless entry and merge additional targets into that same source entry. */
  expandTargets(
    threadId: string,
    entryId: string,
    bindTargetCatId: string,
    expectedQueuedEntryIds: readonly string[],
    siblingEntries: readonly QueueLedgerEntry[],
  ): Promise<QueueLedgerTargetExpansionResult>;
  /** Atomically apply an explicit Steer target delta to one pending source record. */
  reconcileTargets(
    threadId: string,
    entryId: string,
    addTargetIds: readonly string[],
    removeTargetIds: readonly string[],
    authorIntentByTarget: Readonly<Record<string, QueueAuthorIntent>>,
  ): Promise<QueueLedgerTargetReconcileResult>;
  listThreadIds(): Promise<string[]>;
  list(threadId: string): Promise<QueueLedgerEntry[]>;
  /** Active Queue rows only. History owns delivery and terminal truth. */
  listAll(threadId: string): Promise<QueueLedgerEntry[]>;
  /** Active Queue rows for exact Message identities, without scanning thread history. */
  getByMessageIds(threadId: string, messageIds: readonly string[]): Promise<Map<string, QueueLedgerEntry[]>>;
  get(threadId: string, entryId: string): Promise<QueueLedgerEntry | null>;
  claim(
    threadId: string,
    entryId: string,
    claimId: string,
    claimedAt: number,
    bindTargetCatId?: string,
    steerRequestedAt?: number,
  ): Promise<QueueLedgerClaimResult>;
  claimPrefix(
    threadId: string,
    entryIds: readonly string[],
    claimId: string,
    claimedAt: number,
    bindTargetCatId?: string,
    steerRequestedAt?: number,
  ): Promise<QueueLedgerClaimResult>;
  /** retiredTargetIds scopes processing OR withdrawal to this claim's recipients, preserving all siblings atomically. */
  commit(
    threadId: string,
    entryId: string,
    claimId: string,
    mode: QueueLedgerCommitMode,
    at: number,
    replacement?: QueueLedgerEntry,
    retiredTargetIds?: readonly string[],
  ): Promise<QueueLedgerTransitionResult>;
  restore(
    threadId: string,
    entryId: string,
    claimId: string,
    restoreUnassignedTarget?: boolean,
  ): Promise<QueueLedgerTransitionResult>;
}

export function queueOwnerKey(owner: QueueOwner): string {
  return owner.kind === 'user' ? `user:${owner.userId}` : `system:${owner.service}`;
}

export function queueOwner(entry: { owner?: QueueOwner; userId?: string }): QueueOwner {
  if (entry.owner) return structuredClone(entry.owner);
  if (!entry.userId) throw new Error('queue owner is missing');
  if (entry.userId === 'system' || entry.userId === 'scheduler') {
    return { kind: 'system', service: entry.userId };
  }
  return { kind: 'user', userId: entry.userId };
}

export function queueEntryId(sourcePersistentId: string): string {
  if (!sourcePersistentId) throw new Error('queue entry identity requires a persistent source');
  const digest = createHash('sha256').update(sourcePersistentId).digest('hex').slice(0, 32);
  return `queue:${digest}`;
}

export function cloneQueueLedgerEntry(entry: QueueLedgerEntry): QueueLedgerEntry {
  return structuredClone(entry);
}

/**
 * Compare only the immutable producer admission contract. Lifecycle progress,
 * queue ordering, and distributed trace context may legitimately differ when
 * the same durable source is replayed.
 */
export function queueLedgerAdmissionsMatch(existing: QueueLedgerEntry, incoming: QueueLedgerEntry): boolean {
  return isDeepStrictEqual(admissionIdentity(existing), admissionIdentity(incoming));
}

/** Private targets are derived; the producer envelope survives target retirement and config changes. */
function admissionIdentity(entry: QueueLedgerEntry) {
  // These server annotations were added after durable receipts shipped. They do not change
  // producer identity: sourceRecordId/content already bind the producer's exact source. Binding
  // copies coordinates from the admitted row and verifies their persisted relationship at use time.
  const {
    callerTraceContext: _trace,
    persistentSourceCoords: _coords,
    failureReturnSourceMessageIdsByCat: _failureSources,
    ...execution
  } = entry.execution;
  const payload = { ...entry.payload };
  // Browser correlation is not producer identity; old admissions have no such metadata.
  delete payload.clientMessageId;
  const { requestedTargetCats, ...privatePayload } = payload;
  const privateInput = entry.kind === 'private_input';
  return {
    version: entry.version,
    id: entry.id,
    threadId: entry.threadId,
    owner: entry.owner,
    kind: entry.kind,
    from: entry.from,
    targets: privateInput ? (requestedTargetCats ?? entry.targets) : entry.targets,
    // Omitting this derived projection preserves receipts written before successor admission.
    payload: privateInput ? privatePayload : payload,
    execution,
    authorIntentByTarget: entry.delivery.authorIntentByTarget,
    priority: entry.priority,
    sourceCategory: entry.sourceCategory,
  };
}

/** Key-ordered serialization so two structurally equal envelopes always hash identically. */
function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableSerialize(item)}`).join(',')}}`;
}

/**
 * Durable fingerprint of the admission envelope behind one ledger identity.
 *
 * A live row can be compared field by field with `queueLedgerAdmissionsMatch`. A retired
 * `private_input` row cannot — the row is gone and only its receipt remains — so the receipt has to
 * carry enough of the envelope to still tell a genuine replay from a different payload reusing the
 * same stable key. This covers exactly the fields that function compares, so the two verdicts can
 * never disagree about what counts as the same admission.
 */
export function queueLedgerAdmissionFingerprint(entry: QueueLedgerEntry): string {
  return createHash('sha256')
    .update(stableSerialize(admissionIdentity(entry)))
    .digest('hex');
}

export { assertQueueLedgerEntry } from './QueueLedgerValidation.js';
