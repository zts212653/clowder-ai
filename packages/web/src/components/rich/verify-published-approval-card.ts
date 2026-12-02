import type { RichCardBlock } from '@cat-cafe/shared';
import { apiFetch } from '@/utils/api-client';
import { apiSessionIdentity } from '@/utils/api-session-identity';
import type { DomainCardCoordinate } from './read-domain-approval-source';

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Pending absence proves no content. Re-read the owner-scoped message before attributing a settled result. */
export async function verifyPublishedApprovalCard(
  block: RichCardBlock,
  coordinate: DomainCardCoordinate,
  owner: ReturnType<typeof apiSessionIdentity.getSnapshot>,
) {
  let before: string | undefined;
  const cursors = new Set<string>();
  for (;;) {
    const params = new URLSearchParams({ threadId: coordinate.threadId, limit: '50', ...(before ? { before } : {}) });
    const response = await apiFetch(`/api/messages?${params}`, {}, { afterCurrentGet: true });
    const body: unknown = response.ok ? await response.json() : null;
    if (owner !== apiSessionIdentity.getSnapshot() || !record(body) || !Array.isArray(body.messages))
      throw new Error('提议原卡尚未确认');
    const messages = body.messages.filter(record);
    const matches = messages.filter((message) => message.id === coordinate.messageId);
    if (matches.length) {
      const message = matches[0];
      const rich = record(message?.extra) ? message.extra.rich : null;
      const blocks = record(rich) && Array.isArray(rich.blocks) ? rich.blocks.filter(record) : [];
      const cards = blocks.filter((candidate) => candidate.id === block.id);
      if (
        matches.length !== 1 ||
        message.deletedAt !== undefined ||
        message._tombstone === true ||
        (message.userId !== undefined && message.userId !== owner.ownerUserId) ||
        (message.threadId !== undefined && message.threadId !== coordinate.threadId) ||
        blocks.filter((candidate) => record(candidate.meta) && record(candidate.meta.approval)).length !== 1 ||
        cards.length !== 1 ||
        JSON.stringify(cards[0]) !== JSON.stringify(block)
      )
        throw new Error('提议原卡尚未确认');
      return;
    }
    const oldest = messages[0];
    if (
      body.hasMore !== true ||
      !oldest ||
      typeof oldest.timestamp !== 'number' ||
      !Number.isFinite(oldest.timestamp) ||
      typeof oldest.id !== 'string'
    )
      throw new Error('提议原卡尚未确认');
    const cursor = `${oldest.timestamp}:${oldest.id}`;
    if (cursors.has(cursor)) throw new Error('提议原卡尚未确认');
    cursors.add(cursor);
    before = cursor;
  }
}
