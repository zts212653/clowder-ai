import {
  acceptedRevisionSchema,
  acceptedSourceRefSchema,
  isValidAcceptedSource,
  type TaskItem,
} from '@cat-cafe/shared';
import { z } from 'zod';
import type { OrdinaryTaskExpectation, TaskMutationActor } from '../cats/services/stores/ports/OrdinaryTaskMutation.js';

export type OrdinaryTaskHandoffIssuer =
  | TaskMutationActor
  | {
      readonly userId: string;
      readonly catId: string;
      readonly threadId: string;
      readonly approval: { readonly proposalId: string; readonly receiptId: string };
    };

/** Immutable request on the existing source Message, not a second responsibility record. */
export interface OrdinaryTaskHandoffRequest {
  readonly v: 1;
  readonly issuerCreatedAt?: number;
  readonly taskId: string;
  readonly expected: OrdinaryTaskExpectation;
  readonly issuer: OrdinaryTaskHandoffIssuer;
  readonly targetCatId: string;
  readonly targetThreadId: string;
  readonly ownerCatId: string;
  readonly stopPrevious: boolean;
  readonly approvedAnchor?: {
    readonly catId: string;
    readonly threadId: string;
    readonly evidenceRef: string;
    readonly returnsOrdinaryResult?: true;
  };
}

export interface OrdinaryTaskHandoffInput {
  readonly taskId: string;
  readonly expectedOwnerRevision: number;
  readonly actor: OrdinaryTaskHandoffIssuer;
  readonly issuerCreatedAt?: number;
  readonly targetCatId: string;
  readonly targetThreadId: string;
  readonly stopPrevious?: boolean;
}

export type OrdinaryTaskHandoffResult =
  | { readonly kind: 'applied' | 'replayed'; readonly task: TaskItem }
  | { readonly kind: 'waiting'; readonly task: TaskItem; readonly executionRef: NonNullable<TaskItem['executionRef']> }
  | { readonly kind: 'notification'; readonly reason: string }
  | { readonly kind: 'refused'; readonly reason: string };

export function handoffUsesOrdinaryTaskResult(request: OrdinaryTaskHandoffRequest): boolean {
  return 'approval' in request.issuer || request.approvedAnchor?.returnsOrdinaryResult === true;
}

export class OrdinaryTaskHandoffError extends Error {
  constructor(
    readonly code: string,
    readonly taskReviewRefusal?: OrdinaryTaskReviewRefusal,
  ) {
    super(code);
  }
}

const ref = z.string().min(1).max(300);
export const ordinaryTaskReviewReturnSchema = z
  .object({ taskId: ref, handoffMessageId: ref, requestMessageId: ref, predecessorInvocationId: ref })
  .strict();
export type OrdinaryTaskReviewReturn = z.infer<typeof ordinaryTaskReviewReturnSchema>;

/** A history receipt for a review that did not acquire Task continuation authority. */
const taskReviewAcceptedSourceSchema = z
  .object({ acceptedSourceRef: acceptedSourceRefSchema, acceptedRevision: acceptedRevisionSchema })
  .strict()
  .refine(({ acceptedSourceRef, acceptedRevision }) => isValidAcceptedSource(acceptedSourceRef, acceptedRevision));
export type TaskReviewAcceptedSource = z.infer<typeof taskReviewAcceptedSourceSchema>;

export function taskReviewMessageAnchor(threadId: string, messageId: string): TaskReviewAcceptedSource {
  return { acceptedSourceRef: `${threadId}#${messageId}`, acceptedRevision: messageId };
}

export const ordinaryTaskReviewRefusalSchema = z.union([
  ordinaryTaskReviewReturnSchema.extend({
    reason: z.enum(['task_review_reviewer_not_approved', 'task_review_request_not_durable']),
  }),
  ordinaryTaskReviewReturnSchema.extend({
    reason: z.literal('task_review_accepted_source_mismatch'),
    expectedAcceptedSource: taskReviewAcceptedSourceSchema,
  }),
]);
export type OrdinaryTaskReviewRefusal = z.infer<typeof ordinaryTaskReviewRefusalSchema>;

const taskReviewRefusalReason = {
  task_review_reviewer_not_approved: 'The reviewer was outside the frozen approval roster.',
  task_review_request_not_durable: 'The review request was a stream mention.',
  task_review_accepted_source_mismatch: 'The verdict cited a different source than the accepted Task assignment.',
} satisfies Record<OrdinaryTaskReviewRefusal['reason'], string>;

export function taskReviewRefusalReceipt(refusal: OrdinaryTaskReviewRefusal | undefined) {
  if (!refusal) return {};
  const nextStep = [
    taskReviewRefusalReason[refusal.reason],
    'A turn woken by this verdict has no Task execution binding.',
    'Ask the original Task owner to confirm a native continuation before requesting another review.',
    ...(refusal.reason === 'task_review_accepted_source_mismatch'
      ? [
          'If the owner confirms a native continuation, the bound author can send a durable cat_cafe_post_message request to one approved reviewer in this child.',
          `Use acceptedSourceRef=${refusal.expectedAcceptedSource.acceptedSourceRef} and acceptedRevision=${refusal.expectedAcceptedSource.acceptedRevision}.`,
        ]
      : [
          'The bound author can then send a durable cat_cafe_post_message request in this child to one approved reviewer.',
        ]),
  ].join(' ');
  return { taskReviewRefusal: { ...refusal, nextStep } };
}

const execution = z
  .object({ invocationId: ref, parentInvocationId: ref, catId: ref, threadId: ref, sourceMessageId: ref.nullable() })
  .strict();
export const ordinaryTaskReviewExecutionSchema = z.object({ handoffMessageId: ref, execution }).strict();
export const ordinaryTaskSuccessorOriginsSchema = ordinaryTaskReviewExecutionSchema
  .extend({
    ownerRevision: z.number().int().nonnegative(),
    reviewRequestOrigins: z.array(ref).optional(),
    managedCommandOrigin: ref.optional(),
  })
  .strict();
export const ordinaryTaskHandoffRequestSchema = z
  .object({
    v: z.literal(1),
    taskId: ref,
    issuerCreatedAt: z.number().nonnegative().optional(),
    expected: z
      .object({
        userId: ref,
        ownerCatId: ref.nullable(),
        threadId: ref,
        ownerRevision: z.number().int().nonnegative(),
        lastAppliedHandoffMessageRef: ref.nullable(),
        executionRef: execution.nullable(),
      })
      .strict(),
    issuer: z.union([
      z.object({ userId: ref, catId: ref, threadId: ref, invocationId: ref }).strict(),
      z
        .object({
          userId: ref,
          catId: ref,
          threadId: ref,
          approval: z.object({ proposalId: ref, receiptId: ref }).strict(),
        })
        .strict(),
    ]),
    targetCatId: ref,
    targetThreadId: ref,
    ownerCatId: ref,
    stopPrevious: z.boolean(),
    approvedAnchor: z
      .object({ catId: ref, threadId: ref, evidenceRef: ref, returnsOrdinaryResult: z.literal(true).optional() })
      .strict()
      .optional(),
  })
  .strict();

export { isTaskHandoffSource } from './task-handoff-source.js';
