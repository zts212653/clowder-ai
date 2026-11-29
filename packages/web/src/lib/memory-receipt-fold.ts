import { REMEMBER_WRITTEN_OUTCOMES, type RememberGroup, type RememberGroupRow } from '@cat-cafe/shared';
import { recallReplyInvocationId } from '@/hooks/recall-feed-model';
import type { ChatMessage } from '@/stores/chat-types';

// Shared by both shells: the PDL chat (pdl/chat-models.ts) and the classic chat (thread-chat/ThreadChatSurface.tsx).

/** One memory receipt card, located by its message and block, as the chat's source bindings key it. */
export interface MemoryReceiptRef {
  mid: string;
  blockId: string;
}

/** Rows whose original card asks a person to decide; such a receipt stays where it is, never folded. */
const DECIDED_BY_A_PERSON: ReadonlySet<RememberGroupRow['target']> = new Set([
  'profile',
  'taste',
  'person',
  'entity',
  'event_correction',
]);

function foldable(message: ChatMessage): (MemoryReceiptRef & { turn?: string }) | null {
  const blocks = message.extra?.rich?.blocks ?? [];
  const block = blocks[0];
  if (message.type !== 'assistant' || !message.catId || blocks.length !== 1 || block.kind !== 'card') return null;
  if (block.meta?.kind !== 'memory_group') return null;
  const group = block.meta.memoryGroup as RememberGroup | undefined;
  if (!group || !Array.isArray(group.rows)) return null;
  if (group.rows.some((row) => !!row.proposalId && DECIDED_BY_A_PERSON.has(row.target))) return null;
  return { mid: message.id, blockId: block.id, turn: group.turnInvocationId };
}

/**
 * You 11-27 (option A): a memory write no one has to approve is not its own chat message. Its receipt folds into
 * the reply of the turn that wrote it; with no such reply on screen (an older receipt, a stopped or silent turn) it
 * folds in place, and a cat's consecutive in-place receipts share one row. Returns the rows left to draw and, per host
 * row id, the receipts it carries in order. `canHost` says whether a reply has something on screen yet: a reply a
 * tool call opened before its first words draws no body, so its turn's receipts stay in place until it does.
 */
export function foldMemoryReceipts(
  rows: readonly ChatMessage[],
  canHost: (message: ChatMessage) => boolean = () => true,
) {
  // The turn's response is its reply. While it has nothing to show the receipts wait in place rather than visit an
  // earlier message first; only a turn with no response at all is represented by its last message.
  const responseOf = new Map<string, ChatMessage>(),
    lastOf = new Map<string, ChatMessage>();
  // Only a turn that wrote a receipt needs a host; judging every reply would scan a long thread on every token.
  const receiptTurns = new Set(rows.map((message) => foldable(message)?.turn).filter(Boolean));
  for (const message of rows) {
    const turn = foldable(message) ? undefined : recallReplyInvocationId(message);
    if (!turn || !receiptTurns.has(turn)) continue;
    if (message.lifecycle?.kind === 'response') responseOf.set(turn, message);
    else lastOf.set(turn, message);
  }
  const replyOfTurn = new Map<string, string>();
  for (const [turn, message] of lastOf)
    if (!responseOf.has(turn) && canHost(message)) replyOfTurn.set(turn, message.id);
  for (const [turn, message] of responseOf) if (canHost(message)) replyOfTurn.set(turn, message.id);
  const folds = new Map<string, MemoryReceiptRef[]>();
  const kept: ChatMessage[] = [];
  for (const message of rows) {
    const receipt = foldable(message);
    if (!receipt) {
      kept.push(message);
      continue;
    }
    const ref = { mid: receipt.mid, blockId: receipt.blockId };
    const host = receipt.turn && replyOfTurn.get(receipt.turn);
    if (host) {
      folds.set(host, [...(folds.get(host) ?? []), ref]);
      continue;
    }
    const previous = kept.at(-1);
    if (previous && previous.catId === message.catId && folds.get(previous.id)?.[0]?.mid === previous.id) {
      folds.get(previous.id)!.push(ref);
      continue;
    }
    kept.push(message);
    folds.set(message.id, [ref]);
  }
  return { rows: kept, folds };
}

/** The rows of a receipt message's one memory_group card. */
export function memoryReceiptRows(message: ChatMessage): RememberGroupRow[] {
  const block = message.extra?.rich?.blocks?.[0];
  if (block?.kind !== 'card' || block.meta?.kind !== 'memory_group') return [];
  const group = block.meta.memoryGroup as RememberGroup | undefined;
  return Array.isArray(group?.rows) ? group.rows : [];
}

/**
 * A direct write's row wrote (or replayed an identical earlier write) only by its business result; a row with no
 * outcome is an older receipt its card already calls completed. Every other answer wrote nothing, whatever its HTTP
 * status (stale_ignored, conflict, not_available, ...). Same list as the server and the PDL chat.
 */
export function memoryRowWritten(row: RememberGroupRow): boolean {
  return row.statusCode < 400 && !row.error && (row.status === undefined || REMEMBER_WRITTEN_OUTCOMES.has(row.status));
}

/** The page a row landed on: a person revision's result is a claim or an event of that person's page. */
export function memoryRowPage(row: RememberGroupRow): string {
  return row.target === 'person_revision'
    ? (row.personId ?? row.resultRef ?? row.itemId)
    : (row.resultRef ?? row.personId ?? row.itemId);
}

export interface MemoryFoldSummary {
  written: number;
  /** Every failure still on a receipt: a retried request rewrites its own receipt, so one left was never recovered. */
  failed: number;
  /** Distinct pages the written rows landed on, in order. */
  pages: string[];
  /**
   * Every written row with its own read (a page, or one write receipt of it), in order: the first that reads names the
   * line. Pages are counted once, but two writes to one page read separately, so one unreadable receipt does not hide
   * the page's name when the other reads.
   */
  nameCandidates: RememberGroupRow[];
}

function memoryRowRead(row: RememberGroupRow): string {
  const write = row.matterWriteRef;
  return `${row.target}:${memoryRowPage(row)}:${write ? `${write.actorKey}:${write.requestId}` : ''}`;
}

/** What a folded line says, counted from the receipts themselves, so it is right before any page is read. */
export function summarizeMemoryReceipts(receipts: readonly ChatMessage[]): MemoryFoldSummary {
  const rows = receipts.flatMap(memoryReceiptRows);
  const written = rows.filter(memoryRowWritten);
  const reads = new Map<string, RememberGroupRow>();
  for (const row of written) if (!reads.has(memoryRowRead(row))) reads.set(memoryRowRead(row), row);
  return {
    written: written.length,
    failed: rows.length - written.length,
    pages: [...new Set(written.map(memoryRowPage))],
    nameCandidates: [...reads.values()],
  };
}
