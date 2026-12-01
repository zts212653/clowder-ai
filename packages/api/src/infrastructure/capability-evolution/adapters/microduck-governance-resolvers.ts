import type { OwnerTruthRefV1 } from '@cat-cafe/shared';
import type { EvalRepairApprovalPort } from '../../eval-evidence/eval-repair-approval-port.js';
import { proposalIdFromRef } from '../../harness-eval/eval-repair-evolution-owner-projection.js';
import { evalRepairProposalRef } from '../../harness-eval/eval-repair-outcome-refs.js';
import type {
  MicroduckApprovalResolver,
  MicroduckBlocked,
  MicroduckProposalResolver,
} from './microduck-owner-contract.js';

type EventLog = EvalRepairApprovalPort;

const unavailable = (): MicroduckBlocked => ({ status: 'blocked', code: 'approval_missing' });

async function locate(eventLog: EventLog | undefined, proposalRef: OwnerTruthRefV1) {
  const proposalId = proposalIdFromRef(proposalRef);
  if (!eventLog || !proposalId) return undefined;
  const located = await eventLog.locate(proposalId);
  if (!located || !located.proposal.ownerLineage) return undefined;
  return {
    record: located,
    proposalRef: evalRepairProposalRef(located.proposal.proposalId),
    lineage: located.proposal.ownerLineage,
  };
}

/**
 * F266 remains the only proposal truth. The external owner contributes the opaque proposal ref but
 * cannot attest that it is open or that it belongs to the current Program/cycle/intervention.
 */
export function createMicroduckProposalResolver(eventLog?: EventLog): MicroduckProposalResolver {
  return {
    async resolve({ proposalRef }) {
      const located = await locate(eventLog, proposalRef);
      if (
        !located ||
        located.record.lifecycle.resolution !== 'open' ||
        located.record.publication.state !== 'anchored' ||
        located.record.supersededByCaseActionRef
      ) {
        return unavailable();
      }
      return {
        status: 'pending',
        proposalRef: located.proposalRef,
        programRef: located.lineage.programRef,
        cycleRef: located.lineage.cycleRef,
        interventionRef: located.lineage.interventionRef,
        targetVersionRef: located.record.proposal.requestSnapshot.targetVersionRef,
      };
    },
  };
}

/** F246 decisions are projected from F266's canonical event log; Microduck never supplies them. */
export function createMicroduckApprovalResolver(eventLog?: EventLog): MicroduckApprovalResolver {
  return {
    async resolve({ proposalRef }) {
      const located = await locate(eventLog, proposalRef);
      if (
        !located ||
        located.record.lifecycle.resolution !== 'accepted' ||
        !located.record.approvalRef ||
        located.record.supersededByCaseActionRef
      ) {
        return unavailable();
      }
      return {
        status: 'approved',
        approvalRef: located.record.approvalRef,
        proposalRef: located.proposalRef,
        programRef: located.lineage.programRef,
        cycleRef: located.lineage.cycleRef,
        interventionRef: located.lineage.interventionRef,
        targetVersionRef: located.record.proposal.requestSnapshot.targetVersionRef,
      };
    },
  };
}
