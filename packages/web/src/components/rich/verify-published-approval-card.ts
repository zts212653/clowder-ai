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
      // GET /api/messages scopes the authenticated owner/thread but omits private lifecycle markers.
      // Stores retain tombstone rows; hard deletion clears their rich blocks. This proves surviving content,
      // not a soft-delete status the timeline response does not expose.
      if (
        matches.length !== 1 ||
        blocks.filter((candidate) => record(candidate.meta) && record(candidate.meta.approval)).length !== 1 ||
        cards.length !== 1 ||
        JSON.stringify(cards[0]) !== JSON.stringify(block)
      )
        throw new Error('提议原卡尚未确认');
      return;
    }
    // History is ordered by timeline/delivery position, not the exposed authored timestamp.
    const cursor = body.historyPageCursor;
    if (body.hasMore !== true || !messages.length || typeof cursor !== 'string' || !cursor || cursors.has(cursor))
      throw new Error('提议原卡尚未确认');
    cursors.add(cursor);
    before = cursor;
  }
}
