import type { TasteMemoryReadResult } from '../domains/memory/taste/TasteMemoryReader.js';
import type { TasteRecallView } from './taste-browse-model.js';
import {
  readApprovedTasteProposal,
  readTasteApprovalFacts,
  readVisibleTasteThread,
  type TasteSourceReaders,
} from './taste-browse-source.js';

/** Historical coordinates are readable only after current thread visibility is checked. */
export async function projectTasteContext(
  recall: TasteRecallView | null,
  owner: string,
  readers: TasteSourceReaders,
  titles: Map<string, Promise<{ title: string | null; threadId?: string }>>,
) {
  async function threadView(threadId: string) {
    const existing = titles.get(threadId);
    if (existing) return existing;
    const pending = readThread(threadId);
    titles.set(threadId, pending);
    return pending;
  }
  async function readThread(threadId: string) {
    try {
      const thread = await readVisibleTasteThread(threadId, owner, readers);
      return thread ? { title: thread.title?.trim() || '对话 · 标题没有记录下来', threadId } : { title: null };
    } catch {
      return { title: null };
    }
  }
  if (!recall) return null;
  const named = recall.namedDelivery?.latest;
  const searched = recall.search?.latest;
  return {
    ...recall,
    namedDelivery: recall.namedDelivery
      ? {
          ...recall.namedDelivery,
          latest: named ? { at: named.at, outcome: named.outcome, ...(await threadView(named.threadId)) } : null,
        }
      : null,
    search: recall.search
      ? {
          ...recall.search,
          latest: searched
            ? { at: searched.at, outcome: searched.outcome, ...(await threadView(searched.threadId)) }
            : null,
        }
      : null,
  };
}

export async function readTasteApproval(memory: TasteMemoryReadResult, owner: string, readers: TasteSourceReaders) {
  const { proposalId } = memory.payload;
  if (!proposalId) return { status: 'not_recorded' };
  try {
    const proposal = await readApprovedTasteProposal({ proposalId, sourcePath: memory.sourcePath }, owner, readers);
    if (!proposal) return { status: 'unavailable' };
    const facts = await readTasteApprovalFacts(proposal, owner, readers);
    const href = facts.cardRef
      ? `/thread/${encodeURIComponent(facts.cardRef.threadId)}?message=${encodeURIComponent(facts.cardRef.messageId)}`
      : undefined;
    return {
      status: 'approved',
      proposedAt: facts.createdAt,
      approvedAt: facts.approvedAt,
      ...(href ? { href } : {}),
    };
  } catch {
    return { status: 'unavailable' };
  }
}
