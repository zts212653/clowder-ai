/**
 * #1382 review P2: stable identity of the capacity-pin recovery note. A pin
 * carries at most ONE recovery instruction — when the carrier's reported
 * number jitters (245480 → 245481), the previous note is replaced in place
 * rather than appended, so provenance never grows unbounded.
 */
export const CAPACITY_PIN_RECOVERY_NOTE_PATTERN =
  /; carrier now reports [\d,]+ tokens — seal the session to recover if this pin was polluted/;

/**
 * Upsert the recovery note into a provenance string: exact note already
 * present → unchanged; an older note with a different report number →
 * replaced in place; otherwise appended.
 */
export function upsertCapacityPinRecoveryNote(provenance: string, note: string): string {
  if (provenance.includes(note)) return provenance;
  if (CAPACITY_PIN_RECOVERY_NOTE_PATTERN.test(provenance)) {
    return provenance.replace(CAPACITY_PIN_RECOVERY_NOTE_PATTERN, note);
  }
  return `${provenance}${note}`;
}

/**
 * Session Chain Store
 * F24: Thread → N Sessions per cat, context health tracking.
 *
 * Interface + in-memory implementation.
 * Follows existing Store pattern (InvocationRecordStore.ts).
 */

import { randomUUID } from 'node:crypto';
import type { CatId, HybridProgress, SessionCapacityPin, SessionPolicySnapshot, SessionRecord } from '@cat-cafe/shared';
import {
  parseWatcherSessionState,
  type WatcherSessionState,
  type WatcherSurfaceRetirement,
  watcherSurfaceRetirementSchema,
} from '@cat-cafe/shared';
import { isHomeSession, watcherPanelSessionChainKey, watcherSessionChainKey } from '../../session/session-scope.js';
import type { SessionChainReadOptions } from './SessionChainReadOptions.js';
import { throwIfStoreReadAborted } from './StoreReadOptions.js';
import {
  assertWatcherRetirementTransition,
  type WatcherRolloverInput,
  watcherSuccessorState,
} from './watcher-session-rollover.js';

export interface CreateSessionInput {
  sessionPurpose?: 'watcher';
  scopedInvocation?: SessionRecord['scopedInvocation'];
  cliSessionId?: string;
  workingDirectory?: string;
  workspaceFingerprint?: string;
  threadId: string;
  catId: CatId;
  userId: string;
  reuseExistingCliSession?: boolean;
  /** Internal atomic path used by the managed invocation boundary. */
  reuseExistingActive?: boolean;
  /** `null` when lifetime compression observation did not start with the session. */
  compressionCount?: number | null;
  /**
   * F198 Bug #3: stable conversation anchor for bg carrier
   * (`bg:${threadId}:${catId}`). When set, the record is indexed by chainKey
   * so session_init can reuse it across daemon sessionId rotation instead of
   * seal+create. Undefined for non-bg providers.
   */
  chainKey?: string;
}

/** Scoped nodes cannot enter any ordinary create/reuse path or change their source identity. */
export function assertScopedSessionCreation(input: CreateSessionInput): void {
  if (input.sessionPurpose !== undefined && input.sessionPurpose !== 'watcher')
    throw new Error('invalid_session_purpose');
  if (
    input.sessionPurpose === 'watcher' &&
    (input.scopedInvocation ||
      (input.chainKey !== watcherSessionChainKey(input.userId, input.catId, input.threadId) &&
        input.chainKey !== watcherPanelSessionChainKey(input.userId, input.catId, input.threadId)))
  )
    throw new Error('watcher_session_chain_required');
  const scope = input.scopedInvocation;
  if (!scope) return;
  if (input.reuseExistingActive || input.reuseExistingCliSession || input.chainKey || input.cliSessionId)
    throw new Error('scoped_session_not_resumable');
  if (
    typeof scope.invocationId !== 'string' ||
    !scope.invocationId ||
    typeof scope.originMessageId !== 'string' ||
    !scope.originMessageId ||
    !['collective-participation', 'collective-work'].includes(scope.executionScope)
  )
    throw new Error('scoped_session_identity_invalid');
  if (
    scope.executionScope === 'collective-work' &&
    (typeof scope.taskId !== 'string' ||
      !scope.taskId ||
      typeof scope.executionRef !== 'string' ||
      !scope.executionRef ||
      typeof scope.authorityRef !== 'string' ||
      !scope.authorityRef ||
      !Number.isInteger(scope.executionRevision) ||
      scope.executionRevision < 1)
  )
    throw new Error('scoped_session_identity_invalid');
}

export type SessionRecordPatch = Partial<
  Pick<
    SessionRecord,
    | 'cliSessionId'
    | 'nativeSessionBinding'
    | 'externalImport'
    | 'workingDirectory'
    | 'workspaceFingerprint'
    | 'status'
    | 'contextHealth'
    | 'capacityPin'
    | 'lastUsage'
    | 'messageCount'
    | 'updatedAt'
    | 'continuityCapsule'
    | 'consecutiveRestoreFailures'
    | 'latestResumeSessionId'
    | 'catHandoffNote'
  >
> & {
  compressionCount?: number | null;
  appliedPolicy?: SessionPolicySnapshot | null;
  hybridProgress?: HybridProgress | null;
  sealReason?: SessionRecord['sealReason'] | null;
  sealedAt?: number | null;
};

