/**
 * F333 切片 T6-C — F266 owns the projection and event log; this adapter is the only
 * place that turns a persisted record into the Host consumer view.
 */
import type { EvalRepairApprovalLookup, EvalRepairApprovalPort } from '../eval-evidence/eval-repair-approval-port.js';
import { classifyDrift, locateEvalRepairApproval, snapshot } from './eval-repair-approval-contracts.js';
import type { EvalRepairApprovalRecord } from './eval-repair-approval-projection.js';
import type { IReevalClosureEventLog } from './reeval-closure-event-log.js';

export function projectEvalRepairApprovalRecord(
  record: EvalRepairApprovalRecord,
): EvalRepairApprovalLookup['proposal'] {
  return {
    proposalId: record.proposal.proposalId,
    caseActionRef: record.proposal.caseActionRef,
    verdictId: record.proposal.verdictId,
    requestSnapshot: record.proposal.requestSnapshot,
    ...(record.proposal.ownerLineage ? { ownerLineage: record.proposal.ownerLineage } : {}),
  };
}

export function createEvalRepairApprovalPort(eventLog: IReevalClosureEventLog): EvalRepairApprovalPort {
  return {
    locate: async (proposalId: string): Promise<EvalRepairApprovalLookup | null> => {
      const located = await locateEvalRepairApproval(eventLog, proposalId);
      if (!located) return null;
      const { record } = located;
      return {
        caseId: located.caseId,
        expectedSequence: located.expectedSequence,
        proposal: projectEvalRepairApprovalRecord(record),
        lifecycle: record.lifecycle,
        publication: record.publication,
        ...(record.approvalRef ? { approvalRef: record.approvalRef } : {}),
        ...(record.decidedAt ? { decidedAt: record.decidedAt } : {}),
        ...(record.supersededByCaseActionRef ? { supersededByCaseActionRef: record.supersededByCaseActionRef } : {}),
        ...(record.materializationAttempt
          ? {
              materializationAttempt: {
                dispatchId: record.materializationAttempt.dispatchId,
                dispatchSnapshot: record.materializationAttempt.dispatchSnapshot,
              },
            }
          : {}),
        ...(record.materialization
          ? {
              materialization: {
                taskRef: record.materialization.taskRef,
                leaseRef: record.materialization.leaseRef,
                custodyReceiptRef: record.materialization.custodyReceiptRef,
              },
            }
          : {}),
      };
    },
    snapshot,
    classifyDrift,
  };
}
