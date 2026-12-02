import type { RichCardBlock } from '@cat-cafe/shared';
import { beforeEach, expect, it, vi } from 'vitest';
import { approvalRow, okRead, storeItem } from '@/components/shell/mailbox/__tests__/mailbox-fixtures';
import { apiFetch } from '@/utils/api-client';
import { observeApiSessionOwner } from '@/utils/api-session-identity';
import { readProfileMessageProposal } from '../profile-message-proposal';
import { proposalTarget } from '../proposal-models';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));
const block: RichCardBlock = {
  kind: 'card',
  v: 1,
  id: 'profile-update-profile',
  title: 'Profile change',
  bodyMarkdown: 'Published content',
  meta: { approval: { producerId: 'F231', canonicalProposalId: 'profile' } },
};
const target = proposalTarget(block, 'thread', 'message')!;
const item = storeItem({
  proposalId: 'profile',
  sourceFeatureId: 'F231',
  ownerUserId: 'owner',
  requesterCatId: 'codex',
  navigation: {
    state: 'anchored',
    originRef: { kind: 'message', threadId: 'thread', messageId: 'origin' },
    approvalCardRef: { threadId: 'thread', messageId: 'message' },
  },
});
const row = {
  ...approvalRow(item),
  originalApprovalCard: {
    cardRef: { threadId: 'thread', messageId: 'message', blockId: block.id },
    block,
  },
};
function fixture(options: { present?: boolean; status?: string; publication?: unknown; unavailable?: boolean } = {}) {
  const status = options.status ?? 'approved';
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/api/session') return Response.json({ userId: 'owner' });
    if (String(path).startsWith('/api/messages?'))
      return Response.json(
        options.publication ?? {
          messages: [
            {
              id: 'message',
              threadId: 'thread',
              userId: 'owner',
              catId: 'codex',
              extra: { rich: { blocks: [block] } },
            },
          ],
          hasMore: false,
        },
      );
    if (String(path).includes('/approval-hub/settled'))
      return Response.json({
        items: [
          {
            ...item,
            resolution: status === 'approved' ? 'accepted' : 'rejected',
          },
        ],
      });
    const read = okRead(options.present ? [row] : [], { identity: { ownerUserId: 'owner' } });
    return options.unavailable
      ? new Response('', { status: 503 })
      : Response.json(read.kind === 'ok' ? read.read : null);
  });
  return { proposalId: 'profile', status };
}
beforeEach(() => {
  vi.mocked(apiFetch).mockReset();
  observeApiSessionOwner('owner');
});

it('does not turn a failed original-card content proof into a terminal result', async () => {
  const raw = fixture({ present: true });
  await expect(
    readProfileMessageProposal({ ...target, block: { ...block, bodyMarkdown: 'Changed content' } }, raw, true),
  ).rejects.toThrow();
  expect(vi.mocked(apiFetch).mock.calls.some(([path]) => String(path).includes('/settled'))).toBe(false);
});

it.each([
  'approved',
  'rejected',
])('confirms %s after pending absence only for the exact published content', async (status) => {
  const raw = fixture({ status });
  expect(await readProfileMessageProposal(target, raw, true)).toMatchObject({ status, card: block });
  await expect(
    readProfileMessageProposal({ ...target, block: { ...block, bodyMarkdown: 'Changed content' } }, raw, true),
  ).rejects.toThrow();
  expect(vi.mocked(apiFetch).mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
});

it.each([
  { messages: [], hasMore: false },
  { messages: [{ id: 'message', threadId: 'foreign', extra: { rich: { blocks: [block] } } }], hasMore: false },
  {
    messages: [{ id: 'message', threadId: 'thread', deletedAt: 1, extra: { rich: { blocks: [block] } } }],
    hasMore: false,
  },
  { messages: [{ id: 'message', threadId: 'thread', extra: { rich: { blocks: [block, block] } } }], hasMore: false },
])('leaves a terminal result unconfirmed when its publication is missing or invalid (%#)', async (publication) => {
  await expect(readProfileMessageProposal(target, fixture({ publication }), true)).rejects.toThrow();
});

it('does not use settled history when the original-card source read is unavailable', async () => {
  await expect(readProfileMessageProposal(target, fixture({ unavailable: true }), true)).rejects.toThrow();
  expect(vi.mocked(apiFetch).mock.calls.some(([path]) => String(path).includes('/settled'))).toBe(false);
});

it('accepts the exact original card alongside unrelated published rich blocks', async () => {
  const raw = fixture({
    publication: {
      messages: [
        {
          id: 'message',
          extra: { rich: { blocks: [{ kind: 'markdown', v: 1, id: 'context', text: 'Other content' }, block] } },
        },
      ],
      hasMore: false,
    },
  });
  expect(await readProfileMessageProposal(target, raw, true)).toMatchObject({ status: 'approved', card: block });
});

it('finds the original card on an older message page and refuses a non-progressing cursor', async () => {
  const raw = fixture();
  const read = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (path, init, options) => {
    if (String(path).startsWith('/api/messages?') && !String(path).includes('before='))
      return Response.json({ messages: [{ id: 'newer', timestamp: 100 }], hasMore: true });
    return read(path, init, options);
  });
  expect(await readProfileMessageProposal(target, raw, true)).toMatchObject({ status: 'approved' });
  vi.mocked(apiFetch).mockImplementation(async (path, init, options) =>
    String(path).startsWith('/api/messages?')
      ? Response.json({ messages: [{ id: 'newer', timestamp: 100 }], hasMore: true })
      : read(path, init, options),
  );
  await expect(readProfileMessageProposal(target, raw, true)).rejects.toThrow('原卡');
});

it('discards terminal publication evidence if the session owner changes away and back during the read', async () => {
  const raw = fixture();
  const read = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (path, init, options) => {
    const response = await read(path, init, options);
    if (String(path).startsWith('/api/messages?')) {
      observeApiSessionOwner('another-owner');
      observeApiSessionOwner('owner');
    }
    return response;
  });
  await expect(readProfileMessageProposal(target, raw, true)).rejects.toThrow('原卡');
});