export interface CompressionEventResult {
  compressionCount: number | null;
  hybridProgress: HybridProgress | null;
  revisionMatched: boolean;
}

export interface RestoreActiveSessionInput {
  targetSessionId: string;
  expectedActiveSessionId: string | null;
  displacedSealReason: string;
}

export type RestoreActiveSessionResult =
  | { status: 'restored'; session: SessionRecord; displacedSessionId?: string }
  | { status: 'already_active'; session: SessionRecord }
  | { status: 'target_missing' }
  | { status: 'target_not_restorable'; targetStatus: SessionRecord['status'] }
  | { status: 'active_changed'; activeSessionId?: string };

export type CliSessionBinding = Pick<SessionRecord, 'id' | 'cliSessionId' | 'threadId' | 'catId' | 'userId'> & {
  isExternalImport: boolean;
};

export interface ISessionChainStore {
  /** Same-owner index, maintained with the watcher CAS until the last recovery pointer clears. */
  listPendingWatcherSessions(userId: string): SessionRecord[] | Promise<SessionRecord[]>;
  compareAndSetWatcherState(
    id: string,
    expectedRevision: number,
    next: WatcherSessionState,
    retirement?: WatcherSurfaceRetirement,
  ): WatcherSessionState | null | Promise<WatcherSessionState | null>;
  /** Atomic old-owner retirement, initialized successor publication and chain-index switch. */
  rolloverWatcherSession(input: WatcherRolloverInput): SessionRecord | null | Promise<SessionRecord | null>;
  /** Create SessionRecord (seq auto-increments, status=active) */
  create(input: CreateSessionInput): SessionRecord | Promise<SessionRecord>;
  /** Atomically return the existing active record or create one logical unbound node. */
  getOrCreateActive(input: CreateSessionInput): SessionRecord | Promise<SessionRecord>;
  /** Write or verify the boundary; optionally publish imported metadata under the same active-owner CAS. */
  bindHostExecutionBoundary(
    id: string,
    expectedCliSessionId: string | undefined,
    boundary: NonNullable<SessionRecord['hostExecutionBoundary']>,
    externalImport?: SessionRecord['externalImport'],
  ): SessionRecord | null | Promise<SessionRecord | null>;
  /**
   * Read-only, atomic: `id` is still the active, unscoped owner record for its user/cat/thread and
   * carries exactly this provider runtime ID (`undefined` = unbound). Writes nothing.
   */
  isActiveOwnerSession(id: string, expectedCliSessionId: string | undefined): boolean | Promise<boolean>;
  /** Bind a provider runtime ID to an existing logical node without creating a new node. */
  bindCliSessionId(id: string, cliSessionId: string): SessionRecord | null | Promise<SessionRecord | null>;
  /** First runtime claim. With a frozen boundary, the logical node must still be the active home owner. */
  bindCliSessionIdIfUnbound(
    id: string,
    cliSessionId: string,
    boundary?: NonNullable<SessionRecord['hostExecutionBoundary']>,
  ): SessionRecord | null | Promise<SessionRecord | null>;
  /** Apply an invocation snapshot and reset hybrid progress only across policy revisions. */
  applyPolicySnapshot(
    id: string,
    snapshot: SessionPolicySnapshot,
  ): SessionRecord | null | Promise<SessionRecord | null>;
  /** Record one trusted compression event against the applied policy revision. */
  recordCompressionEvent(
    id: string,
    policyRevision: string,
    invocationId: string,
  ): CompressionEventResult | null | Promise<CompressionEventResult | null>;
  /** Atomically transition active -> sealing, optionally guarded by the applied policy revision. */
  transitionToSealing(
    id: string,
    reason: string,
    expectedPolicyRevision?: string,
  ): SessionRecord | null | Promise<SessionRecord | null>;
  /** Atomically preserve the current record as sealing and reactivate one selected sealed record in place. */
  restoreActiveSession(
    input: RestoreActiveSessionInput,
  ): RestoreActiveSessionResult | Promise<RestoreActiveSessionResult>;
  /** Get by internal ID */
  get(id: string): SessionRecord | null | Promise<SessionRecord | null>;
  /** Get active session for a cat in a thread */
  getActive(catId: CatId, threadId: string, userId?: string): SessionRecord | null | Promise<SessionRecord | null>;
  /** Get full session chain (sorted by seq) */
  getChain(catId: CatId, threadId: string, userId?: string): SessionRecord[] | Promise<SessionRecord[]>;
  /** Get all cats' sessions for a thread */
  getChainByThread(threadId: string, options?: SessionChainReadOptions): SessionRecord[] | Promise<SessionRecord[]>;
  /** Update partial fields */
  update(id: string, patch: SessionRecordPatch): SessionRecord | null | Promise<SessionRecord | null>;
  /** Look up by CLI session ID */
  getByCliSessionId(cliSessionId: string): SessionRecord | null | Promise<SessionRecord | null>;
  /** Bounded list admission reads only the CLI index and claim coordinates, never chains. */
  getCliSessionBindings(
    cliSessionIds: readonly string[],
  ): Map<string, CliSessionBinding> | Promise<Map<string, CliSessionBinding>>;
  /**
   * F198 Bug #3: Look up by chainKey (stable bg conversation anchor). Returns
   * the record regardless of status (unlike getActive) so a sealed record is
   * still reachable for write-tolerance during concurrent edges.
   */
  getByChainKey(chainKey: string): SessionRecord | null | Promise<SessionRecord | null>;
  /** Atomically increment compressionCount and return the new value. Returns null if session not found. */
  incrementCompressionCount(id: string): number | null | Promise<number | null>;
  /**
   * #1382 maintainer P1: atomically merge a provenance note into the STORED
   * capacityPin without copying caller-stale numeric fields — a concurrent
   * pin shrink must never be undone by a delayed provenance write. Dedup:
   * no-op when the exact note is already present. Returns the updated record,
   * or null when nothing was written.
   */
  appendCapacityPinProvenance(id: string, note: string): SessionRecord | null | Promise<SessionRecord | null>;
  /**
   * #1382 maintainer P1: atomically apply a shrink-only capacity pin — the
   * candidate is written only when no usable pin is stored or its windowTokens
   * is <= the CURRENT stored pin's. A stored smaller constraint is never
   * overwritten by a delayed larger candidate (one-way pin invariant).
   * Returns the record as it stands after the atomic decision, or null when
   * the session does not exist.
   */
  shrinkCapacityPin(id: string, candidate: SessionCapacityPin): SessionRecord | null | Promise<SessionRecord | null>;
  /** F118: List IDs of all sessions currently in 'sealing' status (for global reaper). */
  listSealingSessions(limit?: number, before?: number): string[] | Promise<string[]>;
  /** Select source versions before a potentially failing full-record read. */
  listSealingRecoveryCandidates(
    limit?: number,
    before?: number,
  ): { id: string; expectedAt: number }[] | Promise<{ id: string; expectedAt: number }[]>;
  recordSealingRecoveryFailure(id: string, expectedAt: number): void | Promise<void>;
  getSealingRecoveryFacts(
    id: string,
  ):
    | { failures: number; disposition?: string; reasonCode?: string }
    | null
    | Promise<{ failures: number; disposition?: string; reasonCode?: string } | null>;
}

