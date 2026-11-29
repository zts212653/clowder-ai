import { timelineMessageKind } from '@cat-cafe/shared';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@/stores/chat-types';
import { apiFetch } from '@/utils/api-client';
import { ConnectorBubble } from '../ConnectorBubble';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn(), API_URL: 'http://localhost:3102' }));
let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal('React', React);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  window.localStorage.setItem('cat-cafe:shell-presentation', 'v2');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  vi.mocked(apiFetch).mockResolvedValue(Response.json({ status: 'pending' }));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.removeItem('cat-cafe:shell-presentation');
  vi.mocked(apiFetch).mockReset();
  vi.unstubAllGlobals();
});

it.each([
  'approve',
  'reject',
] as const)('an anonymous watcher publication keeps the original profile %s result usable', async (action) => {
  const from = { kind: 'system', service: 'watcher-panel' } as const;
  const source = { connector: 'watcher-panel', label: '守望猫', icon: 'watcher' };
  const type = timelineMessageKind(from, Boolean(source));
  if (type !== 'connector') throw new Error('Approval publication must use its rich connector renderer');
  const message: ChatMessage = {
    id: 'watcher-approval',
    type,
    from,
    source,
    content: '守望猫提议更新关系档案',
    timestamp: 1795138588738,
    extra: {
      rich: {
        v: 1,
        blocks: [
          {
            id: 'profile-update-proposal-1',
            kind: 'card',
            v: 1,
            title: '守望猫提议更新关系档案（primer）',
            bodyMarkdown: 'Keep replies understandable',
            actions: [
              { label: '批准并写入', action: 'profile-update:approve', payload: { proposalId: 'proposal-1' } },
              { label: '驳回', action: 'profile-update:reject', payload: { proposalId: 'proposal-1' } },
            ],
          },
        ],
      },
    },
  };
  await act(async () => root.render(<ConnectorBubble message={message} threadId="thread" />));
  const approve = [...container.querySelectorAll('button')].find((b) =>
    b.textContent?.includes(action === 'approve' ? '批准' : '驳回'),
  );
  expect(approve).toBeDefined();
  expect(container.textContent).toContain('守望猫');
  expect(container.textContent).not.toContain('codex62-sol');
  expect(container.querySelector('[data-testid="watcher-panel-reveal"]')).toBeNull();
  vi.mocked(apiFetch).mockResolvedValue(Response.json({ status: action === 'approve' ? 'approved' : 'rejected' }));
  if (!approve) throw new Error('Original profile approval button missing');
  await act(async () => approve.click());
  expect(
    vi
      .mocked(apiFetch)
      .mock.calls.some(
        ([path, options]) => String(path) === `/api/profile-updates/proposal-1/${action}` && options?.method === 'POST',
      ),
  ).toBe(true);
  expect(container.textContent).not.toContain('codex62-sol');
  expect(container.querySelector('[data-testid="decision-result-dot"]')?.getAttribute('data-status')).toBe(
    action === 'approve' ? 'approved' : 'rejected',
  );
});

it.each([
  {
    name: 'F231 profile update',
    block: {
      id: 'profile-update-proposal-watcher-1',
      kind: 'card' as const,
      v: 1 as const,
      title: '提议更新共享事实档案（corpus）',
      bodyMarkdown: 'Keep replies understandable',
      meta: { approval: { producerId: 'F231', canonicalProposalId: 'proposal-watcher-1' } },
      actions: [
        { label: '批准并写入', action: 'profile-update:approve', payload: { proposalId: 'proposal-watcher-1' } },
        { label: '驳回', action: 'profile-update:reject', payload: { proposalId: 'proposal-watcher-1' } },
      ],
    },
    endpoint: '/api/profile-updates/proposal-watcher-1',
    payload: {
      proposalId: 'proposal-watcher-1',
      status: 'pending',
      sourceCatId: 'codex62-sol',
      sourceRole: 'watcher',
    },
  },
  {
    name: 'F221 taste proposal',
    block: {
      id: 'taste-proposal-tp-watcher-1',
      kind: 'card' as const,
      v: 1 as const,
      title: '提议捕捉品味信号',
      bodyMarkdown: 'Keep visual identity consistent',
      meta: { approval: { producerId: 'F221', canonicalProposalId: 'tp-watcher-1' } },
    },
    endpoint: '/api/taste-proposals/tp-watcher-1',
    payload: {
      proposalId: 'tp-watcher-1',
      status: 'pending',
      catId: 'codex62-sol',
      sourceRole: 'watcher',
    },
  },
])('renders underlying watcher cat avatar with eye badge and 「守望猫（某某）」 on $name submissions', async ({
  block,
  endpoint,
  payload,
}) => {
  vi.mocked(apiFetch).mockImplementation(async (input) => {
    if (String(input) === endpoint) return Response.json(payload);
    return Response.json({ status: 'pending' });
  });
  const from = { kind: 'system', service: 'watcher-panel' } as const;
  const source = { connector: 'watcher-panel', label: '守望猫', icon: 'watcher' };
  const message: ChatMessage = {
    id: `watcher-submission-${block.id}`,
    type: 'connector',
    from,
    source,
    content: block.title,
    timestamp: 1795138588738,
    extra: { rich: { v: 1, blocks: [block] } },
  };
  const getCatById = (id: string) =>
    id === 'codex62-sol'
      ? ({
          id: 'codex62-sol',
          nickname: '小太阳·砚砚',
          displayName: '缅因猫 Sol GPT-6.2 Sol',
          avatar: '/avatars/sol.png',
          color: { primary: '#d97706', secondary: '#fef3c7' },
        } as never)
      : undefined;

  await act(async () => root.render(<ConnectorBubble message={message} threadId="thread" getCatById={getCatById} />));

  expect(container.querySelector('[data-testid="cat-nameplate-name"]')?.textContent).toBe('守望猫（小太阳·砚砚）');
  const avatarSlot = container.querySelector('[data-sender-avatar="nameplate"]');
  expect(avatarSlot?.querySelector('[data-testid="watcher-avatar-badge"]')).not.toBeNull();
  expect(avatarSlot?.querySelector('img')?.getAttribute('src')).toBe('/avatars/sol.png');
  expect(container.querySelector('[data-testid="watcher-panel-reveal"]')).toBeNull();
});
