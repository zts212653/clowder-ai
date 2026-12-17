import { randomUUID } from 'node:crypto';
import type { ApprovalItem } from '@cat-cafe/shared';
import {
  type MemoryApprovalReadInput,
  type MemoryApprovalSourceFailure,
  memoryApprovalDecisionResultSchema,
  memoryApprovalPendingResultSchema,
  memoryApprovalSettledPageResultSchema,
  memoryApprovalSettledResultSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { MemoryPluginHost } from '../../plugin/host-surface/memory/memory-plugin-host.js';
import type { IApprovalAdapter } from '../ports/IApprovalAdapter.js';

/**
 * A Memory approval projection that is not usable must stay unusable. The two codes mean
 * different things to the caller: `PREPARING` is a retryable activation/fence refusal,
 * `UNAVAILABLE` is a terminal read failure. Neither may be flattened into an empty page while
 * the producer is expected to participate.
 */
type MemoryApprovalFailureCode = 'APPROVAL_HISTORY_PREPARING' | 'APPROVAL_HISTORY_UNAVAILABLE';

/** Static, owner-free classification of where a 503 came from. Never derived from user or plugin text. */
type MemoryApprovalFailurePhase =
  | 'activation_pending'
  | 'capability_missing'
  | 'dispatch_refused'
  | 'runtime_failure'
  | 'schema_invalid'
  | 'plugin_reported';

const MEMORY_APPROVAL_FAILURE_TEXT: Record<MemoryApprovalFailureCode, string> = {
  APPROVAL_HISTORY_PREPARING: 'Memory approval projection is starting',
  APPROVAL_HISTORY_UNAVAILABLE: 'Memory approval projection unavailable',
};

function approvalProjectionError(
  featureId: MemoryApprovalReadInput['featureId'],
  code: MemoryApprovalFailureCode,
  phase: MemoryApprovalFailurePhase,
) {
  // Keep the original readable prefix, then add only static routing facts for diagnostics.
  return Object.assign(
    new Error(`${MEMORY_APPROVAL_FAILURE_TEXT[code]} (featureId=${featureId} phase=${phase} code=${code})`),
    {
      statusCode: 503,
      code,
      retryable: code === 'APPROVAL_HISTORY_PREPARING',
    },
  );
}

/** A plugin-declared 503 keeps its own safe distinction; never forward plugin text or private detail. */
function requireResult<T extends object>(
  value: T | MemoryApprovalSourceFailure,
  featureId: MemoryApprovalReadInput['featureId'],
): T {
  if ('code' in value && 'status' in value) throw approvalProjectionError(featureId, value.code, 'plugin_reported');
  return value;
}

function parseResult<T>(
  schema: { parse(value: unknown): T },
  value: unknown,
  featureId: MemoryApprovalReadInput['featureId'],
): T {
  try {
    return schema.parse(value);
  } catch {
    throw approvalProjectionError(featureId, 'APPROVAL_HISTORY_UNAVAILABLE', 'schema_invalid');
  }
}

/**
 * Host-owned local proof that Memory is definitively disabled or uninstalled. It is consulted
 * only while `isReady()` is false; any activation, runtime or storage uncertainty must return
 * false so the producer keeps failing closed with 503.
 */
export type MemoryApprovalAbsenceProbe = () => boolean | Promise<boolean>;

/**
 * The five Memory producers share one Host probe. Concurrent not-ready list reads may coalesce
 * onto the same in-progress probe, but a settled answer is deleted immediately: no cross-request
 * cache, polling timer or remote fetch.
 */
const inFlightAbsenceProbes = new WeakMap<MemoryApprovalAbsenceProbe, Promise<boolean>>();

async function probeDefinitivelyAbsent(probe: MemoryApprovalAbsenceProbe): Promise<boolean> {
  const inFlight = inFlightAbsenceProbes.get(probe);
  if (inFlight) return inFlight;
  const query = Promise.resolve()
    .then(probe)
    .then(
      (absent) => absent === true,
      () => false,
    );
  inFlightAbsenceProbes.set(probe, query);
  try {
    return await query;
  } finally {
    if (inFlightAbsenceProbes.get(probe) === query) inFlightAbsenceProbes.delete(probe);
  }
}

export function createMemoryApprovalAdapter(
  featureId: MemoryApprovalReadInput['featureId'],
  provider: Pick<MemoryPluginHost, 'attempt' | 'isReady'> & { canReadApprovals?: () => boolean },
  isDefinitivelyAbsent?: MemoryApprovalAbsenceProbe,
): IApprovalAdapter {
  const pendingByOwner = new Map<string, { started: boolean; result: Promise<ApprovalItem[]> }>();

  /**
   * `isReady()` describes the activation, not this operation. The adapter must still refuse
   * safely when the admitted package never advertised `approvals.read`, instead of letting a
   * dispatcher failure masquerade as an ordinary read error.
   */
  function requireReady() {
    if (!provider.isReady()) {
      throw approvalProjectionError(featureId, 'APPROVAL_HISTORY_PREPARING', 'activation_pending');
    }
    if (provider.canReadApprovals?.() === false) {
      throw approvalProjectionError(featureId, 'APPROVAL_HISTORY_UNAVAILABLE', 'capability_missing');
    }
  }

  /**
   * Only a definitively disabled or uninstalled Memory may leave the pending/settled union.
   * Everything else (starting, activation failure, runtime error, storage error, unknown)
   * keeps its 503, and the ready path never pays for this probe.
   */
  async function omitFromList(): Promise<boolean> {
    if (provider.isReady() || !isDefinitivelyAbsent) return false;
    if (!(await probeDefinitivelyAbsent(isDefinitivelyAbsent))) return false;
    // Readiness may have arrived while probing; serve the real projection instead.
    return !provider.isReady();
  }

  async function read(userId: string, input: MemoryApprovalReadInput) {
    const outcome = await provider.attempt(
      { operation: 'approvals.read', input },
      {
        catId: 'user',
        userId,
        threadId: 'approval-hub',
        // Owner identity authorizes the approval read; it is not private-file access.
        invocationId: randomUUID(),
        async assertCurrent() {},
      },
    );
    if (outcome.status === 'failed') {
      // `not_started` is the Host proving package code never ran: safe to retry. `unknown`
      // means the dispatcher was entered, so the projection stays unavailable.
      const retryable = outcome.effect === 'not_started';
      throw approvalProjectionError(
        featureId,
        retryable ? 'APPROVAL_HISTORY_PREPARING' : 'APPROVAL_HISTORY_UNAVAILABLE',
        retryable ? 'dispatch_refused' : 'runtime_failure',
      );
    }
    return outcome.value;
  }

  return {
    featureId,
    async listPending(userId) {
      // Inbox and needs-me read the same producers concurrently. Share only a batch
      // that has not started yet: a later caller may already have made a decision.
      const previous = pendingByOwner.get(userId);
      if (previous && !previous.started) return previous.result;
      const run = async (): Promise<ApprovalItem[]> => {
        batch.started = true;
        try {
          // Absence and readiness are resolved inside the batch, so coalesced callers share
          // one decision and no `await` can let a same-batch caller slip past the grouping.
          if (await omitFromList()) return [];
          requireReady();
          const value = await read(userId, { kind: 'pending', featureId });
          return requireResult(parseResult(memoryApprovalPendingResultSchema, value, featureId), featureId).records;
        } finally {
          if (pendingByOwner.get(userId) === batch) pendingByOwner.delete(userId);
        }
      };
      // A failed read rejects its own callers, but must not block the next fresh read.
      const batch = { started: false, result: (previous?.result ?? Promise.resolve()).then(run, run) };
      pendingByOwner.set(userId, batch);
      return batch.result;
    },
    async listSettled(userId, options) {
      if (await omitFromList()) return [];
      requireReady();
      const value = await read(userId, { kind: 'settled', featureId, limit: options?.limit });
      return requireResult(parseResult(memoryApprovalSettledResultSchema, value, featureId), featureId).records;
    },
    async listSettledPage(userId, options) {
      if (await omitFromList()) return { records: [], frontier: null, hasMore: false };
      requireReady();
      const value = await read(userId, { kind: 'settled_page', featureId, ...options });
      return requireResult(parseResult(memoryApprovalSettledPageResultSchema, value, featureId), featureId);
    },
    async readDecision(userId, proposalId) {
      // A decision read never consults the absence probe: reporting `closed` for a disabled or
      // failed producer would drop the owner's pending receipt instead of retrying it later.
      requireReady();
      const value = await read(userId, { kind: 'decision', featureId, proposalId });
      return requireResult(parseResult(memoryApprovalDecisionResultSchema, value, featureId), featureId);
    },
  };
}