const MAX_RECORDS = 1000;

/**
 * In-memory SessionChainStore.
 * Single-threaded Node.js → synchronous Map operations.
 */
export class SessionChainStore implements ISessionChainStore {
  listPendingWatcherSessions(userId: string): SessionRecord[] {
    return [...this.records.values()]
      .filter((record) => {
        if (record.userId !== userId || record.sessionPurpose !== 'watcher') return false;
        const state = parseWatcherSessionState(record.watcherState);
        return Boolean(
          state.attempt ||
            state.wakeInvocationId ||
            (record.watcherRetirement && record.watcherRetirement.phase !== 'retired'),
        );
      })
      .map((record) => structuredClone(record));
  }
  compareAndSetWatcherState(
    id: string,
    expectedRevision: number,
    next: WatcherSessionState,
    retirement?: WatcherSurfaceRetirement,
  ): WatcherSessionState | null {
    const record = this.records.get(id);
    if (!record || record.sessionPurpose !== 'watcher') return null;
    const current = parseWatcherSessionState(record.watcherState);
    if (current.revision !== expectedRevision) return null;
    const validated = parseWatcherSessionState(next);
    if (validated.revision !== expectedRevision + 1 || validated.afterSequence < current.afterSequence)
      throw new Error('invalid watcher session transition');
    if (record.status !== 'active') return null;
    if (retirement) {
      const operation = watcherSurfaceRetirementSchema.parse(retirement);
      assertWatcherRetirementTransition(record.watcherRetirement, operation);
      record.watcherRetirement = operation;
    }
    record.watcherState = validated;
    record.updatedAt = Date.now();
    return parseWatcherSessionState(validated);
  }
  rolloverWatcherSession(input: WatcherRolloverInput): SessionRecord | null {
    const old = this.records.get(input.sessionId);
    if (!old || old.sessionPurpose !== 'watcher' || !old.chainKey) return null;
    const operation = old.watcherRetirement;
    if (!operation || operation.id !== input.retirementId) return null;
    if (operation.phase === 'retired') {
      const successor = operation.successorSessionId && this.records.get(operation.successorSessionId);
      return successor ? structuredClone(successor) : null;
    }
    const state = parseWatcherSessionState(old.watcherState);
    if (
      old.status !== 'active' ||
      this.chainKeyIndex.get(old.chainKey) !== old.id ||
      operation.phase !== 'idle' ||
      state.revision !== input.expectedRevision ||
      old.cliSessionId !== input.expectedCliSessionId ||
      old.cliSessionId !== operation.nativeCliSessionId ||
      JSON.stringify(old.nativeSessionBinding) !== JSON.stringify(input.expectedNativeSessionBinding) ||
      state.toolSchemaHash !== operation.oldSchemaHash ||
      state.attempt ||
      state.wakeInvocationId
    )
      return null;
    const nextState = watcherSuccessorState(state);
    // Preflight capacity before mutating any index. No observer sees an uninitialized successor.
    if (this.records.size >= MAX_RECORDS) throw new Error('watcher_rollover_store_at_capacity');
    const successor = this.create({
      sessionPurpose: 'watcher',
      chainKey: old.chainKey,
      userId: old.userId,
      threadId: old.threadId,
      catId: old.catId,
      ...(old.workingDirectory ? { workingDirectory: old.workingDirectory } : {}),
      ...(old.workspaceFingerprint ? { workspaceFingerprint: old.workspaceFingerprint } : {}),
    });
    successor.watcherState = nextState;
    old.status = 'sealed';
    old.sealReason = 'watcher_native_tool_surface_changed';
    old.sealedAt = old.updatedAt = Date.now();
    old.watcherState = { ...state, revision: state.revision + 1 };
    old.watcherRetirement = { ...operation, phase: 'retired', successorSessionId: successor.id };
    return structuredClone(successor);
  }
  private records = new Map<string, SessionRecord>();
  /** catId:threadId → session IDs ordered by seq */
  private chains = new Map<string, string[]>();
  /** catId:threadId → active session ID */
  private sealingIndex = new Set<string>();
  private sealingRecoveryFailures = new Map<string, number>();
  private activeIndex = new Map<string, string>();
  /** userId:catId:threadId → active session ID (#1329 ownership boundary). */
  private ownerActiveIndex = new Map<string, string>();
  /** cliSessionId → record ID */
  private cliIndex = new Map<string, string>();
  /** F198 Bug #3: chainKey (stable bg conversation anchor) → record ID */
  private chainKeyIndex = new Map<string, string>();

