import type { ApprovalHubItem, RichCardBlock } from '@cat-cafe/shared';
import { beforeEach, expect, it, vi } from 'vitest';
import { approvalRow, okRead, storeItem } from '@/components/shell/mailbox/__tests__/mailbox-fixtures';
import { useApprovalHubStore } from '@/stores/approvalHubStore';
import { apiFetch } from '@/utils/api-client';
import { observeApiSessionOwner } from '@/utils/api-session-identity';
import { readProfileMessageProposal } from '../profile-message-proposal';
import { proposalTarget } from '../proposal-models';
import { useMessageSourceBindings } from '../useMessageSourceBindings';
import { fixtureData } from './chat-fixture';
import { act, cleanup, renderHook } from './hook-host';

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
  inlineApprovable: false,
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
// The real GET /api/messages timeline projection, without private store-only fields.
function publishedMessage(blocks: unknown[]) {
  return {
    id: 'message',
    type: 'assistant',
    from: { kind: 'agent', catId: 'codex' },
    catId: 'codex',
    content: 'Published approval',
    timestamp: 1,
    extra: { rich: { v: 1, blocks } },
  };
}
function fixture(
  options: {
    present?: boolean;
    status?: string;
    publication?: unknown;
    unavailable?: boolean;
    resolution?: ApprovalHubItem['resolution'];
  } = {},
) {
  const status = options.status ?? 'approved';
  const sourceItem = { ...item, resolution: options.resolution ?? item.resolution };
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/api/session') return Response.json({ userId: 'owner' });
    if (String(path).startsWith('/api/approval-hub/pending'))
      return Response.json({ items: options.present ? [sourceItem] : [], count: options.present ? 1 : 0 });
    if (String(path).startsWith('/api/messages?'))
      return Response.json(
        options.publication ?? {
          messages: [publishedMessage([block])],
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
    const read = okRead(options.present ? [{ ...row, approval: approvalRow(sourceItem).approval }] : [], {
      identity: { ownerUserId: 'owner' },
    });
    return options.unavailable
      ? new Response('', { status: 503 })
      : Response.json(read.kind === 'ok' ? read.read : null);
  });
  return { proposalId: 'profile', status };
}
beforeEach(() => {
  vi.mocked(apiFetch).mockReset();
  observeApiSessionOwner('owner');
  useApprovalHubStore.setState({ items: [], isLoading: false, pendingReadAvailable: false });
});

it.each([
  { status: 'approved', resolution: 'open', valid: false },
  { status: 'rejected', resolution: 'open', valid: false },
  { status: 'approving', resolution: 'accepted', valid: false },
  { status: 'pending', resolution: 'accepted', valid: false },
  { status: 'approved', resolution: 'accepted', valid: true },
  { status: 'rejected', resolution: 'rejected', valid: true },
  { status: 'approving', resolution: 'open', valid: true },
  { status: 'pending', resolution: 'open', valid: true },
] as const)('checks matched profile status $status against canonical $resolution', async ({
  status,
  resolution,
  valid,
}) => {
  const result = readProfileMessageProposal(target, fixture({ present: true, status, resolution }), true);
  if (valid) await expect(result).resolves.toMatchObject({ status });
  else await expect(result).rejects.toThrow('已变化');
  expect(vi.mocked(apiFetch).mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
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
  { messages: [{ ...publishedMessage([]), content: '' }], hasMore: false },
  { messages: [{ ...publishedMessage([block]), id: 'another-message' }], hasMore: false },
  {
    messages: [publishedMessage([{ ...block, bodyMarkdown: 'Different published content' }])],
    hasMore: false,
  },
  { messages: [publishedMessage([block, block])], hasMore: false },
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
      messages: [publishedMessage([{ kind: 'markdown', v: 1, id: 'context', text: 'Other content' }, block])],
      hasMore: false,
    },
  });
  expect(await readProfileMessageProposal(target, raw, true)).toMatchObject({ status: 'approved', card: block });
  const messageRead = vi.mocked(apiFetch).mock.calls.find(([path]) => String(path).startsWith('/api/messages?'))!;
  expect(new URL(String(messageRead[0]), 'http://fixture').searchParams.get('threadId')).toBe(target.threadId);
});

it.each([
  200, 100,
])('finds an older card using the server cursor when the boundary timestamp is %s', async (timestamp) => {
  const raw = fixture();
  const read = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (path, init, options) => {
    if (String(path).startsWith('/api/messages?')) {
      const before = new URL(String(path), 'http://fixture').searchParams.get('before');
      if (!before)
        return Response.json({
          messages: Array.from({ length: 50 }, (_, index) => ({
            id: index === 0 ? 'boundary' : `newer-${index}`,
            timestamp: index === 0 ? timestamp : 200 + index,
          })),
          hasMore: true,
          historyPageCursor: '200:boundary',
        });
      // The real route orders by timeline position; a cursor made from timestamp=100 skips the card at 150.
      if (before !== '200:boundary') return Response.json({ messages: [], hasMore: false });
    }
    return read(path, init, options);
  });
  expect(await readProfileMessageProposal(target, raw, true)).toMatchObject({ status: 'approved' });
  expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => String(path).startsWith('/api/messages?'))).toHaveLength(2);
});

