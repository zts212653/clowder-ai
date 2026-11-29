/** The caller makes the explicit cancellation decision; the Host verifies its actual identity and originals. */
import { type WorktreeOwnerRetirement, worktreeOwnerRetirementSchema } from '@cat-cafe/shared';
import { admitRetirementPrs, quoteCitesPr } from './owner-retirement-pr.js';

export interface RetirementPrincipal {
  catId: string;
  userId: string;
  threadId: string;
}
export interface RetirementEntry {
  path: string;
  head: string;
  lifecycle: {
    owner: string;
    policy: string;
    prSource?: string;
    origin?: { userId?: string; threadId: string; sourceRef: string };
    retention?: { sourceRef: string; head: string };
  };
}
interface HumanOriginal {
  id: string;
  userId: string;
  threadId: string;
  content: string;
  from?: { kind: string; userId?: string };
  deletedAt?: number;
  _tombstone?: true;
  recall?: unknown;
}
export interface RetirementEvidence {
  repository: string;
  messageStore: { getById(id: string): HumanOriginal | null | Promise<HumanOriginal | null> };
  threadStore: { get(id: string): { createdBy: string } | null | Promise<{ createdBy: string } | null> };
  taskStore: {
    get(
      id: string,
    ):
      | { id: string; userId?: string; threadId: string; ownerCatId?: string | null }
      | null
      | Promise<{ id: string; userId?: string; threadId: string; ownerCatId?: string | null } | null>;
  };
  readPr(source: string): Promise<{ sourceRef: string; state: string; commits: string[] }>;
  findPrsForHead(head: string): Promise<string[]>;
}
function deny(reason: string): never {
  throw new Error(`owner retirement refused: ${reason}`);
}
export async function admitOwnerRetirement(
  raw: unknown,
  principal: RetirementPrincipal,
  entry: RetirementEntry,
  deps: RetirementEvidence,
) {
  const input = worktreeOwnerRetirementSchema.parse(raw);
  const origin = requireOriginalOwner(principal, entry);
  if (input.expectedHead !== entry.head) deny('checkout HEAD changed');
  if (input.path !== entry.path) deny(`use the canonical worktree path: ${entry.path}`);
  if (input.sourceRef !== (entry.lifecycle.retention?.sourceRef ?? origin.sourceRef)) deny('receipt source mismatch');
  if ((await deps.threadStore.get(origin.threadId))?.createdBy !== principal.userId)
    deny('original thread unavailable');
  let cancelRef: string;
  if (input.cancellation.kind === 'pr-closed-unmerged') {
    cancelRef = input.cancellation.prSource;
  } else {
    cancelRef = await humanEvidence(input, principal, entry, deps);
  }
  const { checkedPrSources, associatedPrSources } = await admitRetirementPrs(input, entry, deps);
  if (input.cancellation.kind === 'human-stop-message') {
    const taskId = /^task:(?:work:)?(.+)$/.exec(origin.sourceRef)?.[1];
    const quote = input.cancellation.quote;
    if (
      !(taskId && citesTask(quote, taskId)) &&
      !associatedPrSources.some((pr) => quoteCitesPr(quote, pr, deps.repository))
    )
      deny('human quote does not identify the birth Task or an associated exact-HEAD PR');
  }
  return {
    disposition: 'abandoned',
    owner: principal.catId,
    userId: principal.userId,
    threadId: principal.threadId,
    originSourceRef: origin.sourceRef,
    expectedHead: input.expectedHead,
    cancelKind: input.cancellation.kind,
    cancelRef,
    cancelReason: input.reason,
    checkedPrSources,
  };
}

function requireOriginalOwner(principal: RetirementPrincipal, entry: RetirementEntry) {
  const origin = entry.lifecycle.origin;
  if (
    !origin ||
    !origin.userId ||
    entry.lifecycle.policy !== 'merged' ||
    principal.catId !== entry.lifecycle.owner ||
    principal.userId !== origin.userId ||
    principal.threadId !== origin.threadId
  )
    deny('only the actual original owner, user and thread may cancel');
  return origin;
}

async function humanEvidence(
  input: WorktreeOwnerRetirement,
  principal: RetirementPrincipal,
  entry: RetirementEntry,
  deps: RetirementEvidence,
) {
  if (input.cancellation.kind !== 'human-stop-message') return deny('human evidence missing');
  const origin = entry.lifecycle.origin;
  if (!origin) deny('birth origin unavailable');
  const proof = input.cancellation;
  const message = await deps.messageStore.getById(proof.messageId);
  if (
    !message ||
    message.id !== proof.messageId ||
    message.deletedAt ||
    message._tombstone ||
    message.recall ||
    message.from?.kind !== 'user' ||
    message.from.userId !== principal.userId ||
    message.userId !== principal.userId ||
    !message.content.includes(proof.quote) ||
    (await deps.threadStore.get(message.threadId))?.createdBy !== principal.userId
  )
    deny('human original unavailable or changed');
  const source = origin.sourceRef;
  const taskId = /^task:(?:work:)?(.+)$/.exec(source)?.[1];
  await requireTaskScope(taskId, principal, origin.threadId, deps);
  // Verify references, never classify a human's intent with keyword rules. Calling this destructive
  // owner command is the owner's explicit decision that the quoted instruction stops this version.
  const pr = proof.relatedPr;
  if (pr) {
    if (!quoteCitesPr(proof.quote, pr, deps.repository)) deny('quote does not refer to the associated PR');
  }
  return `thread:${message.threadId}#${message.id}`;
}

async function requireTaskScope(
  taskId: string | undefined,
  principal: RetirementPrincipal,
  threadId: string,
  deps: RetirementEvidence,
) {
  if (taskId) {
    const task = await deps.taskStore.get(taskId);
    if (
      !task ||
      task.id !== taskId ||
      task.userId !== principal.userId ||
      task.ownerCatId !== principal.catId ||
      task.threadId !== threadId
    )
      deny('birth Task is unavailable or unrelated');
  }
}

function citesTask(content: string, taskId: string) {
  const escaped = taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`).test(content)) return true;
  const number = /^\d{13,16}-(\d+)-[a-z0-9]+$/.exec(taskId)?.[1];
  return !!number && new RegExp(`\\bTask\\s*${Number(number)}\\b`, 'i').test(content);
}