  /** Composite key for the per-(catId,threadId) chain/active indexes. */
  private catThreadKey(catId: string, threadId: string): string {
    return `${catId}:${threadId}`;
  }

  private ownerCatThreadKey(userId: string, catId: string, threadId: string): string {
    return `${userId}:${catId}:${threadId}`;
  }

  create(input: CreateSessionInput): SessionRecord {
    assertScopedSessionCreation(input);
    if (input.reuseExistingActive) {
      const active =
        input.sessionPurpose === 'watcher'
          ? this.getByChainKey(input.chainKey!)
          : this.getActive(input.catId, input.threadId, input.userId);
      if (active) return active;
    }

    if (input.reuseExistingCliSession && input.cliSessionId) {
      const existingId = this.cliIndex.get(input.cliSessionId);
      if (existingId) {
        const existing = this.records.get(existingId);
        if (existing) {
          if (existing.scopedInvocation) throw new Error('scoped_session_not_resumable');
          if (existing.sessionPurpose !== input.sessionPurpose) throw new Error('session_purpose_mismatch');
          return existing;
        }
        this.cliIndex.delete(input.cliSessionId);
      }
    }

    const now = Date.now();
    const key = this.catThreadKey(input.catId, input.threadId);

    // Sequence belongs to the logical ownership chain. The shared default
    // thread may contain records for multiple users in the same physical map.
    const chain = this.chains.get(key) ?? [];
    const seq = chain.reduce((count, recordId) => {
      const existing = this.records.get(recordId);
      return existing?.userId === input.userId && existing.sessionPurpose === input.sessionPurpose ? count + 1 : count;
    }, 0);

    const id = randomUUID();
    const record: SessionRecord = {
      id,
      ...(input.sessionPurpose ? { sessionPurpose: input.sessionPurpose } : {}),
      ...(input.scopedInvocation ? { scopedInvocation: Object.freeze({ ...input.scopedInvocation }) } : {}),
      ...(input.cliSessionId ? { cliSessionId: input.cliSessionId } : {}),
      ...(input.workingDirectory ? { workingDirectory: input.workingDirectory } : {}),
      ...(input.workspaceFingerprint ? { workspaceFingerprint: input.workspaceFingerprint } : {}),
      threadId: input.threadId,
      catId: input.catId,
      userId: input.userId,
      seq,
      status: 'active',
      messageCount: 0,
      compressionCount: input.compressionCount ?? null,
      createdAt: now,
      updatedAt: now,
      ...(input.chainKey ? { chainKey: input.chainKey } : {}),
    };

    this.records.set(id, record);
    chain.push(id);
    this.chains.set(key, chain);
    if (isHomeSession(record)) {
      this.activeIndex.set(key, id);
      this.ownerActiveIndex.set(this.ownerCatThreadKey(input.userId, input.catId, input.threadId), id);
    }
    if (input.cliSessionId) this.cliIndex.set(input.cliSessionId, id);
    if (input.chainKey) this.chainKeyIndex.set(input.chainKey, id);

    // Trim if over capacity — prefer evicting sealed/non-active records
    if (this.records.size > MAX_RECORDS) {
      const evicted = this.evictOne();
      if (!evicted) {
        // Roll back: remove the just-created record
        this.removeRecord(id);
        throw new Error(
          `SessionChainStore at capacity (${MAX_RECORDS}): all records are truly active. ` +
            'Cannot evict without data loss. Seal or remove existing sessions first.',
        );
      }
    }

    return record;
  }

  getOrCreateActive(input: CreateSessionInput): SessionRecord {
    assertScopedSessionCreation(input);
    if (input.sessionPurpose === 'watcher') {
      const current = this.getByChainKey(input.chainKey!);
      return current?.status === 'active' ? current : this.create(input);
    }
    if (input.scopedInvocation) throw new Error('scoped_session_not_resumable');
    const active = this.getActive(input.catId, input.threadId, input.userId);
    if (active) return active;
    if (input.cliSessionId) {
      const claimed = this.getByCliSessionId(input.cliSessionId);
      if (
        claimed?.status === 'active' &&
        !claimed.scopedInvocation &&
        claimed.userId === input.userId &&
        claimed.catId === input.catId &&
        claimed.threadId === input.threadId
      ) {
        return claimed;
      }
      if (claimed) {
        return this.create({ ...input, cliSessionId: undefined, reuseExistingActive: true });
      }
    }
    return this.create({ ...input, reuseExistingActive: true });
  }

