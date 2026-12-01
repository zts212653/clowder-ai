import { type CatId, watcherUsageSchema } from '@cat-cafe/shared';
import { assertResponseSettlement, responseSettlementReady } from '../ports/TurnExecutionSettlement.js';
import {
  assertCoveredMessageIds,
  assertCreateTurnExecutionInput,
  assertTurnExecutionTerminalInput,
  isTurnOutputFence,
  serializeTurnExecutionIdentity,
  type TurnExecutionCausalRefs,
  type TurnExecutionKind,
  type TurnExecutionRecord,
  type TurnExecutionStatus,
} from '../ports/TurnExecutionStore.js';

export interface RedisTurnExecutionHash {
  watcherModelAttempts?: string;
  watcherUsage?: string;
  immutableIdentity?: string;
  /** Late-bound coverage stays outside legacy causal so old readers remain valid. */
  coveredMessageIds?: string;
  coveredMessageIdsIdentity?: string;
  invocationId?: string;
  parentInvocationId?: string;
  threadId?: string;
  userId?: string;
  catId?: string;
  executionKind?: string;
  queueCompletionPolicy?: string;
  startedAt?: string;
  causal?: string;
  status?: string;
  endedAt?: string;
  terminalReason?: string;
  providerTeardownAt?: string;
  userStopRequestedAt?: string;
  providerStartedAt?: string;
  providerLifecycleTracked?: string;
  /** F117 KD-21: late-bound fence verdict, outside the immutable identity like coverage. */
  outputFence?: string;
  responseSettlement?: string;
  responseSettlementIdentity?: string;
  settledSequence?: string;
  pendingResponseSettlement?: string;
  pendingResponseSettlementIdentity?: string;
}

type RedisTurnExecutionIdentityHash = RedisTurnExecutionHash &
  Required<
    Pick<
      RedisTurnExecutionHash,
      'invocationId' | 'parentInvocationId' | 'threadId' | 'userId' | 'catId' | 'executionKind' | 'startedAt' | 'status'
    >
  >;

export function hasTurnExecutionIdentityFields(data: RedisTurnExecutionHash): data is RedisTurnExecutionIdentityHash {
  return Boolean(
    data.invocationId &&
      data.parentInvocationId &&
      data.threadId &&
      data.userId &&
      data.catId &&
      data.executionKind &&
      data.status &&
      data.startedAt !== undefined,
  );
}

function parseCausal(raw: string | undefined): TurnExecutionCausalRefs | undefined {
  if (!raw || raw === '{}') return undefined;
  return { ...(JSON.parse(raw) as TurnExecutionCausalRefs) };
}

function parseWatcherModelAttempts(raw: string): NonNullable<TurnExecutionRecord['watcherModelAttempts']> {
  const attempts = JSON.parse(raw) as NonNullable<TurnExecutionRecord['watcherModelAttempts']>;
  for (const { usage } of Object.values(attempts)) {
    if (!usage) continue;
    const partialFields: unknown = usage.partialFields;
    // Redis Lua cjson loses [] when the attempt map is re-encoded. Restore only
    // that known empty-array representation; absent or nonempty markers retain their meaning.
    if (
      partialFields !== null &&
      typeof partialFields === 'object' &&
      !Array.isArray(partialFields) &&
      Object.keys(partialFields).length === 0
    )
      usage.partialFields = [];
  }
  return attempts;
}

function parseCoveredMessageIds(raw: string): string[] {
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed) || !parsed.every((value): value is string => typeof value === 'string')) {
    throw new Error('coveredMessageIds must be a string array');
  }
  assertCoveredMessageIds(parsed);
  return [...parsed];
}

function hasValidLifecycle(record: TurnExecutionRecord): boolean {
  if (record.status === 'running') {
    return record.endedAt === undefined && record.terminalReason === undefined;
  }
  if (record.endedAt === undefined) return false;
  assertTurnExecutionTerminalInput(record, {
    status: record.status,
    endedAt: record.endedAt,
    ...(record.terminalReason !== undefined ? { terminalReason: record.terminalReason } : {}),
    ...(record.providerTeardownAt !== undefined ? { providerTeardownAt: record.providerTeardownAt } : {}),
  });
  return true;
}

/**
 * F117 KD-21: a record written before the fence existed hydrates without one, for settlement to
 * resolve. A fence that cannot be read hides the record rather than letting a reader treat it as open.
 */
