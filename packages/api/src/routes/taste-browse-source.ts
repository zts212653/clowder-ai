import type { TasteProposal } from '@cat-cafe/shared';
import type { IMessageStore } from '../domains/cats/services/stores/ports/MessageStore.js';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import { resolveThreadMessageVisibility } from '../domains/cats/services/stores/visibility.js';
import { canAccessThread } from '../domains/guides/guide-state-access.js';
import { memorySourceSpeaker } from '../domains/memory/memory-source-speaker.js';
import type { TasteMemoryReadResult } from '../domains/memory/taste/TasteMemoryReader.js';
import type { ITasteProposalStore } from '../domains/taste/stores/ports/TasteProposalStore.js';

export interface TasteSourceReaders {
  proposalStore: Pick<ITasteProposalStore, 'get'> & Partial<Pick<ITasteProposalStore, 'listCorrectionsBySource'>>;
  threadStore: Pick<IThreadStore, 'get' | 'list'>;
  messageStore: Pick<IMessageStore, 'getById'>;
}

export async function readApprovedTasteProposal(
  input: { proposalId: string; sourcePath: string },
  owner: string,
  readers: TasteSourceReaders,
) {
  const proposal = await readers.proposalStore.get(input.proposalId);
  return proposal?.userId === owner && proposal.status === 'approved' && proposal.vignettePath === input.sourcePath
    ? proposal
    : null;
}

export async function readVisibleTasteThread(threadId: string, owner: string, readers: TasteSourceReaders) {
  const thread = await readers.threadStore.get(threadId);
  if (!thread || thread.deletedAt) return null;
  return canAccessThread(thread, owner) ||
    (thread.createdBy === 'system' && (await readers.threadStore.list(owner)).some((item) => item.id === thread.id))
    ? thread
    : null;
}

async function readVisibleTasteMessage(
  threadId: string,
  messageId: string,
  owner: string,
  readers: TasteSourceReaders,
) {
  const thread = await readVisibleTasteThread(threadId, owner, readers);
  if (!thread) return null;
  const message = await readers.messageStore.getById(messageId);
  if (
    !message ||
    message.threadId !== thread.id ||
    message.userId !== owner ||
    message.deletedAt ||
    !resolveThreadMessageVisibility({ includeQueuedUserMessages: true }, owner)(message)
  )
    return null;
  return { thread, message };
}

export async function readTasteApprovalFacts(proposal: TasteProposal, owner: string, readers: TasteSourceReaders) {
  const card =
    proposal.publication?.state === 'anchored' &&
    proposal.publication.envelope.ownerUserId === owner &&
    proposal.publication.envelope.canonicalProposalId === proposal.id
      ? proposal.publication.envelope.approvalCardRef
      : null;
  const cardRef =
    card && (await readVisibleTasteMessage(card.threadId, card.messageId, owner, readers))
      ? { threadId: card.threadId, messageId: card.messageId }
      : undefined;
  return { createdAt: proposal.createdAt, approvedAt: proposal.approvedAt ?? null, ...(cardRef ? { cardRef } : {}) };
}

/** Provenance uses the settled proposal, never timestamp/quote searches. */
export async function readTasteProvenanceFacts(proposal: TasteProposal, owner: string, readers: TasteSourceReaders) {
  const origin = proposal.approvalOriginRef;
  const messageId =
    proposal.sourceMessageId ??
    (origin?.kind === 'message' && origin.threadId === proposal.threadId ? origin.messageId : undefined);
  if (!messageId) return { state: 'not_recorded' } as const;
  const visible = await readVisibleTasteMessage(proposal.threadId, messageId, owner, readers);
  if (!visible) return { state: 'unavailable' } as const;
  return {
    title: visible.thread.title?.trim() || null,
    threadId: visible.thread.id,
    messageId: visible.message.id,
    occurredAt: visible.message.timestamp,
    speaker: memorySourceSpeaker(visible.message),
  };
}

export async function readTasteSource(memory: TasteMemoryReadResult, owner: string, readers: TasteSourceReaders) {
  const { proposalId } = memory.payload;
  if (!proposalId) return { status: 'not_recorded', title: null, canOpen: false };
  const proposal = await readApprovedTasteProposal({ proposalId, sourcePath: memory.sourcePath }, owner, readers);
  if (!proposal) return { status: 'unavailable', title: null, canOpen: false };
  const facts = await readTasteProvenanceFacts(proposal, owner, readers);
  return 'state' in facts
    ? { status: facts.state, title: null, canOpen: false }
    : { status: 'ready', canOpen: true, ...facts };
}