  bindCliSessionId(id: string, cliSessionId: string): SessionRecord | null {
    const record = this.records.get(id);
    if (!record || record.status !== 'active' || record.scopedInvocation) return null;
    const claimedBy = this.cliIndex.get(cliSessionId);
    if (claimedBy && claimedBy !== id) return null;
    if (record.cliSessionId) {
      if (record.cliSessionId !== cliSessionId) delete record.hostExecutionBoundary;
      this.cliIndex.delete(record.cliSessionId);
    }
    record.cliSessionId = cliSessionId;
    this.cliIndex.set(cliSessionId, id);
    record.updatedAt = Date.now();
    return record;
  }

  isActiveOwnerSession(id: string, expectedCliSessionId: string | undefined): boolean {
    const record = this.records.get(id);
    if (!record || record.status !== 'active' || record.scopedInvocation) return false;
    // Compare the owner pointer directly: getActive() repairs a missing pointer and could reclaim a
    // displaced owner, which neither matches Redis nor stays read-only.
    const ownerKey = this.ownerCatThreadKey(record.userId, record.catId, record.threadId);
    return this.ownerActiveIndex.get(ownerKey) === id && (record.cliSessionId ?? '') === (expectedCliSessionId ?? '');
  }

  bindHostExecutionBoundary(
    id: string,
    expectedCliSessionId: string | undefined,
    boundary: NonNullable<SessionRecord['hostExecutionBoundary']>,
    externalImport?: SessionRecord['externalImport'],
  ): SessionRecord | null {
    const record = this.records.get(id);
    if (
      !record ||
      !this.isActiveOwnerSession(id, expectedCliSessionId) ||
      (externalImport && externalImport.cliSessionId !== expectedCliSessionId)
    )
      return null;
    if (record.hostExecutionBoundary) {
      const previousEntries = Object.entries(record.hostExecutionBoundary);
      const nextEntries = Object.entries(boundary);
      if (
        previousEntries.length !== nextEntries.length ||
        !nextEntries.every(([key, value]) => record.hostExecutionBoundary?.[key as keyof typeof boundary] === value)
      )
        return null;
    } else {
      // An existing native history cannot be certified by merely writing today's expectation.
      if (record.cliSessionId) return null;
      record.hostExecutionBoundary = Object.freeze({ ...boundary });
      record.updatedAt = Date.now();
    }
    if (externalImport) {
      record.externalImport = externalImport;
      record.workingDirectory = externalImport.projectPath;
      record.updatedAt = Date.now();
    }
    return record;
  }

  bindCliSessionIdIfUnbound(
    id: string,
    cliSessionId: string,
    boundary?: NonNullable<SessionRecord['hostExecutionBoundary']>,
  ): SessionRecord | null {
    const record = this.records.get(id);
    if (!record || record.status !== 'active' || record.cliSessionId) return null;
    if (boundary && (record.hostExecutionBoundary || !this.isActiveOwnerSession(id, undefined))) return null;
    const claimedBy = this.cliIndex.get(cliSessionId);
    if (claimedBy && claimedBy !== id) return null;
    record.cliSessionId = cliSessionId;
    if (boundary) record.hostExecutionBoundary = Object.freeze({ ...boundary });
    this.cliIndex.set(cliSessionId, id);
    record.updatedAt = Date.now();
    return record;
  }

  applyPolicySnapshot(id: string, snapshot: SessionPolicySnapshot): SessionRecord | null {
    const record = this.records.get(id);
    if (!record || record.status !== 'active') return null;
    if (record.appliedPolicy?.revision !== snapshot.revision) {
      record.hybridProgress =
        snapshot.config.strategy === 'hybrid'
          ? { policyRevision: snapshot.revision, observedCount: 0, startedAt: new Date().toISOString() }
          : undefined;
    }
    record.appliedPolicy = snapshot;
    record.updatedAt = Date.now();
    return record;
  }

  recordCompressionEvent(id: string, policyRevision: string, invocationId: string): CompressionEventResult | null {
    const record = this.records.get(id);
    if (!record || record.status !== 'active') return null;
    if (record.compressionCount !== null) record.compressionCount += 1;

    const revisionMatched = record.appliedPolicy?.revision === policyRevision;
    if (
      revisionMatched &&
      record.appliedPolicy?.config.strategy === 'hybrid' &&
      record.hybridProgress?.policyRevision === policyRevision
    ) {
      record.hybridProgress.observedCount += 1;
    }
    const observedAt = Date.now();
    const counterSequence = record.compressionCount ?? record.hybridProgress?.observedCount;
    const previousSequence = record.compressionObservation?.sequence;
    const sequence =
      counterSequence ??
      (typeof previousSequence === 'number' && Number.isSafeInteger(previousSequence) && previousSequence >= 1
        ? previousSequence + 1
        : 1);
    if (typeof sequence === 'number' && Number.isSafeInteger(sequence) && sequence >= 1) {
      record.compressionObservation = { invocationId, sequence, observedAt };
    } else {
      record.compressionObservation = undefined;
    }
    record.updatedAt = observedAt;
    return {
      compressionCount: record.compressionCount,
      hybridProgress: record.hybridProgress ?? null,
      revisionMatched,
    };
  }

