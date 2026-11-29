import type { CatRoutingError, MessageFrom, QueueAuthorIntent, WaitContinuationCarrierV1 } from '@cat-cafe/shared';
import type { CallerTraceContext } from '../../../../../../infrastructure/telemetry/genai-semconv.js';
import type { ActionSuccessorFence } from '../../../../../ball-custody/ActionSuccessorAdmissionContract.js';
import type { CloudDispatchProvenance } from '../../../cloud-bridge/types.js';
import type { ToolExecutionPolicy } from '../../../types.js';
import type { OwnerAuthProvenance } from '../owner-auth-provenance.js';
import { type QueueLedgerEntry, type QueueOwner, queueEntryId } from './QueueLedger.js';

export interface QueueLedgerAdmissionInput {
  clientMessageId?: string;
  sourceId: string;
  threadId: string;
  owner: QueueOwner;
  kind: QueueLedgerEntry['kind'];
  from: MessageFrom;
  targetCatIds: readonly string[];
  requestedTargetCats?: readonly string[];
  content: string;
  messageId?: string;
  routingWarnings?: readonly CatRoutingError[];
  authorIntentByCatId?: Readonly<Record<string, QueueAuthorIntent>>;
  intent: string;
  ownerAuthProvenance: OwnerAuthProvenance;
  executionScope?: QueueLedgerEntry['execution']['executionScope'];
  autoExecute?: boolean;
  liveSessionId?: string;
  priority?: QueueLedgerEntry['priority'];
  sourceCategory?: QueueLedgerEntry['sourceCategory'];
  a2aParentInvocationId?: string;
  readOnlyToolPolicy?: ToolExecutionPolicy;
  actionSuccessorFence?: ActionSuccessorFence;
  waitContinuationCarrier?: WaitContinuationCarrierV1;
  suggestedSkill?: string;
  callerTraceContext?: CallerTraceContext;
  a2aTriggerMessageId?: string;
  persistentSourceCoords?: QueueLedgerEntry['execution']['persistentSourceCoords'];
  failureReturnSourceMessageIdsByCat?: QueueLedgerEntry['execution']['failureReturnSourceMessageIdsByCat'];
  cloudDispatchProvenance?: CloudDispatchProvenance;
  requiresExactCloudDispatchProvenance?: boolean;
  enqueuedAt: number;
}

export function createQueueLedgerAdmission(input: QueueLedgerAdmissionInput): QueueLedgerEntry[] {
  if (!input.sourceId) throw new Error('Queue admission requires a persistent source id');
  if (input.targetCatIds.length === 0 && input.kind !== 'conversation_input') {
    throw new Error(`${input.kind} Queue admission requires an exact target`);
  }
  if (new Set(input.targetCatIds).size !== input.targetCatIds.length) {
    throw new Error('Queue admission targets must be unique');
  }
  return [
    {
      version: 2,
      id: queueEntryId(input.sourceId),
      threadId: input.threadId,
      owner: structuredClone(input.owner),
      kind: input.kind,
      from: structuredClone(input.from),
      targets: [...input.targetCatIds],
      payload: {
        sourceRecordId: input.sourceId,
        ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}),
        ...(input.requestedTargetCats ? { requestedTargetCats: [...input.requestedTargetCats] } : {}),
        content: input.content,
        ...(input.messageId ? { messageId: input.messageId } : {}),
        ...(input.routingWarnings?.length ? { routingWarnings: structuredClone(input.routingWarnings) } : {}),
      },
      execution: {
        ...(input.failureReturnSourceMessageIdsByCat
          ? { failureReturnSourceMessageIdsByCat: structuredClone(input.failureReturnSourceMessageIdsByCat) }
          : {}),
        ...(input.persistentSourceCoords
          ? { persistentSourceCoords: structuredClone(input.persistentSourceCoords) }
          : {}),
        intent: input.intent,
        ownerAuthProvenance: input.ownerAuthProvenance,
        ...(input.executionScope !== undefined ? { executionScope: input.executionScope } : {}),
        autoExecute: input.autoExecute ?? false,
        ...(input.liveSessionId ? { liveSessionId: input.liveSessionId } : {}),
        ...(input.a2aParentInvocationId ? { a2aParentInvocationId: input.a2aParentInvocationId } : {}),
        ...(input.readOnlyToolPolicy ? { readOnlyToolPolicy: structuredClone(input.readOnlyToolPolicy) } : {}),
        ...(input.actionSuccessorFence ? { actionSuccessorFence: structuredClone(input.actionSuccessorFence) } : {}),
        ...(input.waitContinuationCarrier
          ? { waitContinuationCarrier: structuredClone(input.waitContinuationCarrier) }
          : {}),
        ...(input.suggestedSkill ? { suggestedSkill: input.suggestedSkill } : {}),
        ...(input.callerTraceContext ? { callerTraceContext: structuredClone(input.callerTraceContext) } : {}),
        ...(input.a2aTriggerMessageId ? { a2aTriggerMessageId: input.a2aTriggerMessageId } : {}),
        ...(input.cloudDispatchProvenance
          ? { cloudDispatchProvenance: structuredClone(input.cloudDispatchProvenance) }
          : {}),
        ...(input.requiresExactCloudDispatchProvenance ? { requiresExactCloudDispatchProvenance: true } : {}),
      },
      delivery: {
        ...(input.authorIntentByCatId && Object.keys(input.authorIntentByCatId).length > 0
          ? { authorIntentByTarget: structuredClone(input.authorIntentByCatId) }
          : {}),
      },
      status: 'queued',
      enqueuedAt: input.enqueuedAt,
      priority: input.priority ?? 'normal',
      ...(input.sourceCategory ? { sourceCategory: input.sourceCategory } : {}),
    },
  ];
}
