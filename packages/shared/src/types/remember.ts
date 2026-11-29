import { z } from 'zod';
import type { MatterWriteRef } from './matter-memory.js';

export const REMEMBER_TARGETS = [
  'profile',
  'taste',
  'person',
  'person_defer',
  'person_abstain',
  'person_revision',
  'entity',
  'event_correction',
  'matter',
] as const;
/** Targets whose original tools never posted a chat card; remember keeps them off the group card too. */
export const REMEMBER_QUIET_TARGETS: ReadonlySet<(typeof REMEMBER_TARGETS)[number]> = new Set([
  'person_defer',
  'person_abstain',
]);
/**
 * Outcomes of a direct write that wrote, or replayed an identical earlier write; any other outcome (stale_ignored,
 * conflict, not_available, unavailable, refused...) wrote nothing, whatever its HTTP status. The PDL chat fold
 * (public/pdl-app/chat.js MEMO_WRITTEN) keeps the same list.
 */
export const REMEMBER_WRITTEN_OUTCOMES: ReadonlySet<string> = new Set([
  'applied',
  'replayed',
  'forgotten',
  'saved',
  'updated',
  'written',
  'joined',
  'deduped',
]);
export const rememberItemSchema = z
  .object({
    itemId: z.string().min(1).max(64),
    target: z.enum(REMEMBER_TARGETS),
    /** The existing submission's body. The original route validates its domain schema. */
    payload: z.record(z.string(), z.unknown()),
  })
  .strict();
export const rememberInputSchema = z
  .object({
    clientRequestId: z.string().min(1).max(160),
    items: z.array(rememberItemSchema).min(1).max(4),
  })
  .strict()
  .refine((input) => new Set(input.items.map((item) => item.itemId)).size === input.items.length, {
    message: 'Each itemId must be distinct within this request',
    path: ['items'],
  });
export type RememberItem = z.infer<typeof rememberItemSchema>;
export type RememberInput = z.infer<typeof rememberInputSchema>;
/** Presentation references only. The original proposal/receipt owns the decision and stored content. */
export interface RememberGroupRow {
  itemId: string;
  target: RememberItem['target'];
  statusCode: number;
  proposalId?: string;
  messageId?: string;
  resultRef?: string;
  matterWriteRef?: MatterWriteRef;
  /** Original subject reference for reading a person revision through its owner page. */
  personId?: string;
  status?: string;
  error?: string;
  /** Presentation only: the cat turn whose attempt this row shows. Rows of one card may come from different turns. */
  turnInvocationId?: string;
}
export interface RememberGroup {
  v: 1;
  groupId: string;
  rows: RememberGroupRow[];
  /**
   * Presentation only: the one cat turn every row of this card comes from, so a chat view can fold the card into that
   * turn's reply. Absent when the rows come from different turns, or from no recorded turn: the card then stays where
   * it is. It lives on the card rather than in `extra.stream`, which would make the card count as the turn's reply.
   */
  turnInvocationId?: string;
}
export interface RememberRowResult {
  itemId: string;
  target: RememberItem['target'];
  statusCode: number;
  result: unknown;
}
export interface RememberResult {
  groupId: string;
  /** Absent when every item was quiet, so no group card was posted. */
  messageId?: string;
  results: RememberRowResult[];
}