  transitionToSealing(id: string, reason: string, expectedPolicyRevision?: string): SessionRecord | null {
    const record = this.records.get(id);
    if (!record || record.status !== 'active') return null;
    if (expectedPolicyRevision !== undefined && record.appliedPolicy?.revision !== expectedPolicyRevision) {
      return null;
    }

    record.status = 'sealing';
    this.sealingIndex.add(id);
    this.sealingRecoveryFailures.delete(id);
    record.sealReason = reason;
    record.updatedAt = Date.now();
    const key = this.catThreadKey(record.catId, record.threadId);
    if (this.activeIndex.get(key) === id) this.activeIndex.delete(key);
    const ownerKey = this.ownerCatThreadKey(record.userId, record.catId, record.threadId);
    if (this.ownerActiveIndex.get(ownerKey) === id) this.ownerActiveIndex.delete(ownerKey);
    return record;
  }

  restoreActiveSession(input: RestoreActiveSessionInput): RestoreActiveSessionResult {
    const target = this.records.get(input.targetSessionId);
    if (!target) return { status: 'target_missing' };
    if (target.scopedInvocation || target.sessionPurpose === 'watcher')
      return { status: 'target_not_restorable', targetStatus: target.status };

    const key = this.catThreadKey(target.catId, target.threadId);
    const ownerKey = this.ownerCatThreadKey(target.userId, target.catId, target.threadId);
    const activeSessionId = this.ownerActiveIndex.get(ownerKey);
    if (target.status === 'active' && activeSessionId === target.id) {
      return { status: 'already_active', session: target };
    }
    if (target.status !== 'sealed') {
      return { status: 'target_not_restorable', targetStatus: target.status };
    }
    if ((activeSessionId ?? null) !== input.expectedActiveSessionId) {
      return { status: 'active_changed', ...(activeSessionId ? { activeSessionId } : {}) };
    }

    let displacedSessionId: string | undefined;
    if (activeSessionId) {
      const displaced = this.records.get(activeSessionId);
      if (
        !displaced ||
        displaced.status !== 'active' ||
        displaced.userId !== target.userId ||
        displaced.catId !== target.catId ||
        displaced.threadId !== target.threadId
      ) {
        return { status: 'active_changed', activeSessionId };
      }
      displaced.status = 'sealing';
      this.sealingIndex.add(displaced.id);
      this.sealingRecoveryFailures.delete(displaced.id);
      displaced.sealReason = input.displacedSealReason;
      displaced.updatedAt = Date.now();
      displacedSessionId = displaced.id;
    }

    target.status = 'active';
    this.sealingIndex.delete(target.id);
    this.sealingRecoveryFailures.delete(target.id);
    delete target.sealReason;
    delete target.sealedAt;
    target.updatedAt = Date.now();
    this.activeIndex.set(key, target.id);
    this.ownerActiveIndex.set(ownerKey, target.id);

    return {
      status: 'restored',
      session: target,
      ...(displacedSessionId ? { displacedSessionId } : {}),
    };
  }

  get(id: string): SessionRecord | null {
    return this.records.get(id) ?? null;
  }

  getActive(catId: CatId, threadId: string, userId?: string): SessionRecord | null {
    const key = this.catThreadKey(catId, threadId);
    const ownerKey = userId ? this.ownerCatThreadKey(userId, catId, threadId) : undefined;
    let activeId = ownerKey ? this.ownerActiveIndex.get(ownerKey) : this.activeIndex.get(key);
    const indexed = activeId ? this.records.get(activeId) : undefined;
    if (!isHomeSession(indexed) || indexed.status !== 'active' || (userId !== undefined && indexed.userId !== userId)) {
      if (ownerKey) this.ownerActiveIndex.delete(ownerKey);
      else this.activeIndex.delete(key);
      activeId = undefined;
    }
    if (!activeId && ownerKey) {
      const chain = this.chains.get(key) ?? [];
      activeId = [...chain].reverse().find((id) => {
        const record = this.records.get(id);
        return isHomeSession(record) && record.status === 'active' && record.userId === userId;
      });
      if (activeId) this.ownerActiveIndex.set(ownerKey, activeId);
    }
    if (!activeId) return null;
    const record = this.records.get(activeId);
    if (!isHomeSession(record) || record.status !== 'active' || (userId !== undefined && record.userId !== userId))
      return null;
    return record;
  }

  getChain(catId: CatId, threadId: string, userId?: string): SessionRecord[] {
    const chain = this.chains.get(this.catThreadKey(catId, threadId)) ?? [];
    return chain
      .map((id) => this.records.get(id))
      .filter((r): r is SessionRecord => r != null)
      .filter((record) => userId === undefined || record.userId === userId)
      .sort((a, b) => a.seq - b.seq);
  }

  getChainByThread(threadId: string, options?: SessionChainReadOptions): SessionRecord[] {
    throwIfStoreReadAborted(options);
    const results: SessionRecord[] = [];
    for (const record of this.records.values()) {
      throwIfStoreReadAborted(options);
      if (record.threadId === threadId) {
        results.push(record);
      }
    }
    throwIfStoreReadAborted(options);
    return results.sort((a, b) => {
      if (a.catId !== b.catId) return a.catId.localeCompare(b.catId);
      return a.seq - b.seq;
    });
  }