function withOutputFence(record: TurnExecutionRecord, raw: string | undefined): TurnExecutionRecord | null {
  if (raw === undefined) return record;
  return isTurnOutputFence(raw) ? { ...record, outputFence: raw } : null;
}

export function hydrateTurnExecution(data: RedisTurnExecutionHash): TurnExecutionRecord | null {
  if (!hasTurnExecutionIdentityFields(data)) return null;
  try {
    if (!['ordinary', 'routing_guard', 'watcher', 'cache_retention'].includes(data.executionKind)) return null;
    if (!['running', 'succeeded', 'failed', 'canceled', 'interrupted'].includes(data.status)) return null;
    if (data.queueCompletionPolicy && data.queueCompletionPolicy !== 'explicit_source') return null;
    const legacyCausal = parseCausal(data.causal);
    const legacyRecord: TurnExecutionRecord = {
      invocationId: data.invocationId,
      parentInvocationId: data.parentInvocationId,
      threadId: data.threadId,
      userId: data.userId,
      catId: data.catId as CatId,
      executionKind: data.executionKind as TurnExecutionKind,
      ...(data.queueCompletionPolicy === 'explicit_source'
        ? { queueCompletionPolicy: 'explicit_source' as const }
        : {}),
      ...(data.providerLifecycleTracked === '1' ? { providerLifecycleTracked: true as const } : {}),
      ...(data.providerStartedAt ? { providerStartedAt: Number(data.providerStartedAt) } : {}),
      startedAt: Number(data.startedAt),
      ...(legacyCausal ? { causal: legacyCausal } : {}),
      status: data.status as TurnExecutionStatus,
      ...(data.endedAt ? { endedAt: Number(data.endedAt) } : {}),
      ...(data.terminalReason ? { terminalReason: data.terminalReason } : {}),
      ...(data.providerTeardownAt ? { providerTeardownAt: Number(data.providerTeardownAt) } : {}),
      ...(data.userStopRequestedAt ? { userStopRequestedAt: Number(data.userStopRequestedAt) } : {}),
    };
    assertCreateTurnExecutionInput(legacyRecord);
    if (data.immutableIdentity !== serializeTurnExecutionIdentity(legacyRecord)) return null;
    const hasCoverage = data.coveredMessageIds !== undefined;
    const hasCoverageIdentity = data.coveredMessageIdsIdentity !== undefined;
    if (hasCoverage !== hasCoverageIdentity) return null;
    const record = hasCoverage
      ? {
          ...legacyRecord,
          causal: {
            ...(legacyRecord.causal ?? {}),
            coveredMessageIds: parseCoveredMessageIds(data.coveredMessageIds!),
          },
        }
      : legacyRecord;
    assertCreateTurnExecutionInput(record);
    if (!hasValidLifecycle(record)) return null;
    if (hasCoverageIdentity && data.coveredMessageIdsIdentity !== serializeTurnExecutionIdentity(record)) return null;
    if (data.pendingResponseSettlement) {
      const pending: unknown = JSON.parse(data.pendingResponseSettlement);
      assertResponseSettlement(pending);
      record.pendingResponseSettlement = pending;
    }
    if ((data.responseSettlement !== undefined) !== (data.settledSequence !== undefined)) return null;
    if (data.responseSettlement !== undefined) {
      const settlement: unknown = JSON.parse(data.responseSettlement);
      assertResponseSettlement(settlement);
      const sequence = Number(data.settledSequence);
      if (!Number.isSafeInteger(sequence) || sequence <= 0 || !responseSettlementReady(record, settlement.settledAt))
        return null;
      record.responseSettlement = settlement;
      record.settledSequence = sequence;
    }
    if (data.watcherUsage !== undefined) record.watcherUsage = watcherUsageSchema.parse(JSON.parse(data.watcherUsage));
    if (data.watcherModelAttempts !== undefined)
      record.watcherModelAttempts = parseWatcherModelAttempts(data.watcherModelAttempts);
    return withOutputFence(record, data.outputFence);
  } catch {
    return null;
  }
}

export function sortTurnExecutions(records: TurnExecutionRecord[]): TurnExecutionRecord[] {
  return records.sort(
    (left, right) => left.startedAt - right.startedAt || left.invocationId.localeCompare(right.invocationId),
  );
}
