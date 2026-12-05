import type { RichCardBlock } from '@cat-cafe/shared';
import { beforeEach, expect, it, vi } from 'vitest';
import { storeItem } from '@/components/shell/mailbox/__tests__/mailbox-fixtures';
import { apiFetch } from '@/utils/api-client';
import { observeApiSessionOwner } from '@/utils/api-session-identity';
import { readDomainApprovalResult } from '../read-domain-approval-result';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));
beforeEach(() => {
  vi.mocked(apiFetch).mockReset();
  observeApiSessionOwner('owner');
});
it.each([
  'F193',
  'F221',
  'F260',
] as const)('binds %s terminal display to the actual published content', async (feature) => {
  const prefix = { F193: 'dispatch', F221: 'taste-proposal', F260: 'entity-proposal' }[feature];
  const block: RichCardBlock = {
    kind: 'card',
    v: 1,
    id: `${prefix}-p-1`,
    title: 'Published',
    bodyMarkdown: 'Original text',
    meta: { approval: { producerId: feature, canonicalProposalId: 'p-1' } },
  };
  const coordinate = { threadId: 'thread', messageId: 'message' };
  const item = storeItem({
    ownerUserId: 'owner',
    sourceFeatureId: feature,
    resolution: 'rejected',
    navigation: {
      state: 'anchored',
      originRef: { kind: 'message', threadId: 'thread', messageId: 'origin' },
      approvalCardRef: coordinate,
    },
  });
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/api/session') return Response.json({ userId: 'owner' });
    if (String(path).startsWith('/api/messages?')) {
      const before = new URL(String(path), 'http://fixture').searchParams.get('before');
      if (!before)
        return Response.json({
          messages: [{ id: 'boundary', timestamp: 100 }],
          hasMore: true,
          historyPageCursor: '200:boundary',
        });
      if (before !== '200:boundary') return Response.json({ messages: [], hasMore: false });
      return Response.json({
        messages: [{ id: 'message', catId: 'codex', extra: { rich: { blocks: [block] } } }],
        hasMore: false,
      });
    }
    return Response.json({ items: [item] });
  });
  expect(await readDomainApprovalResult(block, coordinate)).toMatchObject({ terminal: { resolution: 'rejected' } });
  expect(await readDomainApprovalResult({ ...block, bodyMarkdown: 'Changed text' }, coordinate)).toBeNull();
  expect(vi.mocked(apiFetch).mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
});