  update(id: string, patch: SessionRecordPatch): SessionRecord | null {
    if ('scopedInvocation' in patch || 'sessionPurpose' in patch) throw new Error('scoped_session_identity_immutable');
    const record = this.records.get(id);
    if (!record) return null;
    if (record.scopedInvocation && patch.cliSessionId !== undefined)
      throw new Error('scoped_session_identity_immutable');
    if (record.scopedInvocation && patch.status === 'active') throw new Error('scoped_session_not_resumable');

    if (patch.cliSessionId !== undefined) {
      // Update CLI index
      if (record.cliSessionId) {
        if (record.cliSessionId !== patch.cliSessionId) delete record.hostExecutionBoundary;
        this.cliIndex.delete(record.cliSessionId);
      }
      record.cliSessionId = patch.cliSessionId;
      this.cliIndex.set(patch.cliSessionId, id);
    }
    if (patch.workingDirectory !== undefined) record.workingDirectory = patch.workingDirectory;
    if (patch.workspaceFingerprint !== undefined) record.workspaceFingerprint = patch.workspaceFingerprint;
    if (patch.status !== undefined) {
      if (record.status !== patch.status) this.sealingRecoveryFailures.delete(id);
      record.status = patch.status;
      if (patch.status === 'sealing' && (this.sealingRecoveryFailures.get(id) ?? 0) < 5) this.sealingIndex.add(id);
      else this.sealingIndex.delete(id);
      const key = this.catThreadKey(record.catId, record.threadId);
      if (patch.status === 'active' && isHomeSession(record)) {
        this.activeIndex.set(key, id);
        this.ownerActiveIndex.set(this.ownerCatThreadKey(record.userId, record.catId, record.threadId), id);
      } else {
        if (this.activeIndex.get(key) === id) {
          this.activeIndex.delete(key);
        }
        const ownerKey = this.ownerCatThreadKey(record.userId, record.catId, record.threadId);
        if (this.ownerActiveIndex.get(ownerKey) === id) this.ownerActiveIndex.delete(ownerKey);
      }
    }
    if (patch.contextHealth !== undefined) record.contextHealth = patch.contextHealth;
    if (patch.capacityPin !== undefined) record.capacityPin = patch.capacityPin;
    if (patch.lastUsage !== undefined) record.lastUsage = patch.lastUsage;
    if (patch.messageCount !== undefined) record.messageCount = patch.messageCount;
    if ('sealReason' in patch) {
      if (patch.sealReason === null) delete record.sealReason;
      else if (patch.sealReason !== undefined) record.sealReason = patch.sealReason;
    }
    if ('sealedAt' in patch) {
      if (patch.sealedAt === null) delete record.sealedAt;
      else if (patch.sealedAt !== undefined) record.sealedAt = patch.sealedAt;
    }
    if (patch.compressionCount !== undefined) record.compressionCount = patch.compressionCount;
    if ('appliedPolicy' in patch) {
      if (patch.appliedPolicy === null) delete record.appliedPolicy;
      else if (patch.appliedPolicy !== undefined) record.appliedPolicy = patch.appliedPolicy;
    }
    if ('hybridProgress' in patch) {
      if (patch.hybridProgress === null) delete record.hybridProgress;
      else if (patch.hybridProgress !== undefined) record.hybridProgress = patch.hybridProgress;
    }
    if (patch.continuityCapsule !== undefined) record.continuityCapsule = patch.continuityCapsule;
    if (patch.externalImport !== undefined) record.externalImport = patch.externalImport;
    if (patch.nativeSessionBinding !== undefined) record.nativeSessionBinding = patch.nativeSessionBinding;
    if (patch.consecutiveRestoreFailures !== undefined)
      record.consecutiveRestoreFailures = patch.consecutiveRestoreFailures;
    if (patch.latestResumeSessionId !== undefined) record.latestResumeSessionId = patch.latestResumeSessionId;
    if (patch.catHandoffNote !== undefined) record.catHandoffNote = patch.catHandoffNote;
    record.updatedAt = patch.updatedAt ?? Date.now();

    return record;
  }

  getByCliSessionId(cliSessionId: string): SessionRecord | null {
    const id = this.cliIndex.get(cliSessionId);
    if (!id) return null;
    return this.records.get(id) ?? null;
  }

  getCliSessionBindings(cliSessionIds: readonly string[]): Map<string, CliSessionBinding> {
    const bindings = new Map<string, CliSessionBinding>();
    for (const cliSessionId of new Set(cliSessionIds)) {
      const id = this.cliIndex.get(cliSessionId);
      const record = id ? this.records.get(id) : undefined;
      if (record?.cliSessionId === cliSessionId) {
        bindings.set(cliSessionId, {
          id: record.id,
          cliSessionId,
          threadId: record.threadId,
          catId: record.catId,
          userId: record.userId,
          isExternalImport: Boolean(record.externalImport),
        });
      }
    }
    return bindings;
  }

  getByChainKey(chainKey: string): SessionRecord | null {
    const id = this.chainKeyIndex.get(chainKey);
    if (!id) return null;
    // No status filter (unlike getActive): a sealed record must remain
    // reachable so a concurrent done write during a seal edge keeps its state.
    return this.records.get(id) ?? null;
  }

  incrementCompressionCount(id: string): number | null {
    const record = this.records.get(id);
    if (!record) return null;
    if (record.status !== 'active') return null;
    if (record.compressionCount === null) return null;
    record.compressionCount += 1;
    record.updatedAt = Date.now();
    return record.compressionCount;
  }