it.each([
  undefined,
  null,
  '',
  100,
  {},
])('refuses a missing or invalid authoritative history cursor (%#)', async (cursor) => {
  const raw = fixture();
  const read = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (path, init, options) =>
    String(path).startsWith('/api/messages?')
      ? Response.json({ messages: [{ id: 'boundary', timestamp: 100 }], hasMore: true, historyPageCursor: cursor })
      : read(path, init, options),
  );
  await expect(readProfileMessageProposal(target, raw, true)).rejects.toThrow('原卡');
  expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => String(path).startsWith('/api/messages?'))).toHaveLength(1);
});

it('refuses a non-progressing authoritative history cursor', async () => {
  const raw = fixture();
  const read = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (path, init, options) =>
    String(path).startsWith('/api/messages?')
      ? Response.json({ messages: [{ id: 'newer', timestamp: 100 }], hasMore: true, historyPageCursor: '200:newer' })
      : read(path, init, options),
  );
  await expect(readProfileMessageProposal(target, raw, true)).rejects.toThrow('原卡');
  expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => String(path).startsWith('/api/messages?'))).toHaveLength(2);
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

it.each([
  'later-page-failure',
  'empty-nonterminal-page',
  'malformed-page',
])('does not mistake %s for pending absence or use settled history', async (failure) => {
  const raw = fixture();
  const read = vi.mocked(apiFetch).getMockImplementation()!;
  vi.mocked(apiFetch).mockImplementation(async (path, init, options) => {
    if (!String(path).includes('/concierge/work/decisions')) return read(path, init, options);
    if (failure === 'malformed-page') return Response.json({ items: [] });
    if (failure === 'empty-nonterminal-page') {
      const state = okRead([], {
        identity: { ownerUserId: 'owner' },
        page: { offset: 0, limit: 20, scope: 'known_rows', hasMore: true },
      });
      return Response.json(state.kind === 'ok' ? state.read : null);
    }
    if (String(path).includes('offset=20')) return new Response('', { status: 503 });
    const state = okRead(
      Array.from({ length: 20 }, (_, i) => approvalRow(storeItem({ proposalId: `other-${i}` }))),
      { identity: { ownerUserId: 'owner' }, page: { offset: 0, limit: 20, scope: 'known_rows', hasMore: true } },
    );
    return Response.json(state.kind === 'ok' ? state.read : null);
  });
  await expect(readProfileMessageProposal(target, raw, true)).rejects.toThrow('来源');
  expect(vi.mocked(apiFetch).mock.calls.some(([path]) => String(path).includes('/settled'))).toBe(false);
  expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => String(path).includes('/concierge/'))).toHaveLength(
    failure === 'later-page-failure' ? 2 : 1,
  );
});

it('uses the original published profile decision from the inbox and never batch-approves it', async () => {
  fixture({ present: true, status: 'approved' });
  const original = vi.mocked(apiFetch).getMockImplementation()!;
  const posted: string[] = [];
  vi.mocked(apiFetch).mockImplementation(async (path, init, opt) => {
    if (String(path) === '/api/profile-updates/profile') {
      return Response.json({ proposalId: 'profile', status: posted.length ? 'approved' : 'pending' });
    }
    if (init?.method === 'POST') {
      posted.push(String(path));
      return Response.json({ status: 'approved' });
    }
    if (posted.length && String(path).includes('/work/decisions')) {
      const empty = okRead([], { identity: { ownerUserId: 'owner' } });
      return Response.json(empty.kind === 'ok' ? empty.read : null);
    }
    return original(path, init, opt);
  });
  const data = fixtureData();
  const hook = renderHook(() => useMessageSourceBindings(data, 1));
  const args = { id: 'profile', owner: 'owner', res: 'accept', block: JSON.stringify(block) };
  const decide = (name: string, request = args) => act(() => hook.result.current.action(name, request));
  try {
    await expect(decide('inboxDecide')).rejects.toThrow();
    await expect(
      decide('inboxReviewDecision', { ...args, block: JSON.stringify({ ...block, bodyMarkdown: 'different' }) }),
    ).rejects.toThrow();
    expect(posted).toEqual([]);
    await expect(decide('inboxReviewDecision')).resolves.toBe(true);
    expect(posted).toEqual(['/api/profile-updates/profile/approve']);
  } finally {
    await cleanup();
  }
});
