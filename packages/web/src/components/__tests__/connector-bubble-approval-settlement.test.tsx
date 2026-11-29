import type { RichCardBlock } from '@cat-cafe/shared';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@/stores/chat-types';
import { useChatStore } from '@/stores/chatStore';
import { apiFetch } from '@/utils/api-client';
import { observeApiSessionOwner } from '@/utils/api-session-identity';
import { ConnectorBubble } from '../ConnectorBubble';
import { writeShellPresentation } from '../shell/shell-presentation';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn(), API_URL: 'http://localhost:3102' }));
let root: Root, container: HTMLDivElement;
let status: 'pending' | 'approved' | 'rejected';
const proposalId = 'watcher-profile-proposal';

beforeEach(() => {
  vi.stubGlobal('React', React);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  writeShellPresentation('classic');
  observeApiSessionOwner('owner-1');
  status = 'pending';
  vi.mocked(apiFetch).mockImplementation(async (_path, init) => {
    if (init?.method === 'POST') status = String(_path).endsWith('/approve') ? 'approved' : 'rejected';
    return Response.json({ proposalId, status });
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useChatStore.setState({ messages: [] });
  window.localStorage.removeItem('cat-cafe:shell-presentation');
  vi.mocked(apiFetch).mockReset();
  vi.unstubAllGlobals();
});

function message(layer: 'primer' | 'corpus' | 'capsule'): ChatMessage {
  const block: RichCardBlock = {
    id: `profile-update-${proposalId}`,
    kind: 'card',
    v: 1,
    title: layer === 'capsule' ? '提议更新开场简介' : `提议更新档案（${layer}）`,
    bodyMarkdown: '批准后保留明确回执',
    fields: [{ label: '目标', value: layer === 'capsule' ? 'capsule.md' : `${layer}/shared-facts.md` }],
    actions: [
      { label: '批准并写入', action: 'profile-update:approve', payload: { proposalId } },
      { label: '驳回', action: 'profile-update:reject', payload: { proposalId } },
    ],
  };
  return {
    id: 'watcher-profile-message',
    type: 'connector',
    from: { kind: 'system', service: 'watcher-panel' },
    source: { connector: 'watcher-panel', label: '守望猫', icon: 'watcher' },
    content: '守望猫提出更新',
    timestamp: 100,
    extra: { rich: { v: 1, blocks: [block] } },
  };
}

function LiveMessage() {
  const current = useChatStore((state) => state.messages[0]);
  return current ? <ConnectorBubble message={current} threadId="thread-profile" /> : null;
}
async function render(layer: 'primer' | 'corpus' | 'capsule') {
  useChatStore.setState({ messages: [message(layer)] });
  await act(async () => root.render(<LiveMessage />));
}
function decisionButtons() {
  return [...container.querySelectorAll('button')].filter((button) => /批准并写入|驳回/.test(button.textContent ?? ''));
}

// The real connector -> rich card -> chat store path must retire the controls in the classic surface.
it.each([
  'primer',
  'corpus',
  'capsule',
] as const)('approval retires the %s buttons and names the actual layer', async (layer) => {
  await render(layer);
  expect(decisionButtons()).toHaveLength(2);
  await act(async () => decisionButtons()[0]?.click());
  expect(decisionButtons()).toHaveLength(0);
  expect(container.textContent).toContain(`已批准并写入 ${layer}`);
  expect(vi.mocked(apiFetch).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  expect(useChatStore.getState().messages[0]?.extra?.rich?.blocks[0]).toMatchObject({ tone: 'success' });
});

it.each([
  'approved',
  'rejected',
] as const)('reopening a %s proposal restores its terminal receipt without another write', async (terminal) => {
  status = terminal;
  await render('corpus');
  expect(decisionButtons()).toHaveLength(0);
  expect(container.textContent).toContain(terminal === 'approved' ? '已批准并写入 corpus' : '已驳回该提议');
  expect(vi.mocked(apiFetch).mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
});

it('rejection retires its buttons and leaves a rejected receipt', async () => {
  await render('corpus');
  await act(async () => decisionButtons()[1]?.click());
  expect(decisionButtons()).toHaveLength(0);
  expect(container.textContent).toContain('已驳回该提议');
});

it('a failed approval keeps the proposal actionable and displays the failure', async () => {
  await render('corpus');
  vi.mocked(apiFetch).mockResolvedValue(Response.json({ error: '写入失败' }, { status: 503 }));
  await act(async () => decisionButtons()[0]?.click());
  expect(decisionButtons()).toHaveLength(2);
  expect(container.textContent).toContain('写入失败');
  expect(container.textContent).not.toContain('已批准并写入');
});