  appendCapacityPinProvenance(id: string, note: string): SessionRecord | null {
    const record = this.records.get(id);
    if (!record?.capacityPin) return null;
    const pin = record.capacityPin;
    if (typeof pin.provenance !== 'string' || pin.provenance.includes(note)) return null;
    // Merge onto the CURRENT stored pin — never a caller-stale copy, so a
    // concurrent shrink is never undone (synchronous store = atomic here).
    // upsert = semantic dedup: a jittered report number replaces the previous
    // note in place instead of growing provenance unbounded.
    record.capacityPin = { ...pin, provenance: upsertCapacityPinRecoveryNote(pin.provenance, note) };
    record.updatedAt = Date.now();
    return record;
  }

  shrinkCapacityPin(id: string, candidate: SessionCapacityPin): SessionRecord | null {
    const record = this.records.get(id);
    if (!record) return null;
    const current = record.capacityPin;
    if (
      current &&
      Number.isFinite(current.windowTokens) &&
      current.windowTokens > 0 &&
      candidate.windowTokens > current.windowTokens
    ) {
      // A smaller constraint is already stored — never expand (synchronous
      // store = the compare-and-write is atomic here).
      return record;
    }
    record.capacityPin = candidate;
    record.updatedAt = Date.now();
    return record;
  }

  listSealingSessions(limit = 100, before = Number.POSITIVE_INFINITY): string[] {
    const ids: string[] = [];
    for (const id of this.sealingIndex) {
      const record = this.records.get(id);
      if (record?.status === 'sealing' && record.updatedAt <= before) ids.push(id);
      if (ids.length >= limit) break;
    }
    return ids;
  }

  recordSealingRecoveryFailure(id: string, expectedAt: number): void {
    const record = this.records.get(id);
    if (record?.status !== 'sealing' || record.updatedAt !== expectedAt) return;
    const failures = (this.sealingRecoveryFailures.get(id) ?? 0) + 1;
    this.sealingRecoveryFailures.set(id, failures);
    if (failures >= 5) this.sealingIndex.delete(id);
  }

  listSealingRecoveryCandidates(limit = 100, before = Number.POSITIVE_INFINITY): { id: string; expectedAt: number }[] {
    return this.listSealingSessions(limit, before).flatMap((id) => {
      const record = this.records.get(id);
      return record ? [{ id, expectedAt: record.updatedAt }] : [];
    });
  }

  getSealingRecoveryFacts(id: string): { failures: number; disposition?: string; reasonCode?: string } | null {
    if (!this.records.has(id)) return null;
    const failures = this.sealingRecoveryFailures.get(id) ?? 0;
    return {
      failures,
      ...(failures >= 5 ? { disposition: 'needs_attention', reasonCode: 'sealing_recovery_failed' } : {}),
    };
  }

  /**
   * Evict one record to stay within MAX_RECORDS.
   * Priority: sealed > non-active > superseded active.
   * Refuses to evict truly active sessions — returns false.
   */
  private evictOne(): boolean {
    // The legacy cat/thread pointer names only the most recently created
    // owner. On the shared default thread, every owner-scoped pointer is an
    // equally live session and must participate in the eviction guard.
    const currentActiveIds = new Set([
      ...this.activeIndex.values(),
      ...this.ownerActiveIndex.values(),
      ...this.chainKeyIndex.values(),
    ]);

    // First pass: sealed records (safest to evict)
    let victim: string | null = null;
    for (const [id, r] of this.records) {
      if (r.status === 'sealed') {
        victim = id;
        break;
      }
    }
    // Second pass: non-active, non-sealed (e.g., sealing)
    if (!victim) {
      for (const [id, r] of this.records) {
        if (r.status !== 'active') {
          victim = id;
          break;
        }
      }
    }
    // Third pass: active records NOT currently in activeIndex (superseded)
    if (!victim) {
      for (const id of this.records.keys()) {
        if (!currentActiveIds.has(id)) {
          victim = id;
          break;
        }
      }
    }
    // Refuse to evict truly active sessions
    if (!victim) return false;

    this.removeRecord(victim);
    return true;
  }

  /** Remove a record and clean up all indexes. */
  private removeRecord(id: string): void {
    const record = this.records.get(id);
    if (!record) return;

    if (record.cliSessionId) this.cliIndex.delete(record.cliSessionId);
    // F198 Bug #3 (cloud review P1): only drop the chainKey index if it still
    // points at THIS record. After a sealed→fresh re-create, a newer active
    // record owns the same chainKey, so evicting the old sealed one must not
    // delete the live index (mirrors the activeIndex ownership check below).
    if (record.chainKey && this.chainKeyIndex.get(record.chainKey) === id) {
      this.chainKeyIndex.delete(record.chainKey);
    }

    const key = this.catThreadKey(record.catId, record.threadId);
    if (this.activeIndex.get(key) === id) {
      this.activeIndex.delete(key);
    }
    const ownerKey = this.ownerCatThreadKey(record.userId, record.catId, record.threadId);
    if (this.ownerActiveIndex.get(ownerKey) === id) this.ownerActiveIndex.delete(ownerKey);

    const chain = this.chains.get(key);
    if (chain) {
      const idx = chain.indexOf(id);
      if (idx !== -1) chain.splice(idx, 1);
      if (chain.length === 0) this.chains.delete(key);
    }

    this.sealingIndex.delete(id);
    this.sealingRecoveryFailures.delete(id);
    this.records.delete(id);
  }

  /** Current record count (for testing) */
  get size(): number {
    return this.records.size;
  }
}
